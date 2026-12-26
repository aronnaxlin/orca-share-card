// Entry point for the Share Card HTML panel (`sandboxed-ui` frame inside a `trusted-worker` plugin).
// v0.2.0:
// - Single-round-trip `share.syncActive` + real-time `workspace.changed` / `share.activeChanged`
//   push following both local and paired cloud-server workspaces (`runtime:<id>`).
// - Full-height Turn Picker sheet with search, grouped Q&A Exchange cards, 1-click Share,
//   Newest/Oldest sort, Picked filter, and Paste mode for messages older than CLI's 100-entry cap.
// - Distinct session naming (Bot Home Chat vs topic chats).
import {
  BACKDROP_META,
  CHAT_SHARE_BACKDROPS,
  DEFAULT_MAT,
  LAYOUT,
  MOCK_CARD,
  ORCA_LOGO_OFFSET_X,
  ORCA_LOGO_OFFSET_Y,
  ORCA_LOGO_PATH,
  ORCA_LOGO_VIEWBOX_H,
  ORCA_LOGO_VIEWBOX_W,
  buildCardData,
  formatAgentName,
  normalizeState
} from './card-design.mjs'
import { exportShareCardPngDataUrl } from './canvas-export.mjs'
import { parseInlineRuns, parseMarkdownBlocks } from './markdown.mjs'
import {
  groupMessagesIntoExchanges,
  normalizeTurnUnit,
  resolveActiveTurnPreset,
  selectTurnPresetIds
} from './turns.mjs'

const DEMO_SESSION_ID = '__demo__'
const CUSTOM_ENV_OPTION = '__custom__'
const SINGLE_SHOT_CHAR_LIMIT = 48_000
const CHUNK_CHAR_SIZE = 48_000
const DEFAULT_FILENAME_TEMPLATE = 'orca-share-card-{preset}-{theme}-{backdrop}'
const USER_NAME_STORAGE_KEY = 'userDisplayName'
const TURN_UNIT_STORAGE_KEY = 'turnPresetUnit'
const SNAPSHOT_STORAGE_KEY = 'panelSnapshot'
const PANEL_CACHE_FRESH_MS = 5_000
const PANEL_MAX_TRANSCRIPT_CACHE = 32
const WORKER_REQUEST_TIMEOUT_MS = 45_000
const WORKER_TRANSIENT_CODES = new Set([
  'unavailable',
  'timeout',
  'remote_runtime_unavailable',
  'runtime_unavailable',
  'rate_limited',
  'connection_closed',
  'transport_error'
])
const WORKER_TRANSIENT_RE =
  /timeout|timed out|unavailable|econnreset|econnrefused|etimedout|connection closed|connection reset|disconnected|not connected|websocket|worker|reaped/i

const params = new URLSearchParams(window.location.search)
let state = normalizeState({
  preset: params.get('preset') || 'chat',
  theme: params.get('theme') || 'dark',
  backdrop: params.get('backdrop') || 'lody',
  mat: params.has('mat') ? params.get('mat') : undefined
})

let dpr = [1, 2, 3].includes(Number(params.get('dpr'))) ? Number(params.get('dpr')) : 2
let filenameTemplate = DEFAULT_FILENAME_TEMPLATE
let fallbackOutputDir = ''
let lastSavedNote = ''
let detectedUsername = ''
let customUserLabel = ''
let optionsOpen = false
let openPopover = null // null | 'mat' | 'backdrop' | 'custom-env'

let environments = []
let activeEnvironment = 'local'
let clipboardInfo = null
let sessions = []
let activeSessionId = DEMO_SESSION_ID
let activeTranscript = {
  title: MOCK_CARD.title,
  agent: MOCK_CARD.agent || 'antigravity',
  messages: MOCK_CARD.messages.map((m) => ({ ...m })),
  meta: MOCK_CARD.meta,
  limited: false,
  toolCount: 0
}
let turnUnit = normalizeTurnUnit(params.get('turnUnit') || 'exchange')
let turnUnitTouchedByUser = false
let activeTurnPreset = 'last1'
let selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, 'last1', turnUnit))
let cardSourceMode = 'session' // 'session' | 'paste'

// Active-session follow, request-race & panel cache state
let autoFollow = true
let lastFollowCheckAt = 0
let selectInteractingUntil = 0
let workspaceSyncTimer = null
let autoRetryTimer = null
let snapshotSaveTimer = null
let loadGeneration = 0
let hasLiveSyncResult = false
let initialSyncPending = Boolean(window.orca?.plugin?.request)
const panelTranscriptCache = new Map()
const panelSessionsCache = new Map()

// Full-height Turn Picker sheet state
let pickerOpen = false
let pickerTab = 'session' // 'session' | 'paste'
let pickerQuery = ''
let pickerSortNewest = true
let pickerOnlyPicked = false
let expandedTurnIds = new Set()
let lastToggledIndex = -1

// Paste mode state (for older messages beyond CLI 100-entry limit)
let pasteNextId = 3
let pasteAgent = 'antigravity'
let pasteTurns = [
  { id: 'paste-1', role: 'user', text: '' },
  { id: 'paste-2', role: 'assistant', text: '' }
]
let lastFocusedPasteId = 'paste-2'
let pastedCardTitle = ''

const toolbarEl = document.getElementById('panel-toolbar')
const envSelectEl = document.getElementById('env-select')
const sessionSelectEl = document.getElementById('session-select')
const refreshSessionsBtn = document.getElementById('refresh-sessions-btn')

const turnPopoverBtn = document.getElementById('turn-popover-btn')
const turnCountLabelEl = document.getElementById('turn-count-label')
const followToggleBtn = document.getElementById('follow-toggle-btn')
const followToggleLabelEl = document.getElementById('follow-toggle-label')
const pickLast1Btn = document.getElementById('pick-last1-btn')
const pickLast2Btn = document.getElementById('pick-last2-btn')
const pickLast4Btn = document.getElementById('pick-last4-btn')
const pickAllBtn = document.getElementById('pick-all-btn')
const turnUnitPopoverBtn = document.getElementById('turn-unit-popover-btn')
const turnUnitLabelEl = document.getElementById('turn-unit-label')
const turnUnitPopoverEl = document.getElementById('turn-unit-popover')

const matPopoverBtn = document.getElementById('mat-popover-btn')
const matValueEl = document.getElementById('mat-value')
const matPopoverValueEl = document.getElementById('mat-popover-value')
const matSlider = document.getElementById('mat-slider')
const matPopoverNoteEl = document.getElementById('mat-popover-note')

const backdropPopoverBtn = document.getElementById('backdrop-popover-btn')
const activeBackdropDotEl = document.getElementById('active-backdrop-dot')
const backdropPopoverLabelEl = document.getElementById('backdrop-popover-label')
const swatchesEl = document.getElementById('backdrop-swatches')

const customEnvPopoverEl = document.getElementById('custom-env-popover')
const customEnvInputEl = document.getElementById('custom-env-input')
const applyCustomEnvBtn = document.getElementById('apply-custom-env-btn')
const matPopoverEl = document.getElementById('mat-popover')
const backdropPopoverEl = document.getElementById('backdrop-popover')

const stageEl = document.getElementById('preview-stage')
const scalerEl = document.getElementById('preview-scaler')

// Full-height Turn Picker Sheet elements
const pickerSheetEl = document.getElementById('turn-picker-sheet')
const pickerTabSessionLabelEl = document.getElementById('picker-tab-session-label')
const pickerDoneBtn = document.getElementById('picker-done-btn')
const pickerSessionPaneEl = document.getElementById('picker-session-pane')
const pickerPastePaneEl = document.getElementById('picker-paste-pane')
const turnSearchInputEl = document.getElementById('turn-search-input')
const turnSearchClearBtn = document.getElementById('turn-search-clear-btn')
const pickerSortBtn = document.getElementById('picker-sort-btn')
const pickerPickedBtn = document.getElementById('picker-picked-btn')
const pickerClearBtn = document.getElementById('picker-clear-btn')
const pickerMatchMetaEl = document.getElementById('picker-match-meta')
const turnExchangeListEl = document.getElementById('turn-exchange-list')

const pasteAgentSelectEl = document.getElementById('paste-agent-select')
const pasteClipboardBtn = document.getElementById('paste-clipboard-btn')
const pasteTurnsListEl = document.getElementById('paste-turns-list')
const pasteAddTurnBtn = document.getElementById('paste-add-turn-btn')
const pasteApplyBtn = document.getElementById('paste-apply-btn')

const optionsToggleBtn = document.getElementById('options-toggle-btn')
const optionsDrawerEl = document.getElementById('options-drawer')
const presetMetaEl = document.getElementById('preset-meta')
const titleInputEl = document.getElementById('card-title-input')
const userLabelInputEl = document.getElementById('user-label-input')
const filenameTemplateInputEl = document.getElementById('filename-template-input')
const saveInfoNoteEl = document.getElementById('save-info-note')

const copyBtn = document.getElementById('copy-btn')
const saveAsBtn = document.getElementById('save-as-btn')
const statusEl = document.getElementById('status')

const POPOVER_MAP = {
  'turn-unit': { panel: turnUnitPopoverEl, trigger: turnUnitPopoverBtn },
  mat: { panel: matPopoverEl, trigger: matPopoverBtn },
  backdrop: { panel: backdropPopoverEl, trigger: backdropPopoverBtn },
  'custom-env': { panel: customEnvPopoverEl, trigger: null }
}

function setStatus(text, tone = '') {
  statusEl.textContent = text
  statusEl.className = tone ? `status ${tone}` : 'status'
}

function setOpenPopover(name) {
  openPopover = name && POPOVER_MAP[name] ? name : null
  for (const [key, entry] of Object.entries(POPOVER_MAP)) {
    const active = key === openPopover
    entry.panel.hidden = !active
    if (entry.trigger) entry.trigger.setAttribute('aria-expanded', String(active))
  }
}

function togglePopover(name) {
  setOpenPopover(openPopover === name ? null : name)
}

function setPickerOpen(next, tab) {
  pickerOpen = Boolean(next)
  if (pickerOpen) {
    setOpenPopover(null)
    if (tab === 'session' || tab === 'paste') {
      pickerTab = tab
    } else if (cardSourceMode === 'paste') {
      pickerTab = 'paste'
    } else {
      pickerTab = 'session'
    }
  }
  pickerSheetEl.hidden = !pickerOpen
  turnPopoverBtn.setAttribute('aria-expanded', String(pickerOpen))
  renderPickerTabs()
  if (pickerOpen) {
    if (pickerTab === 'session') renderExchangeList()
    else renderPasteTurns()
  } else {
    fitPreview()
  }
}

function setPickerTab(tab) {
  pickerTab = tab === 'paste' ? 'paste' : 'session'
  renderPickerTabs()
  if (pickerTab === 'session') {
    renderExchangeList()
  } else {
    renderPasteTurns()
  }
}

function setAutoFollow(next) {
  autoFollow = Boolean(next)
  followToggleBtn.classList.toggle('active', autoFollow)
  followToggleBtn.setAttribute('aria-pressed', String(autoFollow))
  followToggleLabelEl.textContent = autoFollow ? 'Auto' : 'Follow'
  followToggleBtn.title = autoFollow
    ? 'Following active Orca workspace (click to pause)'
    : 'Paused on manual selection — click to follow active Orca workspace'
}

function setOptionsOpen(next) {
  optionsOpen = Boolean(next)
  optionsDrawerEl.hidden = !optionsOpen
  optionsToggleBtn.setAttribute('aria-expanded', String(optionsOpen))
}

function updateSaveInfoNote() {
  if (lastSavedNote) {
    saveInfoNoteEl.textContent = lastSavedNote
  } else if (fallbackOutputDir) {
    saveInfoNoteEl.textContent = `Fallback folder: ${fallbackOutputDir}`
  } else {
    saveInfoNoteEl.textContent = ''
  }
}

function resolveUserLabel() {
  const custom = customUserLabel.trim()
  if (custom) return custom
  const detected = detectedUsername.trim()
  if (detected) return detected
  return 'User'
}

function nonEmptyPasteMessages() {
  return pasteTurns
    .filter((t) => t.text.trim().length > 0)
    .map((t) => ({ id: t.id, role: t.role, text: t.text.trim() }))
}

function activeCardData() {
  if (cardSourceMode === 'paste') {
    const msgs = nonEmptyPasteMessages()
    const envLabel = resolveActiveEnvironmentLabel()
    return buildCardData({
      title: pastedCardTitle,
      messages: msgs,
      meta: {
        name: `Orca · ${formatAgentName(pasteAgent)}`,
        params: [activeEnvironment === 'local' ? '' : envLabel, 'Pasted', `${msgs.length} msgs`].filter(Boolean),
        date: new Date().toISOString().slice(0, 10)
      }
    })
  }
  const chosen = activeTranscript.messages.filter((m) => selectedIds.has(m.id))
  return buildCardData({
    title: activeTranscript.title,
    messages: chosen,
    meta: activeTranscript.meta
  })
}

function createMarkEl({ small = false, tone = 'card' } = {}) {
  const wrap = document.createElement('span')
  wrap.className = 'sc-mark' + (small ? ' small' : '') + (tone !== 'card' ? ` ${tone}` : '')
  wrap.setAttribute('aria-hidden', 'true')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${ORCA_LOGO_VIEWBOX_W} ${ORCA_LOGO_VIEWBOX_H}`)
  svg.setAttribute('width', small ? '17' : '26')
  svg.setAttribute('height', small ? '11' : '16.5')
  svg.setAttribute('fill', 'none')
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g')
  g.setAttribute('transform', `translate(${ORCA_LOGO_OFFSET_X},${ORCA_LOGO_OFFSET_Y})`)
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', ORCA_LOGO_PATH)
  path.setAttribute('fill', 'currentColor')
  g.appendChild(path)
  svg.appendChild(g)
  wrap.appendChild(svg)
  return wrap
}

function appendRichText(parent, text) {
  for (const run of parseInlineRuns(text)) {
    if (run.kind === 'bold') {
      const strong = document.createElement('strong')
      strong.textContent = run.text
      parent.appendChild(strong)
    } else if (run.kind === 'italic') {
      const em = document.createElement('em')
      em.textContent = run.text
      parent.appendChild(em)
    } else if (run.kind === 'code') {
      const code = document.createElement('code')
      code.className = 'sc-inline-code'
      if (run.bold) code.style.fontWeight = '700'
      code.textContent = run.text
      parent.appendChild(code)
    } else if (run.kind === 'link') {
      const span = document.createElement('span')
      span.className = 'sc-link'
      span.textContent = run.text
      parent.appendChild(span)
    } else {
      parent.appendChild(document.createTextNode(run.text))
    }
  }
}

function renderMarkdownDom(text) {
  const wrap = document.createElement('div')
  wrap.className = 'sc-blocks'
  const blocks = parseMarkdownBlocks(text)

  for (const block of blocks) {
    if (block.type === 'heading') {
      const el = document.createElement(`h${Math.min(4, Math.max(1, block.level))}`)
      el.className = `sc-heading lvl-${block.level}`
      appendRichText(el, block.text)
      wrap.appendChild(el)
    } else if (block.type === 'paragraph') {
      const p = document.createElement('p')
      p.className = 'sc-paragraph'
      appendRichText(p, block.text)
      wrap.appendChild(p)
    } else if (block.type === 'hr') {
      const hr = document.createElement('hr')
      hr.className = 'sc-hr'
      wrap.appendChild(hr)
    } else if (block.type === 'blockquote') {
      const bq = document.createElement('blockquote')
      bq.className = 'sc-blockquote'
      appendRichText(bq, block.text)
      wrap.appendChild(bq)
    } else if (block.type === 'bullets') {
      const ul = document.createElement('ul')
      ul.className = 'sc-bullets'
      for (const item of block.items) {
        const li = document.createElement('li')
        appendRichText(li, item)
        ul.appendChild(li)
      }
      wrap.appendChild(ul)
    } else if (block.type === 'ordered') {
      const ol = document.createElement('ol')
      ol.className = 'sc-ordered'
      if (block.start !== 1) ol.start = block.start
      for (const item of block.items) {
        const li = document.createElement('li')
        appendRichText(li, item)
        ol.appendChild(li)
      }
      wrap.appendChild(ol)
    } else if (block.type === 'table') {
      const tWrap = document.createElement('div')
      tWrap.className = 'sc-table-wrap'
      const table = document.createElement('table')
      table.className = 'sc-table'
      const thead = document.createElement('thead')
      const htr = document.createElement('tr')
      block.headers.forEach((cell, ci) => {
        const th = document.createElement('th')
        th.style.textAlign = block.align[ci] || 'left'
        appendRichText(th, cell)
        htr.appendChild(th)
      })
      thead.appendChild(htr)
      table.appendChild(thead)
      const tbody = document.createElement('tbody')
      for (const row of block.rows) {
        const tr = document.createElement('tr')
        row.forEach((cell, ci) => {
          const td = document.createElement('td')
          td.style.textAlign = block.align[ci] || 'left'
          appendRichText(td, cell)
          tr.appendChild(td)
        })
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      tWrap.appendChild(table)
      wrap.appendChild(tWrap)
    } else if (block.type === 'code') {
      const box = document.createElement('div')
      box.className = 'sc-code-block'
      if (block.lang) {
        const lang = document.createElement('span')
        lang.className = 'sc-code-lang'
        lang.textContent = block.lang
        box.appendChild(lang)
      }
      const pre = document.createElement('pre')
      pre.textContent = block.code
      box.appendChild(pre)
      wrap.appendChild(box)
    }
  }

  return wrap
}

function buildCardDom(cardData) {
  const layout = LAYOUT[state.preset]
  const matPx = state.backdrop === 'none' ? 0 : state.mat
  const hasLift = state.backdrop !== 'none' && matPx > 0

  const root = document.createElement('div')
  root.className = `share-card-root ${state.theme === 'light' ? 'light-scope' : 'dark-scope'}`
  if (state.backdrop !== 'none') {
    const meta = BACKDROP_META[state.backdrop]
    root.style.background = meta.css
    if (meta.backgroundSize) root.style.backgroundSize = meta.backgroundSize
    root.style.padding = `${matPx}px`
  }

  const card = document.createElement('div')
  card.className = 'sc-card' + (hasLift ? ' has-lift' : '')
  card.style.width = `${layout.width}px`
  card.style.borderRadius = `${layout.radiusPx}px`

  if (cardData.title) {
    const titleWrap = document.createElement('div')
    titleWrap.style.padding = `${layout.topPx}px ${layout.gutterPx}px 0`
    const titleEl = document.createElement('div')
    titleEl.className = 'sc-title'
    titleEl.style.fontSize = `${layout.titleSizePx}px`
    titleEl.textContent = cardData.title
    titleWrap.appendChild(titleEl)
    card.appendChild(titleWrap)
  }

  const body = document.createElement('div')
  body.style.padding = `${cardData.title ? layout.afterTitlePx : layout.topPx}px ${layout.gutterPx}px ${layout.bottomPx}px`

  if (cardData.messages.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'sc-paragraph'
    empty.style.color = 'var(--sc-muted)'
    empty.textContent =
      cardSourceMode === 'paste'
        ? 'Paste at least one message in the Paste tab to preview.'
        : 'Select at least one message turn to preview.'
    body.appendChild(empty)
  } else {
    cardData.messages.forEach((msg, index) => {
      const prev = index === 0 ? null : cardData.messages[index - 1]
      const turn = document.createElement('div')
      if (prev) {
        turn.style.marginTop = `${
          msg.role === 'assistant' && prev.role === 'user' ? layout.replyGapPx : layout.exchangeGapPx
        }px`
      }
      if (msg.role === 'user') {
        const prompt = document.createElement('div')
        prompt.className = 'sc-prompt'
        prompt.style.borderRadius = `${layout.promptRadiusPx}px`
        prompt.style.padding = `${layout.promptPadYPx}px ${layout.promptPadXPx}px`
        prompt.appendChild(renderMarkdownDom(msg.text))
        turn.appendChild(prompt)
      } else {
        turn.appendChild(renderMarkdownDom(msg.text))
      }
      body.appendChild(turn)
    })
  }
  card.appendChild(body)

  const caption = document.createElement('div')
  caption.className = 'sc-caption'
  caption.style.padding = `${layout.captionPadYPx}px ${layout.gutterPx}px`
  caption.appendChild(createMarkEl())

  const capBody = document.createElement('div')
  capBody.className = 'sc-caption-body'
  const capName = document.createElement('div')
  capName.className = 'sc-caption-name'
  capName.textContent = cardData.meta.name
  capBody.appendChild(capName)
  caption.appendChild(capBody)

  const capParams = document.createElement('div')
  capParams.className = 'sc-caption-params'
  const paramsLine = document.createElement('div')
  paramsLine.className = 'sc-caption-params-text'
  paramsLine.textContent = (cardData.meta.params || []).join(' · ')
  const dateLine = document.createElement('div')
  dateLine.className = 'sc-caption-sub'
  dateLine.textContent = cardData.meta.date
  capParams.append(paramsLine, dateLine)
  caption.appendChild(capParams)

  card.appendChild(caption)
  root.appendChild(card)

  return root
}

function fitPreview() {
  const cardEl = scalerEl.firstElementChild
  if (!cardEl) return
  scalerEl.style.transform = 'none'
  scalerEl.style.marginBottom = '0px'
  const naturalW = cardEl.offsetWidth
  const naturalH = cardEl.offsetHeight
  const availW = Math.max(200, stageEl.clientWidth - 20)
  const scale = naturalW > availW ? availW / naturalW : 1
  if (scale < 1) {
    scalerEl.style.transform = `scale(${scale})`
    scalerEl.style.marginBottom = `${Math.round(naturalH * (scale - 1))}px`
  }
}

// --- Full-Height Turn Picker Helpers ---

function stripMarkdownForPreview(text) {
  return String(text || '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, ' ')
    .replace(/```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function appendHighlightedText(container, text, query) {
  const cleanQuery = query.trim()
  if (!cleanQuery) {
    container.textContent = text
    return
  }
  const lowerText = text.toLowerCase()
  const lowerQuery = cleanQuery.toLowerCase()
  let cursor = 0
  let pos = lowerText.indexOf(lowerQuery, cursor)
  while (pos !== -1) {
    if (pos > cursor) {
      container.appendChild(document.createTextNode(text.slice(cursor, pos)))
    }
    const mark = document.createElement('mark')
    mark.className = 'search-hit'
    mark.textContent = text.slice(pos, pos + cleanQuery.length)
    container.appendChild(mark)
    cursor = pos + cleanQuery.length
    pos = lowerText.indexOf(lowerQuery, cursor)
  }
  if (cursor < text.length) {
    container.appendChild(document.createTextNode(text.slice(cursor)))
  }
}

function renderPickerTabs() {
  const total = activeTranscript.messages.length
  pickerTabSessionLabelEl.textContent = `Session (${total})`
  document.querySelectorAll('[data-picker-tab]').forEach((el) => {
    const active = el.getAttribute('data-picker-tab') === pickerTab
    el.classList.toggle('active', active)
    el.setAttribute('aria-selected', String(active))
  })
  pickerSessionPaneEl.hidden = pickerTab !== 'session'
  pickerPastePaneEl.hidden = pickerTab !== 'paste'
}

function renderExchangeList() {
  const msgs = activeTranscript.messages
  const allExchanges = groupMessagesIntoExchanges(msgs)
  const query = pickerQuery.trim()
  const lowerQ = query.toLowerCase()
  const userName = resolveUserLabel()
  const agentName = formatAgentName(activeTranscript.agent)

  if (document.activeElement !== turnSearchInputEl && turnSearchInputEl.value !== pickerQuery) {
    turnSearchInputEl.value = pickerQuery
  }
  turnSearchClearBtn.hidden = pickerQuery.length === 0
  pickerSortBtn.textContent = pickerSortNewest ? 'Newest' : 'Oldest'
  pickerSortBtn.classList.toggle('active', !pickerSortNewest)

  const pickedCount = msgs.filter((m) => selectedIds.has(m.id)).length
  pickerPickedBtn.textContent = pickedCount > 0 ? `Picked (${pickedCount})` : 'Picked'
  pickerPickedBtn.classList.toggle('active', pickerOnlyPicked)
  pickerPickedBtn.setAttribute('aria-pressed', String(pickerOnlyPicked))

  let visible = allExchanges.filter((ex) => {
    if (pickerOnlyPicked && !ex.items.some(({ msg }) => selectedIds.has(msg.id))) {
      return false
    }
    if (!lowerQ) return true
    return ex.items.some(({ msg }) => {
      const plain = stripMarkdownForPreview(msg.text).toLowerCase()
      return plain.includes(lowerQ) || msg.text.toLowerCase().includes(lowerQ)
    })
  })

  if (pickerSortNewest) {
    visible = [...visible].reverse()
  }

  if (query) {
    pickerMatchMetaEl.textContent = `${visible.length} match${visible.length === 1 ? '' : 'es'}`
  } else {
    pickerMatchMetaEl.textContent = `${visible.length} exchange${visible.length === 1 ? '' : 's'}`
  }

  const prevScrollTop = turnExchangeListEl.scrollTop
  turnExchangeListEl.replaceChildren()

  const createLimitedBanner = () => {
    const banner = document.createElement('div')
    banner.className = 'limited-banner'
    const text = document.createElement('div')
    text.className = 'limited-banner-text'
    text.textContent =
      'Orca CLI loads up to the latest 100 entries. Need an older message? Copy it in Orca chat and paste it here.'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn btn-secondary limited-banner-btn'
    btn.textContent = 'Paste older message →'
    btn.addEventListener('click', () => setPickerTab('paste'))
    banner.append(text, btn)
    return banner
  }

  if (activeTranscript.limited && !pickerSortNewest) {
    turnExchangeListEl.appendChild(createLimitedBanner())
  }

  if (visible.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'exchange-empty'
    if (query) {
      empty.textContent = `No messages matching "${query}".`
    } else if (pickerOnlyPicked) {
      empty.textContent = 'No turns picked yet.'
    } else {
      empty.textContent = 'No messages in this session.'
    }
    turnExchangeListEl.appendChild(empty)
  }

  for (const ex of visible) {
    const anySelected = ex.items.some(({ msg }) => selectedIds.has(msg.id))
    const card = document.createElement('div')
    card.className = 'exchange-card' + (anySelected ? ' selected' : '')

    const head = document.createElement('div')
    head.className = 'exchange-head'

    const headLeft = document.createElement('div')
    headLeft.className = 'exchange-head-left'
    const idxBadge = document.createElement('span')
    idxBadge.className = 'exchange-index'
    idxBadge.textContent = `#${ex.exchangeNumber}`

    const hasUser = ex.items.some(({ msg }) => msg.role === 'user')
    const hasAsst = ex.items.some(({ msg }) => msg.role === 'assistant')
    const speakers = document.createElement('span')
    speakers.className = 'exchange-speakers'
    speakers.textContent =
      hasUser && hasAsst ? `${userName} → ${agentName}` : hasUser ? userName : agentName
    headLeft.append(idxBadge, speakers)

    const shareBtn = document.createElement('button')
    shareBtn.type = 'button'
    shareBtn.className = 'exchange-share-btn'
    shareBtn.textContent = 'Share'
    shareBtn.title = 'Share this exchange and return to preview'
    shareBtn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      cardSourceMode = 'session'
      selectedIds = new Set(ex.items.map(({ msg }) => msg.id))
      activeTurnPreset = resolveActiveTurnPreset(msgs, selectedIds, null, turnUnit)
      lastToggledIndex = ex.items[0].idx
      setPickerOpen(false)
      render()
      setStatus(`Selected exchange #${ex.exchangeNumber} (${ex.items.length} turns)`)
    })

    head.append(headLeft, shareBtn)
    card.appendChild(head)

    const turnsWrap = document.createElement('div')
    turnsWrap.className = 'exchange-turns'

    for (const { msg, idx } of ex.items) {
      const checked = selectedIds.has(msg.id)
      const isExpanded = expandedTurnIds.has(msg.id)
      const plain = stripMarkdownForPreview(msg.text)

      const row = document.createElement('label')
      row.className = 'exchange-turn'

      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = checked
      cb.addEventListener('click', (event) => {
        cardSourceMode = 'session'
        if (event.shiftKey && lastToggledIndex >= 0 && lastToggledIndex !== idx) {
          const start = Math.min(lastToggledIndex, idx)
          const end = Math.max(lastToggledIndex, idx)
          const shouldSelect = cb.checked
          for (let k = start; k <= end; k += 1) {
            if (shouldSelect) selectedIds.add(msgs[k].id)
            else selectedIds.delete(msgs[k].id)
          }
          activeTurnPreset = resolveActiveTurnPreset(msgs, selectedIds, null, turnUnit)
          lastToggledIndex = idx
          render()
          return
        }
        if (cb.checked) selectedIds.add(msg.id)
        else selectedIds.delete(msg.id)
        activeTurnPreset = resolveActiveTurnPreset(msgs, selectedIds, null, turnUnit)
        lastToggledIndex = idx
        render()
      })

      const body = document.createElement('div')
      body.className = 'exchange-turn-body'

      const meta = document.createElement('div')
      meta.className = 'exchange-turn-meta'
      const role = document.createElement('span')
      role.className = `turn-role ${msg.role}`
      role.textContent = msg.role === 'user' ? userName : agentName
      meta.appendChild(role)

      if (plain.length > 140) {
        const expandBtn = document.createElement('button')
        expandBtn.type = 'button'
        expandBtn.className = 'turn-expand-btn'
        expandBtn.textContent = isExpanded ? 'Less' : 'More'
        expandBtn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (expandedTurnIds.has(msg.id)) expandedTurnIds.delete(msg.id)
          else expandedTurnIds.add(msg.id)
          renderExchangeList()
        })
        meta.appendChild(expandBtn)
      }

      const snippet = document.createElement('div')
      snippet.className = 'turn-snippet' + (isExpanded ? ' expanded' : '')
      appendHighlightedText(snippet, isExpanded ? msg.text : plain, query)

      body.append(meta, snippet)
      row.append(cb, body)
      turnsWrap.appendChild(row)
    }

    card.appendChild(turnsWrap)
    turnExchangeListEl.appendChild(card)
  }

  if (activeTranscript.limited && pickerSortNewest) {
    turnExchangeListEl.appendChild(createLimitedBanner())
  }
  turnExchangeListEl.scrollTop = prevScrollTop
}

function renderPasteTurns() {
  pasteAgentSelectEl.value = pasteAgent
  const userName = resolveUserLabel()
  const agentName = formatAgentName(pasteAgent)
  pasteTurnsListEl.replaceChildren()

  pasteTurns.forEach((turn, idx) => {
    const box = document.createElement('div')
    box.className = 'paste-turn-box'

    const head = document.createElement('div')
    head.className = 'paste-turn-head'

    const roleBtn = document.createElement('button')
    roleBtn.type = 'button'
    roleBtn.className = 'paste-role-btn'
    roleBtn.textContent = turn.role === 'user' ? userName : agentName
    roleBtn.title = 'Click to switch between Prompt and Reply'
    roleBtn.addEventListener('click', () => {
      turn.role = turn.role === 'user' ? 'assistant' : 'user'
      renderPasteTurns()
    })

    const roleHint = document.createElement('span')
    roleHint.className = 'paste-role-hint'
    roleHint.textContent = turn.role === 'user' ? 'Prompt (optional)' : 'Reply (Markdown)'

    head.append(roleBtn, roleHint)

    if (pasteTurns.length > 1) {
      const rmBtn = document.createElement('button')
      rmBtn.type = 'button'
      rmBtn.className = 'paste-remove-btn'
      rmBtn.textContent = '×'
      rmBtn.title = 'Remove turn'
      rmBtn.setAttribute('aria-label', 'Remove turn')
      rmBtn.addEventListener('click', () => {
        pasteTurns.splice(idx, 1)
        if (lastFocusedPasteId === turn.id) {
          lastFocusedPasteId = pasteTurns[pasteTurns.length - 1]?.id || ''
        }
        renderPasteTurns()
      })
      head.appendChild(rmBtn)
    }

    const ta = document.createElement('textarea')
    ta.className = 'paste-textarea'
    ta.value = turn.text
    ta.placeholder =
      turn.role === 'user'
        ? 'Paste user prompt (or leave blank for reply-only card)…'
        : 'Paste assistant reply (supports Markdown, tables & code)…'
    ta.addEventListener('focus', () => {
      lastFocusedPasteId = turn.id
    })
    ta.addEventListener('input', () => {
      turn.text = ta.value
      if (cardSourceMode === 'paste') {
        scalerEl.replaceChildren(buildCardDom(activeCardData()))
      }
    })

    box.append(head, ta)
    pasteTurnsListEl.appendChild(box)
  })
}

async function handlePasteFromClipboard() {
  if (!navigator.clipboard?.readText) {
    setStatus('Click inside a box and press ⌘V / Ctrl+V to paste.', '')
    return
  }
  try {
    const clip = (await navigator.clipboard.readText()).trim()
    if (!clip) {
      setStatus('Clipboard has no plain text.', '')
      return
    }
    let target =
      pasteTurns.find((t) => t.id === lastFocusedPasteId && !t.text.trim()) ||
      pasteTurns.find((t) => !t.text.trim()) ||
      pasteTurns.find((t) => t.id === lastFocusedPasteId) ||
      pasteTurns[pasteTurns.length - 1]
    if (!target) {
      target = { id: `paste-${pasteNextId++}`, role: 'assistant', text: '' }
      pasteTurns.push(target)
    }
    target.text = target.text.trim() ? `${target.text.trim()}\n\n${clip}` : clip
    renderPasteTurns()
    setStatus(`Pasted ${clip.length} chars from clipboard`, 'ok')
  } catch {
    setStatus('Clipboard read blocked — click inside a box and press ⌘V / Ctrl+V.', '')
  }
}

function applyTurnPreset(preset) {
  cardSourceMode = 'session'
  activeTurnPreset = preset
  selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, preset, turnUnit))
  render()
}

function applyTurnUnit(nextUnit, { persist = true, closePopover = true, announce = false } = {}) {
  turnUnit = normalizeTurnUnit(nextUnit)
  if (persist && window.orca?.storage?.set) {
    void window.orca.storage.set(TURN_UNIT_STORAGE_KEY, turnUnit).catch(() => {})
  }
  if (
    cardSourceMode === 'session' &&
    activeTurnPreset &&
    ['last1', 'last2', 'last4', 'all'].includes(activeTurnPreset)
  ) {
    selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, activeTurnPreset, turnUnit))
  }
  if (closePopover) {
    setOpenPopover(null)
  }
  render()
  if (announce && cardSourceMode === 'session' && activeTranscript.messages.length > 0) {
    const picked = activeTranscript.messages.filter((m) => selectedIds.has(m.id)).length
    const total = activeTranscript.messages.length
    const modeLabel = turnUnit === 'message' ? 'By message' : 'By exchange'
    setStatus(`Preset mode: ${modeLabel} · ${picked}/${total} msgs`, '')
  }
}

function renderTurnUnitControls() {
  const isMsg = turnUnit === 'message'
  turnUnitLabelEl.textContent = isMsg ? 'Msg' : 'Q&A'
  turnUnitPopoverBtn.classList.toggle('is-message', isMsg)
  turnUnitPopoverBtn.title = isMsg
    ? 'Preset mode: By message — individual messages (click to switch)'
    : 'Preset mode: By exchange — prompt + all assistant replies (click to switch)'
  pickLast1Btn.title = isMsg ? 'Select last 1 message' : 'Select last 1 exchange (Q&A)'
  pickLast2Btn.title = isMsg ? 'Select last 2 messages' : 'Select last 2 exchanges (Q&A)'
  pickLast4Btn.title = isMsg ? 'Select last 4 messages' : 'Select last 4 exchanges (Q&A)'
  pickAllBtn.title = 'Select all messages'
  document.querySelectorAll('[data-turn-unit]').forEach((el) => {
    const active = el.getAttribute('data-turn-unit') === turnUnit
    el.classList.toggle('active', active)
    el.setAttribute('aria-checked', String(active))
  })
}

function renderTurnHeaderAndChips() {
  const msgs = activeTranscript.messages
  const total = msgs.length
  const picked = msgs.filter((m) => selectedIds.has(m.id)).length
  renderTurnUnitControls()
  if (cardSourceMode === 'paste') {
    const pastedCount = nonEmptyPasteMessages().length
    turnCountLabelEl.textContent = `Pasted · ${pastedCount}`
    for (const btn of [pickLast1Btn, pickLast2Btn, pickLast4Btn, pickAllBtn]) {
      btn.classList.remove('active')
      btn.setAttribute('aria-pressed', 'false')
    }
  } else {
    turnCountLabelEl.textContent = `Turns ${picked}/${total}`
    const activePreset = resolveActiveTurnPreset(msgs, selectedIds, activeTurnPreset, turnUnit)
    const setChip = (btn, key) => {
      const active = activePreset === key
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
    setChip(pickLast1Btn, 'last1')
    setChip(pickLast2Btn, 'last2')
    setChip(pickLast4Btn, 'last4')
    setChip(pickAllBtn, 'all')
  }
  renderPickerTabs()
  if (pickerOpen && pickerTab === 'session') {
    renderExchangeList()
  }
}

function renderSwatches() {
  const activeMeta = BACKDROP_META[state.backdrop]
  activeBackdropDotEl.style.background = activeMeta.swatchCss || activeMeta.css
  activeBackdropDotEl.style.backgroundSize = activeMeta.swatchSize || ''
  backdropPopoverLabelEl.textContent = activeMeta.label
  backdropPopoverBtn.title = `Backdrop: ${activeMeta.label}`

  swatchesEl.replaceChildren()
  for (const id of CHAT_SHARE_BACKDROPS) {
    const meta = BACKDROP_META[id]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'swatch-tile' + (state.backdrop === id ? ' active' : '')
    btn.setAttribute('aria-pressed', String(state.backdrop === id))
    const chip = document.createElement('span')
    chip.className = 'swatch-chip'
    chip.style.background = meta.swatchCss || meta.css
    if (meta.swatchSize) chip.style.backgroundSize = meta.swatchSize
    const label = document.createElement('span')
    label.className = 'swatch-label'
    label.textContent = meta.label
    btn.append(chip, label)
    btn.addEventListener('click', () => {
      state = { ...state, backdrop: id }
      render()
    })
    swatchesEl.appendChild(btn)
  }
}

function formatEnvironmentLabel(env) {
  if (!env || env.id === 'local' || env.kind === 'local') {
    return 'Local'
  }
  return env.name || env.id
}

function resolveActiveEnvironmentLabel() {
  const match = environments.find((e) => e.id === activeEnvironment || e.name === activeEnvironment)
  if (match) return match.kind === 'local' ? 'Local' : match.name || match.id
  return activeEnvironment === 'local' ? 'Local' : activeEnvironment
}

let pendingEnvOptionsRender = false
let lastRenderedEnvSig = ''

function renderEnvironmentOptions({ force = false } = {}) {
  if (!force && Date.now() < selectInteractingUntil) {
    pendingEnvOptionsRender = true
    return
  }
  pendingEnvOptionsRender = false

  if (environments.length === 0 && initialSyncPending) {
    const sig = '__detecting__'
    if (force || sig !== lastRenderedEnvSig) {
      envSelectEl.replaceChildren()
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = 'Detecting…'
      opt.disabled = true
      envSelectEl.appendChild(opt)
      lastRenderedEnvSig = sig
    }
    envSelectEl.value = ''
    return
  }

  const list =
    environments.length > 0
      ? environments
      : [{ id: 'local', name: 'local', kind: 'local', platform: null, endpoint: null, lastUsedAt: 0 }]

  const items = []
  let foundActive = false
  for (const env of list) {
    const countNote =
      typeof env.sessionCount === 'number'
        ? env.sessionCount === 0
          ? ' · No active sessions'
          : ` · ${env.sessionCount} session${env.sessionCount === 1 ? '' : 's'}`
        : ''
    let title = ''
    if (env.kind === 'local') {
      const hostPart = env.name && env.name !== 'local' ? ` (${env.name})` : ''
      title = `Local${hostPart}${countNote}`
    } else if (env.kind === 'paired') {
      title = `Server: ${env.name || env.id}${env.platform ? ` (${env.platform})` : ''}${countNote}`
    }
    if (env.id === activeEnvironment || (activeEnvironment !== 'local' && env.name === activeEnvironment)) {
      foundActive = true
    }
    items.push({ value: env.id, label: formatEnvironmentLabel(env), title })
  }

  if (!foundActive && activeEnvironment) {
    items.push({ value: activeEnvironment, label: activeEnvironment, title: activeEnvironment })
  }
  items.push({ value: CUSTOM_ENV_OPTION, label: 'Custom…', title: 'Enter a custom environment selector' })

  const sig = items.map((i) => `${i.value}\0${i.label}\0${i.title}`).join('\n')
  if (force || sig !== lastRenderedEnvSig) {
    envSelectEl.replaceChildren()
    for (const item of items) {
      const opt = document.createElement('option')
      opt.value = item.value
      opt.textContent = item.label
      if (item.title) opt.title = item.title
      envSelectEl.appendChild(opt)
    }
    lastRenderedEnvSig = sig
  }

  const matchByName = list.find((e) => e.name === activeEnvironment && e.id !== activeEnvironment)
  const targetVal = matchByName ? matchByName.id : activeEnvironment
  if (envSelectEl.value !== targetVal) {
    envSelectEl.value = targetVal
  }
}

function applyClipboardTooltip() {
  if (!clipboardInfo) return
  if (clipboardInfo.available && clipboardInfo.tool) {
    copyBtn.title = `Copy PNG via ${clipboardInfo.tool}`
  } else {
    copyBtn.title = 'Clipboard tool unavailable — falls back to saving PNG'
  }
}

function baseSessionLabel(s) {
  if (s.workspace && s.workspace !== s.title) {
    return `${s.workspace} / ${s.title}`
  }
  return s.title
}

function resolveDefaultCardTitle(metaInfo) {
  if (!metaInfo) return 'Orca Conversation'
  const title = (metaInfo.title || '').trim()
  const ws = (metaInfo.workspace || '').trim()
  if (title.toLowerCase() === 'home chat' && ws) {
    return `${ws} · Home Chat`
  }
  return title || ws || 'Orca Conversation'
}

let pendingSessionOptionsRender = false
let lastRenderedSessionSig = ''

function renderSessionOptions({ force = false } = {}) {
  if (!force && Date.now() < selectInteractingUntil) {
    pendingSessionOptionsRender = true
    return
  }
  pendingSessionOptionsRender = false

  if (sessions.length === 0 && initialSyncPending) {
    const sig = '__loading__'
    if (force || sig !== lastRenderedSessionSig) {
      sessionSelectEl.replaceChildren()
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = 'Finding latest session…'
      opt.disabled = true
      sessionSelectEl.appendChild(opt)
      lastRenderedSessionSig = sig
    }
    sessionSelectEl.value = ''
    return
  }

  const baseCounts = new Map()
  for (const s of sessions) {
    const lbl = baseSessionLabel(s)
    baseCounts.set(lbl, (baseCounts.get(lbl) || 0) + 1)
  }
  const agentCounts = new Map()
  for (const s of sessions) {
    const key = `${baseSessionLabel(s)}::${formatAgentName(s.agent)}`
    agentCounts.set(key, (agentCounts.get(key) || 0) + 1)
  }

  const items = []
  for (const s of sessions) {
    const base = baseSessionLabel(s)
    let label = base
    if ((baseCounts.get(base) || 0) > 1) {
      const agentName = formatAgentName(s.agent)
      const withAgent = `${base} · ${agentName}`
      if ((agentCounts.get(`${base}::${agentName}`) || 0) > 1) {
        const hint = (s.preview || '').slice(0, 16)
        label = hint ? `${withAgent} (${hint}…)` : `${withAgent} #${s.id.slice(0, 4)}`
      } else {
        label = withAgent
      }
    }
    items.push({
      value: s.id,
      label,
      title: `${label} · ${formatAgentName(s.agent)}`
    })
  }
  items.push({
    value: DEMO_SESSION_ID,
    label: 'Sample · Markdown showcase',
    title: 'Sample · Markdown showcase'
  })

  const sig = items.map((i) => `${i.value}\0${i.label}`).join('\n')
  if (force || sig !== lastRenderedSessionSig) {
    sessionSelectEl.replaceChildren()
    for (const item of items) {
      const opt = document.createElement('option')
      opt.value = item.value
      opt.textContent = item.label
      opt.title = item.title
      sessionSelectEl.appendChild(opt)
    }
    lastRenderedSessionSig = sig
  }
  if (sessionSelectEl.value !== activeSessionId) {
    sessionSelectEl.value = activeSessionId
  }
}

function render() {
  const layout = LAYOUT[state.preset]
  const effectiveMat = state.backdrop === 'none' ? 0 : state.mat
  presetMetaEl.textContent = `${layout.width}px · ${dpr}x`
  matSlider.value = String(state.mat)
  matSlider.disabled = state.backdrop === 'none'
  matValueEl.textContent = `Mat ${effectiveMat}`
  matPopoverValueEl.textContent = `${effectiveMat}px`
  matPopoverNoteEl.hidden = state.backdrop !== 'none'

  const currentTitle = cardSourceMode === 'paste' ? pastedCardTitle : activeTranscript.title
  if (document.activeElement !== titleInputEl && titleInputEl.value !== currentTitle) {
    titleInputEl.value = currentTitle
  }
  if (document.activeElement !== userLabelInputEl) {
    userLabelInputEl.value = customUserLabel
  }
  userLabelInputEl.placeholder = detectedUsername ? `Default: ${detectedUsername}` : 'Your name'
  if (filenameTemplateInputEl.value !== filenameTemplate) {
    filenameTemplateInputEl.value = filenameTemplate
  }

  document.querySelectorAll('[data-preset]').forEach((el) => {
    const active = el.getAttribute('data-preset') === state.preset
    el.classList.toggle('active', active)
    el.setAttribute('aria-pressed', String(active))
  })
  document.querySelectorAll('[data-theme]').forEach((el) => {
    const active = el.getAttribute('data-theme') === state.theme
    el.classList.toggle('active', active)
    el.setAttribute('aria-pressed', String(active))
  })
  document.querySelectorAll('[data-dpr]').forEach((el) => {
    const active = Number(el.getAttribute('data-dpr')) === dpr
    el.classList.toggle('active', active)
    el.setAttribute('aria-pressed', String(active))
  })

  renderTurnHeaderAndChips()
  renderSwatches()
  updateSaveInfoNote()
  if (initialSyncPending && sessions.length === 0 && cardSourceMode !== 'paste') {
    const loadingEl = document.createElement('div')
    loadingEl.className = 'preview-loading'
    loadingEl.textContent = 'Finding latest live session…'
    scalerEl.replaceChildren(loadingEl)
    scalerEl.style.transform = 'none'
    scalerEl.style.marginBottom = '0px'
    return
  }
  scalerEl.replaceChildren(buildCardDom(activeCardData()))
  fitPreview()
}

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

function resolveFilename() {
  const rawTpl = (filenameTemplate || '').trim() || DEFAULT_FILENAME_TEMPLATE
  const cardData = activeCardData()
  const dateStr = cardData.meta?.date || new Date().toISOString().slice(0, 10)
  const titleSlug = sanitizeSlug(cardData.title) || 'card'
  const expanded = rawTpl
    .replace(/\{preset\}/g, state.preset)
    .replace(/\{theme\}/g, state.theme)
    .replace(/\{backdrop\}/g, state.backdrop)
    .replace(/\{date\}/g, dateStr)
    .replace(/\{title\}/g, titleSlug)
  const cleaned = expanded
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 112)
  const base = cleaned || `orca-share-card-${state.preset}-${state.theme}-${state.backdrop}`
  return base.toLowerCase().endsWith('.png') ? base : `${base}.png`
}

function dataUrlToUint8Array(dataUrl) {
  const base64 = dataUrl.split(',')[1] || ''
  const bin = atob(base64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

function triggerBrowserDownload(dataUrl, filename) {
  const a = document.createElement('a')
  a.href = dataUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function uploadChunked(action, dataUrl, filename) {
  const chunks = []
  for (let i = 0; i < dataUrl.length; i += CHUNK_CHAR_SIZE) {
    chunks.push(dataUrl.slice(i, i + CHUNK_CHAR_SIZE))
  }
  const beginPayload = { action, totalChunks: chunks.length }
  if (filename) beginPayload.filename = filename
  const { uploadId } = await window.orca.plugin.request('share.uploadBegin', beginPayload)
  for (let i = 0; i < chunks.length; i += 1) {
    await window.orca.plugin.request('share.uploadChunk', {
      uploadId,
      index: i,
      data: chunks[i]
    })
  }
  const res = await window.orca.plugin.request('share.uploadCommit', { uploadId })
  return { ...res, chunked: true, chunkCount: chunks.length }
}

async function sendPngToWorker(action, dataUrl, filename) {
  if (dataUrl.length <= SINGLE_SHOT_CHAR_LIMIT) {
    try {
      if (action === 'copy') {
        const payload = { dataUrl }
        if (filename) payload.filename = filename
        const res = await window.orca.plugin.request('share.copyPng', payload)
        return { ...res, chunked: false }
      }
      const payload = { dataUrl }
      if (filename) payload.filename = filename
      const res = await window.orca.plugin.request('share.savePng', payload)
      return { ...res, chunked: false }
    } catch (err) {
      if (err?.code !== 'too_large') throw err
    }
  }
  return await uploadChunked(action, dataUrl, filename)
}

async function handleCopyImage() {
  const cardData = activeCardData()
  if (cardData.messages.length === 0) {
    setStatus('Select or paste at least one turn first.', 'error')
    return
  }
  setOpenPopover(null)
  copyBtn.disabled = true
  setStatus('Copying PNG…')
  try {
    const exported = exportShareCardPngDataUrl(state, cardData, dpr)
    const filename = resolveFilename()
    if (window.orca?.plugin?.request) {
      const res = await sendPngToWorker('copy', exported.dataUrl, filename)
      if (res.fallback) {
        lastSavedNote = `Last saved: ${res.path}`
        updateSaveInfoNote()
        setStatus(`Clipboard unavailable — saved ${exported.width}×${exported.height}`, 'ok')
      } else {
        setStatus(`Copied ${exported.width}×${exported.height} via ${res.tool}`, 'ok')
      }
    } else if (navigator.clipboard?.write && window.ClipboardItem) {
      const bytes = dataUrlToUint8Array(exported.dataUrl)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
      setStatus(`Copied ${exported.width}×${exported.height} PNG`, 'ok')
    } else {
      setStatus('Clipboard API unavailable in standalone preview.', 'error')
    }
  } catch (err) {
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Copy failed: ${msg}`, 'error')
  } finally {
    copyBtn.disabled = false
  }
}

async function handleSaveAs() {
  const cardData = activeCardData()
  if (cardData.messages.length === 0) {
    setStatus('Select or paste at least one turn first.', 'error')
    return
  }
  setOpenPopover(null)
  saveAsBtn.disabled = true
  try {
    const exported = exportShareCardPngDataUrl(state, cardData, dpr)
    const filename = resolveFilename()
    if (window.orca?.files?.saveAs) {
      const bytes = dataUrlToUint8Array(exported.dataUrl)
      const res = await window.orca.files.saveAs({
        suggestedName: filename,
        mimeType: 'image/png',
        data: bytes.buffer
      })
      if (res.status === 'saved') {
        lastSavedNote = `Last saved: ${filename}`
        updateSaveInfoNote()
        setStatus(`Saved ${exported.width}×${exported.height}`, 'ok')
      } else {
        setStatus('Save cancelled', '')
      }
    } else if (window.orca?.plugin?.request) {
      const res = await sendPngToWorker('save', exported.dataUrl, filename)
      lastSavedNote = `Last saved: ${res.path}`
      updateSaveInfoNote()
      setStatus(`Saved ${exported.width}×${exported.height}`, 'ok')
    } else {
      triggerBrowserDownload(exported.dataUrl, filename)
      lastSavedNote = `Last saved: ${filename}`
      updateSaveInfoNote()
      setStatus(`Downloaded ${filename}`, 'ok')
    }
  } catch (err) {
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Save As failed: ${msg}`, 'error')
  } finally {
    saveAsBtn.disabled = false
  }
}

function applyStatusInfo(status) {
  if (!status) return
  if (status.outputDir) {
    fallbackOutputDir = status.outputDir
    updateSaveInfoNote()
  }
  if (typeof status.username === 'string' && status.username.trim()) {
    detectedUsername = status.username.trim()
  }
  if (status.clipboard) {
    clipboardInfo = status.clipboard
    applyClipboardTooltip()
  }
}

let sessionsOwnerEnv = 'local'

function cacheEnvKey(env) {
  const raw = String(env || 'local').trim() || 'local'
  if (raw === 'local') return 'local'
  const match = environments.find(
    (e) =>
      e.id === raw ||
      e.name === raw ||
      e.runtimeId === raw ||
      e.installationId === raw ||
      e.pairedDeviceId === raw
  )
  return match ? match.id : raw
}

function panelTranscriptKey(env, sessionId) {
  return `${cacheEnvKey(env)}::${String(sessionId || '').trim()}`
}

function getPanelTranscriptCache(env, sessionId) {
  return panelTranscriptCache.get(panelTranscriptKey(env, sessionId)) || null
}

function setPanelTranscriptCache(env, sessionId, transcript) {
  if (!sessionId || !transcript) return
  const key = panelTranscriptKey(env, sessionId)
  if (panelTranscriptCache.has(key)) panelTranscriptCache.delete(key)
  panelTranscriptCache.set(key, { transcript, cachedAt: Date.now() })
  while (panelTranscriptCache.size > PANEL_MAX_TRANSCRIPT_CACHE) {
    const oldest = panelTranscriptCache.keys().next().value
    if (oldest === undefined) break
    panelTranscriptCache.delete(oldest)
  }
}

function setPanelSessionsCache(env, list) {
  if (!Array.isArray(list)) return
  panelSessionsCache.set(cacheEnvKey(env), { sessions: list, cachedAt: Date.now() })
}

function getPanelSessionsCache(env) {
  return panelSessionsCache.get(cacheEnvKey(env)) || null
}

function transcriptsDifferClient(a, b) {
  if (!a || !b) return true
  const msgsA = Array.isArray(a.messages) ? a.messages : []
  const msgsB = Array.isArray(b.messages) ? b.messages : []
  if (msgsA.length !== msgsB.length || (a.toolCount || 0) !== (b.toolCount || 0) || a.state !== b.state) {
    return true
  }
  const lastA = msgsA[msgsA.length - 1]
  const lastB = msgsB[msgsB.length - 1]
  if (!lastA && !lastB) return false
  if (!lastA || !lastB) return true
  return lastA.id !== lastB.id || lastA.text !== lastB.text
}

function isTransientWorkerError(errOrCode, fallbackMsg = '') {
  const code =
    typeof errOrCode === 'string'
      ? errOrCode.trim().toLowerCase()
      : typeof errOrCode?.code === 'string'
        ? errOrCode.code.trim().toLowerCase()
        : ''
  if (code && WORKER_TRANSIENT_CODES.has(code)) return true
  if (
    code === 'invalid_params' ||
    code === 'invalid_argument' ||
    code === 'not_found' ||
    code === 'not_permitted' ||
    code === 'capability_denied'
  ) {
    return false
  }
  const msg =
    typeof errOrCode === 'string'
      ? fallbackMsg
      : errOrCode?.message || fallbackMsg || ''
  return Boolean(msg && WORKER_TRANSIENT_RE.test(msg))
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clearAutoRetryTimer() {
  if (autoRetryTimer) {
    clearTimeout(autoRetryTimer)
    autoRetryTimer = null
  }
}

function clearWorkspaceSyncTimer() {
  if (workspaceSyncTimer) {
    clearTimeout(workspaceSyncTimer)
    workspaceSyncTimer = null
  }
}

function scheduleAutoRetry(fn, delayMs, expectedGen) {
  clearAutoRetryTimer()
  autoRetryTimer = setTimeout(() => {
    autoRetryTimer = null
    if (loadGeneration !== expectedGen) return
    fn()
  }, delayMs)
}

async function requestWorkerWithRetry(
  name,
  input,
  { timeoutMs = WORKER_REQUEST_TIMEOUT_MS, maxAttempts = 2, isStale } = {}
) {
  let lastErr = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isStale?.()) {
      const aborted = new Error('Stale request')
      aborted.code = 'stale'
      throw aborted
    }
    try {
      return await window.orca.plugin.request(name, input, { timeoutMs })
    } catch (err) {
      lastErr = err
      if (attempt < maxAttempts && !isStale?.() && isTransientWorkerError(err)) {
        await waitMs(350 * 2 ** (attempt - 1))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

function buildCompactSnapshotTranscript(transcript) {
  if (!transcript || !Array.isArray(transcript.messages)) return null
  const tail = transcript.messages.slice(-12).map((m) => ({
    id: String(m.id || ''),
    index: typeof m.index === 'number' ? m.index : 0,
    role: m.role === 'user' ? 'user' : 'assistant',
    text: String(m.text || '').slice(0, 3000)
  }))
  return {
    sessionId: transcript.sessionId || activeSessionId,
    environment: activeEnvironment,
    agent: transcript.agent || activeTranscript.agent || 'agent',
    kind: transcript.kind === 'terminal' ? 'terminal' : 'chat',
    state: transcript.state ?? null,
    messages: tail,
    toolCount: transcript.toolCount || 0,
    limited: transcript.limited === true
  }
}

function scheduleSnapshotSave() {
  if (!window.orca?.storage?.set) return
  if (activeSessionId === DEMO_SESSION_ID || sessions.length === 0) return
  if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer)
  snapshotSaveTimer = setTimeout(() => {
    snapshotSaveTimer = null
    const cached = getPanelTranscriptCache(activeEnvironment, activeSessionId)
    const snapshot = {
      savedAt: Date.now(),
      environments: environments.slice(0, 20),
      activeEnvironment,
      sessions: sessions.slice(0, 40),
      activeSessionId,
      transcript: buildCompactSnapshotTranscript(cached?.transcript || null)
    }
    try {
      if (JSON.stringify(snapshot).length > 48_000) {
        snapshot.transcript = null
      }
      void window.orca.storage.set(SNAPSHOT_STORAGE_KEY, snapshot).catch(() => {})
    } catch {
      // storage snapshot is best-effort
    }
  }, 300)
}

async function hydrateSnapshotOnStartup() {
  if (!window.orca?.storage?.get) return
  try {
    const snap = await window.orca.storage.get(SNAPSHOT_STORAGE_KEY)
    if (!snap || typeof snap !== 'object') return
    if (hasLiveSyncResult || activeSessionId !== DEMO_SESSION_ID || sessions.length > 0) return
    if (
      !Array.isArray(snap.sessions) ||
      snap.sessions.length === 0 ||
      typeof snap.activeSessionId !== 'string' ||
      snap.activeSessionId === DEMO_SESSION_ID ||
      !snap.sessions.some((s) => s.id === snap.activeSessionId)
    ) {
      return
    }
    initialSyncPending = false
    if (Array.isArray(snap.environments) && snap.environments.length > 0) {
      environments = snap.environments
    }
    if (typeof snap.activeEnvironment === 'string' && snap.activeEnvironment.trim()) {
      activeEnvironment = snap.activeEnvironment.trim()
    }
    renderEnvironmentOptions()
    sessions = snap.sessions
    sessionsOwnerEnv = cacheEnvKey(activeEnvironment)
    setPanelSessionsCache(activeEnvironment, sessions)
    activeSessionId = snap.activeSessionId
    if (snap.transcript && Array.isArray(snap.transcript.messages)) {
      setPanelTranscriptCache(activeEnvironment, activeSessionId, snap.transcript)
      applyTranscriptData(activeSessionId, snap.transcript, { preserveSelection: false })
    }
    renderSessionOptions()
    render()
  } catch {
    // snapshot hydration is best-effort
  }
}

function applyTranscriptData(sessionId, transcript, { preserveSelection = false } = {}) {
  const prevSessionId = activeSessionId
  activeSessionId = sessionId
  sessionSelectEl.value = sessionId
  const metaInfo = sessions.find((s) => s.id === sessionId)
  const envLabel = resolveActiveEnvironmentLabel()
  const msgs = Array.isArray(transcript?.messages) ? transcript.messages : []
  const agentId = transcript?.agent || metaInfo?.agent || 'agent'

  const prevSelected = preserveSelection && prevSessionId === sessionId ? new Set(selectedIds) : null
  const prevMsgIds = new Set(activeTranscript.messages.map((m) => m.id))
  const wasSelectingTail =
    prevSelected &&
    activeTranscript.messages.length > 0 &&
    prevSelected.has(activeTranscript.messages[activeTranscript.messages.length - 1].id)

  activeTranscript = {
    title: resolveDefaultCardTitle(metaInfo),
    agent: agentId,
    messages: msgs,
    limited: transcript?.limited === true,
    toolCount: transcript?.toolCount || 0,
    meta: {
      name: `${metaInfo?.workspace || 'Orca'} · ${formatAgentName(agentId)}`,
      params: [
        activeEnvironment === 'local' ? '' : envLabel,
        transcript?.kind === 'chat' ? 'Chat' : 'Terminal',
        `${msgs.length} msgs`
      ].filter(Boolean),
      date: new Date(metaInfo?.updatedAt || Date.now()).toISOString().slice(0, 10)
    }
  }

  if (prevSelected && prevSelected.size > 0) {
    if (
      activeTurnPreset === 'last1' ||
      activeTurnPreset === 'last2' ||
      activeTurnPreset === 'last4' ||
      activeTurnPreset === 'all'
    ) {
      selectedIds = new Set(selectTurnPresetIds(msgs, activeTurnPreset, turnUnit))
    } else {
      const kept = msgs.filter((m) => prevSelected.has(m.id)).map((m) => m.id)
      if (wasSelectingTail) {
        // Include newly arrived tail messages when user was following the tail
        for (const m of msgs) {
          if (!prevMsgIds.has(m.id)) kept.push(m.id)
        }
      }
      if (kept.length > 0) {
        selectedIds = new Set(kept)
      } else {
        activeTurnPreset = 'last1'
        selectedIds = new Set(selectTurnPresetIds(msgs, 'last1', turnUnit))
      }
    }
  } else {
    activeTurnPreset = 'last1'
    selectedIds = new Set(selectTurnPresetIds(msgs, 'last1', turnUnit))
    expandedTurnIds.clear()
    lastToggledIndex = -1
  }
}

async function syncActive({
  environment,
  force = false,
  followActive = true,
  silent = false,
  preferredSessionId,
  retryCount = 0
} = {}) {
  if (!window.orca?.plugin?.request) return
  clearAutoRetryTimer()
  const gen = ++loadGeneration
  refreshSessionsBtn.disabled = true
  if (!silent) {
    const label = environment ? (environments.find((e) => e.id === environment)?.name || environment) : ''
    setStatus(label ? `Loading ${label}…` : 'Syncing active session…')
  }
  try {
    const payload = { force: Boolean(force), followActive: Boolean(followActive) }
    if (environment !== undefined) payload.environment = environment
    if (typeof preferredSessionId === 'string' && preferredSessionId.trim()) {
      payload.preferredSessionId = preferredSessionId.trim()
    }
    const res = await requestWorkerWithRetry('share.syncActive', payload, {
      timeoutMs: WORKER_REQUEST_TIMEOUT_MS,
      maxAttempts: 2,
      isStale: () => gen !== loadGeneration || (followActive && !autoFollow)
    })
    if (gen !== loadGeneration) return
    if (followActive && !autoFollow) return

    hasLiveSyncResult = true
    initialSyncPending = false
    applyStatusInfo(res?.status)
    if (Array.isArray(res?.environments) && res.environments.length > 0) {
      environments = res.environments
    }
    if (typeof res?.activeEnvironment === 'string' && res.activeEnvironment.trim()) {
      activeEnvironment = res.activeEnvironment.trim()
    }
    renderEnvironmentOptions()

    const envKey = cacheEnvKey(activeEnvironment)
    const incomingSessions = Array.isArray(res?.sessions) ? res.sessions : []
    const envLabel = resolveActiveEnvironmentLabel()

    if (res?.error) {
      if (incomingSessions.length > 0) {
        sessions = incomingSessions
        sessionsOwnerEnv = envKey
        setPanelSessionsCache(activeEnvironment, sessions)
        if (res.activeSessionId && res.transcript) {
          setPanelTranscriptCache(activeEnvironment, res.activeSessionId, res.transcript)
          const sameSession = res.activeSessionId === activeSessionId
          if (cardSourceMode !== 'paste' || !silent) cardSourceMode = 'session'
          applyTranscriptData(res.activeSessionId, res.transcript, { preserveSelection: sameSession })
        }
        renderSessionOptions()
        render()
      } else if (sessionsOwnerEnv !== envKey) {
        const cachedForEnv = getPanelSessionsCache(activeEnvironment)
        sessions = cachedForEnv ? cachedForEnv.sessions : []
        sessionsOwnerEnv = envKey
        renderSessionOptions()
        render()
      } else {
        // Keep existing sessions dropdown intact on transient error for the same machine
        renderSessionOptions()
      }

      if (isTransientWorkerError(res.errorCode || '', res.error) && retryCount < 3) {
        const delayMs = [1500, 3000, 5000][retryCount] || 5000
        if (!silent || sessions.length === 0) {
          setStatus(`Reconnecting to ${envLabel}…`, '')
        }
        scheduleAutoRetry(
          () =>
            void syncActive({
              environment: followActive ? undefined : activeEnvironment,
              force: true,
              followActive,
              silent: true,
              preferredSessionId,
              retryCount: retryCount + 1
            }),
          delayMs,
          gen
        )
        return
      }

      if (res.errorCode === 'remote_runtime_unavailable') {
        setStatus(`Server "${envLabel}" unreachable — check pairing or switch to Local.`, 'error')
      } else {
        setStatus(`Sessions error (${envLabel}): ${res.error}`, 'error')
      }
      render()
      return
    }

    sessions = incomingSessions
    sessionsOwnerEnv = envKey
    if (sessions.length > 0) {
      setPanelSessionsCache(activeEnvironment, sessions)
    }

    if (res?.activeSessionId && res?.transcript) {
      setPanelTranscriptCache(activeEnvironment, res.activeSessionId, res.transcript)
      const sameSession = res.activeSessionId === activeSessionId
      if (cardSourceMode !== 'paste' || !silent) {
        cardSourceMode = 'session'
      }
      applyTranscriptData(res.activeSessionId, res.transcript, { preserveSelection: sameSession })
      renderSessionOptions()
      render()
      scheduleSnapshotSave()
      const msgsLen = activeTranscript.messages.length
      const suffix = res.fromCache ? ' · cached' : ''
      setStatus(`${envLabel} · ${msgsLen} msgs${suffix}`, '')
    } else if (res?.activeSessionId) {
      // Session list succeeded, but transcript read missed transiently: load via cache + automatic retry
      renderSessionOptions()
      render()
      void loadSelectedSession(res.activeSessionId, { force: false, silent })
    } else if (sessions.length === 0) {
      activeSessionId = DEMO_SESSION_ID
      if (cardSourceMode !== 'paste') {
        activeTranscript = {
          title: MOCK_CARD.title,
          agent: MOCK_CARD.agent || 'antigravity',
          messages: MOCK_CARD.messages.map((m) => ({ ...m })),
          meta: MOCK_CARD.meta,
          limited: false,
          toolCount: 0
        }
        activeTurnPreset = 'last1'
        selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, 'last1', turnUnit))
        expandedTurnIds.clear()
        lastToggledIndex = -1
      }
      renderSessionOptions()
      render()
      const firstPaired = environments.find((e) => e.kind === 'paired')
      if (activeEnvironment === 'local' && firstPaired) {
        setStatus(`No local sessions — switch machine to ${firstPaired.name || firstPaired.id}.`, '')
      } else {
        setStatus(`No active sessions on ${envLabel}.`, '')
      }
    } else {
      renderSessionOptions()
      render()
      setStatus(`${sessions.length} sessions · ${envLabel}`, '')
    }
  } catch (err) {
    if (gen !== loadGeneration || err?.code === 'stale') return
    if (followActive && !autoFollow) return
    initialSyncPending = false
    renderEnvironmentOptions()
    renderSessionOptions()
    const envLabel = resolveActiveEnvironmentLabel()
    if (isTransientWorkerError(err) && retryCount < 3) {
      const delayMs = [1500, 3000, 5000][retryCount] || 5000
      if (!silent || sessions.length === 0) {
        setStatus(`Reconnecting to ${envLabel}…`, '')
      }
      scheduleAutoRetry(
        () =>
          void syncActive({
            environment: followActive ? undefined : activeEnvironment,
            force: true,
            followActive,
            silent: true,
            preferredSessionId,
            retryCount: retryCount + 1
          }),
        delayMs,
        gen
      )
      return
    }
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Sync failed: ${msg}`, 'error')
  } finally {
    if (gen === loadGeneration) {
      refreshSessionsBtn.disabled = false
    }
  }
}

async function applySelectedEnvironment(env) {
  const next = String(env || '').trim() || 'local'
  clearAutoRetryTimer()
  clearWorkspaceSyncTimer()
  const gen = ++loadGeneration
  activeEnvironment = next
  setAutoFollow(false)
  setOpenPopover(null)
  renderEnvironmentOptions()

  // Instant UI switch when this machine's sessions are already cached locally
  const cachedSessions = getPanelSessionsCache(next)
  if (cachedSessions && cachedSessions.sessions.length > 0) {
    sessions = cachedSessions.sessions
    sessionsOwnerEnv = cacheEnvKey(next)
    const firstSid = sessions[0].id
    const cachedTrans = getPanelTranscriptCache(next, firstSid)
    if (cachedTrans) {
      cardSourceMode = 'session'
      applyTranscriptData(firstSid, cachedTrans.transcript, { preserveSelection: false })
    }
    renderSessionOptions()
    render()
  }

  if (window.orca?.plugin?.request) {
    try {
      await requestWorkerWithRetry('share.setEnvironment', { environment: next }, {
        timeoutMs: 10_000,
        maxAttempts: 2,
        isStale: () => gen !== loadGeneration
      })
    } catch (err) {
      if (gen !== loadGeneration || err?.code === 'stale') return
      const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
      setStatus(`Failed to save environment: ${msg}`, 'error')
      return
    }
  }
  if (gen !== loadGeneration) return
  await syncActive({ environment: next, force: false, followActive: false })
}

async function loadSelectedSession(
  sessionId,
  { force = false, silent = false, preserveSelection = false, retryCount = 0 } = {}
) {
  clearAutoRetryTimer()
  clearWorkspaceSyncTimer()
  const gen = ++loadGeneration
  const targetEnv = activeEnvironment
  const targetEnvKey = cacheEnvKey(targetEnv)
  cardSourceMode = 'session'
  activeSessionId = sessionId
  sessionSelectEl.value = sessionId

  if (sessionId === DEMO_SESSION_ID) {
    activeTranscript = {
      title: MOCK_CARD.title,
      agent: MOCK_CARD.agent || 'antigravity',
      messages: MOCK_CARD.messages.map((m) => ({ ...m })),
      meta: MOCK_CARD.meta,
      limited: false,
      toolCount: 0
    }
    activeTurnPreset = 'last1'
    selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, 'last1', turnUnit))
    expandedTurnIds.clear()
    lastToggledIndex = -1
    render()
    return
  }

  if (!window.orca?.plugin?.request) return
  const envLabel = resolveActiveEnvironmentLabel()
  const cached = getPanelTranscriptCache(targetEnv, sessionId)

  // Instant switch: render cached transcript immediately, then revalidate silently if past fresh window
  if (cached && !force) {
    applyTranscriptData(sessionId, cached.transcript, { preserveSelection })
    render()
    scheduleSnapshotSave()
    const age = Date.now() - cached.cachedAt
    setStatus(`${activeTranscript.messages.length} msgs · ${activeTranscript.toolCount} tools omitted`)
    if (age < PANEL_CACHE_FRESH_MS) {
      return
    }
    try {
      const fresh = await requestWorkerWithRetry(
        'share.readSession',
        {
          sessionId,
          limit: 100,
          environment: targetEnv,
          force: false
        },
        {
          timeoutMs: WORKER_REQUEST_TIMEOUT_MS,
          maxAttempts: 2,
          isStale: () =>
            gen !== loadGeneration ||
            cacheEnvKey(activeEnvironment) !== targetEnvKey ||
            activeSessionId !== sessionId
        }
      )
      if (
        gen !== loadGeneration ||
        cacheEnvKey(activeEnvironment) !== targetEnvKey ||
        activeSessionId !== sessionId
      ) {
        return
      }
      setPanelTranscriptCache(targetEnv, sessionId, fresh)
      if (transcriptsDifferClient(cached.transcript, fresh)) {
        applyTranscriptData(sessionId, fresh, { preserveSelection: true })
        render()
        scheduleSnapshotSave()
        setStatus(`${activeTranscript.messages.length} msgs · ${activeTranscript.toolCount} tools omitted`)
      }
    } catch {
      // Already displaying cached transcript; keep it silently without disrupting the user
    }
    return
  }

  if (!silent) {
    setStatus(`Loading from ${envLabel}…`)
  }
  try {
    const transcript = await requestWorkerWithRetry(
      'share.readSession',
      {
        sessionId,
        limit: 100,
        environment: targetEnv,
        force: Boolean(force)
      },
      {
        timeoutMs: WORKER_REQUEST_TIMEOUT_MS,
        maxAttempts: 2,
        isStale: () =>
          gen !== loadGeneration ||
          cacheEnvKey(activeEnvironment) !== targetEnvKey ||
          activeSessionId !== sessionId
      }
    )
    if (
      gen !== loadGeneration ||
      cacheEnvKey(activeEnvironment) !== targetEnvKey ||
      activeSessionId !== sessionId
    ) {
      return
    }
    setPanelTranscriptCache(targetEnv, sessionId, transcript)
    applyTranscriptData(sessionId, transcript, { preserveSelection })
    render()
    scheduleSnapshotSave()
    setStatus(`${activeTranscript.messages.length} msgs · ${activeTranscript.toolCount} tools omitted`)
  } catch (err) {
    if (
      gen !== loadGeneration ||
      err?.code === 'stale' ||
      cacheEnvKey(activeEnvironment) !== targetEnvKey ||
      activeSessionId !== sessionId
    ) {
      return
    }
    if (isTransientWorkerError(err) && retryCount < 2) {
      const delayMs = retryCount === 0 ? 1500 : 3000
      setStatus(`Reconnecting to ${envLabel}…`, '')
      scheduleAutoRetry(
        () =>
          void loadSelectedSession(sessionId, {
            force: true,
            silent: true,
            preserveSelection,
            retryCount: retryCount + 1
          }),
        delayMs,
        gen
      )
      return
    }
    const msg =
      err?.code === 'remote_runtime_unavailable'
        ? `Server "${envLabel}" unreachable — check pairing or switch to Local.`
        : err?.code
          ? `${err.code}: ${err.message}`
          : err?.message || String(err)
    setStatus(`Failed to read session: ${msg}`, 'error')
  }
}

async function loadSavedUserLabel() {
  try {
    if (window.orca?.storage?.get) {
      const saved = await window.orca.storage.get(USER_NAME_STORAGE_KEY)
      if (typeof saved === 'string') {
        customUserLabel = saved
        render()
      }
    }
  } catch {
    // storage override is optional
  }
}

async function loadSavedTurnUnit() {
  try {
    if (window.orca?.storage?.get) {
      const saved = await window.orca.storage.get(TURN_UNIT_STORAGE_KEY)
      if ((saved === 'exchange' || saved === 'message') && !turnUnitTouchedByUser && saved !== turnUnit) {
        applyTurnUnit(saved, { persist: false, closePopover: false, announce: false })
      }
    }
  } catch {
    // storage override is optional
  }
}

// Guard macOS/desktop native <select> blur -> focus -> change sequence so window focus or background
// refreshes never clobber or tear down an open dropdown mid-pick.
function markSelectInteracting() {
  selectInteractingUntil = Date.now() + 2500
}
for (const sel of [envSelectEl, sessionSelectEl]) {
  sel.addEventListener('pointerdown', markSelectInteracting)
  sel.addEventListener('mousedown', markSelectInteracting)
  sel.addEventListener('keydown', markSelectInteracting)
}
sessionSelectEl.addEventListener('blur', () => {
  selectInteractingUntil = 0
  if (pendingSessionOptionsRender) {
    renderSessionOptions({ force: true })
  }
})
envSelectEl.addEventListener('blur', () => {
  selectInteractingUntil = 0
  if (pendingEnvOptionsRender) {
    renderEnvironmentOptions({ force: true })
  }
})

// --- Wire Controls ---
envSelectEl.addEventListener('change', () => {
  const chosen = envSelectEl.value
  selectInteractingUntil = 0
  if (pendingEnvOptionsRender) {
    renderEnvironmentOptions({ force: true })
  }
  if (!chosen) return
  if (chosen === CUSTOM_ENV_OPTION) {
    setOpenPopover('custom-env')
    customEnvInputEl.value = activeEnvironment === 'local' ? '' : activeEnvironment
    customEnvInputEl.focus()
    renderEnvironmentOptions({ force: true })
    return
  }
  void applySelectedEnvironment(chosen)
})

applyCustomEnvBtn.addEventListener('click', () => {
  const val = customEnvInputEl.value.trim()
  if (!val) {
    setStatus('Enter a saved environment name or ID.', 'error')
    customEnvInputEl.focus()
    return
  }
  void applySelectedEnvironment(val)
})

customEnvInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    applyCustomEnvBtn.click()
  } else if (event.key === 'Escape') {
    setOpenPopover(null)
    renderEnvironmentOptions()
  }
})

sessionSelectEl.addEventListener('change', () => {
  const chosen = sessionSelectEl.value
  selectInteractingUntil = 0
  setAutoFollow(false)
  if (pendingSessionOptionsRender) {
    activeSessionId = chosen
    renderSessionOptions({ force: true })
  }
  void loadSelectedSession(chosen)
})

refreshSessionsBtn.addEventListener('click', () => {
  if (autoFollow) {
    void syncActive({ force: true, followActive: true })
  } else {
    void syncActive({
      environment: activeEnvironment,
      force: true,
      followActive: false,
      preferredSessionId: activeSessionId !== DEMO_SESSION_ID ? activeSessionId : undefined
    })
  }
})

followToggleBtn.addEventListener('click', () => {
  if (autoFollow) {
    setAutoFollow(false)
    clearWorkspaceSyncTimer()
    setStatus('Auto-follow paused')
  } else {
    setAutoFollow(true)
    void syncActive({ force: false, followActive: true })
  }
})

turnPopoverBtn.addEventListener('click', () => setPickerOpen(!pickerOpen))
pickerDoneBtn.addEventListener('click', () => setPickerOpen(false))

document.querySelectorAll('[data-picker-tab]').forEach((el) => {
  el.addEventListener('click', () => setPickerTab(el.getAttribute('data-picker-tab')))
})

turnSearchInputEl.addEventListener('input', () => {
  pickerQuery = turnSearchInputEl.value
  renderExchangeList()
})

turnSearchClearBtn.addEventListener('click', () => {
  pickerQuery = ''
  turnSearchInputEl.value = ''
  turnSearchInputEl.focus()
  renderExchangeList()
})

pickerSortBtn.addEventListener('click', () => {
  pickerSortNewest = !pickerSortNewest
  renderExchangeList()
})

pickerPickedBtn.addEventListener('click', () => {
  pickerOnlyPicked = !pickerOnlyPicked
  renderExchangeList()
})

pickerClearBtn.addEventListener('click', () => {
  cardSourceMode = 'session'
  activeTurnPreset = null
  selectedIds = new Set()
  render()
})

pasteAgentSelectEl.addEventListener('change', () => {
  pasteAgent = pasteAgentSelectEl.value
  renderPasteTurns()
  if (cardSourceMode === 'paste') render()
})

pasteClipboardBtn.addEventListener('click', () => void handlePasteFromClipboard())

pasteAddTurnBtn.addEventListener('click', () => {
  const lastRole = pasteTurns[pasteTurns.length - 1]?.role
  const nextRole = lastRole === 'user' ? 'assistant' : 'user'
  const id = `paste-${pasteNextId++}`
  pasteTurns.push({ id, role: nextRole, text: '' })
  lastFocusedPasteId = id
  renderPasteTurns()
  const boxes = pasteTurnsListEl.querySelectorAll('textarea')
  boxes[boxes.length - 1]?.focus()
})

pasteApplyBtn.addEventListener('click', () => {
  const msgs = nonEmptyPasteMessages()
  if (msgs.length === 0) {
    setStatus('Paste at least one message first.', 'error')
    return
  }
  cardSourceMode = 'paste'
  setPickerOpen(false)
  render()
  setStatus(`Previewing ${msgs.length} pasted turn${msgs.length === 1 ? '' : 's'}`, 'ok')
})

matPopoverBtn.addEventListener('click', () => togglePopover('mat'))
backdropPopoverBtn.addEventListener('click', () => togglePopover('backdrop'))

optionsToggleBtn.addEventListener('click', () => {
  setOptionsOpen(!optionsOpen)
  fitPreview()
})

pickLast1Btn.addEventListener('click', () => applyTurnPreset('last1'))
pickLast2Btn.addEventListener('click', () => applyTurnPreset('last2'))
pickLast4Btn.addEventListener('click', () => applyTurnPreset('last4'))
pickAllBtn.addEventListener('click', () => applyTurnPreset('all'))

turnUnitPopoverBtn.addEventListener('click', () => togglePopover('turn-unit'))
document.querySelectorAll('[data-turn-unit]').forEach((el) => {
  el.addEventListener('click', () => {
    turnUnitTouchedByUser = true
    applyTurnUnit(el.getAttribute('data-turn-unit'), { persist: true, closePopover: true, announce: true })
  })
})

document.querySelectorAll('[data-preset]').forEach((el) => {
  el.addEventListener('click', () => {
    const preset = el.getAttribute('data-preset')
    state = { ...state, preset, mat: DEFAULT_MAT[preset] }
    render()
  })
})

document.querySelectorAll('[data-theme]').forEach((el) => {
  el.addEventListener('click', () => {
    state = { ...state, theme: el.getAttribute('data-theme') }
    render()
  })
})

document.querySelectorAll('[data-dpr]').forEach((el) => {
  el.addEventListener('click', () => {
    const nextDpr = Number(el.getAttribute('data-dpr'))
    if ([1, 2, 3].includes(nextDpr)) {
      dpr = nextDpr
      render()
    }
  })
})

matSlider.addEventListener('input', () => {
  state = { ...state, mat: Number(matSlider.value) }
  render()
})

titleInputEl.addEventListener('input', () => {
  if (cardSourceMode === 'paste') {
    pastedCardTitle = titleInputEl.value
  } else {
    activeTranscript = { ...activeTranscript, title: titleInputEl.value }
  }
  scalerEl.replaceChildren(buildCardDom(activeCardData()))
  fitPreview()
})

userLabelInputEl.addEventListener('input', () => {
  customUserLabel = userLabelInputEl.value
  renderTurnHeaderAndChips()
  if (pickerOpen && pickerTab === 'paste') renderPasteTurns()
})

userLabelInputEl.addEventListener('change', () => {
  const value = userLabelInputEl.value.trim()
  customUserLabel = value
  renderTurnHeaderAndChips()
  if (window.orca?.storage?.set) {
    void window.orca.storage.set(USER_NAME_STORAGE_KEY, value).catch(() => {})
  }
})

filenameTemplateInputEl.addEventListener('input', () => {
  filenameTemplate = filenameTemplateInputEl.value
})

copyBtn.addEventListener('click', () => void handleCopyImage())
saveAsBtn.addEventListener('click', () => void handleSaveAs())
window.addEventListener('resize', fitPreview)

// Instant active-session follow when panel is revealed (`whenHidden: "keep"`)
async function followActiveOnReveal() {
  if (!window.orca?.plugin?.request || !autoFollow) return
  if (document.visibilityState === 'hidden') return
  if (pickerOpen) return
  const now = Date.now()
  if (now < selectInteractingUntil) return
  if (document.activeElement === sessionSelectEl || document.activeElement === envSelectEl) return
  if (now - lastFollowCheckAt < 1000) return
  lastFollowCheckAt = now
  await syncActive({ force: false, followActive: true, silent: true })
}
window.addEventListener('focus', () => void followActiveOnReveal())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void followActiveOnReveal()
})

document.addEventListener('pointerdown', (event) => {
  if (!openPopover) return
  if (toolbarEl.contains(event.target)) return
  setOpenPopover(null)
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (openPopover) {
      setOpenPopover(null)
    } else if (pickerOpen) {
      setPickerOpen(false)
    }
  }
})

// Host theme & real-time workspace/worker push syncing
function applyHostTheme(colorScheme) {
  const isLight = colorScheme === 'light'
  document.documentElement.classList.toggle('light', isLight)
  document.documentElement.classList.toggle('dark', !isLight)
}
const initialHostTheme = params.get('hostTheme')
if (initialHostTheme === 'light' || initialHostTheme === 'dark') {
  applyHostTheme(initialHostTheme)
}
window.orca?.on?.('theme', ({ colorScheme }) => {
  applyHostTheme(colorScheme)
})

// Direct panel subscription to Orca's native `workspace.changed` event (instant follow while panel stays alive)
window.orca?.on?.('workspace.changed', () => {
  if (!autoFollow || !window.orca?.plugin?.request) return
  clearWorkspaceSyncTimer()
  workspaceSyncTimer = setTimeout(() => {
    workspaceSyncTimer = null
    if (!autoFollow) return
    void syncActive({ force: false, followActive: true, silent: true })
  }, 140)
})

// Worker push events (real-time workspace switches & background stale-while-revalidate refreshes)
window.orca?.plugin?.on?.('share.activeChanged', (payload) => {
  if (!autoFollow || !payload) return
  if (Date.now() < selectInteractingUntil) return
  clearAutoRetryTimer()
  loadGeneration += 1
  hasLiveSyncResult = true
  initialSyncPending = false
  if (typeof payload.environment === 'string' && payload.environment.trim()) {
    activeEnvironment = payload.environment.trim()
    renderEnvironmentOptions()
  }
  if (Array.isArray(payload.sessions)) {
    sessions = payload.sessions
    sessionsOwnerEnv = cacheEnvKey(activeEnvironment)
    if (sessions.length > 0) setPanelSessionsCache(activeEnvironment, sessions)
  }
  if (payload.activeSessionId && payload.transcript) {
    setPanelTranscriptCache(activeEnvironment, payload.activeSessionId, payload.transcript)
    const sameSession = payload.activeSessionId === activeSessionId
    if (cardSourceMode !== 'paste') {
      applyTranscriptData(payload.activeSessionId, payload.transcript, { preserveSelection: sameSession })
    }
    renderSessionOptions()
    render()
    scheduleSnapshotSave()
    const envLabel = resolveActiveEnvironmentLabel()
    setStatus(`${envLabel} · ${activeTranscript.messages.length} msgs`, '')
  } else if (payload.activeSessionId && payload.transcriptTooLargeForPush) {
    renderSessionOptions()
    if (cardSourceMode !== 'paste') {
      void loadSelectedSession(payload.activeSessionId, { force: false, silent: true })
    }
  } else {
    renderSessionOptions()
  }
})

window.orca?.plugin?.on?.('share.sessionsUpdated', (payload) => {
  if (!payload || cacheEnvKey(payload.environment) !== cacheEnvKey(activeEnvironment)) return
  if (Array.isArray(payload.sessions)) {
    sessions = payload.sessions
    sessionsOwnerEnv = cacheEnvKey(activeEnvironment)
    if (sessions.length > 0) setPanelSessionsCache(activeEnvironment, sessions)
    renderSessionOptions()
    scheduleSnapshotSave()
  }
})

window.orca?.plugin?.on?.('share.transcriptUpdated', (payload) => {
  if (
    !payload ||
    cacheEnvKey(payload.environment) !== cacheEnvKey(activeEnvironment) ||
    payload.sessionId !== activeSessionId
  ) {
    return
  }
  if (cardSourceMode === 'paste') return
  if (payload.needsFetch || !payload.transcript) {
    void loadSelectedSession(payload.sessionId, { force: true, silent: true, preserveSelection: true })
    return
  }
  setPanelTranscriptCache(activeEnvironment, payload.sessionId, payload.transcript)
  applyTranscriptData(payload.sessionId, payload.transcript, { preserveSelection: true })
  render()
  scheduleSnapshotSave()
})

window.orca?.plugin?.on?.('share.saved', ({ path }) => {
  lastSavedNote = `Last saved: ${path}`
  updateSaveInfoNote()
})
window.orca?.plugin?.on?.('share.copied', ({ tool }) => {
  setStatus(`Copied via ${tool}`, 'ok')
})

// Test/screenshot hooks
window.__shareCardSetData = (cardData, options = {}) => {
  initialSyncPending = false
  if (typeof options.dpr === 'number' && [1, 2, 3].includes(options.dpr)) {
    dpr = options.dpr
  }
  if (typeof options.fallbackOutputDir === 'string') {
    fallbackOutputDir = options.fallbackOutputDir
  }
  if (typeof options.lastSavedNote === 'string') {
    lastSavedNote = options.lastSavedNote
  }
  if (typeof options.userLabel === 'string') {
    customUserLabel = options.userLabel
  }
  if (typeof options.autoFollow === 'boolean') {
    setAutoFollow(options.autoFollow)
  }
  if (Array.isArray(options.environments)) {
    environments = options.environments
  }
  if (typeof options.environment === 'string' && options.environment.trim()) {
    activeEnvironment = options.environment.trim()
  }
  if (Array.isArray(options.environments) || typeof options.environment === 'string') {
    renderEnvironmentOptions()
  }
  if (Array.isArray(options.sessions)) {
    sessions = options.sessions
    sessionsOwnerEnv = cacheEnvKey(activeEnvironment)
    activeSessionId = options.sessionId || DEMO_SESSION_ID
    renderSessionOptions()
  }
  if (Array.isArray(options.pasteTurns)) {
    pasteTurns = options.pasteTurns.map((t, idx) => ({
      id: t.id || `paste-${idx + 1}`,
      role: t.role === 'user' ? 'user' : 'assistant',
      text: String(t.text || '')
    }))
  }
  if (typeof options.pasteAgent === 'string') {
    pasteAgent = options.pasteAgent
  }
  if (options.cardSourceMode === 'paste' || options.cardSourceMode === 'session') {
    cardSourceMode = options.cardSourceMode
  }
  activeTranscript = {
    title: cardData.title ?? '',
    agent: cardData.agent || 'antigravity',
    messages: Array.isArray(cardData.messages) ? cardData.messages : [],
    meta: cardData.meta || MOCK_CARD.meta,
    limited: options.limited === true,
    toolCount: typeof options.toolCount === 'number' ? options.toolCount : 0
  }
  if (typeof options.turnUnit === 'string') {
    turnUnit = normalizeTurnUnit(options.turnUnit)
  }
  if (Array.isArray(options.selectedIds)) {
    selectedIds = new Set(options.selectedIds)
    activeTurnPreset =
      typeof options.turnPreset === 'string'
        ? options.turnPreset
        : resolveActiveTurnPreset(activeTranscript.messages, selectedIds, null, turnUnit)
  } else {
    const preset =
      typeof options.turnPreset === 'string' &&
      ['last1', 'last2', 'last4', 'all'].includes(options.turnPreset)
        ? options.turnPreset
        : 'last1'
    activeTurnPreset = preset
    selectedIds = new Set(selectTurnPresetIds(activeTranscript.messages, preset, turnUnit))
  }
  expandedTurnIds.clear()
  lastToggledIndex = -1
  if (typeof options.pickerQuery === 'string') {
    pickerQuery = options.pickerQuery
  }
  if (typeof options.pickerSortNewest === 'boolean') {
    pickerSortNewest = options.pickerSortNewest
  }
  if (typeof options.pickerOnlyPicked === 'boolean') {
    pickerOnlyPicked = options.pickerOnlyPicked
  }
  if (typeof options.optionsOpen === 'boolean') {
    setOptionsOpen(options.optionsOpen)
  }
  if (options.openPopover !== undefined) {
    setOpenPopover(options.openPopover)
  }
  if (typeof options.pickerOpen === 'boolean') {
    setPickerOpen(options.pickerOpen, options.pickerTab)
  }
  render()
}

window.__shareCardExportPng = (overrideState, overrideCard, overrideDpr) => {
  const targetState = overrideState ? normalizeState(overrideState) : state
  const targetCard = overrideCard ? buildCardData(overrideCard) : activeCardData()
  const targetDpr = [1, 2, 3].includes(overrideDpr) ? overrideDpr : dpr
  return exportShareCardPngDataUrl(targetState, targetCard, targetDpr)
}

setAutoFollow(true)
renderEnvironmentOptions()
renderSessionOptions()
render()

if (window.orca?.plugin?.request) {
  void Promise.all([
    loadSavedUserLabel(),
    loadSavedTurnUnit(),
    hydrateSnapshotOnStartup(),
    syncActive({ force: false, followActive: true })
  ])
}
