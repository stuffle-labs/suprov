/**
 * Fuzzy, typo-tolerant matching and ranking for the dashboard's search box and command palette (plain TypeScript, no
 * dependencies).
 *
 * Per query token, the best of: exact / prefix / word-start / substring match, a subsequence match ("gfl" → "gemini
 * flash"), or a typo match (one edit for short words, two for longer; transpositions count as one). Every token must
 * match some field (AND); the document score is the mean of its tokens' best weighted field scores. Ranking adds a
 * small, bounded boost for recently used items and a per-item boost.
 */

/** Matched character spans `[start, end)` in the original text, merged and sorted. */
export type Ranges = [number, number][]

export interface TokenMatch {
  score: number
  ranges: Ranges
}

export interface SearchDoc {
  id: string
  title: string
  subtitle?: string
  keywords?: readonly string[]
  /** Added to the score (clamped to ±0.2), e.g. to favour pages over deep links. */
  boost?: number
}

export interface Ranked<T> {
  item: T
  score: number
  /** Matched spans in `item.title` (for highlighting). */
  ranges: Ranges
}

export interface RankOptions {
  /** Recently used ids, most recent first; they get up to +0.12. */
  recent?: readonly string[]
  /** Results below this are dropped (0..1). Default 0.3. */
  threshold?: number
  limit?: number
}

const FIELD_WEIGHTS = { title: 1, keywords: 0.85, subtitle: 0.7 } as const
const BOUNDARY = /[\s\-_./:·,()[\]@#+]/
const MAX_RECENT_BOOST = 0.12

/** Lower case and fold diacritics, one output unit per input unit, so match positions map back to the original. */
export function fold(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]!
    const code = c.charCodeAt(0)
    out += code < 128 ? c.toLowerCase() : (c.normalize('NFD')[0] ?? c).toLowerCase().charAt(0) || c
  }
  return out
}

const isBoundary = (text: string, i: number) => i === 0 || BOUNDARY.test(text[i - 1]!) || (/[a-z]/.test(text[i - 1]!) && /[0-9]/.test(text[i]!))

/** Words of `text` with their start offsets. */
function words(text: string): { start: number; word: string }[] {
  const out: { start: number; word: string }[] = []
  const re = /[^\s\-_./:·,()[\]@#+]+/g
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ start: m.index, word: m[0] })
  return out
}

/** Optimal-string-alignment distance (Damerau-Levenshtein with adjacent transpositions), stopping early above `max`. */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const prev2: number[] = new Array(b.length + 1).fill(0)
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i += 1) {
    const cur: number[] = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1)
      cur.push(v)
      rowMin = Math.min(rowMin, v)
    }
    if (rowMin > max) return max + 1
    for (let j = 0; j <= b.length; j += 1) prev2[j] = prev[j]!
    prev = cur
  }
  return prev[b.length]!
}

/** Characters of `token` in order inside `text` from position `from` (greedy), scored for compactness and word starts. */
function subsequenceFrom(token: string, text: string, from: number): TokenMatch | null {
  const ranges: Ranges = []
  let ti = 0
  let runs = 0
  let boundaries = 0
  let last = -1
  for (let i = from; i < text.length && ti < token.length; i += 1) {
    if (text[i] !== token[ti]) continue
    if (last === i - 1 && ranges.length) ranges[ranges.length - 1]![1] = i + 1
    else {
      ranges.push([i, i + 1])
      runs += 1
    }
    if (isBoundary(text, i)) boundaries += 1
    last = i
    ti += 1
  }
  if (ti < token.length) return null
  const compact = token.length / (last - from + 1)
  const score = 0.3 + 0.12 * compact + 0.1 * (boundaries / token.length) + 0.08 * (1 / runs) - (from > 0 && !isBoundary(text, from) ? 0.05 : 0)
  return { score: Math.min(0.58, score), ranges }
}

/** The best subsequence match over every start position of the token's first character (so "gfl" finds "Gemini Flash"). */
function subsequence(token: string, text: string): TokenMatch | null {
  if (token.length < 2) return null
  let best: TokenMatch | null = null
  for (let i = text.indexOf(token[0]!); i !== -1; i = text.indexOf(token[0]!, i + 1)) {
    const m = subsequenceFrom(token, text, i)
    if (!m) break
    if (!best || m.score > best.score) best = m
  }
  return best
}

/** A token with separators ("gemni-2.5-flash"): every part must match; the score is their mean, a little lower. */
function compound(token: string, text: string): TokenMatch | null {
  const parts = token.split(/[\-_./:]+/).filter(Boolean)
  if (parts.length < 2) return null
  let total = 0
  const ranges: Ranges = []
  for (const p of parts) {
    const m = matchToken(p, text)
    if (!m) return null
    total += m.score
    ranges.push(...m.ranges)
  }
  return { score: Math.min(0.66, (total / parts.length) * 0.75), ranges: mergeRanges(ranges) }
}

/** One (already folded) query token against one (already folded) text. */
export function matchToken(token: string, text: string): TokenMatch | null {
  if (!token || !text) return null
  const idx = text.indexOf(token)
  if (idx === 0) return { score: token.length === text.length ? 1 : 0.92, ranges: [[0, token.length]] }
  if (idx > 0) {
    // A later word-start occurrence beats an earlier mid-word one.
    let at = idx
    for (let i = idx; i !== -1; i = text.indexOf(token, i + 1))
      if (isBoundary(text, i)) {
        at = i
        break
      }
    const whole = isBoundary(text, at) && (at + token.length === text.length || BOUNDARY.test(text[at + token.length]!))
    return { score: isBoundary(text, at) ? (whole ? 0.88 : 0.84) : 0.68, ranges: [[at, at + token.length]] }
  }
  let best: TokenMatch | null = subsequence(token, text)
  if (token.length >= 3) {
    const max = token.length <= 4 ? 1 : 2
    for (const { start, word } of words(text)) {
      if (word.length < 2) continue
      // Whole word, or the word's prefix of the token's length (typing "opnr" for "openrouter").
      const whole = editDistance(token, word, max)
      const prefix = word.length > token.length ? editDistance(token, word.slice(0, token.length), max) : whole
      const d = Math.min(whole, prefix)
      if (d > max) continue
      const score = (d === whole ? 0.66 : 0.6) - 0.1 * d
      if (!best || score > best.score) best = { score, ranges: [[start, start + Math.min(word.length, d === whole ? word.length : token.length)]] }
    }
  }
  const parts = compound(token, text)
  if (parts && (!best || parts.score > best.score)) best = parts
  return best
}

export function mergeRanges(ranges: Ranges): Ranges {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const out: Ranges = []
  for (const r of sorted) {
    const prev = out[out.length - 1]
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}

/** Query tokens: folded, split on whitespace, duplicates dropped. */
export function tokens(query: string): string[] {
  return [...new Set(fold(query).trim().split(/\s+/).filter(Boolean))]
}

/** How well `query` matches a document (0..~1.05), or null when some token matches nothing. */
export function scoreDoc(query: string, doc: SearchDoc): TokenMatch | null {
  const toks = tokens(query)
  if (!toks.length) return { score: 0, ranges: [] }
  const title = fold(doc.title)
  const fields: { text: string; weight: number; isTitle: boolean }[] = [{ text: title, weight: FIELD_WEIGHTS.title, isTitle: true }]
  for (const k of doc.keywords ?? []) fields.push({ text: fold(k), weight: FIELD_WEIGHTS.keywords, isTitle: false })
  if (doc.subtitle) fields.push({ text: fold(doc.subtitle), weight: FIELD_WEIGHTS.subtitle, isTitle: false })
  let total = 0
  const ranges: Ranges = []
  for (const t of toks) {
    let best = 0
    let bestRanges: Ranges = []
    for (const f of fields) {
      const m = matchToken(t, f.text)
      if (!m) continue
      const s = m.score * f.weight
      if (s > best) {
        best = s
        bestRanges = f.isTitle ? m.ranges : []
      }
    }
    if (best === 0) return null
    total += best
    ranges.push(...bestRanges)
  }
  let score = total / toks.length
  const whole = fold(query).trim()
  if (toks.length > 1 && title.startsWith(whole)) score += 0.05
  return { score, ranges: mergeRanges(ranges) }
}

/** Recency boost for an id: +0.12 for the most recent, decaying linearly over the list. */
export function recencyBoost(id: string, recent: readonly string[] = []): number {
  const i = recent.indexOf(id)
  if (i < 0) return 0
  return MAX_RECENT_BOOST * (1 - i / Math.max(recent.length, 10))
}

const clampBoost = (b = 0) => Math.max(-0.2, Math.min(0.2, b))

/** Score, filter and sort documents for a query. An empty query returns nothing (callers show recents instead). */
export function rank<T extends SearchDoc>(query: string, docs: readonly T[], opts: RankOptions = {}): Ranked<T>[] {
  const threshold = opts.threshold ?? 0.3
  const out: Ranked<T>[] = []
  for (const item of docs) {
    const m = scoreDoc(query, item)
    if (!m || m.score < threshold) continue
    out.push({ item, score: m.score + clampBoost(item.boost) + recencyBoost(item.id, opts.recent), ranges: m.ranges })
  }
  out.sort((a, b) => b.score - a.score || a.item.title.length - b.item.title.length || a.item.title.localeCompare(b.item.title))
  return opts.limit ? out.slice(0, opts.limit) : out
}

/** Splits `text` into plain and matched parts for highlighting. */
export function highlightParts(text: string, ranges: Ranges): { text: string; match: boolean }[] {
  const parts: { text: string; match: boolean }[] = []
  let at = 0
  for (const [s, e] of mergeRanges(ranges)) {
    if (s > at) parts.push({ text: text.slice(at, s), match: false })
    if (e > s) parts.push({ text: text.slice(s, e), match: true })
    at = e
  }
  if (at < text.length) parts.push({ text: text.slice(at), match: false })
  return parts
}
