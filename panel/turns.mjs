// Pure exchange-grouping and turn-preset selection helpers shared by the panel and unit tests.
// A "turn" (exchange / round) groups one user prompt together with all of its following
// assistant replies (including replies split across tool calls).

/**
 * Groups an ordered list of `{ id, role, text }` messages into Q&A exchanges.
 * Each `user` message starts a new exchange; subsequent `assistant` messages attach to
 * that exchange. Leading assistant messages (e.g. when history was truncated at 100 entries)
 * group together into an initial exchange until the first `user` message appears.
 */
export function groupMessagesIntoExchanges(messages) {
  const list = Array.isArray(messages) ? messages : []
  const exchanges = []
  let current = null
  list.forEach((msg, idx) => {
    if (!msg) return
    if (msg.role === 'user') {
      current = { exchangeNumber: exchanges.length + 1, items: [{ msg, idx }] }
      exchanges.push(current)
    } else if (current) {
      current.items.push({ msg, idx })
    } else {
      current = { exchangeNumber: exchanges.length + 1, items: [{ msg, idx }] }
      exchanges.push(current)
    }
  })
  return exchanges
}

/**
 * Returns message IDs for the latest `count` complete exchanges (`'all'` returns every message).
 */
export function selectExchangePresetIds(messages, preset) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return []
  if (preset === 'all') {
    return list.map((m) => m.id)
  }
  const count = preset === 'last1' ? 1 : preset === 'last2' ? 2 : preset === 'last4' ? 4 : Number(preset)
  if (!Number.isFinite(count) || count <= 0) return []
  const exchanges = groupMessagesIntoExchanges(list)
  const slice = exchanges.slice(-Math.floor(count))
  const ids = []
  for (const ex of slice) {
    for (const item of ex.items) {
      ids.push(item.msg.id)
    }
  }
  return ids
}

export function matchesExchangePreset(messages, selectedIds, preset) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return false
  const expected = selectExchangePresetIds(list, preset)
  if (expected.length === 0 || selectedIds.size !== expected.length) return false
  return expected.every((id) => selectedIds.has(id))
}

/**
 * Determines which preset chip (`'last1' | 'last2' | 'last4' | 'all' | null`) should appear active.
 * Honors `preferredPreset` when multiple presets select the same messages (e.g. a 1-exchange
 * session keeps `Last 1` highlighted by default instead of jumping to `All`).
 */
export function resolveActiveTurnPreset(messages, selectedIds, preferredPreset = null) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0 || selectedIds.size === 0) return null

  if (
    preferredPreset &&
    (preferredPreset === 'last1' ||
      preferredPreset === 'last2' ||
      preferredPreset === 'last4' ||
      preferredPreset === 'all') &&
    matchesExchangePreset(list, selectedIds, preferredPreset)
  ) {
    return preferredPreset
  }

  const exchangeCount = groupMessagesIntoExchanges(list).length
  if (exchangeCount > 1 && matchesExchangePreset(list, selectedIds, 'last1')) return 'last1'
  if (exchangeCount > 2 && matchesExchangePreset(list, selectedIds, 'last2')) return 'last2'
  if (exchangeCount > 4 && matchesExchangePreset(list, selectedIds, 'last4')) return 'last4'
  if (matchesExchangePreset(list, selectedIds, 'all')) {
    return exchangeCount === 1 && preferredPreset === 'last1' ? 'last1' : 'all'
  }
  if (matchesExchangePreset(list, selectedIds, 'last1')) return 'last1'
  if (matchesExchangePreset(list, selectedIds, 'last2')) return 'last2'
  if (matchesExchangePreset(list, selectedIds, 'last4')) return 'last4'
  return null
}
