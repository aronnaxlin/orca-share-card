import { assert, test } from 'orca/testing'
import { parseInlineRuns, parseMarkdownBlocks } from '../panel/markdown.mjs'

test('parses GFM pipe tables with alignment and escaped pipes', () => {
  const md = [
    '| Name | Count | Notes |',
    '| :--- | :---: | ---: |',
    '| **Alpha** | 12 | a \\| b |',
    '| `Beta` | 34 | done |'
  ].join('\n')

  const blocks = parseMarkdownBlocks(md)
  assert.equal(blocks.length, 1)
  assert.deepEqual(blocks[0], {
    type: 'table',
    headers: ['Name', 'Count', 'Notes'],
    align: ['left', 'center', 'right'],
    rows: [
      ['**Alpha**', '12', 'a | b'],
      ['`Beta`', '34', 'done']
    ]
  })
})

test('does not misparse bare horizontal rule after pipe text as a table', () => {
  const md = ['foo | bar', '---', 'next line'].join('\n')
  const blocks = parseMarkdownBlocks(md)
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[0], { type: 'paragraph', text: 'foo | bar' })
  assert.deepEqual(blocks[1], { type: 'hr' })
  assert.deepEqual(blocks[2], { type: 'paragraph', text: 'next line' })
})

test('parses blockquotes, unordered/ordered lists, and fenced code with metadata', () => {
  const md = [
    '> First quote line',
    '> Second quote line',
    '',
    '- bullet one',
    '* bullet two',
    '',
    '3) third item',
    '4) fourth item',
    '',
    '```ts title="example.ts"',
    'const x = 1;',
    '```'
  ].join('\n')

  const blocks = parseMarkdownBlocks(md)
  assert.deepEqual(blocks, [
    { type: 'blockquote', text: 'First quote line\nSecond quote line' },
    { type: 'bullets', items: ['bullet one', 'bullet two'] },
    { type: 'ordered', start: 3, items: ['third item', 'fourth item'] },
    { type: 'code', lang: 'ts', code: 'const x = 1;' }
  ])
})

test('parses bold, italic, inline code, bold-wrapped code, and links', () => {
  const runs = parseInlineRuns(
    'See **bold**, *italic*, `plain`, **`sethyuan/orca-plugin-share-card`**, and [Orca](https://onorca.dev).'
  )
  assert.deepEqual(runs, [
    { kind: 'text', text: 'See ' },
    { kind: 'bold', text: 'bold' },
    { kind: 'text', text: ', ' },
    { kind: 'italic', text: 'italic' },
    { kind: 'text', text: ', ' },
    { kind: 'code', text: 'plain' },
    { kind: 'text', text: ', ' },
    { kind: 'code', bold: true, text: 'sethyuan/orca-plugin-share-card' },
    { kind: 'text', text: ', and ' },
    { kind: 'link', text: 'Orca', url: 'https://onorca.dev' },
    { kind: 'text', text: '.' }
  ])
})
