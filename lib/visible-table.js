// Derive a compact presentation and optional integer statistics only from
// the public labels of one completed, authorized, background document read.
// No native calls, other windows, retained control targets or query language.
const literal = s => typeof s === 'string' && s.length > 0 && s.length < 160 &&
  s.trim() === s && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s)

export function summarySpec (input) {
  const bad = () => { throw Error('INVALID_ARGUMENT: summarize requires an integer column followed by exact column/value pairs. Use each column once.') }
  if (!Array.isArray(input) || input.length < 1 || input.length > 17 || input.length % 2 !== 1) bad()
  const names = new Set()
  const copy = []
  for (let i = 0; i < input.length; ++i) {
    if (!Object.hasOwn(input, i) || !literal(input[i])) bad()
    const value = input[i]
    if (i === 0 || i % 2 === 1) {
      const key = value.normalize('NFKC').toLowerCase()
      if (names.has(key)) bad()
      names.add(key)
    }
    copy.push(value)
  }
  return copy
}

// Coordinates are sorted by y then x by the UIA reader. Never bin cells by
// rounding to the nearest row: wrapped, ragged or ambiguous labels stay raw.
function layout (labels) {
  if (!Array.isArray(labels) || labels.length < 4 || labels.length > 80) return
  const lines = []
  for (const cell of labels) {
    if (!Number.isSafeInteger(cell?.x) || !Number.isSafeInteger(cell?.y) || !literal(cell.text)) return
    const last = lines.at(-1)
    if (!last || cell.y > last[0].y) lines.push([cell])
    else if (cell.y === last[0].y && cell.x > last.at(-1).x) last.push(cell)
    else return
  }
  if (lines.length < 2) return
  const first = lines[0]
  const title = first.length < lines[1].length && first.length <= 2 &&
    first.every(c => c.text === first[0].text) ? lines.shift() : null
  if (lines.length < 2) return
  const headers = lines[0].map(c => c.text)
  const width = headers.length
  if (width < 2 || !headers.every(h => /\p{L}/u.test(h)) ||
      new Set(headers.map(h => h.normalize('NFKC').toLowerCase())).size !== width ||
      !lines.every(line => line.length === width)) return
  const steps = lines.slice(1).map((r, i) => r[0].y - lines[i][0].y)
  if (Math.min(...steps) < 2 || Math.max(...steps) > Math.min(...steps) * 1.4 + 1) return
  // The center of a label can move with text width. Require unambiguous
  // separation of every column band across all rows, including the header.
  for (let i = 0; i < width; ++i) {
    const gaps = []
    if (i) gaps.push(lines[0][i].x - lines[0][i - 1].x)
    if (i + 1 < width) gaps.push(lines[0][i + 1].x - lines[0][i].x)
    const gap = Math.min(...gaps)
    if (gap < 3 || lines.some(line => Math.abs(line[i].x - lines[0][i].x) * 3 > gap)) return
  }
  return {
    ...(title && { caption: title.map(c => [c.x, c.y, c.text]) }),
    rows: lines.map(line => line.map(c => c.text)),
    y: lines.map(line => line[0].y),
    x: lines.map(line => line.map(c => c.x))
  }
}

function calculate ([header, ...rows], spec) {
  const column = spec[0], index = header.indexOf(column)
  if (index < 0) return
  const tests = []
  for (let i = 1; i < spec.length; i += 2) {
    const pos = header.indexOf(spec[i])
    if (pos < 0) return
    tests.push([pos, spec[i + 1]])
  }
  let total = 0n, min, max, minRows = [], maxRows = []
  const matchedRows = []
  for (const [i, row] of rows.entries()) {
    const value = row[index]
    if (!/^(?:0|-?[1-9][0-9]*)$/.test(value)) return
    if (!tests.every(([pos, expected]) => row[pos] === expected)) continue
    const n = BigInt(value)
    total += n
    matchedRows.push(i + 1)
    if (min === undefined || n < min) { min = n; minRows = [] }
    if (max === undefined || n > max) { max = n; maxRows = [] }
    if (n === min) minRows.push(i + 1)
    if (n === max) maxRows.push(i + 1)
  }
  return { column, matchedRows, sum: total.toString(), minRows, maxRows }
}

// A single static label can expose a short document with its own line breaks.
// Never join labels, discard a nonempty line, or invent per-cell coordinates.
function textRows (labels) {
  if (!Array.isArray(labels) || !labels.length || labels.length > 80) return
  let block
  for (const label of labels) {
    if (!Number.isSafeInteger(label?.x) || !Number.isSafeInteger(label?.y) ||
        typeof label.text !== 'string' || label.text.length >= 160) return
    if (literal(label.text)) continue
    if (block || !label.text.includes('\n')) return
    block = label.text
  }
  if (!block) return
  const lines = block.split(block.includes('\r') ? '\r\n' : '\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length < 3 || lines.length > 9 || !lines.every(literal)) return

  // Either one space everywhere, or padded ASCII with fixed column starts,
  // a gap of at least two spaces and either variable padding or wide gutters.
  if (block.includes('  ')) {
    const starts = line => [...line.matchAll(/[^ ]+/g)].map(m => m.index)
    const ref = starts(lines[0])
    if (lines.some(line => /[^\x20-\x7e]|[^ ] [^ ]/.test(line) ||
        starts(line).some((x, i) => x !== ref[i]))) return
    const gaps = lines.map(line => line.match(/ +/g)?.map(s => s.length) ?? [])
    // Equal-length codes may fill every row (including the header). Only
    // treat uniformly padded rows as columns if the gutter is clearly wide.
    if (new Set(gaps.map(g => g.join(','))).size === 1 &&
        (!gaps[0].length || gaps[0].some(n => n < 3))) return
  }
  return lines.map(line => line.split(/ +/))
}

const folded = value => value.normalize('NFKC').toLowerCase()
const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype', 'toJSON', 'then'].map(folded))

export function columnSpec (input) {
  const bad = () => { throw Error('INVALID_ARGUMENT: returnColumns requires 1 to 6 distinct, exact column names.') }
  if (!Array.isArray(input) || input.length < 1 || input.length > 6) bad()
  const names = new Set()
  const copy = []
  for (let i = 0; i < input.length; ++i) {
    // Reject sparse arrays and accessors. Fold only for duplicate detection.
    const name = Object.getOwnPropertyDescriptor(input, i)?.value
    if (!literal(name)) bad()
    const key = folded(name)
    if (names.has(key)) bad()
    names.add(key)
    copy.push(name)
  }
  return copy
}

// Only repeat unambiguous short rows. Untrusted column names stay local to
// each record. Never infer a key, match rows, convert values or drop a row.
function recordHints ([header, ...rows]) {
  const width = header.length
  if (width < 2 || width > 6 || !rows.length || rows.length > 8 || rows.length * width > 24) return
  const names = header.map(folded)
  if (new Set(names).size !== width || names.some(key => reserved.has(key)) ||
      !header.every(key => key.length <= 32 && /^\p{L}[\p{L}\p{M}_-]*$/u.test(key))) return
  if (!rows.every(row => row.length === width && row.every(cell => cell.length <= 32 &&
      /^-?[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*(?:[.:/][\p{L}\p{N}]+)*$/u.test(cell)))) return
  if (!header.some((_, i) => rows.every(row => /[0-9]/.test(row[i]))) ||
      new Set(rows.map(row => JSON.stringify(row.map(folded)))).size !== rows.length) return
  const records = rows.map(row => Object.fromEntries(header.map((key, i) => [key, row[i]])))
  if (JSON.stringify(records).length <= 512) return records
}

export function describeLabels (labels, spec, complete, returnColumns) {
  if (returnColumns !== undefined && spec !== undefined)
    throw Error('INVALID_ARGUMENT: use either returnColumns or summarize.')
  const columns = returnColumns === undefined ? undefined : columnSpec(returnColumns)
  const grid = complete && layout(labels)
  const summary = grid && spec && calculate(grid.rows, spec)
  // The caller certifies a complete, unfiltered Chromium document. Text-only
  // hints never establish a physical grid or change eligibility for arithmetic.
  const rows = complete === true && (grid?.rows ?? textRows(labels))
  const records = rows && recordHints(rows)
  // A projection only reorders columns within each verified record. Keep
  // every row, including identical projected values, in its visible order.
  const projection = columns && records && records.every(row => columns.every(key => Object.hasOwn(row, key)))
    ? { columns, rows: records.map(row => columns.map(key => row[key])) }
    : undefined
  return {
    ...(grid && { tableLayout: 'aligned visible labels, row 0 treated as header' }),
    ...(records && { records }),
    ...(projection ? { projection } : columns ? { projectionUnavailable: 'Cannot verify every requested column in one complete short table. Inspect the original labels.' } : {}),
    ...(summary ? { summary } : spec ? { summaryUnavailable: 'Cannot verify the visible table, column names or integer data. Inspect the original labels.' } : {})
  }
}

export function renderLabels (value) {
  if (value?.truncated !== false || value.hasUnreadableElements !== false) return
  if (!value.tableLayout) {
    if (value.records) return [{ type: 'text', text: JSON.stringify(value) }]
    return
  }
  const grid = layout(value.visibleText)
  if (!grid) return
  const { visibleText, records, projection, ...metadata } = value
  // Structurally lossless. Original text and positions remain in the API,
  // caption triples and parallel x/y arrays preserve them on the model path.
  return [{ type: 'text', text: JSON.stringify({ ...metadata, ...grid, records, projection }) }]
}
