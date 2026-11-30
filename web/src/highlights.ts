// Colour highlights a reader paints on an article's lines to recall important sentences later.
// A highlight is anchored by a character range into the article's *prose* text only — code blocks and
// Mermaid diagrams (which render asynchronously and would shift offsets) are skipped, so the offsets
// stay stable across reloads. `text` is kept too: if the body changes (revision/quick mode, or language)
// the offsets are re-found by searching for that exact text, so the mark still lands on the right words.

export type HlColor = 'violet' | 'blue' | 'green' | 'rose'

export interface Highlight {
  id: string
  color: HlColor
  /** the highlighted text, for re-anchoring and the recall list */
  text: string
  /** char offsets into the article's prose text */
  start: number
  end: number
}

export const HL_COLORS: { key: HlColor; label: string }[] = [
  { key: 'violet', label: 'Violet' },
  { key: 'blue', label: 'Blue' },
  { key: 'green', label: 'Green' },
  { key: 'rose', label: 'Rose' },
]

export const newHlId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

// Text inside these is never highlightable (code keeps its own styling; diagrams/SVG render late).
const EXCLUDE = 'pre, code, .mermaid, svg, .katex'

function proseWalker(root: Node): TreeWalker {
  return document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = (node as Text).parentElement
      if (!p || !node.nodeValue || p.closest(EXCLUDE)) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })
}

/** The whole article as one prose string, in document order (the space highlight offsets live in). */
export function proseText(root: Node): string {
  const w = proseWalker(root)
  let out = ''
  while (w.nextNode()) out += w.currentNode.nodeValue
  return out
}

/** Prose offset of a selection endpoint (text node + offset), or null if it is not in prose. */
export function proseOffsetOf(root: Node, node: Node | null, offset: number): number | null {
  if (!node || node.nodeType !== Node.TEXT_NODE) return null
  const w = proseWalker(root)
  let total = 0
  while (w.nextNode()) {
    if (w.currentNode === node) return total + offset
    total += w.currentNode.nodeValue!.length
  }
  return null
}

/** Remove every injected <mark>, putting its text back, and merge the freed text nodes. */
export function unwrapAll(root: Element) {
  root.querySelectorAll('mark.hl').forEach((m) => {
    const parent = m.parentNode
    if (!parent) return
    while (m.firstChild) parent.insertBefore(m.firstChild, m)
    parent.removeChild(m)
  })
  root.normalize()
}

/** Wrap the prose range [start,end) in one or more <mark>s (one per text node it spans). */
function wrapRange(root: Element, start: number, end: number, cls: string, id: string) {
  const w = proseWalker(root)
  const segs: { node: Text; s: number; e: number }[] = []
  let pos = 0
  while (w.nextNode()) {
    const node = w.currentNode as Text
    const len = node.nodeValue!.length
    const nodeStart = pos
    pos += len
    if (pos <= start || nodeStart >= end) continue // no overlap
    segs.push({ node, s: Math.max(0, start - nodeStart), e: Math.min(len, end - nodeStart) })
  }
  // Collected first, mutated after: each node is split independently, so references stay valid.
  for (const { node, s, e } of segs) {
    let target = node
    if (e < target.nodeValue!.length) target.splitText(e)
    if (s > 0) target = target.splitText(s)
    const mark = document.createElement('mark')
    mark.className = cls
    mark.dataset.hlId = id
    target.parentNode!.insertBefore(mark, target)
    mark.appendChild(target)
  }
}

/** Repaint all highlights from scratch (idempotent): unwrap old marks, then wrap each range. */
export function applyHighlights(root: Element, list: Highlight[]) {
  unwrapAll(root)
  if (!list.length) return
  const text = proseText(root)
  for (const h of list) {
    let { start, end } = h
    if (text.slice(start, end) !== h.text) {
      // Body changed (mode/language): re-find the exact sentence so the mark still lands right.
      const idx = h.text ? text.indexOf(h.text) : -1
      if (idx < 0) continue
      start = idx
      end = idx + h.text.length
    }
    wrapRange(root, start, end, `hl hl-${h.color}`, h.id)
  }
}
