import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LANGUAGES, type Language } from 'cortico/core/language.ts';
import { collectWorldContexts, joinSegments } from 'cortico/core/prefix.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { modelLanguage, replyLanguage } from '../../../core/language.ts';
import { tinaWorlds } from '../../../core/tina-bundle.ts';
import { desktopPetDefinition } from '../../cortico-world-desktop-pet/src/definition.ts';
import bot from '../src/index.ts';
import { PERSONAS, applyPersona, followLanguage, personaFile, personaOf, seedPersona } from '../src/personas.ts';

describe('localized persona seeds', () => {
  it('keeps a distinct voice in each language, without picking a device, display or task policy', () => {
    const all = new Set<string>();
    for (const language of LANGUAGES) {
      for (const id of PERSONAS) {
        const text = readFileSync(personaFile(id, language), 'utf8');
        expect(text).toMatch(/^# .+\n\n.+/);
        expect(text).not.toMatch(/pet_|free_search|mobile_|peer_report|end_turn|session|<[^>]+>|【|】/i);
        expect(text).not.toMatch(/气泡|氣泡|bubble|ふきだし|吹き出し|말풍선|bulle|Sprechblase|burbuja|balão|fumetto|пузыр/i);
        expect(text).toMatch(id === 'whale' ? /大肥[魚鱼]|DeepSeek/ : /Coo/);
        expect(all.has(text), id + '.' + language).toBe(false);
        all.add(text);
      }
    }
  });

  it('migrates only exact stock text and preserves every edited role across language changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-persona-'));
    const file = join(dir, 'CONSTITUTION.md');
    try {
      for (const id of PERSONAS) {
        for (const [i, language] of LANGUAGES.entries()) {
          const next = LANGUAGES[(i + 1) % LANGUAGES.length]!;
          applyPersona(dir, id, language);
          const shipped = readFileSync(file, 'utf8');
          writeFileSync(file, shipped.replaceAll('\n', '\r\n'));
          expect(personaOf(dir)).toBe(id);
          followLanguage(dir, next);
          expect(readFileSync(file, 'utf8')).toBe(readFileSync(personaFile(id, next), 'utf8'));
          const edited = shipped.trimEnd() + '!\r\n';
          writeFileSync(file, edited);
          seedPersona(dir, next);
          followLanguage(dir, next);
          expect(personaOf(dir)).toBeNull();
          expect(readFileSync(file, 'utf8')).toBe(edited);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assembles one voice and one description per visible channel, including mixed deployments', async () => {
    const root = mkdtempSync(join(tmpdir(), 'coo-prefix-'));
    let language: Language = 'zh';
    const current = () => modelLanguage(language);
    const cues = new Map([
      ['desktop-pet', '`pet_ask`'], ['fast-cua', '`cua_act`'], ['free-search', '`free_search`'],
      ['milkcoo-app', 'reply_channel=mobile'], ['peer-stream', '`peer_report`'],
    ]);
    try {
      // Build the real prefix without starting any of the transports or device drivers.
      const pet = desktopPetDefinition({ language: () => language, modelLanguage: current, replyLanguage: () => replyLanguage(language) });
      const ctx = fakeWorldContext(pet, { scratchDir: root });
      ctx.cfg.window.enabled = ctx.cfg.asr.enabled = ctx.cfg.cua.enabled = false;
      const worlds = (await tinaWorlds(current)).filter(d => cues.has(d.id))
        .map(d => d.create(fakeWorldContext(d, { scratchDir: root })));
      worlds.push(pet.create(ctx));
      writeFileSync(join(root, 'config.json'), JSON.stringify({
        paths: { memory: 'workspace', data: 'data' }, selfMem: { enabled: false }, selfEvo: { mode: 'off' },
      }));
      const loaded = loadDeployment(bot, root);
      mkdirSync(loaded.memoryDir, { recursive: true });
      seedPersona(loaded.memoryDir, language);
      const parts = bot.build(loaded, worlds);
      try {
        for (language of LANGUAGES) {
          followLanguage(loaded.memoryDir, language);
          const voice = readFileSync(personaFile('coo', language), 'utf8').trim();
          const { contexts, failed } = await collectWorldContexts(worlds, { deploymentDir: root });
          expect(failed).toEqual([]);
          expect(contexts).toHaveLength(cues.size);
          const search = contexts.find(c => c.id === 'free-search')!;
          expect(search.envPrompt).toContain(current() === 'zh' ? '查询' : 'Queries');
          for (const route of ['desktop-pet', 'milkcoo-app', 'peer-stream', 'all']) {
            const visible = contexts.filter(c => route === 'all' || c.id === route || c === search);
            const text = joinSegments(await parts.persona.systemSegments({ now: new Date(), timezone: 'UTC', worlds: visible }));
            expect(text.split(voice)).toHaveLength(2);
            for (const [id, cue] of cues) {
              const included = visible.some(c => c.id === id);
              expect(text.split(cue), language + '/' + route + '/' + id).toHaveLength(included ? 2 : 1);
            }
          }
        }
      } finally {
        await parts.onStop?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
