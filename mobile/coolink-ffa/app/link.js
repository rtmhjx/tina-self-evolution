/**
 * The computer Coo lives in: finding it, pairing with it, the connection, and what the screens read from it and change on
 * it. The conversation itself goes through this app's World (world/, bundled into /gen/link.js), which runs here in the
 * page and reaches Core over Cortico Link; history and shared settings come from Core's public HTTP routes (docs/link.md).
 *
 * `mock.js` answers the same calls from a script, for the preview.
 */
import { readMarket } from './market.js';
import { LINK_PATH, LINK_PORT, PROMPTS, conversation, coolinkDefinition, runLinkBody } from '/gen/link.js';
import { parseEndpoint, subprotocolSocketLink } from './endpoint.js';
import { T as S } from './text.js';

/** A gap shorter than this is not worth putting Coo to sleep for. */
const GRACE_MS = 8000;
/** While the person is looking at a sleeping Coo, the computer is tried this often; otherwise the library's own growing pauses hold. */
const EAGER_MS = 3000;
const TIMEOUT_MS = 8000;
/** A phone paired just now takes over from the one before it, once Core has noticed that one is gone: 30 s if it was cut off. */
const TAKEOVER_MS = 45_000, TAKEOVER_RETRY_MS = 4000;
const PET = 'world:desktop-pet', CUA = 'world:desktop-pet:cua', K = 'worlds.desktop-pet';
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const endpointOf = (address) => parseEndpoint(address, { linkPort: LINK_PORT, linkPath: LINK_PATH });

/**
 * `phone`: `figure()`, `front()`, `notifies()` as world/world.ts reads them. `keep`: `get()`, `set(v)` for the pairing.
 * `native`: the shell's `scan(found) → Promise`, where there is one.
 */
export function createLink({ ffa, phone, keep, native, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket }) {
  const APP = { id: 'coolink', name: 'CooLink', version: native?.version || '0.0.0' };
  const heard = new Map();
  const emit = (type, d) => {
    let acknowledged = false;
    for (const fn of heard.get(type) ?? []) if (fn(d) === true) acknowledged = true;
    return acknowledged;
  };
  let paired = keep.get();
  /** What the computers announce themselves as, by id. */
  const names = new Map();
  let state = { phase: 'offline', computer: paired?.computer ?? null };
  let body = null, world = null, host = null, online = false, pairedAt = 0, graceTimer = 0, cursor = 0, paused = null, watch = 0;
  const setState = (s) => { state = { ...state, ...s }; emit('state', state); };

  /* ---------- this app's World ---------- */
  const lent = {
    ...phone,
    hubLoginUntil: () => ffa?.loginUntil ?? 0,
    say: (beats) => emit('say', beats.map((b) => ({ text: b.text, actions: b.actions, anchors: b.anchors }))),
    ask: (q) => emit('ask', q),
    act: (actions) => emit('act', actions),
    status: (s) => emit('status', s && { kind: s.kind, text: s.kind === 'think' ? '' : [s.text, s.detail, s.count > 1 ? `×${s.count}` : ''].filter(Boolean).join(' ') }),
    activity: (steps, ms) => { const named = named_(steps); if (named.length) emit('activity', { steps: named, ms }); },
    started: (h) => { host = h; up(); void shared(); },
    stopped() { host = null; if (online && body) { setState({ phase: 'connecting' }); clearTimeout(graceTimer); graceTimer = setTimeout(lost, GRACE_MS); } },
  };
  const definition = coolinkDefinition(lent, (w) => { world = w; });
  /** Steps the conversation has a name for; the rest are not told. */
  const named_ = (steps) => steps.map((s) => S.step[s]).filter(Boolean);

  function start() {
    if (!paired || body) return;
    const ep = () => endpointOf(paired.computer.address);
    const original = paired.computer.address;
    const failed = new Set();
    const socket = subprotocolSocketLink({ url: () => ep().wsUrl, token: paired.token, WebSocketImpl });
    setState({ phase: 'connecting', computer: paired.computer });
    clearTimeout(graceTimer); graceTimer = setTimeout(lost, GRACE_MS);
    body = runLinkBody({
      definition, package: { name: 'cortico-world-coolink-app', version: APP.version }, appWorld: true, token: paired.token,
      coreUrl: () => ep().httpBase,
      async connect() {
        if (failed.size) await fallback(original, failed);
        const address = paired.computer.address;
        try { return await socket(); }
        catch (err) { failed.add(address); throw err; }
      },
      readFile: (path) => PROMPTS[path] ?? '',
      onState: (s, detail) => {
        online = s === 'online';
        if (online) { failed.clear(); up(); } else if (s === 'offline' || s === 'connecting') {
          if (state.phase === 'connected') setState({ phase: 'connecting' });
          if (!graceTimer && state.phase !== 'offline') graceTimer = setTimeout(lost, GRACE_MS);
        } else if (s === 'rejected') void refused(detail);
      },
    });
    clearInterval(watch);
    let tried = Date.now();
    watch = setInterval(() => {
      if (state.phase === 'offline' && phone.front() && Date.now() - tried > EAGER_MS) { tried = Date.now(); body?.retry(); }
      const now = host?.paused?.() ?? false; if (host && now !== paused) { paused = now; emit('paused', paused); }
    }, 700);
  }
  /** Reached, and this app's World is running there: only now can it be talked to. */
  function up() { if (!online || !host) return; clearTimeout(graceTimer); graceTimer = 0; if (state.phase !== 'connected') setState({ phase: 'connected' }); }
  /** Still trying in the background; the address may have changed with the network. */
  function lost() { graceTimer = 0; setState({ phase: 'offline' }); if (online) emit('problem', S.switchedOff); else void relocate(); }
  async function stop() { clearTimeout(graceTimer); graceTimer = 0; clearInterval(watch); const b = body; body = null; host = null; await b?.stop(); }
  async function refused(detail) {
    await stop();
    // the phone was removed on the computer: there is nothing left to keep of the pairing
    if (detail?.code === 'token') { paired = null; keep.set(null); setState({ phase: 'offline', computer: null }); emit('unpaired'); return; }
    const taken = detail?.code === 'world-taken', fresh = Date.now() - pairedAt < TAKEOVER_MS;
    if (taken && fresh) { setTimeout(start, TAKEOVER_RETRY_MS); return; }
    setState({ phase: 'offline' });
    emit('problem', detail?.code === 'version' ? S.versions : taken ? (pairedAt ? S.stillTaken : S.otherPhone) : detail?.message ?? '');
  }

  /* ---------- finding and pairing ---------- */
  const ask = (address, path, body) => {
    const { httpBase } = endpointOf(address);
    return fetchImpl(`${httpBase}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS), ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  };
  /** A broadcast can be copied by anyone, so a computer at a new address proves it is the paired one before the token goes there. */
  async function proves(address) {
    const enc = new TextEncoder(), nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const key = await crypto.subtle.importKey('raw', enc.encode(hex(await crypto.subtle.digest('SHA-256', enc.encode(paired.token)))), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const want = hex(await crypto.subtle.sign('HMAC', key, enc.encode(nonce)));
    const res = await ask(address, '/api/link/prove', { hub: paired.hub, nonce });
    return res.ok && (await res.json()).proof === want;
  }
  // The existing pairing remains authoritative, even when Hub suggests another route.
  async function fallback(original, failed) {
    const before = paired, running = body;
    const routes = new Set();
    for (const raw of [...(ffa?.linkCandidates ?? []), original]) {
      try {
        const candidate = endpointOf(raw);
        if (candidate.secure && !failed.has(candidate.address) && candidate.address !== before.computer.address) routes.add(candidate.address);
      } catch { /* ignore malformed candidates */ }
    }
    for (const address of routes) {
      const ok = await proves(address).catch(() => false);
      if (before !== paired || running !== body) throw new Error('pairing changed');
      if (!ok) continue;
      paired = { ...before, computer: { ...before.computer, address } };
      keep.set(paired);
      setState({ computer: paired.computer });
      return;
    }
    failed.clear();
  }
  async function relocate() {
    if (!native?.scan || !paired) return;
    try { if (endpointOf(paired.computer.address).secure) return; } catch { /* relocate broken address */ }
    await native.scan(async (c) => {
      if (!paired || c.id !== paired.computer.id || c.address === paired.computer.address || state.phase === 'connected') return;
      try { if (!await proves(c.address)) return; } catch { return; }
      paired = { ...paired, computer: { ...paired.computer, address: c.address } };
      keep.set(paired);
      setState({ computer: paired.computer });
      body?.retry();
    });
  }

  /* ---------- Core's own routes ---------- */
  async function api(path, payload, signal) {
    const at = host?.coreApi?.();
    if (!at) throw new Error('not connected');
    const res = await fetchImpl(`${at.url}${path}`, { signal, headers: { ...at.headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }) });
    if (!res.ok) throw new Error(`${path} ${res.status}`);
    return res.headers.get('content-type')?.includes('json') ? res.json() : res;
  }
  let deskShown = false;
  /** What this phone shares with the desktop pet, when Core has one: how the person is called, what wakes Coo, computer use. */
  async function shared() {
    try {
      const groups = await api('/api/config'), of = (id) => (Array.isArray(groups) ? groups : groups.groups ?? []).find((g) => (g.group?.id ?? g.id) === id)?.values;
      const pet = of(PET), cua = of(CUA);
      deskShown = !!pet;
      if (pet) world?.configure({ user: pet[`${K}.user`] ?? '', wakeOn: ['none', 'poke', 'all'].includes(pet[`${K}.touch.wakeOn`]) ? pet[`${K}.touch.wakeOn`] : 'poke' });
      const own = world?.settings ?? {};
      emit('settings', { user: own.user ?? '', wake: own.wakeOn ?? 'poke', cua: cua?.[`${K}.cua.enabled`] === true, cuaConfirmed: cua?.[`${K}.cua.risksConfirmed`] === true, hasCua: !!cua });
    } catch (err) { console.warn(err); }
  }
  async function picturesOf(images = []) {
    return Promise.all(images.map(async (im) => { try { return URL.createObjectURL(await (await api(`/api/blob?handle=${encodeURIComponent(im.ref)}`)).blob()); } catch { return null; } })).then((l) => l.filter(Boolean));
  }
  /** The conversation's lines as the page draws them. */
  async function drawn(lines) {
    const asked = new Map(), out = [];
    for (const { ts, from, item } of lines) {
      const at = { ts, from };
      if (item.kind === 'user') out.push({ ...at, kind: 'user', text: item.text, via: item.via === 'voice' ? 'voice' : from === 'desk' ? 'desk' : 'chat', images: await picturesOf(item.images) });
      else if (item.kind === 'say') out.push({ ...at, kind: 'say', beats: item.beats.map((b) => ({ text: b.text, mood: b.mood?.zh })) });
      else if (item.kind === 'ask') { const m = { ...at, kind: 'ask', askId: item.askId, question: item.question, options: item.options, over: true }; asked.set(item.askId, m); out.push(m); } else if (item.kind === 'answer') {
        const q = asked.get(item.askId), text = item.index === undefined ? item.text : q?.options[item.index];
        if (q) q.chosen = item.index;
        if (text) out.push({ ...at, kind: 'user', text, via: from === 'desk' ? 'desk' : 'chat', images: [] });
      } else if (item.kind === 'touch' && item.touch) out.push({ ...at, kind: 'touch', touch: item.touch.kind });
      else if (item.kind === 'figure' && item.figure.kind !== 'failed') out.push({ ...at, kind: 'touch', text: item.figure.kind === 'dress' ? S.dressed : S.worn(item.figure.name.zh ?? '') });
      else if (item.kind === 'activity') { const steps = named_(item.steps); if (steps.length) out.push({ ...at, kind: 'activity', steps, ms: item.ms }); }
    }
    return out;
  }

  return {
    on(type, fn) { heard.set(type, [...(heard.get(type) ?? []), fn]); return this; },
    get state() { return state; },
    async market() {
      const current = host;
      if (!current || state.phase !== 'connected') throw new Error('offline');
      const at = current.coreApi?.();
      if (!at) throw new Error('offline');
      const groups = await readMarket(async (path, signal) => {
        const response = await fetchImpl(at.url + path, {
          method: 'GET', headers: at.headers, signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
        });
        if (!response.ok) throw response;
        return response.json();
      });
      if (current !== host || state.phase !== 'connected') throw new Error('offline');
      return groups;
    },
    get paired() { return !!paired; },
    start,
    async connect(computer) {
      if (paired && (computer.id === paired.computer.id || !computer.id)) {
        if (computer.address && computer.address !== paired.computer.address) {
          const ok = await proves(computer.address).catch(() => false);
          if (!ok) { emit('pair', computer); return; }
          paired = { ...paired, computer: { ...paired.computer, name: computer.name || paired.computer.name, address: endpointOf(computer.address).address } };
          keep.set(paired);
          setState({ computer: paired.computer });
        }
        if (body) { setState({ phase: 'connecting' }); clearTimeout(graceTimer); graceTimer = setTimeout(lost, GRACE_MS); body.retry(); } else start();
        return;
      }
      emit('pair', computer);
    },
    async disconnect() { await stop(); setState({ phase: 'offline' }); },
    /** Finds computers on the network one by one; resolves when it has listened long enough. */
    scan: async (found) => { await native?.scan?.((c) => { names.set(c.id, c.name); found(c); }); },
    canScan: !!native?.scan,
    /** What answers at `address`, or null. */
    async look(address) {
      try {
        const ep = endpointOf(address);
        const i = await (await ask(ep.address, '/api/link/info')).json();
        if (!i?.id) return null;
        return { id: i.id, name: names.get(i.id) ?? i.name ?? ep.displayHost, address: ep.address };
      } catch { return null; }
    },
    /** By the code on the computer's screen (scan.js). It lists every address that computer has, and any one may be a dead end from here. */
    async pairBy({ addresses, core, code }) {
      const looks = addresses.map(async (a) => { const c = await this.look(a); if (c?.id !== core) throw new Error(a); return c; });
      const computer = await Promise.any(looks).catch(() => null);
      return computer ? { ...await this.pair(computer, code), computer } : { ok: false, why: 'unreachable' };
    },
    async pair(computer, code) {
      let ep, res;
      try {
        ep = endpointOf(computer.address);
        res = await ask(ep.address, '/api/link/pair', { code, app: APP, device: native?.device ?? 'phone' });
      } catch { return { ok: false, why: 'unreachable' }; }
      if (!res.ok) return { ok: false, why: res.status === 429 ? 'wait' : 'code' };
      const { token, hub, core } = await res.json();
      await stop();
      pairedAt = Date.now();
      paired = { token, hub, computer: { id: core.id, name: computer.name || core.name || ep.displayHost, address: ep.address } };
      keep.set(paired);
      return { ok: true };
    },

    send(text, { images = [], via = 'chat' } = {}) { if (via === 'voice' && !images.length) world?.speech(text); else world?.message(text, images); },
    answer: (q, a) => world?.answer(q.askId, a),
    touch: (d) => world?.touch(d.kind),
    figure: (another) => { if (state.phase === 'connected') world?.figureChanged(another); },
    presence(front) { world?.presence(); if (front) body?.retry(); },
    get paused() { return paused; },
    pause: async (on) => { await api(`/api/run/${on ? 'pause' : 'resume'}`, {}); },
    /** `user`, `wake`, `cua`: on the desktop pet's settings when Core has it, else this World's own. */
    async change(p) {
      if ('user' in p || 'wake' in p) world?.configure({ ...('user' in p ? { user: p.user } : {}), ...('wake' in p ? { wakeOn: p.wake } : {}) });
      if (deskShown && ('user' in p || 'wake' in p)) await api('/api/config', { group: PET, values: { ...('user' in p ? { [`${K}.user`]: p.user } : {}), ...('wake' in p ? { [`${K}.touch.wakeOn`]: p.wake } : {}) } });
      if ('cua' in p) await api('/api/config', { group: CUA, values: { [`${K}.cua.enabled`]: p.cua } });
    },
    refresh: shared,
    project(status, append) {
      return projectConsole({ api, url: endpointOf(paired.computer.address).httpBase, token: paired.token, WS: WebSocketImpl, status, append });
    },
    async history() { const { events, latest } = await api('/api/events?archive=1&limit=400'); cursor = latest ?? 0; return drawn(conversation(events)); },
    /** Lines since the last look that were not said on this phone; its own are drawn as they happen. */
    async news() {
      const { events, latest } = await api(`/api/events?archive=1&from=${cursor + 1}&limit=200`);
      cursor = Math.max(cursor, latest ?? cursor);
      return drawn(conversation(events).filter((l) => l.from === 'desk'));
    },
  };
}

// One subscription per visible console. Only stored events render, never WS history or local echoes.
export function projectConsole({ api, url, token, WS, status, append }) {
  let socket = null, retry, timeout, poll, cursor, busy = false, stopped = false, healthy = false;
  let delay = 1000;
  let controller;
  function show() {
    status(socket?.readyState !== 1 ? S.consoleRetry : healthy ? S.consoleLive : S.consoleSync);
  }
  async function read() {
    if (busy || stopped) return;
    clearTimeout(poll);
    busy = true;
    controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let next = 1000;
    try {
      const path = '/api/events?limit=100' + (cursor == null ? '' : '&from=' + (cursor + 1));
      const { signal } = controller;
      const { events, latest, hasMore } = await api(path, undefined, signal);
      if (stopped) return;
      for (const event of events) {
        if (cursor == null || event.cursor > cursor) { append(event); cursor = event.cursor; }
      }
      if (hasMore) next = 0;
      else cursor = Math.max(cursor ?? 0, latest);
      if (!healthy) { healthy = true; show(); }
    } catch {
      if (stopped) return;
      healthy = false;
      status(S.consoleReadError);
      next = 3000;
    } finally {
      clearTimeout(deadline);
      busy = false;
      if (!stopped) poll = setTimeout(read, next);
    }
  }
  function connect() {
    let ws = null;
    function lost() {
      if (stopped || socket !== ws) return;
      socket = null;
      clearTimeout(timeout);
      ws?.close();
      show();
      retry = setTimeout(connect, delay);
      delay = Math.min(30000, delay * 2);
    }
    try {
      ws = new WS(url.replace(/^http/, 'ws') + '/ws/providers/world%3Aconsole/panels/chat', ['cortico', 'token.' + token]);
    } catch { lost(); return; }
    socket = ws;
    timeout = setTimeout(lost, TIMEOUT_MS);
    ws.onclose = ws.onerror = lost;
    ws.onopen = () => {
      if (socket !== ws) return;
      clearTimeout(timeout);
      try { ws.send(JSON.stringify({ type: 'hello', name: 'CooLink' })); } catch { lost(); return; }
      show();
    };
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      delay = 1000;
      if (frame?.kind === 'rejected') status(S.consoleRejected + frame.text);
      if (frame?.type === 'msg' && !frame.history) void read();
    };
  }
  connect();
  void read();
  return {
    send(text) {
      if (text.length > 4000) { status(S.consoleLong); return false; }
      if (socket?.readyState !== 1) { show(); return false; }
      try { socket.send(JSON.stringify({ type: 'msg', text })); show(); return true; }
      catch { socket.onerror(); return false; }
    },
    close() {
      stopped = true;
      controller?.abort();
      clearTimeout(poll); clearTimeout(retry); clearTimeout(timeout);
      const old = socket; socket = null; old?.close();
    },
  };
}
