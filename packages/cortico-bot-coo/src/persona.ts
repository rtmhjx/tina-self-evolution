/**
 * Coo adds a Git workspace, a deployment-local notebook and optional tool review to Cormini.
 * Tool definitions are rebuilt when a World changes. User prompts remain deployment files.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EventEnvelope, PrefixSegment, SessionDecl, SystemPrefixContext, ToolDef, WorldLifecycleEvent } from 'cortico/core/types.ts';
import { readTextFile } from 'cortico/core/util.ts';
import type { Cormini, GitAuthor, WorkspaceGit } from './cormini.ts';
import { workspaceDescription } from './model-text.ts';
import type { deploymentMemory } from './tina-memory.ts';
import type { deploymentEvolution } from './tina-evolution.ts';

/** The workspace file that goes into the prefix as Coo's notes on the person. */
export const PARTNER_FILE = 'PARTNER.md';
/** The workspace directory for details about the person that PARTNER.md leaves out; Coo reads them when needed. */
export const PARTNER_DIR = 'partner';
/** Heads the partner segment: the segment is the whole file on every request, so its length is paid each time. */
export const PARTNER_NOTE = `${PARTNER_FILE} appears in full in the prefix. Longer files in ${PARTNER_DIR}/ are available on demand.`;
/** The workspace file for what Coo promised and what it left unfinished. */
export const TODO_FILE = 'todo.md';
/** The workspace directory for what Coo has set aside; the prefix listing shows it as one line. */
export const ARCHIVE_DIR = 'archive';
/** Goes into the prefix right before the workspace listing, where the file names are all Coo sees of its files. */
export const MEMORY_NOTE = `Bot workspace files persist. ${TODO_FILE} can hold commitments. ${ARCHIVE_DIR}/ is folded in the listing and remains searchable.`;
/** Commits of Coo's own writes. */
export const AUTHOR_COO: GitAuthor = { name: 'coo', email: 'coo@persona.local' };
/** Commits the app makes on its own: the snapshot at start. */
export const AUTHOR_APP: GitAuthor = { name: 'coopanion', email: 'app@persona.local' };
/** What the workspace's `.gitignore` holds besides Cormini's own line: the binaries Coo saves stay out of the history. */
const IGNORED = 'blobs/';
/** Tags made by `snapshot`: the workspace as each version of the app first found it. */
export const SNAPSHOT_TAG = (version: string) => `start-${version}`;
const TAG_MESSAGE = (version: string) => `The workspace as version ${version} found it`;
const START_COMMIT = 'Changes from before this start';

/** Write tools and the receipt each starts with when it succeeded (Cormini's workspaceTools.ts and blobs.ts). */
const WRITES: Record<string, { ok: string; verb: string }> = {
  write_file: { ok: '[written] ', verb: 'wrote' },
  edit_file: { ok: '[edited] ', verb: 'edited' },
  append_file: { ok: '[appended] ', verb: 'appended to' },
  delete_file: { ok: '[deleted] ', verb: 'deleted' },
  move_file: { ok: '[moved] ', verb: 'moved' },
  save_blob: { ok: '[saved] ', verb: 'saved' },
};

/**
 * The arguments and options of a Git call on the repository at `dir`. Git variables that would point the call at
 * another repository are dropped, as WorkspaceGit drops them.
 */
function gitCall(dir: string, args: string[]): [string[], { cwd: string; env: NodeJS.ProcessEnv }] {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i.test(k)));
  return [['-C', dir, '-c', 'safe.directory=*', '-c', 'core.fsmonitor=false', ...args], { cwd: dir, env }];
}

/** Takes `blobs/` out of the repository and leaves the files: a workspace may have committed it before it was ignored. */
const UNTRACK = ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', IGNORED];

/** Adds `blobs/` to the workspace's `.gitignore`; false when it was there already. */
function ignoreBlobs(dir: string): boolean {
  const ignore = join(dir, '.gitignore');
  const lines = existsSync(ignore) ? readTextFile(ignore).split(/\r?\n/) : [];
  if (lines.includes(IGNORED)) return false;
  appendFileSync(ignore, `${lines.length && lines.at(-1) !== '' ? '\n' : ''}${IGNORED}\n`, 'utf8');
  return true;
}

/** Whether `arrangePartner` would move anything in `dir`. */
function partnerAstray(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const lower = entry.name.toLowerCase();
    if (entry.isFile()) return lower === PARTNER_DIR || (lower === PARTNER_FILE.toLowerCase() && entry.name !== PARTNER_FILE);
    return entry.isDirectory() && lower === PARTNER_DIR && entry.name !== PARTNER_DIR;
  });
}

/**
 * Puts the partner notes where this Persona reads them. Top-level entries whose names differ from `PARTNER.md` or
 * `partner/` only in letter case (possible on a case-sensitive file system) are merged in: such a file is renamed to
 * PARTNER.md, or appended to it under a line naming it when PARTNER.md exists; such a directory's entries move into
 * partner/. A file named `partner` moves into the directory as `partner/partner`. partner/ exists afterwards.
 * Returns whether anything moved.
 */
export function arrangePartner(dir: string): boolean {
  let moved = false;
  const names = () => readdirSync(dir);
  for (const name of names()) {
    if (name === PARTNER_FILE || name.toLowerCase() !== PARTNER_FILE.toLowerCase() || !statSync(join(dir, name)).isFile()) continue;
    if (names().includes(PARTNER_FILE)) {
      appendFileSync(join(dir, PARTNER_FILE), `

--- merged from ${name} ---
${readTextFile(join(dir, name))}`, 'utf8');
      unlinkSync(join(dir, name));
    } else {
      renameSync(join(dir, name), join(dir, PARTNER_FILE));
    }
    moved = true;
  }
  const target = join(dir, PARTNER_DIR);
  if (names().includes(PARTNER_DIR) && statSync(target).isFile()) {
    const held = join(dir, `${PARTNER_DIR}.moving`);
    renameSync(target, held);
    mkdirSync(target);
    renameSync(held, join(target, PARTNER_DIR));
    moved = true;
  }
  for (const name of names()) {
    if (name === PARTNER_DIR || name.toLowerCase() !== PARTNER_DIR || !statSync(join(dir, name)).isDirectory()) continue;
    if (!names().includes(PARTNER_DIR)) {
      renameSync(join(dir, name), target);
    } else {
      for (const entry of readdirSync(join(dir, name))) {
        const free = existsSync(join(target, entry)) ? `${name}-${entry}` : entry;
        renameSync(join(dir, name, entry), join(target, free));
      }
      rmdirSync(join(dir, name));
    }
    moved = true;
  }
  mkdirSync(target, { recursive: true });
  return moved;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `YYYY-MM-DD Ddd` and `HH:MM` of an event's `ts`, in the offset it carries: the deployment's local time. */
function wallClock(ts: string): { day: string; time: string } {
  const day = ts.slice(0, 10);
  const [y, m, d] = day.split('-').map(Number);
  return { day: `${day} ${WEEKDAYS[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]}`, time: ts.slice(11, 16) };
}

/**
 * The line that opens a delivered batch: how many external events it holds and when they happened, from the
 * earliest to the latest `ts` (delivery order is not time order), with the date on every batch.
 */
export function deliveryLine(events: readonly EventEnvelope[]): string {
  const times = events.map((e) => e.ts).sort((a, b) => Date.parse(a) - Date.parse(b));
  const first = wallClock(times[0]!);
  const last = wallClock(times[times.length - 1]!);
  const when = first.day !== last.day ? `${first.day} ${first.time} – ${last.day} ${last.time}`
    : first.time === last.time ? `${first.day} ${first.time}` : `${first.day} ${first.time}–${last.time}`;
  return `[system] ${events.length} new event${events.length === 1 ? '' : 's'}, ${when}.`;
}

/** Coo's Persona class on `Base`, Cormini as the staged Cortico has it. */
export function coopanionPersona(Base: typeof Cormini) {
  return class CoopanionPersona extends Base {
    private notes?: ReturnType<typeof deploymentMemory>;
    private evolution?: ReturnType<typeof deploymentEvolution>;

    private instructions?: string;

    configureTina(notes: ReturnType<typeof deploymentMemory>, evolution: ReturnType<typeof deploymentEvolution>, instructions?: string) {
      this.instructions = instructions;
      this.notes = notes;
      this.evolution = evolution;
    }

    override async systemSegments(ctx: SystemPrefixContext): Promise<PrefixSegment[]> {
      const prefix = this.instructions === undefined ? await super.systemSegments(ctx)
        : [{ title: 'Tina', text: this.instructions }];
      if (this.notes) prefix.push(...await this.notes.prefix());
      return prefix;
    }

    override onDelivery(ctx: { events: EventEnvelope[] }): void {
      this.evolution?.delivered(ctx.events);
      super.onDelivery(ctx);
    }

    override onBatchEnd(): void {
      this.evolution?.end();
      super.onBatchEnd();
    }

    override declareSessions(): SessionDecl[] {
      const declarations = super.declareSessions();
      const evolution = this.evolution;
      if (evolution) {
        for (const decl of declarations) {
          // Keep the live outputTap getter. Each rebuild includes newly mounted World tools.
          const assemble = decl.tools.bind(decl);
          decl.tools = () => assemble().map(evolution.observe);
        }
      }
      return declarations;
    }

    /** Commits wait for the one before: Git's index takes one writer, and a turn often writes several files. */
    private commits: Promise<unknown> = Promise.resolve();
    /** The start snapshot; a tool that writes waits for it, so the tag holds the workspace as the version found it. */
    private snapshotted: Promise<void> = Promise.resolve();
    /** Set once the start snapshot has run Git. */
    private gitRuns = false;

    private get git(): WorkspaceGit {
      return this.memory.git;
    }

    /** Whether Git runs here, so the workspace has a history. */
    gitAvailable(): boolean {
      return this.gitRuns || this.git.available();
    }

    protected override partnerDocFile(): string {
      return join(this.memoryDir, PARTNER_FILE);
    }

    protected override partnerDoc(): string {
      return `${PARTNER_NOTE}

${super.partnerDoc() || `(${PARTNER_FILE} is empty.)`}`;
    }

    // A missing PARTNER.md renders as an empty optional segment. The constitution is needed at boot.
    protected override prefixResidentFiles(): string[] {
      return super.prefixResidentFiles().filter(file => file !== this.partnerDocFile());
    }

    protected override memoryNote(): string {
      const lines = [MEMORY_NOTE];
      if (this.notes?.enabled) lines.push('mem_note saves versioned notes. mem_ledger stores task state.');
      if (this.notes?.tools.some(t => t.name === 'self_memory_patch')) lines.push('self_memory_patch changes the next SELF.md prefix.');
      if (this.evolution?.tools.length) lines.push('tina_review reports local tool evidence for this model.');
      return lines.join('\n');
    }

    /**
     * Brings the repository in line with this Persona: `blobs/` ignored and untracked, then whatever is
     * not committed yet committed and tagged `start-<version>` the first time `version` runs; then the partner
     * notes are arranged (`arrangePartner`) and that is committed on its own, so the tag holds the workspace as it
     * was. Run once at start, before Coo writes anything; without Git only the arranging runs. A failure is logged
     * and the app starts without that step.
     *
     * With a repository already there and the notes in place, which is every start but the first and a few after an
     * update, the Git calls run beside the rest of the start: each is a process of its own, near 0.1 s on Windows.
     */
    snapshot(version: string): Promise<void> {
      if (!existsSync(join(this.memoryDir, '.git')) || partnerAstray(this.memoryDir)) this.snapshotNow(version);
      else {
        try {
          arrangePartner(this.memoryDir);
        } catch (err) {
          console.warn('[persona] arranging the partner notes failed', err);
        }
        this.snapshotted = this.tagStartAsync(version).catch(() => this.snapshotNow(version));
      }
      return this.snapshotted;
    }

    private snapshotNow(version: string): void {
      const git = this.git;
      git.ensureRepo();
      const repo = git.status().repo;
      if (repo) this.tagStart(version);
      try {
        if (arrangePartner(this.memoryDir) && repo) git.commitAll('Move partner notes into PARTNER.md and partner/', AUTHOR_APP);
      } catch (err) {
        console.warn('[persona] arranging the partner notes failed', err);
      }
    }

    /** What `tagStart` does, without blocking; rejects on the first Git call that fails. */
    private async tagStartAsync(version: string): Promise<void> {
      const run = promisify(execFile);
      const git = async (...args: string[]) => (await run('git', ...gitCall(this.memoryDir, args))).stdout.trim();
      const as = ['-c', `user.name=${AUTHOR_APP.name}`, '-c', `user.email=${AUTHOR_APP.email}`];
      const tag = SNAPSHOT_TAG(version);
      const known = await git('tag', '--list', tag) !== '';
      this.gitRuns = true;
      // while it stayed ignored since this version's first start, blobs/ cannot have come back in
      if (ignoreBlobs(this.memoryDir) || !known) await git(...UNTRACK);
      await git('add', '-A');
      if (await git('status', '--porcelain') !== '') await git(...as, 'commit', '-m', known ? START_COMMIT : `checkpoint「${tag}」`);
      if (!known) await git(...as, 'tag', '-a', tag, '-m', TAG_MESSAGE(version));
    }

    /** `blobs/` ignored and untracked, then the start commit or tag; a Git failure is logged. */
    private tagStart(version: string): void {
      const git = this.git;
      try {
        ignoreBlobs(this.memoryDir);
        const [args, options] = gitCall(this.memoryDir, UNTRACK);
        execFileSync('git', args, { ...options, stdio: 'ignore' });
        const tag = SNAPSHOT_TAG(version);
        if (git.listTags().some((t) => t.name === tag)) git.commitAll(START_COMMIT, AUTHOR_APP);
        else git.tag(tag, TAG_MESSAGE(version), AUTHOR_APP);
      } catch (err) {
        // runs at build time, before the Core exists; Cormini's Git warnings fall back to the console the same way
        console.warn('[workspaceGit] snapshot failed', err);
      }
    }

    protected override tools(): ToolDef[] {
      const tools = super.tools().map(workspaceDescription).map((t) => (WRITES[t.name] ? this.committed(t, WRITES[t.name]!) : t));
      return [...tools, ...(this.notes?.tools ?? []), ...(this.evolution?.tools ?? [])];
    }

    protected override mainTailTools(): ToolDef[] {
      return super.mainTailTools().map(workspaceDescription);
    }

    /** The tool, committing the workspace after each call that succeeded. */
    private committed(base: ToolDef, { ok, verb }: { ok: string; verb: string }): ToolDef {
      return {
        ...base,
        handler: async (args, ctx) => {
          // the repository exists before the first write, so its first commit (checkpoint0) holds the workspace as it was
          await this.snapshotted;
          this.git.ensureRepo();
          const out = await base.handler(args, ctx);
          if (typeof out === 'string' && out.startsWith(ok)) {
            const message = `Coo ${verb} ${String(args.path ?? args.from ?? '')}`.trim();
            const run = () => this.git.commitAllAsync(message, AUTHOR_COO);
            this.commits = this.commits.then(run, run);
            await this.commits;
          }
          return out;
        },
      };
    }

    // Loading a session, including after an upgrade, is not a user task.
    // Pending events and configured timers wake the Core through its normal bus.
    override onOpening(): void {}

    protected override worldLifecycleNotice(event: WorldLifecycleEvent): string {
      if (event.kind === 'start-failed') return `[system] The World "${event.label}" failed to start and is not running this time: ${event.reason}`;
      if (event.kind === 'failed') return `[system] The World "${event.label}" hit an error while running and was turned off; it is not running this time: ${event.reason}`;
      const what = event.kind === 'visibility'
        ? (event.visible ? 'is visible to you again' : 'is hidden from you; its events no longer reach you')
        : event.kind === 'mounted' ? 'is on' : event.kind === 'unmounted' ? 'is off' : 'restarted';
      return `[system] The World "${event.label}" ${what}.`;
    }

    protected override deliveryNotice(externals: EventEnvelope[]): string {
      return deliveryLine(externals);
    }

    protected override pressureNote(): string {
      return '[system] A context handoff is near. It keeps a note about the latest part of this session.';
    }

    override onStallsRecovered({ count, quietMs }: { count: number; quietMs: number }): string | null {
      if (count < 2) return null;
      const span = quietMs >= 60_000 ? `about ${Math.round(quietMs / 60_000)} min` : `about ${Math.round(quietMs / 1000)} s`;
      return `[system] You got stuck ${count} times and could not speak for ${span}; it was not your choice. You can speak again now.`;
    }

    protected override handoffNoteLines(): string[] {
      return [
        `[system] Context handed off. The latest session note is in ${this.lastHandoffFile ?? 'handoffs/'}. `,
        'Only the latest section retains calls and receipts. A speaking call alone does not show whether it was received.',
      ];
    }

    protected override softCapHint(): string | null {
      return Number.isFinite(this.caps.soft) ? '[system] This batch reached the configured request reminder.' : null;
    }

    protected override prefixFolds(): Array<{ prefix: string; line: (n: number) => string }> {
      return [
        { prefix: 'handoffs/', line: (n) => `handoffs/ (${n} handoff notes; list_files with dir handoffs lists them all)` },
        { prefix: 'blobs/', line: (n) => `blobs/ (${n} binary files; list_files with dir blobs lists them all, read_file shows an image)` },
        { prefix: `${ARCHIVE_DIR}/`, line: (n) => `${ARCHIVE_DIR}/ (${n} archived files; list_files with dir ${ARCHIVE_DIR} lists them all)` },
      ];
    }
  };
}

export type CoopanionPersona = InstanceType<ReturnType<typeof coopanionPersona>>;
