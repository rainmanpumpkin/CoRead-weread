import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { parseEnv } from 'node:util'
import { inbox, readJson, writeJson } from '../shared/data.js'
import { isLocalBase, ModelConfigError, normalizeProvider, redactText, resolveConfig } from './model-client.js'

const settingsFile = inbox('model-settings.json')
const approvalFile = inbox('model-route.json')
const fields = { provider: 'COREAD_PROVIDER', base: 'COREAD_API_BASE', model: 'COREAD_MODEL', path: 'COREAD_API_PATH', key: 'COREAD_API_KEY' }

export function savedModelSettings() {
  let raw
  try { raw = fs.readFileSync(settingsFile, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null }
  try {
    const value = JSON.parse(raw)
    if (typeof value?.revision === 'string' && value.env && typeof value.env === 'object' && !Array.isArray(value.env) &&
      Object.values(value.env).every(entry => typeof entry === 'string')) return value
  } catch { /* Do not expose text from the credential file in a parse error. */ }
  throw new Error('Invalid saved model settings')
}

export function effectiveModelEnv(saved = savedModelSettings()) {
  return saved?.env || process.env
}

function editableSettings() {
  const saved = savedModelSettings()
  if (saved) return saved
  let file = {}
  try { file = parseEnv(fs.readFileSync(new URL('./.env', import.meta.url), 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  return { revision: null, env: { ...file, ...process.env } }
}

export function modelRoute(config) {
  const suffix = config.nativeAnthropic ? '/messages' : config.nativeGemini ? '/models/' : config.path
  const destination = new URL(config.base + suffix)
  const id = createHash('sha256').update(JSON.stringify([config.provider, destination.href])).digest('hex')
  return { id, provider: config.label,
    endpoint: redactText(destination.origin + destination.pathname, config.key), hasQuery: Boolean(destination.search) }
}

export function approvedRoute() { return readJson(approvalFile)?.route }

export function approveRoute(route) { writeJson(approvalFile, { route }) }

export function inheritLegacyRoute(route) {
  if (fs.existsSync(approvalFile)) return
  const temporary = `${approvalFile}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify({ route }), { mode: 0o600, flag: 'wx' })
    try { fs.linkSync(temporary, approvalFile) } catch (error) { if (error.code !== 'EEXIST') throw error }
  } finally { fs.rmSync(temporary, { force: true }) }
}

function project({ revision, env }) {
  const key = env.COREAD_API_KEY?.trim()
  const safeField = value => key && value?.includes(key) ? '' : (value || '').trim()
  const base = safeField(env.COREAD_API_BASE)
  const url = URL.parse(base)
  return {
    revision, hasKey: Boolean(key), provider: normalizeProvider(env.COREAD_PROVIDER),
    base: url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !/[?#]/u.test(base) ? base : '',
    model: safeField(env.COREAD_MODEL),
    // Legacy paths can contain private query parameters. Keep them server-side.
    path: /[?#]/u.test(env.COREAD_API_PATH || '') ? '' : safeField(env.COREAD_API_PATH),
  }
}

export const modelSettingsView = () => project(editableSettings())

export function prepareModelSettings(data) {
  const previous = editableSettings()
  if (data.revision !== previous.revision) return { conflict: true }
  const { keyMode } = data
  if (!['keep', 'replace', 'clear'].includes(keyMode)) throw new ModelConfigError('Invalid key action')
  const env = {}
  for (const field of ['provider', 'base', 'model', 'path', 'key']) {
    const value = data[field]
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value) || value.length > 4096) {
      throw new ModelConfigError('Invalid field')
    }
    env[fields[field]] = value.trim()
  }
  const key = keyMode === 'replace' ? env.COREAD_API_KEY : keyMode === 'keep' ? previous.env.COREAD_API_KEY?.trim() : ''
  if (keyMode === 'replace' && !key) throw new ModelConfigError('Missing API key')
  env.COREAD_API_KEY = key || ''

  // A dummy key lets us compare routes even when a legacy setup lacks a key.
  const config = resolveConfig({ ...env, COREAD_API_KEY: 'route-check' })
  let previousConfig
  try { previousConfig = resolveConfig({ ...previous.env, COREAD_API_KEY: 'route-check' }) }
  catch (error) { if (!(error instanceof ModelConfigError)) throw error }
  const sameBase = previousConfig?.provider === config.provider && previousConfig?.base === config.base
  if (sameBase && !env.COREAD_API_PATH && /[?#]/u.test(previous.env.COREAD_API_PATH || '')) {
    env.COREAD_API_PATH = previous.env.COREAD_API_PATH
  }
  const nextConfig = resolveConfig({ ...env, COREAD_API_KEY: 'route-check' })
  const sameRoute = previousConfig && modelRoute(previousConfig).id === modelRoute(nextConfig).id
  if (keyMode === 'keep' && key && !sameRoute) return { replaceKey: true }
  if (/[?#\\]/u.test(data.path) || (!sameRoute && !isLocalBase(nextConfig.base) && !nextConfig.base.startsWith('https://'))) {
    throw new ModelConfigError('Invalid endpoint')
  }
  if (sameRoute) {
    env.COREAD_ORG_ID = previous.env.COREAD_ORG_ID || ''
    env.COREAD_PROJECT_ID = previous.env.COREAD_PROJECT_ID || ''
  }
  resolveConfig(env)
  return { env }
}

export function saveModelSettings(env) {
  const current = savedModelSettings()
  const revision = current && JSON.stringify(current.env) === JSON.stringify(env) ? current.revision : randomUUID()
  const settings = { revision, env }
  if (revision !== current?.revision) writeJson(settingsFile, settings)
  return project(settings)
}
