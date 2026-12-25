// Entry point for the Share Card HTML panel (`sandboxed-ui` frame inside a `trusted-worker` plugin).
// Preview-first layout: compact toolbar (<=104px) -> hero preview stage -> collapsed Options + Copy / Save As.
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

const DEMO_SESSION_ID = '__demo__'
const CUSTOM_ENV_OPTION = '__custom__'
const SINGLE_SHOT_CHAR_LIMIT = 48_000
const CHUNK_CHAR_SIZE = 48_000
const DEFAULT_FILENAME_TEMPLATE = 'orca-share-card-{preset}-{theme}-{backdrop}'
const USER_NAME_STORAGE_KEY = 'userDisplayName'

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
let openPopover = null // null | 'turns' | 'mat' | 'backdrop' | 'custom-env'

let environments = []
let activeEnvironment = 'local'
let clipboardInfo = null
let sessions = []
let activeSessionId = DEMO_SESSION_ID
let activeTranscript = {
  title: MOCK_CARD.title,
  agent: MOCK_CARD.agent || 'antigravity',
  messages: MOCK_CARD.messages.map((m) => ({ ...m })),
  meta: MOCK_CARD.meta
}
let selectedIds = new Set(activeTranscript.messages.map((m) => m.id))
let hasAutoLoaded = false
let userManuallyPickedSession = false
let lastFollowCheckAt = 0
let lastToggledIndex = -1

const toolbarEl = document.getElementById('panel-toolbar')
const envSelectEl = document.getElementById('env-select')
const sessionSelectEl = document.getElementById('session-select')
const refreshSessionsBtn = document.getElementById('refresh-sessions-btn')

const turnPopoverBtn = document.getElementById('turn-popover-btn')
const turnCountLabelEl = document.getElementById('turn-count-label')
const pickLast2Btn = document.getElementById('pick-last2-btn')
const pickLast4Btn = document.getElementById('pick-last4-btn')
const pickAllBtn = document.getElementById('pick-all-btn')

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
const turnsPopoverEl = document.getElementById('turns-popover')
const turnListEl = document.getElementById('turn-list')
const matPopoverEl = document.getElementById('mat-popover')
const backdropPopoverEl = document.getElementById('backdrop-popover')

const stageEl = document.getElementById('preview-stage')
const scalerEl = document.getElementById('preview-scaler')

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
  turns: { panel: turnsPopoverEl, trigger: turnPopoverBtn },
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

function activeCardData() {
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
    empty.textContent = 'Select at least one message turn to preview.'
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

function selectExchangeAround(idx) {
  const msgs = activeTranscript.messages
  const target = msgs[idx]
  if (!target) return
  const next = new Set([target.id])
  if (target.role === 'assistant' && idx > 0 && msgs[idx - 1].role === 'user') {
    next.add(msgs[idx - 1].id)
  } else if (target.role === 'user' && idx + 1 < msgs.length && msgs[idx + 1].role === 'assistant') {
    next.add(msgs[idx + 1].id)
  }
  selectedIds = next
  lastToggledIndex = idx
  setOpenPopover(null)
  render()
  setStatus(next.size > 1 ? 'Selected 1 exchange' : 'Selected 1 message')
}

function matchesLastN(n) {
  const msgs = activeTranscript.messages
  if (msgs.length === 0) return false
  const slice = msgs.slice(-n)
  if (selectedIds.size !== slice.length) return false
  return slice.every((m) => selectedIds.has(m.id))
}

function renderTurnPicker() {
  const msgs = activeTranscript.messages
  const total = msgs.length
  const picked = msgs.filter((m) => selectedIds.has(m.id)).length
  turnCountLabelEl.textContent = `Turns ${picked}/${total}`

  const isAll = total > 0 && picked === total
  pickAllBtn.classList.toggle('active', isAll)
  pickLast2Btn.classList.toggle('active', !isAll && matchesLastN(2))
  pickLast4Btn.classList.toggle('active', !isAll && matchesLastN(4))

  turnListEl.replaceChildren()
  msgs.forEach((msg, idx) => {
    const checked = selectedIds.has(msg.id)
    const row = document.createElement('label')
    row.className = 'turn-item' + (checked ? ' selected' : '')
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = checked
    cb.addEventListener('click', (event) => {
      if (event.shiftKey && lastToggledIndex >= 0 && lastToggledIndex !== idx) {
        const start = Math.min(lastToggledIndex, idx)
        const end = Math.max(lastToggledIndex, idx)
        const shouldSelect = cb.checked
        for (let k = start; k <= end; k += 1) {
          if (shouldSelect) selectedIds.add(msgs[k].id)
          else selectedIds.delete(msgs[k].id)
        }
        lastToggledIndex = idx
        render()
        return
      }
      if (cb.checked) selectedIds.add(msg.id)
      else selectedIds.delete(msg.id)
      lastToggledIndex = idx
      render()
    })
    const role = document.createElement('span')
    role.className = `turn-role ${msg.role}`
    const roleLabel =
      msg.role === 'user' ? resolveUserLabel() : formatAgentName(activeTranscript.agent)
    role.textContent = roleLabel
    role.title = roleLabel
    const text = document.createElement('span')
    text.className = 'turn-preview'
    text.textContent = msg.text.replace(/\s+/g, ' ').trim().slice(0, 72)
    const onlyBtn = document.createElement('button')
    onlyBtn.type = 'button'
    onlyBtn.className = 'turn-only-btn'
    onlyBtn.title = 'Share just this exchange'
    onlyBtn.textContent = 'Only'
    onlyBtn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      selectExchangeAround(idx)
    })
    row.append(cb, role, text, onlyBtn)
    turnListEl.appendChild(row)
  })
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

function renderEnvironmentOptions() {
  envSelectEl.replaceChildren()
  const list =
    environments.length > 0
      ? environments
      : [{ id: 'local', name: 'local', kind: 'local', platform: null, endpoint: null, lastUsedAt: 0 }]

  let foundActive = false
  for (const env of list) {
    const opt = document.createElement('option')
    opt.value = env.id
    opt.textContent = formatEnvironmentLabel(env)
    if (env.kind === 'local' && env.name && env.name !== 'local') {
      opt.title = `Local (${env.name})`
    } else if (env.kind === 'paired') {
      opt.title = `Server: ${env.name || env.id}${env.platform ? ` (${env.platform})` : ''}`
    }
    if (env.id === activeEnvironment || (activeEnvironment !== 'local' && env.name === activeEnvironment)) {
      foundActive = true
    }
    envSelectEl.appendChild(opt)
  }

  if (!foundActive && activeEnvironment) {
    const customOpt = document.createElement('option')
    customOpt.value = activeEnvironment
    customOpt.textContent = activeEnvironment
    envSelectEl.appendChild(customOpt)
  }

  const customTrigger = document.createElement('option')
  customTrigger.value = CUSTOM_ENV_OPTION
  customTrigger.textContent = 'Custom…'
  envSelectEl.appendChild(customTrigger)

  const matchByName = list.find((e) => e.name === activeEnvironment && e.id !== activeEnvironment)
  envSelectEl.value = matchByName ? matchByName.id : activeEnvironment
}

function applyClipboardTooltip() {
  if (!clipboardInfo) return
  if (clipboardInfo.available && clipboardInfo.tool) {
    copyBtn.title = `Copy PNG via ${clipboardInfo.tool}`
  } else {
    copyBtn.title = 'Clipboard tool unavailable — falls back to saving PNG'
  }
}

function formatSessionLabel(s) {
  if (s.workspace && s.workspace !== s.title) {
    return `${s.workspace} / ${s.title}`
  }
  return s.title
}

function renderSessionOptions() {
  sessionSelectEl.replaceChildren()
  for (const s of sessions) {
    const opt = document.createElement('option')
    opt.value = s.id
    opt.textContent = formatSessionLabel(s)
    opt.title = `${s.title} · ${s.agent}`
    sessionSelectEl.appendChild(opt)
  }
  const demoOpt = document.createElement('option')
  demoOpt.value = DEMO_SESSION_ID
  demoOpt.textContent = 'Sample · Markdown showcase'
  sessionSelectEl.appendChild(demoOpt)
  sessionSelectEl.value = activeSessionId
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
  if (titleInputEl.value !== activeTranscript.title) {
    titleInputEl.value = activeTranscript.title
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

  renderTurnPicker()
  renderSwatches()
  updateSaveInfoNote()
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
  const dateStr = activeTranscript.meta?.date || new Date().toISOString().slice(0, 10)
  const titleSlug = sanitizeSlug(activeTranscript.title) || 'card'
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
    setStatus('Select at least one turn first.', 'error')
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
    setStatus('Select at least one turn first.', 'error')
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

async function loadStatus() {
  if (!window.orca?.plugin?.request) return
  try {
    const status = await window.orca.plugin.request('share.getStatus')
    if (status?.outputDir) {
      fallbackOutputDir = status.outputDir
      updateSaveInfoNote()
    }
    if (typeof status?.username === 'string' && status.username.trim()) {
      detectedUsername = status.username.trim()
    }
    if (status?.clipboard) {
      clipboardInfo = status.clipboard
      applyClipboardTooltip()
    }
  } catch {
    // status is best-effort for UI hints
  }
  try {
    if (window.orca?.storage?.get) {
      const saved = await window.orca.storage.get(USER_NAME_STORAGE_KEY)
      if (typeof saved === 'string') {
        customUserLabel = saved
      }
    }
  } catch {
    // storage override is optional
  }
  render()
}

async function loadEnvironmentsList({ preserveSelection = true } = {}) {
  if (!window.orca?.plugin?.request) return
  try {
    const res = await window.orca.plugin.request('share.listEnvironments')
    environments = Array.isArray(res?.environments) ? res.environments : []
    if (!preserveSelection || !activeEnvironment) {
      if (res?.detectedEnvironment && res.detectedEnvironment !== 'local') {
        activeEnvironment = res.detectedEnvironment
      } else {
        activeEnvironment = res?.selectedEnvironment || 'local'
      }
    }
    renderEnvironmentOptions()
  } catch (err) {
    renderEnvironmentOptions()
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Failed to list environments: ${msg}`, 'error')
  }
}

async function applySelectedEnvironment(env) {
  const next = String(env || '').trim() || 'local'
  activeEnvironment = next
  setOpenPopover(null)
  renderEnvironmentOptions()
  if (window.orca?.plugin?.request) {
    try {
      await window.orca.plugin.request('share.setEnvironment', { environment: next })
    } catch (err) {
      const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
      setStatus(`Failed to save environment: ${msg}`, 'error')
      return
    }
  }
  hasAutoLoaded = false
  userManuallyPickedSession = false
  sessions = []
  activeSessionId = DEMO_SESSION_ID
  renderSessionOptions()
  await loadSessionsList({ followActive: true })
}

async function loadSessionsList({ followActive = true } = {}) {
  if (!window.orca?.plugin?.request) return
  refreshSessionsBtn.disabled = true
  const envLabel = resolveActiveEnvironmentLabel()
  try {
    const res = await window.orca.plugin.request('share.listSessions', {
      environment: activeEnvironment
    })
    sessions = Array.isArray(res?.sessions) ? res.sessions : []
    renderSessionOptions()
    if (res?.error) {
      if (res.errorCode === 'remote_runtime_unavailable') {
        setStatus(`Server "${envLabel}" unreachable — check pairing or switch to Local.`, 'error')
      } else {
        setStatus(`Sessions error (${envLabel}): ${res.error}`, 'error')
      }
      return
    }
    if (sessions.length === 0 && activeEnvironment === 'local') {
      const firstPaired = environments.find((e) => e.kind === 'paired')
      if (firstPaired) {
        setStatus(`No local sessions — switch machine to ${firstPaired.name || firstPaired.id}.`, '')
        return
      }
    }
    if (followActive && !userManuallyPickedSession && sessions.length > 0) {
      const matchedActive =
        res?.activeSessionId && sessions.some((s) => s.id === res.activeSessionId)
          ? res.activeSessionId
          : null
      const preferred =
        (matchedActive ? sessions.find((s) => s.id === matchedActive) : null) ||
        sessions.find((s) => s.preview && s.preview.length > 0) ||
        sessions[0]
      if (preferred && (!hasAutoLoaded || preferred.id !== activeSessionId)) {
        hasAutoLoaded = true
        await loadSelectedSession(preferred.id)
        return
      }
    }
    setStatus(`${sessions.length} sessions · ${envLabel}`, '')
  } catch (err) {
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Failed to list sessions: ${msg}`, 'error')
  } finally {
    refreshSessionsBtn.disabled = false
  }
}

async function loadSelectedSession(sessionId) {
  activeSessionId = sessionId
  sessionSelectEl.value = sessionId
  if (sessionId === DEMO_SESSION_ID) {
    activeTranscript = {
      title: MOCK_CARD.title,
      agent: MOCK_CARD.agent || 'antigravity',
      messages: MOCK_CARD.messages.map((m) => ({ ...m })),
      meta: MOCK_CARD.meta
    }
    selectedIds = new Set(activeTranscript.messages.map((m) => m.id))
    render()
    return
  }
  if (!window.orca?.plugin?.request) return
  const envLabel = resolveActiveEnvironmentLabel()
  setStatus(`Loading from ${envLabel}…`)
  try {
    const metaInfo = sessions.find((s) => s.id === sessionId)
    const transcript = await window.orca.plugin.request('share.readSession', {
      sessionId,
      limit: 100,
      environment: activeEnvironment
    })
    const msgs = Array.isArray(transcript?.messages) ? transcript.messages : []
    const agentId = transcript?.agent || metaInfo?.agent || 'agent'
    activeTranscript = {
      title: metaInfo?.title || 'Orca Conversation',
      agent: agentId,
      messages: msgs,
      meta: {
        name: `${metaInfo?.workspace || 'Orca'} · ${formatAgentName(agentId)}`,
        params: [
          activeEnvironment === 'local' ? '' : envLabel,
          transcript.kind === 'chat' ? 'Chat' : 'Terminal',
          `${msgs.length} msgs`
        ].filter(Boolean),
        date: new Date(metaInfo?.updatedAt || Date.now()).toISOString().slice(0, 10)
      }
    }
    selectedIds = new Set(msgs.slice(-2).map((m) => m.id))
    lastToggledIndex = -1
    render()
    setStatus(`${msgs.length} msgs · ${transcript.toolCount || 0} tools omitted`)
  } catch (err) {
    const msg =
      err?.code === 'remote_runtime_unavailable'
        ? `Server "${envLabel}" unreachable — check pairing or switch to Local.`
        : err?.code
          ? `${err.code}: ${err.message}`
          : err?.message || String(err)
    setStatus(`Failed to read session: ${msg}`, 'error')
  }
}

// Wire controls
envSelectEl.addEventListener('change', () => {
  const chosen = envSelectEl.value
  if (chosen === CUSTOM_ENV_OPTION) {
    setOpenPopover('custom-env')
    customEnvInputEl.value = activeEnvironment === 'local' ? '' : activeEnvironment
    customEnvInputEl.focus()
    renderEnvironmentOptions()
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
  hasAutoLoaded = true
  userManuallyPickedSession = true
  void loadSelectedSession(sessionSelectEl.value)
})

refreshSessionsBtn.addEventListener('click', () => {
  userManuallyPickedSession = false
  void (async () => {
    await loadEnvironmentsList({ preserveSelection: true })
    await loadSessionsList({ followActive: true })
  })()
})

turnPopoverBtn.addEventListener('click', () => togglePopover('turns'))
matPopoverBtn.addEventListener('click', () => togglePopover('mat'))
backdropPopoverBtn.addEventListener('click', () => togglePopover('backdrop'))

optionsToggleBtn.addEventListener('click', () => {
  setOptionsOpen(!optionsOpen)
  fitPreview()
})

pickAllBtn.addEventListener('click', () => {
  selectedIds = new Set(activeTranscript.messages.map((m) => m.id))
  render()
})
pickLast2Btn.addEventListener('click', () => {
  selectedIds = new Set(activeTranscript.messages.slice(-2).map((m) => m.id))
  render()
})
pickLast4Btn.addEventListener('click', () => {
  selectedIds = new Set(activeTranscript.messages.slice(-4).map((m) => m.id))
  render()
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
  activeTranscript = { ...activeTranscript, title: titleInputEl.value }
  scalerEl.replaceChildren(buildCardDom(activeCardData()))
  fitPreview()
})

userLabelInputEl.addEventListener('input', () => {
  customUserLabel = userLabelInputEl.value
  renderTurnPicker()
})

userLabelInputEl.addEventListener('change', () => {
  const value = userLabelInputEl.value.trim()
  customUserLabel = value
  renderTurnPicker()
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

async function followActiveOnReveal() {
  if (!window.orca?.plugin?.request || userManuallyPickedSession) return
  if (document.visibilityState === 'hidden') return
  const now = Date.now()
  if (now - lastFollowCheckAt < 1500) return
  lastFollowCheckAt = now
  await loadSessionsList({ followActive: true })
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
  if (event.key === 'Escape' && openPopover) {
    setOpenPopover(null)
  }
})

// Host theme syncing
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
window.orca?.plugin?.on?.('share.saved', ({ path }) => {
  lastSavedNote = `Last saved: ${path}`
  updateSaveInfoNote()
})
window.orca?.plugin?.on?.('share.copied', ({ tool }) => {
  setStatus(`Copied via ${tool}`, 'ok')
})

// Test/screenshot hooks
window.__shareCardSetData = (cardData, options = {}) => {
  hasAutoLoaded = true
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
    activeSessionId = options.sessionId || DEMO_SESSION_ID
    renderSessionOptions()
  }
  activeTranscript = {
    title: cardData.title ?? '',
    agent: cardData.agent || 'antigravity',
    messages: Array.isArray(cardData.messages) ? cardData.messages : [],
    meta: cardData.meta || MOCK_CARD.meta
  }
  selectedIds = new Set(
    Array.isArray(options.selectedIds)
      ? options.selectedIds
      : activeTranscript.messages.map((m) => m.id)
  )
  lastToggledIndex = -1
  if (typeof options.optionsOpen === 'boolean') {
    setOptionsOpen(options.optionsOpen)
  }
  if (options.openPopover !== undefined) {
    setOpenPopover(options.openPopover)
  }
  render()
}

window.__shareCardExportPng = (overrideState, overrideCard, overrideDpr) => {
  const targetState = overrideState ? normalizeState(overrideState) : state
  const targetCard = overrideCard ? buildCardData(overrideCard) : activeCardData()
  const targetDpr = [1, 2, 3].includes(overrideDpr) ? overrideDpr : dpr
  return exportShareCardPngDataUrl(targetState, targetCard, targetDpr)
}

renderEnvironmentOptions()
renderSessionOptions()
render()
if (window.orca?.plugin?.request) {
  void (async () => {
    await loadStatus()
    await loadEnvironmentsList({ preserveSelection: false })
    await loadSessionsList({ followActive: true })
  })()
}
