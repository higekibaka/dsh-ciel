import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from './advisor-ui.harness.js'

async function clientStyles(t) {
  const styles = []
  const document = {
    createElement: () => ({ textContent: '', remove() {} }),
    head: { appendChild(node) { styles.push(node.textContent) } }, body: {},
  }
  const rt = await createRuntime({}, { document }); t.after(() => rt.dispose())
  return styles.join('\n')
}

test('advisor header, Gemini Decision summary, body and model line share one card-local inset', async t => {
  const css = await clientStyles(t)
  for (const selector of ['.adv-glance-row', '.adv-card>[data-ciel-preamble]']) {
    const rule = css.split(selector + '{')[1]?.split('}')[0]
    assert.ok(rule?.includes('var(--ciel-advisor-inset)'), selector)
  }
  assert.ok(css.includes('.adv-glance-row:focus-visible'))
  assert.match(css, /\.adv-card\{--ciel-advisor-inset:14px;/)
  assert.match(css, /\.adv-head\{padding:9px var\(--ciel-advisor-inset\);/)
  assert.match(css, /\.adv-card \.adv-head\[data-ciel-summary-head\]\{padding-inline:var\(--ciel-advisor-inset\)\}/)
  // The legacy `data-ciel-advisor-jev-summary` selector is kept beside the new
  // one so historical cards keep the same inset.
  assert.match(css, /\.adv-card>\.ciel-model-usage,\.adv-card>\[data-ciel-advisor-decision-summary\],\.adv-card>\[data-ciel-advisor-jev-summary\]\{padding:6px var\(--ciel-advisor-inset\)\}/)
  assert.match(css, /\.adv-card>\[data-ciel-advisor-decision-summary\],\.adv-card>\[data-ciel-advisor-jev-summary\]\{margin:0;/)
  assert.match(css, /\.adv-body\{padding:4px var\(--ciel-advisor-inset\) 12px\}/)
})

test('settings provide keyboard focus, responsive groups and theme-based feedback', async t => {
  const css = await clientStyles(t)
  assert.ok(css.includes('[data-ciel-settings] select:focus-visible'))
  assert.ok(css.includes('[data-ciel-setting-help] > details > summary:focus-visible'))
  assert.ok(css.includes('@media (max-width: 600px)'))
  assert.ok(css.includes('@container ciel-settings'))
  assert.ok(css.includes('[data-ciel-credential-warning]'))
  assert.ok(css.includes('[data-ciel-settings-group-body] > [data-ciel-setting][data-dirty=true]'))
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?[(]|hsla?[(]/i)
})
