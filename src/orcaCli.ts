// Resolves and invokes the Orca CLI (`orca-ide` / `orca`) safely from inside a trusted-worker.
// Never uses a shell (`shell: false`), caps output at 8 MiB, and kills timed-out subprocess trees.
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

const DEFAULT_TIMEOUT_MS = 15_000
const REMOTE_LIST_TIMEOUT_MS = 20_000
const LOCAL_READ_TIMEOUT_MS = 20_000
const REMOTE_READ_TIMEOUT_MS = 25_000
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const MAX_SINGLE_MESSAGE_CHARS = 48_000
const MAX_TRANSCRIPT_BYTES = 750 * 1024
const MAX_ENV_SELECTOR_CHARS = 128

export interface OrcaCliAdapter {
  cliPath(): string | null
  listEnvironments(): Promise<{
    environments: ShareEnvironmentOption[]
    localMachine: { name: string; platform: string }
    detectedEnvironment: string
    cliPath: string | null
    error?: string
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

function fileExists(file: string): boolean {
  try {
    return statSync(file).isFile()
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
    add('/data/appdata/orca/config/linux-orca-cli-shim/orca-ide')
    add('/data/appdata/orca/config/linux-orca-cli-shim/orca')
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

function buildCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  if (process.platform === 'linux' && !env.ORCA_USER_DATA_PATH && !env.XDG_CONFIG_HOME) {
    const home = env.HOME || homedir()
    const defaultRuntime = join(home, '.config', 'orca', 'orca-runtime.json')
    const customRuntime = '/data/appdata/orca/config/orca-runtime.json'
    if (!fileExists(defaultRuntime) && fileExists(customRuntime)) {
      env.ORCA_USER_DATA_PATH = '/data/appdata/orca/config'
    }
  }
  return env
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

interface ActiveWorktreeInfo {
  id: string | null
  displayName: string | null
  activeAgentSessionId: string | null
}

async function queryActiveWorktree(
  cliPath: string,
  environment: string,
  timeoutMs = 5_000
): Promise<ActiveWorktreeInfo | null> {
  // Use `worktree ps --json` instead of `worktree show --worktree active`, because `active`
  // resolves the subprocess cwd rather than the Orca Desktop UI's focused workspace.
  const res = await runCliJson(
    cliPath,
    buildEnvironmentCliArgs(environment, ['worktree', 'ps', '--json']),
    timeoutMs
  )
  if (!res.ok) return null
  const worktrees = (res.result as { worktrees?: Record<string, unknown>[] } | null)?.worktrees
  if (!Array.isArray(worktrees) || worktrees.length === 0) return null
  const active = worktrees
    .filter((w) => w && w.isActive === true)
    .sort((a, b) => {
      const la = typeof a.lastActivityAt === 'number' ? a.lastActivityAt : 0
      const lb = typeof b.lastActivityAt === 'number' ? b.lastActivityAt : 0
      return lb - la
    })[0]
  if (!active) return null
  const id = typeof active.worktreeId === 'string' && active.worktreeId.trim() ? active.worktreeId.trim() : null
  const displayName =
    typeof active.displayName === 'string' && active.displayName.trim() ? active.displayName.trim() : null
  const agents = Array.isArray(active.agents) ? (active.agents as Record<string, unknown>[]) : []
  const firstAgentId =
    agents[0] && typeof agents[0].orcaSessionId === 'string' && agents[0].orcaSessionId.trim()
      ? agents[0].orcaSessionId.trim()
      : null
  if (!id && !displayName && !firstAgentId) return null
  return { id, displayName, activeAgentSessionId: firstAgentId }
}

export function pickActiveSessionId(
  sessions: readonly ShareSessionSummary[],
  activeWorktree: {
    id?: string | null
    displayName?: string | null
    activeAgentSessionId?: string | null
  } | null
): string | null {
  if (!activeWorktree || sessions.length === 0) return null
  if (activeWorktree.activeAgentSessionId) {
    const bySession = sessions.find((s) => s.id === activeWorktree.activeAgentSessionId)
    if (bySession) return bySession.id
  }
  if (activeWorktree.id) {
    const byId = sessions.find((s) => s.worktreeId && s.worktreeId === activeWorktree.id)
    if (byId) return byId.id
  }
  if (activeWorktree.displayName) {
    const byName = sessions.find((s) => s.workspace && s.workspace === activeWorktree.displayName)
    if (byName) return byName.id
  }
  return null
}

export function createOrcaCliAdapter(): OrcaCliAdapter {
  return {
    cliPath(): string | null {
      return resolveOrcaCliPath()
    },

    async listEnvironments() {
      const localNameDefault = safeHostname()
      const localPlatform = process.platform
      const cliPath = resolveOrcaCliPath()
      if (!cliPath) {
        return {
          environments: [
            {
              id: 'local',
              name: localNameDefault,
              kind: 'local',
              platform: localPlatform,
              endpoint: null,
              lastUsedAt: 0
            }
          ],
          localMachine: { name: localNameDefault, platform: localPlatform },
          detectedEnvironment: 'local',
          cliPath: null,
          error: 'Could not locate orca-ide CLI binary'
        }
      }

      // NOTE: Never pass --environment to `environment list` — it always reads the local pairing store.
      const [envRes, hostRes] = await Promise.all([
        runCliJson(cliPath, ['environment', 'list', '--json'], 10_000),
        runCliJson(cliPath, ['host', 'list', '--json'], 8_000)
      ])

      let localName = localNameDefault
      let detectedPlatform: string = localPlatform
      const pairedById = new Map<string, ShareEnvironmentOption>()

      if (envRes.ok) {
        const rawEnvs = (envRes.result as { environments?: Record<string, unknown>[] } | null)?.environments
        if (Array.isArray(rawEnvs)) {
          for (const item of rawEnvs) {
            const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ''
            const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
            if (!id && !name) continue
            const key = id || name
            const lastUsed =
              typeof item.lastUsedAt === 'number'
                ? item.lastUsedAt
                : typeof item.updatedAt === 'number'
                  ? item.updatedAt
                  : 0
            pairedById.set(key, {
              id: key,
              name,
              kind: 'paired',
              platform: typeof item.hostPlatform === 'string' ? item.hostPlatform : null,
              endpoint: extractPreferredEndpoint(item),
              lastUsedAt: lastUsed
            })
          }
        }
      }

      if (hostRes.ok) {
        const rawHosts = (hostRes.result as { hosts?: Record<string, unknown>[] } | null)?.hosts
        if (Array.isArray(rawHosts)) {
          for (const host of rawHosts) {
            if (host.kind === 'local') {
              if (typeof host.machineName === 'string' && host.machineName.trim()) {
                localName = host.machineName.trim()
              }
              if (typeof host.platform === 'string' && host.platform.trim()) {
                detectedPlatform = host.platform.trim()
              }
              continue
            }
            if (host.kind === 'environment') {
              const id = typeof host.id === 'string' && host.id.trim() ? host.id.trim() : ''
              const name = typeof host.name === 'string' && host.name.trim() ? host.name.trim() : id
              if (!id && !name) continue
              const key = id || name
              if (!pairedById.has(key)) {
                pairedById.set(key, {
                  id: key,
                  name,
                  kind: 'paired',
                  platform: typeof host.platform === 'string' ? host.platform : null,
                  endpoint: null,
                  lastUsedAt: 0
                })
              }
            }
          }
        }
      }

      const detectedEnvironment = process.env.ORCA_ENVIRONMENT?.trim() || 'local'

      const pairedList = Array.from(pairedById.values()).sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      const environments: ShareEnvironmentOption[] = [
        {
          id: 'local',
          name: localName,
          kind: 'local',
          platform: detectedPlatform,
          endpoint: null,
          lastUsedAt: 0
        },
        ...pairedList
      ]

      return {
        environments,
        localMachine: { name: localName, platform: detectedPlatform },
        detectedEnvironment,
        cliPath,
        ...(envRes.ok || hostRes.ok ? {} : { error: envRes.error || hostRes.error })
      }
    },

    async listSessions(environment = 'local') {
      const env = normalizeEnvironmentSelector(environment)
      const cliPath = resolveOrcaCliPath()
      if (!cliPath) {
        return {
          sessions: [],
          environment: env,
          cliPath: null,
          error: 'Could not locate orca-ide CLI binary'
        }
      }
      const timeoutMs = env === 'local' ? DEFAULT_TIMEOUT_MS : REMOTE_LIST_TIMEOUT_MS
      const [res, activeWt] = await Promise.all([
        runCliJson(cliPath, buildEnvironmentCliArgs(env, ['agent', 'list', '--json']), timeoutMs),
        queryActiveWorktree(cliPath, env, 5_000)
      ])
      if (!res.ok) {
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
      const rawAgents = (res.result as { agents?: Record<string, unknown>[] } | null)?.agents
      const list = Array.isArray(rawAgents) ? rawAgents : []
      const sessions: ShareSessionSummary[] = []
      for (const item of list) {
        const id = typeof item.orcaSessionId === 'string' ? item.orcaSessionId : ''
        if (!id) continue
        sessions.push({
          id,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Untitled session',
          workspace: typeof item.workspace === 'string' && item.workspace.trim() ? item.workspace.trim() : null,
          worktreeId: typeof item.worktreeId === 'string' && item.worktreeId.trim() ? item.worktreeId.trim() : null,
          agent: typeof item.agent === 'string' && item.agent.trim() ? item.agent.trim() : 'agent',
          kind: item.kind === 'chat' ? 'chat' : 'terminal',
          state: typeof item.state === 'string' ? item.state : 'unknown',
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
          preview: stripPreview(item.lastAssistantMessage)
        })
      }
      sessions.sort((a, b) => b.updatedAt - a.updatedAt)
      const activeSessionId = pickActiveSessionId(sessions, activeWt)
      return {
        sessions,
        environment: env,
        activeWorktreeId: activeWt?.id ?? null,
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
