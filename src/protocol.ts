// The panel <-> worker contract, declared once so both surfaces stay typed.
export interface ShareEnvironmentOption {
  id: string
  name: string
  kind: 'local' | 'paired'
  platform: string | null
  endpoint: string | null
  lastUsedAt: number
}

export interface ShareClipboardSupport {
  available: boolean
  platform: string
  tool: string | null
  reason?: string
}

export interface ShareSessionSummary {
  id: string
  title: string
  workspace: string | null
  worktreeId?: string | null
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

declare module 'orca' {
  interface PluginRequests {
    /** Returns output directory, version, CLI path, platform info, clipboard support, and active environment. */
    'share.getStatus': {
      input: undefined
      output: {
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
    }
    /** Lists the local machine and saved paired Orca server environments. */
    'share.listEnvironments': {
      input: undefined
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
      input: { environment?: string } | undefined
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
      input: { sessionId: string; limit?: number; environment?: string }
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
    /** Broadcast after a PNG card has been written to disk. */
    'share.saved': { path: string; filename: string; bytes: number }
    /** Broadcast after a PNG card has been copied to the clipboard. */
    'share.copied': { bytes: number; tool: string }
  }
}
