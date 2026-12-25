// Pure Canvas 2D exporter for Share Card (2x DPR PNG via canvas.toDataURL).
// Renders headings, paragraphs, bold/italic/code/link inline runs, bullets, ordered lists,
// blockquotes, pipe tables (with cell wrapping), horizontal rules, and fenced code blocks.
// Layout dimensions and backdrops match Lody's Apache-2.0 Share Card spec (see ../NOTICE).

import {
  BODY_FONT_SIZE,
  CARD_PALETTES,
  LAYOUT,
  LIGHT_BACKDROPS,
  MIN_SIGN_OFF_MAT,
  MOCK_CARD,
  SIGN_OFF_LABEL,
  normalizeState
} from './card-design.mjs'
import { parseInlineRuns, parseMarkdownBlocks } from './markdown.mjs'

const SANS_STACK = 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif'
const MONO_STACK = 'ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace'
const NO_LINE_START_RE = /^[，。！？；：、）】》」』”’.,!?;:)\]]+$/

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function drawOrcaMark(ctx, x, y, size, palette, inverted = false) {
  const r = size * 0.28
  roundRectPath(ctx, x, y, size, size, r)
  ctx.fillStyle = inverted ? 'rgba(255,255,255,0.18)' : palette.markBg
  ctx.fill()

  ctx.strokeStyle = inverted ? '#ffffff' : palette.markFg
  ctx.lineWidth = Math.max(1.2, size * 0.1)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(x + size * 0.28, y + size * 0.62)
  ctx.quadraticCurveTo(x + size * 0.5, y + size * 0.24, x + size * 0.72, y + size * 0.56)
  ctx.stroke()

  ctx.fillStyle = palette.markAccent
  ctx.beginPath()
  ctx.arc(x + size * 0.62, y + size * 0.64, Math.max(1.5, size * 0.11), 0, Math.PI * 2)
  ctx.fill()
}

function drawLinearGradient(ctx, w, h, angleDeg, stops) {
  const rad = ((angleDeg - 90) * Math.PI) / 180
  const half = (Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad))) / 2
  const cx = w / 2
  const cy = h / 2
  const grad = ctx.createLinearGradient(
    cx - Math.cos(rad) * half,
    cy - Math.sin(rad) * half,
    cx + Math.cos(rad) * half,
    cy + Math.sin(rad) * half
  )
  for (const [offset, color] of stops) grad.addColorStop(offset, color)
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, w, h)
}

function drawEllipticalGlow(ctx, cx, cy, rx, ry, innerColor, outerColor = 'rgba(0,0,0,0)') {
  ctx.save()
  ctx.translate(cx, cy)
  ctx.scale(rx, ry)
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  g.addColorStop(0, innerColor)
  g.addColorStop(1, outerColor)
  ctx.fillStyle = g
  ctx.fillRect(-1.5, -1.5, 3, 3)
  ctx.restore()
}

function paintBackdrop(ctx, backdrop, w, h) {
  if (backdrop === 'none') {
    ctx.clearRect(0, 0, w, h)
    return
  }
  if (backdrop === 'aurora') {
    drawLinearGradient(ctx, w, h, 135, [
      [0, '#4f46e5'],
      [0.45, '#7c3aed'],
      [1, '#db2777']
    ])
    return
  }
  if (backdrop === 'ocean') {
    drawLinearGradient(ctx, w, h, 135, [
      [0, '#0369a1'],
      [0.5, '#0891b2'],
      [1, '#34d399']
    ])
    return
  }
  if (backdrop === 'sunset') {
    drawLinearGradient(ctx, w, h, 135, [
      [0, '#9a3412'],
      [0.45, '#ea580c'],
      [1, '#f59e0b']
    ])
    return
  }
  if (backdrop === 'welcome') {
    ctx.fillStyle = '#dce5e7'
    ctx.fillRect(0, 0, w, h)
    drawLinearGradient(ctx, w, h, 180, [
      [0, 'rgba(255,255,255,0.20)'],
      [1, 'rgba(33,68,79,0.06)']
    ])
    drawEllipticalGlow(ctx, w * 0.18, h * 0.18, w * 0.42, h * 0.36, 'rgba(255,255,255,0.58)')
    drawEllipticalGlow(ctx, w * 0.82, h * 0.72, w * 0.48, h * 0.42, 'rgba(42,93,111,0.13)')
    ctx.fillStyle = 'rgba(25,58,68,0.14)'
    for (let x = 0; x < w; x += 88) {
      ctx.fillRect(x, 0, 1, h)
    }
    return
  }
  drawLinearGradient(ctx, w, h, 165, [
    [0, '#0a1c2b'],
    [0.55, '#0c2438'],
    [1, '#081626']
  ])
  drawEllipticalGlow(ctx, w * 0.18, h * 0.12, w * 0.52, h * 0.38, 'rgba(53,200,176,0.45)')
  drawEllipticalGlow(ctx, w * 0.86, h * 0.16, w * 0.48, h * 0.36, 'rgba(47,119,191,0.50)')
  drawEllipticalGlow(ctx, w * 0.68, h * 0.96, w * 0.70, h * 0.55, 'rgba(31,79,127,0.65)')
  const vig = ctx.createRadialGradient(
    w * 0.5,
    h * 0.5,
    Math.min(w, h) * 0.3,
    w * 0.5,
    h * 0.5,
    Math.hypot(w, h) * 0.58
  )
  vig.addColorStop(0, 'rgba(2,10,18,0)')
  vig.addColorStop(1, 'rgba(2,10,18,0.55)')
  ctx.fillStyle = vig
  ctx.fillRect(0, 0, w, h)
}

function fontForToken(kind, fontSize, baseWeight = '400', bold = false) {
  if (kind === 'code') return `${bold ? '700' : '500'} ${Math.max(10.5, fontSize - 1.5)}px ${MONO_STACK}`
  if (kind === 'bold') return `600 ${fontSize}px ${SANS_STACK}`
  if (kind === 'italic') return `italic ${baseWeight} ${fontSize}px ${SANS_STACK}`
  return `${baseWeight} ${fontSize}px ${SANS_STACK}`
}

function tokenizeForWrap(runs) {
  const tokens = []
  for (const run of runs) {
    if (run.kind === 'code') {
      tokens.push({ kind: 'code', bold: Boolean(run.bold), text: run.text, isSpace: false })
      continue
    }
    const parts =
      run.text.match(
        /(\s+|[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]|[^\s\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+)/g
      ) || []
    for (const part of parts) {
      tokens.push({ kind: run.kind, text: part, isSpace: /^\s+$/.test(part) })
    }
  }
  return tokens
}

function measureToken(ctx, tok, fontSize, baseWeight = '400') {
  ctx.font = fontForToken(tok.kind, fontSize, baseWeight, Boolean(tok.bold))
  const extra = tok.kind === 'code' ? 8 : 0
  return ctx.measureText(tok.text).width + extra
}

function layoutRichLines(ctx, text, maxWidth, fontSize, baseWeight = '400') {
  const lines = []
  const hardLines = String(text || '').split('\n')
  for (const hardLine of hardLines) {
    const runs = parseInlineRuns(hardLine)
    const tokens = tokenizeForWrap(runs)
    let line = []
    let lineW = 0

    for (const tok of tokens) {
      const w = measureToken(ctx, tok, fontSize, baseWeight)
      if (line.length === 0 && tok.isSpace) continue

      if (line.length > 0 && lineW + w > maxWidth && !NO_LINE_START_RE.test(tok.text)) {
        while (line.length > 0 && line[line.length - 1].isSpace) line.pop()
        lines.push(line)
        line = []
        lineW = 0
        if (tok.isSpace) continue
      }

      if (w > maxWidth && tok.text.length > 1) {
        let chunk = ''
        for (const ch of tok.text) {
          const testTok = { ...tok, text: chunk + ch }
          if (chunk && measureToken(ctx, testTok, fontSize, baseWeight) > maxWidth) {
            lines.push([{ ...tok, text: chunk }])
            chunk = ch
          } else {
            chunk += ch
          }
        }
        if (chunk) {
          const rest = { ...tok, text: chunk }
          line.push(rest)
          lineW += measureToken(ctx, rest, fontSize, baseWeight)
        }
        continue
      }

      line.push(tok)
      lineW += w
    }
    if (line.length > 0) {
      while (line.length > 0 && line[line.length - 1].isSpace) line.pop()
      if (line.length > 0) lines.push(line)
    } else if (hardLines.length > 1) {
      lines.push([])
    }
  }
  return lines
}

function measureLineWidth(ctx, line, fontSize, baseWeight = '400') {
  let sum = 0
  for (const tok of line) sum += measureToken(ctx, tok, fontSize, baseWeight)
  return sum
}

function drawRichLines(ctx, lines, x, startY, lineHeight, fontSize, palette, options = {}) {
  const { color = palette.fg, baseWeight = '400', align = 'left', maxWidth = 0 } = options
  let y = startY
  ctx.textBaseline = 'top'
  for (const line of lines) {
    let cx = x
    if (align === 'center' && maxWidth > 0) {
      cx = x + Math.max(0, (maxWidth - measureLineWidth(ctx, line, fontSize, baseWeight)) / 2)
    } else if (align === 'right' && maxWidth > 0) {
      cx = x + Math.max(0, maxWidth - measureLineWidth(ctx, line, fontSize, baseWeight))
    }

    for (const tok of line) {
      ctx.font = fontForToken(tok.kind, fontSize, baseWeight, Boolean(tok.bold))
      if (tok.kind === 'code') {
        const textW = ctx.measureText(tok.text).width
        const chipW = textW + 8
        const chipH = fontSize + 3
        roundRectPath(ctx, cx, y + 1, chipW, chipH, 5)
        ctx.fillStyle = palette.inlineCodeBg
        ctx.fill()
        ctx.fillStyle = palette.inlineCodeFg
        ctx.fillText(tok.text, cx + 4, y + 2.5)
        cx += chipW
      } else if (tok.kind === 'link') {
        const w = ctx.measureText(tok.text).width
        ctx.fillStyle = palette.accentFg
        ctx.fillText(tok.text, cx, y + 2)
        ctx.fillRect(cx, y + fontSize + 2, w, 1)
        cx += w
      } else {
        ctx.fillStyle = color
        ctx.fillText(tok.text, cx, y + 2)
        cx += ctx.measureText(tok.text).width
      }
    }
    y += lineHeight
  }
  return y
}

function wrapCodeLine(ctx, line, maxWidth, fontSize) {
  ctx.font = `400 ${fontSize}px ${MONO_STACK}`
  if (line.length === 0) return ['']
  const out = []
  let current = ''
  for (const ch of line) {
    if (current && ctx.measureText(current + ch).width > maxWidth) {
      out.push(current)
      current = ch
    } else {
      current += ch
    }
  }
  if (current) out.push(current)
  return out
}

function truncateSingleLine(ctx, text, maxWidth, font) {
  const raw = String(text || '')
  if (!raw || maxWidth <= 0) return ''
  ctx.font = font
  if (ctx.measureText(raw).width <= maxWidth) return raw
  const chars = Array.from(raw)
  let out = ''
  for (const ch of chars) {
    if (out && ctx.measureText(`${out}${ch}…`).width > maxWidth) break
    out += ch
  }
  return `${out || chars[0]}…`
}

function wrapPlainLines(ctx, text, maxWidth, font, maxLines = 2) {
  ctx.font = font
  const chars = Array.from(text)
  const lines = []
  let cur = ''
  for (const ch of chars) {
    if (cur && ctx.measureText(cur + ch).width > maxWidth) {
      lines.push(cur)
      cur = ch
      if (lines.length === maxLines) {
        let last = lines[maxLines - 1]
        while (last.length > 1 && ctx.measureText(last + '…').width > maxWidth) {
          last = last.slice(0, -1)
        }
        lines[maxLines - 1] = last + '…'
        return lines
      }
    } else {
      cur += ch
    }
  }
  if (cur) lines.push(cur)
  return lines
}

function planBlocks(ctx, blocks, maxWidth, startY, bodyLH, codeFontSize, codeLH) {
  const planned = []
  let cursorY = startY

  blocks.forEach((block, bi) => {
    if (bi > 0) cursorY += block.type === 'heading' ? 16 : 12

    if (block.type === 'heading') {
      const size = block.level === 1 ? 18 : block.level === 2 ? 16.5 : 15
      const lh = Math.round(size * 1.38)
      const lines = layoutRichLines(ctx, block.text, maxWidth, size, '600')
      planned.push({ type: 'heading', y: cursorY, size, lh, lines })
      cursorY += lines.length * lh
    } else if (block.type === 'paragraph') {
      const lines = layoutRichLines(ctx, block.text, maxWidth, BODY_FONT_SIZE)
      planned.push({ type: 'paragraph', y: cursorY, lines })
      cursorY += Math.max(1, lines.length) * bodyLH
    } else if (block.type === 'hr') {
      planned.push({ type: 'hr', y: cursorY + 4 })
      cursorY += 9
    } else if (block.type === 'blockquote') {
      const barPad = 14
      const lines = layoutRichLines(ctx, block.text, maxWidth - barPad, BODY_FONT_SIZE - 0.5)
      const lh = Math.round((BODY_FONT_SIZE - 0.5) * 1.56)
      const h = Math.max(lh, lines.length * lh)
      planned.push({ type: 'blockquote', y: cursorY, h, barPad, lh, fontSize: BODY_FONT_SIZE - 0.5, lines })
      cursorY += h
    } else if (block.type === 'bullets') {
      const indent = 16
      const items = []
      block.items.forEach((item, ii) => {
        if (ii > 0) cursorY += 6
        const lines = layoutRichLines(ctx, item, maxWidth - indent, BODY_FONT_SIZE)
        items.push({ y: cursorY, lines })
        cursorY += Math.max(1, lines.length) * bodyLH
      })
      planned.push({ type: 'bullets', indent, items })
    } else if (block.type === 'ordered') {
      const maxNum = block.start + Math.max(0, block.items.length - 1)
      ctx.font = `600 ${BODY_FONT_SIZE - 1}px ${MONO_STACK}`
      const indent = Math.max(24, Math.ceil(ctx.measureText(`${maxNum}. `).width) + 6)
      const items = []
      block.items.forEach((item, ii) => {
        if (ii > 0) cursorY += 6
        const lines = layoutRichLines(ctx, item, maxWidth - indent, BODY_FONT_SIZE)
        items.push({ y: cursorY, num: block.start + ii, lines })
        cursorY += Math.max(1, lines.length) * bodyLH
      })
      planned.push({ type: 'ordered', indent, items })
    } else if (block.type === 'table') {
      const colCount = block.headers.length
      const cellFontSize = maxWidth < 360 ? 11.5 : 12.5
      const cellLH = Math.round(cellFontSize * 1.48)
      const cellPadX = maxWidth < 360 ? 7 : 10
      const cellPadY = maxWidth < 360 ? 6 : 7
      const colW = maxWidth / Math.max(1, colCount)

      const measureRow = (cells, weight) => {
        const cellLines = cells.map((cell) =>
          layoutRichLines(ctx, cell, Math.max(24, colW - cellPadX * 2), cellFontSize, weight)
        )
        const maxLines = Math.max(1, ...cellLines.map((cl) => cl.length))
        return { cellLines, h: maxLines * cellLH + cellPadY * 2 }
      }

      const header = measureRow(block.headers, '600')
      const rows = block.rows.map((r) => measureRow(r, '400'))
      const h = header.h + rows.reduce((acc, r) => acc + r.h, 0)
      planned.push({
        type: 'table',
        y: cursorY,
        h,
        colW,
        colCount,
        align: block.align,
        cellFontSize,
        cellLH,
        cellPadX,
        cellPadY,
        header,
        rows
      })
      cursorY += h
    } else if (block.type === 'code') {
      const padX = 14
      const headerH = block.lang ? 26 : 12
      const padBottom = 12
      const rawLines = block.code.split('\n')
      const wrapped = []
      for (const raw of rawLines) {
        wrapped.push(...wrapCodeLine(ctx, raw, maxWidth - padX * 2, codeFontSize))
      }
      const h = headerH + wrapped.length * codeLH + padBottom
      planned.push({
        type: 'code',
        y: cursorY,
        h,
        lang: block.lang || '',
        padX,
        headerH,
        lines: wrapped
      })
      cursorY += h
    }
  })

  return { planned, endY: cursorY }
}

function drawPlannedBlocks(ctx, planned, left, cardY, maxWidth, bodyLH, codeFontSize, codeLH, palette) {
  for (const block of planned) {
    if (block.type === 'heading') {
      drawRichLines(ctx, block.lines, left, cardY + block.y, block.lh, block.size, palette, {
        baseWeight: '600'
      })
    } else if (block.type === 'paragraph') {
      drawRichLines(ctx, block.lines, left, cardY + block.y, bodyLH, BODY_FONT_SIZE, palette)
    } else if (block.type === 'hr') {
      ctx.fillStyle = palette.border
      ctx.fillRect(left, cardY + block.y, maxWidth, 1)
    } else if (block.type === 'blockquote') {
      roundRectPath(ctx, left, cardY + block.y + 2, 3, Math.max(8, block.h - 4), 2)
      ctx.fillStyle = palette.quoteBar
      ctx.fill()
      drawRichLines(
        ctx,
        block.lines,
        left + block.barPad,
        cardY + block.y,
        block.lh,
        block.fontSize,
        palette,
        { color: palette.mutedFg }
      )
    } else if (block.type === 'bullets') {
      for (const item of block.items) {
        ctx.fillStyle = palette.mutedFg
        ctx.beginPath()
        ctx.arc(left + 5, cardY + item.y + Math.round(bodyLH * 0.48), 2.3, 0, Math.PI * 2)
        ctx.fill()
        drawRichLines(ctx, item.lines, left + block.indent, cardY + item.y, bodyLH, BODY_FONT_SIZE, palette)
      }
    } else if (block.type === 'ordered') {
      for (const item of block.items) {
        ctx.font = `600 ${BODY_FONT_SIZE - 1}px ${MONO_STACK}`
        ctx.fillStyle = palette.mutedFg
        ctx.textBaseline = 'top'
        ctx.fillText(`${item.num}.`, left, cardY + item.y + 2.5)
        drawRichLines(ctx, item.lines, left + block.indent, cardY + item.y, bodyLH, BODY_FONT_SIZE, palette)
      }
    } else if (block.type === 'table') {
      const tx = left
      const ty = cardY + block.y
      ctx.save()
      roundRectPath(ctx, tx, ty, maxWidth, block.h, 8)
      ctx.clip()

      // Header background
      ctx.fillStyle = palette.tableHeaderBg
      ctx.fillRect(tx, ty, maxWidth, block.header.h)

      let ry = ty
      const drawRow = (row, weight, isHeader) => {
        row.cellLines.forEach((lines, ci) => {
          const cx = tx + ci * block.colW + block.cellPadX
          const innerW = Math.max(12, block.colW - block.cellPadX * 2)
          drawRichLines(ctx, lines, cx, ry + block.cellPadY, block.cellLH, block.cellFontSize, palette, {
            baseWeight: weight,
            align: block.align[ci] || 'left',
            maxWidth: innerW
          })
          if (ci > 0) {
            ctx.fillStyle = palette.tableBorder
            ctx.fillRect(tx + ci * block.colW, ry, 1, row.h)
          }
        })
        ry += row.h
        if (isHeader || ry < ty + block.h - 0.5) {
          ctx.fillStyle = palette.tableBorder
          ctx.fillRect(tx, ry - 0.5, maxWidth, 1)
        }
      }

      drawRow(block.header, '600', true)
      block.rows.forEach((row) => drawRow(row, '400', false))
      ctx.restore()

      roundRectPath(ctx, tx + 0.5, ty + 0.5, maxWidth - 1, block.h - 1, 8)
      ctx.strokeStyle = palette.tableBorder
      ctx.lineWidth = 1
      ctx.stroke()
    } else if (block.type === 'code') {
      roundRectPath(ctx, left, cardY + block.y, maxWidth, block.h, 10)
      ctx.fillStyle = palette.codeBlockBg
      ctx.fill()
      ctx.strokeStyle = palette.codeBlockBorder
      ctx.lineWidth = 1
      ctx.stroke()

      if (block.lang) {
        ctx.font = `600 10px ${MONO_STACK}`
        ctx.fillStyle = palette.codeLabelFg
        ctx.textBaseline = 'top'
        ctx.textAlign = 'right'
        ctx.fillText(block.lang.toUpperCase(), left + maxWidth - block.padX, cardY + block.y + 8)
        ctx.textAlign = 'left'
      }

      ctx.font = `400 ${codeFontSize}px ${MONO_STACK}`
      ctx.fillStyle = palette.codeFg
      ctx.textBaseline = 'top'
      block.lines.forEach((ln, idx) => {
        ctx.fillText(ln, left + block.padX, cardY + block.y + block.headerH + idx * codeLH)
      })
    }
  }
}

function messageBlocks(msg) {
  if (Array.isArray(msg.blocks)) return msg.blocks
  return parseMarkdownBlocks(msg.text || '')
}

function planCard(ctx, state, card) {
  const layout = LAYOUT[state.preset]
  const matPx = state.backdrop === 'none' ? 0 : state.mat
  const signOffOnMat = state.backdrop !== 'none' && matPx >= MIN_SIGN_OFF_MAT
  const contentW = layout.width - layout.gutterPx * 2
  const bodyLH = Math.round(BODY_FONT_SIZE * 1.58)
  const titleLH = Math.round(layout.titleSizePx * 1.375)
  const codeFontSize = 12.5
  const codeLH = 19

  let cursorY = layout.topPx

  const titleLines = card.title
    ? wrapPlainLines(ctx, card.title, contentW, `600 ${layout.titleSizePx}px ${SANS_STACK}`, 2)
    : []
  const titlePlan = titleLines.length ? { y: cursorY, lines: titleLines, lh: titleLH } : null
  if (titlePlan) {
    cursorY += titleLines.length * titleLH + layout.afterTitlePx
  }

  const messagePlans = []
  card.messages.forEach((msg, index) => {
    const prev = index === 0 ? null : card.messages[index - 1]
    if (prev) {
      cursorY +=
        msg.role === 'assistant' && prev.role === 'user' ? layout.replyGapPx : layout.exchangeGapPx
    }

    const blocks = messageBlocks(msg)
    if (msg.role === 'user') {
      const innerW = contentW - layout.promptPadXPx * 2
      const { planned, endY } = planBlocks(
        ctx,
        blocks,
        innerW,
        layout.promptPadYPx,
        bodyLH,
        codeFontSize,
        codeLH
      )
      const h = endY + layout.promptPadYPx
      messagePlans.push({ role: 'user', y: cursorY, h, innerW, planned })
      cursorY += h
    } else {
      const { planned, endY } = planBlocks(
        ctx,
        blocks,
        contentW,
        cursorY,
        bodyLH,
        codeFontSize,
        codeLH
      )
      messagePlans.push({ role: 'assistant', y: cursorY, planned })
      cursorY = endY
    }
  })

  cursorY += layout.bottomPx
  const captionBandY = cursorY
  const captionBandH = layout.captionPadYPx * 2 + 34
  const cardHeight = captionBandY + captionBandH

  const signOffH = signOffOnMat ? layout.signatureGapPx + 18 : 0
  const totalW = layout.width + matPx * 2
  const totalH = cardHeight + matPx * 2 + signOffH

  return {
    layout,
    matPx,
    signOffOnMat,
    contentW,
    bodyLH,
    codeFontSize,
    codeLH,
    titlePlan,
    messagePlans,
    captionBandY,
    captionBandH,
    cardHeight,
    totalW,
    totalH
  }
}

export function renderShareCardToCanvas(rawState, card = MOCK_CARD, scale = 2) {
  const state = normalizeState(rawState)
  const palette = CARD_PALETTES[state.theme]

  const measureCanvas = document.createElement('canvas')
  const mctx = measureCanvas.getContext('2d')
  const plan = planCard(mctx, state, card)

  const canvas = document.createElement('canvas')
  canvas.width = Math.round(plan.totalW * scale)
  canvas.height = Math.round(plan.totalH * scale)
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)

  paintBackdrop(ctx, state.backdrop, plan.totalW, plan.totalH)

  const cardX = plan.matPx
  const cardY = plan.matPx
  const cardW = plan.layout.width
  const cardH = plan.cardHeight

  if (plan.signOffOnMat) {
    ctx.save()
    ctx.shadowColor = 'rgba(2, 10, 18, 0.42)'
    ctx.shadowBlur = 32
    ctx.shadowOffsetY = 14
    roundRectPath(ctx, cardX, cardY, cardW, cardH, plan.layout.radiusPx)
    ctx.fillStyle = palette.cardBg
    ctx.fill()
    ctx.restore()
  }

  ctx.save()
  roundRectPath(ctx, cardX, cardY, cardW, cardH, plan.layout.radiusPx)
  ctx.fillStyle = palette.cardBg
  ctx.fill()
  ctx.clip()

  const left = cardX + plan.layout.gutterPx

  if (plan.titlePlan) {
    ctx.font = `600 ${plan.layout.titleSizePx}px ${SANS_STACK}`
    ctx.fillStyle = palette.fg
    ctx.textBaseline = 'top'
    plan.titlePlan.lines.forEach((line, i) => {
      ctx.fillText(line, left, cardY + plan.titlePlan.y + i * plan.titlePlan.lh)
    })
  }

  for (const msg of plan.messagePlans) {
    if (msg.role === 'user') {
      roundRectPath(ctx, left, cardY + msg.y, plan.contentW, msg.h, plan.layout.promptRadiusPx)
      ctx.fillStyle = palette.promptBg
      ctx.fill()
      ctx.strokeStyle = palette.promptBorder
      ctx.lineWidth = 1
      ctx.stroke()

      drawPlannedBlocks(
        ctx,
        msg.planned,
        left + plan.layout.promptPadXPx,
        cardY + msg.y,
        msg.innerW,
        plan.bodyLH,
        plan.codeFontSize,
        plan.codeLH,
        palette
      )
    } else {
      drawPlannedBlocks(
        ctx,
        msg.planned,
        left,
        cardY,
        plan.contentW,
        plan.bodyLH,
        plan.codeFontSize,
        plan.codeLH,
        palette
      )
    }
  }

  // Caption band
  const capY = cardY + plan.captionBandY
  ctx.strokeStyle = palette.border
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(cardX, capY + 0.5)
  ctx.lineTo(cardX + cardW, capY + 0.5)
  ctx.stroke()

  const markSize = 24
  const capCenterY = capY + plan.captionBandH / 2
  drawOrcaMark(ctx, left, capCenterY - markSize / 2, markSize, palette, false)

  const rightX = cardX + cardW - plan.layout.gutterPx
  const rightMaxW = Math.floor(plan.contentW * 0.48)
  const rawParamsText = (card.meta.params || []).filter(Boolean).join(' · ')
  const paramsFont = `500 11px ${SANS_STACK}`
  const dateFont = `400 10.5px ${SANS_STACK}`
  const paramsText = rawParamsText ? truncateSingleLine(ctx, rawParamsText, rightMaxW, paramsFont) : ''
  const dateText = card.meta.date ? truncateSingleLine(ctx, card.meta.date, rightMaxW, dateFont) : ''

  let rightColW = 0
  if (paramsText) {
    ctx.font = paramsFont
    rightColW = Math.max(rightColW, ctx.measureText(paramsText).width)
  }
  if (dateText) {
    ctx.font = dateFont
    rightColW = Math.max(rightColW, ctx.measureText(dateText).width)
  }

  const nameX = left + markSize + 10
  const nameMaxW = Math.max(60, plan.contentW - markSize - 10 - (rightColW > 0 ? rightColW + 10 : 0))
  const nameFont = `600 12.5px ${SANS_STACK}`
  const safeName = truncateSingleLine(ctx, card.meta.name, nameMaxW, nameFont)

  ctx.textBaseline = 'top'
  ctx.font = nameFont
  ctx.fillStyle = palette.fg
  if (plan.signOffOnMat) {
    ctx.fillText(safeName, nameX, capCenterY - 8)
  } else {
    ctx.fillText(safeName, nameX, capCenterY - 14)
    ctx.font = dateFont
    ctx.fillStyle = palette.mutedFg
    ctx.fillText(truncateSingleLine(ctx, SIGN_OFF_LABEL, nameMaxW, dateFont), nameX, capCenterY + 3)
  }

  ctx.textAlign = 'right'
  if (paramsText) {
    ctx.font = paramsFont
    ctx.fillStyle = palette.fg
    ctx.fillText(paramsText, rightX, capCenterY - (dateText ? 13 : 6))
  }
  if (dateText) {
    ctx.font = dateFont
    ctx.fillStyle = palette.mutedFg
    ctx.fillText(dateText, rightX, capCenterY + (paramsText ? 3 : -6))
  }
  ctx.textAlign = 'left'

  ctx.restore()

  roundRectPath(ctx, cardX + 0.5, cardY + 0.5, cardW - 1, cardH - 1, plan.layout.radiusPx)
  ctx.strokeStyle = palette.cardRing
  ctx.lineWidth = 1
  ctx.stroke()

  if (plan.signOffOnMat) {
    const isLightGround = LIGHT_BACKDROPS.has(state.backdrop)
    const signY = cardY + cardH + plan.layout.signatureGapPx
    ctx.font = `500 12px ${SANS_STACK}`
    const textW = ctx.measureText(SIGN_OFF_LABEL).width
    const smSize = 15
    const gap = 7
    const startX = (plan.totalW - (smSize + gap + textW)) / 2
    drawOrcaMark(ctx, startX, signY + 1, smSize, palette, !isLightGround)
    ctx.textBaseline = 'top'
    ctx.fillStyle = isLightGround ? 'rgba(32, 66, 76, 0.78)' : 'rgba(255, 255, 255, 0.85)'
    ctx.fillText(SIGN_OFF_LABEL, startX + smSize + gap, signY + 1.5)
  }

  return {
    canvas,
    logicalWidth: plan.totalW,
    logicalHeight: plan.totalH,
    pixelWidth: canvas.width,
    pixelHeight: canvas.height
  }
}

export function exportShareCardPngDataUrl(rawState, card = MOCK_CARD, scale = 2) {
  const rendered = renderShareCardToCanvas(rawState, card, scale)
  return {
    dataUrl: rendered.canvas.toDataURL('image/png'),
    width: rendered.pixelWidth,
    height: rendered.pixelHeight,
    logicalWidth: rendered.logicalWidth,
    logicalHeight: rendered.logicalHeight
  }
}
