// deslop-ignore-file 01 06 -- intentional Apache-2.0 Lody share-card photo-mat backdrop presets
// Adapted from Lody (Apache License, Version 2.0):
//   https://github.com/LodyAI/Lody
//   packages/components/src/components/share-card/chat-share-card.tsx
// Modified for Orca Share Card: replaced React/StyleX with standalone design constants,
// added pinned isolated light/dark card palettes, official Orca SVG path, and agent name formatter.
// Licensed under the Apache License, Version 2.0. See ../LICENSE and ../NOTICE.

export { parseInlineRuns, parseMarkdownBlocks } from './markdown.mjs'

export const MIN_MAT = 0
export const MAX_MAT = 96
export const MAT_STEP = 4
export const MIN_SIGN_OFF_MAT = 12

export const DEFAULT_MAT = {
  chat: 16,
  post: 56
}

export const BODY_FONT_SIZE = 15

export const LAYOUT = {
  chat: {
    id: 'chat',
    label: 'Chat',
    width: 360,
    gutterPx: 20,
    radiusPx: 22,
    topPx: 24,
    titleSizePx: 17,
    afterTitlePx: 16,
    bottomPx: 20,
    exchangeGapPx: 24,
    replyGapPx: 12,
    promptRadiusPx: 14,
    promptPadXPx: 14,
    promptPadYPx: 10,
    captionPadYPx: 14,
    signatureGapPx: 16
  },
  post: {
    id: 'post',
    label: 'Post',
    width: 560,
    gutterPx: 28,
    radiusPx: 26,
    topPx: 28,
    titleSizePx: 20,
    afterTitlePx: 20,
    bottomPx: 24,
    exchangeGapPx: 28,
    replyGapPx: 14,
    promptRadiusPx: 16,
    promptPadXPx: 16,
    promptPadYPx: 12,
    captionPadYPx: 16,
    signatureGapPx: 20
  }
}

export const CHAT_SHARE_BACKDROPS = ['none', 'lody', 'welcome', 'aurora', 'ocean', 'sunset']

export const BACKDROP_META = {
  none: {
    label: 'None',
    css: 'transparent',
    swatchCss:
      'linear-gradient(45deg, rgba(128,128,128,0.22) 25%, transparent 25%),' +
      'linear-gradient(-45deg, rgba(128,128,128,0.22) 25%, transparent 25%),' +
      'linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.22) 75%),' +
      'linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.22) 75%)',
    swatchSize: '10px 10px'
  },
  lody: {
    label: 'Deep Sea',
    css:
      'radial-gradient(52% 38% at 18% 12%, rgba(53,200,176,0.45), transparent 70%),' +
      'radial-gradient(48% 36% at 86% 16%, rgba(47,119,191,0.5), transparent 70%),' +
      'radial-gradient(70% 55% at 68% 96%, rgba(31,79,127,0.65), transparent 75%),' +
      'radial-gradient(120% 100% at 50% 50%, transparent 55%, rgba(2,10,18,0.55) 100%),' +
      'linear-gradient(165deg, #0a1c2b 0%, #0c2438 55%, #081626 100%)'
  },
  welcome: {
    label: 'Shallow',
    css:
      'linear-gradient(90deg, rgba(25,58,68,.14) 1px, transparent 1px),' +
      'radial-gradient(ellipse at 18% 18%, rgba(255,255,255,.58), transparent 46%),' +
      'radial-gradient(ellipse at 82% 72%, rgba(42,93,111,.13), transparent 56%),' +
      'linear-gradient(180deg, rgba(255,255,255,.2), rgba(33,68,79,.06)),' +
      '#dce5e7',
    backgroundSize: '88px 100%, auto, auto, auto, auto'
  },
  aurora: {
    label: 'Aurora',
    css: 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 45%, #db2777 100%)'
  },
  ocean: {
    label: 'Ocean',
    css: 'linear-gradient(135deg, #0369a1 0%, #0891b2 50%, #34d399 100%)'
  },
  sunset: {
    label: 'Sunset',
    css: 'linear-gradient(135deg, #9a3412 0%, #ea580c 45%, #f59e0b 100%)'
  }
}

export const LIGHT_BACKDROPS = new Set(['welcome'])

export const CARD_PALETTES = {
  light: {
    cardBg: '#ffffff',
    fg: '#111827',
    mutedFg: '#64748b',
    accentFg: '#0284c7',
    border: 'rgba(15, 23, 42, 0.10)',
    cardRing: 'rgba(0, 0, 0, 0.06)',
    promptBg: 'rgba(15, 23, 42, 0.045)',
    promptBorder: 'rgba(15, 23, 42, 0.07)',
    inlineCodeBg: 'rgba(15, 23, 42, 0.06)',
    inlineCodeFg: '#0f172a',
    codeBlockBg: '#f6f8fa',
    codeBlockBorder: 'rgba(15, 23, 42, 0.09)',
    codeLabelFg: '#64748b',
    codeFg: '#1f2937',
    quoteBar: 'rgba(15, 23, 42, 0.24)',
    tableHeaderBg: 'rgba(15, 23, 42, 0.04)',
    tableBorder: 'rgba(15, 23, 42, 0.11)',
    markBg: '#0f172a',
    markFg: '#f8fafc',
    markAccent: '#2dd4bf'
  },
  dark: {
    cardBg: '#14171d',
    fg: '#f1f5f9',
    mutedFg: '#94a3b8',
    accentFg: '#38bdf8',
    border: 'rgba(255, 255, 255, 0.10)',
    cardRing: 'rgba(255, 255, 255, 0.10)',
    promptBg: 'rgba(241, 245, 249, 0.055)',
    promptBorder: 'rgba(241, 245, 249, 0.09)',
    inlineCodeBg: 'rgba(255, 255, 255, 0.09)',
    inlineCodeFg: '#e2e8f0',
    codeBlockBg: '#0c0f14',
    codeBlockBorder: 'rgba(255, 255, 255, 0.09)',
    codeLabelFg: '#94a3b8',
    codeFg: '#dbe4f0',
    quoteBar: 'rgba(241, 245, 249, 0.26)',
    tableHeaderBg: 'rgba(255, 255, 255, 0.055)',
    tableBorder: 'rgba(255, 255, 255, 0.11)',
    markBg: '#e2e8f0',
    markFg: '#0f172a',
    markAccent: '#14b8a6'
  }
}

export const SIGN_OFF_LABEL = 'orca · share-card'

// Official Orca logo geometry copied verbatim from Orca's bundled resources/logo.svg
export const ORCA_LOGO_VIEWBOX_W = 318.60232
export const ORCA_LOGO_VIEWBOX_H = 202.66667
export const ORCA_LOGO_OFFSET_X = -6.6666669
export const ORCA_LOGO_OFFSET_Y = -70.666669
export const ORCA_LOGO_PATH =
  'm 177.81311,248.33334 c 23.82304,-41.29793 40.54045,-66.84626 49.51207,-75.66667 6.81685,-6.70196 10.07373,-8.7374 20.07265,-12.54475 34.57822,-13.16655 61.04674,-26.78733 72.37222,-37.24295 9.62924,-8.88966 9.34286,-9.01142 -23.43671,-9.964 -35.71756,-1.03796 -43.72989,0.42119 -62.17546,11.323 -16.72118,9.88265 -34.20103,30.11225 -42.74704,49.47157 -2.57353,5.82985 -14.81294,44.3056 -27.96399,87.90747 -2.86036,9.48343 -3.02466,11.71633 -0.86213,11.71633 0.44382,0 7.29659,-11.25 15.22839,-25 z m -65.14644,-8.32267 C 120,239.3326 130.5,237.50979 136,235.95998 c 5.5,-1.5498 12.25,-3.13783 15,-3.52895 2.75,-0.39111 5,-0.95485 5,-1.25275 0,-0.29789 2.15135,-7.58487 4.78078,-16.19328 8.49209,-27.80201 12.21334,-40.41629 21.13747,-71.65166 4.81891,-16.86667 11.23502,-39.185 14.25802,-49.596301 5.12803,-17.66103 5.74763,-23.07037 2.64253,-23.07037 -1.84887,0 -4.07048,6.908293 -16.72243,52.000001 -21.78975,77.65896 -20.80806,74.74393 -26.84794,79.72251 -7.5925,6.25838 -25.03916,14.82524 -36.10856,17.73044 -17.0947,4.48656 -33.410599,3.86724 -53.116765,-2.01622 -18.569242,-5.54403 -23.142662,-5.80284 -33.639754,-1.9037 -5.875424,2.18242 -9.864152,5.04363 -16.716684,11.99127 -4.95,5.0187 -9.0000001,10.02884 -9.0000001,11.13364 0,1.75174 5.9276921,2.00299 46.3333351,1.96383 25.483334,-0.0247 52.333338,-0.59969 59.666668,-1.27777 z M 252.69513,104.63708 c 12.18267,-3.48651 15.77304,-7.895503 9.63821,-11.835773 -10.19296,-6.546726 -36.19849,-1.77301 -41.19436,7.561863 -1.2556,2.3461 -0.98698,3.2037 1.68353,5.375 2.69471,2.19098 4.59991,2.47691 12.53928,1.88189 5.14899,-0.3859 12.94899,-1.72824 17.33334,-2.98298 z'

const AGENT_DISPLAY_NAMES = {
  claude: 'Claude',
  'claude-code': 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  gemini: 'Gemini',
  pi: 'Pi',
  opencode: 'OpenCode',
  opencode2: 'OpenCode',
  qoder: 'Qoder',
  'qoder-cn': 'Qoder',
  devin: 'Devin',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  grok: 'Grok',
  cursor: 'Cursor',
  aider: 'Aider',
  goose: 'Goose'
}

export function formatAgentName(raw) {
  const cleaned = String(raw || '').trim()
  if (!cleaned) return 'Agent'
  const lower = cleaned.toLowerCase()
  if (AGENT_DISPLAY_NAMES[lower]) return AGENT_DISPLAY_NAMES[lower]
  return cleaned
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export const MOCK_CARD = {
  title: 'Share Card · Markdown Preview',
  agent: 'antigravity',
  meta: {
    name: 'Orca · Antigravity',
    params: ['Chat', '2x PNG'],
    date: '2026-12-25'
  },
  messages: [
    {
      id: 'm1',
      role: 'user',
      text: 'Summarize how Share Card renders and exports a conversation.'
    },
    {
      id: 'm2',
      role: 'assistant',
      text:
        '> Adapted from **Lody**\'s share-card layout into Orca with live DOM preview and crisp `2x` Canvas export.\n\n' +
        '### Export Options\n\n' +
        '| Action | Destination | Notes |\n' +
        '| --- | --- | --- |\n' +
        '| **Copy** | System clipboard | macOS, Linux & Windows |\n' +
        '| **Save As…** | Native save dialog | Remembers last folder |\n\n' +
        '1. Follow the active local or paired-server session automatically\n' +
        '2. Pick turns via search, Q&A groups, or *Paste* mode for older history\n' +
        '3. Export a clean PNG with isolated **Light / Dark** themes\n\n' +
        '```ts\n' +
        "const card = await orca.plugin.request('share.syncActive', { followActive: true });\n" +
        'console.log(card.activeEnvironment, card.sessions.length);\n' +
        '```'
    }
  ]
}

export function buildCardData({ title, messages, meta }) {
  return {
    title: typeof title === 'string' ? title.trim() : '',
    messages: Array.isArray(messages)
      ? messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim().length > 0)
      : [],
    meta: {
      name: meta?.name || 'Orca Agent',
      params: Array.isArray(meta?.params) ? meta.params.filter(Boolean) : [],
      date: meta?.date || new Date().toISOString().slice(0, 10)
    }
  }
}

export function normalizeState(raw = {}) {
  const preset = raw.preset === 'post' ? 'post' : 'chat'
  const theme = raw.theme === 'light' ? 'light' : 'dark'
  const backdrop = CHAT_SHARE_BACKDROPS.includes(raw.backdrop) ? raw.backdrop : 'lody'
  const fallbackMat = DEFAULT_MAT[preset]
  const parsedMat = Number.isFinite(Number(raw.mat)) ? Number(raw.mat) : fallbackMat
  const snappedMat = Math.round(parsedMat / MAT_STEP) * MAT_STEP
  const mat = Math.max(MIN_MAT, Math.min(MAX_MAT, snappedMat))
  return { preset, theme, backdrop, mat }
}
