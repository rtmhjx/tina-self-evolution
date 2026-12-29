import { createHash } from 'node:crypto';

export const DEFAULT_AUTO_TTS_CONFIG = Object.freeze({
  enabled: false,
  endpoint: 'http://127.0.0.1:8011/v1/tts',
  timeoutMs: 45000,
  requireBluetooth: true,
  maxCapabilitiesAgeMs: 180000,
  speed: 1.0,
  maxChars: 420,
});

const PRONOUNCEABLE_RE = /[0-9A-Za-z\u4e00-\u9fff]/;
const SENTENCE_END_CHARS = new Set(['。', '！', '!', '？', '?', '；', ';']);
const CLOSING_QUOTES = new Set(['”', '’', '」', '』', '"', "'"]);
const CLAUSE_PAUSE_RE = /[。！？!?；;，、：:,.…]/;
const VALID_AUDIO_MIME_RE = /^audio\/[A-Za-z0-9!#$&^_.+-]+$/i;

export function hasPronounceableText(value) {
  return typeof value === 'string' && PRONOUNCEABLE_RE.test(value);
}

export function resolveAutoTtsConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const timeoutMs = Number.isFinite(src.timeoutMs) && src.timeoutMs > 0
    ? Math.min(300000, Math.max(100, Math.trunc(src.timeoutMs)))
    : DEFAULT_AUTO_TTS_CONFIG.timeoutMs;
  const maxCapabilitiesAgeMs = Number.isFinite(src.maxCapabilitiesAgeMs) && src.maxCapabilitiesAgeMs >= 0
    ? Math.trunc(src.maxCapabilitiesAgeMs)
    : DEFAULT_AUTO_TTS_CONFIG.maxCapabilitiesAgeMs;
  const speed = typeof src.speed === 'number' && Number.isFinite(src.speed)
    ? Math.min(2.0, Math.max(0.5, src.speed))
    : DEFAULT_AUTO_TTS_CONFIG.speed;
  const maxChars = Number.isFinite(src.maxChars) && src.maxChars >= 10
    ? Math.min(2000, Math.trunc(src.maxChars))
    : DEFAULT_AUTO_TTS_CONFIG.maxChars;
  return {
    enabled: src.enabled === true,
    endpoint: typeof src.endpoint === 'string' && src.endpoint.trim()
      ? src.endpoint.trim()
      : DEFAULT_AUTO_TTS_CONFIG.endpoint,
    timeoutMs,
    requireBluetooth: src.requireBluetooth !== false,
    maxCapabilitiesAgeMs,
    speed,
    maxChars,
  };
}

function shouldKeepFullwidthParens(inner) {
  const trimmed = inner.trim();
  if (!trimmed || trimmed.length > 28) return false;
  if (/[\u4e00-\u9fff]/.test(trimmed)) return false;
  return /[A-Za-z0-9]/.test(trimmed);
}

function truncateGracefully(text, maxChars) {
  const cps = [...text];
  if (cps.length <= maxChars) return text;
  const head = cps.slice(0, maxChars);

  let cutLen = -1;
  for (let i = head.length - 1; i >= 0; i--) {
    if (SENTENCE_END_CHARS.has(head[i])) {
      let end = i + 1;
      while (end < head.length && CLOSING_QUOTES.has(head[end])) end++;
      const candidate = head.slice(0, end).join('');
      if (hasPronounceableText(candidate)) {
        cutLen = end;
        break;
      }
    }
  }
  if (cutLen > 0) {
    return head.slice(0, cutLen).join('').trim();
  }

  const minClauseIdx = Math.floor(head.length * 0.5);
  for (let i = head.length - 1; i >= minClauseIdx; i--) {
    if (/[，、：:, ]/.test(head[i])) {
      const prefix = head.slice(0, i).join('').replace(/[，、：:,\s]+$/, '').trim();
      if (hasPronounceableText(prefix)) {
        return [...prefix].length < maxChars ? `${prefix}。` : prefix;
      }
    }
  }

  const fallback = head.join('').replace(/[，、：:,\s]+$/, '').trim();
  if (!fallback) return '';
  return [...fallback].length < maxChars && !SENTENCE_END_CHARS.has(fallback.at(-1))
    ? `${fallback}。`
    : fallback;
}

export function cleanTextForTts(raw, { maxChars = DEFAULT_AUTO_TTS_CONFIG.maxChars } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const limit = Number.isFinite(maxChars) && maxChars >= 1 ? Math.trunc(maxChars) : DEFAULT_AUTO_TTS_CONFIG.maxChars;

  let s = raw.replace(/\r\n?/g, '\n');

  // 1. Strip fenced code blocks (```...``` or ~~~...~~~, including unclosed trailing fences)
  s = s.replace(/```[\s\S]*?```/g, '\n');
  s = s.replace(/~~~[\s\S]*?~~~/g, '\n');
  s = s.replace(/```[\s\S]*$/g, '\n');

  // 2. Strip [表情包:...] tags and Markdown images ![alt](url)
  s = s.replace(/\[\s*表情包\s*[:：][^\]]*\]/g, ' ');
  s = s.replace(/!\[[^\]]*\]\([^)\n]*\)/g, ' ');

  // 3. Unwrap Markdown links [label](https://...) -> keep label unless label itself is a URL
  s = s.replace(/\[([^\]]+)\]\(\s*https?:\/\/[^)\s]+\s*\)/gi, (_m, label) => {
    const trimmed = String(label).trim();
    return /^https?:\/\//i.test(trimmed) ? ' ' : ` ${trimmed} `;
  });

  // 4. Strip bare URLs without swallowing adjacent CJK characters, CJK punctuation, or unmatched closing brackets
  s = s.replace(/https?:\/\/[^\s\u3000-\u303f\uff00-\uffef\u4e00-\u9fff<>`"「」『』【】（）]+/gi, (rawUrl) => {
    let url = rawUrl;
    let suffix = '';
    while (url.length > 0) {
      const last = url.at(-1);
      if (/[.,;:!?]/.test(last)) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ')' && ((url.match(/\)/g) || []).length > (url.match(/\(/g) || []).length)) {
        suffix = ')' + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ']' && ((url.match(/\]/g) || []).length > (url.match(/\[/g) || []).length)) {
        suffix = ']' + suffix;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    return suffix ? ` ${suffix}` : ' ';
  });

  // 5. Strip Chinese full-width parenthetical stage directions （...） while keeping short pure-English technical parens
  for (let pass = 0; pass < 2; pass++) {
    s = s.replace(/（([^（）]{1,80})）/g, (_m, inner) => (
      shouldKeepFullwidthParens(inner) ? `（${inner.trim()}）` : ' '
    ));
  }

  // 6. Strip Markdown formatting tokens
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/`+/g, '');
  s = s.replace(/\*\*|__|~~/g, '');
  s = s.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  s = s.replace(/^[ \t]*([-*_])(?:\s*\1){2,}[ \t]*$/gm, '');
  s = s.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  s = s.replace(/^[ \t]*>+[ \t]*/gm, '');
  s = s.replace(/^[ \t]*[-*+•][ \t]+/gm, '');

  // Clean empty brackets left behind after stripping URLs/stickers
  s = s.replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】/g, ' ');

  // 7. Normalize lines and convert line breaks into natural pauses without punctuation pile-up
  const lines = [];
  for (const rawLine of s.split('\n')) {
    const line = rawLine
      .replace(/[ \t\u3000\f\v]+/g, ' ')
      .replace(/^[，、。；;：:,.\s]+/, '')
      .trim();
    if (line && hasPronounceableText(line)) {
      lines.push(line);
    }
  }
  if (!lines.length) return '';

  let joined = lines[0];
  for (let i = 1; i < lines.length; i++) {
    const next = lines[i];
    const lastChar = joined.at(-1) ?? '';
    const prevChar = joined.length >= 2 ? joined.at(-2) : '';
    const endsWithPause = CLAUSE_PAUSE_RE.test(lastChar)
      || (CLOSING_QUOTES.has(lastChar) && CLAUSE_PAUSE_RE.test(prevChar));
    if (endsWithPause) {
      const needSpace = /[A-Za-z0-9]/.test(lastChar) && /[A-Za-z0-9]/.test(next[0]);
      joined += (needSpace ? ' ' : '') + next;
    } else {
      joined += `。${next}`;
    }
  }

  joined = joined
    .replace(/\s+([，。！？!?；;：:、])/g, '$1')
    .replace(/([，。！？；：、])[ \t]+/g, '$1')
    .replace(/([。！？!?；;])[ \t]*[，、：:,;；。]+/g, '$1')
    .replace(/[，、]{2,}/g, '，')
    .replace(/[。]{2,}/g, '。')
    .replace(/[！!]{2,}/g, '！')
    .replace(/[？?]{2,}/g, '？')
    .replace(/[；;]{2,}/g, '；')
    .replace(/^[，、。；;：:,.\s]+/, '')
    .trim();

  if (!hasPronounceableText(joined)) return '';

  // 8. Graceful length cap at nearest sentence boundary
  const truncated = truncateGracefully(joined, limit);
  return hasPronounceableText(truncated) ? truncated : '';
}

export function evaluateAutoTtsGate({ cfg, input = {}, deviceId, devices = [], nowMs = Date.now() }) {
  const resolved = resolveAutoTtsConfig(cfg);
  if (!resolved.enabled) {
    return { allowed: false, receipt: { skipped: true, reason: 'disabled' } };
  }
  if (input.tts === false) {
    return { allowed: false, receipt: { skipped: true, reason: 'explicit_false' } };
  }

  const deviceRow = Array.isArray(devices)
    ? devices.find(row => row && row.device_id === deviceId)
    : null;
  if (!deviceRow) {
    return { allowed: false, receipt: { skipped: true, reason: 'device_not_found' } };
  }

  if (resolved.maxCapabilitiesAgeMs > 0) {
    const seenMs = typeof deviceRow.seen_at === 'string' ? Date.parse(deviceRow.seen_at) : Number.NaN;
    if (!Number.isFinite(seenMs) || (nowMs - seenMs) > resolved.maxCapabilitiesAgeMs) {
      return { allowed: false, receipt: { skipped: true, reason: 'device_stale' } };
    }
  }

  const ttsCap = deviceRow.capabilities?.tts;
  if (ttsCap?.muted === true || ttsCap?.voice_enabled !== true) {
    return { allowed: false, receipt: { skipped: true, reason: 'user_muted' } };
  }
  if (ttsCap?.in_call === true) {
    return { allowed: false, receipt: { skipped: true, reason: 'in_call' } };
  }

  if (resolved.requireBluetooth && ttsCap?.allow_speaker !== true) {
    if (ttsCap?.bluetooth_connected === false) {
      return { allowed: false, receipt: { skipped: true, reason: 'no_bluetooth' } };
    }
    if (ttsCap?.bluetooth_connected !== true) {
      return { allowed: false, receipt: { skipped: true, reason: 'bluetooth_unknown' } };
    }
  }

  const hasCustomScript = typeof input.tts_text === 'string';
  const rawScript = hasCustomScript ? input.tts_text : input.text;
  const effectiveMaxChars = hasCustomScript ? Math.max(resolved.maxChars, 600) : resolved.maxChars;
  const spokenText = cleanTextForTts(rawScript, { maxChars: effectiveMaxChars });
  if (!spokenText) {
    return { allowed: false, receipt: { skipped: true, reason: 'empty_spoken_text' } };
  }

  const requestedSpeed = typeof input.tts_speed === 'number' && Number.isFinite(input.tts_speed)
    ? input.tts_speed
    : resolved.speed;

  const resolvedVoice = (typeof input.tts_voice === 'string' && input.tts_voice.trim())
    ? input.tts_voice.trim()
    : ((typeof ttsCap?.voice === 'string' && ttsCap.voice.trim()) ? ttsCap.voice.trim() : undefined);

  return {
    allowed: true,
    config: resolved,
    spokenText,
    chars: [...spokenText].length,
    speed: Math.min(2.0, Math.max(0.5, requestedSpeed)),
    ...(resolvedVoice ? { voice: resolvedVoice } : {}),
  };
}


// Speech stays on the loopback interface. The response must carry its own audio bytes.
export async function localSpeech({ cfg, input, deviceId, devices, signal, limit, fetchImpl = globalThis.fetch }) {
  const gate = evaluateAutoTtsGate({ cfg, input, deviceId, devices });
  if (!gate.allowed) return { receipt: gate.receipt };
  const fallback = reason => ({ receipt: { ok: false, reason, fallback: 'text_only' } });
  try {
    const url = new URL(gate.config.endpoint);
    if (!['127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password)
      return fallback('local_endpoint_required');
    const timeout = AbortSignal.timeout(gate.config.timeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      body: JSON.stringify({ text: gate.spokenText, speed: Math.max(0.6, gate.speed), voice: gate.voice,
        format: 'm4a', loudnorm: true, save_media: false }),
    });
    if (!response.ok || !response.body) return fallback('tts_unavailable');
    const parts = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > Math.ceil(limit * 4 / 3) + 8192) return fallback('tts_too_large');
      parts.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (result?.ok !== true || typeof result.audio_base64 !== 'string') return fallback('tts_audio_missing');
    const bytes = Buffer.from(result.audio_base64, 'base64');
    if (!bytes.length || bytes.length > limit) return fallback('tts_invalid_size');
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (result.sha256 && result.sha256 !== hash) return fallback('tts_hash_mismatch');
    const mime = result.mime ?? 'audio/mp4';
    if (!VALID_AUDIO_MIME_RE.test(mime)) return fallback('tts_mime');
    return { bytes, hash, mime, fileName: hash.slice(0, 20) + (mime === 'audio/wav' ? '.wav' : '.m4a'),
      receipt: { ok: true, chars: gate.chars } };
  } catch {
    return fallback('tts_unavailable');
  }
}
