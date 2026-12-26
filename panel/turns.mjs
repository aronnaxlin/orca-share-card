// Pure exchange-grouping and turn-preset selection helpers shared by the panel and unit tests.
// Supports two preset counting modes:
// - 'exchange' (default): Last N counts complete Q&A rounds (user prompt + all following assistant replies).
// - 'message': Last N counts individual messages (user or assistant).

export const TURN_UNITS = ['exchange', 'message']

export function normalizeTurnUnit(raw) {
  return raw === 'message' ? 'message' : 'exchange'
}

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
 * Returns message IDs for the latest `preset` (`'last1' | 'last2' | 'last4' | 'all'`)
 * under the chosen counting `unit` (`'exchange'` or `'message'`).
 */
export function selectTurnPresetIds(messages, preset, unit = 'exchange') {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return []
  if (preset === 'all') {
    return list.map((m) => m.id)
  }
  const count = preset === 'last1' ? 1 : preset === 'last2' ? 2 : preset === 'last4' ? 4 : Number(preset)
  if (!Number.isFinite(count) || count <= 0) return []
  const n = Math.floor(count)

  if (normalizeTurnUnit(unit) === 'message') {
    return list.slice(-n).map((m) => m.id)
  }

  const exchanges = groupMessagesIntoExchanges(list)
  const slice = exchanges.slice(-n)
  const ids = []
  for (const ex of slice) {
    for (const item of ex.items) {
      ids.push(item.msg.id)
    }
  }
  return ids
}

/** Backwards-compatible alias for exchange-mode selection. */
export function selectExchangePresetIds(messages, preset) {
  return selectTurnPresetIds(messages, preset, 'exchange')
}

export function matchesTurnPreset(messages, selectedIds, preset, unit = 'exchange') {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return false
  const expected = selectTurnPresetIds(list, preset, unit)
  if (expected.length === 0 || selectedIds.size !== expected.length) return false
  return expected.every((id) => selectedIds.has(id))
}

/** Backwards-compatible alias for exchange-mode matching. */
export function matchesExchangePreset(messages, selectedIds, preset) {
  return matchesTurnPreset(messages, selectedIds, preset, 'exchange')
}

/**
 * Determines which preset chip (`'last1' | 'last2' | 'last4' | 'all' | null`) should appear active.
 * Honors `preferredPreset` when multiple presets select the same messages (e.g. a 1-exchange
 * or 1-message session keeps `Last 1` highlighted by default instead of jumping to `All`).
 */
export function resolveActiveTurnPreset(messages, selectedIds, preferredPreset = null, unit = 'exchange') {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0 || selectedIds.size === 0) return null
  const mode = normalizeTurnUnit(unit)

  if (
    preferredPreset &&
    (preferredPreset === 'last1' ||
      preferredPreset === 'last2' ||
      preferredPreset === 'last4' ||
      preferredPreset === 'all') &&
    matchesTurnPreset(list, selectedIds, preferredPreset, mode)
  ) {
    return preferredPreset
  }

  const unitTotal = mode === 'message' ? list.length : groupMessagesIntoExchanges(list).length
  if (unitTotal > 1 && matchesTurnPreset(list, selectedIds, 'last1', mode)) return 'last1'
  if (unitTotal > 2 && matchesTurnPreset(list, selectedIds, 'last2', mode)) return 'last2'
  if (unitTotal > 4 && matchesTurnPreset(list, selectedIds, 'last4', mode)) return 'last4'
  if (matchesTurnPreset(list, selectedIds, 'all', mode)) {
    return unitTotal === 1 && preferredPreset === 'last1' ? 'last1' : 'all'
  }
  if (matchesTurnPreset(list, selectedIds, 'last1', mode)) return 'last1'
  if (matchesTurnPreset(list, selectedIds, 'last2', mode)) return 'last2'
  if (matchesTurnPreset(list, selectedIds, 'last4', mode)) return 'last4'
  return null
}
