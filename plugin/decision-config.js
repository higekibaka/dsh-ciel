// Shared non-secret defaults and validation; safe to bundle into the client.
export const DECISION_MODEL = 'gemini-decision-1'
export const DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions'
export const DECISION_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}(?![\s\S])/
export const DECISION_KEY_PATTERN = /^[\x21-\x7e]{1,4096}(?![\s\S])/
export const DECISION_ENDPOINT_PATTERN = /^https:\/\/[^\s\\@?#]+(?![\s\S])/

export function validDecisionEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || !DECISION_ENDPOINT_PATTERN.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}
export const validDecisionModel = value => typeof value === 'string' && DECISION_MODEL_PATTERN.test(value)
export const validDecisionKey = value => typeof value === 'string' && DECISION_KEY_PATTERN.test(value)

// Gemini Developer API keys belong to Google, never an arbitrary proxy. A
// custom endpoint must carry its own key; host and environment credentials are
// only ever sent to the official endpoint.
export function decisionConnection(config = {}, fallbackKey = '') {
  const endpoint = config.decisionEndpoint ?? DECISION_ENDPOINT
  const explicit = typeof config.decisionApiKey === 'string' ? config.decisionApiKey.trim() : ''
  const inherited = endpoint === DECISION_ENDPOINT && typeof fallbackKey === 'string' ? fallbackKey.trim() : ''
  return { endpoint, model: config.decisionModel ?? DECISION_MODEL, apiKey: explicit || inherited }
}

const KEY_NAMES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
const trimmed = value => typeof value === 'string' ? value.trim() : ''

// Status and transport must select exactly the same first nonblank key. A
// failed read is not an absent key: never switch principals after an error.
async function lookupConnection(config, ctx, env) {
  const connection = decisionConnection(config ?? {})
  if (connection.apiKey) return { connection, source: 'settings' }
  if (connection.endpoint !== DECISION_ENDPOINT) return { connection, source: 'custom-missing-key' }
  try {
    const credentials = ctx?.get?.('credentials')
    if (typeof credentials?.resolve === 'function') {
      for (const name of KEY_NAMES) {
        connection.apiKey = trimmed((await credentials.resolve(name))?.value)
        if (connection.apiKey) return { connection, source: 'credentials' }
      }
    }
    const launch = ctx?.get?.('launchEnvironment')
    if (typeof launch?.get === 'function') {
      for (const name of KEY_NAMES) {
        connection.apiKey = trimmed((await launch.get(name))?.value)
        if (connection.apiKey) return { connection, source: 'launchEnvironment' }
      }
    }
    const environment = env ?? globalThis.process?.env ?? {}
    for (const name of KEY_NAMES) {
      connection.apiKey = trimmed(environment[name])
      if (connection.apiKey) return { connection, source: 'environment' }
    }
  } catch { /* Optional host dependency: fail closed without exposing its error. */ }
  return { connection, source: 'none' }
}

export async function resolveDecisionConnection(config = {}, { ctx, env } = {}) {
  return (await lookupConnection(config, ctx, env)).connection
}

/** Local checks only. Never include credentials or a masked preview in RPC data. */
export async function inspectDecisionCredentialStatus(config = {}, { ctx, env } = {}) {
  const { connection: { endpoint, model, apiKey }, source } = await lookupConnection(config, ctx, env)
  const endpointValid = validDecisionEndpoint(endpoint)
  const modelValid = validDecisionModel(model)
  const keyFormatValid = apiKey === '' || validDecisionKey(apiKey)
  return {
    officialEndpoint: endpoint === DECISION_ENDPOINT,
    endpointValid,
    modelValid,
    keyFormatValid,
    configured: endpointValid && modelValid && apiKey !== '' && keyFormatValid,
    source,
  }
}
