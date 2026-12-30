import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { digest } from './vendor/capture/journal.mjs';
import { createSelfMemToolkit } from './tools.mjs';
import { createCorticoSelfMemFacet } from './cortico-adapter.mjs';
import { normalizeMemoryGuidance } from './memory-guidance.mjs';
import { describeMemoryTools, RUNTIME, TOOL_DESCRIPTIONS } from './model-text.mjs';
import { roundCaps } from './handoff.mjs';

const require = createRequire(import.meta.url);

// Mirrors the Cortico loop reminder. At hard=1 there is no earlier round.
function roundWindow(rounds) {
  const { soft, hard } = roundCaps(rounds);
  return { hard, hint: hard ? Math.min(soft, hard - 1) : soft };
}

function defaultCoreSegment(arg = {}) {
  const { hint, hard } = roundWindow(arg.rounds ?? arg);
  const tools = describeMemoryTools(arg.tools ?? [], arg.canvasFilename, arg.agentId);
  return {
    title: 'Turn and tools',
    sourceKey: 'selfMem.core',
    text: [RUNTIME.rounds(hint, hard), tools].filter(Boolean).join('\n'),
  };
}

function defaultRoundSoftHint(rounds) {
  const { hint, hard } = roundWindow(rounds);
  return hint > 0 ? RUNTIME.reminder(hint, hard) : null;
}

const loadCoreDefaults = () => {
  try {
    return require('cortico/core/config.ts').CORE_DEFAULTS;
  } catch (cause) {
    throw Object.assign(
      new Error('Cortico SDK is required for Bot defaults; pass getCoreDefaults() when testing outside Cortico.', { cause }),
      { code: 'CORTICO_SDK_REQUIRED' }
    );
  }
};

export function selfMemContextConfigGroup(language = 'zh') {
  const en = language === 'en';
  const field = (type, zhTitle, enTitle, minimum, maximum, zhDesc, enDesc, extra = {}) => ({
    type, title: en ? enTitle : zhTitle, minimum, maximum, ...extra, 'x-hot': true, description: en ? enDesc : zhDesc,
  });
  return {
    id: 'cortico-self-mem',
    owner: 'persona',
    schema: {
      type: 'object',
      title: en ? 'Self-Mem Handoff & Context Budget' : 'Self-Mem 上下文预算与交接阈值',
      description: en
        ? 'Context handoff thresholds and tool rounds per wake. A smaller runtime context limit takes precedence.'
        : '设置交接阈值和单次唤醒的工具轮次上限。运行时上下文窗口更小时，采用较小值。',
      properties: {
        'context.maxTokens': field('integer', '硬交接上限', 'Hard handoff limit', 16000, 1000000,
          '硬交接上限默认为 200,000 tok，生效值不超过运行时上下文窗口。',
          'Hard handoff ceiling, capped by the active context window. Default 200,000 tok.',
          { multipleOf: 1000, 'x-suffix': 'tok' }),
        'context.softRatio': field('number', '软交接比例', 'Soft handoff ratio', 0.5, 0.95,
          '软阈值按配置的硬上限计算，最多为实际硬上限的 90%。下一批仍超过阈值时交接。',
          'Fraction of the configured hard limit, capped at 90% of the effective limit. The next batch hands off if still above it.',
          { multipleOf: 0.005, 'x-suffix': '×' }),
        'context.keepRatio': field('number', '交接尾保留比例', 'Retained tail ratio', 0.05, 0.4,
          '交接后保留最近对话尾部的预算比例（默认 0.15，约 30k tok）。',
          'Fraction of hard limit kept as recent conversation tail after handoff (default 0.15 = 30k tok).',
          { multipleOf: 0.01, 'x-suffix': '×' }),
        'selfMem.rounds.soft': field('integer', '轮次提醒', 'Round reminder', 0, Number.MAX_SAFE_INTEGER,
          '每次唤醒到指定轮次时在工具回执末尾提醒。0 表示不提醒。',
          'Append a reminder to the tool result at this round. Zero disables reminders.'),
        'selfMem.rounds.hard': field('integer', '单批硬轮次上限', 'Hard round cap', 0, Number.MAX_SAFE_INTEGER,
          '单次唤醒的最高工具轮次。0 表示不限制轮次，上下文交接仍生效。',
          'Maximum tool rounds per wake. Zero leaves rounds unlimited. Context handoff remains active.'),
      },
    },
  };
}

const END_TURN_SPEC = {
  name: 'end_turn',
  description: TOOL_DESCRIPTIONS.end_turn,
  tags: ['flow'],
  parameters: { type: 'object', properties: {} },
};

const endTurn = {
  ...END_TURN_SPEC,
  endsTurn: true,
  barrierAfter: true,
  handler: async () => 'Current turn ended.',
};

export function resolveRemoteMemToken(cfg = {}, loaded = null) {
  if (cfg.remoteToken) return cfg.remoteToken;
  const envName = typeof cfg.tokenEnv === 'string' ? cfg.tokenEnv.trim() : '';
  if (!envName) return '';
  return (typeof loaded?.secret === 'function' ? loaded.secret(envName) : '') || process.env[envName] || '';
}

export function buildSelfMemBotToolDecls(allowSelfPatch = true, extraTools = [], options = {}) {
  const toolkit = createSelfMemToolkit(options.mem, {
    toolSurface: options.toolSurface, allowSelfPatch, allowCrossLedgerWrite: options.allowCrossLedgerWrite,
  });
  return [
    ...toolkit.declarations.map(({ handler, ...declaration }) => declaration),
    END_TURN_SPEC,
    ...extraTools.map(({ handler, execute, ...declaration }) => declaration),
  ];
}

export {
  END_TURN_SPEC,
  defaultCoreSegment,
  defaultRoundSoftHint,
  endTurn,
  loadCoreDefaults,
};

export const personaConfigMethods = {
  useReadOnlyCanvas() {
    this.allowSelfPatch = false;
    this.facet = createCorticoSelfMemFacet({
      mem: this.memory, agentId: this.agentId, toolSurface: this.facet.toolSurface,
      allowSelfPatch: false, allowCrossLedgerWrite: this.facet.allowCrossLedgerWrite,
      captureReasoning: () => this.config.captureReasoning !== false,
    });
  },

  // A persisted window can be reopened by a different host, role or tool surface. Never restore
  // instructions for capabilities absent from this mount. A profile change does not rename the session.
  prefixProfile(snapshot = this.memoryGuidanceForSession()) {
    const tools = this.facet.tools;
    const core = this._coreSegment({
      rounds: this.effectiveRounds(), tools, agentId: this.agentId, canvasFilename: this.facet.mem.canvasFilename,
    });
    const guidance = { ...snapshot.segment, text: this.guidanceText(snapshot) };
    const key = digest(JSON.stringify([this.agentId, this.facet.toolSurface, this.facet.allowCrossLedgerWrite,
      tools.map((tool) => tool.name), core, guidance]));
    return { key, core, guidance };
  },

  async promptDocs() {
    const rawCanvas = (await this.facet.mem.readSelfRaw()).replace(/\r\n/g, '\n');
    const stats = await this.facet.mem.stats({
      excludeAgent: this.agentId,
      excludeSession: this.sourceSessionId,
      excludeChannel: 'cortico',
    });
    const pulsePreview = (stats.recentPulse ?? []).length
      ? stats.recentPulse.map((p) => `- [${p.window}${p.createdAt ? ` · ${p.createdAt.slice(0, 16)}Z` : ''} · ${p.turns}条] “${p.preview}” → [${p.ref}]`).join('\n')
      : '（当前暂无其他窗口的新增对话脉搏）';

    const docs = [
      {
        key: 'selfMem.canvas',
        title: `自我与记忆画布 (${this.facet?.mem?.canvasFilename || 'SELF.md'})`,
        description: this.allowSelfPatch
          ? '共享画布。保存后提交到 Git，下一轮生效。'
          : '此处仅展示共享画布。当前部署没有修改画布的授权。',
        readOnly: !this.allowSelfPatch,
        scope: 'persona',
        role: 'prefix',
        origin: 'deployment',
        content: rawCanvas,
        revision: digest(rawCanvas),
        vars: [
          {
            name: 'recent_pulse',
            description: '底座自动附在画布下方的跨窗口近期余光（只读实时预览）',
            multiline: true,
            value: pulsePreview,
          },
        ],
      },
    ];

    if (this.config.seedFile || this.seed) {
      docs.unshift({
        key: 'selfMem.seed',
        title: '部署引导模板 (STARTER.md)',
        description: '当前部署的前置引导提示词（留空则不注入该段）。',
        scope: 'persona',
        role: 'prefix',
        origin: 'deployment',
        content: this.seed,
        revision: digest(this.seed),
      });
    }
    return docs;
  },

  async writePromptDoc(key, content, baseRevision) {
    const normalized = String(content ?? '').replace(/\r\n?/g, '\n');
    if (key === 'selfMem.canvas') {
      if (!this.allowSelfPatch) {
        throw Object.assign(new Error('This deployment has read-only canvas access'), { code: 'CANVAS_READ_ONLY' });
      }
      const current = (await this.facet.mem.readSelfRaw()).replace(/\r\n/g, '\n');
      const canvasFile = this.facet?.mem?.canvasFilename || 'SELF.md';
      if (baseRevision !== undefined && baseRevision !== digest(current)) {
        throw Object.assign(new Error(`${canvasFile} 已被其他窗口更新，请刷新后再保存。`), { code: 'PROMPT_CONFLICT' });
      }
      await this.facet.mem.patchSelf({
        action: 'rewrite',
        oldText: '*',
        newText: normalized.trim() ? normalized : '# Self & Declarative Memory Canvas\n',
        reason: 'Update permanent canvas via workspace panel',
        agentId: this.agentId,
      });
      this.bumpPrefixRevision();
      return '常驻自我画布已保存至共同记忆底座，下一轮生效。';
    }
    if (key === 'selfMem.seed') {
      if (baseRevision !== undefined && baseRevision !== digest(this.seed)) {
        throw Object.assign(new Error('部署引导已变化，请刷新后再保存。'), { code: 'PROMPT_CONFLICT' });
      }
      const relSeed = this.config.seedFile || 'prompts/STARTER.md';
      const targetPath = resolve(this.loaded.rootDir, relSeed);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, normalized, 'utf8');
      this.config.seedFile = relSeed;
      this.seed = normalized;
      this.bumpPrefixRevision();
      return '部署种子已保存，下一轮生效。';
    }
    return null;
  },

  async configureRuntime(patch = {}) {
    const nextRounds = roundCaps(patch.rounds, this.effectiveRounds());
    let nextGuidance = null;
    if (patch.memoryGuidance !== undefined) {
      normalizeMemoryGuidance(patch.memoryGuidance);
      const current = normalizeMemoryGuidance(this.config.memoryGuidance);
      const provided = Object.fromEntries(Object.entries(patch.memoryGuidance).filter(([, value]) => value !== undefined));
      nextGuidance = normalizeMemoryGuidance({ ...current, ...provided,
        rules: { ...current.rules, ...patch.memoryGuidance.rules } });
    }
    if (patch.maxSelfChars !== undefined) {
      const n = Number(patch.maxSelfChars);
      if (!Number.isInteger(n) || n < 500 || n > 200000) throw new Error('maxSelfChars 需在 500 ~ 200000 之间');
      this.config.maxSelfChars = n;
      this.facet.mem.maxSelfChars = n;
    }
    if (patch.pulseLimit !== undefined) {
      const n = Number(patch.pulseLimit);
      if (!Number.isInteger(n) || n < 0 || n > 30) throw new Error('pulseLimit 需在 0 ~ 30 之间');
      this.config.pulseLimit = n;
      this.facet.mem.pulseLimit = n;
    }
    if (patch.captureReasoning !== undefined) {
      if (typeof patch.captureReasoning !== 'boolean') throw new TypeError('captureReasoning must be boolean');
      this.config.captureReasoning = patch.captureReasoning;
    }
    if (patch.rounds !== undefined) this.config.rounds = nextRounds;
    if (nextGuidance) this.config.memoryGuidance = nextGuidance;

    const cfgPath = join(this.loaded.rootDir, 'config.json');
    let diskCfg = {};
    if (existsSync(cfgPath)) {
      try { diskCfg = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch {}
    }
    diskCfg.selfMem = {
      ...(diskCfg.selfMem || {}),
      maxSelfChars: this.config.maxSelfChars ?? this.facet.mem.maxSelfChars ?? 16000,
      pulseLimit: this.config.pulseLimit ?? this.facet.mem.pulseLimit ?? 6,
      captureReasoning: this.config.captureReasoning !== false,
      rounds: nextRounds,
      memoryGuidance: normalizeMemoryGuidance(this.config.memoryGuidance),
    };
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2) + '\n', 'utf8');
    // The rendered profile includes the round limits. A changed profile refreshes
    // the prefix without moving the caller to a different logical session.
    return await this.status();
  },
};
