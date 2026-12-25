// Background worker for Share Card (`local.share-card`).
// - Lists local & paired Orca server environments (`orca environment list` / `host list`)
// - Reads live Orca sessions via `orca --environment <env> agent list / read`
// - Writes validated PNGs to ~/Downloads (`node:fs/promises`)
// - Copies validated PNGs to system clipboard (wl-copy / xclip / osascript / PowerShell)
//   with graceful fallback to saving PNG to disk when clipboard tools are unavailable
// - Supports chunked uploads for large 2x/long PNG cards
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { copyPngBufferToClipboard, detectClipboardSupport, type ClipboardRunner } from './clipboard'
import { createOrcaCliAdapter, normalizeEnvironmentSelector, type OrcaCliAdapter } from './orcaCli'

const PLUGIN_VERSION = '0.1.0'
const STORAGE_ENV_KEY = 'selectedEnvironment'
const MAX_PNG_BYTES = 20 * 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil((MAX_PNG_BYTES * 4) / 3) + 128
const MAX_UPLOAD_CHUNKS = 1024
const UPLOAD_TTL_MS = 5 * 60 * 1000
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

let testOutputDir: string | null = null
let testCliAdapter: OrcaCliAdapter | null = null
let testClipboardRunner: ClipboardRunner | null = null

export function __setOutputDirForTests(dir: string | null): void {
  testOutputDir = dir
}

export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  testCliAdapter = adapter
}

export function __setClipboardRunnerForTests(runner: ClipboardRunner | null): void {
  testClipboardRunner = runner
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

async function readSavedEnvironment(orca: OrcaWorkerApi): Promise<string> {
  try {
    const val = await orca.storage.get(STORAGE_ENV_KEY)
    if (typeof val === 'string') {
      return normalizeEnvironmentSelector(val)
    }
  } catch {
    // ignore corrupt/unavailable storage and default to local
  }
  return 'local'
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

const activeUploads = new Map<string, PendingUpload>()

function pruneStaleUploads(): void {
  const now = Date.now()
  for (const [id, upload] of activeUploads.entries()) {
    if (now - upload.createdAt > UPLOAD_TTL_MS) {
      activeUploads.delete(id)
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const cli = testCliAdapter ?? createOrcaCliAdapter()

  orca.panels.handle('share.getStatus', async () => ({
    outputDir: resolveOutputDir(),
    version: PLUGIN_VERSION,
    cliPath: cli.cliPath(),
    display: process.env.DISPLAY ?? process.env.WAYLAND_DISPLAY ?? null,
    platform: process.platform,
    hostname: safeHostname(),
    username: safeUsername(),
    clipboard: detectClipboardSupport(),
    selectedEnvironment: await readSavedEnvironment(orca)
  }))

  orca.panels.handle('share.listEnvironments', async () => {
    const info = await cli.listEnvironments()
    const selectedEnvironment = await readSavedEnvironment(orca)
    return {
      ...info,
      selectedEnvironment
    }
  })

  orca.panels.handle('share.setEnvironment', async (input) => {
    const environment = normalizeEnvironmentSelector(input?.environment)
    await orca.storage.set(STORAGE_ENV_KEY, environment)
    return { ok: true, environment }
  })

  orca.panels.handle('share.listSessions', async (input) => {
    const env =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    return await cli.listSessions(env)
  })

  orca.panels.handle('share.readSession', async (input) => {
    const env =
      input?.environment !== undefined
        ? normalizeEnvironmentSelector(input.environment)
        : await readSavedEnvironment(orca)
    return await cli.readSession(input?.sessionId ?? '', input?.limit, env)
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
  activeUploads.clear()
}
