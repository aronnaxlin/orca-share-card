import { assert, test } from 'orca/testing'
import {
  groupMessagesIntoExchanges,
  matchesExchangePreset,
  matchesTurnPreset,
  normalizeTurnUnit,
  resolveActiveTurnPreset,
  selectExchangePresetIds,
  selectTurnPresetIds
} from '../panel/turns.mjs'

test('groupMessagesIntoExchanges groups user prompts with all following assistant replies', () => {
  const msgs = [
    { id: 'm1', role: 'user', text: 'First question' },
    { id: 'm2', role: 'assistant', text: 'Working on it…' },
    { id: 'm3', role: 'assistant', text: 'Final answer 1' },
    { id: 'm4', role: 'user', text: 'Second question' },
    { id: 'm5', role: 'assistant', text: 'Answer 2' }
  ]
  const exchanges = groupMessagesIntoExchanges(msgs)
  assert.equal(exchanges.length, 2)
  assert.deepEqual(
    exchanges[0].items.map((i) => i.msg.id),
    ['m1', 'm2', 'm3']
  )
  assert.deepEqual(
    exchanges[1].items.map((i) => i.msg.id),
    ['m4', 'm5']
  )
})

test('selectExchangePresetIds selects Last 1 / Last 2 / Last 4 / All by full Q&A rounds', () => {
  const msgs = [
    { id: 'u1', role: 'user', text: 'Q1' },
    { id: 'a1', role: 'assistant', text: 'A1' },
    { id: 'u2', role: 'user', text: 'Q2' },
    { id: 'a2a', role: 'assistant', text: 'A2 step 1' },
    { id: 'a2b', role: 'assistant', text: 'A2 step 2' },
    { id: 'u3', role: 'user', text: 'Q3' },
    { id: 'a3', role: 'assistant', text: 'A3' },
    { id: 'u4', role: 'user', text: 'Q4' },
    { id: 'a4', role: 'assistant', text: 'A4' },
    { id: 'u5', role: 'user', text: 'Q5' },
    { id: 'a5a', role: 'assistant', text: 'A5 tool narration' },
    { id: 'a5b', role: 'assistant', text: 'A5 final reply' }
  ]

  // Last 1 = latest full round (user prompt + all its assistant replies)
  assert.deepEqual(selectExchangePresetIds(msgs, 'last1'), ['u5', 'a5a', 'a5b'])
  // Last 2 = latest 2 full rounds
  assert.deepEqual(selectExchangePresetIds(msgs, 'last2'), ['u4', 'a4', 'u5', 'a5a', 'a5b'])
  // Last 4 = latest 4 full rounds
  assert.deepEqual(selectExchangePresetIds(msgs, 'last4'), [
    'u2',
    'a2a',
    'a2b',
    'u3',
    'a3',
    'u4',
    'a4',
    'u5',
    'a5a',
    'a5b'
  ])
  // All = every message
  assert.equal(selectExchangePresetIds(msgs, 'all').length, msgs.length)
})

test('resolveActiveTurnPreset preserves Last 1 default on single-exchange sessions and distinguishes presets', () => {
  const singleRound = [
    { id: 'm1', role: 'user', text: 'Hello' },
    { id: 'm2', role: 'assistant', text: 'Hi there' }
  ]
  const allSingle = new Set(['m1', 'm2'])
  // On a 1-round session, default preferredPreset='last1' stays highlighted as 'last1'
  assert.equal(resolveActiveTurnPreset(singleRound, allSingle, 'last1'), 'last1')
  // Explicitly choosing 'all' highlights 'all'
  assert.equal(resolveActiveTurnPreset(singleRound, allSingle, 'all'), 'all')
  // Partial selection (only assistant reply) does not highlight any preset
  assert.equal(resolveActiveTurnPreset(singleRound, new Set(['m2']), 'last1'), null)

  const threeRounds = [
    { id: 'u1', role: 'user', text: 'Q1' },
    { id: 'a1', role: 'assistant', text: 'A1' },
    { id: 'u2', role: 'user', text: 'Q2' },
    { id: 'a2', role: 'assistant', text: 'A2' },
    { id: 'u3', role: 'user', text: 'Q3' },
    { id: 'a3', role: 'assistant', text: 'A3' }
  ]
  assert.equal(matchesExchangePreset(threeRounds, new Set(['u3', 'a3']), 'last1'), true)
  assert.equal(resolveActiveTurnPreset(threeRounds, new Set(['u3', 'a3']), null), 'last1')
  assert.equal(resolveActiveTurnPreset(threeRounds, new Set(['u2', 'a2', 'u3', 'a3']), null), 'last2')
  assert.equal(
    resolveActiveTurnPreset(threeRounds, new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']), 'last4'),
    'last4'
  )
  assert.equal(
    resolveActiveTurnPreset(threeRounds, new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']), null),
    'all'
  )
})

test('groupMessagesIntoExchanges handles leading orphan assistant messages gracefully', () => {
  const msgs = [
    { id: 'a0a', role: 'assistant', text: 'Truncated reply part 1' },
    { id: 'a0b', role: 'assistant', text: 'Truncated reply part 2' },
    { id: 'u1', role: 'user', text: 'Follow up' },
    { id: 'a1', role: 'assistant', text: 'Done' }
  ]
  const exchanges = groupMessagesIntoExchanges(msgs)
  assert.equal(exchanges.length, 2)
  assert.deepEqual(selectExchangePresetIds(msgs, 'last1'), ['u1', 'a1'])
  assert.deepEqual(selectExchangePresetIds(msgs, 'last2'), ['a0a', 'a0b', 'u1', 'a1'])
})

test('normalizeTurnUnit defaults to exchange and accepts message', () => {
  assert.equal(normalizeTurnUnit('exchange'), 'exchange')
  assert.equal(normalizeTurnUnit('message'), 'message')
  assert.equal(normalizeTurnUnit(undefined), 'exchange')
  assert.equal(normalizeTurnUnit(''), 'exchange')
  assert.equal(normalizeTurnUnit('unknown'), 'exchange')
})

test('selectTurnPresetIds slices strictly by message vs by exchange on multi-reply and trailing-user boundaries', () => {
  const multiReply = [
    { id: 'u1', role: 'user', text: 'Q1' },
    { id: 'a1', role: 'assistant', text: 'A1' },
    { id: 'u2', role: 'user', text: 'Q2' },
    { id: 'a2a', role: 'assistant', text: 'A2 step 1' },
    { id: 'a2b', role: 'assistant', text: 'A2 step 2' },
    { id: 'a2c', role: 'assistant', text: 'A2 final' }
  ]

  // By exchange: Last 1 includes prompt + all 3 replies; Last 2 includes both rounds
  assert.deepEqual(selectTurnPresetIds(multiReply, 'last1', 'exchange'), ['u2', 'a2a', 'a2b', 'a2c'])
  assert.deepEqual(selectTurnPresetIds(multiReply, 'last2', 'exchange'), ['u1', 'a1', 'u2', 'a2a', 'a2b', 'a2c'])

  // By message (preserving same N): Last 1 = final single message, Last 2 = last 2 messages, Last 4 = last 4 messages
  assert.deepEqual(selectTurnPresetIds(multiReply, 'last1', 'message'), ['a2c'])
  assert.deepEqual(selectTurnPresetIds(multiReply, 'last2', 'message'), ['a2b', 'a2c'])
  assert.deepEqual(selectTurnPresetIds(multiReply, 'last4', 'message'), ['u2', 'a2a', 'a2b', 'a2c'])
  assert.equal(selectTurnPresetIds(multiReply, 'all', 'message').length, multiReply.length)

  // Trailing user prompt without reply yet
  const trailingUser = [
    { id: 'u1', role: 'user', text: 'Q1' },
    { id: 'a1', role: 'assistant', text: 'A1' },
    { id: 'u2', role: 'user', text: 'Still waiting…' }
  ]
  assert.deepEqual(selectTurnPresetIds(trailingUser, 'last1', 'message'), ['u2'])
  assert.deepEqual(selectTurnPresetIds(trailingUser, 'last2', 'message'), ['a1', 'u2'])
  assert.deepEqual(selectTurnPresetIds(trailingUser, 'last1', 'exchange'), ['u2'])
  assert.deepEqual(selectTurnPresetIds(trailingUser, 'last2', 'exchange'), ['u1', 'a1', 'u2'])

  // Empty & shorter-than-N boundaries
  assert.deepEqual(selectTurnPresetIds([], 'last1', 'exchange'), [])
  assert.deepEqual(selectTurnPresetIds([], 'last1', 'message'), [])
  const oneMsg = [{ id: 'only', role: 'assistant', text: 'Solo' }]
  assert.deepEqual(selectTurnPresetIds(oneMsg, 'last1', 'message'), ['only'])
  assert.deepEqual(selectTurnPresetIds(oneMsg, 'last4', 'message'), ['only'])
  assert.deepEqual(selectTurnPresetIds(oneMsg, 'last1', 'exchange'), ['only'])
})

test('resolveActiveTurnPreset distinguishes presets accurately under message mode and mode switches', () => {
  const pair = [
    { id: 'u1', role: 'user', text: 'Ask' },
    { id: 'a1', role: 'assistant', text: 'Answer' }
  ]
  // Under message mode on a 2-message chat:
  // Last 1 = ['a1'], Last 2 = ['u1', 'a1']
  assert.equal(matchesTurnPreset(pair, new Set(['a1']), 'last1', 'message'), true)
  assert.equal(resolveActiveTurnPreset(pair, new Set(['a1']), 'last1', 'message'), 'last1')
  assert.equal(resolveActiveTurnPreset(pair, new Set(['u1', 'a1']), 'last2', 'message'), 'last2')
  assert.equal(resolveActiveTurnPreset(pair, new Set(['u1', 'a1']), 'all', 'message'), 'all')
  // Under exchange mode on the same 2-message chat:
  // Last 1 = ['u1', 'a1']
  assert.equal(resolveActiveTurnPreset(pair, new Set(['u1', 'a1']), 'last1', 'exchange'), 'last1')

  // Single-message session keeps Last 1 active when preferred
  const oneMsg = [{ id: 'm1', role: 'assistant', text: 'Only one' }]
  assert.equal(resolveActiveTurnPreset(oneMsg, new Set(['m1']), 'last1', 'message'), 'last1')
  assert.equal(resolveActiveTurnPreset(oneMsg, new Set(['m1']), 'all', 'message'), 'all')
})
