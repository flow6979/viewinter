import { useEffect, useRef, type RefObject } from 'react'
import { useLang } from '../i18n'
import { useReadAloud } from '../speech'

/** Spoken text of an element: its text minus code blocks and diagrams. */
function spoken(el: Element): string {
  const clone = el.cloneNode(true) as Element
  clone.querySelectorAll('pre, code, svg, .mermaid, .katex, .sec-listen').forEach((n) => n.remove())
  return clone.textContent ?? ''
}

interface Sec {
  key: string
  header: Element
  text: () => string
}

/** Adds a small play button to every section heading so you can listen to just that section.
 *  Works by injecting buttons into the rendered DOM, so it fits both collapsible (HLD) and plain articles
 *  without changing their markup. One section plays at a time. */
export function SectionListen({ containerRef, signal }: { containerRef: RefObject<HTMLElement | null>; signal: string }) {
  const { lang } = useLang()
  const r = useReadAloud()
  const active = useRef<string | null>(null)
  const buttons = useRef<Map<string, HTMLButtonElement>>(new Map())

  // Inject a button per section whenever the article (or mode/language) changes
  useEffect(() => {
    const root = containerRef.current?.querySelector<HTMLElement>('.md')
    if (!root) return
    root.querySelectorAll('.sec-listen').forEach((b) => b.remove())
    buttons.current.clear()
    active.current = null

    const secs: Sec[] = []
    if (root.classList.contains('md-sectioned')) {
      root.querySelectorAll('.md-section').forEach((d, i) => {
        const summary = d.querySelector('summary')
        const body = d.querySelector('.md-section-body')
        if (summary && body) secs.push({ key: `s${i}`, header: summary, text: () => spoken(body) })
      })
    } else {
      const hs = [...root.children].filter((e) => e.tagName === 'H2')
      hs.forEach((h, i) =>
        secs.push({
          key: `h${i}`,
          header: h,
          text: () => {
            let t = (h.textContent ?? '') + '. '
            let n = h.nextElementSibling
            while (n && n.tagName !== 'H2') {
              t += spoken(n) + ' '
              n = n.nextElementSibling
            }
            return t
          },
        }),
      )
    }

    for (const sec of secs) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'sec-listen'
      btn.title = 'Listen to this section'
      btn.setAttribute('aria-label', 'Listen to this section')
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation() // don't toggle the collapsible section
        if (active.current === sec.key && r.state !== 'idle') {
          r.stop()
          active.current = null
        } else {
          active.current = sec.key
          r.start(sec.text(), lang)
        }
        paint()
      })
      sec.header.appendChild(btn)
      buttons.current.set(sec.key, btn)
    }
    paint()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, containerRef, lang])

  // Keep the button glyphs in sync with what's actually playing
  const paint = () => {
    buttons.current.forEach((btn, key) => btn.classList.toggle('on', key === active.current && r.state !== 'idle'))
  }
  useEffect(() => {
    if (r.state === 'idle') active.current = null
    paint()
  }, [r.state])

  return null
}
