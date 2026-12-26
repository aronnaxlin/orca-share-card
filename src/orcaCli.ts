// Resolves and invokes the Orca CLI (`orca-ide` / `orca`) safely from inside a trusted-worker.
// Never uses a shell (`shell: false`), caps output at 8 MiB, and kills timed-out subprocess trees.
// Hot-path optimization: omits `host list` and `worktree ps` (active workspace detection now uses
// Orca's native Host API `workspace.readContext` / `workspace.list` / `agents.list`).
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type {
  ShareEnvironmentOption,
  ShareSessionMessage,
  ShareSessionSummary,
  ShareSessionTranscript
} from './protocol'

const DEFAULT_TIMEOUT_MS = 10_000
const REMOTE_LIST_TIMEOUT_MS = 12_000
const LOCAL_PS_TIMEOUT_MS = 7_000
const REMOTE_PS_TIMEOUT_MS = 9_000
const LOCAL_READ_TIMEOUT_MS = 10_000
const REMOTE_READ_TIMEOUT_MS = 12_000
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const MAX_SINGLE_MESSAGE_CHARS = 48_000
const MAX_TRANSCRIPT_BYTES = 750 * 1024
const MAX_ENV_SELECTOR_CHARS = 128

const NON_RETRYABLE_ERROR_CODES = new Set([
  'invalid_params',
  'invalid_argument',
  'not_found',
  'not_permitted',
  'capability_denied',
  'consent_required',
  'too_large',
  'unknown_method',
  'cancelled'
])

const RETRYABLE_ERROR_CODES = new Set([
  'remote_runtime_unavailable',
  'runtime_unavailable',
  'timeout',
  'unavailable',
  'rate_limited',
  'connection_closed',
  'transport_error'
])

const TRANSIENT_ERROR_MESSAGE_RE =
  /timeout|timed out|unavailable|econnreset|econnrefused|etimedout|epipe|ehostunreach|enetunreach|socket hang up|connection closed|connection reset|disconnected|not connected|websocket|broken pipe|invalid json|exited with code|temporar|try again/i

export function isTransientCliError(errorCode?: string | null, message?: string | null): boolean {
  const code = typeof errorCode === 'string' ? errorCode.trim().toLowerCase() : ''
  if (code && NON_RETRYABLE_ERROR_CODES.has(code)) return false
  if (code && RETRYABLE_ERROR_CODES.has(code)) return true
  const msg = typeof message === 'string' ? message : ''
  return Boolean(msg && TRANSIENT_ERROR_MESSAGE_RE.test(msg))
}

export interface OrcaCliAdapter {
  cliPath(): string | null
  listEnvironments(): Promise<{
    environments: ShareEnvironmentOption[]
    localMachine: { name: string; platform: string }
    detectedEnvironment: string
    cliPath: string | null
    error?: string
    errorCode?: string
  }>
  listSessions(environment?: string): Promise<{
    sessions: ShareSessionSummary[]
    environment: string
    activeWorktreeId?: string | null
    activeSessionId?: string | null
    cliPath: string | null
    error?: string
    errorCode?: string
  }>
  readSession(sessionId: string, limit?: number, environment?: string): Promise<ShareSessionTranscript>
}

function createHostError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function isRunnable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resourcesFromEntry(entry: string | undefined): string | null {
  if (!entry) return null
  const parts = entry.split(/[\\/]/)
  const idx = parts.lastIndexOf('app.asar.unpacked')
  if (idx <= 0) return null
  return parts.slice(0, idx).join('/') || '/'
}

function bundledNames(platform: string): string[] {
  if (platform === 'win32') return ['orca.exe']
  if (platform === 'linux') return ['orca-ide', 'orca']
  return ['orca']
}

export function resolveOrcaCliPath(): string | null {
  const platform = process.platform
  const home = process.env.HOME || process.env.USERPROFILE || homedir()
  const candidates: string[] = []
  const add = (p: string | null | undefined) => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }

  add(process.env.ORCA_CLI_COMMAND)

  const resourceDirs = [
    process.resourcesPath,
    resourcesFromEntry(process.argv[1]),
    platform === 'darwin'
      ? process.execPath.includes('/Contents/MacOS/')
        ? join(dirname(dirname(process.execPath)), 'Resources')
        : null
      : join(dirname(process.execPath), 'resources')
  ]
  for (const dir of resourceDirs) {
    if (!dir) continue
    for (const name of bundledNames(platform)) add(join(dir, 'bin', name))
  }

  if (platform === 'linux') {
    add('/opt/Orca/resources/bin/orca-ide')
    if (home) add(join(home, '.local', 'bin', 'orca-ide'))
  }
  if (platform === 'darwin') {
    if (home) add(join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'))
    add('/Applications/Orca.app/Contents/Resources/bin/orca')
    add('/opt/homebrew/bin/orca')
    add('/usr/local/bin/orca')
    if (home) add(join(home, '.local', 'bin', 'orca'))
  }
  if (platform === 'win32' && process.env.LOCALAPPDATA) {
    add(join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'))
  }
  if (platform !== 'win32' && home) {
    add(join(home, '.orca', 'cli', 'bin', 'orca'))
  }

  const sep = platform === 'win32' ? ';' : ':'
  const pathNames = platform === 'win32' ? ['orca.exe'] : platform === 'linux' ? ['orca-ide'] : ['orca']
  for (const dir of (process.env.PATH || process.env.Path || '').split(sep)) {
    if (!dir || !isAbsolute(dir)) continue
    for (const name of pathNames) add(join(dir, name))
  }

  for (const candidate of candidates) {
    if (isRunnable(candidate)) return candidate
  }
  return null
}

export function normalizeEnvironmentSelector(raw: unknown): string {
  if (raw === undefined || raw === null) return 'local'
  if (typeof raw !== 'string') {
    throw createHostError('invalid_params', 'environment must be a string selector.')
  }
  const trimmed = raw.trim()
  if (!trimmed) return 'local'
  if (trimmed.length > MAX_ENV_SELECTOR_CHARS) {
    throw createHostError('invalid_params', `environment selector exceeds ${MAX_ENV_SELECTOR_CHARS} characters.`)
  }
  if (trimmed.startsWith('-')) {
    throw createHostError('invalid_params', 'environment selector must not start with "-".')
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw createHostError('invalid_params', 'environment selector contains invalid control characters.')
  }
  return trimmed
}

export function buildEnvironmentCliArgs(environment: string, subcommandArgs: readonly string[]): string[] {
  const normalized = normalizeEnvironmentSelector(environment)
  return ['--environment', normalized, ...subcommandArgs]
}

/**
 * Canonicalizes a saved/user environment selector (`local`, paired server id, name,
 * runtimeId, installationId, or pairedDeviceId) to its authoritative CLI selector (`local` or `env.id`).
 */
export function canonicalizeEnvironmentSelector(
  rawEnv: string,
  environments: readonly ShareEnvironmentOption[]
): { environment: string; matched: boolean } {
  const normalized = normalizeEnvironmentSelector(rawEnv)
  if (normalized === 'local') {
    return { environment: 'local', matched: true }
  }
  const exact = environments.find(
    (e) =>
      e.id === normalized ||
      e.name === normalized ||
      e.runtimeId === normalized ||
      e.installationId === normalized ||
      e.pairedDeviceId === normalized
  )
  if (exact) {
    return { environment: exact.id, matched: true }
  }
  const lower = normalized.toLowerCase()
  const byNameCi = environments.find((e) => e.kind === 'paired' && e.name.toLowerCase() === lower)
  if (byNameCi) {
    return { environment: byNameCi.id, matched: true }
  }
  return { environment: normalized, matched: false }
}

export interface EnvironmentSessionStats {
  sessionCount: number
  latestSessionAt: number
}

/**
 * Annotates and sorts environments by their newest real session timestamp (`latestSessionAt` desc).
 * Machines with real sessions always precede empty machines; an empty `local` machine is placed last
 * so remote servers with live sessions take priority while every environment stays manually selectable.
 */
export function rankEnvironmentsByLatestSession(
  environments: readonly ShareEnvironmentOption[],
  statsByEnvId: ReadonlyMap<string, EnvironmentSessionStats>
): ShareEnvironmentOption[] {
  const enriched = environments.map((env) => {
    const stats = statsByEnvId.get(env.id)
    if (!stats) return { ...env }
    return {
      ...env,
      sessionCount: stats.sessionCount,
      latestSessionAt: stats.latestSessionAt
    }
  })

  if (statsByEnvId.size === 0) {
    return enriched
  }

  return enriched.sort((a, b) => {
    const aHas = (a.sessionCount ?? 0) > 0
    const bHas = (b.sessionCount ?? 0) > 0
    if (aHas !== bHas) return aHas ? -1 : 1

    if (aHas && bHas) {
      const aLatest = a.latestSessionAt ?? 0
      const bLatest = b.latestSessionAt ?? 0
      if (aLatest !== bLatest) return bLatest - aLatest
      if ((a.sessionCount ?? 0) !== (b.sessionCount ?? 0)) {
        return (b.sessionCount ?? 0) - (a.sessionCount ?? 0)
      }
    }

    // Both have 0 sessions (or unprobed): place explicitly empty `local` last
    const aEmptyLocal = a.kind === 'local' && a.sessionCount === 0
    const bEmptyLocal = b.kind === 'local' && b.sessionCount === 0
    if (aEmptyLocal !== bEmptyLocal) return aEmptyLocal ? 1 : -1

    // Prefer probed paired servers over unprobed/empty ones by recency
    if (a.lastUsedAt !== b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt
    if (a.kind !== b.kind) return a.kind === 'paired' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

/**
 * Maps an Orca Host API `workspace.list` `hostId` (`local`, `ssh:...`, `runtime:<id>`)
 * to the corresponding `--environment` selector (`local` or paired server id).
 */
export function resolveEnvironmentFromHostId(
  hostId: string | null | undefined,
  environments: readonly ShareEnvironmentOption[]
): { environment: string | null; matchedKnown: boolean } {
  const raw = typeof hostId === 'string' ? hostId.trim() : ''
  if (!raw) return { environment: null, matchedKnown: false }
  if (raw === 'local' || raw.startsWith('ssh:')) {
    return { environment: 'local', matchedKnown: true }
  }
  const matchesEnv = (e: ShareEnvironmentOption, key: string): boolean =>
    e.id === key ||
    e.runtimeId === key ||
    e.installationId === key ||
    e.pairedDeviceId === key ||
    e.name === key

  if (raw.startsWith('runtime:')) {
    const key = raw.slice('runtime:'.length).trim()
    if (!key) return { environment: null, matchedKnown: false }
    const paired = environments.filter((e) => e.kind === 'paired')
    const hit = paired.find((e) => matchesEnv(e, key))
    if (hit) return { environment: hit.id, matchedKnown: true }
    if (paired.length === 1) {
      return { environment: paired[0].id, matchedKnown: true }
    }
    return { environment: key, matchedKnown: false }
  }
  // Bare environment id or name fallback
  const direct = environments.find((e) => matchesEnv(e, raw))
  if (direct) return { environment: direct.id, matchedKnown: true }
  return { environment: null, matchedKnown: false }
}

function stripSessionPrefix(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('orca_session_id:') ? trimmed.slice('orca_session_id:'.length) : trimmed
}

function normalizeWorktreeId(raw: string): string {
  const trimmed = raw.trim()
  // Strip optional host/runtime wrapper prefix like `runtime:<id>::folder:...` or `runtime:<id>::<repo>::<path>`
  return trimmed.replace(/^runtime:[^:]+::/, '')
}

function cleanStr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolves a human-distinguishable conversation title from Orca's `worktree ps` + `agent list` fields.
 * For Bot workspaces (e.g. "Ops Bot"), distinguishes "Home Chat" vs topic chats like
 * "Deploy Pipeline Check" instead of collapsing every session to the Bot name.
 */
export function resolveSessionTitle(input: {
  activityTitle?: string | null
  taskTitle?: string | null
  displayName?: string | null
  conversationName?: string | null
  fallbackTitle?: string | null
  workspace?: string | null
  bot?: string | null
}): string {
  const workspace = cleanStr(input.workspace)
  const bot = cleanStr(input.bot)
  const activityTitle = cleanStr(input.activityTitle)
  const taskTitle = cleanStr(input.taskTitle)
  const displayName = cleanStr(input.displayName)
  const conversationName = cleanStr(input.conversationName)
  const fallbackTitle = cleanStr(input.fallbackTitle)

  if (activityTitle) {
    if (bot && activityTitle.toLowerCase() === 'home') {
      return 'Home Chat'
    }
    if (!workspace || activityTitle !== workspace) {
      return activityTitle
    }
  }
  if (taskTitle && (!workspace || taskTitle !== workspace)) {
    return taskTitle
  }
  if (displayName && (!workspace || displayName !== workspace)) {
    return displayName
  }
  if (conversationName && (!workspace || conversationName !== workspace)) {
    return conversationName
  }
  if (fallbackTitle && (!workspace || fallbackTitle !== workspace)) {
    return fallbackTitle
  }
  if (activityTitle) return activityTitle
  return conversationName || fallbackTitle || workspace || 'Untitled session'
}

export interface SessionMatchTarget {
  sessionIds?: readonly string[]
  worktreeId?: string | null
  displayName?: string | null
  path?: string | null
  /** Legacy alias kept for compatibility */
  id?: string | null
  activeAgentSessionId?: string | null
}

/**
 * Selects the best matching session from an `updatedAt`-descending list for a focused workspace.
 * Priority: exact `sessionId` -> `worktreeId` -> `workspace` displayName -> `path` suffix.
 */
export function pickBestSessionId(
  sessions: readonly ShareSessionSummary[],
  target: SessionMatchTarget | null
): string | null {
  if (!target || sessions.length === 0) return null

  const candidateIds: string[] = []
  if (target.activeAgentSessionId) candidateIds.push(stripSessionPrefix(target.activeAgentSessionId))
  if (Array.isArray(target.sessionIds)) {
    for (const raw of target.sessionIds) {
      if (typeof raw === 'string' && raw.trim()) candidateIds.push(stripSessionPrefix(raw))
    }
  }
  for (const cid of candidateIds) {
    const hit = sessions.find((s) => stripSessionPrefix(s.id) === cid)
    if (hit) return hit.id
  }

  const wtId = (target.worktreeId ?? target.id ?? '').trim()
  if (wtId) {
    const normTarget = normalizeWorktreeId(wtId)
    const byId = sessions.find((s) => {
      if (!s.worktreeId) return false
      if (s.worktreeId === wtId) return true
      return normalizeWorktreeId(s.worktreeId) === normTarget
    })
    if (byId) return byId.id
  }

  const name = (target.displayName ?? '').trim()
  if (name) {
    const byName = sessions.find((s) => s.workspace && s.workspace === name)
    if (byName) return byName.id
  }

  const targetPath = (target.path ?? '').trim()
  if (targetPath) {
    const suffix = `::${targetPath}`
    const byPath = sessions.find((s) => s.worktreeId && s.worktreeId.endsWith(suffix))
    if (byPath) return byPath.id
  }

  return null
}

export const pickActiveSessionId = pickBestSessionId

function buildCliEnv(): Record<string, string | undefined> {
  return { ...process.env }
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already exited
    }
  }
}

async function runCliJson(
  cliPath: string,
  args: readonly string[],
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<{ ok: boolean; result?: unknown; error?: string; errorCode?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (out: { ok: boolean; result?: unknown; error?: string; errorCode?: string }) => {
      if (settled) return
      settled = true
      resolve(out)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cliPath, args, {
        env: buildCliEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32'
      })
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
      return
    }

    const stdoutChunks: Uint8Array[] = []
    const stderrChunks: Uint8Array[] = []
    let bytes = 0
    let truncated = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish({ ok: false, errorCode: 'timeout', error: `Orca CLI timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    const collect = (sink: Uint8Array[]) => (chunk: Uint8Array) => {
      if (settled) return
      if (bytes + chunk.length > DEFAULT_MAX_OUTPUT_BYTES) {
        truncated = true
        killProcessTree(child)
        child.stdout?.destroy()
        child.stderr?.destroy()
        clearTimeout(timer)
        finish({ ok: false, errorCode: 'too_large', error: 'Orca CLI output exceeded 8 MiB limit' })
        return
      }
      bytes += chunk.length
      sink.push(chunk)
    }

    child.stdout?.on('data', collect(stdoutChunks))
    child.stderr?.on('data', collect(stderrChunks))
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})

    child.on('error', (err) => {
      clearTimeout(timer)
      finish({ ok: false, error: err.message })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (settled || timedOut || truncated) return
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (!stdout) {
        finish({ ok: false, error: stderr || `Orca CLI exited with code ${code}` })
        return
      }
      try {
        const parsed = JSON.parse(stdout) as {
          ok?: boolean
          result?: unknown
          error?: { code?: string; message?: string } | string
        }
        if (parsed.ok === false || (code !== null && code !== 0)) {
          const errorCode =
            typeof parsed.error === 'object' && parsed.error && typeof parsed.error.code === 'string'
              ? parsed.error.code
              : undefined
          const msg =
            typeof parsed.error === 'string'
              ? parsed.error
              : parsed.error?.message || stderr || `Orca CLI exited with code ${code}`
          finish({ ok: false, error: msg, errorCode })
          return
        }
        finish({ ok: true, result: parsed.result })
      } catch {
        finish({ ok: false, error: stderr || `Invalid JSON from Orca CLI (exit ${code})` })
      }
    })
  })
}

function formatSessionRef(rawId: string): string {
  const trimmed = rawId.trim()
  if (trimmed.startsWith('orca_session_id:')) return trimmed
  return `orca_session_id:${trimmed}`
}

function stripPreview(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, 120)
}

function extractPreferredEndpoint(raw: Record<string, unknown>): string | null {
  const endpoints = Array.isArray(raw.endpoints) ? (raw.endpoints as Record<string, unknown>[]) : []
  if (endpoints.length === 0) return null
  const preferredId = typeof raw.preferredEndpointId === 'string' ? raw.preferredEndpointId : null
  const chosen =
    (preferredId ? endpoints.find((ep) => ep && ep.id === preferredId) : undefined) || endpoints[0]
  return chosen && typeof chosen.endpoint === 'string' && chosen.endpoint.trim()
    ? chosen.endpoint.trim()
    : null
}

function safeHostname(): string {
  try {
    const h = hostname()
    return typeof h === 'string' && h.trim() ? h.trim() : 'local'
  } catch {
    return 'local'
  }
}

export function capTranscriptMessages(
  messages: ShareSessionMessage[],
  initialLimited: boolean
): { messages: ShareSessionMessage[]; limited: boolean } {
  let limited = initialLimited
  const truncated = messages.map((msg) => {
    if (msg.text.length > MAX_SINGLE_MESSAGE_CHARS) {
      limited = true
      return {
        ...msg,
        text: `${msg.text.slice(0, MAX_SINGLE_MESSAGE_CHARS)}\n… [truncated]`
      }
    }
    return msg
  })

  const kept: ShareSessionMessage[] = []
  let byteBudget = 2 // JSON array brackets `[]`
  for (let i = truncated.length - 1; i >= 0; i -= 1) {
    const item = truncated[i]
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (kept.length > 0 ? 1 : 0)
    if (byteBudget + itemBytes > MAX_TRANSCRIPT_BYTES) {
      limited = true
      break
    }
    kept.push(item)
    byteBudget += itemBytes
  }
  kept.reverse()
  return { messages: kept, limited }
}

export function createOrcaCliAdapter(): OrcaCliAdapter {
  return {
    cliPath(): string | null {
      return resolveOrcaCliPath()
    },

    async listEnvironments() {
      const localName = safeHostname()
      const localPlatform = process.platform
      const cliPath = resolveOrcaCliPath()
      const localEntry: ShareEnvironmentOption = {
        id: 'local',
        name: localName,
        kind: 'local',
        platform: localPlatform,
        endpoint: null,
        runtimeId: null,
        lastUsedAt: 0
      }

      if (!cliPath) {
        return {
          environments: [localEntry],
          localMachine: { name: localName, platform: localPlatform },
          detectedEnvironment: 'local',
          cliPath: null,
          error: 'Could not locate orca-ide CLI binary'
        }
      }

      // Single fast CLI call (~95ms local); never pass --environment to `environment list`.
      const envRes = await runCliJson(cliPath, ['environment', 'list', '--json'], 10_000)
      const pairedList: ShareEnvironmentOption[] = []

      if (envRes.ok) {
        const rawEnvs = (envRes.result as { environments?: Record<string, unknown>[] } | null)?.environments
        if (Array.isArray(rawEnvs)) {
          for (const item of rawEnvs) {
            const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ''
            const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
            if (!id && !name) continue
            const lastUsed =
              typeof item.lastUsedAt === 'number'
                ? item.lastUsedAt
                : typeof item.updatedAt === 'number'
                  ? item.updatedAt
                  : 0
            pairedList.push({
              id: id || name,
              name,
              kind: 'paired',
              platform: typeof item.hostPlatform === 'string' ? item.hostPlatform : null,
              endpoint: extractPreferredEndpoint(item),
              runtimeId: cleanStr(item.runtimeId),
              installationId: cleanStr(item.installationId),
              pairedDeviceId: cleanStr(item.pairedDeviceId),
              lastUsedAt: lastUsed
            })
          }
        }
      }

      pairedList.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      const detectedEnvironment = process.env.ORCA_ENVIRONMENT?.trim() || 'local'

      return {
        environments: [localEntry, ...pairedList],
        localMachine: { name: localName, platform: localPlatform },
        detectedEnvironment,
        cliPath,
        ...(envRes.ok
          ? {}
          : {
              error: envRes.error,
              ...(envRes.errorCode ? { errorCode: envRes.errorCode } : {})
            })
      }
    },

    async listSessions(environment = 'local') {
      const env = normalizeEnvironmentSelector(environment)
      const cliPath = resolveOrcaCliPath()
      if (!cliPath) {
        return {
          sessions: [],
          environment: env,
          activeWorktreeId: null,
          activeSessionId: null,
          cliPath: null,
          error: 'Could not locate orca-ide CLI binary'
        }
      }
      const timeoutMs = env === 'local' ? DEFAULT_TIMEOUT_MS : REMOTE_LIST_TIMEOUT_MS
      const psTimeoutMs = env === 'local' ? LOCAL_PS_TIMEOUT_MS : REMOTE_PS_TIMEOUT_MS
      // Run `agent list` and `worktree ps` in parallel (same wall-clock RTT):
      // `agent list` is the complete session inventory; `worktree ps` enriches per-topic titles
      // (e.g. Bot "Home Chat" vs "Deploy Pipeline Check") and `isActive` fallback.
      const [res, psRes] = await Promise.all([
        runCliJson(cliPath, buildEnvironmentCliArgs(env, ['agent', 'list', '--json']), timeoutMs),
        runCliJson(
          cliPath,
          buildEnvironmentCliArgs(env, ['worktree', 'ps', '--limit', '100', '--json']),
          psTimeoutMs
        ).catch(() => ({ ok: false as const }))
      ])

      interface PsAgentMeta {
        activityTitle: string | null
        taskTitle: string | null
        displayName: string | null
        conversationName: string | null
        bot: string | null
        workspace: string | null
        worktreeId: string | null
        agent: string | null
        kind: 'chat' | 'terminal'
        state: string | null
        updatedAt: number
        preview: string
      }

      const psBySessionId = new Map<string, PsAgentMeta>()
      let activeWorktreeId: string | null = null
      let activeDisplayName: string | null = null
      let activePath: string | null = null

      if (psRes.ok) {
        const worktrees = (psRes.result as { worktrees?: Record<string, unknown>[] } | null)?.worktrees
        if (Array.isArray(worktrees)) {
          for (const wt of worktrees) {
            const wtId = cleanStr(wt.worktreeId)
            const wtDisplay = cleanStr(wt.displayName)
            const wtBot = cleanStr(wt.bot)
            if (wt.isActive === true && wtId) {
              activeWorktreeId = wtId
              activeDisplayName = wtDisplay
              activePath = cleanStr(wt.path)
            }
            const wtAgents = Array.isArray(wt.agents) ? (wt.agents as Record<string, unknown>[]) : []
            for (const ag of wtAgents) {
              const sid = cleanStr(ag.orcaSessionId)
              if (!sid) continue
              const activity = (ag.activity && typeof ag.activity === 'object'
                ? (ag.activity as Record<string, unknown>)
                : null)
              const paneKey = cleanStr(ag.paneKey) || ''
              psBySessionId.set(sid, {
                activityTitle: cleanStr(activity?.title),
                taskTitle: cleanStr(ag.taskTitle),
                displayName: cleanStr(ag.displayName),
                conversationName: cleanStr(ag.conversationName),
                bot: wtBot,
                workspace: wtDisplay,
                worktreeId: wtId,
                agent: cleanStr(ag.agentType),
                kind: paneKey.startsWith('structured-agent-session-') ? 'chat' : 'terminal',
                state: cleanStr(ag.state),
                updatedAt: typeof ag.updatedAt === 'number' ? ag.updatedAt : 0,
                preview: stripPreview(ag.lastAssistantMessage)
              })
            }
          }
        }
      }

      if (!res.ok && psBySessionId.size === 0) {
        return {
          sessions: [],
          environment: env,
          activeWorktreeId: null,
          activeSessionId: null,
          cliPath,
          error: res.error || 'orca agent list failed',
          ...(res.errorCode ? { errorCode: res.errorCode } : {})
        }
      }

      const rawAgents = res.ok
        ? (res.result as { agents?: Record<string, unknown>[] } | null)?.agents
        : undefined
      const list = Array.isArray(rawAgents) ? rawAgents : []
      const sessions: ShareSessionSummary[] = []
      const seenIds = new Set<string>()

      for (const item of list) {
        const id = cleanStr(item.orcaSessionId)
        if (!id) continue
        seenIds.add(id)
        const psMeta = psBySessionId.get(id)
        const workspace = cleanStr(item.workspace) || psMeta?.workspace || null
        const bot = psMeta?.bot ?? null
        const title = resolveSessionTitle({
          activityTitle: psMeta?.activityTitle,
          taskTitle: psMeta?.taskTitle,
          displayName: psMeta?.displayName,
          conversationName: psMeta?.conversationName,
          fallbackTitle: cleanStr(item.title),
          workspace,
          bot
        })
        sessions.push({
          id,
          title,
          workspace,
          worktreeId: cleanStr(item.worktreeId) || psMeta?.worktreeId || null,
          bot,
          agent: cleanStr(item.agent) || psMeta?.agent || 'agent',
          kind: item.kind === 'chat' ? 'chat' : 'terminal',
          state: cleanStr(item.state) || psMeta?.state || 'unknown',
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : psMeta?.updatedAt || 0,
          preview: stripPreview(item.lastAssistantMessage) || psMeta?.preview || ''
        })
      }

      // Include any extra sessions reported by `worktree ps` if `agent list` failed or omitted them
      for (const [id, psMeta] of psBySessionId.entries()) {
        if (seenIds.has(id)) continue
        const title = resolveSessionTitle({
          activityTitle: psMeta.activityTitle,
          taskTitle: psMeta.taskTitle,
          displayName: psMeta.displayName,
          conversationName: psMeta.conversationName,
          workspace: psMeta.workspace,
          bot: psMeta.bot
        })
        sessions.push({
          id,
          title,
          workspace: psMeta.workspace,
          worktreeId: psMeta.worktreeId,
          bot: psMeta.bot,
          agent: psMeta.agent || 'agent',
          kind: psMeta.kind,
          state: psMeta.state || 'unknown',
          updatedAt: psMeta.updatedAt,
          preview: psMeta.preview
        })
      }

      sessions.sort((a, b) => b.updatedAt - a.updatedAt)
      const activeSessionId = activeWorktreeId
        ? pickBestSessionId(sessions, {
            worktreeId: activeWorktreeId,
            displayName: activeDisplayName,
            path: activePath
          })
        : null
      return {
        sessions,
        environment: env,
        activeWorktreeId,
        activeSessionId,
        cliPath
      }
    },

    async readSession(sessionId: string, limit = 100, environment = 'local'): Promise<ShareSessionTranscript> {
      const trimmed = sessionId.trim()
      if (!trimmed) {
        throw createHostError('invalid_params', 'sessionId is required.')
      }
      const env = normalizeEnvironmentSelector(environment)
      const cliPath = resolveOrcaCliPath()
      if (!cliPath) {
        throw createHostError('unavailable', 'Could not locate orca-ide CLI binary.')
      }
      const safeLimit = Math.max(1, Math.min(100, Math.round(Number.isFinite(limit) ? limit : 100)))
      const timeoutMs = env === 'local' ? LOCAL_READ_TIMEOUT_MS : REMOTE_READ_TIMEOUT_MS
      const res = await runCliJson(
        cliPath,
        buildEnvironmentCliArgs(env, [
          'agent',
          'read',
          '--json',
          '--id',
          formatSessionRef(trimmed),
          '--limit',
          String(safeLimit)
        ]),
        timeoutMs
      )
      if (!res.ok) {
        throw createHostError(res.errorCode || 'action_failed', res.error || 'orca agent read failed')
      }
      const obj = (res.result as Record<string, unknown> | null) || {}
      const rawEntries = Array.isArray(obj.entries) ? (obj.entries as Record<string, unknown>[]) : []
      const messages: ShareSessionMessage[] = []
      let toolCount = 0
      rawEntries.forEach((entry, idx) => {
        if (entry.kind === 'tool') {
          toolCount += 1
          return
        }
        if (
          entry.kind === 'message' &&
          (entry.role === 'user' || entry.role === 'assistant') &&
          typeof entry.text === 'string' &&
          entry.text.trim().length > 0
        ) {
          messages.push({
            id: `msg-${idx}`,
            index: idx,
            role: entry.role,
            text: entry.text.trim()
          })
        }
      })

      const capped = capTranscriptMessages(messages, obj.limited === true)
      return {
        sessionId: typeof obj.orcaSessionId === 'string' ? obj.orcaSessionId : trimmed,
        environment: env,
        agent: typeof obj.agent === 'string' ? obj.agent : 'agent',
        kind: obj.kind === 'chat' ? 'chat' : 'terminal',
        state: typeof obj.state === 'string' ? obj.state : null,
        messages: capped.messages,
        toolCount,
        limited: capped.limited
      }
    }
  }
}
