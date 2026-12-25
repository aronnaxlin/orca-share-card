import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import {
  buildEnvironmentCliArgs,
  capTranscriptMessages,
  normalizeEnvironmentSelector,
  pickActiveSessionId,
  pickBestSessionId,
  resolveEnvironmentFromHostId,
  resolveSessionTitle
} from './orcaCli'

// Minimal valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`

let tempDir: string | undefined

afterEach(async () => {
  main.__resetCachesForTests()
  main.__setOutputDirForTests(null)
  main.__setCliAdapterForTests(null)
  main.__setClipboardRunnerForTests(null)
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
})

test('normalizeEnvironmentSelector and buildEnvironmentCliArgs validate selectors safely', () => {
  assert.equal(normalizeEnvironmentSelector(undefined), 'local')
  assert.equal(normalizeEnvironmentSelector('  '), 'local')
  assert.equal(normalizeEnvironmentSelector(' Omarchy '), 'Omarchy')
  assert.equal(normalizeEnvironmentSelector('relayed-wsl:Ubuntu'), 'relayed-wsl:Ubuntu')
  assert.deepEqual(buildEnvironmentCliArgs('NUC', ['agent', 'list', '--json']), [
    '--environment',
    'NUC',
    'agent',
    'list',
    '--json'
  ])
  assert.deepEqual(buildEnvironmentCliArgs('', ['agent', 'read', '--json']), [
    '--environment',
    'local',
    'agent',
    'read',
    '--json'
  ])
  assert.throws(() => normalizeEnvironmentSelector('--evil'), /must not start with "-"/)
  assert.throws(() => normalizeEnvironmentSelector('nuc\nrm -rf'), /control characters/)
  assert.throws(() => normalizeEnvironmentSelector('a'.repeat(129)), /exceeds 128/)
})

test('share.getStatus returns outputDir, version, cliPath, platform, clipboard, and selectedEnvironment', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'orca-share-card-test-'))
  main.__setOutputDirForTests(tempDir)
  main.__setCliAdapterForTests({
    cliPath: () => '/mock/orca-ide',
    listEnvironments: async () => ({
      environments: [],
      localMachine: { name: 'mock-mac', platform: 'darwin' },
      detectedEnvironment: 'local',
      cliPath: '/mock/orca-ide'
    }),
    listSessions: async (environment = 'local') => ({ sessions: [], environment, cliPath: '/mock/orca-ide' }),
    readSession: async (sessionId, _limit, environment = 'local') => ({
      sessionId,
      environment,
      agent: 'pi',
      kind: 'chat',
      state: 'done',
      messages: [],
      toolCount: 0,
      limited: false
    })
  })

  const worker = await mountWorker(main)
  const status = await worker.request('share.getStatus')
  assert.equal(status.outputDir, tempDir)
  assert.equal(status.version, '0.2.0')
  assert.equal(status.cliPath, '/mock/orca-ide')
  assert.equal(status.platform, process.platform)
  assert.equal(typeof status.hostname, 'string')
  assert.equal(typeof status.username === 'string' && status.username.length > 0, true)
  assert.equal(typeof status.clipboard.available, 'boolean')
  assert.equal(status.selectedEnvironment, 'local')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.listEnvironments, share.setEnvironment, and remote environment forwarding work end to end', async () => {
  const seenListEnvs: string[] = []
  const seenReadCalls: { sessionId: string; limit?: number; environment?: string }[] = []

  main.__setCliAdapterForTests({
    cliPath: () => '/mock/orca-ide',
    listEnvironments: async () => ({
      cliPath: '/mock/orca-ide',
      localMachine: { name: 'macbook-pro', platform: 'darwin' },
      detectedEnvironment: 'local',
      environments: [
        {
          id: 'local',
          name: 'macbook-pro',
          kind: 'local',
          platform: 'darwin',
          endpoint: null,
          runtimeId: null,
          lastUsedAt: 0
        },
        {
          id: 'env-nuc-1',
          name: 'NUC-Server',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://nuc.example.com',
          runtimeId: 'rt-nuc-1',
          lastUsedAt: 1798124122572
        }
      ]
    }),
    listSessions: async (environment = 'local') => {
      seenListEnvs.push(environment)
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions: [
          {
            id: 'sess-1',
            title: `Session on ${environment}`,
            workspace: 'orca-share-card-plugin',
            agent: 'pi',
            kind: 'chat',
            state: 'done',
            updatedAt: 1000,
            preview: 'Hello'
          }
        ]
      }
    },
    readSession: async (sessionId, limit, environment = 'local') => {
      seenReadCalls.push({ sessionId, limit, environment })
      return {
        sessionId,
        environment,
        agent: 'pi',
        kind: 'chat',
        state: 'done',
        toolCount: 2,
        limited: false,
        messages: [
          { id: 'msg-0', index: 0, role: 'user', text: 'Hi' },
          { id: 'msg-1', index: 1, role: 'assistant', text: 'Hello from remote!' }
        ]
      }
    }
  })

  const worker = await mountWorker(main)
  const initialEnvs = await worker.request('share.listEnvironments')
  assert.equal(initialEnvs.environments.length, 2)
  assert.equal(initialEnvs.environments[1].name, 'NUC-Server')
  assert.equal(initialEnvs.selectedEnvironment, 'local')

  // Persist paired server environment
  const setRes = await worker.request('share.setEnvironment', { environment: 'NUC-Server' })
  assert.deepEqual(setRes, { ok: true, environment: 'NUC-Server' })
  assert.equal(worker.host.data().storage.selectedEnvironment, 'NUC-Server')

  const updatedEnvs = await worker.request('share.listEnvironments')
  assert.equal(updatedEnvs.selectedEnvironment, 'NUC-Server')

  // Uses persisted environment when omitted
  const listDefault = await worker.request('share.listSessions')
  assert.equal(listDefault.environment, 'NUC-Server')
  assert.equal(listDefault.sessions[0].title, 'Session on NUC-Server')

  // Explicit environment overrides persisted selection
  const listLocal = await worker.request('share.listSessions', { environment: 'local' })
  assert.equal(listLocal.environment, 'local')
  assert.deepEqual(seenListEnvs, ['NUC-Server', 'local'])

  const transcript = await worker.request('share.readSession', { sessionId: 'sess-1', limit: 50 })
  assert.equal(transcript.environment, 'NUC-Server')
  assert.equal(transcript.messages.length, 2)
  assert.equal(transcript.toolCount, 2)
  assert.deepEqual(seenReadCalls, [{ sessionId: 'sess-1', limit: 50, environment: 'NUC-Server' }])

  // Rejects invalid selector
  await assert.rejects(
    () => worker.request('share.setEnvironment', { environment: '--bad-flag' }),
    /must not start with "-"/
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.savePng writes valid PNG, sanitizes traversal filename, posts event, and notifies', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'orca-share-card-test-'))
  main.__setOutputDirForTests(tempDir)

  const worker = await mountWorker(main)
  const result = await worker.request('share.savePng', {
    dataUrl: SAMPLE_PNG_DATA_URL,
    filename: '../../etc/evil card!.png'
  })

  assert.equal(result.ok, true)
  assert.equal(result.filename, 'evil-card-.png')
  assert.equal(result.path, join(tempDir, 'evil-card-.png'))

  const expectedBytes = Buffer.from(SAMPLE_PNG_BASE64, 'base64')
  assert.equal(result.bytes, expectedBytes.length)

  const written = await readFile(result.path)
  assert.equal(expectedBytes.equals(written), true)

  assert.deepEqual(worker.posts, [
    {
      event: 'share.saved',
      payload: { path: result.path, filename: 'evil-card-.png', bytes: expectedBytes.length }
    }
  ])
  assert.equal(worker.host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.copyPng copies decoded PNG bytes via clipboard runner and posts share.copied', async () => {
  let receivedBytes: Uint8Array | undefined
  main.__setClipboardRunnerForTests(async (buf) => {
    receivedBytes = buf
    return { ok: true, tool: 'xclip' }
  })

  const worker = await mountWorker(main)
  const res = await worker.request('share.copyPng', { dataUrl: SAMPLE_PNG_DATA_URL })
  const expected = Buffer.from(SAMPLE_PNG_BASE64, 'base64')
  assert.deepEqual(res, { ok: true, bytes: expected.length, tool: 'xclip' })
  assert.equal(receivedBytes !== undefined && expected.equals(receivedBytes), true)
  assert.deepEqual(worker.posts, [
    { event: 'share.copied', payload: { bytes: expected.length, tool: 'xclip' } }
  ])
  assert.equal(worker.host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.copyPng and chunked copy gracefully fall back to disk when clipboard is unavailable', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'orca-share-card-test-'))
  main.__setOutputDirForTests(tempDir)
  main.__setClipboardRunnerForTests(async () => {
    const err = new Error('No clipboard tool found (install xclip or wl-copy).') as Error & { code: string }
    err.code = 'unavailable'
    throw err
  })

  const worker = await mountWorker(main)
  const expected = Buffer.from(SAMPLE_PNG_BASE64, 'base64')

  // Direct copy fallback
  const directRes = await worker.request('share.copyPng', {
    dataUrl: SAMPLE_PNG_DATA_URL,
    filename: 'fallback-direct.png'
  })
  assert.equal(directRes.ok, true)
  assert.equal(directRes.tool, 'disk-fallback')
  assert.equal(directRes.fallback, true)
  assert.equal(directRes.filename, 'fallback-direct.png')
  assert.equal(directRes.path, join(tempDir, 'fallback-direct.png'))
  assert.match(directRes.reason || '', /No clipboard tool/)
  assert.equal(expected.equals(await readFile(directRes.path!)), true)

  // Chunked copy fallback
  const mid = Math.floor(SAMPLE_PNG_DATA_URL.length / 2)
  const begin = await worker.request('share.uploadBegin', {
    action: 'copy',
    filename: 'fallback-chunked.png',
    totalChunks: 2
  })
  await worker.request('share.uploadChunk', {
    uploadId: begin.uploadId,
    index: 0,
    data: SAMPLE_PNG_DATA_URL.slice(0, mid)
  })
  await worker.request('share.uploadChunk', {
    uploadId: begin.uploadId,
    index: 1,
    data: SAMPLE_PNG_DATA_URL.slice(mid)
  })
  const commitRes = await worker.request('share.uploadCommit', { uploadId: begin.uploadId })
  assert.equal(commitRes.ok, true)
  assert.equal(commitRes.action, 'copy')
  assert.equal(commitRes.tool, 'disk-fallback')
  assert.equal(commitRes.fallback, true)
  assert.equal(commitRes.filename, 'fallback-chunked.png')
  assert.equal(expected.equals(await readFile(commitRes.path!)), true)

  assert.equal(worker.posts.length, 2)
  assert.equal(worker.posts[0].event, 'share.saved')
  assert.equal(worker.posts[1].event, 'share.saved')
  assert.equal(worker.host.callsOf('notifications.show').length, 2)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('chunked upload supports out-of-order chunks for save and copy and rejects missing chunks', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'orca-share-card-test-'))
  main.__setOutputDirForTests(tempDir)
  let copiedLen = 0
  main.__setClipboardRunnerForTests(async (buf) => {
    copiedLen = buf.length
    return { ok: true, tool: 'xclip' }
  })

  const worker = await mountWorker(main)
  const mid = Math.floor(SAMPLE_PNG_DATA_URL.length / 2)
  const part0 = SAMPLE_PNG_DATA_URL.slice(0, mid)
  const part1 = SAMPLE_PNG_DATA_URL.slice(mid)

  // Save via out-of-order chunks
  const saveBegin = await worker.request('share.uploadBegin', {
    action: 'save',
    filename: 'chunked-card.png',
    totalChunks: 2
  })
  await worker.request('share.uploadChunk', { uploadId: saveBegin.uploadId, index: 1, data: part1 })
  await assert.rejects(
    () => worker.request('share.uploadCommit', { uploadId: saveBegin.uploadId }),
    /Missing upload chunks/
  )
  await worker.request('share.uploadChunk', { uploadId: saveBegin.uploadId, index: 0, data: part0 })
  const saveRes = await worker.request('share.uploadCommit', { uploadId: saveBegin.uploadId })
  assert.equal(saveRes.ok, true)
  assert.equal(saveRes.action, 'save')
  assert.equal(saveRes.filename, 'chunked-card.png')
  const written = await readFile(saveRes.path!)
  assert.equal(Buffer.from(SAMPLE_PNG_BASE64, 'base64').equals(written), true)

  // Copy via chunked upload
  const copyBegin = await worker.request('share.uploadBegin', { action: 'copy', totalChunks: 2 })
  await worker.request('share.uploadChunk', { uploadId: copyBegin.uploadId, index: 0, data: part0 })
  await worker.request('share.uploadChunk', { uploadId: copyBegin.uploadId, index: 1, data: part1 })
  const copyRes = await worker.request('share.uploadCommit', { uploadId: copyBegin.uploadId })
  assert.equal(copyRes.ok, true)
  assert.equal(copyRes.action, 'copy')
  assert.equal(copyRes.tool, 'xclip')
  assert.equal(copiedLen, Buffer.from(SAMPLE_PNG_BASE64, 'base64').length)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.savePng rejects invalid data URL and non-PNG magic bytes', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'orca-share-card-test-'))
  main.__setOutputDirForTests(tempDir)

  const worker = await mountWorker(main)

  await assert.rejects(
    () => worker.request('share.savePng', { dataUrl: 'data:text/plain;base64,aGVsbG8=' }),
    /Invalid PNG data URL/
  )

  await assert.rejects(
    () => worker.request('share.savePng', { dataUrl: 'data:image/png;base64,aGVsbG8gd29ybGQ=' }),
    /valid PNG signature/
  )

  assert.equal(worker.posts.length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('capTranscriptMessages truncates long messages and keeps newest turns under 750 KiB', () => {
  const messages = Array.from({ length: 25 }, (_, i) => ({
    id: `msg-${i}`,
    index: i,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `${i}-`.padEnd(55_000, 'x')
  }))
  const res = capTranscriptMessages(messages, false)
  assert.equal(res.limited, true)
  assert.equal(res.messages.length > 0 && res.messages.length < messages.length, true)
  assert.equal(res.messages[res.messages.length - 1].id, 'msg-24')
  assert.equal(res.messages[res.messages.length - 1].text.endsWith('\n… [truncated]'), true)
  const serializedBytes = Buffer.byteLength(JSON.stringify(res.messages), 'utf8')
  assert.equal(serializedBytes <= 750 * 1024, true)
})

test('pickActiveSessionId matches active worktree id, newest updatedAt, displayName fallback, and null', () => {
  const sessions = [
    {
      id: 'sess-newest-b',
      title: 'B newest',
      workspace: 'repo-b',
      worktreeId: 'wt-b',
      agent: 'claude',
      kind: 'chat' as const,
      state: 'done',
      updatedAt: 3000,
      preview: 'latest'
    },
    {
      id: 'sess-older-b',
      title: 'B older',
      workspace: 'repo-b',
      worktreeId: 'wt-b',
      agent: 'pi',
      kind: 'chat' as const,
      state: 'done',
      updatedAt: 2000,
      preview: 'older'
    },
    {
      id: 'sess-a',
      title: 'A chat',
      workspace: 'Repo Alpha',
      worktreeId: 'wt-a',
      agent: 'antigravity',
      kind: 'chat' as const,
      state: 'working',
      updatedAt: 1000,
      preview: 'hi'
    }
  ]

  assert.equal(pickActiveSessionId(sessions, { id: 'wt-b', displayName: 'repo-b' }), 'sess-newest-b')
  assert.equal(pickActiveSessionId(sessions, { id: 'wt-missing', displayName: 'Repo Alpha' }), 'sess-a')
  assert.equal(pickActiveSessionId(sessions, { id: 'wt-none', displayName: 'Other' }), null)
  assert.equal(pickActiveSessionId(sessions, null), null)
})

test('resolveSessionTitle distinguishes Bot Home Chat vs topic conversations', () => {
  assert.equal(
    resolveSessionTitle({
      activityTitle: 'Home',
      conversationName: 'Obsidian Keeper',
      workspace: 'Obsidian Keeper',
      bot: 'Obsidian Keeper'
    }),
    'Home Chat'
  )
  assert.equal(
    resolveSessionTitle({
      activityTitle: 'PaddleOCR MCP Tool Check',
      conversationName: 'Obsidian Keeper',
      workspace: 'Obsidian Keeper',
      bot: 'Obsidian Keeper'
    }),
    'PaddleOCR MCP Tool Check'
  )
  assert.equal(
    resolveSessionTitle({
      activityTitle: 'Share-card Phase 4',
      conversationName: 'Share-card Phase 4',
      workspace: 'orca-share-card-plugin',
      bot: null
    }),
    'Share-card Phase 4'
  )
  assert.equal(
    resolveSessionTitle({
      activityTitle: null,
      taskTitle: 'Fix clipboard fallback',
      conversationName: 'repo-x',
      workspace: 'repo-x',
      bot: null
    }),
    'Fix clipboard fallback'
  )
  assert.equal(
    resolveSessionTitle({
      activityTitle: null,
      fallbackTitle: null,
      workspace: null
    }),
    'Untitled session'
  )
})

test('resolveEnvironmentFromHostId maps local, ssh, and paired runtime hostIds accurately', () => {
  const singlePaired = [
    {
      id: 'local',
      name: 'MacBook-Pro',
      kind: 'local' as const,
      platform: 'darwin',
      endpoint: null,
      runtimeId: null,
      lastUsedAt: 0
    },
    {
      id: 'env-memoh',
      name: 'Memoh',
      kind: 'paired' as const,
      platform: 'linux',
      endpoint: 'wss://memoh.example.com',
      runtimeId: 'rt-memoh-1',
      installationId: 'inst-memoh-1',
      pairedDeviceId: 'dev-memoh-1',
      lastUsedAt: 2000
    }
  ]

  assert.deepEqual(resolveEnvironmentFromHostId('local', singlePaired), {
    environment: 'local',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('ssh:nuc', singlePaired), {
    environment: 'local',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:rt-memoh-1', singlePaired), {
    environment: 'env-memoh',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:env-memoh', singlePaired), {
    environment: 'env-memoh',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:inst-memoh-1', singlePaired), {
    environment: 'env-memoh',
    matchedKnown: true
  })
  // Single paired server fallback when runtime key format differs
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:other-alias', singlePaired), {
    environment: 'env-memoh',
    matchedKnown: true
  })

  const twoPaired = [
    ...singlePaired,
    {
      id: 'env-lab',
      name: 'Lab',
      kind: 'paired' as const,
      platform: 'linux',
      endpoint: 'wss://lab.example.com',
      runtimeId: 'rt-lab-2',
      lastUsedAt: 1000
    }
  ]
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:unknown-server', twoPaired), {
    environment: 'unknown-server',
    matchedKnown: false
  })
})

test('pickBestSessionId prioritizes sessionId, strips runtime worktree prefix, and falls back to path', () => {
  const sessions = [
    {
      id: 'sess-home',
      title: 'Home Chat',
      workspace: 'Obsidian Keeper',
      worktreeId: 'folder:bot-obsidian',
      bot: 'Obsidian Keeper',
      agent: 'antigravity',
      kind: 'chat' as const,
      state: 'done',
      updatedAt: 2000,
      preview: 'Home'
    },
    {
      id: 'sess-paddle',
      title: 'PaddleOCR MCP Tool Check',
      workspace: 'Obsidian Keeper',
      worktreeId: 'folder:bot-obsidian',
      bot: 'Obsidian Keeper',
      agent: 'pi',
      kind: 'chat' as const,
      state: 'working',
      updatedAt: 1000,
      preview: 'Paddle'
    },
    {
      id: 'sess-repo',
      title: 'Share Card',
      workspace: 'orca-share-card-plugin',
      worktreeId: 'repo-1::/data/projects/orca-share-card-plugin',
      agent: 'antigravity',
      kind: 'chat' as const,
      state: 'done',
      updatedAt: 500,
      preview: 'Done'
    }
  ]

  // Exact sessionId beats newer updatedAt in same Bot workspace
  assert.equal(
    pickBestSessionId(sessions, {
      sessionIds: ['orca_session_id:sess-paddle'],
      worktreeId: 'runtime:rt-memoh-1::folder:bot-obsidian'
    }),
    'sess-paddle'
  )
  // Runtime-prefixed worktreeId matches bare folder worktreeId
  assert.equal(
    pickBestSessionId(sessions, {
      worktreeId: 'runtime:rt-memoh-1::folder:bot-obsidian'
    }),
    'sess-home'
  )
  // Path suffix fallback
  assert.equal(
    pickBestSessionId(sessions, {
      path: '/data/projects/orca-share-card-plugin'
    }),
    'sess-repo'
  )
})

test('share.syncActive immediately follows focused cloud server session, skips local, caches, and pushes workspace.changed', async () => {
  const listCalls: string[] = []
  const readCalls: { sessionId: string; environment: string }[] = []

  main.__setCliAdapterForTests({
    cliPath: () => '/mock/orca-ide',
    listEnvironments: async () => ({
      cliPath: '/mock/orca-ide',
      localMachine: { name: 'MacBook-Pro', platform: 'darwin' },
      detectedEnvironment: 'local',
      environments: [
        {
          id: 'local',
          name: 'MacBook-Pro',
          kind: 'local',
          platform: 'darwin',
          endpoint: null,
          runtimeId: null,
          lastUsedAt: 0
        },
        {
          id: 'env-memoh',
          name: 'Memoh',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://memoh.example.com',
          runtimeId: 'rt-memoh-1',
          lastUsedAt: 1798196000000
        }
      ]
    }),
    listSessions: async (environment = 'local') => {
      listCalls.push(environment)
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions:
          environment === 'env-memoh'
            ? [
                {
                  id: 'sess-paddle',
                  title: 'PaddleOCR MCP Tool Check',
                  workspace: 'Obsidian Keeper',
                  worktreeId: 'folder:bot-obsidian',
                  bot: 'Obsidian Keeper',
                  agent: 'pi',
                  kind: 'chat',
                  state: 'working',
                  updatedAt: 3000,
                  preview: 'MinerU URL mode'
                },
                {
                  id: 'sess-home',
                  title: 'Home Chat',
                  workspace: 'Obsidian Keeper',
                  worktreeId: 'folder:bot-obsidian',
                  bot: 'Obsidian Keeper',
                  agent: 'antigravity',
                  kind: 'chat',
                  state: 'done',
                  updatedAt: 2000,
                  preview: 'PV code indent'
                }
              ]
            : []
      }
    },
    readSession: async (sessionId, _limit, environment = 'local') => {
      readCalls.push({ sessionId, environment })
      return {
        sessionId,
        environment,
        agent: sessionId === 'sess-paddle' ? 'pi' : 'antigravity',
        kind: 'chat',
        state: 'done',
        toolCount: 14,
        limited: true,
        messages: [
          { id: 'msg-0', index: 0, role: 'user', text: 'Question in cloud session' },
          { id: 'msg-1', index: 1, role: 'assistant', text: `Reply from ${sessionId}` }
        ]
      }
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'runtime:rt-memoh-1::folder:bot-obsidian',
        branch: '',
        displayName: 'Obsidian Keeper',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'runtime:rt-memoh-1::folder:bot-obsidian',
            kind: 'folder',
            name: 'Obsidian Keeper',
            path: '/home/user/.orca/bots/obsidian-keeper',
            branch: null,
            hostId: 'runtime:rt-memoh-1'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: null,
            title: 'PaddleOCR MCP Tool Check',
            agent: 'pi',
            state: 'working',
            stateStartedAt: 3000,
            sessionId: 'sess-paddle'
          }
        ]
      }
    }
  })

  const worker = await mountWorker(main, { host })

  // 1st sync: resolves runtime:rt-memoh-1 directly to env-memoh without ever querying local
  const first = await worker.request('share.syncActive', { followActive: true })
  assert.equal(first.activeEnvironment, 'env-memoh')
  assert.equal(first.autoSelectedEnvironment, true)
  assert.equal(first.activeSessionId, 'sess-paddle')
  assert.equal(first.transcript?.messages[1].text, 'Reply from sess-paddle')
  assert.equal(first.transcript?.limited, true)
  assert.equal(first.fromCache, false)
  assert.deepEqual(listCalls, ['env-memoh'])
  assert.deepEqual(readCalls, [{ sessionId: 'sess-paddle', environment: 'env-memoh' }])

  // 2nd sync within TTL: hits worker memory cache with zero extra CLI spawns
  const second = await worker.request('share.syncActive', { followActive: true })
  assert.equal(second.fromCache, true)
  assert.equal(second.activeSessionId, 'sess-paddle')
  assert.deepEqual(listCalls, ['env-memoh'])
  assert.deepEqual(readCalls, [{ sessionId: 'sess-paddle', environment: 'env-memoh' }])

  // workspace.changed event pushes share.activeChanged to open/kept panels
  main.__setDebounceMsForTests(0)
  await worker.emit('workspace.changed', {
    context: {
      workspaceId: 'runtime:rt-memoh-1::folder:bot-obsidian',
      branch: '',
      displayName: 'Obsidian Keeper',
      terminals: []
    }
  })
  const push = worker.posts.find((p) => p.event === 'share.activeChanged')
  assert.equal(Boolean(push), true)
  assert.equal((push?.payload as { environment?: string }).environment, 'env-memoh')
  assert.equal((push?.payload as { activeSessionId?: string }).activeSessionId, 'sess-paddle')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.syncActive auto-selects paired cloud server on first-run Welcome screen when local has 0 sessions', async () => {
  const listCalls: string[] = []
  main.__setCliAdapterForTests({
    cliPath: () => '/mock/orca-ide',
    listEnvironments: async () => ({
      cliPath: '/mock/orca-ide',
      localMachine: { name: 'MacBook-Pro', platform: 'darwin' },
      detectedEnvironment: 'local',
      environments: [
        {
          id: 'local',
          name: 'MacBook-Pro',
          kind: 'local',
          platform: 'darwin',
          endpoint: null,
          runtimeId: null,
          lastUsedAt: 0
        },
        {
          id: 'env-memoh',
          name: 'Memoh',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://memoh.example.com',
          runtimeId: 'rt-memoh-1',
          lastUsedAt: 1798196000000
        }
      ]
    }),
    listSessions: async (environment = 'local') => {
      listCalls.push(environment)
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions:
          environment === 'env-memoh'
            ? [
                {
                  id: 'sess-cloud-1',
                  title: 'Home Chat',
                  workspace: 'Memoh Composer',
                  bot: 'Memoh Composer',
                  agent: 'pi',
                  kind: 'chat',
                  state: 'done',
                  updatedAt: 5000,
                  preview: 'Ready'
                }
              ]
            : []
      }
    },
    readSession: async (sessionId, _limit, environment = 'local') => ({
      sessionId,
      environment,
      agent: 'pi',
      kind: 'chat',
      state: 'done',
      toolCount: 0,
      limited: false,
      messages: [{ id: 'msg-0', index: 0, role: 'assistant', text: 'Cloud welcome reply' }]
    })
  })

  const host = mockHost({
    results: {
      'workspace.readContext': null
    }
  })

  const worker = await mountWorker(main, { host })
  const res = await worker.request('share.syncActive', { followActive: true })
  assert.deepEqual(listCalls, ['local', 'env-memoh'])
  assert.equal(res.activeEnvironment, 'env-memoh')
  assert.equal(res.autoSelectedEnvironment, true)
  assert.equal(res.activeSessionId, 'sess-cloud-1')
  assert.equal(res.transcript?.messages[0].text, 'Cloud welcome reply')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
