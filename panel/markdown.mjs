// Zero-dependency Markdown block & inline parser shared by DOM preview and Canvas 2D exporter.
// Supports: headings (#..####), paragraphs, unordered lists, ordered lists, blockquotes,
// GFM pipe tables (with column alignment), fenced code blocks, horizontal rules,
// and inline **bold**, *italic*, `code`, and [label](url).

function splitTableRow(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableSeparator(line) {
  if (!line || !line.includes('|') || !line.includes('-')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0 || (cells.length < 2 && !line.trim().startsWith('|'))) return null
  const align = []
  for (const raw of cells) {
    const m = /^(:?)-+(:?)$/.exec(raw.replace(/\s+/g, ''))
    if (!m) return null
    if (m[1] && m[2]) align.push('center')
    else if (m[2]) align.push('right')
    else align.push('left')
  }
  return align
}

const FENCE_RE = /^```([a-zA-Z0-9_+#.-]*)(?:\s+[^`]*)?$/
const HEADING_RE = /^(#{1,4})\s+(.+)$/
const HR_RE = /^(?:[-*_]\s*){3,}$/
const UL_RE = /^[-*+]\s+(.*)$/
const OL_RE = /^(\d+)[.)]\s+(.*)$/
const BQ_RE = /^>\s?(.*)$/

function isBlockStart(lines, i) {
  const line = lines[i]
  const trimmed = line.trim()
  if (!trimmed) return true
  if (FENCE_RE.test(trimmed)) return true
  if (HEADING_RE.test(trimmed)) return true
  if (HR_RE.test(trimmed)) return true
  if (UL_RE.test(trimmed)) return true
  if (OL_RE.test(trimmed)) return true
  if (BQ_RE.test(trimmed)) return true
  if (i + 1 < lines.length && trimmed.includes('|') && parseTableSeparator(lines[i + 1])) return true
  return false
}

export function parseMarkdownBlocks(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return []
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    const fence = FENCE_RE.exec(trimmed)
    if (fence) {
      const lang = fence[1] || ''
      const codeLines = []
      i += 1
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // Heading
    const heading = HEADING_RE.exec(trimmed)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() })
      i += 1
      continue
    }

    // GFM pipe table
    if (i + 1 < lines.length && trimmed.includes('|')) {
      const align = parseTableSeparator(lines[i + 1])
      if (align) {
        const headers = splitTableRow(trimmed)
        const colCount = Math.max(headers.length, align.length)
        while (headers.length < colCount) headers.push('')
        while (align.length < colCount) align.push('left')
        i += 2
        const rows = []
        while (i < lines.length) {
          const rowTrim = lines[i].trim()
          if (!rowTrim || !rowTrim.includes('|')) break
          const cells = splitTableRow(rowTrim)
          while (cells.length < colCount) cells.push('')
          rows.push(cells.slice(0, colCount))
          i += 1
        }
        blocks.push({ type: 'table', headers: headers.slice(0, colCount), align, rows })
        continue
      }
    }

    // Blockquote
    if (BQ_RE.test(trimmed)) {
      const quoteLines = []
      while (i < lines.length) {
        const bq = BQ_RE.exec(lines[i].trim())
        if (!bq) break
        quoteLines.push(bq[1])
        i += 1
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n').trim() })
      continue
    }

    // Unordered list
    const ulMatch = UL_RE.exec(trimmed)
    if (ulMatch) {
      const items = []
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i].trim())
        if (!m) break
        items.push(m[1].trim())
        i += 1
      }
      blocks.push({ type: 'bullets', items })
      continue
    }

    // Ordered list
    const olMatch = OL_RE.exec(trimmed)
    if (olMatch) {
      const start = Number(olMatch[1]) || 1
      const items = []
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i].trim())
        if (!m) break
        items.push(m[2].trim())
        i += 1
      }
      blocks.push({ type: 'ordered', start, items })
      continue
    }

    // Paragraph (join consecutive plain lines with newline/space)
    const paraLines = [trimmed]
    i += 1
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

/** Parses inline **bold**, *italic*, `code`, **`bold code`**, and [label](url) into flat typed runs. */
export function parseInlineRuns(text) {
  if (typeof text !== 'string' || !text) return []
  const runs = []
  const re = /(\*\*`[^`\n]+`\*\*|`[^`]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|(?<!\*)\*[^*\n]+\*(?!\*))/g
  let last = 0
  let m
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      runs.push({ kind: 'text', text: text.slice(last, m.index) })
    }
    const token = m[0]
    if (token.startsWith('**`') && token.endsWith('`**')) {
      runs.push({ kind: 'code', bold: true, text: token.slice(3, -3) })
    } else if (token.startsWith('`')) {
      runs.push({ kind: 'code', text: token.slice(1, -1) })
    } else if (token.startsWith('**')) {
      runs.push({ kind: 'bold', text: token.slice(2, -2) })
    } else if (token.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      runs.push({ kind: 'link', text: lm ? lm[1] : token, url: lm ? lm[2] : '' })
    } else if (token.startsWith('*')) {
      runs.push({ kind: 'italic', text: token.slice(1, -1) })
    }
    last = m.index + token.length
  }
  if (last < text.length) {
    runs.push({ kind: 'text', text: text.slice(last) })
  }
  return runs
}
