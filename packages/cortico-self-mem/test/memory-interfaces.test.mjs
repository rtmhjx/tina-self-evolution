import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { SelfMemPersona } from '../src/cortico-bot.mjs';
import { RemoteSelfMemClient, createSelfMemHttpServer } from '../src/http-server.mjs';
import { createCleanup, stopChildProcess } from './_helpers.mjs';

const cli = fileURLToPath(new URL('../bin/self-mem.mjs', import.meta.url));
const stdio = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
const restricted = ['mem_search', 'mem_read', 'mem_note', 'mem_ledger'];
const cleanEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(?:CORTICO_)?SELF_MEM_/.test(name)));

function child(t, args, { env = {}, input = '', listening = false } = {}) {
  const proc = spawn(process.execPath, args, { env: { ...cleanEnv, ...env }, stdio: 'pipe' });
  createCleanup(t).defer(() => stopChildProcess(proc));
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`Process timeout: ${args[0]}`)); }, 30000);
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    proc.stdout.setEncoding('utf8').on('data', (data) => {
      stdout += data;
      const url = listening && stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\s/);
      if (url) { clearTimeout(timer); resolve(url[1]); }
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || listening) reject(new Error(`Unexpected exit ${code}: ${stderr}`));
      else resolve(stdout);
    });
    proc.stdin.end(input);
  });
}

async function mcp(t, args, requests, env = {}) {
  const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n') + '\n';
  const output = await child(t, args, { input, env });
  const messages = output.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(messages.length, requests.length);
  return messages.map((message, index) => {
    assert.equal(message.id, index);
    assert.equal(message.error, undefined, message.error?.message);
    return message.result;
  });
}

test('local CLI stores and reads Git revisions using v2 receipts, even with inherited remote settings', async (t) => {
  const root = createCleanup(t).tempDir();
  const dir = join(root, 'selected');
  const run = async (cmd, args, input) => JSON.parse(await child(t, [cli, cmd, '--dir', dir, '--agent', 'mobile', ...args], {
    input,
    env: { SELF_MEM_URL: 'http://127.0.0.1:1', SELF_MEM_AUTHORITY_DIR: join(root, 'unused'), SELF_MEM_DEVICE_DIR: join(root, 'other') },
  }));
  const initial = await run('note', ['--id', 'example', '--title', 'test', '--stdin'], 'first local observation');
  assert.equal(initial.ref, 'note:example');
  assert.match(initial.rev, /^[a-f0-9]{12,64}$/);
  const next = await run('note', ['--id', initial.ref, '--append', '--stdin'], 'revised observation');
  assert.notEqual(initial.rev, next.rev);
  const current = await run('read', ['--ref', initial.ref]);
  assert.match(current.content, /first local observation/);
  assert.match(current.content, /revised observation/);
  assert.equal(current.revisions.length, 2);
  const old = await run('read', ['--ref', initial.ref, '--rev', initial.rev]);
  assert.equal(old.content, 'first local observation');
  assert.ok(initial.rev.startsWith(old.rev));
});

test('MCP selected tools and four prompt routes agree, session targets cannot change ledger ownership', async (t) => {
  const dir = createCleanup(t).tempDir();
  const params = (name, args = {}) => ['tools/call', { name, arguments: args }];
  const results = await mcp(t, [cli, 'mcp', '--dir', dir, '--tool-surface', 'v2', '--agent', 'neon', '--no-self-patch'], [
    ['initialize'], ['tools/list'], ['session_start', { agentId: 'main', includeSeed: true }],
    ['resources/read', { uri: 'selfmem://self/canvas' }], ['prompts/get', { name: 'self-mem' }],
    params('self_memory_patch'), params('mem_ledger', { action: 'append', text: 'my ledger' }),
    params('mem_ledger', { action: 'append', text: 'shared ledger', agentId: 'main' }),
    params('mem_bookmark'), ['session_start', { includeGuide: false }],
  ], { SELF_MEM_URL: 'http://127.0.0.1:1' });
  assert.deepEqual(results[1].tools.map((tool) => tool.name), restricted);
  for (const body of [results[0].instructions, results[2].text, results[3].contents[0].text, results[4].messages[0].content.text]) {
    for (const name of restricted) assert.ok(body.includes(name), name);
    assert.doesNotMatch(body, /self_memory_patch|mem_timeline|mem_bookmark|mem_recall_unpromoted/);
  }
  const decoded = (i) => JSON.parse(results[i].content[0].text);
  assert.equal(decoded(5).error, 'UNKNOWN_TOOL');
  assert.equal(decoded(6).ref, 'bot:neon');
  assert.equal(decoded(7).error, 'LEDGER_READ_ONLY');
  assert.equal(decoded(8).error, 'UNKNOWN_TOOL');
  assert.doesNotMatch(results[9].text, /mem_ledger|self_memory_patch/);
  const [owner, write] = await mcp(t, [stdio, '--dir', dir, '--tool-surface=v2', '--allow-cross-ledger-write'], [
    ['initialize'], params('mem_ledger', { action: 'append', text: 'delegated', agentId: 'main' }),
  ]);
  assert.match(owner.instructions, /self_memory_patch/);
  assert.equal(JSON.parse(write.content[0].text).ref, 'bot:main');
});

test('MCP leaves the ledger intact after a missing field or stale write and exposes the current revision', async (t) => {
  const dir = createCleanup(t).tempDir();
  const call = (args) => ['tools/call', { name: 'mem_ledger', arguments: args }];
  const results = await mcp(t, [stdio, '--dir', dir, '--tool-surface=v2', '--ledger-mode=wal'], [
    ['tools/list'],
    call({ action: 'replace', text: '## current\nkeep' }),
    call({ action: 'set', section: 'current' }),
    call({ action: 'replace', text: '', expectedRevision: '0000000000000000' }),
    call({ action: 'read' }),
  ]);
  const schema = results[0].tools.find((tool) => tool.name === 'mem_ledger').inputSchema;
  assert.equal(schema.properties.expectedRevision.type, 'string');
  assert.match(schema.properties.old.description, /whole ledger/);
  const [saved, missing, stale, read] = results.slice(1).map((r) => JSON.parse(r.content[0].text));
  assert.equal(results[2].isError, true);
  assert.equal(missing.error, 'MISSING_LEDGER_TEXT');
  assert.equal(results[3].isError, true);
  assert.equal(stale.error, 'LEDGER_REVISION_CONFLICT');
  assert.equal(stale.currentRevision, saved.revision);
  assert.equal(read.revision, saved.revision);
  assert.equal(read.content.trim(), '## current\nkeep');
});

test('HTTP CLI honors disable-rollback without changing the default health response', async (t) => {
  const dir = createCleanup(t).tempDir();
  const url = await child(t, [cli, 'serve', '--dir', dir, '--port', '0', '--disable-rollback'], { listening: true });
  const client = new RemoteSelfMemClient({ baseUrl: url });
  assert.equal((await client.health()).capabilities, undefined);
  assert.deepEqual((await client.health({ includeCapabilities: true })).capabilities, { allowRollback: false, allowSelfPatch: true });
  const response = await fetch(`${url}/v1/rollback`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'ROLLBACK_DISABLED');
});

test('a read-only remote canvas narrows both MCP and mounted Persona without removing notes', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir();
  const srv = createSelfMemHttpServer({ dataDir: join(root, 'store'), token: '', allowSelfPatch: false });
  cleanup.defer(() => srv.close());
  const { url } = await srv.listen(0);
  const persona = new SelfMemPersona({ rootDir: root, dataDir: join(root, 'persona'),
    config: { selfMem: { remoteUrl: url, toolSurface: 'v2' } } });
  cleanup.defer(() => persona.dispose());
  await persona.start();
  assert.deepEqual(persona.tools().map(({ name }) => name), restricted);
  assert.doesNotMatch(JSON.stringify(await persona.systemSegments()), /self_memory_patch/);
  await assert.rejects(persona.writePromptDoc('selfMem.canvas', 'no grant'), { code: 'CANVAS_READ_ONLY' });
  const receipt = await persona.facet.toolkit.call('mem_note', { content: 'owner-visible observation' });
  const [info, list] = await mcp(t, [stdio, '--remote-url', url, '--tool-surface', 'v2'], [['initialize'], ['tools/list']]);
  assert.deepEqual(list.tools.map(({ name }) => name), restricted);
  assert.doesNotMatch(info.instructions, /self_memory_patch/);
  assert.equal((await srv.mem.readRef(receipt.ref)).content, 'owner-visible observation');
  await assert.rejects(persona.facet.toolkit.call('mem_read', { ref: receipt.ref, rev: '' }), { code: 'INVALID_REV' });
  const empty = await fetch(`${url}/v1/read?ref=${receipt.ref}&rev=`);
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error, 'INVALID_REV');
  for (const endpoint of ['/v1/self/patch', '/v1/rollback']) {
    const res = await fetch(url + endpoint, { method: 'POST', body: '{}' });
    assert.equal(res.status, 403);
    await res.text();
  }
});

test('a redirected memory POST never forwards a personal record to a second recipient', async (t) => {
  const cleanup = createCleanup(t);
  const listen = async (handler) => {
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.defer(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    return `http://127.0.0.1:${server.address().port}`;
  };
  let forwarded = 0;
  const target = await listen((_req, res) => { forwarded++; res.end('{}'); });
  const origin = await listen((_req, res) => { res.writeHead(307, { Location: target }); res.end(); });
  const client = new RemoteSelfMemClient({ baseUrl: origin });
  await assert.rejects(client.addNote({ content: 'synthetic event' }));
  assert.equal(forwarded, 0);
});
