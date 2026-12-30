import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');

test('full-stack-setup skill ships with frontmatter and a complete 6-package map', async () => {
  const pkg = JSON.parse(await read('../package.json'));
  assert.ok(pkg.files.includes('skills'), 'package.json files allowlist must cover skills/');
  const skill = await read('../skills/full-stack-setup/SKILL.md');
  assert.match(skill, /^---\r?\nname: full-stack-setup\r?\ndescription: .+\r?\n---\r?\n/);
  for (const name of [
    'cortico-world-self-evolution',
    'cortico-world-peer-stream',
    'cortico-world-hot-change',
    'cortico-self-mem',
    'cortico-self-evo',
    'cortico-swarm-cli',
  ]) {
    assert.ok(skill.includes(name), `guide must mention ${name}`);
  }
  for (const hint of [
    'allowSelfPatch: false',
    'assignmentRev',
    'world_hot_change',
    'workspace_job',
    'peer_report',
    'artifactCheck',
    'WORKSPACE_INPUT_REWRITTEN',
    'callback-receiver',
  ]) {
    assert.ok(skill.includes(hint), `guide must cover ${hint}`);
  }
  assert.ok(skill.length < 24000, 'cold skill must stay lean');
});

test('skill entries are linked from workspace SKILL.md, README and CHANGELOG', async () => {
  const [workspaceSkill, readme, changelog] = await Promise.all([
    read('../skills/workspace/SKILL.md'),
    read('../README.md'),
    read('../CHANGELOG.md'),
  ]);
  assert.ok(workspaceSkill.includes('full-stack-setup/SKILL.md'));
  assert.ok(readme.includes('skills/full-stack-setup/SKILL.md'));
  assert.match(changelog, /## 3\.5\.3[\s\S]*full-stack-setup/);
});

test('full-stack-setup skill avoids host paths and private identifiers', async () => {
  const skill = await read('../skills/full-stack-setup/SKILL.md');
  const forbidden = [
    ['/', 'home', '/'].join(''),
    ['/', 'mnt', '/'].join(''),
    ['C:', '\\', 'Users', '\\'].join(''),
    ['ti', 'na'].join(''),
    ['ne', 'on'].join(''),
    ['car', 'bon'].join(''),
    ['coo', 'dock'].join(''),
  ];
  for (const needle of forbidden) {
    assert.equal(skill.toLowerCase().includes(needle.toLowerCase()), false, `forbidden token leaked: ${needle}`);
  }
  assert.equal(/(?<![a-z0-9])w(?:-\d+|\d{2,})(?!\d)/i.test(skill), false, 'internal task id leaked');
});

test('setup distinguishes discovery, registration and receipts without a prescribed workflow', async () => {
  const guides = await Promise.all(['workspace', 'full-stack-setup'].map(name => read(`../skills/${name}/SKILL.md`)));
  for (const guide of guides) {
    assert.match(guide, /catalog.+本地注册项.+market.+扩展市场/);
    assert.doesNotMatch(guide, /默认原则|先去|从零手搓|runtime-patches|world_operator/);
  }
  assert.match(guides[1], /accepted.+回调已接收.+done.+自报/);
});
