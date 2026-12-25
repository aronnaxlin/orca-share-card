import { assert, test } from 'orca/testing'
import { copyPngBufferToClipboard, detectClipboardSupport, WINDOWS_PS_COPY_PNG_SCRIPT } from './clipboard'

const DUMMY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test('linux prefers wl-copy on Wayland with stdin bytes and falls back to xclip on X11', async () => {
  const calls: {
    cmd: string
    args: readonly string[]
    stdin?: Uint8Array
  }[] = []
  const removed: string[] = []

  // Wayland + wl-copy
  const wlSupport = detectClipboardSupport({
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    findBinary: (name) => (name === 'wl-copy' ? '/usr/bin/wl-copy' : null)
  })
  assert.deepEqual(wlSupport, { available: true, platform: 'linux', tool: 'wl-copy' })

  const wlRes = await copyPngBufferToClipboard(DUMMY_PNG, {
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    findBinary: (name) => (name === 'wl-copy' ? '/usr/bin/wl-copy' : null),
    runCommand: async (cmd, args, _env, _timeout, stdin) => {
      calls.push({ cmd, args, stdin })
      return { code: 0, stderr: '' }
    },
    writeTempFile: async () => {},
    removeTempFile: async (p) => {
      removed.push(p)
    }
  })
  assert.deepEqual(wlRes, { ok: true, tool: 'wl-copy' })
  assert.equal(calls[0].cmd, '/usr/bin/wl-copy')
  assert.deepEqual(calls[0].args, ['--type', 'image/png'])
  assert.equal(calls[0].stdin?.length, DUMMY_PNG.length)

  // X11 + xclip
  const x11Res = await copyPngBufferToClipboard(DUMMY_PNG, {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    findBinary: (name) => (name === 'xclip' ? '/usr/bin/xclip' : null),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args })
      return { code: 0, stderr: '' }
    },
    writeTempFile: async () => {},
    removeTempFile: async (p) => {
      removed.push(p)
    }
  })
  assert.deepEqual(x11Res, { ok: true, tool: 'xclip' })
  assert.equal(calls[1].cmd, '/usr/bin/xclip')
  assert.deepEqual(calls[1].args.slice(0, 5), ['-selection', 'clipboard', '-t', 'image/png', '-i'])
  assert.equal(removed.length, 1)

  // Headless display error maps to `unavailable` for graceful fallback
  await assert.rejects(
    () =>
      copyPngBufferToClipboard(DUMMY_PNG, {
        platform: 'linux',
        env: { DISPLAY: ':99' },
        findBinary: (name) => (name === 'xclip' ? '/usr/bin/xclip' : null),
        runCommand: async () => ({ code: 1, stderr: "Error: Can't open display: :99" }),
        writeTempFile: async () => {},
        removeTempFile: async () => {}
      }),
    (err: unknown) => (err as { code?: string }).code === 'unavailable'
  )
})

test('darwin uses osascript with POSIX file PNGf script', async () => {
  let capturedCmd = ''
  let capturedArgs: readonly string[] = []
  let removed = false

  const support = detectClipboardSupport({
    platform: 'darwin',
    env: {},
    findBinary: (name) => (name === 'osascript' ? '/usr/bin/osascript' : null)
  })
  assert.deepEqual(support, { available: true, platform: 'darwin', tool: 'osascript' })

  const res = await copyPngBufferToClipboard(DUMMY_PNG, {
    platform: 'darwin',
    env: {},
    findBinary: (name) => (name === 'osascript' ? '/usr/bin/osascript' : null),
    runCommand: async (cmd, args) => {
      capturedCmd = cmd
      capturedArgs = args
      return { code: 0, stderr: '' }
    },
    writeTempFile: async () => {},
    removeTempFile: async () => {
      removed = true
    }
  })
  assert.deepEqual(res, { ok: true, tool: 'osascript' })
  assert.equal(capturedCmd, '/usr/bin/osascript')
  assert.equal(capturedArgs[0], '-e')
  assert.match(capturedArgs[1], /^set the clipboard to \(read \(POSIX file ".+"\) as «class PNGf»\)$/)
  assert.equal(removed, true)
})

test('win32 uses PowerShell -STA and passes temp path via ORCA_SHARE_CLIP_PATH env var', async () => {
  let capturedCmd = ''
  let capturedArgs: readonly string[] = []
  let capturedClipPath = ''
  let writtenPath = ''
  let removedPath = ''

  const support = detectClipboardSupport({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    findBinary: (name) => (name === 'powershell.exe' ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : null)
  })
  assert.deepEqual(support, { available: true, platform: 'win32', tool: 'powershell' })

  const res = await copyPngBufferToClipboard(DUMMY_PNG, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    findBinary: (name) => (name === 'powershell.exe' ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : null),
    runCommand: async (cmd, args, env) => {
      capturedCmd = cmd
      capturedArgs = args
      capturedClipPath = env.ORCA_SHARE_CLIP_PATH || ''
      return { code: 0, stderr: '' }
    },
    writeTempFile: async (p) => {
      writtenPath = p
    },
    removeTempFile: async (p) => {
      removedPath = p
    }
  })
  assert.deepEqual(res, { ok: true, tool: 'powershell' })
  assert.match(capturedCmd, /powershell\.exe$/i)
  assert.deepEqual(capturedArgs, ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_PS_COPY_PNG_SCRIPT])
  assert.equal(capturedClipPath, writtenPath)
  assert.equal(removedPath, writtenPath)
})

test('missing clipboard tools and unsupported platforms return unavailable', async () => {
  const missingLinux = detectClipboardSupport({
    platform: 'linux',
    env: {},
    findBinary: () => null
  })
  assert.equal(missingLinux.available, false)
  assert.equal(missingLinux.tool, null)

  await assert.rejects(
    () =>
      copyPngBufferToClipboard(DUMMY_PNG, {
        platform: 'linux',
        env: {},
        findBinary: () => null
      }),
    (err: unknown) => (err as { code?: string }).code === 'unavailable'
  )

  const unsupported = detectClipboardSupport({
    platform: 'freebsd',
    env: {},
    findBinary: () => null
  })
  assert.equal(unsupported.available, false)

  await assert.rejects(
    () =>
      copyPngBufferToClipboard(DUMMY_PNG, {
        platform: 'freebsd',
        env: {},
        findBinary: () => null
      }),
    (err: unknown) => (err as { code?: string }).code === 'unavailable'
  )
})
