// Background worker for Share Card (v0.2.0).
// - Uses Orca's native Host API (`workspace.readContext`, `workspace.list`, `agents.list`) +
//   push events (`workspace.changed`, `agent.status.changed`) to instantly detect the focused
//   workspace and whether it lives locally or on a paired cloud Server (`runtime:<id>`).
// - Coalesced `share.syncActive` + worker in-memory stale-while-revalidate caches + speculative
//   parallel `agent list` / `agent read` eliminate multi-hop waterfalls on cloud servers.
// - Writes validated PNGs to ~/Downloads (`node:fs/promises`) and copies to system clipboard
//   (`wl-copy` / `xclip` / `osascript` / `PowerShell -STA`) with graceful disk fallback.
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { copyPngBufferToClipboard, detectClipboardSupport, type ClipboardRunner } from './clipboard'
import {
  canonicalizeEnvironmentSelector,
  createOrcaCliAdapter,
  isTransientCliError,
  normalizeEnvironmentSelector,
  pickBestSessionId,
  rankEnvironmentsByLatestSession,
  resolveEnvironmentFromHostId,
  type EnvironmentSessionStats,
  type OrcaCliAdapter
} from './orcaCli'
import type {
  ShareActiveWorkspace,
  ShareEnvironmentOption,
  ShareSessionSummary,
  ShareSessionTranscript,
  ShareStatusInfo,
  ShareSyncResult
} from './protocol'

const PLUGIN_VERSION = '0.2.3'
const STORAGE_ENV_KEY = 'selectedEnvironment'
const STORAGE_ENVS_CACHE_KEY = 'cachedEnvironments'
const MAX_PNG_BYTES = 20 * 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil((MAX_PNG_BYTES * 4) / 3) + 128
const MAX_UPLOAD_CHUNKS = 1024
const UPLOAD_TTL_MS = 5 * 60 * 1000
const ENV_CACHE_TTL_MS = 60_000
const SESSIONS_CACHE_TTL_MS = 15_000
const SESSIONS_STALE_TTL_MS = 5 * 60_000
const TRANSCRIPT_CACHE_TTL_MS = 8_000
const TRANSCRIPT_STALE_TTL_MS = 5 * 60_000
const MAX_TRANSCRIPT_CACHE = 32
const MAX_PUSH_PAYLOAD_BYTES = 220 * 1024
const MAX_CLI_RETRY_ATTEMPTS = 3
const DEFAULT_RETRY_BASE_DELAY_MS = 250
const DEFAULT_DISCOVERY_GRACE_MS = 1_800
const DISCOVERY_UNAVAILABLE_COOLDOWN_MS = 30_000
const MAX_DISCOVERY_PAIRED_ENVS = 6
const PREFETCH_MAX_SESSIONS = 3
const PREFETCH_CONCURRENCY = 2
const PNG_DATA_URL_RE = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface PendingUpload {
  action: 'save' | 'copy'
  filename?: string
  totalChunks: number
  chunks: Map<number, string>
  totalChars: number
  createdAt: number
}

interface EnvCacheEntry {
  data: Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>>
  fetchedAt: number
}

interface SessionsCacheEntry {
  sessions: ShareSessionSummary[]
  cliPath: string | null
  fetchedAt: number
}

interface TranscriptCacheEntry {
  transcript: ShareSessionTranscript
  fetchedAt: number
}

interface FocusedHostContext {
  workspaceId: string | null
  displayName: string | null
  hostId: string | null
  path: string | null
  agentSessionIds: string[]
}

let testOutputDir: string | null = null
let testCliAdapter: OrcaCliAdapter | null = null
let testClipboardRunner: ClipboardRunner | null = null
let eventDebounceMs = 150
let retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS
let discoveryGraceMs = DEFAULT_DISCOVERY_GRACE_MS
let prefetchInTests = false

let envCache: EnvCacheEntry | null = null
let envInFlight: Promise<Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>>> | null = null
const sessionsCache = new Map<string, SessionsCacheEntry>()
const sessionsInFlight = new Map<string, Promise<Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>>()
const discoveryUnavailableUntil = new Map<string, number>()
const transcriptCache = new Map<string, TranscriptCacheEntry>()
const transcriptInFlight = new Map<string, Promise<ShareSessionTranscript>>()
const activeUploads = new Map<string, PendingUpload>()

let lastTrackedEnv = 'local'
let lastTrackedSessionId: string | null = null
let workspaceDebounceTimer: ReturnType<typeof setTimeout> | null = null
let agentStatusDebounceTimer: ReturnType<typeof setTimeout> | null = null

export function __setOutputDirForTests(dir: string | null): void {
  testOutputDir = dir
}

export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  testCliAdapter = adapter
}

export function __setClipboardRunnerForTests(runner: ClipboardRunner | null): void {
  testClipboardRunner = runner
}

export function __setDebounceMsForTests(ms: number): void {
  eventDebounceMs = ms
}

export function __setRetryDelayMsForTests(ms: number): void {
  retryBaseDelayMs = Math.max(0, ms)
}

export function __setDiscoveryGraceMsForTests(ms: number): void {
  discoveryGraceMs = Math.max(0, ms)
}

export function __setPrefetchInTestsForTests(enabled: boolean): void {
  prefetchInTests = enabled
}

export function __resetCachesForTests(): void {
  envCache = null
  envInFlight = null
  sessionsCache.clear()
  sessionsInFlight.clear()
  discoveryUnavailableUntil.clear()
  transcriptCache.clear()
  transcriptInFlight.clear()
  activeUploads.clear()
  lastTrackedEnv = 'local'
  lastTrackedSessionId = null
  eventDebounceMs = 150
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS
  discoveryGraceMs = DEFAULT_DISCOVERY_GRACE_MS
  prefetchInTests = false
  if (workspaceDebounceTimer) {
    clearTimeout(workspaceDebounceTimer)
    workspaceDebounceTimer = null
  }
  if (agentStatusDebounceTimer) {
    clearTimeout(agentStatusDebounceTimer)
    agentStatusDebounceTimer = null
  }
}

function resolveOutputDir(): string {
  return testOutputDir ?? join(homedir(), 'Downloads')
}

function createHostError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function safeHostname(): string {
  try {
    const h = hostname()
    return typeof h === 'string' && h.trim() ? h.trim() : 'local'
  } catch {
    return 'local'
  }
}

function safeUsername(): string {
  try {
    const name = userInfo().username
    if (typeof name === 'string' && name.trim()) return name.trim()
  } catch {
    // fallback to env vars
  }
  const envName = process.env.USER || process.env.LOGNAME || process.env.USERNAME
  return typeof envName === 'string' && envName.trim() ? envName.trim() : 'User'
}

function sanitizeFilename(raw: unknown): string {
  const fallback = `orca-share-card-${Date.now()}.png`
  if (typeof raw !== 'string') return fallback
  const base = basename(raw.trim().replace(/\\/g, '/'))
  if (!base || base === '.' || base === '..') return fallback
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^\.+/, '')
  if (!cleaned) return fallback
  const withExt = cleaned.toLowerCase().endsWith('.png') ? cleaned : `${cleaned}.png`
  return withExt.slice(0, 120)
}

function hasPngSignature(buf: Uint8Array): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

function decodePngDataUrl(dataUrl: unknown): Buffer {
  if (typeof dataUrl !== 'string') {
    throw createHostError('invalid_params', 'Expected dataUrl to be a PNG data URL string.')
  }
  const match = PNG_DATA_URL_RE.exec(dataUrl.trim())
  if (!match) {
    throw createHostError('invalid_params', 'Invalid PNG data URL format (expected data:image/png;base64,...).')
  }
  const compactBase64 = match[1].replace(/\s+/g, '')
  if (compactBase64.length === 0) {
    throw createHostError('invalid_params', 'PNG data URL payload is empty.')
  }
  if (compactBase64.length > MAX_BASE64_CHARS) {
    throw createHostError('too_large', `PNG payload exceeds maximum allowed size of ${MAX_PNG_BYTES} bytes.`)
  }
  const buf = Buffer.from(compactBase64, 'base64')
  if (buf.length > MAX_PNG_BYTES) {
    throw createHostError('too_large', `PNG exceeds maximum allowed size of ${MAX_PNG_BYTES} bytes.`)
  }
  if (!hasPngSignature(buf)) {
    throw createHostError('invalid_params', 'Decoded bytes do not contain a valid PNG signature.')
  }
  return buf
}

async function readSavedEnvironmentRaw(orca: OrcaWorkerApi): Promise<string | null> {
  try {
    const val = await orca.storage.get(STORAGE_ENV_KEY)
    if (typeof val === 'string' && val.trim()) {
      return normalizeEnvironmentSelector(val)
    }
  } catch {
    // ignore corrupt/unavailable storage
  }
  return null
}

async function readSavedEnvironment(orca: OrcaWorkerApi): Promise<string> {
  return (await readSavedEnvironmentRaw(orca)) ?? 'local'
}

async function notifySafe(orca: OrcaWorkerApi, title: string, body: string): Promise<void> {
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    orca.log(`Notification skipped: ${msg}`)
  }
}

async function saveBuffer(
  orca: OrcaWorkerApi,
  buf: Buffer,
  rawFilename?: string,
  options: { notify?: boolean } = {}
): Promise<{ ok: true; path: string; bytes: number; filename: string }> {
  const filename = sanitizeFilename(rawFilename)
  const outputDir = resolveOutputDir()
  await mkdir(outputDir, { recursive: true })
  const fullPath = join(outputDir, filename)
  await writeFile(fullPath, buf)
  orca.log(`Saved share card PNG (${buf.length} bytes) to ${fullPath}`)
  orca.panels.post('share.saved', { path: fullPath, filename, bytes: buf.length })
  if (options.notify !== false) {
    await notifySafe(orca, 'Share Card saved', fullPath)
  }
  return { ok: true, path: fullPath, bytes: buf.length, filename }
}

async function copyBuffer(
  orca: OrcaWorkerApi,
  buf: Buffer,
  rawFilename?: string
): Promise<{
  ok: true
  bytes: number
  tool: string
  fallback?: boolean
  path?: string
  filename?: string
  reason?: string
}> {
  const runner = testClipboardRunner ?? copyPngBufferToClipboard
  try {
    const res = await runner(buf)
    orca.log(`Copied share card PNG (${buf.length} bytes) via ${res.tool}`)
    orca.panels.post('share.copied', { bytes: buf.length, tool: res.tool })
    await notifySafe(orca, 'Share Card copied', `${buf.length} bytes copied via ${res.tool}`)
    return { ok: true, bytes: buf.length, tool: res.tool }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code !== 'unavailable') {
      throw err
    }
    const reason = err instanceof Error ? err.message : String(err)
    const saved = await saveBuffer(orca, buf, rawFilename, { notify: false })
    orca.log(`Clipboard unavailable (${reason}); saved share card PNG to ${saved.path}`)
    await notifySafe(orca, 'Share Card saved (clipboard unavailable)', saved.path)
    return {
      ok: true,
      bytes: saved.bytes,
      tool: 'disk-fallback',
      fallback: true,
      path: saved.path,
      filename: saved.filename,
      reason
    }
  }
}

function pruneStaleUploads(): void {
  const now = Date.now()
  for (const [id, upload] of activeUploads.entries()) {
    if (now - upload.createdAt > UPLOAD_TTL_MS) {
      activeUploads.delete(id)
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function safePostToPanels<K extends 'share.activeChanged' | 'share.sessionsUpdated' | 'share.transcriptUpdated'>(
  orca: OrcaWorkerApi,
  event: K,
  payload: Record<string, unknown>
): void {
  try {
    let out: Record<string, unknown> = payload
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    if (bytes > MAX_PUSH_PAYLOAD_BYTES) {
      if (event === 'share.activeChanged') {
        out = {
          ...payload,
          transcript: null,
          transcriptTooLargeForPush: true
        }
      } else if (event === 'share.transcriptUpdated') {
        out = {
          environment: payload.environment,
          sessionId: payload.sessionId,
          transcript: null,
          needsFetch: true
        }
      }
    }
    orca.panels.post(event, out as never)
  } catch (err) {
    orca.log(`Panel post (${event}) skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function knownEnvironments(): readonly ShareEnvironmentOption[] {
  return envCache?.data.environments ?? []
}

function canonicalEnvCacheKey(rawEnv: string): string {
  const normalized = normalizeEnvironmentSelector(rawEnv)
  if (normalized === 'local') return 'local'
  const canonical = canonicalizeEnvironmentSelector(normalized, knownEnvironments())
  return canonical.environment
}

/**
 * Rewrites non-CLI aliases (runtimeId / installationId / pairedDeviceId / case-variant name)
 * to the environment's canonical `id`, while keeping exact `id` or `name` selectors intact.
 */
function resolveCliEnvSelector(
  rawEnv: string,
  envs: readonly ShareEnvironmentOption[] = knownEnvironments()
): string {
  const normalized = normalizeEnvironmentSelector(rawEnv)
  if (normalized === 'local') return 'local'
  const directIdOrName = envs.find((e) => e.id === normalized || e.name === normalized)
  if (directIdOrName) return normalized
  const canonical = canonicalizeEnvironmentSelector(normalized, envs)
  return canonical.matched ? canonical.environment : normalized
}

async function readPersistedEnvironments(orca: OrcaWorkerApi): Promise<ShareEnvironmentOption[]> {
  try {
    const raw = await orca.storage.get(STORAGE_ENVS_CACHE_KEY)
    if (!Array.isArray(raw)) return []
    const valid: ShareEnvironmentOption[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      if (typeof obj.id !== 'string' || !obj.id.trim() || typeof obj.name !== 'string') continue
      valid.push({
        id: obj.id.trim(),
        name: obj.name.trim() || obj.id.trim(),
        kind: obj.kind === 'paired' ? 'paired' : 'local',
        platform: typeof obj.platform === 'string' ? obj.platform : null,
        endpoint: typeof obj.endpoint === 'string' ? obj.endpoint : null,
        runtimeId: typeof obj.runtimeId === 'string' ? obj.runtimeId : null,
        installationId: typeof obj.installationId === 'string' ? obj.installationId : null,
        pairedDeviceId: typeof obj.pairedDeviceId === 'string' ? obj.pairedDeviceId : null,
        lastUsedAt: typeof obj.lastUsedAt === 'number' ? obj.lastUsedAt : 0
      })
    }
    return valid
  } catch {
    return []
  }
}

function writePersistedEnvironments(orca: OrcaWorkerApi, environments: readonly ShareEnvironmentOption[]): void {
  const paired = environments.filter((e) => e.kind === 'paired')
  if (paired.length === 0) return
  void orca.storage
    .set(
      STORAGE_ENVS_CACHE_KEY,
      paired.map((e) => ({
        id: e.id,
        name: e.name,
        kind: e.kind,
        platform: e.platform,
        endpoint: e.endpoint,
        runtimeId: e.runtimeId,
        installationId: e.installationId ?? null,
        pairedDeviceId: e.pairedDeviceId ?? null,
        lastUsedAt: e.lastUsedAt
      }))
    )
    .catch(() => {})
}

function transcriptKey(env: string, sessionId: string): string {
  return `${canonicalEnvCacheKey(env)}::${sessionId.trim()}`
}

function setTranscriptCache(env: string, sessionId: string, transcript: ShareSessionTranscript): void {
  const key = transcriptKey(env, sessionId)
  if (transcriptCache.has(key)) transcriptCache.delete(key)
  transcriptCache.set(key, { transcript, fetchedAt: Date.now() })
  while (transcriptCache.size > MAX_TRANSCRIPT_CACHE) {
    const oldest = transcriptCache.keys().next().value
    if (oldest === undefined) break
    transcriptCache.delete(oldest)
  }
}

function transcriptsDiffer(a: ShareSessionTranscript, b: ShareSessionTranscript): boolean {
  if (a.messages.length !== b.messages.length || a.toolCount !== b.toolCount || a.state !== b.state) {
    return true
  }
  const lastA = a.messages[a.messages.length - 1]
  const lastB = b.messages[b.messages.length - 1]
  if (!lastA && !lastB) return false
  if (!lastA || !lastB) return true
  return lastA.id !== lastB.id || lastA.text !== lastB.text
}

function sessionsDiffer(a: readonly ShareSessionSummary[], b: readonly ShareSessionSummary[]): boolean {
  if (a.length !== b.length) return true
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].updatedAt !== b[i].updatedAt || a[i].title !== b[i].title) {
      return true
    }
  }
  return false
}

async function getEnvironmentsCached(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  force = false
): Promise<Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>>> {
  if (!force && envCache && Date.now() - envCache.fetchedAt < ENV_CACHE_TTL_MS) {
    return envCache.data
  }
  if (!force && envInFlight) return envInFlight
  const p = (async () => {
    let lastData: Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>> | null = null
    for (let attempt = 1; attempt <= MAX_CLI_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const data = await cli.listEnvironments()
        lastData = data
        if (!data.error) {
          envCache = { data, fetchedAt: Date.now() }
          if (!testCliAdapter) {
            writePersistedEnvironments(orca, data.environments)
          }
          return data
        }
        if (attempt < MAX_CLI_RETRY_ATTEMPTS && isTransientCliError(data.errorCode, data.error)) {
          await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1))
          continue
        }
        break
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const code = (err as { code?: string } | null)?.code
        if (attempt < MAX_CLI_RETRY_ATTEMPTS && isTransientCliError(code, msg)) {
          await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1))
          continue
        }
        lastData = {
          environments: [
            {
              id: 'local',
              name: safeHostname(),
              kind: 'local',
              platform: process.platform,
              endpoint: null,
              runtimeId: null,
              lastUsedAt: 0
            }
          ],
          localMachine: { name: safeHostname(), platform: process.platform },
          detectedEnvironment: 'local',
          cliPath: cli.cliPath(),
          error: msg,
          ...(code ? { errorCode: code } : {})
        }
        break
      }
    }

    // Preserve previous good in-memory cache or persisted paired list if live probe failed transiently
    if (envCache && envCache.data.environments.length > 0) {
      return envCache.data
    }
    const persistedPaired = await readPersistedEnvironments(orca)
    if (persistedPaired.length > 0 && lastData) {
      const localOnly = lastData.environments.filter((e) => e.kind === 'local')
      const merged = [...localOnly, ...persistedPaired]
      return {
        ...lastData,
        environments: merged
      }
    }
    return lastData!
  })().finally(() => {
    if (envInFlight === p) envInFlight = null
  })
  envInFlight = p
  return p
}

async function fetchSessionsFresh(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  rawEnv: string
): Promise<Awaited<ReturnType<OrcaCliAdapter['listSessions']>>> {
  const initialEnv = resolveCliEnvSelector(rawEnv)
  const cacheKey = canonicalEnvCacheKey(initialEnv)
  const existing = sessionsInFlight.get(cacheKey)
  if (existing) return existing

  const p = (async () => {
    let currentEnv = initialEnv
    let envRefreshed = false
    let lastRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>> | null = null

    for (let attempt = 1; attempt <= MAX_CLI_RETRY_ATTEMPTS; attempt += 1) {
      let res: Awaited<ReturnType<OrcaCliAdapter['listSessions']>>
      try {
        res = await cli.listSessions(currentEnv)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const code = (err as { code?: string } | null)?.code
        res = {
          sessions: [],
          environment: currentEnv,
          cliPath: cli.cliPath(),
          error: msg,
          ...(code ? { errorCode: code } : {})
        }
      }
      lastRes = res

      if (!res.error) {
        const finalKey = canonicalEnvCacheKey(res.environment || currentEnv)
        sessionsCache.set(finalKey, {
          sessions: res.sessions,
          cliPath: res.cliPath,
          fetchedAt: Date.now()
        })
        return res
      }

      // If CLI rejected the --environment selector (e.g. stale runtimeId/name after re-pair),
      // force-refresh paired environments once and retry with the canonical environment id.
      if (!envRefreshed && currentEnv !== 'local' && res.errorCode === 'invalid_argument') {
        envRefreshed = true
        const envInfo = await getEnvironmentsCached(orca, cli, true)
        const resolved = canonicalizeEnvironmentSelector(currentEnv, envInfo.environments)
        if (resolved.matched && resolved.environment !== currentEnv) {
          currentEnv = resolved.environment
          continue
        }
      }

      if (attempt < MAX_CLI_RETRY_ATTEMPTS && isTransientCliError(res.errorCode, res.error)) {
        await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1))
        continue
      }
      break
    }

    return lastRes!
  })().finally(() => {
    if (sessionsInFlight.get(cacheKey) === p) sessionsInFlight.delete(cacheKey)
  })
  sessionsInFlight.set(cacheKey, p)
  return p
}

async function fetchTranscriptFresh(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  rawEnv: string,
  sessionId: string,
  limit = 100
): Promise<ShareSessionTranscript> {
  const initialEnv = resolveCliEnvSelector(rawEnv)
  const key = transcriptKey(initialEnv, sessionId)
  const existing = transcriptInFlight.get(key)
  if (existing) return existing

  const p = (async () => {
    let currentEnv = initialEnv
    let envRefreshed = false
    let lastErr: unknown = null

    for (let attempt = 1; attempt <= MAX_CLI_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const transcript = await cli.readSession(sessionId, limit, currentEnv)
        setTranscriptCache(currentEnv, sessionId, transcript)
        return transcript
      } catch (err) {
        lastErr = err
        const msg = err instanceof Error ? err.message : String(err)
        const code = (err as { code?: string } | null)?.code

        if (!envRefreshed && currentEnv !== 'local' && code === 'invalid_argument') {
          envRefreshed = true
          const envInfo = await getEnvironmentsCached(orca, cli, true)
          const resolved = canonicalizeEnvironmentSelector(currentEnv, envInfo.environments)
          if (resolved.matched && resolved.environment !== currentEnv) {
            currentEnv = resolved.environment
            continue
          }
        }

        if (attempt < MAX_CLI_RETRY_ATTEMPTS && isTransientCliError(code, msg)) {
          await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1))
          continue
        }
        throw err
      }
    }

    throw lastErr
  })().finally(() => {
    if (transcriptInFlight.get(key) === p) transcriptInFlight.delete(key)
  })
  transcriptInFlight.set(key, p)
  return p
}

function prefetchRecentSessions(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  env: string,
  sessions: readonly ShareSessionSummary[],
  activeSessionId: string | null
): void {
  if (testCliAdapter && !prefetchInTests) return
  const now = Date.now()
  const targets = sessions
    .filter((s) => s.id !== activeSessionId)
    .filter((s) => {
      const hit = transcriptCache.get(transcriptKey(env, s.id))
      return !hit || now - hit.fetchedAt >= TRANSCRIPT_CACHE_TTL_MS
    })
    .slice(0, PREFETCH_MAX_SESSIONS)

  if (targets.length === 0) return

  let cursor = 0
  const runWorker = async () => {
    while (cursor < targets.length) {
      const next = targets[cursor]
      cursor += 1
      try {
        await fetchTranscriptFresh(orca, cli, env, next.id, 100)
      } catch {
        // Silent background warm-up; ignore errors
      }
    }
  }
  const count = Math.min(PREFETCH_CONCURRENCY, targets.length)
  for (let i = 0; i < count; i += 1) {
    void runWorker()
  }
}

async function readFocusedHostContext(orca: OrcaWorkerApi): Promise<FocusedHostContext | null> {
  const canReadContext = orca.host.has('workspace.readContext')
  const canListWorkspaces = orca.host.has('workspace.list')
  const canListAgents = orca.host.has('agents.list')
  if (!canReadContext) return null

  const [ctxRes, wsRes, agentsRes] = await Promise.all([
    orca.host.call('workspace.readContext').catch(() => null),
    canListWorkspaces ? orca.host.call('workspace.list').catch(() => null) : Promise.resolve(null),
    canListAgents ? orca.host.call('agents.list').catch(() => null) : Promise.resolve(null)
  ])

  if (!ctxRes) return null
  const workspaceId =
    typeof ctxRes.workspaceId === 'string' && ctxRes.workspaceId.trim() ? ctxRes.workspaceId.trim() : null
  const displayName =
    typeof ctxRes.displayName === 'string' && ctxRes.displayName.trim() ? ctxRes.displayName.trim() : null

  let hostId: string | null = null
  let path: string | null = null
  const workspaces = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : []
  if (workspaces.length > 0) {
    const matched =
      (workspaceId ? workspaces.find((w) => w.id === workspaceId) : undefined) ||
      (displayName
        ? workspaces.find(
            (w) => w.name === displayName && (!ctxRes.branch || w.branch === ctxRes.branch)
          ) || workspaces.find((w) => w.name === displayName)
        : undefined)
    if (matched) {
      hostId = typeof matched.hostId === 'string' && matched.hostId.trim() ? matched.hostId.trim() : null
      path = typeof matched.path === 'string' && matched.path.trim() ? matched.path.trim() : null
      if (!hostId && matched.projectId && orca.host.has('project.list')) {
        const projRes = await orca.host.call('project.list').catch(() => null)
        const proj = projRes?.projects?.find((p) => p.id === matched.projectId)
        if (proj && typeof proj.hostId === 'string' && proj.hostId.trim()) {
          hostId = proj.hostId.trim()
        }
      }
      if (!hostId) {
        hostId = 'local'
      }
    }
  }

  // Fallback: infer hostId directly from workspaceId prefix when workspace.list missed/truncated it.
  if (!hostId && workspaceId) {
    if (workspaceId.startsWith('runtime:')) {
      const sep = workspaceId.indexOf('::')
      hostId = sep > 0 ? workspaceId.slice(0, sep) : workspaceId
    } else if (workspaceId.startsWith('ssh:')) {
      hostId = 'local'
    }
  }

  const agents = Array.isArray(agentsRes?.agents) ? agentsRes.agents : []
  const sortedAgents = [...agents].sort((a, b) => {
    const aWorking = a.state === 'working' ? 1 : 0
    const bWorking = b.state === 'working' ? 1 : 0
    if (aWorking !== bWorking) return bWorking - aWorking
    return (b.stateStartedAt || 0) - (a.stateStartedAt || 0)
  })
  const agentSessionIds = sortedAgents
    .map((a) => (typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : ''))
    .filter(Boolean)

  return { workspaceId, displayName, hostId, path, agentSessionIds }
}

function chooseFallbackSessionId(sessions: readonly ShareSessionSummary[]): string | null {
  if (sessions.length === 0) return null
  const withPreview = sessions.find((s) => s.preview && s.preview.length > 0)
  return (withPreview ?? sessions[0]).id
}

function buildStatus(cli: OrcaCliAdapter, selectedEnvironment: string): ShareStatusInfo {
  return {
    outputDir: resolveOutputDir(),
    version: PLUGIN_VERSION,
    cliPath: cli.cliPath(),
    display: process.env.DISPLAY ?? process.env.WAYLAND_DISPLAY ?? null,
    platform: process.platform,
    hostname: safeHostname(),
    username: safeUsername(),
    clipboard: detectClipboardSupport(),
    selectedEnvironment
  }
}

function latestUpdatedAt(sessions: readonly ShareSessionSummary[]): number {
  let maxTs = 0
  for (const s of sessions) {
    if (typeof s.updatedAt === 'number' && s.updatedAt > maxTs) {
      maxTs = s.updatedAt
    }
  }
  return maxTs
}

function rankEnvironmentsWithCache(
  environments: readonly ShareEnvironmentOption[],
  extraResults?: ReadonlyMap<string, Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>
): ShareEnvironmentOption[] {
  const stats = new Map<string, EnvironmentSessionStats>()
  for (const env of environments) {
    const extra = extraResults?.get(env.id)
    if (extra && !extra.error) {
      stats.set(env.id, {
        sessionCount: extra.sessions.length,
        latestSessionAt: latestUpdatedAt(extra.sessions)
      })
      continue
    }
    const cached = sessionsCache.get(canonicalEnvCacheKey(env.id))
    if (cached) {
      stats.set(env.id, {
        sessionCount: cached.sessions.length,
        latestSessionAt: latestUpdatedAt(cached.sessions)
      })
    }
  }
  return rankEnvironmentsByLatestSession(environments, stats)
}

async function probeEnvironmentsForBest(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  environments: readonly ShareEnvironmentOption[],
  force: boolean,
  alreadyProbed?: ReadonlyMap<string, Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>
): Promise<{
  rankedEnvironments: ShareEnvironmentOption[]
  bestEnvId: string | null
  bestSessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>> | null
  resultsByEnv: Map<string, Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>
}> {
  const now = Date.now()
  const resultsByEnv = new Map<string, Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>()
  if (alreadyProbed) {
    for (const [k, v] of alreadyProbed.entries()) {
      resultsByEnv.set(k, v)
    }
  }

  const localEnvs = environments.filter((e) => e.kind === 'local')
  const pairedEnvs = environments.filter((e) => e.kind === 'paired').slice(0, MAX_DISCOVERY_PAIRED_ENVS)
  const candidates = [...localEnvs, ...pairedEnvs]

  const runBatch = async (batch: readonly ShareEnvironmentOption[]): Promise<void> => {
    const pending: { envId: string; promise: Promise<Awaited<ReturnType<OrcaCliAdapter['listSessions']>>> }[] = []

    for (const env of batch) {
      if (resultsByEnv.has(env.id)) continue
      const envKey = canonicalEnvCacheKey(env.id)
      const cached = !force ? sessionsCache.get(envKey) : undefined
      if (cached && now - cached.fetchedAt < SESSIONS_CACHE_TTL_MS) {
        resultsByEnv.set(env.id, {
          sessions: cached.sessions,
          environment: env.id,
          cliPath: cached.cliPath
        })
        continue
      }
      const p = fetchSessionsFresh(orca, cli, env.id)
        .then((res) => {
          if (res.error) {
            if (env.kind === 'paired') {
              discoveryUnavailableUntil.set(envKey, Date.now() + DISCOVERY_UNAVAILABLE_COOLDOWN_MS)
            }
          } else {
            discoveryUnavailableUntil.delete(envKey)
          }
          resultsByEnv.set(env.id, res)
          return res
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          if (env.kind === 'paired') {
            discoveryUnavailableUntil.set(envKey, Date.now() + DISCOVERY_UNAVAILABLE_COOLDOWN_MS)
          }
          const fallback: Awaited<ReturnType<OrcaCliAdapter['listSessions']>> = {
            sessions: [],
            environment: env.id,
            cliPath: cli.cliPath(),
            error: msg
          }
          resultsByEnv.set(env.id, fallback)
          return fallback
        })
      pending.push({ envId: env.id, promise: p })
    }

    if (pending.length === 0) return

    const hasLiveSessionsAlready = () => {
      for (const r of resultsByEnv.values()) {
        if (!r.error && r.sessions.length > 0) return true
      }
      return false
    }

    await new Promise<void>((resolve) => {
      let remaining = pending.length
      let done = false
      let graceTimer: ReturnType<typeof setTimeout> | null = null

      const finish = () => {
        if (done) return
        done = true
        if (graceTimer) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
        resolve()
      }

      const armGraceIfReady = () => {
        if (done || graceTimer || remaining <= 0) return
        if (!hasLiveSessionsAlready()) return
        if (discoveryGraceMs <= 0) return
        graceTimer = setTimeout(finish, discoveryGraceMs)
      }

      armGraceIfReady()

      for (const item of pending) {
        void item.promise.finally(() => {
          remaining -= 1
          if (remaining <= 0) {
            finish()
            return
          }
          armGraceIfReady()
        })
      }
    })
  }

  const activeBatch: ShareEnvironmentOption[] = []
  const cooledDownPaired: ShareEnvironmentOption[] = []
  for (const env of candidates) {
    const envKey = canonicalEnvCacheKey(env.id)
    const cooled =
      !force &&
      env.kind === 'paired' &&
      !resultsByEnv.has(env.id) &&
      (discoveryUnavailableUntil.get(envKey) ?? 0) > now
    if (cooled) {
      cooledDownPaired.push(env)
    } else {
      activeBatch.push(env)
    }
  }

  await runBatch(activeBatch)

  // If no machine returned real sessions yet, also probe cooled-down paired servers so Mac never falls back to empty Local
  const foundAnyReal = Array.from(resultsByEnv.values()).some((r) => !r.error && r.sessions.length > 0)
  if (!foundAnyReal && cooledDownPaired.length > 0) {
    await runBatch(cooledDownPaired)
  }

  const rankedEnvironments = rankEnvironmentsWithCache(environments, resultsByEnv)
  let bestEnvId: string | null = null
  let bestSessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>> | null = null

  for (const env of rankedEnvironments) {
    const res = resultsByEnv.get(env.id)
    if (res && !res.error && res.sessions.length > 0) {
      bestEnvId = env.id
      bestSessionsRes = res
      break
    }
    const staleCached = sessionsCache.get(canonicalEnvCacheKey(env.id))
    if (staleCached && staleCached.sessions.length > 0) {
      bestEnvId = env.id
      bestSessionsRes = {
        sessions: staleCached.sessions,
        environment: env.id,
        cliPath: staleCached.cliPath
      }
      break
    }
  }

  return { rankedEnvironments, bestEnvId, bestSessionsRes, resultsByEnv }
}

async function performSyncActive(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  opts: { environment?: string; force?: boolean; followActive?: boolean; preferredSessionId?: string } = {}
): Promise<ShareSyncResult> {
  const force = opts.force === true
  const followActive = opts.followActive !== false
  const preferredSessionId =
    typeof opts.preferredSessionId === 'string' && opts.preferredSessionId.trim()
      ? opts.preferredSessionId.trim()
      : null

  const [hostCtx, envInfoInitial, savedEnvRaw] = await Promise.all([
    followActive ? readFocusedHostContext(orca) : Promise.resolve(null),
    getEnvironmentsCached(orca, cli, force),
    readSavedEnvironmentRaw(orca)
  ])

  let envInfo = envInfoInitial
  let environments: ShareEnvironmentOption[] = envInfo.environments
  let targetEnv = savedEnvRaw ?? 'local'
  let autoSelectedEnvironment = false
  let focusedPairedResolved = false
  let focusedLocalWithActiveAgents = false

  if (opts.environment !== undefined) {
    targetEnv = resolveCliEnvSelector(opts.environment, environments)
  } else if (followActive && hostCtx?.hostId) {
    let resolved = resolveEnvironmentFromHostId(hostCtx.hostId, environments)
    if (!resolved.matchedKnown && hostCtx.hostId.startsWith('runtime:') && !force) {
      // Paired list may have updated since worker startup; refresh once.
      envInfo = await getEnvironmentsCached(orca, cli, true)
      environments = envInfo.environments
      resolved = resolveEnvironmentFromHostId(hostCtx.hostId, environments)
    }
    if (resolved.environment) {
      targetEnv = resolved.environment
      autoSelectedEnvironment = true
      focusedPairedResolved = hostCtx.hostId.startsWith('runtime:')
      focusedLocalWithActiveAgents =
        !focusedPairedResolved && targetEnv === 'local' && hostCtx.agentSessionIds.length > 0
    }
  } else {
    targetEnv = resolveCliEnvSelector(targetEnv, environments)
  }

  // Decide whether automatic multi-environment discovery should rank machines by newest real session:
  // Triggered on auto-follow startup/Welcome screen or empty local context whenever paired servers exist
  // and the user hasn't manually overridden the machine.
  const hasMultipleEnvironments = environments.length > 1
  const shouldDiscoverBestEnv =
    opts.environment === undefined &&
    followActive &&
    hasMultipleEnvironments &&
    !focusedPairedResolved &&
    !focusedLocalWithActiveAgents

  // If every candidate environment is already warm in cache, pick the top-ranked live environment immediately
  if (shouldDiscoverBestEnv && !force) {
    const allKnownWarm = environments.every((e) => {
      const key = canonicalEnvCacheKey(e.id)
      const c = sessionsCache.get(key)
      if (c && Date.now() - c.fetchedAt < SESSIONS_STALE_TTL_MS) return true
      return e.kind === 'paired' && (discoveryUnavailableUntil.get(key) ?? 0) > Date.now()
    })
    if (allKnownWarm) {
      environments = rankEnvironmentsWithCache(environments)
      const topLive = environments.find((e) => (e.sessionCount ?? 0) > 0)
      if (topLive) {
        targetEnv = topLive.id
        autoSelectedEnvironment = true
      }
    }
  }

  let activeWorkspace: ShareActiveWorkspace | null = hostCtx
    ? {
        workspaceId: hostCtx.workspaceId,
        displayName: hostCtx.displayName,
        hostId: hostCtx.hostId,
        path: hostCtx.path,
        environment: targetEnv
      }
    : null

  const matchTarget = hostCtx
    ? {
        sessionIds: hostCtx.agentSessionIds,
        worktreeId: hostCtx.workspaceId,
        displayName: hostCtx.displayName,
        path: hostCtx.path
      }
    : null

  // Warm cache fast path (instant switch between recently viewed local or cloud workspaces)
  const canUseWarmFastPath =
    !force &&
    (!shouldDiscoverBestEnv ||
      environments.every((e) => {
        const key = canonicalEnvCacheKey(e.id)
        const c = sessionsCache.get(key)
        if (c && Date.now() - c.fetchedAt < SESSIONS_STALE_TTL_MS) return true
        return e.kind === 'paired' && (discoveryUnavailableUntil.get(key) ?? 0) > Date.now()
      }))

  if (canUseWarmFastPath) {
    const envCacheKey = canonicalEnvCacheKey(targetEnv)
    const cachedSessEntry = sessionsCache.get(envCacheKey)
    const cachedPreferred =
      !followActive &&
      preferredSessionId &&
      cachedSessEntry?.sessions.some((s) => s.id === preferredSessionId)
        ? preferredSessionId
        : null
    const cachedMatchedId = cachedSessEntry
      ? cachedPreferred ||
        pickBestSessionId(cachedSessEntry.sessions, matchTarget) ||
        chooseFallbackSessionId(cachedSessEntry.sessions)
      : null
    const speculativeSessionId =
      (!followActive && preferredSessionId) || hostCtx?.agentSessionIds[0] || cachedMatchedId

    const cachedTransEntry = speculativeSessionId
      ? transcriptCache.get(transcriptKey(targetEnv, speculativeSessionId))
      : undefined

    if (cachedSessEntry && cachedSessEntry.sessions.length > 0 && cachedTransEntry && speculativeSessionId) {
      const sessAge = Date.now() - cachedSessEntry.fetchedAt
      const transAge = Date.now() - cachedTransEntry.fetchedAt
      if (sessAge < SESSIONS_STALE_TTL_MS && transAge < TRANSCRIPT_STALE_TTL_MS) {
        lastTrackedEnv = targetEnv
        lastTrackedSessionId = speculativeSessionId

        if (sessAge >= SESSIONS_CACHE_TTL_MS || transAge >= TRANSCRIPT_CACHE_TTL_MS) {
          const bgEnv = targetEnv
          const bgSid = speculativeSessionId
          const prevSessions = cachedSessEntry.sessions
          const prevTranscript = cachedTransEntry.transcript
          void Promise.all([
            fetchSessionsFresh(orca, cli, bgEnv).catch(() => null),
            fetchTranscriptFresh(orca, cli, bgEnv, bgSid, 100).catch(() => null)
          ]).then(([freshSess, freshTrans]) => {
            if (freshSess && !freshSess.error && sessionsDiffer(prevSessions, freshSess.sessions)) {
              const nextActive =
                (!followActive && preferredSessionId && freshSess.sessions.some((s) => s.id === preferredSessionId)
                  ? preferredSessionId
                  : null) ||
                pickBestSessionId(freshSess.sessions, matchTarget) ||
                bgSid
              safePostToPanels(orca, 'share.sessionsUpdated', {
                environment: bgEnv,
                sessions: freshSess.sessions,
                activeSessionId: nextActive
              })
            }
            if (freshTrans && transcriptsDiffer(prevTranscript, freshTrans)) {
              safePostToPanels(orca, 'share.transcriptUpdated', {
                environment: bgEnv,
                sessionId: bgSid,
                transcript: freshTrans
              })
            }
          })
        }

        const rankedEnvs = rankEnvironmentsWithCache(environments)
        return {
          status: buildStatus(cli, savedEnvRaw ?? 'local'),
          environments: rankedEnvs,
          activeEnvironment: targetEnv,
          autoSelectedEnvironment,
          activeWorkspace,
          sessions: cachedSessEntry.sessions,
          activeSessionId: speculativeSessionId,
          transcript: cachedTransEntry.transcript,
          fromCache: true,
          ...(sessAge >= SESSIONS_CACHE_TTL_MS || transAge >= TRANSCRIPT_CACHE_TTL_MS ? { stale: true } : {})
        }
      }
    }
  }

  let sessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>>
  let prefetchedTranscript: ShareSessionTranscript | null = null
  let rankedEnvironments: ShareEnvironmentOption[] = environments

  if (shouldDiscoverBestEnv) {
    // Probe all environments in parallel and auto-select the machine with the newest real session
    const probe = await probeEnvironmentsForBest(orca, cli, environments, force)
    rankedEnvironments = probe.rankedEnvironments
    if (probe.bestEnvId && probe.bestSessionsRes) {
      targetEnv = probe.bestEnvId
      autoSelectedEnvironment = true
      sessionsRes = probe.bestSessionsRes
    } else {
      // Every machine had 0 sessions (or errored); prefer first non-error environment, else targetEnv
      const fallbackEnv = rankedEnvironments[0]?.id || targetEnv
      targetEnv = fallbackEnv
      sessionsRes = probe.resultsByEnv.get(fallbackEnv) || {
        sessions: [],
        environment: targetEnv,
        cliPath: cli.cliPath()
      }
    }
  } else {
    // Focused workspace or explicit manual environment: single-target fast path
    const envCacheKey = canonicalEnvCacheKey(targetEnv)
    const cachedSessEntry = !force ? sessionsCache.get(envCacheKey) : undefined
    const cachedPreferred =
      !followActive &&
      preferredSessionId &&
      cachedSessEntry?.sessions.some((s) => s.id === preferredSessionId)
        ? preferredSessionId
        : null
    const cachedMatchedId = cachedSessEntry
      ? cachedPreferred ||
        pickBestSessionId(cachedSessEntry.sessions, matchTarget) ||
        chooseFallbackSessionId(cachedSessEntry.sessions)
      : null
    const speculativeSessionId =
      (!followActive && preferredSessionId) || hostCtx?.agentSessionIds[0] || cachedMatchedId
    const sessionsCacheFresh =
      Boolean(cachedSessEntry) && Date.now() - cachedSessEntry!.fetchedAt < SESSIONS_CACHE_TTL_MS

    if (sessionsCacheFresh && cachedSessEntry) {
      sessionsRes = {
        sessions: cachedSessEntry.sessions,
        environment: targetEnv,
        cliPath: cachedSessEntry.cliPath
      }
      if (speculativeSessionId) {
        prefetchedTranscript = await fetchTranscriptFresh(orca, cli, targetEnv, speculativeSessionId, 100).catch(
          () => null
        )
      }
    } else if (speculativeSessionId) {
      const [sRes, tRes] = await Promise.all([
        fetchSessionsFresh(orca, cli, targetEnv),
        fetchTranscriptFresh(orca, cli, targetEnv, speculativeSessionId, 100).catch(() => null)
      ])
      sessionsRes = sRes
      prefetchedTranscript = tRes
    } else {
      sessionsRes = await fetchSessionsFresh(orca, cli, targetEnv)
    }

    // If an auto-followed focused host unexpectedly has 0 real sessions and other environments exist,
    // fall back to probing all environments so we never strand the user on an empty/demo screen.
    if (
      opts.environment === undefined &&
      followActive &&
      hasMultipleEnvironments &&
      !sessionsRes.error &&
      sessionsRes.sessions.length === 0
    ) {
      const already = new Map<string, Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>([
        [targetEnv, sessionsRes]
      ])
      const probe = await probeEnvironmentsForBest(orca, cli, environments, force, already)
      rankedEnvironments = probe.rankedEnvironments
      if (probe.bestEnvId && probe.bestSessionsRes) {
        targetEnv = probe.bestEnvId
        autoSelectedEnvironment = true
        sessionsRes = probe.bestSessionsRes
        prefetchedTranscript = null
      }
    } else {
      rankedEnvironments = rankEnvironmentsWithCache(environments)
    }
  }

  if (activeWorkspace) {
    activeWorkspace = { ...activeWorkspace, environment: targetEnv }
  }

  if (sessionsRes.error) {
    // Graceful stale fallback: never wipe a previously cached session list on transient remote hiccup
    const staleSessions = sessionsCache.get(canonicalEnvCacheKey(targetEnv))
    if (staleSessions && staleSessions.sessions.length > 0) {
      const staleActiveId =
        (!followActive &&
        preferredSessionId &&
        staleSessions.sessions.some((s) => s.id === preferredSessionId)
          ? preferredSessionId
          : null) ||
        pickBestSessionId(staleSessions.sessions, matchTarget) ||
        chooseFallbackSessionId(staleSessions.sessions)
      const staleTrans = staleActiveId
        ? transcriptCache.get(transcriptKey(targetEnv, staleActiveId))?.transcript ?? null
        : null
      return {
        status: buildStatus(cli, savedEnvRaw ?? 'local'),
        environments: rankedEnvironments,
        activeEnvironment: targetEnv,
        autoSelectedEnvironment,
        activeWorkspace,
        sessions: staleSessions.sessions,
        activeSessionId: staleActiveId,
        transcript: staleTrans,
        fromCache: true,
        stale: true,
        error: sessionsRes.error,
        ...(sessionsRes.errorCode ? { errorCode: sessionsRes.errorCode } : {})
      }
    }

    return {
      status: buildStatus(cli, savedEnvRaw ?? 'local'),
      environments: rankedEnvironments,
      activeEnvironment: targetEnv,
      autoSelectedEnvironment,
      activeWorkspace,
      sessions: [],
      activeSessionId: null,
      transcript: null,
      fromCache: false,
      error: sessionsRes.error,
      ...(sessionsRes.errorCode ? { errorCode: sessionsRes.errorCode } : {})
    }
  }

  const sessions = sessionsRes.sessions
  const activeSessionId =
    (!followActive && preferredSessionId && sessions.some((s) => s.id === preferredSessionId)
      ? preferredSessionId
      : null) ||
    pickBestSessionId(sessions, matchTarget) ||
    (preferredSessionId && sessions.some((s) => s.id === preferredSessionId) ? preferredSessionId : null) ||
    (sessionsRes.activeSessionId && sessions.some((s) => s.id === sessionsRes.activeSessionId)
      ? sessionsRes.activeSessionId
      : null) ||
    chooseFallbackSessionId(sessions)

  let transcript: ShareSessionTranscript | null = null
  let transcriptError: string | undefined
  let transcriptErrorCode: string | undefined
  let usedStaleTranscript = false

  if (activeSessionId) {
    if (prefetchedTranscript && prefetchedTranscript.sessionId === activeSessionId) {
      transcript = prefetchedTranscript
    } else if (!force) {
      const hit = transcriptCache.get(transcriptKey(targetEnv, activeSessionId))
      if (hit && Date.now() - hit.fetchedAt < TRANSCRIPT_CACHE_TTL_MS) {
        transcript = hit.transcript
      }
    }
    if (!transcript) {
      try {
        transcript = await fetchTranscriptFresh(orca, cli, targetEnv, activeSessionId, 100)
      } catch (err) {
        const staleHit = transcriptCache.get(transcriptKey(targetEnv, activeSessionId))
        if (staleHit) {
          transcript = staleHit.transcript
          usedStaleTranscript = true
        } else {
          transcript = null
          transcriptError = err instanceof Error ? err.message : String(err)
          const code = (err as { code?: string } | null)?.code
          if (typeof code === 'string' && code) transcriptErrorCode = code
        }
      }
    }
  }

  lastTrackedEnv = targetEnv
  lastTrackedSessionId = activeSessionId

  // Silently warm up the next few recent sessions so switching dropdown entries is instant
  prefetchRecentSessions(orca, cli, targetEnv, sessions, activeSessionId)

  return {
    status: buildStatus(cli, savedEnvRaw ?? 'local'),
    environments: rankEnvironmentsWithCache(rankedEnvironments),
    activeEnvironment: targetEnv,
    autoSelectedEnvironment,
    activeWorkspace,
    sessions,
    activeSessionId,
    transcript,
    fromCache: usedStaleTranscript,
    ...(usedStaleTranscript ? { stale: true } : {}),
    ...(transcriptError ? { transcriptError } : {}),
    ...(transcriptErrorCode ? { transcriptErrorCode } : {})
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const cli = testCliAdapter ?? createOrcaCliAdapter()

  // Silently pre-warm paired environment list at worker startup (skip in unit tests to keep tests hermetic)
  if (!testCliAdapter) {
    void getEnvironmentsCached(orca, cli, false).catch(() => {})
  }

  // Real-time workspace change push: instantly follows local OR paired cloud server workspaces
  orca.events.on('workspace.changed', (payload) => {
    if (!payload?.context) return
    if (workspaceDebounceTimer) clearTimeout(workspaceDebounceTimer)
    const run = async () => {
      try {
        const res = await performSyncActive(orca, cli, { followActive: true })
        if (!res.error) {
          safePostToPanels(orca, 'share.activeChanged', {
            environment: res.activeEnvironment,
            activeWorkspace: res.activeWorkspace,
            sessions: res.sessions,
            activeSessionId: res.activeSessionId,
            transcript: res.transcript
          })
        }
      } catch (err) {
        orca.log(`workspace.changed sync skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (eventDebounceMs <= 0) {
      return run()
    }
    workspaceDebounceTimer = setTimeout(() => {
      workspaceDebounceTimer = null
      void run()
    }, eventDebounceMs)
  })

  // Refresh active transcript cache when an agent finishes a turn
  orca.events.on('agent.status.changed', (payload) => {
    if (!lastTrackedSessionId) return
    if (payload.state !== 'done') return
    if (payload.sessionId && payload.sessionId !== lastTrackedSessionId) return
    if (agentStatusDebounceTimer) clearTimeout(agentStatusDebounceTimer)
    const env = lastTrackedEnv
    const sid = lastTrackedSessionId
    const run = async () => {
      try {
        const prev = transcriptCache.get(transcriptKey(env, sid))?.transcript
        const fresh = await fetchTranscriptFresh(orca, cli, env, sid, 100)
        if (!prev || transcriptsDiffer(prev, fresh)) {
          safePostToPanels(orca, 'share.transcriptUpdated', {
            environment: env,
            sessionId: sid,
            transcript: fresh
          })
        }
      } catch {
        // ignore transient refresh failure
      }
    }
    if (eventDebounceMs <= 0) {
      return run()
    }
    agentStatusDebounceTimer = setTimeout(() => {
      agentStatusDebounceTimer = null
      void run()
    }, Math.max(eventDebounceMs, 450))
  })

  orca.panels.handle('share.syncActive', async (input) => {
    return await performSyncActive(orca, cli, {
      environment: input?.environment,
      force: input?.force === true,
      followActive: input?.followActive !== false,
      preferredSessionId: input?.preferredSessionId
    })
  })

  orca.panels.handle('share.getStatus', async () => {
    const selectedEnvironment = await readSavedEnvironment(orca)
    return buildStatus(cli, selectedEnvironment)
  })

  orca.panels.handle('share.listEnvironments', async (input) => {
    const [info, selectedEnvironment] = await Promise.all([
      getEnvironmentsCached(orca, cli, input?.force === true),
      readSavedEnvironment(orca)
    ])
    return {
      ...info,
      environments: rankEnvironmentsWithCache(info.environments),
      selectedEnvironment
    }
  })

  orca.panels.handle('share.setEnvironment', async (input) => {
    const environment = normalizeEnvironmentSelector(input?.environment)
    await orca.storage.set(STORAGE_ENV_KEY, environment)
    lastTrackedEnv = environment
    return { ok: true, environment }
  })

  orca.panels.handle('share.listSessions', async (input) => {
    const rawEnv =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    const env = resolveCliEnvSelector(rawEnv)
    const envKey = canonicalEnvCacheKey(env)
    const force = input?.force === true

    const hostCtx = await readFocusedHostContext(orca)
    const existingCached = sessionsCache.get(envKey)
    const cached = !force ? existingCached : undefined
    let sessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>>
    if (cached && Date.now() - cached.fetchedAt < SESSIONS_CACHE_TTL_MS) {
      sessionsRes = {
        sessions: cached.sessions,
        environment: env,
        cliPath: cached.cliPath
      }
    } else {
      sessionsRes = await fetchSessionsFresh(orca, cli, env)
      if (sessionsRes.error && existingCached && existingCached.sessions.length > 0) {
        sessionsRes = {
          sessions: existingCached.sessions,
          environment: env,
          cliPath: existingCached.cliPath
        }
      }
    }

    const matchTarget = hostCtx
      ? {
          sessionIds: hostCtx.agentSessionIds,
          worktreeId: hostCtx.workspaceId,
          displayName: hostCtx.displayName,
          path: hostCtx.path
        }
      : null
    const activeSessionId =
      pickBestSessionId(sessionsRes.sessions, matchTarget) ||
      (sessionsRes.activeSessionId && sessionsRes.sessions.some((s) => s.id === sessionsRes.activeSessionId)
        ? sessionsRes.activeSessionId
        : null)

    return {
      ...sessionsRes,
      activeWorktreeId: hostCtx?.workspaceId ?? sessionsRes.activeWorktreeId ?? null,
      activeSessionId
    }
  })

  orca.panels.handle('share.readSession', async (input) => {
    const rawEnv =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    const env = resolveCliEnvSelector(rawEnv)
    const sessionId = input?.sessionId ?? ''
    const limit = input?.limit ?? 100
    const force = input?.force === true
    const trimmedId = sessionId.trim()

    if (!force && trimmedId) {
      const cached = transcriptCache.get(transcriptKey(env, trimmedId))
      if (cached) {
        const age = Date.now() - cached.fetchedAt
        if (age < TRANSCRIPT_CACHE_TTL_MS) {
          lastTrackedEnv = env
          lastTrackedSessionId = trimmedId
          return cached.transcript
        }
        if (age < TRANSCRIPT_STALE_TTL_MS) {
          lastTrackedEnv = env
          lastTrackedSessionId = trimmedId
          const prevTranscript = cached.transcript
          void fetchTranscriptFresh(orca, cli, env, trimmedId, limit)
            .then((fresh) => {
              if (transcriptsDiffer(prevTranscript, fresh)) {
                safePostToPanels(orca, 'share.transcriptUpdated', {
                  environment: env,
                  sessionId: trimmedId,
                  transcript: fresh
                })
              }
            })
            .catch(() => {})
          return prevTranscript
        }
      }
    }

    try {
      const transcript = await fetchTranscriptFresh(orca, cli, env, sessionId, limit)
      lastTrackedEnv = env
      lastTrackedSessionId = transcript.sessionId
      return transcript
    } catch (err) {
      if (trimmedId) {
        const stale = transcriptCache.get(transcriptKey(env, trimmedId))
        if (stale) {
          lastTrackedEnv = env
          lastTrackedSessionId = trimmedId
          return stale.transcript
        }
      }
      throw err
    }
  })

  orca.panels.handle('share.savePng', async (input) => {
    const buf = decodePngDataUrl(input?.dataUrl)
    return await saveBuffer(orca, buf, input?.filename)
  })

  orca.panels.handle('share.copyPng', async (input) => {
    const buf = decodePngDataUrl(input?.dataUrl)
    return await copyBuffer(orca, buf, input?.filename)
  })

  orca.panels.handle('share.uploadBegin', (input) => {
    pruneStaleUploads()
    const action = input?.action === 'copy' ? 'copy' : input?.action === 'save' ? 'save' : null
    if (!action) {
      throw createHostError('invalid_params', 'Expected action to be "save" or "copy".')
    }
    const totalChunks = Number(input?.totalChunks)
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS) {
      throw createHostError('invalid_params', `totalChunks must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}.`)
    }
    const uploadId = randomUUID()
    activeUploads.set(uploadId, {
      action,
      filename: typeof input?.filename === 'string' ? input.filename : undefined,
      totalChunks,
      chunks: new Map(),
      totalChars: 0,
      createdAt: Date.now()
    })
    return { uploadId }
  })

  orca.panels.handle('share.uploadChunk', (input) => {
    pruneStaleUploads()
    const upload = typeof input?.uploadId === 'string' ? activeUploads.get(input.uploadId) : undefined
    if (!upload) {
      throw createHostError('invalid_params', 'Unknown or expired uploadId.')
    }
    const index = Number(input?.index)
    if (!Number.isInteger(index) || index < 0 || index >= upload.totalChunks) {
      throw createHostError('invalid_params', `Chunk index must be between 0 and ${upload.totalChunks - 1}.`)
    }
    if (typeof input?.data !== 'string') {
      throw createHostError('invalid_params', 'Expected chunk data to be a string.')
    }
    const prevLen = upload.chunks.get(index)?.length ?? 0
    const nextTotal = upload.totalChars - prevLen + input.data.length
    if (nextTotal > MAX_BASE64_CHARS) {
      activeUploads.delete(input.uploadId)
      throw createHostError('too_large', `Upload exceeds maximum allowed size of ${MAX_PNG_BYTES} bytes.`)
    }
    upload.chunks.set(index, input.data)
    upload.totalChars = nextTotal
    return { received: upload.chunks.size }
  })

  orca.panels.handle('share.uploadCommit', async (input) => {
    const uploadId = typeof input?.uploadId === 'string' ? input.uploadId : ''
    const upload = activeUploads.get(uploadId)
    if (!upload) {
      throw createHostError('invalid_params', 'Unknown or expired uploadId.')
    }
    if (upload.chunks.size !== upload.totalChunks) {
      throw createHostError(
        'invalid_params',
        `Missing upload chunks: received ${upload.chunks.size} of ${upload.totalChunks}.`
      )
    }
    const parts: string[] = []
    for (let i = 0; i < upload.totalChunks; i += 1) {
      const part = upload.chunks.get(i)
      if (part === undefined) {
        throw createHostError('invalid_params', `Missing chunk index ${i}.`)
      }
      parts.push(part)
    }
    activeUploads.delete(uploadId)
    const buf = decodePngDataUrl(parts.join(''))
    if (upload.action === 'copy') {
      const res = await copyBuffer(orca, buf, upload.filename)
      return {
        ok: true,
        action: 'copy',
        bytes: res.bytes,
        tool: res.tool,
        ...(res.fallback ? { fallback: true, path: res.path, filename: res.filename, reason: res.reason } : {})
      }
    }
    const res = await saveBuffer(orca, buf, upload.filename)
    return { ok: true, action: 'save', bytes: res.bytes, path: res.path, filename: res.filename }
  })
}

export function deactivate(): void {
  __resetCachesForTests()
}
