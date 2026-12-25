// Entry point for the Share Card HTML panel (`sandboxed-ui` frame inside a `trusted-worker` plugin).
// Connects to the worker for live Orca sessions (`share.listSessions` / `share.readSession`),
// Markdown card preview, chunked PNG upload (`~/Downloads` / `xclip`), and `orca.files.saveAs`.
import {
  BACKDROP_META,
  CHAT_SHARE_BACKDROPS,
  DEFAULT_MAT,
  LAYOUT,
  LIGHT_BACKDROPS,
  MIN_SIGN_OFF_MAT,
  MOCK_CARD,
  SIGN_OFF_LABEL,
  buildCardData,
  normalizeState
} from './card-design.mjs'
import { exportShareCardPngDataUrl } from './canvas-export.mjs'
import { parseInlineRuns, parseMarkdownBlocks } from './markdown.mjs'

const DEMO_SESSION_ID = '__demo__'
const CUSTOM_ENV_OPTION = '__custom__'
const SINGLE_SHOT_CHAR_LIMIT = 48_000
const CHUNK_CHAR_SIZE = 48_000

const params = new URLSearchParams(window.location.search)
let state = normalizeState({
  preset: params.get('preset') || 'chat',
  theme: params.get('theme') || 'dark',
  backdrop: params.get('backdrop') || 'lody',
  mat: params.has('mat') ? params.get('mat') : undefined
})

let environments = []
let activeEnvironment = 'local'
let clipboardInfo = null
let sessions = []
let activeSessionId = DEMO_SESSION_ID
let activeTranscript = {
  title: MOCK_CARD.title,
  messages: MOCK_CARD.messages.map((m) => ({ ...m })),
  meta: MOCK_CARD.meta
}
let selectedIds = new Set(activeTranscript.messages.map((m) => m.id))
let turnsCollapsed = false
let hasAutoLoaded = false
let lastToggledIndex = -1

const presetMetaEl = document.getElementById('preset-meta')
const envSelectEl = document.getElementById('env-select')
const customEnvRowEl = document.getElementById('custom-env-row')
const customEnvInputEl = document.getElementById('custom-env-input')
const applyCustomEnvBtn = document.getElementById('apply-custom-env-btn')
const sessionSelectEl = document.getElementById('session-select')
const refreshSessionsBtn = document.getElementById('refresh-sessions-btn')
const titleInputEl = document.getElementById('card-title-input')
const turnPickerWrapEl = document.getElementById('turn-picker-wrap')
const turnToggleBtn = document.getElementById('turn-toggle-btn')
const turnCountLabelEl = document.getElementById('turn-count-label')
const turnListEl = document.getElementById('turn-list')
const pickAllBtn = document.getElementById('pick-all-btn')
const pickLast2Btn = document.getElementById('pick-last2-btn')
const pickLast4Btn = document.getElementById('pick-last4-btn')
const matSlider = document.getElementById('mat-slider')
const matValueEl = document.getElementById('mat-value')
const swatchesEl = document.getElementById('backdrop-swatches')
const stageEl = document.getElementById('preview-stage')
const scalerEl = document.getElementById('preview-scaler')
const exportBtn = document.getElementById('export-btn')
const copyBtn = document.getElementById('copy-btn')
const saveAsBtn = document.getElementById('save-as-btn')
const statusEl = document.getElementById('status')

function setStatus(text, tone = '') {
  statusEl.textContent = text
  statusEl.className = tone ? `status ${tone}` : 'status'
}

function activeCardData() {
  const chosen = activeTranscript.messages.filter((m) => selectedIds.has(m.id))
  return buildCardData({
    title: activeTranscript.title,
    messages: chosen,
    meta: activeTranscript.meta
  })
}

function createMarkEl({ small = false, onDark = false } = {}) {
  const wrap = document.createElement('span')
  wrap.className = 'sc-mark' + (small ? ' small' : '') + (onDark ? ' on-dark' : '')
  wrap.setAttribute('aria-hidden', 'true')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', small ? '10' : '15')
  svg.setAttribute('height', small ? '10' : '15')
  svg.setAttribute('fill', 'none')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M5 16C8 7 15 6 19 14')
  path.setAttribute('stroke', onDark ? '#ffffff' : 'var(--sc-mark-fg)')
  path.setAttribute('stroke-width', '2.4')
  path.setAttribute('stroke-linecap', 'round')
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  dot.setAttribute('cx', '16')
  dot.setAttribute('cy', '16')
  dot.setAttribute('r', '2.6')
  dot.setAttribute('fill', 'var(--sc-mark-accent)')
  svg.append(path, dot)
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
  const signOffOnMat = state.backdrop !== 'none' && matPx >= MIN_SIGN_OFF_MAT

  const root = document.createElement('div')
  root.className = `share-card-root ${state.theme === 'light' ? 'light-scope' : 'dark-scope'}`
  if (state.backdrop !== 'none') {
    const meta = BACKDROP_META[state.backdrop]
    root.style.background = meta.css
    if (meta.backgroundSize) root.style.backgroundSize = meta.backgroundSize
    root.style.padding = `${matPx}px`
  }

  const card = document.createElement('div')
  card.className = 'sc-card' + (signOffOnMat ? ' has-lift' : '')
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
  if (!signOffOnMat) {
    const sub = document.createElement('div')
    sub.className = 'sc-caption-sub'
    sub.textContent = SIGN_OFF_LABEL
    capBody.appendChild(sub)
  }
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

  if (signOffOnMat) {
    const isLightGround = LIGHT_BACKDROPS.has(state.backdrop)
    const sign = document.createElement('div')
    sign.className = 'sc-signoff'
    sign.style.marginTop = `${layout.signatureGapPx}px`
    sign.appendChild(createMarkEl({ small: true, onDark: !isLightGround }))
    const label = document.createElement('span')
    label.className = `sc-signoff-text ${isLightGround ? 'light-ink' : 'dark-ink'}`
    label.textContent = SIGN_OFF_LABEL
    sign.appendChild(label)
    root.appendChild(sign)
  }

  return root
}

function fitPreview() {
  const cardEl = scalerEl.firstElementChild
  if (!cardEl) return
  scalerEl.style.transform = 'none'
  scalerEl.style.marginBottom = '0px'
  const naturalW = cardEl.offsetWidth
  const naturalH = cardEl.offsetHeight
  const availW = Math.max(200, stageEl.clientWidth - 24)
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
  render()
  setStatus(next.size > 1 ? 'Selected 1 exchange' : 'Selected 1 message')
}

function renderTurnPicker() {
  const msgs = activeTranscript.messages
  const total = msgs.length
  const picked = msgs.filter((m) => selectedIds.has(m.id)).length
  turnCountLabelEl.textContent = `Turns ${picked}/${total}`
  turnPickerWrapEl.classList.toggle('collapsed', turnsCollapsed)
  turnToggleBtn.setAttribute('aria-expanded', String(!turnsCollapsed))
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
    role.textContent = msg.role === 'user' ? 'You' : 'AI'
    const text = document.createElement('span')
    text.className = 'turn-preview'
    text.textContent = msg.text
      .replace(/```[\s\S]*?```/g, ' [code] ')
      .replace(/^[#>\s*-]+/gm, '')
      .replace(/[`*_~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 72)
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
  swatchesEl.replaceChildren()
  for (const id of CHAT_SHARE_BACKDROPS) {
    const meta = BACKDROP_META[id]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'swatch' + (state.backdrop === id ? ' active' : '')
    btn.title = meta.label
    btn.setAttribute('aria-label', meta.label)
    btn.setAttribute('aria-pressed', String(state.backdrop === id))
    btn.style.background = meta.swatchCss || meta.css
    if (meta.swatchSize) btn.style.backgroundSize = meta.swatchSize
    btn.addEventListener('click', () => {
      state = { ...state, backdrop: id }
      render()
    })
    swatchesEl.appendChild(btn)
  }
}

function formatEnvironmentLabel(env) {
  if (!env || env.id === 'local' || env.kind === 'local') {
    const host = env?.name && env.name !== 'local' ? ` · ${env.name}` : ''
    return `Local${host}`
  }
  const suffix = env.platform ? ` (${env.platform})` : ''
  return `Server · ${env.name || env.id}${suffix}`
}

function resolveActiveEnvironmentLabel() {
  const match = environments.find((e) => e.id === activeEnvironment || e.name === activeEnvironment)
  if (match) return match.name || match.id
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
    if (env.id === activeEnvironment || (activeEnvironment !== 'local' && env.name === activeEnvironment)) {
      foundActive = true
    }
    envSelectEl.appendChild(opt)
  }

  if (!foundActive && activeEnvironment) {
    const customOpt = document.createElement('option')
    customOpt.value = activeEnvironment
    customOpt.textContent = `Server · ${activeEnvironment}`
    envSelectEl.appendChild(customOpt)
  }

  const customTrigger = document.createElement('option')
  customTrigger.value = CUSTOM_ENV_OPTION
  customTrigger.textContent = 'Custom environment…'
  envSelectEl.appendChild(customTrigger)

  const matchByName = list.find((e) => e.name === activeEnvironment && e.id !== activeEnvironment)
  envSelectEl.value = matchByName ? matchByName.id : activeEnvironment
}

function applyClipboardTooltip() {
  if (!clipboardInfo) return
  if (clipboardInfo.available && clipboardInfo.tool) {
    copyBtn.title = `Copy PNG via ${clipboardInfo.tool}`
  } else {
    copyBtn.title = 'Clipboard tool unavailable — will save PNG to Downloads'
  }
}

function formatSessionLabel(s) {
  if (s.workspace && s.workspace !== s.title) {
    return `${s.workspace} / ${s.title} · ${s.agent}`
  }
  return `${s.title} · ${s.agent}`
}

function renderSessionOptions() {
  sessionSelectEl.replaceChildren()
  for (const s of sessions) {
    const opt = document.createElement('option')
    opt.value = s.id
    opt.textContent = formatSessionLabel(s)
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
  presetMetaEl.textContent = `${layout.width}px · 2x PNG`
  if (sessionSelectEl.value !== activeSessionId) {
    sessionSelectEl.value = activeSessionId
  }
  matSlider.value = String(state.mat)
  matSlider.disabled = state.backdrop === 'none'
  matValueEl.textContent = `${effectiveMat}px`
  if (titleInputEl.value !== activeTranscript.title) {
    titleInputEl.value = activeTranscript.title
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

  renderTurnPicker()
  renderSwatches()
  scalerEl.replaceChildren(buildCardDom(activeCardData()))
  fitPreview()
}

function suggestedFilename() {
  return `orca-share-card-${state.preset}-${state.theme}-${state.backdrop}.png`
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

async function handleExportToDownloads() {
  const cardData = activeCardData()
  if (cardData.messages.length === 0) {
    setStatus('Select at least one message turn first.', 'error')
    return
  }
  exportBtn.disabled = true
  setStatus('Rendering PNG…')
  try {
    const exported = exportShareCardPngDataUrl(state, cardData)
    const filename = suggestedFilename()
    if (window.orca?.plugin?.request) {
      const res = await sendPngToWorker('save', exported.dataUrl, filename)
      const mode = res.chunked ? ` (${res.chunkCount} chunks)` : ''
      setStatus(`Saved ${exported.width}×${exported.height}${mode} → ${res.path}`, 'ok')
    } else {
      triggerBrowserDownload(exported.dataUrl, filename)
      setStatus(`Rendered ${exported.width}×${exported.height} PNG (standalone: ${filename})`, 'ok')
    }
  } catch (err) {
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Export failed: ${msg}`, 'error')
  } finally {
    exportBtn.disabled = false
  }
}

async function handleCopyImage() {
  const cardData = activeCardData()
  if (cardData.messages.length === 0) {
    setStatus('Select at least one message turn first.', 'error')
    return
  }
  copyBtn.disabled = true
  setStatus('Copying PNG to clipboard…')
  try {
    const exported = exportShareCardPngDataUrl(state, cardData)
    const filename = suggestedFilename()
    if (window.orca?.plugin?.request) {
      const res = await sendPngToWorker('copy', exported.dataUrl, filename)
      const mode = res.chunked ? ` (${res.chunkCount} chunks)` : ''
      if (res.fallback) {
        setStatus(`Clipboard unavailable — saved PNG → ${res.path}`, 'ok')
      } else {
        setStatus(`Copied ${exported.width}×${exported.height} via ${res.tool}${mode}`, 'ok')
      }
    } else if (navigator.clipboard?.write && window.ClipboardItem) {
      const bytes = dataUrlToUint8Array(exported.dataUrl)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
      setStatus(`Copied ${exported.width}×${exported.height} PNG to clipboard`, 'ok')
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
    setStatus('Select at least one message turn first.', 'error')
    return
  }
  saveAsBtn.disabled = true
  try {
    const exported = exportShareCardPngDataUrl(state, cardData)
    const filename = suggestedFilename()
    if (window.orca?.files?.saveAs) {
      const bytes = dataUrlToUint8Array(exported.dataUrl)
      const res = await window.orca.files.saveAs({
        suggestedName: filename,
        mimeType: 'image/png',
        data: bytes.buffer
      })
      setStatus(
        res.status === 'saved' ? `Saved via Save As (${exported.width}×${exported.height})` : 'Save cancelled',
        res.status === 'saved' ? 'ok' : ''
      )
    } else {
      triggerBrowserDownload(exported.dataUrl, filename)
      setStatus(`Downloaded ${filename} (${exported.width}×${exported.height})`, 'ok')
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
    if (status?.clipboard) {
      clipboardInfo = status.clipboard
      applyClipboardTooltip()
    }
  } catch {
    // status is best-effort for UI hints
  }
}

async function loadEnvironmentsList({ preserveSelection = true } = {}) {
  if (!window.orca?.plugin?.request) return
  try {
    const res = await window.orca.plugin.request('share.listEnvironments')
    environments = Array.isArray(res?.environments) ? res.environments : []
    if (!preserveSelection || !activeEnvironment) {
      activeEnvironment = res?.selectedEnvironment || 'local'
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
  customEnvRowEl.hidden = true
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
  sessions = []
  activeSessionId = DEMO_SESSION_ID
  renderSessionOptions()
  await loadSessionsList()
}

async function loadSessionsList() {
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
        setStatus(
          `Remote server "${envLabel}" is unreachable — check Orca pairing or switch back to Local.`,
          'error'
        )
      } else {
        setStatus(`Sessions warning (${envLabel}): ${res.error}`, 'error')
      }
      return
    }
    if (sessions.length === 0 && activeEnvironment === 'local') {
      const firstPaired = environments.find((e) => e.kind === 'paired')
      if (firstPaired) {
        setStatus(
          `No local sessions — switch machine to ${firstPaired.name || firstPaired.id} for remote sessions.`,
          ''
        )
        return
      }
    }
    if (!hasAutoLoaded && sessions.length > 0 && activeSessionId === DEMO_SESSION_ID) {
      hasAutoLoaded = true
      const preferred = sessions.find((s) => s.preview && s.preview.length > 0) || sessions[0]
      await loadSelectedSession(preferred.id)
      return
    }
    setStatus(`Loaded ${sessions.length} sessions from ${envLabel}`, '')
  } catch (err) {
    const msg = err?.code ? `${err.code}: ${err.message}` : err?.message || String(err)
    setStatus(`Failed to list sessions: ${msg}`, 'error')
  } finally {
    refreshSessionsBtn.disabled = false
  }
}

async function loadSelectedSession(sessionId) {
  activeSessionId = sessionId
  if (sessionId === DEMO_SESSION_ID) {
    activeTranscript = {
      title: MOCK_CARD.title,
      messages: MOCK_CARD.messages.map((m) => ({ ...m })),
      meta: MOCK_CARD.meta
    }
    selectedIds = new Set(activeTranscript.messages.map((m) => m.id))
    render()
    return
  }
  if (!window.orca?.plugin?.request) return
  const envLabel = resolveActiveEnvironmentLabel()
  setStatus(`Loading conversation from ${envLabel}…`)
  try {
    const metaInfo = sessions.find((s) => s.id === sessionId)
    const transcript = await window.orca.plugin.request('share.readSession', {
      sessionId,
      limit: 100,
      environment: activeEnvironment
    })
    const msgs = Array.isArray(transcript?.messages) ? transcript.messages : []
    activeTranscript = {
      title: metaInfo?.title || 'Orca Conversation',
      messages: msgs,
      meta: {
        name: `${metaInfo?.workspace || 'Orca'} · ${transcript.agent || 'agent'}`,
        params: [
          activeEnvironment === 'local' ? '' : envLabel,
          transcript.kind === 'chat' ? 'Chat' : 'Terminal',
          `${msgs.length} msgs`
        ].filter(Boolean),
        date: new Date(metaInfo?.updatedAt || Date.now()).toISOString().slice(0, 10)
      }
    }
    // Default to the latest Q&A exchange for a clean, scannable preview
    selectedIds = new Set(msgs.slice(-2).map((m) => m.id))
    lastToggledIndex = -1
    render()
    setStatus(
      `${msgs.length} messages loaded (${envLabel}) · ${transcript.toolCount || 0} tool calls omitted`
    )
  } catch (err) {
    const msg =
      err?.code === 'remote_runtime_unavailable'
        ? `Remote server "${envLabel}" is unreachable — check Orca pairing or switch back to Local.`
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
    customEnvRowEl.hidden = false
    customEnvInputEl.value = activeEnvironment === 'local' ? '' : activeEnvironment
    customEnvInputEl.focus()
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
    customEnvRowEl.hidden = true
    renderEnvironmentOptions()
  }
})
sessionSelectEl.addEventListener('change', () => {
  hasAutoLoaded = true
  void loadSelectedSession(sessionSelectEl.value)
})
refreshSessionsBtn.addEventListener('click', () => {
  void (async () => {
    await loadEnvironmentsList({ preserveSelection: true })
    await loadSessionsList()
  })()
})
turnToggleBtn.addEventListener('click', () => {
  turnsCollapsed = !turnsCollapsed
  turnPickerWrapEl.classList.toggle('collapsed', turnsCollapsed)
  turnToggleBtn.setAttribute('aria-expanded', String(!turnsCollapsed))
})

titleInputEl.addEventListener('input', () => {
  activeTranscript = { ...activeTranscript, title: titleInputEl.value }
  scalerEl.replaceChildren(buildCardDom(activeCardData()))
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

matSlider.addEventListener('input', () => {
  state = { ...state, mat: Number(matSlider.value) }
  render()
})

exportBtn.addEventListener('click', () => void handleExportToDownloads())
copyBtn.addEventListener('click', () => void handleCopyImage())
saveAsBtn.addEventListener('click', () => void handleSaveAs())
window.addEventListener('resize', fitPreview)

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
window.orca?.plugin?.on?.('share.saved', ({ path, bytes }) => {
  setStatus(`Saved → ${path} (${bytes} bytes)`, 'ok')
})
window.orca?.plugin?.on?.('share.copied', ({ bytes, tool }) => {
  setStatus(`Copied ${bytes} bytes via ${tool}`, 'ok')
})

// Test/screenshot hooks
window.__shareCardSetData = (cardData, options = {}) => {
  hasAutoLoaded = true
  if (typeof options.collapsed === 'boolean') {
    turnsCollapsed = options.collapsed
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
    messages: Array.isArray(cardData.messages) ? cardData.messages : [],
    meta: cardData.meta || MOCK_CARD.meta
  }
  selectedIds = new Set(
    Array.isArray(options.selectedIds)
      ? options.selectedIds
      : activeTranscript.messages.map((m) => m.id)
  )
  lastToggledIndex = -1
  render()
}

window.__shareCardExportPng = (overrideState, overrideCard) => {
  const targetState = overrideState ? normalizeState(overrideState) : state
  const targetCard = overrideCard ? buildCardData(overrideCard) : activeCardData()
  return exportShareCardPngDataUrl(targetState, targetCard, 2)
}

renderEnvironmentOptions()
renderSessionOptions()
render()
if (window.orca?.plugin?.request) {
  void (async () => {
    await loadStatus()
    await loadEnvironmentsList({ preserveSelection: false })
    await loadSessionsList()
  })()
}
