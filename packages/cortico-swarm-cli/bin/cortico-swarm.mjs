#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { fmtRounds } from '../src/board-html.mjs';
import {
  assertLoopbackHost,
  collectBoardSnapshot,
  createWorktree,
  DEFAULT_BOARD_HOST,
  DEFAULT_BOARD_POLL_MS,
  DEFAULT_BOARD_PORT,
  diffWorktree,
  dispatchTask,
  downSwarm,
  initSwarm,
  listWorktrees,
  removeWorktree,
  runDoctor,
  startBoardServer,
  statusSwarm,
  swarmError,
  upSwarm,
} from '../src/index.mjs';

const PKG_META = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  } catch {
    return { name: 'cortico-swarm-cli', version: '4.0.0' };
  }
})();

const BOOLEAN_FLAGS = new Set([
  'json',
  'force',
  'allow-large-fleet',
  'worktree',
  'wait',
  'keep-branch',
  'once',
  'help',
  'version',
]);

function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '-v') {
      opts.version = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    if (eqIdx < 0 && BOOLEAN_FLAGS.has(key)) {
      opts[key] = true;
      continue;
    }
    const nextVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[++i];
    if (nextVal === undefined) {
      throw swarmError('INVALID_ARGS', `Missing value for --${key}`);
    }
    if (BOOLEAN_FLAGS.has(key)) {
      opts[key] = nextVal !== 'false' && nextVal !== '0';
    } else {
      opts[key] = nextVal;
    }
  }
  return { positionals, opts };
}

function usageText(runtime) {
  return [
    `${PKG_META.name} v${PKG_META.version}`,
    '',
    'Usage: cortico-swarm <command> [options]',
    '',
    'Commands:',
    '  init      [--dir <path>] [--preset <id|path.json>] [--workers <n>] [--base-port <port>] [--force] [--allow-large-fleet] [--json]',
    '            flagship/workers rounds.soft and rounds.hard default to 0 (unset).',
    '  doctor    [--dir <path>] [--json]',
    '  up        [--dir <path>] [--mode mock|byok] [--worktree] [--repo <path>] [--json]',
    ...(runtime.help ?? []),
    '  down      [--dir <path>] [--json]',
    '  status    [--dir <path>] [--json]',
    '  worktree  <create|list|diff|remove> [--worker <id>] [--repo <path>] [--keep-branch] [--json]',
    '  dispatch  --worker <id> --task <id> [--kind dispatch|steer|revise|cancel] --goal <text>',
    '            [--dir <path>] [--worktree] [--repo <path>] [--wait] [--timeout-sec <n>] [--json]',
    '            [--expected-epoch <n>] [--expected-assignment-rev <n>] [--expected-report-seq <n>]',
    '            [--max-hops <n>]  Omit to inherit. New assignments default to unset (0).',
    '  board     [--dir <path>] [--host 127.0.0.1] [--port 7780] [--poll-ms 2000] [--devices <path>] [--once] [--json]',
    '  help      Show this help message',
  ].join('\n');
}

function toIntOpt(val, name) {
  if (val === undefined) return undefined;
  const num = Number(val);
  if (!Number.isSafeInteger(num)) {
    throw swarmError('INVALID_ARGS', `--${name} must be an integer; got ${val}`);
  }
  return num;
}

function printHumanResult(command, result) {
  if (command === 'init') {
    console.log(`[cortico-swarm init] initialized ${result.swarmDir} (${result.totalNodes} nodes: 1 flagship + ${result.workerCount} workers, bindHost=${result.bindHost}, basePort=${result.basePort})`);
    for (const node of [result.flagship, ...result.workers]) {
      console.log(`  - ${node.id} rounds ${fmtRounds(node.rounds)}`);
    }
    if (result.windowsAclHints?.length) {
      console.log('Windows ACL hints:');
      for (const hint of result.windowsAclHints) console.log(`  ${hint}`);
    }
    return;
  }
  if (command === 'doctor') {
    console.log(`[cortico-swarm doctor] status=${result.status} node=${result.checks.node.version} git=${result.checks.git.ok ? 'ok' : 'missing'}`);
    const dh = (result.optionalPackages || []).find((p) => p.name === 'cortico-world-device-hands');
    if (dh) {
      console.log(`  optional cortico-world-device-hands: ${dh.found ? `found (${dh.source}${dh.version ? `, v${dh.version}` : ''})` : `optional (not installed; ${dh.hint})`}`);
    }
    return;
  }
  if (command === 'up') {
    const ids = Object.keys(result.services || {}).join(', ');
    console.log(`[cortico-swarm up] mode=${result.mode} running (${ids})`);
    return;
  }
  if (command === 'status') {
    console.log(`[cortico-swarm status] mode=${result.mode} running=${result.runningCount}/${result.totalConfigured ?? result.nodes.length} episodes=${result.episodes.count}`);
    for (const node of result.nodes) {
      const limits = node.rounds ? ` rounds ${fmtRounds(node.rounds, node.roundsSource, node.configuredRounds)}` : '';
      console.log(`  - ${node.id} (${node.role}) pid=${node.pid} alive=${node.alive} url=${node.url}${limits}`);
    }
    for (const [id, rounds] of Object.entries(result.configuredRounds ?? {})) {
      if (!result.nodes.some((n) => n.id === id)) console.log(`  - ${id} rounds ${fmtRounds(rounds, 'config')}`);
    }
    return;
  }
  if (command === 'down') {
    console.log(`[cortico-swarm down] stopped ${result.stopped.length} service(s)`);
    return;
  }
  if (command === 'worktree') {
    if (result.reports) {
      for (const r of result.reports) {
        console.log(`[${r.worker}] branch=${r.branch} dirty=${r.dirty}`);
        if (r.diffStat) console.log(r.diffStat);
      }
    } else if (result.worktrees) {
      for (const wt of result.worktrees) {
        console.log(`${wt.worker}\t${wt.branch}\t${wt.worktreePath}`);
      }
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
    return;
  }
  if (command === 'dispatch' || command === 'result') {
    const report = result.completion;
    const fence = result.fence ?? report ?? {};
    const task = fence.taskId ?? result.taskId ?? result.task ?? 'unknown';
    const kind = result.dispatch?.kind ?? command;
    console.log(stripVTControlCharacters(`[cortico-swarm ${command}] worker=${result.worker} task=${task} kind=${kind} rev=${fence.assignmentRev ?? '—'} epoch=${fence.epoch ?? '—'} hop=${fence.hop ?? '—'}`));
    const status = report?.status ?? result.dispatch?.status ?? 'pending';
    const acceptance = report?.acceptance?.outcome || 'pending';
    console.log(stripVTControlCharacters(`status=${status}${report?.awaitingAsync ? ' awaitingAsync=true' : ''} acceptance=${acceptance}`));
    if (report?.summary) console.log(stripVTControlCharacters(String(report.summary)));
    return;
  }
  if (command === 'board') {
    const s = result.swarm || {};
    const ds = result.deviceSafety || {};
    console.log(`[cortico-swarm board] mode=${s.mode} online=${s.runningCount}/${s.totalConfigured} episodes=${result.episodes?.count ?? 0} selfMem=${result.selfMem?.status} worktrees=${result.worktrees?.count ?? 0} deviceSafety=${ds.status || 'none configured'}`);
    for (const node of result.fleet || []) {
      console.log(`  - ${node.id} (${node.role}) status=${node.status} task=${node.activeTaskId || 'none'} fence=(rev=${node.assignmentRev},epoch=${node.epoch},hop=${node.hop},seq=${node.reportSeq}) rounds ${fmtRounds(node.rounds, node.roundsSource, node.configuredRounds)}`);
    }
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

export async function runCli(argv = process.argv.slice(2), runtime = {}) {
  let command = '';
  let jsonMode = argv.includes('--json');

  try {
    const { positionals, opts } = parseArgs(argv);
    command = positionals[0] || '';
    jsonMode = Boolean(opts.json);

    if (opts.version) {
      const out = { name: PKG_META.name, version: PKG_META.version };
      console.log(jsonMode ? JSON.stringify(out) : `${PKG_META.name}@${PKG_META.version}`);
      return 0;
    }

    if (!command || command === 'help' || opts.help) {
      console.log(usageText(runtime));
      return 0;
    }

    let result;
    if (command === 'init') {
      result = initSwarm({
        dir: opts.dir,
        preset: opts.preset,
        workers: toIntOpt(opts.workers, 'workers') ?? 2,
        basePort: toIntOpt(opts['base-port'], 'base-port'),
        force: Boolean(opts.force),
        allowLargeFleet: Boolean(opts['allow-large-fleet']),
      });
    } else if (command === 'doctor') {
      result = await runDoctor({
        dir: opts.dir,
        explicitDir: opts.dir !== undefined,
      });
    } else if (command === 'up') {
      result = await (runtime.upSwarm ?? upSwarm)({
        dir: opts.dir,
        mode: opts.mode || 'mock',
        worktree: Boolean(opts.worktree),
        repo: opts.repo,
        modelUrl: opts['model-url'],
        model: opts.model,
        ttlSec: toIntOpt(opts['ttl-sec'], 'ttl-sec'),
      });
    } else if (command === 'down') {
      result = await (runtime.downSwarm ?? downSwarm)({ dir: opts.dir });
    } else if (command === 'status') {
      result = await (runtime.statusSwarm ?? statusSwarm)({ dir: opts.dir });
    } else if (command === 'worktree') {
      const sub = positionals[1];
      if (sub === 'create') {
        result = createWorktree({ worker: opts.worker, repo: opts.repo, baseRef: opts.base });
      } else if (sub === 'list') {
        result = listWorktrees({ repo: opts.repo });
      } else if (sub === 'diff') {
        result = diffWorktree({ worker: opts.worker, repo: opts.repo, baseRef: opts.base });
      } else if (sub === 'remove') {
        result = removeWorktree({ worker: opts.worker, repo: opts.repo, keepBranch: Boolean(opts['keep-branch']) });
      } else {
        throw swarmError('INVALID_ARGS', 'Usage: cortico-swarm worktree <create|list|diff|remove> [--worker <id>] [--repo <path>]');
      }
    } else if (command === 'result' && runtime.resultTask) {
      result = await runtime.resultTask({
        dir: opts.dir,
        worker: opts.worker,
        task: opts.task || opts['task-id'],
        wait: Boolean(opts.wait),
        timeoutSec: toIntOpt(opts['timeout-sec'], 'timeout-sec'),
      });
    } else if (command === 'dispatch') {
      result = await (runtime.dispatchTask ?? dispatchTask)({
        kind: opts.kind ?? 'dispatch',
        dir: opts.dir,
        worker: opts.worker,
        task: opts.task || opts['task-id'],
        goal: opts.goal,
        text: opts.text,
        worktree: Boolean(opts.worktree),
        repo: opts.repo,
        assignmentRev: toIntOpt(opts['assignment-rev'], 'assignment-rev'),
        expectedEpoch: toIntOpt(opts['expected-epoch'], 'expected-epoch'),
        expectedAssignmentRev: toIntOpt(opts['expected-assignment-rev'], 'expected-assignment-rev'),
        expectedReportSeq: toIntOpt(opts['expected-report-seq'], 'expected-report-seq'),
        hop: toIntOpt(opts.hop, 'hop'),
        maxHops: toIntOpt(opts['max-hops'], 'max-hops'),
        holdMs: toIntOpt(opts['hold-ms'], 'hold-ms'),
        wait: Boolean(opts.wait),
        timeoutSec: toIntOpt(opts['timeout-sec'], 'timeout-sec'),
      });
    } else if (command === 'board') {
      if (opts.once) {
        if (opts.host !== undefined) {
          assertLoopbackHost(opts.host, 'board host');
        }
        result = await collectBoardSnapshot({
          swarmDir: opts.dir,
          repoDir: opts.repo,
          selfEvoAuditPath: opts['self-evo-audit'],
          devicesPath: opts.devices,
        });
      } else {
        const boardHandle = await startBoardServer({
          swarmDir: opts.dir,
          host: opts.host || DEFAULT_BOARD_HOST,
          port: toIntOpt(opts.port, 'port') ?? DEFAULT_BOARD_PORT,
          pollMs: toIntOpt(opts['poll-ms'], 'poll-ms') ?? DEFAULT_BOARD_POLL_MS,
          repoDir: opts.repo,
          selfEvoAuditPath: opts['self-evo-audit'],
          devicesPath: opts.devices,
        });
        if (jsonMode) {
          console.log(JSON.stringify({
            ok: true,
            mode: boardHandle.mode,
            host: boardHandle.host,
            port: boardHandle.port,
            url: boardHandle.url,
            pollMs: boardHandle.pollMs,
            swarmDir: boardHandle.swarmDir,
          }));
        } else {
          console.log(`[cortico-swarm board] read-only UI listening on ${boardHandle.url} (poll=${boardHandle.pollMs}ms, press Ctrl+C to stop)`);
        }
        await new Promise((resolveStop) => {
          let stopping = false;
          const onSignal = async () => {
            if (stopping) return;
            stopping = true;
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
            await boardHandle.close();
            resolveStop();
          };
          process.on('SIGINT', onSignal);
          process.on('SIGTERM', onSignal);
        });
        return 0;
      }
    } else {
      throw swarmError('UNKNOWN_COMMAND', `Unknown command: ${command}`);
    }

    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printHumanResult(command, result);
    }
    return result?.ok === false ? 1 : 0;
  } catch (err) {
    const payload = {
      ok: false,
      error: err?.code || 'CLI_ERROR',
      message: err instanceof Error ? err.message : String(err),
      ...(err?.plan ? { plan: err.plan } : {}),
    };
    if (jsonMode) {
      console.error(JSON.stringify(payload, null, 2));
    } else {
      console.error(`Error [${payload.error}]: ${payload.message}`);
    }
    return 1;
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
