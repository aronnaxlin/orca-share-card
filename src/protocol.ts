// The panel <-> worker contract, declared once so both surfaces stay typed.
export interface ShareEnvironmentOption {
  id: string
  name: string
  kind: 'local' | 'paired'
  platform: string | null
  endpoint: string | null
  runtimeId: string | null
  installationId?: string | null
  pairedDeviceId?: string | null
  lastUsedAt: number
  /** Number of real sessions discovered on this machine (omitted if not probed yet). */
  sessionCount?: number
  /** Timestamp (`updatedAt`) of the newest real session on this machine (`0` when empty). */
  latestSessionAt?: number
}

export interface ShareClipboardSupport {
  available: boolean
  platform: string
  tool: string | null
  reason?: string
}

export interface ShareStatusInfo {
  outputDir: string
  version: string
  cliPath: string | null
  display: string | null
  platform: string
  hostname: string
  username: string
  clipboard: ShareClipboardSupport
  selectedEnvironment: string
}

export interface ShareActiveWorkspace {
  workspaceId: string | null
  displayName: string | null
  hostId: string | null
  path: string | null
  environment: string
}

export interface ShareSessionSummary {
  id: string
  title: string
  workspace: string | null
  worktreeId?: string | null
  bot?: string | null
  agent: string
  kind: 'chat' | 'terminal'
  state: string
  updatedAt: number
  preview: string
}

export interface ShareSessionMessage {
  id: string
  index: number
  role: 'user' | 'assistant'
  text: string
}

export interface ShareSessionTranscript {
  sessionId: string
  environment?: string
  agent: string
  kind: 'chat' | 'terminal'
  state: string | null
  messages: ShareSessionMessage[]
  toolCount: number
  limited: boolean
}

export interface ShareSyncResult {
  status: ShareStatusInfo
  environments: ShareEnvironmentOption[]
  activeEnvironment: string
  autoSelectedEnvironment: boolean
  activeWorkspace: ShareActiveWorkspace | null
  sessions: ShareSessionSummary[]
  activeSessionId: string | null
  transcript: ShareSessionTranscript | null
  fromCache: boolean
  stale?: boolean
  error?: string
  errorCode?: string
  transcriptError?: string
  transcriptErrorCode?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Coalesced bootstrap & active-session sync in one round-trip (uses Host API + worker cache). */
    'share.syncActive': {
      input:
        | {
            environment?: string
            force?: boolean
            followActive?: boolean
            preferredSessionId?: string
          }
        | undefined
      output: ShareSyncResult
    }
    /** Returns output directory, version, CLI path, platform info, clipboard support, and active environment. */
    'share.getStatus': {
      input: undefined
      output: ShareStatusInfo
    }
    /** Lists the local machine and saved paired Orca server environments. */
    'share.listEnvironments': {
      input: { force?: boolean } | undefined
      output: {
        environments: ShareEnvironmentOption[]
        localMachine: { name: string; platform: string }
        detectedEnvironment: string
        selectedEnvironment: string
        cliPath: string | null
        error?: string
      }
    }
    /** Persists the selected Orca environment selector in plugin storage. */
    'share.setEnvironment': {
      input: { environment: string }
      output: { ok: true; environment: string }
    }
    /** Lists live Orca chat/terminal sessions via `orca --environment <env> agent list --json`. */
    'share.listSessions': {
      input: { environment?: string; force?: boolean } | undefined
      output: {
        sessions: ShareSessionSummary[]
        environment: string
        activeWorktreeId?: string | null
        activeSessionId?: string | null
        cliPath: string | null
        error?: string
        errorCode?: string
      }
    }
    /** Reads structured user/assistant messages via `orca --environment <env> agent read --json`. */
    'share.readSession': {
      input: { sessionId: string; limit?: number; environment?: string; force?: boolean }
      output: ShareSessionTranscript
    }
    /** Validates a PNG data URL and writes it to ~/Downloads (or test override). */
    'share.savePng': {
      input: { dataUrl: string; filename?: string }
      output: { ok: true; path: string; bytes: number; filename: string }
    }
    /** Validates a PNG data URL and copies PNG bytes to the system clipboard (or falls back to disk). */
    'share.copyPng': {
      input: { dataUrl: string; filename?: string }
      output: {
        ok: true
        bytes: number
        tool: string
        fallback?: boolean
        path?: string
        filename?: string
        reason?: string
      }
    }
    /** Starts a chunked PNG data URL upload to stay safely under IPC size ceilings. */
    'share.uploadBegin': {
      input: { action: 'save' | 'copy'; filename?: string; totalChunks: number }
      output: { uploadId: string }
    }
    /** Appends one base64/dataUrl chunk to an active upload session. */
    'share.uploadChunk': {
      input: { uploadId: string; index: number; data: string }
      output: { received: number }
    }
    /** Reassembles all chunks, validates PNG, and executes save or clipboard copy (with disk fallback). */
    'share.uploadCommit': {
      input: { uploadId: string }
      output: {
        ok: true
        action: 'save' | 'copy'
        bytes: number
        path?: string
        filename?: string
        tool?: string
        fallback?: boolean
        reason?: string
      }
    }
  }
  interface PluginPanelEvents {
    /** Broadcast when focused workspace changes so open/kept panels switch immediately. */
    'share.activeChanged': {
      environment: string
      activeWorkspace: ShareActiveWorkspace | null
      sessions: ShareSessionSummary[]
      activeSessionId: string | null
      transcript: ShareSessionTranscript | null
      transcriptTooLargeForPush?: boolean
    }
    /** Broadcast after a background stale-while-revalidate refresh updates a host's session list. */
    'share.sessionsUpdated': {
      environment: string
      sessions: ShareSessionSummary[]
      activeSessionId: string | null
    }
    /** Broadcast after a background refresh or agent update fetches newer transcript messages. */
    'share.transcriptUpdated': {
      environment: string
      sessionId: string
      transcript: ShareSessionTranscript | null
      needsFetch?: boolean
    }
    /** Broadcast after a PNG card has been written to disk. */
    'share.saved': { path: string; filename: string; bytes: number }
    /** Broadcast after a PNG card has been copied to the clipboard. */
    'share.copied': { bytes: number; tool: string }
  }
}
