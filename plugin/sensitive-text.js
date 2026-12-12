// Credential-shaped text admission check; no filesystem access.
const PLACEHOLDER_VALUE = /^(?:\.{2,}|…+|<[^<>]*>|\{\{?[^{}]*\}?\}|\[(?:redacted|hidden|removed|masked|secret|token|api[-_ ]?key)\]|x{3,}|\*{3,}|-{3,}|redacted|hidden|masked|placeholder|example|sample|dummy|your[-_ ].*|changeme|change[-_ ]?me|password|passwd|token|secret|api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|todo|tbd|null|none|undefined|true|false|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|process\.env\.[A-Za-z_][A-Za-z0-9_]*|env\.[A-Za-z_][A-Za-z0-9_]*)$/i

/** The shortest value a real credential-shaped field is expected to carry. */
const SECRET_MIN_LENGTH = 8

/** Wrapper punctuation a documented placeholder is commonly quoted or listed in. */
const TRAILING_PUNCTUATION = /[)\]}>"'\u0060+,;:!?。，、；：！？）】」』]+$/u

/** Strip the wrapper punctuation a placeholder may be wrapped in. */
function cleanValue(value) {
  return value.replace(TRAILING_PUNCTUATION, '')
}

/** Whether a captured credential-shaped value is a placeholder, not a secret. */
function placeholderValue(value) {
  const cleaned = cleanValue(value)
  if (cleaned.length < SECRET_MIN_LENGTH && value.length < SECRET_MIN_LENGTH) return true
  return PLACEHOLDER_VALUE.test(cleaned) || PLACEHOLDER_VALUE.test(value)
}

const REDACTED = '[REDACTED]'
const REDACTED_FALLBACK = '[顾问输出含疑似凭据，已按隐私策略隐藏]'
const PEM_START = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const KEY = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])|\bnpm_[A-Za-z0-9]{36,}(?![A-Za-z0-9])/
const URI = /\b((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s/@:]+:)(?!\[REDACTED\]@)[^\s/@]+(?:@[^\s/@?#]*)*@/i
const AUTH = /\b(?:(Bearer\s+)[A-Za-z0-9._~+/-]{12,}={0,2}|(Basic\s+)[A-Za-z0-9+/]{12,}={0,2})/i

// Share detection and masking boundaries. For quoted values, a missing
// closing delimiter leaves the match intact for whole-output fallback:
// an apostrophe or escaped quote inside a password is not a safe boundary.
const QUERY = /([?&](?:access_token|api_key|token|password|secret)=)([^\s&#"'\u0060<>]+)/gi
const QUOTED = /(\b(?:[A-Za-z0-9_]*(?:password|passwd|api_?key|access_?token|auth_?token|client_?secret|private_?key)|secret|token)\s*["']?\s*[:=]\s*)(["'\u0060])((?:\\[^\r\n]|(?!\2)[^\\\r\n])*)(\2|(?=[\r\n]|$))/gi
const BARE = /(\b(?:(?<![?&])(?:PASSWORD|API_KEY|ACCESS_TOKEN|SECRET)|PASSWD|CLIENT_SECRET)\s*=\s*)(?!\$)([^\s"'\u0060;]{4,})/g

function containsSecretValue(text, pattern, group = 2) {
  for (const match of text.matchAll(pattern)) {
    if (!placeholderValue(match[group])) return true
  }
  return false
}

/** Returns only a boolean, never matched text. False is NOT a guarantee of safety. */
export function detectSensitiveText(text) {
  if (typeof text !== 'string') return true
  return PEM_START.test(text) || KEY.test(text) || URI.test(text) || AUTH.test(text)
    || containsSecretValue(text, QUERY) || containsSecretValue(text, QUOTED, 3) || containsSecretValue(text, BARE)
}

function maskValue(full, prefix, value) {
  return placeholderValue(value) ? full : prefix + REDACTED
}

/** Mask complete values before individual tokens, then screen the result again. */
export function redactSensitiveText(text) {
  if (!detectSensitiveText(text)) return { redacted: false, text }
  if (typeof text !== 'string') return { redacted: true, text: REDACTED_FALLBACK }
  const masked = text
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, REDACTED)
    .replace(QUOTED, (full, prefix, quote, value, close) => !close || placeholderValue(value) ? full : prefix + quote + REDACTED + quote)
    .replace(new RegExp(URI, 'gi'), '$1' + REDACTED + '@')
    .replace(QUERY, maskValue)
    .replace(BARE, maskValue)
    .replace(new RegExp(AUTH, 'gi'), '$1$2' + REDACTED)
    .replace(new RegExp(KEY, 'g'), REDACTED)
  return { redacted: true, text: detectSensitiveText(masked) ? REDACTED_FALLBACK : masked }
}
