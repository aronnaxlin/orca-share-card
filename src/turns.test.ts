import { assert, test } from 'orca/testing'
import {
  groupMessagesIntoExchanges,
  matchesExchangePreset,
  resolveActiveTurnPreset,
  selectExchangePresetIds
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
