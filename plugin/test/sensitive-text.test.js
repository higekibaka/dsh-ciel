// Retained credential screening regressions; the review corpus no longer exists.
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectSensitiveText, redactSensitiveText } from '../sensitive-text.js'

const mask = '[REDACTED]'
const hidden = '[顾问输出含疑似凭据，已按隐私策略隐藏]'
function checkMask(source, expected) {
  assert.equal(detectSensitiveText(source), true)
  const result = redactSensitiveText(source)
  assert.equal(detectSensitiveText(result.text), false)
  assert.deepEqual(result, { redacted: true, text: expected })
  assert.deepEqual(redactSensitiveText(result.text), { redacted: false, text: expected })
}

test('mask all recognized credential families and a complete PEM without hiding unrelated lines', () => {
  const keys = ['AKIA' + 'P'.repeat(16), 'ASIA' + 'A'.repeat(16), 'ghp_' + 'b'.repeat(24),
    'github_pat_' + 'N_'.repeat(26), 'sk-proj-' + 'Y'.repeat(24), 'xoxb-' + 'C'.repeat(20),
    'AIza' + 'a'.repeat(35), 'npm_' + 'X'.repeat(36)]
  const pem = '-----BEGIN ' + 'RSA PRIVATE KEY-----\nvalue\n-----END RSA PRIVATE KEY-----'
  checkMask([...keys, pem, '说明保留'].join('\n'), [...keys.map(() => mask), mask, '说明保留'].join('\n'))
  checkMask('前置文本\n' + pem.split('-----END')[0], hidden)
  checkMask(undefined, hidden)
})

test('mask URI passwords, query values and authorization credentials without changing their boundaries', () => {
  const value = 'Q'.repeat(19)
  const uri = key => 'postgresql://user:' + key + '@example.invalid/db?token=' + key + '&n=1&api_key=' + key + '#ok'
  checkMask(uri(value), uri(mask))
  const query = key => ['?API_KEY', '=', key, '&page=2#ok'].join('')
  checkMask(query(value), query(mask))
  checkMask(uri(value + '@extra').split('?')[0], uri(mask).split('?')[0])
  checkMask(['const token', ' = ', '"', value, "'"].join(''), hidden)
  for (const kind of ['Bearer', 'Basic']) {
    const prefix = 'Authorization: ' + kind + ' '
    checkMask(prefix + value + '==', prefix + mask)
  }
  const placeholder = 'const token = "changeme"; ?secret=...'
  assert.deepEqual(redactSensitiveText(placeholder), { redacted: false, text: placeholder })
})

test('mask complete assignments, including alternate quotes, escapes and literal dollars', () => {
  const token = 'Q'.repeat(18)
  for (const [before, after] of [['const apiKey = "', '";'], ["client_secret: '", "'"], ['PASSWORD=', ';'], ['token: \x60', '\x60']]) {
    checkMask(before + token + after, before + mask + after)
  }
  const prefix = 'const apiKey = "'
  for (const inner of ["'", '\\"', '\x60']) {
    checkMask(prefix + token + inner + 'DoNotLeak"', prefix + mask + '"')
  }
  checkMask('PASSWORD=' + token + '$DoNotLeak;', 'PASSWORD=' + mask + ';')
})

test('sensitivity heuristic catches common credentials but makes no arbitrary-secret guarantee', () => {
  for (const text of [
    '-----BEGIN ' + 'PRIVATE KEY-----\nFAKE',
    'const credential = "' + 'AKIA' + 'ABCDEFGHIJKLMNOP' + '"',
    'const url = "https://fake-user:fake-password@example.invalid/path"',
    'const url = "postgres://fake-user:fake-password@localhost/db"',
    'fetch("https://example.invalid?access_token=FAKE_TOKEN")',
    'Authorization: Bearer FAKE_LONG_BEARER_TOKEN',
    'const apiKey = "FAKE_API_KEY"',
    '{"client_secret":"FAKE_CLIENT_SECRET"}',
    'PASSWORD=FAKE_PASSWORD',
  ]) assert.equal(detectSensitiveText(text), true)
  assert.equal(detectSensitiveText('export const answer = 42'), false)
  assert.equal(detectSensitiveText('const value = "arbitrary-hidden-secret-with-no-marker"'), false)
  assert.equal(detectSensitiveText('const token = process.env.ACCESS_TOKEN'), false)
  assert.equal(typeof detectSensitiveText('const password = "fake"'), 'boolean')
})

test('placeholder credential values are not treated as secrets while real shapes still do', () => {
  for (const text of [
    'dsh web: http://127.0.0.1:3080/?token=…',
    'dsh web: http://127.0.0.1:3080/?token=...',
    'dsh web: http://127.0.0.1:3080/?token=<token>',
    'const apiKey = "YOUR_API_KEY"',
    'const token = "changeme"',
    'SECRET=[redacted]',
    'const token = "${ACCESS_TOKEN}"',
    'const apiKey = "example"',
    'const token = ""',
    // Markdown backticks, list punctuation, and prose wrappers must not turn a
    // placeholder into a credential value.
    '启动网址是 `http://127.0.0.1:3080/?token=…` 请替换',
    '（示例 ?token=…）',
    '规则写作 [?&]token=... 匹配',
    '| `?token=…`、`?token=...`、`?token=<token>` | 示例 |',
    'SECRET=changeme,',
  ]) assert.equal(detectSensitiveText(text), false)
  for (const text of [
    'dsh web: http://127.0.0.1:3080/?token=' + 'A'.repeat(43),
    'const apiKey = "FAKE_API_KEY"',
    '{"client_secret":"FAKE_CLIENT_SECRET"}',
    'PASSWORD=FAKE_PASSWORD',
  ]) assert.equal(detectSensitiveText(text), true)
})
