import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import {
  buildEnvironmentCliArgs,
  canonicalizeEnvironmentSelector,
  capTranscriptMessages,
  isTransientCliError,
  normalizeEnvironmentSelector,
  pickActiveSessionId,
  pickBestSessionId,
  rankEnvironmentsByLatestSession,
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
  const manifest = JSON.parse(await readFile(join(import.meta.dirname, '..', 'orca-plugin.json'), 'utf8')) as {
    version: string
  }
  const status = await worker.request('share.getStatus')
  assert.equal(status.outputDir, tempDir)
  assert.equal(status.version, manifest.version)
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
      conversationName: 'Ops Bot',
      workspace: 'Ops Bot',
      bot: 'Ops Bot'
    }),
    'Home Chat'
  )
  assert.equal(
    resolveSessionTitle({
      activityTitle: 'Deploy Pipeline Check',
      conversationName: 'Ops Bot',
      workspace: 'Ops Bot',
      bot: 'Ops Bot'
    }),
    'Deploy Pipeline Check'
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
      id: 'env-server',
      name: 'Server',
      kind: 'paired' as const,
      platform: 'linux',
      endpoint: 'wss://server.example.com',
      runtimeId: 'rt-server-1',
      installationId: 'inst-server-1',
      pairedDeviceId: 'dev-server-1',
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
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:rt-server-1', singlePaired), {
    environment: 'env-server',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:env-server', singlePaired), {
    environment: 'env-server',
    matchedKnown: true
  })
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:inst-server-1', singlePaired), {
    environment: 'env-server',
    matchedKnown: true
  })
  // Single paired server fallback when runtime key format differs
  assert.deepEqual(resolveEnvironmentFromHostId('runtime:other-alias', singlePaired), {
    environment: 'env-server',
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
      workspace: 'Ops Bot',
      worktreeId: 'folder:bot-ops',
      bot: 'Ops Bot',
      agent: 'antigravity',
      kind: 'chat' as const,
      state: 'done',
      updatedAt: 2000,
      preview: 'Home'
    },
    {
      id: 'sess-paddle',
      title: 'Deploy Pipeline Check',
      workspace: 'Ops Bot',
      worktreeId: 'folder:bot-ops',
      bot: 'Ops Bot',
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
      worktreeId: 'repo-1::/home/dev/projects/share-card',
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
      worktreeId: 'runtime:rt-server-1::folder:bot-ops'
    }),
    'sess-paddle'
  )
  // Runtime-prefixed worktreeId matches bare folder worktreeId
  assert.equal(
    pickBestSessionId(sessions, {
      worktreeId: 'runtime:rt-server-1::folder:bot-ops'
    }),
    'sess-home'
  )
  // Path suffix fallback
  assert.equal(
    pickBestSessionId(sessions, {
      path: '/home/dev/projects/share-card'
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
          id: 'env-server',
          name: 'Server',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://server.example.com',
          runtimeId: 'rt-server-1',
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
          environment === 'env-server'
            ? [
                {
                  id: 'sess-paddle',
                  title: 'Deploy Pipeline Check',
                  workspace: 'Ops Bot',
                  worktreeId: 'folder:bot-ops',
                  bot: 'Ops Bot',
                  agent: 'pi',
                  kind: 'chat',
                  state: 'working',
                  updatedAt: 3000,
                  preview: 'MinerU URL mode'
                },
                {
                  id: 'sess-home',
                  title: 'Home Chat',
                  workspace: 'Ops Bot',
                  worktreeId: 'folder:bot-ops',
                  bot: 'Ops Bot',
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
        workspaceId: 'runtime:rt-server-1::folder:bot-ops',
        branch: '',
        displayName: 'Ops Bot',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'runtime:rt-server-1::folder:bot-ops',
            kind: 'folder',
            name: 'Ops Bot',
            path: '/home/dev/.orca/bots/ops-bot',
            branch: null,
            hostId: 'runtime:rt-server-1'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: null,
            title: 'Deploy Pipeline Check',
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

  // 1st sync: resolves runtime:rt-server-1 directly to env-server without ever querying local
  const first = await worker.request('share.syncActive', { followActive: true })
  assert.equal(first.activeEnvironment, 'env-server')
  assert.equal(first.autoSelectedEnvironment, true)
  assert.equal(first.activeSessionId, 'sess-paddle')
  assert.equal(first.transcript?.messages[1].text, 'Reply from sess-paddle')
  assert.equal(first.transcript?.limited, true)
  assert.equal(first.fromCache, false)
  assert.deepEqual(listCalls, ['env-server'])
  assert.deepEqual(readCalls, [{ sessionId: 'sess-paddle', environment: 'env-server' }])

  // 2nd sync within TTL: hits worker memory cache with zero extra CLI spawns
  const second = await worker.request('share.syncActive', { followActive: true })
  assert.equal(second.fromCache, true)
  assert.equal(second.activeSessionId, 'sess-paddle')
  assert.deepEqual(listCalls, ['env-server'])
  assert.deepEqual(readCalls, [{ sessionId: 'sess-paddle', environment: 'env-server' }])

  // workspace.changed event pushes share.activeChanged to open/kept panels
  main.__setDebounceMsForTests(0)
  await worker.emit('workspace.changed', {
    context: {
      workspaceId: 'runtime:rt-server-1::folder:bot-ops',
      branch: '',
      displayName: 'Ops Bot',
      terminals: []
    }
  })
  const push = worker.posts.find((p) => p.event === 'share.activeChanged')
  assert.equal(Boolean(push), true)
  assert.equal((push?.payload as { environment?: string }).environment, 'env-server')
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
          id: 'env-server',
          name: 'Server',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://server.example.com',
          runtimeId: 'rt-server-1',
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
          environment === 'env-server'
            ? [
                {
                  id: 'sess-cloud-1',
                  title: 'Home Chat',
                  workspace: 'Server Composer',
                  bot: 'Server Composer',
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
  assert.deepEqual(listCalls, ['local', 'env-server'])
  assert.equal(res.activeEnvironment, 'env-server')
  assert.equal(res.autoSelectedEnvironment, true)
  assert.equal(res.activeSessionId, 'sess-cloud-1')
  assert.equal(res.transcript?.messages[0].text, 'Cloud welcome reply')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('isTransientCliError and canonicalizeEnvironmentSelector classify errors and aliases accurately', () => {
  assert.equal(isTransientCliError('remote_runtime_unavailable', 'offline'), true)
  assert.equal(isTransientCliError('runtime_unavailable', 'busy'), true)
  assert.equal(isTransientCliError('timeout', 'timed out'), true)
  assert.equal(isTransientCliError(undefined, 'ECONNRESET socket hang up'), true)
  assert.equal(isTransientCliError('invalid_argument', 'Unknown Orca server'), false)
  assert.equal(isTransientCliError('invalid_params', 'missing id'), false)
  assert.equal(isTransientCliError('not_found', 'session gone'), false)

  const envs = [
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
      id: 'env-server-1',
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

  assert.deepEqual(canonicalizeEnvironmentSelector('local', envs), { environment: 'local', matched: true })
  assert.deepEqual(canonicalizeEnvironmentSelector('Memoh', envs), {
    environment: 'env-server-1',
    matched: true
  })
  assert.deepEqual(canonicalizeEnvironmentSelector('memoh', envs), {
    environment: 'env-server-1',
    matched: true
  })
  assert.deepEqual(canonicalizeEnvironmentSelector('rt-memoh-1', envs), {
    environment: 'env-server-1',
    matched: true
  })
  assert.deepEqual(canonicalizeEnvironmentSelector('unknown-box', envs), {
    environment: 'unknown-box',
    matched: false
  })
})

test('share.syncActive and share.readSession transparently retry transient remote errors and recover invalid_argument selectors', async () => {
  main.__setRetryDelayMsForTests(0)
  let listAttempts = 0
  let readAttempts = 0
  let envListCalls = 0
  const seenReadEnvs: string[] = []

  main.__setCliAdapterForTests({
    cliPath: () => '/mock/orca-ide',
    listEnvironments: async () => {
      envListCalls += 1
      return {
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
            id: 'env-memoh-new',
            name: 'Memoh',
            kind: 'paired',
            platform: 'linux',
            endpoint: 'wss://memoh.example.com',
            runtimeId: 'rt-memoh-1',
            lastUsedAt: 5000
          }
        ]
      }
    },
    listSessions: async (environment = 'local') => {
      listAttempts += 1
      if (listAttempts === 1) {
        return {
          sessions: [],
          environment,
          cliPath: '/mock/orca-ide',
          error: 'Paired server temporarily reconnecting',
          errorCode: 'remote_runtime_unavailable'
        }
      }
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions: [
          {
            id: 'sess-a',
            title: 'Home Chat',
            workspace: 'Memoh Composer',
            agent: 'pi',
            kind: 'chat',
            state: 'done',
            updatedAt: 4000,
            preview: 'Hello'
          },
          {
            id: 'sess-b',
            title: 'Second Live Session',
            workspace: 'orca-share-card-plugin',
            agent: 'codex',
            kind: 'chat',
            state: 'done',
            updatedAt: 3000,
            preview: 'Ready'
          }
        ]
      }
    },
    readSession: async (sessionId, _limit, environment = 'local') => {
      readAttempts += 1
      seenReadEnvs.push(environment)
      if (sessionId === 'sess-a' && readAttempts === 1) {
        const err = new Error('Orca CLI timed out after 12000ms') as Error & { code: string }
        err.code = 'timeout'
        throw err
      }
      if (sessionId === 'sess-b' && environment === 'rt-memoh-1') {
        const err = new Error('Unknown Orca server in --environment rt-memoh-1') as Error & { code: string }
        err.code = 'invalid_argument'
        throw err
      }
      return {
        sessionId,
        environment,
        agent: sessionId === 'sess-a' ? 'pi' : 'codex',
        kind: 'chat',
        state: 'done',
        toolCount: 1,
        limited: false,
        messages: [
          { id: 'msg-0', index: 0, role: 'user', text: `Prompt ${sessionId}` },
          { id: 'msg-1', index: 1, role: 'assistant', text: `Reply ${sessionId}` }
        ]
      }
    }
  })

  // workspace.list omits the focused workspace (e.g. truncated), so hostId is inferred from workspaceId prefix
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'runtime:rt-memoh-1::folder:bot-memoh',
        branch: '',
        displayName: 'Memoh Composer',
        terminals: []
      },
      'workspace.list': { workspaces: [], truncated: true },
      'agents.list': { agents: [] }
    }
  })

  const worker = await mountWorker(main, { host })

  const syncRes = await worker.request('share.syncActive', { followActive: true })
  assert.equal(syncRes.error, undefined)
  assert.equal(syncRes.activeEnvironment, 'env-memoh-new')
  assert.equal(syncRes.activeSessionId, 'sess-a')
  assert.equal(syncRes.transcript?.messages[1].text, 'Reply sess-a')
  assert.equal(listAttempts, 2)
  assert.equal(readAttempts, 2)

  // Switching to sess-b with raw runtimeId selector resolves to env-memoh-new automatically
  const transB = await worker.request('share.readSession', {
    sessionId: 'sess-b',
    environment: 'rt-memoh-1'
  })
  assert.equal(transB.messages[1].text, 'Reply sess-b')
  assert.equal(seenReadEnvs[seenReadEnvs.length - 1], 'env-memoh-new')
  assert.equal(envListCalls >= 1, true)

  // Force refresh with followActive=false + preferredSessionId keeps sess-b selected
  const refreshRes = await worker.request('share.syncActive', {
    environment: 'env-memoh-new',
    force: true,
    followActive: false,
    preferredSessionId: 'sess-b'
  })
  assert.equal(refreshRes.activeSessionId, 'sess-b')
  assert.equal(refreshRes.transcript?.messages[1].text, 'Reply sess-b')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('share.syncActive preserves cached sessions on transient outage, prefetches siblings, and guards 256 KiB pushes', async () => {
  main.__setRetryDelayMsForTests(0)
  main.__setPrefetchInTestsForTests(true)
  main.__setDebounceMsForTests(0)

  let outage = false
  const readCalls: string[] = []
  const hugeText = 'x'.repeat(240 * 1024)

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
        }
      ]
    }),
    listSessions: async (environment = 'local') => {
      if (outage) {
        return {
          sessions: [],
          environment,
          cliPath: '/mock/orca-ide',
          error: 'temporary outage',
          errorCode: 'remote_runtime_unavailable'
        }
      }
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions: [
          {
            id: 'sess-1',
            title: 'Huge Session',
            workspace: 'repo-a',
            agent: 'codex',
            kind: 'chat',
            state: 'done',
            updatedAt: 2000,
            preview: 'Big'
          },
          {
            id: 'sess-2',
            title: 'Sibling Session',
            workspace: 'repo-b',
            agent: 'pi',
            kind: 'chat',
            state: 'done',
            updatedAt: 1000,
            preview: 'Prefetched'
          }
        ]
      }
    },
    readSession: async (sessionId, _limit, environment = 'local') => {
      readCalls.push(sessionId)
      if (outage) {
        const err = new Error('temporary outage') as Error & { code: string }
        err.code = 'remote_runtime_unavailable'
        throw err
      }
      return {
        sessionId,
        environment,
        agent: sessionId === 'sess-1' ? 'codex' : 'pi',
        kind: 'chat',
        state: 'done',
        toolCount: 0,
        limited: false,
        messages: [
          { id: 'm0', index: 0, role: 'user', text: `Ask ${sessionId}` },
          { id: 'm1', index: 1, role: 'assistant', text: sessionId === 'sess-1' ? hugeText : 'Fast cached sibling' }
        ]
      }
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'wt-1',
        branch: 'main',
        displayName: 'repo-a',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          { id: 'wt-1', kind: 'worktree', name: 'repo-a', path: '/tmp/repo-a', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'agents.list': { agents: [] }
    }
  })

  const worker = await mountWorker(main, { host })

  const first = await worker.request('share.syncActive', { followActive: true })
  assert.equal(first.activeSessionId, 'sess-1')
  // Wait a microtask tick for background prefetch of sess-2 to settle
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(readCalls.includes('sess-2'), true)

  // Switching to sess-2 during a complete outage still returns instantly from cache!
  outage = true
  const sibling = await worker.request('share.readSession', { sessionId: 'sess-2', environment: 'local' })
  assert.equal(sibling.messages[1].text, 'Fast cached sibling')

  // Force refresh during outage falls back to stale cached sessions instead of wiping dropdown
  const staleSync = await worker.request('share.syncActive', {
    environment: 'local',
    force: true,
    followActive: false
  })
  assert.equal(staleSync.sessions.length, 2)
  assert.equal(staleSync.stale, true)

  // workspace.changed with a >220 KiB transcript posts transcriptTooLargeForPush instead of overflowing 256 KiB
  outage = false
  await worker.emit('workspace.changed', {
    context: {
      workspaceId: 'wt-1',
      branch: 'main',
      displayName: 'repo-a',
      terminals: []
    }
  })
  const push = worker.posts.find((p) => p.event === 'share.activeChanged')
  assert.equal(Boolean(push), true)
  const payload = push?.payload as { transcript?: unknown; transcriptTooLargeForPush?: boolean }
  assert.equal(payload.transcript, null)
  assert.equal(payload.transcriptTooLargeForPush, true)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('rankEnvironmentsByLatestSession orders by newest real session and places empty local last', () => {
  const envs = [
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
      id: 'env-omarchy',
      name: 'Omarchy',
      kind: 'paired' as const,
      platform: 'linux',
      endpoint: 'wss://omarchy.example.com',
      runtimeId: 'rt-omarchy',
      lastUsedAt: 3000
    },
    {
      id: 'env-memoh',
      name: 'Memoh',
      kind: 'paired' as const,
      platform: 'linux',
      endpoint: 'wss://memoh.example.com',
      runtimeId: 'rt-memoh',
      lastUsedAt: 2000
    }
  ]

  // Local empty, Omarchy older, Memoh newest -> [Memoh, Omarchy, Local]
  const ranked1 = rankEnvironmentsByLatestSession(
    envs,
    new Map([
      ['local', { sessionCount: 0, latestSessionAt: 0 }],
      ['env-omarchy', { sessionCount: 2, latestSessionAt: 1000 }],
      ['env-memoh', { sessionCount: 5, latestSessionAt: 9000 }]
    ])
  )
  assert.deepEqual(
    ranked1.map((e) => e.id),
    ['env-memoh', 'env-omarchy', 'local']
  )
  assert.equal(ranked1[0].sessionCount, 5)
  assert.equal(ranked1[0].latestSessionAt, 9000)
  assert.equal(ranked1[2].sessionCount, 0)

  // Local empty, Omarchy unprobed/offline, Memoh has live sessions -> [Memoh, Omarchy, Local]
  const ranked2 = rankEnvironmentsByLatestSession(
    envs,
    new Map([
      ['local', { sessionCount: 0, latestSessionAt: 0 }],
      ['env-memoh', { sessionCount: 1, latestSessionAt: 5000 }]
    ])
  )
  assert.deepEqual(
    ranked2.map((e) => e.id),
    ['env-memoh', 'env-omarchy', 'local']
  )
})

test('share.syncActive auto-selects newest remote machine even with saved local or empty local workspace, while manual switch overrides without resetting', async () => {
  main.__setRetryDelayMsForTests(0)
  main.__setDiscoveryGraceMsForTests(500)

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
          id: 'env-offline',
          name: 'Omarchy',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://omarchy.example.com',
          runtimeId: 'rt-omarchy',
          lastUsedAt: 9000
        },
        {
          id: 'env-older',
          name: 'Lab',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://lab.example.com',
          runtimeId: 'rt-lab',
          lastUsedAt: 8000
        },
        {
          id: 'env-memoh',
          name: 'Memoh',
          kind: 'paired',
          platform: 'linux',
          endpoint: 'wss://memoh.example.com',
          runtimeId: 'rt-memoh',
          lastUsedAt: 7000
        }
      ]
    }),
    listSessions: async (environment = 'local') => {
      if (environment === 'local') {
        return { cliPath: '/mock/orca-ide', environment, sessions: [] }
      }
      if (environment === 'env-offline') {
        return {
          cliPath: '/mock/orca-ide',
          environment,
          sessions: [],
          error: 'Could not connect to the remote Orca runtime.',
          errorCode: 'remote_runtime_unavailable'
        }
      }
      if (environment === 'env-older') {
        return {
          cliPath: '/mock/orca-ide',
          environment,
          sessions: [
            {
              id: 'sess-lab-old',
              title: 'Older Lab Chat',
              workspace: 'lab',
              agent: 'codex',
              kind: 'chat',
              state: 'done',
              updatedAt: 2000,
              preview: 'Old'
            }
          ]
        }
      }
      return {
        cliPath: '/mock/orca-ide',
        environment,
        sessions: [
          {
            id: 'sess-memoh-latest',
            title: 'PaddleOCR MCP Tool Check',
            workspace: 'Obsidian Keeper',
            bot: 'Obsidian Keeper',
            agent: 'pi',
            kind: 'chat',
            state: 'done',
            updatedAt: 9500,
            preview: 'Newest live session on Memoh'
          },
          {
            id: 'sess-memoh-prev',
            title: 'Home Chat',
            workspace: 'Obsidian Keeper',
            bot: 'Obsidian Keeper',
            agent: 'pi',
            kind: 'chat',
            state: 'done',
            updatedAt: 5000,
            preview: 'Earlier'
          }
        ]
      }
    },
    readSession: async (sessionId, _limit, environment = 'local') => ({
      sessionId,
      environment,
      agent: 'pi',
      kind: 'chat',
      state: 'done',
      toolCount: 3,
      limited: false,
      messages: [
        { id: 'u1', index: 0, role: 'user', text: 'Check Memoh status' },
        { id: 'a1', index: 1, role: 'assistant', text: `Live reply from ${environment}/${sessionId}` }
      ]
    })
  })

  // Simulate Mac with previously persisted 'local' preference AND a focused local folder that has 0 sessions
  const host = mockHost({
    storage: { selectedEnvironment: 'local' },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:empty-local-notes',
        branch: '',
        displayName: 'Local Notes',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'folder:empty-local-notes',
            kind: 'folder',
            name: 'Local Notes',
            path: '/Users/owner/notes',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': { agents: [] }
    }
  })

  const worker = await mountWorker(main, { host })

  // Startup auto-jumps directly to Memoh (newest updatedAt=9500), skipping empty Local & offline Omarchy
  const boot = await worker.request('share.syncActive', { followActive: true })
  assert.equal(boot.activeEnvironment, 'env-memoh')
  assert.equal(boot.autoSelectedEnvironment, true)
  assert.equal(boot.activeSessionId, 'sess-memoh-latest')
  assert.equal(boot.transcript?.messages[1].text, 'Live reply from env-memoh/sess-memoh-latest')
  // Environments dropdown preserves all 4 machines, ranked by latest session with empty Local placed last
  assert.deepEqual(
    boot.environments.map((e) => e.id),
    ['env-memoh', 'env-older', 'env-offline', 'local']
  )
  assert.equal(boot.environments[0].sessionCount, 2)
  assert.equal(boot.environments[3].sessionCount, 0)

  // Manual switch to Lab overrides auto-selection and does not reset back to Memoh
  await worker.request('share.setEnvironment', { environment: 'env-older' })
  const manualLab = await worker.request('share.syncActive', {
    environment: 'env-older',
    followActive: false
  })
  assert.equal(manualLab.activeEnvironment, 'env-older')
  assert.equal(manualLab.autoSelectedEnvironment, false)
  assert.equal(manualLab.activeSessionId, 'sess-lab-old')
  assert.equal(manualLab.environments.length, 4)

  // Manual switch to empty Local also overrides without bouncing back to Memoh
  const manualLocal = await worker.request('share.syncActive', {
    environment: 'local',
    followActive: false
  })
  assert.equal(manualLocal.activeEnvironment, 'local')
  assert.equal(manualLocal.autoSelectedEnvironment, false)
  assert.equal(manualLocal.sessions.length, 0)
  assert.equal(manualLocal.environments.length, 4)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
