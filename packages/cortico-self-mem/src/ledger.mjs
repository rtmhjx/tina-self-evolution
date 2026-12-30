import { RUNTIME } from './model-text.mjs';
import { checkLedgerRevision, ledgerWriteArgs } from './write-input.mjs';
import { isSqliteBusyError } from './vendor/shared/gitmem-shared.mjs';
import {
  DEFAULT_LEDGER_MAX_CHARS,
  LEDGER_ENTRY,
  botRelPath,
  charCount,
  computeRevision,
  fail,
  normalizeRev,
  normalizeText,
  setMarkdownSection,
  sliceLines1Based,
} from './core-helpers.mjs';
import {
  WindowLedgerStore,
  appendLedgerText,
  findClosestLedgerSnippet,
  parseLedgerSections,
  replaceLedgerSnippet,
} from './ledger-wal.mjs';

function setLedgerSection(base, section, text) {
  return setMarkdownSection(base, section, text, 'ledger');
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export {
  appendLedgerText,
  setLedgerSection,
  findClosestLedgerSnippet,
  replaceLedgerSnippet,
};

export const ledgerMethods = {
  _ledgerAgent(agentId) {
    return normalizeText(agentId || this.agentId || 'default') || 'default';
  },

  _getLedgerStore() {
    if (!this._ledgerStore) {
      this._ledgerStore = new WindowLedgerStore(this.ledgerDbPath, {
        maxChars: this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS,
      });
    }
    return this._ledgerStore;
  },

  async _withWalRetry(fn) {
    const attempts = Math.max(1, Number(this.lockRetry?.maxAttempts) || 6);
    const baseDelay = Number(this.lockRetry?.baseDelayMs) || 50;
    const maxDelay = Number(this.lockRetry?.maxDelayMs) || 1000;
    for (let attempt = 1; ; attempt++) {
      try {
        return fn();
      } catch (err) {
        if (!isSqliteBusyError(err) || attempt >= attempts) throw err;
        const delay = Math.min(maxDelay, baseDelay * (2 ** (attempt - 1))) + Math.floor(Math.random() * 40);
        await sleepMs(delay);
      }
    }
  },

  async _ensureWalLedgerHydrated(targetAgentId) {
    const store = this._getLedgerStore();
    if (store.isInitialized(targetAgentId)) return store;
    const entry = await this._readLedgerEntry(targetAgentId, 'HEAD');
    await this._withWalRetry(() => store.initFromGit(targetAgentId, {
      exists: entry.exists,
      content: entry.content,
      gitRev: entry.rev,
    }));
    return store;
  },

  async _readLedgerEntry(targetAgentId, rev = 'HEAD') {
    const relPath = botRelPath(targetAgentId, LEDGER_ENTRY);
    try {
      const entry = await this.shared.readBotEntry({ targetBotId: targetAgentId, rev: normalizeRev(rev) });
      return {
        exists: true,
        content: String(entry.content ?? '').replace(/\r\n/g, '\n'),
        relPath,
        rev: entry.rev || null,
      };
    } catch (err) {
      if (err.code === 'ENTRY_NOT_FOUND') return { exists: false, content: '', relPath, rev: null };
      throw err;
    }
  },

  async _ledgerView(targetAgentId, rev = 'HEAD') {
    const cleanRev = normalizeRev(rev);
    const maxChars = this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS;
    if (this.ledgerMode === 'wal' && cleanRev === 'HEAD') {
      const store = await this._ensureWalLedgerHydrated(targetAgentId);
      const view = store.readLedger(targetAgentId, { maxChars });
      return {
        ok: true,
        agentId: targetAgentId,
        ref: `bot:${targetAgentId}`,
        path: botRelPath(targetAgentId, LEDGER_ENTRY),
        exists: view.exists,
        content: view.content,
        revision: view.revision,
        maxChars: view.maxChars,
        usedChars: view.usedChars,
        remainingChars: view.remainingChars,
        usagePct: view.usagePct,
        rev: !view.dirty && view.lastGitRev ? String(view.lastGitRev).slice(0, 12) : null,
        ledgerMode: 'wal',
        dirty: view.dirty,
      };
    }
    const entry = await this._readLedgerEntry(targetAgentId, cleanRev);
    const usedChars = charCount(entry.content);
    const usagePct = maxChars > 0 ? Number(((usedChars / maxChars) * 100).toFixed(1)) : 0;
    return {
      ok: true,
      agentId: targetAgentId,
      ref: `bot:${targetAgentId}`,
      path: entry.relPath,
      exists: entry.exists,
      content: entry.content,
      revision: computeRevision(entry.content),
      maxChars,
      usedChars,
      remainingChars: Math.max(0, maxChars - usedChars),
      usagePct,
      rev: entry.rev ? String(entry.rev).slice(0, 12) : null,
    };
  },

  async readLedger({ agentId, startLine, endLine, tailLines } = {}) {
    const targetAgentId = this._ledgerAgent(agentId);
    await this.ensureReady(targetAgentId, { syncIndex: false });
    const view = await this._ledgerView(targetAgentId);
    const sliced = sliceLines1Based(view.content, { startLine, endLine, tailLines });
    if (!sliced.sliced) return view;
    return {
      ...view,
      content: sliced.content,
      totalLines: sliced.totalLines,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      sliced: true,
    };
  },

  async readLedgerSection({ agentId, section, heading } = {}) {
    const targetAgentId = this._ledgerAgent(agentId);
    const secName = section ?? heading ?? '';
    await this.ensureReady(targetAgentId, { syncIndex: false });
    if (this.ledgerMode === 'wal') {
      const store = await this._ensureWalLedgerHydrated(targetAgentId);
      return store.getSection(targetAgentId, secName);
    }
    const view = await this._ledgerView(targetAgentId);
    const wanted = String(secName || '').trim().replace(/^#+\s*/, '').toLowerCase();
    if (!wanted) throw fail('INVALID_SECTION', 'section heading must be non-empty');
    const sec = parseLedgerSections(view.content).find((s) => !s.isPreamble && s.heading.toLowerCase() === wanted);
    return sec
      ? { exists: true, agentId: targetAgentId, sectionKey: sec.sectionKey, heading: sec.heading, body: sec.body, version: 1, revHash: computeRevision(`${sec.heading}\n${sec.body}`), updatedAtMs: null }
      : { exists: false, agentId: targetAgentId, sectionKey: wanted, heading: String(secName).trim(), body: '', version: 0, revHash: computeRevision(''), updatedAtMs: null };
  },

  async setLedgerSection({
    agentId,
    section,
    heading,
    body,
    newText,
    expectedVersion = null,
    expectedRevHash = null,
    expectedRevision,
    commandId = null,
    summary = '',
    reason = 'agent_ledger_set_section',
  } = {}) {
    const secName = section ?? heading ?? '';
    const contentText = newText !== undefined ? newText : body;
    return this.patchLedger({
      agentId,
      mode: 'set',
      section: secName,
      newText: contentText,
      summary,
      expectedRevision,
      expectedVersion,
      expectedRevHash,
      commandId,
      reason,
    });
  },

  async updateLedger(opts = {}) {
    return this.patchLedger(opts);
  },

  async patchLedger(args = {}) {
    const {
      agentId, section, summary = '', expectedVersion = null, expectedRevHash = null,
      commandId = null, reason = 'agent_ledger_patch',
    } = args;
    const action = String(args.mode ?? args.action ?? 'replace').trim().toLowerCase();
    if (action === 'read') return this.readLedger(args);
    if (!['replace', 'append', 'set'].includes(action)) throw fail('INVALID_MODE', 'mode must be "replace", "append", or "set"');
    const { newText, oldText, expectedRevision } = ledgerWriteArgs(action, args);
    const targetAgentId = this._ledgerAgent(agentId);
    await this.ensureReady(targetAgentId, { syncIndex: false });

    if (this.ledgerMode === 'wal') {
      const store = await this._ensureWalLedgerHydrated(targetAgentId);
      const maxChars = this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS;
      const res = await this._withWalRetry(() => store.patchDocument({
        agentId: targetAgentId,
        mode: action,
        section,
        oldText,
        newText,
        expectedRevision,
        expectedVersion,
        expectedRevHash,
        commandId,
        maxChars,
      }));
      return {
        ok: true,
        agentId: targetAgentId,
        mode: res.mode,
        path: botRelPath(targetAgentId, LEDGER_ENTRY),
        exists: res.exists,
        content: res.content,
        previousRevision: res.previousRevision,
        revision: res.revision,
        maxChars: res.maxChars,
        usedChars: res.usedChars,
        remainingChars: res.remainingChars,
        usagePct: res.usagePct,
        summary: String(summary || ''),
        reason: String(reason || 'agent_ledger_patch'),
        actor: targetAgentId,
        changed: res.changed,
        commit: null,
        fullCommit: null,
        operationId: commandId ?? null,
        status: res.changed ? 'normal' : 'unchanged',
        replayed: res.replayed === true,
        ledgerMode: 'wal',
        dirty: res.dirty,
        ...(res.version !== undefined ? { sectionVersion: res.version, sectionRevHash: res.revHash } : {}),
      };
    }

    const current = await this._ledgerView(targetAgentId);
    checkLedgerRevision(expectedRevision, current.revision);

    const base = current.content;
    let updated;
    if (action === 'set') {
      updated = setLedgerSection(base, section, newText);
    } else if (action === 'append') {
      updated = appendLedgerText(base, newText);
    } else if (!oldText || oldText.trim() === '*') {
      updated = newText.replace(/\r\n/g, '\n');
    } else {
      updated = replaceLedgerSnippet(base, oldText, newText, current.revision);
    }

    const maxChars = this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS;
    const usedChars = charCount(updated);
    if (usedChars > maxChars) {
      throw Object.assign(
        fail('LEDGER_FULL', `Ledger needs ${usedChars} characters. Limit ${maxChars}.`),
        { usedChars, maxChars }
      );
    }
    const usagePct = maxChars > 0 ? Number(((usedChars / maxChars) * 100).toFixed(1)) : 0;

    const result = {
      ok: true,
      agentId: targetAgentId,
      mode: action,
      path: current.path,
      exists: current.exists || updated !== base,
      content: updated,
      previousRevision: current.revision,
      revision: computeRevision(updated),
      maxChars,
      usedChars,
      remainingChars: Math.max(0, maxChars - usedChars),
      usagePct,
      summary: String(summary || ''),
      reason: String(reason || 'agent_ledger_patch'),
      actor: targetAgentId,
    };

    if (updated === base) {
      return { ...result, changed: false, commit: null, fullCommit: null, operationId: null, status: 'unchanged', replayed: false };
    }

    const receipt = await this.shared.writeBotEntry({
      botId: targetAgentId, content: updated,
      // Another writer may commit while this edit is being prepared.
      checkCurrent: expectedRevision
        ? (body) => checkLedgerRevision(expectedRevision, computeRevision(body.replace(/\r\n/g, '\n')))
        : undefined,
    });
    return {
      ...result,
      changed: true,
      commit: String(receipt.commitId).slice(0, 12),
      fullCommit: receipt.commitId,
      operationId: receipt.operationId,
      status: receipt.status || 'normal',
      replayed: receipt.replayed === true,
    };
  },

  async flushLedger({ agentId, force = false, targetPath = null, includeHeader = true } = {}) {
    const targetAgentId = this._ledgerAgent(agentId);
    if (this.ledgerMode !== 'wal') {
      await this.ensureReady(targetAgentId, { syncIndex: false });
      const view = await this._ledgerView(targetAgentId);
      if (targetPath) {
        const snap = this._getLedgerStore();
        await this._withWalRetry(() => snap.initFromGit(targetAgentId, { exists: view.exists, content: view.content, gitRev: view.rev }));
        snap.exportMarkdownSnapshot(targetAgentId, { targetPath, includeHeader });
      }
      return {
        ok: true,
        agentId: targetAgentId,
        flushed: false,
        changed: false,
        revision: view.revision,
        usedChars: view.usedChars,
        commit: view.rev,
        ledgerMode: 'git',
      };
    }

    await this.ensureReady(targetAgentId, { syncIndex: false });
    return this._flushWalLedger(targetAgentId, { force, targetPath, includeHeader });
  },

  // Closing rejects new requests before draining the already open WAL.
  async _flushWalLedger(targetAgentId, { force, targetPath, includeHeader }) {
    const store = await this._ensureWalLedgerHydrated(targetAgentId);
    const view = store.readLedger(targetAgentId, { maxChars: this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS });
    if (targetPath) {
      store.exportMarkdownSnapshot(targetAgentId, { targetPath, includeHeader });
    }
    if (!view.dirty && !force) {
      return {
        ok: true,
        agentId: targetAgentId,
        flushed: false,
        changed: false,
        revision: view.revision,
        usedChars: view.usedChars,
        commit: view.lastGitRev ? String(view.lastGitRev).slice(0, 12) : null,
        fullCommit: view.lastGitRev,
        ledgerMode: 'wal',
      };
    }

    const gitEntry = await this._readLedgerEntry(targetAgentId, 'HEAD');
    if (gitEntry.exists && gitEntry.content === view.content) {
      await this._withWalRetry(() => store.markFlushed(targetAgentId, { revision: view.revision, gitRev: gitEntry.rev }));
      return {
        ok: true,
        agentId: targetAgentId,
        flushed: false,
        changed: false,
        revision: view.revision,
        usedChars: view.usedChars,
        commit: gitEntry.rev ? String(gitEntry.rev).slice(0, 12) : null,
        fullCommit: gitEntry.rev,
        ledgerMode: 'wal',
      };
    }

    const receipt = await this.shared.writeBotEntry({ botId: targetAgentId, content: view.content });
    await this._withWalRetry(() => store.markFlushed(targetAgentId, { revision: view.revision, gitRev: receipt.commitId }));
    return {
      ok: true,
      agentId: targetAgentId,
      flushed: true,
      changed: true,
      path: gitEntry.relPath,
      revision: view.revision,
      usedChars: view.usedChars,
      maxChars: view.maxChars,
      commit: String(receipt.commitId).slice(0, 12),
      fullCommit: receipt.commitId,
      ledgerMode: 'wal',
    };
  },

  async flushAllLedgers({ force = false } = {}) {
    if (this.ledgerMode !== 'wal' || !this._ledgerStore) return [];
    const dirty = this._ledgerStore.dirtyAgents();
    if (!dirty.length && !force) return [];
    const results = [];
    for (const d of dirty) {
      results.push(await this._flushWalLedger(d.agentId, { force }));
    }
    return results;
  },

  _ledgerSection(ledger) {
    const heading = RUNTIME.ledger(ledger);
    const body = String(ledger.content || '').trim();
    return !ledger.exists || !body
      ? `${heading}\nNo entries.`
      : `${heading}\n${body}`;
  },
};
