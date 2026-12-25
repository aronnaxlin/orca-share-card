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
  createOrcaCliAdapter,
  normalizeEnvironmentSelector,
  pickBestSessionId,
  resolveEnvironmentFromHostId,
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

const PLUGIN_VERSION = '0.2.0'
const STORAGE_ENV_KEY = 'selectedEnvironment'
const MAX_PNG_BYTES = 20 * 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil((MAX_PNG_BYTES * 4) / 3) + 128
const MAX_UPLOAD_CHUNKS = 1024
const UPLOAD_TTL_MS = 5 * 60 * 1000
const ENV_CACHE_TTL_MS = 60_000
const SESSIONS_CACHE_TTL_MS = 15_000
const TRANSCRIPT_CACHE_TTL_MS = 8_000
const MAX_TRANSCRIPT_CACHE = 20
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

let envCache: EnvCacheEntry | null = null
let envInFlight: Promise<Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>>> | null = null
const sessionsCache = new Map<string, SessionsCacheEntry>()
const sessionsInFlight = new Map<string, Promise<Awaited<ReturnType<OrcaCliAdapter['listSessions']>>>>()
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

export function __resetCachesForTests(): void {
  envCache = null
  envInFlight = null
  sessionsCache.clear()
  sessionsInFlight.clear()
  transcriptCache.clear()
  transcriptInFlight.clear()
  activeUploads.clear()
  lastTrackedEnv = 'local'
  lastTrackedSessionId = null
  eventDebounceMs = 150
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

function transcriptKey(env: string, sessionId: string): string {
  return `${env}::${sessionId.trim()}`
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
  cli: OrcaCliAdapter,
  force = false
): Promise<Awaited<ReturnType<OrcaCliAdapter['listEnvironments']>>> {
  if (!force && envCache && Date.now() - envCache.fetchedAt < ENV_CACHE_TTL_MS) {
    return envCache.data
  }
  if (!force && envInFlight) return envInFlight
  const p = cli
    .listEnvironments()
    .then((data) => {
      if (!data.error) {
        envCache = { data, fetchedAt: Date.now() }
      }
      return data
    })
    .finally(() => {
      if (envInFlight === p) envInFlight = null
    })
  envInFlight = p
  return p
}

async function fetchSessionsFresh(
  cli: OrcaCliAdapter,
  env: string
): Promise<Awaited<ReturnType<OrcaCliAdapter['listSessions']>>> {
  const existing = sessionsInFlight.get(env)
  if (existing) return existing
  const p = cli
    .listSessions(env)
    .then((res) => {
      if (!res.error) {
        sessionsCache.set(env, {
          sessions: res.sessions,
          cliPath: res.cliPath,
          fetchedAt: Date.now()
        })
      }
      return res
    })
    .finally(() => {
      if (sessionsInFlight.get(env) === p) sessionsInFlight.delete(env)
    })
  sessionsInFlight.set(env, p)
  return p
}

async function fetchTranscriptFresh(
  cli: OrcaCliAdapter,
  env: string,
  sessionId: string,
  limit = 100
): Promise<ShareSessionTranscript> {
  const key = transcriptKey(env, sessionId)
  const existing = transcriptInFlight.get(key)
  if (existing) return existing
  const p = cli
    .readSession(sessionId, limit, env)
    .then((transcript) => {
      setTranscriptCache(env, sessionId, transcript)
      return transcript
    })
    .finally(() => {
      if (transcriptInFlight.get(key) === p) transcriptInFlight.delete(key)
    })
  transcriptInFlight.set(key, p)
  return p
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

async function performSyncActive(
  orca: OrcaWorkerApi,
  cli: OrcaCliAdapter,
  opts: { environment?: string; force?: boolean; followActive?: boolean } = {}
): Promise<ShareSyncResult> {
  const force = opts.force === true
  const followActive = opts.followActive !== false

  const [hostCtx, envInfoInitial, savedEnvRaw] = await Promise.all([
    followActive ? readFocusedHostContext(orca) : Promise.resolve(null),
    getEnvironmentsCached(cli, force),
    readSavedEnvironmentRaw(orca)
  ])

  let envInfo = envInfoInitial
  let environments: ShareEnvironmentOption[] = envInfo.environments
  let targetEnv = savedEnvRaw ?? 'local'
  let autoSelectedEnvironment = false

  if (opts.environment !== undefined) {
    targetEnv = normalizeEnvironmentSelector(opts.environment)
  } else if (followActive && hostCtx?.hostId) {
    let resolved = resolveEnvironmentFromHostId(hostCtx.hostId, environments)
    if (!resolved.matchedKnown && hostCtx.hostId.startsWith('runtime:') && !force) {
      // Paired list may have updated since worker startup; refresh once.
      envInfo = await getEnvironmentsCached(cli, true)
      environments = envInfo.environments
      resolved = resolveEnvironmentFromHostId(hostCtx.hostId, environments)
    }
    if (resolved.environment) {
      targetEnv = resolved.environment
      autoSelectedEnvironment = true
    }
  }

  const activeWorkspace: ShareActiveWorkspace | null = hostCtx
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

  // Check warm cache fast path first (instant switch between recently viewed cloud workspaces)
  const cachedSessEntry = !force ? sessionsCache.get(targetEnv) : undefined
  const cachedMatchedId = cachedSessEntry
    ? pickBestSessionId(cachedSessEntry.sessions, matchTarget) ||
      chooseFallbackSessionId(cachedSessEntry.sessions)
    : null
  const speculativeSessionId = hostCtx?.agentSessionIds[0] || cachedMatchedId

  const cachedTransEntry =
    !force && speculativeSessionId
      ? transcriptCache.get(transcriptKey(targetEnv, speculativeSessionId))
      : undefined

  if (cachedSessEntry && cachedTransEntry && speculativeSessionId) {
    const sessAge = Date.now() - cachedSessEntry.fetchedAt
    const transAge = Date.now() - cachedTransEntry.fetchedAt
    if (sessAge < SESSIONS_CACHE_TTL_MS * 4 && transAge < TRANSCRIPT_CACHE_TTL_MS * 6) {
      lastTrackedEnv = targetEnv
      lastTrackedSessionId = speculativeSessionId

      // Trigger silent background revalidation if cache is past fresh window
      if (sessAge >= SESSIONS_CACHE_TTL_MS || transAge >= TRANSCRIPT_CACHE_TTL_MS) {
        const bgEnv = targetEnv
        const bgSid = speculativeSessionId
        const prevSessions = cachedSessEntry.sessions
        const prevTranscript = cachedTransEntry.transcript
        void Promise.all([
          fetchSessionsFresh(cli, bgEnv).catch(() => null),
          fetchTranscriptFresh(cli, bgEnv, bgSid, 100).catch(() => null)
        ]).then(([freshSess, freshTrans]) => {
          if (freshSess && !freshSess.error && sessionsDiffer(prevSessions, freshSess.sessions)) {
            const nextActive = pickBestSessionId(freshSess.sessions, matchTarget) || bgSid
            orca.panels.post('share.sessionsUpdated', {
              environment: bgEnv,
              sessions: freshSess.sessions,
              activeSessionId: nextActive
            })
          }
          if (freshTrans && transcriptsDiffer(prevTranscript, freshTrans)) {
            orca.panels.post('share.transcriptUpdated', {
              environment: bgEnv,
              sessionId: bgSid,
              transcript: freshTrans
            })
          }
        })
      }

      return {
        status: buildStatus(cli, savedEnvRaw ?? 'local'),
        environments,
        activeEnvironment: targetEnv,
        autoSelectedEnvironment,
        activeWorkspace,
        sessions: cachedSessEntry.sessions,
        activeSessionId: speculativeSessionId,
        transcript: cachedTransEntry.transcript,
        fromCache: true
      }
    }
  }

  // Parallel fast path: if we already know candidate sessionId, run agent list + agent read together (1 WAN RTT)
  let sessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>>
  let prefetchedTranscript: ShareSessionTranscript | null = null

  if (speculativeSessionId) {
    const [sRes, tRes] = await Promise.all([
      fetchSessionsFresh(cli, targetEnv),
      fetchTranscriptFresh(cli, targetEnv, speculativeSessionId, 100).catch(() => null)
    ])
    sessionsRes = sRes
    prefetchedTranscript = tRes
  } else {
    sessionsRes = await fetchSessionsFresh(cli, targetEnv)
  }

  // Mac first-run convenience: on Welcome screen (no focused workspace), no saved preference,
  // 0 local sessions, and at least one paired cloud server -> auto-switch to most recent paired server.
  if (
    !opts.environment &&
    savedEnvRaw === null &&
    !hostCtx &&
    targetEnv === 'local' &&
    !sessionsRes.error &&
    sessionsRes.sessions.length === 0
  ) {
    const firstPaired = environments.find((e) => e.kind === 'paired')
    if (firstPaired) {
      targetEnv = firstPaired.id
      autoSelectedEnvironment = true
      sessionsRes = await fetchSessionsFresh(cli, targetEnv)
      prefetchedTranscript = null
    }
  }

  if (sessionsRes.error) {
    return {
      status: buildStatus(cli, savedEnvRaw ?? 'local'),
      environments,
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
    pickBestSessionId(sessions, matchTarget) ||
    (sessionsRes.activeSessionId && sessions.some((s) => s.id === sessionsRes.activeSessionId)
      ? sessionsRes.activeSessionId
      : null) ||
    chooseFallbackSessionId(sessions)

  let transcript: ShareSessionTranscript | null = null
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
        transcript = await fetchTranscriptFresh(cli, targetEnv, activeSessionId, 100)
      } catch {
        transcript = null
      }
    }
  }

  lastTrackedEnv = targetEnv
  lastTrackedSessionId = activeSessionId

  return {
    status: buildStatus(cli, savedEnvRaw ?? 'local'),
    environments,
    activeEnvironment: targetEnv,
    autoSelectedEnvironment,
    activeWorkspace,
    sessions,
    activeSessionId,
    transcript,
    fromCache: false
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const cli = testCliAdapter ?? createOrcaCliAdapter()

  // Silently pre-warm paired environment list at worker startup (skip in unit tests to keep tests hermetic)
  if (!testCliAdapter) {
    void getEnvironmentsCached(cli, false).catch(() => {})
  }

  // Real-time workspace change push: instantly follows local OR paired cloud server workspaces
  orca.events.on('workspace.changed', (payload) => {
    if (!payload?.context) return
    if (workspaceDebounceTimer) clearTimeout(workspaceDebounceTimer)
    const run = async () => {
      try {
        const res = await performSyncActive(orca, cli, { followActive: true })
        if (!res.error) {
          orca.panels.post('share.activeChanged', {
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
        const fresh = await fetchTranscriptFresh(cli, env, sid, 100)
        if (!prev || transcriptsDiffer(prev, fresh)) {
          orca.panels.post('share.transcriptUpdated', {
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
      followActive: input?.followActive !== false
    })
  })

  orca.panels.handle('share.getStatus', async () => {
    const selectedEnvironment = await readSavedEnvironment(orca)
    return buildStatus(cli, selectedEnvironment)
  })

  orca.panels.handle('share.listEnvironments', async (input) => {
    const [info, selectedEnvironment] = await Promise.all([
      getEnvironmentsCached(cli, input?.force === true),
      readSavedEnvironment(orca)
    ])
    return {
      ...info,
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
    const env =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    const force = input?.force === true

    const hostCtx = await readFocusedHostContext(orca)
    const cached = !force ? sessionsCache.get(env) : undefined
    let sessionsRes: Awaited<ReturnType<OrcaCliAdapter['listSessions']>>
    if (cached && Date.now() - cached.fetchedAt < SESSIONS_CACHE_TTL_MS) {
      sessionsRes = {
        sessions: cached.sessions,
        environment: env,
        cliPath: cached.cliPath
      }
    } else {
      sessionsRes = await fetchSessionsFresh(cli, env)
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
    const env =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    const sessionId = input?.sessionId ?? ''
    const limit = input?.limit ?? 100
    const force = input?.force === true

    if (!force && sessionId.trim()) {
      const cached = transcriptCache.get(transcriptKey(env, sessionId))
      if (cached && Date.now() - cached.fetchedAt < TRANSCRIPT_CACHE_TTL_MS) {
        lastTrackedEnv = env
        lastTrackedSessionId = sessionId.trim()
        return cached.transcript
      }
    }
    const transcript = await fetchTranscriptFresh(cli, env, sessionId, limit)
    lastTrackedEnv = env
    lastTrackedSessionId = transcript.sessionId
    return transcript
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
