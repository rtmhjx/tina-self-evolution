/**
 * Normalizes LAN and public HTTPS/WSS Cortico Link endpoints, pairing URIs,
 * and WebSocket subprotocol connections (`['cortico', 'token.<token>']`).
 */

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

export function isPrivateOrLocalHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (isLoopbackHost(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa') || !h.includes('.')) {
    if (!h.includes(':')) return true;
  }
  const m = IPV4_RE.exec(h);
  if (m) {
    const [a, b, c, d] = m.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    // Carrier-grade NAT / Tailscale 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(':')) {
    return h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd');
  }
  return false;
}

function stripTrailingSlash(p) {
  if (!p || p === '/') return '';
  return p.replace(/\/+$/, '');
}

/**
 * Parses a user-entered address, stored computer.address, or Hub-delivered public endpoint.
 * - Private/LAN bare hosts (`192.168.1.20` or `192.168.1.20:17790`) keep legacy `http://` + `ws://` and default `linkPort`.
 * - Public domains/IPs or explicit `https://` / `wss://` use TLS (`https://` + `wss://`), omit `:17790` when no port is given
 *   (so standard 443 reverse proxies work), and preserve optional path prefixes.
 */
export function parseEndpoint(raw, { linkPort = 17790, linkPath = '/link/v1', allowInsecurePublic = false } = {}) {
  const input = String(raw ?? '').trim();
  if (!input) throw new Error('empty endpoint');

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input);
  let urlStr = input;
  let addedDefaultPort = false;

  if (!hasScheme) {
    const slashIdx = input.indexOf('/');
    const authority = slashIdx >= 0 ? input.slice(0, slashIdx) : input;
    const rest = slashIdx >= 0 ? input.slice(slashIdx) : '';
    const probe = new URL(`http://${authority}`);
    if (probe.username || probe.password) throw new Error('endpoint must not embed credentials');
    const local = isPrivateOrLocalHost(probe.hostname);
    const scheme = local ? 'http' : 'https';
    const hostWithPort = !probe.port && local ? `${probe.host}:${linkPort}` : probe.host;
    if (!probe.port && local) addedDefaultPort = true;
    urlStr = `${scheme}://${hostWithPort}${rest}`;
  }

  const u = new URL(urlStr);
  if (u.username || u.password) throw new Error('endpoint must not embed credentials');

  let secure;
  if (u.protocol === 'https:' || u.protocol === 'wss:') {
    secure = true;
  } else if (u.protocol === 'http:' || u.protocol === 'ws:') {
    secure = false;
  } else {
    throw new Error(`unsupported endpoint protocol: ${u.protocol}`);
  }

  const local = isPrivateOrLocalHost(u.hostname);
  if (!secure && !local && !allowInsecurePublic) {
    throw new Error('public endpoint requires https:// or wss://');
  }

  let basePath = stripTrailingSlash(u.pathname);
  if (linkPath && basePath.endsWith(linkPath)) {
    basePath = stripTrailingSlash(basePath.slice(0, -linkPath.length));
  }

  const httpScheme = secure ? 'https' : 'http';
  const wsScheme = secure ? 'wss' : 'ws';
  const httpBase = `${httpScheme}://${u.host}${basePath}`;
  const wsUrl = `${wsScheme}://${u.host}${basePath}${linkPath}`;
  // Keep legacy bare `host:port` storage format ONLY for plain LAN root endpoints; store canonical URL for TLS/path endpoints.
  const address = !secure && !basePath && (addedDefaultPort || !hasScheme) ? u.host : httpBase;

  return {
    secure,
    local,
    host: u.hostname,
    port: u.port ? Number(u.port) : (secure ? 443 : 80),
    basePath,
    displayHost: `${u.host}${basePath}`,
    address,
    httpBase,
    wsUrl,
  };
}

function normalizeCandidateAddress(addr, defaultSecure) {
  const trimmed = String(addr ?? '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return defaultSecure ? `https://${trimmed}` : trimmed;
}

/**
 * Parses pairing QR / deep-link text:
 * - `cortico-link://<host>:<port>?core=<id>&code=<code>&also=...` (legacy LAN, or `?tls=1`)
 * - `cortico-link+tls://<host>[:<port>][/<basePath>]?core=<id>&code=<code>&also=...` (public TLS)
 * - `https://<host>[:<port>][/<basePath>]/link-pair?core=<id>&code=<code>&also=...` (HTTPS link)
 */
export function parsePairUri(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  let u;
  let secure = false;
  if (raw.startsWith('cortico-link+tls://')) {
    secure = true;
    try { u = new URL(raw.replace(/^cortico-link\+tls:/, 'https:')); } catch { return null; }
  } else if (raw.startsWith('cortico-link://')) {
    try { u = new URL(raw.replace(/^cortico-link:/, 'http:')); } catch { return null; }
    secure = u.searchParams.get('tls') === '1' || u.searchParams.get('tls') === 'true';
  } else if (raw.startsWith('https://') || raw.startsWith('http://')) {
    try { u = new URL(raw); } catch { return null; }
    secure = u.protocol === 'https:';
    if (!secure && !isLoopbackHost(u.hostname)) return null;
  } else {
    return null;
  }

  const of = (k) => u.searchParams.get(k) ?? '';
  const core = of('core').trim();
  const code = of('code').trim();
  if (!core || !code || !u.host) return null;

  let basePath = stripTrailingSlash(u.pathname);
  if (basePath.endsWith('/link-pair')) {
    basePath = stripTrailingSlash(basePath.slice(0, -'/link-pair'.length));
  }
  const primary = secure || basePath
    ? `${secure ? 'https' : 'http'}://${u.host}${basePath}`
    : u.host;
  const extras = of('also')
    .split(',')
    .map((item) => normalizeCandidateAddress(item, secure))
    .filter(Boolean);

  return {
    core,
    code,
    secure,
    addresses: [primary, ...extras],
  };
}

/**
 * WebSocket transport compatible with `runLinkBody({ connect })`, adding Cortico Link's
 * `['cortico', 'token.<token>']` subprotocol negotiation for public reverse proxies & remote ports.
 */
export function subprotocolSocketLink({ url, token, openTimeoutMs = 10_000, WebSocketImpl = globalThis.WebSocket }) {
  return () => new Promise((resolve, reject) => {
    const targetUrl = typeof url === 'function' ? url() : url;
    const tok = typeof token === 'function' ? token() : token;
    const protocols = tok ? ['cortico', `token.${tok}`] : ['cortico'];
    const WS = WebSocketImpl ?? globalThis.WebSocket;
    if (!WS) { reject(new Error('WebSocket unavailable')); return; }

    const socket = new WS(targetUrl, protocols);
    socket.binaryType = 'arraybuffer';
    let settled = false;
    const transport = {
      send: (data) => { if (socket.readyState === WS.OPEN) socket.send(data); },
      close: (reason = '') => { try { socket.close(1000, String(reason).slice(0, 40)); } catch { /* already closed */ } },
      onMessage: null,
      onClose: null,
    };
    const fail = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(reason));
    };
    const timer = setTimeout(() => {
      fail(`${openTimeoutMs / 1000}s timeout connecting to ${targetUrl}`);
      try { socket.close(); } catch { /* ignore */ }
    }, openTimeoutMs);

    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(transport);
    };
    socket.onmessage = ({ data }) => {
      transport.onMessage?.(typeof data === 'string' ? data : new Uint8Array(data));
    };
    socket.onerror = () => fail(`cannot connect to ${targetUrl}`);
    socket.onclose = ({ reason = '', code = 1006 } = {}) => {
      fail(`cannot connect to ${targetUrl} (${code})`);
      transport.onClose?.(reason || `connection closed (${code})`);
    };
  });
}
