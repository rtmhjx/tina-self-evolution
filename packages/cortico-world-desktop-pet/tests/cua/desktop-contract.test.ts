/** Two independent simulated screens through the real Cortico tool loop. */
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorldDefinition } from 'cortico/world.ts';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { DESKTOP_PET_DEFAULTS } from '../../src/config.ts';
import { Cua } from '../../src/cua/cua.ts';
import { CUA_DEFAULTS } from '../../src/cua/config.ts';
import type { EngineRequest } from '../../src/cua/engine-ipc.ts';
import { desktopPetDefinition } from '../../src/definition.ts';
import type { DesktopPetWorld } from '../../src/world.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { ScriptedModel, startBot, type Turn } from '../helpers/harness.ts';
import { FakePage } from '../helpers/page.ts';

const display = {
  displays: [{ index: 1, primary: true, width: 800, height: 600 }], layout: 'fixture',
  foreground: 'Sample', foregroundDisplay: 1, cursor: null, waitedMs: 0, yielded: false, cancelled: false,
};
const ctx = { role: 'main', log: new FakeHost().log };
const firstLine = (text: string) => JSON.parse(text.split('\n')[0]!);

function simulatedPet(cua: Cua, fail?: string) {
  const requests: EngineRequest[] = [];
  const engine = cua as unknown as {
    spawn: () => unknown;
    pending: Map<number, { done: (value: unknown) => void; fail: (error: Error) => void; timer: NodeJS.Timeout }>;
  };
  cua.unsupported = () => null;
  engine.spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      disconnect() { child.exitCode = 0; child.emit('exit', 0); },
      send({ id, req }: { id: number; req: EngineRequest }) {
        requests.push(req);
        const p = engine.pending.get(id)!;
        engine.pending.delete(id);
        clearTimeout(p.timer);
        if (req.op === fail) p.fail(new Error('fixture failure'));
        else if (req.op === 'screenshot') p.done({ ...display, display: 1, width: 400, height: 300, scale: 0.5, jpeg: Uint8Array.of(1) });
        else p.done(display);
      },
    });
    return child;
  };
  return requests;
}

function setup(fail?: string) {
  const cfg = { ...structuredClone(CUA_DEFAULTS), enabled: true };
  cfg.permission = 'never-ask';
  cfg.screenshot.settleMs = 0;
  const cua = new Cua({ cfg: () => cfg, modelLanguage: () => 'en' });
  const requests = simulatedPet(cua, fail);
  const click = cua.tools().find(t => t.name === 'pet_cua_click')!;
  return { cfg, cua, click, requests, call: () => click.handler({ x: 4, y: 9 }, ctx) as Promise<ToolOutcome> };
}

it('preserves an acknowledged input when the follow-up screenshot fails', async () => {
  const { cua, call, requests } = setup('screenshot');
  const result = await call();
  expect(firstLine(result.text)).toMatchObject({ phase: 'accepted', outcome: 'pending', dispatched: true, screenshot: false });
  expect(result.text).toContain('fixture failure');
  expect(requests.filter(r => r.op === 'click')).toHaveLength(1);
  await cua.stop();
});

it('keeps a missing input acknowledgement unknown', async () => {
  const { cua, call } = setup('click');
  const result = await call();
  expect(firstLine(result.text)).toMatchObject({ phase: 'unknown', outcome: 'unknown', dispatched: null });
  expect(result.failed).toBe(true);
  await cua.stop();
});

it('refreshes the screenshot default, then blocks stale tools after the switch goes off', async () => {
  const { cua, cfg, call, requests } = setup();
  cfg.screenshot.afterAction = false;
  expect(cua.tools().find(t => t.name === 'pet_cua_click')!.parameters).toMatchObject({ properties: { screenshot: { default: false } } });
  expect(await cua.envPrompt()).toContain('screenshot=false');
  expect(firstLine((await call()).text)).toMatchObject({ screenshot: false, dispatched: true });
  cfg.control = false;
  expect(await cua.envPrompt()).not.toContain('screenshot=false');
  expect(cua.tools().every(t => t.tags.includes('read'))).toBe(true);
  cfg.enabled = false;
  await cua.switchedOff();
  expect(firstLine((await call()).text)).toMatchObject({ phase: 'blocked', dispatched: false, outcome: 'unavailable' });
  expect(requests.filter(r => r.op === 'click')).toHaveLength(1);
});

it('does not apply a late approval to a revoked action', async () => {
  const cfg = { ...structuredClone(CUA_DEFAULTS), enabled: true, skipTerminalAsk: true };
  let approve!: (answer: 'yes') => void;
  const approval = new Promise<'yes'>(resolve => { approve = resolve; });
  const cua = new Cua({ cfg: () => cfg, askPermission: () => approval });
  const requests = simulatedPet(cua);
  const tool = cua.tools().find(t => t.name === 'pet_cua_type')!;
  const pending = tool.handler({ text: 'sample' }, ctx) as Promise<ToolOutcome>;
  cfg.control = false;
  approve('yes');
  expect(firstLine((await pending).text)).toMatchObject({ phase: 'blocked', outcome: 'needs_permission', dispatched: false });
  expect(requests.some(r => r.op === 'type')).toBe(false);
  await cua.stop();
});

function toolResults(turn: Turn) {
  // Core also transports incoming events as call outputs.
  const ids = new Set(turn.records.filter(r => r.item.type === 'function_call'
    && /^(pet_)?cua_/.test(String(r.item.name))).map(r => r.item.call_id));
  return turn.records.filter(r => r.item.type === 'function_call_output' && ids.has(r.item.call_id)).map(r => {
    const out = r.item.output;
    const text = typeof out === 'string' ? out : (out as Array<{ text?: string }>).map(p => p.text).join('');
    return firstLine(text);
  });
}

afterEach(() => vi.restoreAllMocks());

it('routes scripted model calls through both mounted Worlds, preserving their independent frames and receipts', async () => {
  // The second World is bundled by this fork. No production import couples the two packages.
  const moduleUrl = new URL('../../../cortico-world-fast-cua/index.mjs', import.meta.url).href;
  const fast = (await import(moduleUrl)).default;
  const fastInputs: unknown[] = [];
  const target = { id: 'fixture', title: 'Sample', x: 20, y: 30, width: 400, height: 300 };
  const replies = ['«click!40,30»', '«done!"input"»', '«click!40,30»', '«done!"input"»'];
  const fastWorld: WorldDefinition = {
    ...fast,
    create: ctx => fast.create({
      ...ctx,
      driver: {
        probeCapabilities: async () => ({ ok: true, missing: [], tools: {} }),
        findWindowGeometry: async () => target,
        captureFrame: async () => ({ base64: 'AQ==', imageWidth: 400, imageHeight: 300, cropX: 20, cropY: 30, cropWidth: 400, cropHeight: 300 }),
        async executeAction(input: unknown, opts: { dryRun: boolean }) {
          if (!opts.dryRun) fastInputs.push(input);
          return { ok: true, executed: !opts.dryRun };
        },
      },
      fetchImpl: async () => Response.json({ choices: [{ message: { content: replies.shift() } }] }),
    }),
  };
  let petRequests: EngineRequest[] = [];
  const pet = desktopPetDefinition({ onCreate: w => {
    petRequests = simulatedPet((w as unknown as { cua: Cua }).cua);
  } });
  const model = new ScriptedModel(({ n }) => n === 0 ? { calls: [
    { name: 'pet_cua_screenshot' },
    { name: 'cua_act', args: { goal: 'mark target' } },
  ] } : n === 1 ? { calls: [
    { name: 'pet_cua_click', args: { x: 40, y: 30, screenshot: false } },
    { name: 'cua_act', args: { goal: 'mark target', dryRun: false } },
  ] } : { calls: [{ name: 'end_turn' }] });
  const d = DESKTOP_PET_DEFAULTS;
  const bot = await startBot({
    worlds: [pet as WorldDefinition, fastWorld], model,
    sections: {
      'desktop-pet': { port: 0, window: { ...d.window, enabled: false }, asr: { ...d.asr, enabled: false, mic: { ...d.asr.mic, mode: 'always' } },
        cua: { ...d.cua, enabled: true, permission: 'never-ask', screenshot: { ...d.cua.screenshot, settleMs: 0 } } },
      'fast-cua': { display: ':98', windowTitle: 'Sample', dryRunDefault: true, maxSteps: 0, model: 'fixture', baseUrl: 'https://model.test' },
    },
  });
  let page: FakePage | undefined;
  try {
    const world = bot.assembly.mounted.find(w => w.id === 'desktop-pet') as unknown as DesktopPetWorld;
    page = await FakePage.open(world.petUrl.replace(/\/pet$/, ''));
    page.send({ t: 'text', text: 'Mark the sample on both test screens.' });
    await expect.poll(() => model.turns.length).toBeGreaterThanOrEqual(3);
    const [initial, preview, result] = model.turns;
    expect(initial.tools).toEqual(expect.arrayContaining(['pet_cua_click', 'cua_act', 'cua_status']));
    expect(new Set(initial.tools).size).toEqual(initial.tools.length);
    expect(JSON.stringify(initial.records)).toContain('dryRun=true');
    expect(toolResults(preview)).toMatchObject([
      { kind: 'observation', phase: 'completed', screenshot: true },
      { kind: 'action', phase: 'planned', dispatched: false },
    ]);
    expect(toolResults(result).slice(-2)).toMatchObject([
      { phase: 'accepted', outcome: 'pending', dispatched: true, effect: 'unknown' },
      { phase: 'accepted', outcome: 'pending', dispatched: true, effect: 'unknown' },
    ]);
    expect(fastInputs).toEqual([{ type: 'click', x: 60, y: 60 }]);
    expect(petRequests.filter(r => r.op === 'click')).toMatchObject([{ x: 80, y: 60 }]);
  } finally {
    await page?.close();
    await bot.stop();
  }
});
