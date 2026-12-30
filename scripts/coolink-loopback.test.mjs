/** Coo + the Android app's shipped JS modules. 仅用临时部署与原生回环监听，模型按脚本调用工具。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { reviewDb } from '../packages/cortico-bot-coo/src/tina-paths.ts';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import coo from 'cortico-bot-coo';
import { createBot } from 'cortico/bot.ts';
import { unknownMeters } from 'cortico/core/generation.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { createResponse } from 'cortico/protocol/open-responses/index.ts';

const world = 'coolink-app';
const host = '127.0.0.1';
const question = '回环测试 2 + 3';
const answer = '五 & 5';
const assets = new URL('../mobile/coolink-ffa/', import.meta.url);

// Android's asset paths, without a second HTTP server. 直接加载 APK 使用的模块。
execFileSync(process.execPath, ['scripts/sync-link.mjs', '--world-only'], { cwd: assets });
const hooks = registerHooks({ resolve(id, ctx, next) {
  if (id === '/gen/link.js') return next(new URL('gen/link.js', assets).href, ctx);
  if (id === '/web/ui.js') return next(new URL('vendor/coopanion/packages/cortico-world-coopanion/web/ui.js', assets).href, ctx);
  return next(id, ctx);
} });
const { createLink } = await import(new URL('app/link.js', assets));
const { createChat } = await import(new URL('app/chat.js', assets));
const { LINK_VERSION } = await import(new URL('gen/link.js', assets));
hooks.deregister();

async function until(check, label) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail(label);
    await sleep(25);
  }
}

test('CooLink pairs, appends one chat reply, returns its receipt and disconnects on revocation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coolink-'));
  const dom = new JSDOM('<body></body>', { url: 'http://coolink.localhost/' });
  globalThis.document = dom.window.document;
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  let bot, link, saved = null;
  t.after(async () => {
    try { await link?.disconnect(); } finally {
      try { await bot?.stop(); } finally {
        dom.window.close();
        delete globalThis.document;
        rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  let count = 0, callId, sayRequest, result, beforeSay, afterSay;
  const model = {
    async respond(request) {
      const n = ++count;
      const say = !callId && JSON.stringify(request.input).includes(question);
      if (say) {
        callId = 'call-' + n;
        sayRequest = request;
        beforeSay = evolution().afterCalls;
      } else if (callId && !result) {
        result = request.input.find(item => item.type === 'function_call_output' && item.call_id === callId);
        afterSay = evolution().afterCalls;
      }
      const origin = { instance: 'offline', module: 'fixture', model: 'fixture', compatibilityDomain: 'local' };
      const response = createResponse('response-' + n, request);
      response.status = 'completed';
      response.output = [{
        type: 'function_call', id: 'fc-' + n, call_id: 'call-' + n, status: 'completed',
        name: say ? 'phone_say' : 'end_turn', arguments: JSON.stringify(say ? { script: answer } : {}),
      }];
      return { response, origin, attempts: [{
        id: 'attempt-' + n, generationId: response.id, ordinal: 0, origin, startedAt: new Date().toISOString(),
        elapsedMs: 1, requestId: null, responseId: response.id, outcome: 'completed', status: 200,
        serviceTier: null, meters: unknownMeters(), charges: [],
      }] };
    },
  };
  const loaded = loadDeployment(coo, root);
  Object.assign(loaded.config, {
    web: { ...loaded.config.web, host, port: 0 }, link: { host, port: 0, enabled: true },
    selfMem: { enabled: false }, selfEvo: { mode: 'shadow' },
    providers: { offline: { kind: 'openai-responses-compat', baseUrl: 'http://127.0.0.1:9', spec: { model: 'fixture', thinking: false } } },
    activeProvider: 'offline',
  });
  bot = createBot(loaded, { ...coo, declares: [], build: (...args) => ({ ...coo.build(...args), llm: model }) });
  const evolution = () => bot.parts.webUi.status().tina.evolution;
  const { port } = await bot.start();
  const api = async (path, method = 'GET') => {
    const res = await fetch(`http://${host}:${port}/api/${path}`, { method });
    assert.ok(res.ok, `${method} ${path} ${res.status}`);
    return res.json();
  };
  const state = await api('link');
  assert.ok(state.listening && state.port && state.port !== port);
  assert.equal(state.link, LINK_VERSION);
  assert.deepEqual(state.hubs, []);
  const address = `${host}:${state.port}`;
  const chat = createChat({ icons: {} });
  document.body.append(chat.el);
  link = createLink({
    phone: { front: () => true, notifies: () => false, figure: () => null },
    keep: { get: () => saved, set: value => { saved = value; } },
  });
  link.on('say', beats => chat.add({ kind: 'say', beats }));
  const { code } = await api('link/code', 'POST');
  assert.ok((await link.pairBy({ addresses: [address], core: state.id, code })).ok);
  const { hub, token } = saved;
  link.start();
  await until(() => link.state.phase === 'connected', 'phone not connected');
  const paired = await api('link');
  assert.equal(paired.pairing, false);
  assert.deepEqual(paired.worlds.map(w => [w.id, w.appWorld, w.connected, w.hub.id]), [[world, true, true, hub]]);
  assert.deepEqual(bot.assembly.mounted.map(w => w.id), [world]);

  link.send(question);
  await until(() => result && evolution().afterCalls > afterSay, 'missing phone_say receipt or end_turn');
  assert.equal(afterSay - beforeSay, 1, 'shadow observes phone_say once before the next request');
  assert.deepEqual(sayRequest.tools.filter(tool => ['phone_say', 'coodock_use'].includes(tool.name)).map(t => t.name), ['phone_say']);
  const receipt = JSON.parse(result.output.split('\n')[0]);
  assert.deepEqual(receipt, { world_id: world, operation_id: callId, action: 'phone_say', phase: 'completed', outcome: 'succeeded', evidence: 'chat_dom' });
  assert.deepEqual([...document.querySelectorAll('.chat-list .msg.coo .line')].map(node => node.textContent), [answer]);

  const { events } = await api('events?archive=1');
  const inputs = events.filter(e => e.type === world + '.message');
  const replies = events.filter(e => e.type === world + '.self' && e.meta.kind === 'say');
  assert.equal(inputs.length, 1);
  assert.equal(replies.length, 1);
  const [input] = inputs, [reply] = replies;
  assert.deepEqual([input.source, input.origin, input.meta.source_kind, input.meta.reply_channel, input.meta.text], [world, 'external', 'phone', world, question]);
  assert.deepEqual([reply.source, reply.contextDelivery, reply.meta.source_kind, reply.meta.reply_channel],
    [world, 'archive-only', 'phone_receipt', 'none']);
  for (const [key, value] of Object.entries(receipt)) assert.equal(reply.meta[key], value);
  assert.ok(!(await api('events')).events.some(e => e.cursor === reply.cursor));
  const history = await link.history();
  assert.deepEqual(history.filter(m => m.from === 'phone' && ['say', 'user'].includes(m.kind)).map(m => m.text ?? m.beats[0].text), [question, answer]);
  assert.equal(evolution().mode, 'shadow');
  assert.equal(evolution().failOpenErrors, 0);
  assert.equal(evolution().activeInjected, 0);

  // The self event is an archive, not a second example. "observed" means a DOM
  // row was written. The device does not report a human read acknowledgement.
  const review = new DatabaseSync(reviewDb(loaded.dataDir), { readOnly: true });
  try {
    const rows = review.prepare(`SELECT source, reply, basis, surface, final, operation
      FROM observations WHERE tool = 'phone_say'`).all();
    assert.deepEqual(rows.map(row => ({ ...row })), [{
      source: 'coolink', reply: world, basis: 'delivery', surface: 'mobile', final: 'observed', operation: null,
    }]);
  } finally { review.close(); }

  await api(`link/hubs/${hub}/remove`, 'POST');
  await until(() => !link.paired && link.state.phase === 'offline', 'phone still paired');
  assert.ok(saved === null);
  const revoked = await api('link');
  assert.deepEqual(revoked.hubs, []);
  assert.deepEqual(revoked.worlds, []);
  assert.equal(bot.assembly.mounted.length, 0);
  const denied = await fetch(`http://${address}/api/events`, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(denied.status, 401);

  t.diagnostic(JSON.stringify({ link: state.link, bot: coo.id, input: input.cursor, archive: reply.cursor,
    receipt, historyLines: history.length, observedPhoneCalls: afterSay - beforeSay, evolution: evolution(), revoked: denied.status }));
});
