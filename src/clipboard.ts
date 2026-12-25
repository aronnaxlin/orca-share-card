// Copies PNG bytes to the system clipboard across platforms:
// - Linux: wl-copy (Wayland, stdin) or xclip (X11, temp file)
// - macOS: osascript (`set the clipboard to (read (POSIX file ...) as «class PNGf»)`)
// - Windows: PowerShell (`-STA`, System.Windows.Forms.Clipboard::SetImage)
//
// IMPORTANT: On X11, `xclip -i` forks a background selection owner that keeps inherited FDs open.
// Always resolve on `'exit'` (never `'close'`) with `stdio: ['ignore', 'ignore', 'pipe']` so the
// worker never hangs waiting for the background daemon.
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ShareClipboardSupport } from './protocol'

export type ClipboardCopyResult = { ok: true; tool: string }
export type ClipboardRunner = (buf: Uint8Array) => Promise<ClipboardCopyResult>

export interface ClipboardCommandResult {
  code: number | null
  stderr: string
}

export interface ClipboardDetectDeps {
  platform?: string
  env?: Record<string, string | undefined>
  findBinary?: (name: string, extraPaths?: readonly string[]) => string | null
}

export interface ClipboardRunDeps extends ClipboardDetectDeps {
  runCommand?: (
    command: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
    timeoutMs?: number,
    stdinData?: Uint8Array
  ) => Promise<ClipboardCommandResult>
  writeTempFile?: (path: string, buf: Uint8Array) => Promise<void>
  removeTempFile?: (path: string) => Promise<void>
}

export const WINDOWS_PS_COPY_PNG_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$clipPath = $env:ORCA_SHARE_CLIP_PATH',
  'if (-not $clipPath -or -not (Test-Path -LiteralPath $clipPath)) { throw "PNG temp file missing" }',
  '$bytes = [System.IO.File]::ReadAllBytes($clipPath)',
  '$ms = New-Object System.IO.MemoryStream(,$bytes)',
  'try {',
  '  $img = [System.Drawing.Image]::FromStream($ms)',
  '  try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }',
  '} finally { $ms.Dispose() }'
].join('; ')

const DISPLAY_ERROR_RE = /can't open display|cannot open display|no display/i

function isExecutable(file: string, platform: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isReadableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.R_OK)
    return true
  } catch {
    return false
  }
}

function defaultFindBinary(
  name: string,
  extraPaths: readonly string[] = [],
  platform = process.platform,
  env: Record<string, string | undefined> = process.env
): string | null {
  for (const p of extraPaths) {
    if (isExecutable(p, platform)) return p
  }
  const sep = platform === 'win32' ? ';' : ':'
  for (const dir of (env.PATH || env.Path || '').split(sep)) {
    if (!dir || !isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate, platform)) return candidate
  }
  return null
}

function createHostError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function buildClipboardEnv(
  platform: string,
  baseEnv: Record<string, string | undefined>
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv }
  if (platform === 'linux') {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      env.DISPLAY = ':0'
    }
    if (!env.XAUTHORITY && isReadableFile('/run/kibotos/desktop/Xauthority')) {
      env.XAUTHORITY = '/run/kibotos/desktop/Xauthority'
    }
  }
  return env
}

function findPowerShell(
  env: Record<string, string | undefined>,
  findBin: (name: string, extraPaths?: readonly string[]) => string | null
): string | null {
  const sysRoot = env.SystemRoot || 'C:\\Windows'
  const ps = findBin('powershell.exe', [join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')])
  if (ps) return ps
  return findBin('pwsh.exe', ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'])
}

export function detectClipboardSupport(deps: ClipboardDetectDeps = {}): ShareClipboardSupport {
  const platform = deps.platform ?? process.platform
  const env = buildClipboardEnv(platform, deps.env ?? process.env)
  const findBin = deps.findBinary ?? ((name, extra) => defaultFindBinary(name, extra, platform, env))

  if (platform === 'linux') {
    if (env.WAYLAND_DISPLAY && findBin('wl-copy', ['/usr/bin/wl-copy'])) {
      return { available: true, platform, tool: 'wl-copy' }
    }
    if (findBin('xclip', ['/usr/bin/xclip', '/usr/local/bin/xclip'])) {
      return { available: true, platform, tool: 'xclip' }
    }
    return {
      available: false,
      platform,
      tool: null,
      reason: 'No clipboard tool found (install xclip or wl-copy).'
    }
  }

  if (platform === 'darwin') {
    if (findBin('osascript', ['/usr/bin/osascript'])) {
      return { available: true, platform, tool: 'osascript' }
    }
    return {
      available: false,
      platform,
      tool: null,
      reason: 'osascript not found.'
    }
  }

  if (platform === 'win32') {
    if (findPowerShell(env, findBin)) {
      return { available: true, platform, tool: 'powershell' }
    }
    return {
      available: false,
      platform,
      tool: null,
      reason: 'PowerShell not found.'
    }
  }

  return {
    available: false,
    platform,
    tool: null,
    reason: `Clipboard image copy is not supported on ${platform}.`
  }
}

function spawnForExit(
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  timeoutMs = 5_000,
  stdinData?: Uint8Array
): Promise<ClipboardCommandResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    const stderrChunks: Uint8Array[] = []
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, {
        env,
        stdio: [stdinData ? 'pipe' : 'ignore', 'ignore', 'pipe'],
        shell: false,
        windowsHide: true
      })
    } catch (err) {
      reject(err)
      return
    }

    if (stdinData && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdinData)
    }

    const done = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Destroy our read end so we don't hold the pipe open against xclip's daemonized child.
      child.stderr?.destroy()
      child.unref?.()
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      resolve({ code, stderr })
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      child.stderr?.destroy()
      reject(createHostError('timeout', `${command} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stderr?.on('data', (chunk) => {
      if (!settled && stderrChunks.length < 16) stderrChunks.push(chunk)
    })
    child.stderr?.on('error', () => {})
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => done(code))
  })
}

export async function copyPngBufferToClipboard(
  buf: Uint8Array,
  deps: ClipboardRunDeps = {}
): Promise<ClipboardCopyResult> {
  const platform = deps.platform ?? process.platform
  const env = buildClipboardEnv(platform, deps.env ?? process.env)
  const findBin = deps.findBinary ?? ((name, extra) => defaultFindBinary(name, extra, platform, env))
  const runCommand = deps.runCommand ?? spawnForExit
  const writeTemp = deps.writeTempFile ?? ((p, data) => writeFile(p, data))
  const removeTemp = deps.removeTempFile ?? ((p) => unlink(p).catch(() => {}))

  if (platform === 'linux') {
    const wlCopy = env.WAYLAND_DISPLAY ? findBin('wl-copy', ['/usr/bin/wl-copy']) : null
    if (wlCopy) {
      const res = await runCommand(wlCopy, ['--type', 'image/png'], env, 5_000, buf)
      if (res.code === 0) return { ok: true, tool: 'wl-copy' }
    }
    const xclip = findBin('xclip', ['/usr/bin/xclip', '/usr/local/bin/xclip'])
    if (!xclip) {
      throw createHostError('unavailable', 'No clipboard tool found (install xclip or wl-copy).')
    }
    const tempPath = join(tmpdir(), `orca-share-card-clip-${randomUUID()}.png`)
    await writeTemp(tempPath, buf)
    try {
      const res = await runCommand(
        xclip,
        ['-selection', 'clipboard', '-t', 'image/png', '-i', tempPath],
        env,
        5_000
      )
      if (res.code !== 0) {
        const msg = `xclip failed (exit ${res.code})${res.stderr ? `: ${res.stderr}` : ''}`
        throw createHostError(DISPLAY_ERROR_RE.test(res.stderr) ? 'unavailable' : 'action_failed', msg)
      }
      return { ok: true, tool: 'xclip' }
    } finally {
      await removeTemp(tempPath)
    }
  }

  if (platform === 'darwin') {
    const osascript = findBin('osascript', ['/usr/bin/osascript'])
    if (!osascript) {
      throw createHostError('unavailable', 'osascript not found.')
    }
    const tempPath = join(tmpdir(), `orca-share-card-clip-${randomUUID()}.png`)
    await writeTemp(tempPath, buf)
    try {
      const escaped = tempPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const script = `set the clipboard to (read (POSIX file "${escaped}") as «class PNGf»)`
      const res = await runCommand(osascript, ['-e', script], env, 8_000)
      if (res.code !== 0) {
        throw createHostError(
          'action_failed',
          `osascript failed (exit ${res.code})${res.stderr ? `: ${res.stderr}` : ''}`
        )
      }
      return { ok: true, tool: 'osascript' }
    } finally {
      await removeTemp(tempPath)
    }
  }

  if (platform === 'win32') {
    const ps = findPowerShell(env, findBin)
    if (!ps) {
      throw createHostError('unavailable', 'PowerShell not found.')
    }
    const tempPath = join(tmpdir(), `orca-share-card-clip-${randomUUID()}.png`)
    await writeTemp(tempPath, buf)
    try {
      const psEnv = { ...env, ORCA_SHARE_CLIP_PATH: tempPath }
      const res = await runCommand(
        ps,
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_PS_COPY_PNG_SCRIPT],
        psEnv,
        10_000
      )
      if (res.code !== 0) {
        throw createHostError(
          'action_failed',
          `PowerShell clipboard copy failed (exit ${res.code})${res.stderr ? `: ${res.stderr}` : ''}`
        )
      }
      return { ok: true, tool: 'powershell' }
    } finally {
      await removeTemp(tempPath)
    }
  }

  throw createHostError('unavailable', `Clipboard image copy is not supported on ${platform}.`)
}
