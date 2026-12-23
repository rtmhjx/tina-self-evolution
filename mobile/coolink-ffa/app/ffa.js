/**
 * Minimal FFA Hub authentication & public endpoint resolver for CooLink.
 *
 * Reuses existing FFA Hub contracts without touching Cortico Link's World protocol:
 *  1. Host Login (`/v1/host-login/{begin,identity,acquire,logout}`) — browser / 8-char shortCode PKCE flow.
 *  2. Mobile Direct Login (`/v1/starpost-mobile/{start,code,authenticate,choose,authorize}`) — email + password/OTP PKCE flow.
 *
 * Security invariants:
 *  - Non-loopback Hub URLs must use `https://` with no embedded credentials.
 *  - FFA Hub credentials/verifiers live in their own isolated store (`native.ffa` on Android, never mixed into `coolink.pair`)
 *    and are NEVER forwarded to Cortico Core endpoints.
 */
import { isLoopbackHost, parseEndpoint, parsePairUri } from './endpoint.js';

export const DEFAULT_HUB_URL = 'https://ffahub.net';
const STORAGE_KEY = 'coolink.ffa.v1';
const B64U_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function toBase64Url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64U_CHARS[(n >> 18) & 63] + B64U_CHARS[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64U_CHARS[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64U_CHARS[n & 63];
  }
  return out;
}

const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

export function generateVerifier() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallengeS256(verifier) {
  return toBase64Url(await sha256Bytes(verifier));
}

export async function sha256Hex(verifier) {
  return toHex(await sha256Bytes(verifier));
}

export function normalizeHubBase(rawUrl) {
  const input = String(rawUrl || DEFAULT_HUB_URL).trim();
  const u = new URL(input);
  const loopback = isLoopbackHost(u.hostname);
  if ((u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) || u.username || u.password || u.search || u.hash) {
    throw new Error('FFA Hub 地址必须是有效的 HTTPS 根地址');
  }
  if (u.pathname && u.pathname !== '/') {
    throw new Error('FFA Hub 地址不能包含子路径');
  }
  return u.origin;
}

/**
 * Extracts any public Cortico Link endpoints or pairing URIs delivered by FFA Hub / account profile.
 */
export function extractDeliveredEndpoints(payload) {
  if (!payload || typeof payload !== 'object') return { endpoints: [], pairingUri: '' };
  const rawList = [];
  let pairingUri = '';
  const pushCandidate = (v) => {
    if (!v) return;
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s) return;
      if (!pairingUri && parsePairUri(s)) pairingUri = s;
      rawList.push(s);
    } else if (typeof v === 'object') {
      if (typeof v.pairingUri === 'string' && parsePairUri(v.pairingUri)) pairingUri = pairingUri || v.pairingUri.trim();
      for (const k of ['publicEndpoint', 'linkEndpoint', 'endpoint', 'url', 'address', 'baseUrl']) {
        if (typeof v[k] === 'string' && v[k].trim()) rawList.push(v[k].trim());
      }
    }
  };

  for (const k of ['pairingUri', 'publicEndpoint', 'linkEndpoint', 'coolinkEndpoint', 'baseUrl']) {
    pushCandidate(payload[k]);
  }
  if (Array.isArray(payload.endpoints)) payload.endpoints.forEach(pushCandidate);
  if (Array.isArray(payload.computers)) payload.computers.forEach(pushCandidate);
  if (payload.session && typeof payload.session === 'object') {
    const sub = extractDeliveredEndpoints(payload.session);
    if (sub.pairingUri && !pairingUri) pairingUri = sub.pairingUri;
    rawList.push(...sub.endpoints);
  }

  const seen = new Set();
  const endpoints = [];
  for (const item of rawList) {
    const pair = parsePairUri(item);
    const target = pair ? pair.addresses[0] : item;
    try {
      const ep = parseEndpoint(target);
      if (!seen.has(ep.httpBase)) {
        seen.add(ep.httpBase);
        endpoints.push(ep.httpBase);
      }
    } catch {
      /* ignore non-Link service URLs */
    }
  }
  return { endpoints, pairingUri };
}

export function createFfaClient({ native = null, fetchImpl = globalThis.fetch, storage = globalThis.localStorage } = {}) {
  const listeners = new Set();
  let state = {
    hubUrl: DEFAULT_HUB_URL,
    session: null,       // { hubUrl, issuer, subject, displayName, expiresAt, verifier?, authMode, endpoints, pairingUri }
    publicEndpoint: '',  // user-configured or Hub-delivered public Cortico Link URL
    pendingHost: null,   // { hubUrl, verifier, hostLoginId, shortCode, authorizationUrl, expiresAt }
    pendingMobile: null, // { hubUrl, verifier, flowId, step, email, accounts }
  };

  let timer, generation = 0;
  const valid = (s) => s && s.hubUrl === state.hubUrl && typeof s.subject === 'string' && s.subject.trim()
    && (s.authMode === 'host-login' || (s.authMode === 'mobile' && s.confirmed === true))
    && Number.isSafeInteger(s.expiresAt) && s.expiresAt > Date.now();
  function expire() {
    clearTimeout(timer);
    if (!state.session) return;
    if (valid(state.session)) {
      timer = setTimeout(expire, Math.min(state.session.expiresAt - Date.now(), 2147483647));
      timer.unref?.();
      return;
    }
    state.session = null;
    notify();
    void persist().catch(() => {});
  }

  const notify = () => { for (const fn of listeners) fn(publicState()); };

  function switchHub(hubBase) {
    if (state.hubUrl === hubBase) return;
    state.publicEndpoint = '';
    state.session = null;
    clearTimeout(timer);
    state.hubUrl = hubBase;
  }

  function publicState() {
    const active = valid(state.session)
      ? {
          hubUrl: state.session.hubUrl,
          issuer: state.session.issuer,
          subject: state.session.subject,
          displayName: state.session.displayName,
          expiresAt: state.session.expiresAt,
          authMode: state.session.authMode,
          endpoints: state.session.endpoints ?? [],
          pairingUri: state.session.pairingUri ?? '',
        }
      : null;
    return {
      hubUrl: state.hubUrl,
      session: active,
      publicEndpoint: state.publicEndpoint,
      pendingHost: state.pendingHost
        ? {
            shortCode: state.pendingHost.shortCode,
            authorizationUrl: state.pendingHost.authorizationUrl,
            expiresAt: state.pendingHost.expiresAt,
          }
        : null,
      pendingMobile: state.pendingMobile
        ? {
            step: state.pendingMobile.step,
            email: state.pendingMobile.email,
            accounts: state.pendingMobile.accounts ?? [],
          }
        : null,
    };
  }

  async function persist() {
    const record = {
      version: 2,
      hubUrl: state.hubUrl,
      publicEndpoint: state.publicEndpoint,
      session: state.session && { ...state.session, pairingUri: '' },
    };
    if (native?.ffa?.set) {
      await native.ffa.set(record);
      return;
    }
    try { storage?.setItem(STORAGE_KEY, JSON.stringify(record)); } catch { /* memory-only */ }
  }

  async function load() {
    let raw = null;
    if (native?.ffa?.get) {
      raw = await native.ffa.get().catch(() => null);
    } else {
      try { raw = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null'); } catch { raw = null; }
    }
    if (raw && typeof raw === 'object') {
      if (typeof raw.hubUrl === 'string' && raw.hubUrl) {
        try { state.hubUrl = normalizeHubBase(raw.hubUrl); } catch { /* keep default */ }
      }
      // Older records could mix a delivered address or pairing code into user preferences.
      const delivered = Array.isArray(raw.session?.endpoints) && raw.session.endpoints.includes(raw.publicEndpoint);
      if (raw.publicEndpoint && (raw.version === 2 || !delivered)) {
        try { state.publicEndpoint = parseEndpoint(parsePairUri(raw.publicEndpoint)?.addresses[0] ?? raw.publicEndpoint).httpBase; } catch { /* invalid preference */ }
      }
      if (raw.session?.hubUrl === raw.hubUrl && valid(raw.session)) {
        const s = raw.session;
        state.session = { ...s, displayName: typeof s.displayName === 'string' ? s.displayName : s.subject,
          ...extractDeliveredEndpoints({ endpoints: s.endpoints }) };
        expire();
      }
      if (raw.version !== 2 || (raw.session && !state.session)) await persist();
    }
    notify();
    return publicState();
  }

  async function postJson(hubBase, path, body = {}, bearer = '') {
    const url = `${hubBase}${path}`;
    const headers = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;

    let status = 0;
    let payload = null;
    if (native?.ffa?.post) {
      const res = await native.ffa.post(url, headers, body);
      status = res.status;
      payload = res.data;
    } else {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
      status = res.status;
      payload = await res.json().catch(() => ({}));
    }

    if (status === 401 && payload?.error === 'login_required') {
      return { status: 'login_required' };
    }
    if (status < 200 || status >= 300 || !payload?.ok) {
      throw new Error(`FFA Hub 请求失败 (${status})`);
    }
    return payload.result;
  }

  function applyDeliveredSession({ hubBase, issuer, subject, displayName, expiresAt, verifier, authMode, rawResult }) {
    if (!valid({ hubUrl: hubBase, subject, authMode, expiresAt, confirmed: true })) {
      throw new Error('登录信息不完整或已过期，请重新授权');
    }
    const delivered = extractDeliveredEndpoints(rawResult);
    state.hubUrl = hubBase;
    state.session = {
      hubUrl: hubBase,
      issuer: issuer || hubBase,
      subject,
      displayName: typeof displayName === 'string' && displayName || subject,
      expiresAt, confirmed: true,
      verifier: verifier || '',
      authMode,
      endpoints: delivered.endpoints,
      pairingUri: delivered.pairingUri,
    };
    expire();
    state.pendingHost = null;
    state.pendingMobile = null;
  }

  return {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get state() { return publicState(); },
    // The World only receives a deadline. Never lend it the session or account fields.
    get loginUntil() {
      const s = state.session;
      return valid(s) ? s.expiresAt : 0;
    },
    get linkCandidates() {
      if (!this.loginUntil) return [];
      const endpoints = state.session.endpoints;
      return [state.publicEndpoint, ...(Array.isArray(endpoints) ? endpoints : [])].filter(Boolean);
    },
    load,

    async setConfig({ hubUrl, publicEndpoint } = {}) {
      if (hubUrl !== undefined && normalizeHubBase(hubUrl) !== state.hubUrl) {
        this.cancelPending();
        switchHub(normalizeHubBase(hubUrl));
      }
      if (publicEndpoint !== undefined) {
        const trimmed = String(publicEndpoint).trim();
        if (trimmed) {
          const pair = parsePairUri(trimmed);
          state.publicEndpoint = pair ? parseEndpoint(pair.addresses[0]).httpBase : parseEndpoint(trimmed).httpBase;
        } else {
          state.publicEndpoint = '';
        }
      }
      await persist();
      notify();
      return publicState();
    },

    /* ---------- Flow A: Host Login (/v1/host-login/*) ---------- */
    async beginHostLogin({ hubUrl = state.hubUrl, label = 'CooLink' } = {}) {
      const hubBase = normalizeHubBase(hubUrl);
      this.cancelPending();
      const attempt = generation;
      const verifier = generateVerifier();
      const challenge = await sha256Hex(verifier);
      const r = await postJson(hubBase, '/v1/host-login/begin', { challenge, label });
      if (!r?.hostLoginId || !r?.shortCode || !r?.authorizationUrl) {
        throw new Error('FFA Hub 未返回有效的授权短码');
      }
      const url = new URL(r.authorizationUrl);
      normalizeHubBase(url.origin);
      if (url.username || url.password) throw new Error('授权地址无效');
      const authUrl = url.href;
      if (generation !== attempt) throw new Error('登录已取消');
      switchHub(hubBase);
      state.pendingHost = {
        hubUrl: hubBase,
        verifier,
        hostLoginId: r.hostLoginId,
        shortCode: r.shortCode,
        authorizationUrl: authUrl,
        expiresAt: r.expiresAt || (Date.now() + 300_000),
      };
      notify();
      return publicState().pendingHost;
    },

    async pollHostLogin({ service = 'coolink' } = {}) {
      const p = state.pendingHost;
      if (!p) throw new Error('当前没有进行中的授权会话');
      if (!(p.expiresAt > Date.now())) {
        this.cancelPending();
        throw new Error('短码已过期，请重新登录');
      }
      const idRes = await postJson(p.hubUrl, '/v1/host-login/identity', {}, p.verifier);
      if (p !== state.pendingHost) throw new Error('授权已取消');
      if (!idRes || idRes.status === 'pending') return { ready: false, status: 'pending' };
      if (idRes.status === 'login_required') {
        state.pendingHost = null;
        notify();
        throw new Error('授权已过期，请重新发起登录');
      }
      if (idRes.status !== 'ready') throw new Error(`未知的登录状态: ${idRes.status}`);

      if (idRes.hostLoginId && idRes.hostLoginId !== p.hostLoginId) throw new Error('授权会话不匹配');
      const merged = { ...idRes };
      delete merged.session;
      if (service) {
        try {
          const acq = await postJson(p.hubUrl, '/v1/host-login/acquire', { service }, p.verifier);
          const session = acq?.session;
          if (acq?.status === 'ready' && session?.subject === idRes.subject
              && (!session.issuer || session.issuer === idRes.issuer)
              && Number.isSafeInteger(session.expiresAt) && session.expiresAt > Date.now()) {
            merged.session = session;
          }
        } catch {
          /* service acquisition is optional if Hub has not registered a dedicated `coolink` audience yet */
        }
      }

      if (p !== state.pendingHost || p.expiresAt <= Date.now()) throw new Error('授权已失效');
      applyDeliveredSession({
        hubBase: p.hubUrl,
        issuer: idRes.issuer,
        subject: idRes.subject,
        displayName: idRes.displayName,
        expiresAt: merged.session && Number.isSafeInteger(idRes.expiresAt)
          ? Math.min(idRes.expiresAt, merged.session.expiresAt) : idRes.expiresAt,
        verifier: p.verifier,
        authMode: 'host-login',
        rawResult: merged,
      });
      await persist();
      notify();
      return { ready: true, state: publicState() };
    },

    /* ---------- Flow B: Mobile Direct Credentials (/v1/starpost-mobile/*) ---------- */
    async startMobileLogin({ hubUrl = state.hubUrl, email = '' } = {}) {
      const hubBase = normalizeHubBase(hubUrl);
      this.cancelPending();
      const attempt = generation;
      const verifier = generateVerifier();
      const challenge = await pkceChallengeS256(verifier);
      const r = await postJson(hubBase, '/v1/starpost-mobile/start', { intent: 'login', challenge });
      if (r?.status !== 'credentials' || !r?.flowId) throw new Error('无法启动 FFA Hub 登录流程');
      if (generation !== attempt) throw new Error('登录已取消');
      switchHub(hubBase);
      state.pendingMobile = { hubUrl: hubBase, verifier, flowId: r.flowId, step: 'credentials', email: email.trim(), accounts: [] };
      notify();
      return publicState().pendingMobile;
    },

    async sendMobileEmailCode(email) {
      const cleanEmail = String(email ?? '').trim();
      if (!cleanEmail) throw new Error('请先输入邮箱');
      if (!state.pendingMobile) await this.startMobileLogin({ email: cleanEmail });
      const p = state.pendingMobile;
      p.email = cleanEmail;
      await postJson(p.hubUrl, '/v1/starpost-mobile/code', { flowId: p.flowId, verifier: p.verifier, email: cleanEmail });
      notify();
      return { sent: true };
    },

    async authenticateMobile({ hubUrl = state.hubUrl, email, method = 'password', password = '', code = '' } = {}) {
      const cleanEmail = String(email ?? '').trim();
      if (!cleanEmail) throw new Error('请输入 FFA Hub 邮箱');
      if (!state.pendingMobile || state.pendingMobile.hubUrl !== normalizeHubBase(hubUrl)) {
        await this.startMobileLogin({ hubUrl, email: cleanEmail });
      }
      const p = state.pendingMobile;
      p.email = cleanEmail;
      const auth = await postJson(p.hubUrl, '/v1/starpost-mobile/authenticate', {
        flowId: p.flowId,
        verifier: p.verifier,
        email: cleanEmail,
        method,
        ...(method === 'code' ? { code: String(code).trim() } : { password: String(password) }),
      });

      if (p !== state.pendingMobile) throw new Error('登录已取消');
      if (auth?.status === 'hub_choice' && Array.isArray(auth.accounts)) {
        p.step = 'hub_choice';
        p.accounts = auth.accounts;
        notify();
        return { ready: false, step: 'hub_choice', accounts: auth.accounts };
      }
      if (auth?.status !== 'consent' || !auth.account) {
        throw new Error('FFA Hub 未返回确认账户信息');
      }
      return this.completeMobileConsent(auth.account);
    },

    async chooseMobileAccount(subject) {
      const p = state.pendingMobile;
      if (!p) throw new Error('登录流程已失效，请重试');
      const res = await postJson(p.hubUrl, '/v1/starpost-mobile/choose', {
        flowId: p.flowId,
        verifier: p.verifier,
        subject,
      });
      if (p !== state.pendingMobile) throw new Error('登录已取消');
      if (res?.status !== 'consent' || !res.account) throw new Error('选择账号失败');
      return this.completeMobileConsent(res.account);
    },

    async completeMobileConsent(account) {
      const p = state.pendingMobile;
      if (!p) throw new Error('登录流程已失效');
      const authz = await postJson(p.hubUrl, '/v1/starpost-mobile/authorize', {
        flowId: p.flowId,
        verifier: p.verifier,
        accepted: true,
      });
      if (p !== state.pendingMobile) throw new Error('登录已取消');
      const session = authz?.session ?? authz;
      if (!account.id || session?.subject !== account.id || (session.status && !['ready', 'complete'].includes(session.status))) {
        this.cancelPending();
        throw new Error('未获得匹配的 Hub 会话，请改用浏览器短码授权');
      }
      applyDeliveredSession({
        hubBase: p.hubUrl,
        issuer: session.issuer || p.hubUrl,
        subject: account.id,
        displayName: account.nickname || account.id,
        expiresAt: session.expiresAt,
        verifier: '',
        authMode: 'mobile',
        rawResult: authz,
      });
      await persist();
      notify();
      return { ready: true, state: publicState() };
    },

    cancelPending() {
      generation++;
      state.pendingHost = null;
      state.pendingMobile = null;
      notify();
    },

    async logout() {
      const s = state.session;
      clearTimeout(timer);
      state.session = null;
      this.cancelPending();
      await persist();
      if (s?.authMode === 'host-login' && s.verifier && s.hubUrl) {
        await postJson(s.hubUrl, '/v1/host-login/logout', {}, s.verifier).catch(() => null);
      }
      return publicState();
    },
  };
}