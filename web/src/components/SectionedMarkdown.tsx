import { useEffect, useMemo, useState } from 'react'
import { Markdown } from './Markdown'
import { useTr } from '../i18n'

/** Everything before the first `## ` (title, one-liner, example) stays always-visible; each `## ` heading
 *  after it becomes a collapsible drop-down. Splitting is fence-aware so a `##` inside a code block or a
 *  mermaid diagram does not start a new section. */
function splitSections(text: string): { intro: string; sections: { title: string; body: string }[] } {
  const lines = text.split('\n')
  let inFence = false
  const intro: string[] = []
  const sections: { title: string; body: string[] }[] = []
  let cur: { title: string; body: string[] } | null = null
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence
    const m = !inFence && /^##(?!#)\s+(.+?)\s*$/.exec(line)
    if (m) {
      cur = { title: m[1].trim(), body: [] }
      sections.push(cur)
    } else if (cur) {
      cur.body.push(line)
    } else {
      intro.push(line)
    }
  }
  return {
    intro: intro.join('\n').trim(),
    sections: sections.map((s) => ({ title: s.title, body: s.body.join('\n').trim() })),
  }
}

/** `⭐ Foo` → a quiet star accent + `Foo` (matches how headings show elsewhere) */
function Title({ text }: { text: string }) {
  if (text.startsWith('⭐')) {
    return (
      <>
        <span className="star-mark" aria-label="important">
          ★
        </span>{' '}
        {text.replace(/^⭐\s*/, '')}
      </>
    )
  }
  return <>{text}</>
}

/** An article body where every `## ` section is a collapsible drop-down, with an expand/collapse-all control.
 *  One `.md` wrapper holds the whole thing so highlights and `.md` styling still work across sections. */
export function SectionedMarkdown({ text, showAllCode = false, slug }: { text: string; showAllCode?: boolean; slug: string }) {
  const tr = useTr()
  const { intro, sections } = useMemo(() => splitSections(text), [text])
  const [closed, setClosed] = useState<Set<number>>(new Set())

  // Everything opens again when the article (or read mode) changes
  useEffect(() => setClosed(new Set()), [slug, text])

  if (sections.length < 2) return <Markdown text={text} showAllCode={showAllCode} />

  const allClosed = closed.size === sections.length
  const toggle = (i: number) =>
    setClosed((s) => {
      const next = new Set(s)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  const toggleAll = () => setClosed(allClosed ? new Set() : new Set(sections.map((_, i) => i)))

  return (
    <div className="md md-sectioned">
      {intro && <Markdown bare text={intro} showAllCode={showAllCode} />}
      <div className="sec-controls">
        <button type="button" className="link small" onClick={toggleAll}>
          {allClosed ? tr('Sab kholo', 'Expand all') : tr('Sab band karo', 'Collapse all')}
        </button>
      </div>
      {sections.map((s, i) => {
        const open = !closed.has(i)
        return (
          <details key={i} className="md-section" open={open}>
            <summary
              onClick={(e) => {
                e.preventDefault()
                toggle(i)
              }}
            >
              <span className="sec-chev" aria-hidden="true">
                &#9662;
              </span>
              <span className="sec-title">
                <Title text={s.title} />
              </span>
            </summary>
            <div className="md-section-body">
              <Markdown bare text={s.body} showAllCode={showAllCode} />
            </div>
          </details>
        )
      })}
    </div>
  )
}
