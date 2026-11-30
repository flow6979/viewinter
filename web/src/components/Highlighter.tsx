import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useStore } from '../store'
import { useTr } from '../i18n'
import { Icon } from './Icon'
import { HL_COLORS, applyHighlights, newHlId, proseOffsetOf, proseText, type HlColor, type Highlight } from '../highlights'

type Menu =
  | { kind: 'new'; s: number; e: number; text: string; rect: DOMRect }
  | { kind: 'edit'; id: string; rect: DOMRect }
  | null

/**
 * Lets the reader paint prose lines of the current article in colours, saved per article so they are
 * there on the next visit. Mounted over the rendered body: it reads the live DOM, so it needs no changes
 * to the Markdown renderer. `signal` changes whenever the body does (slug / mode / language) so the marks
 * are repainted on the fresh DOM.
 */
export function Highlighter({ containerRef, slug, signal }: { containerRef: RefObject<HTMLElement | null>; slug: string; signal: string }) {
  const { loadHighlights, saveHighlights } = useStore()
  const tr = useTr()
  const [list, setList] = useState<Highlight[]>([])
  const [menu, setMenu] = useState<Menu>(null)
  const listRef = useRef(list)
  listRef.current = list

  const root = useCallback(() => containerRef.current?.querySelector<HTMLElement>('.md') ?? null, [containerRef])

  // Load the article's highlights (and clear the last article's while the new ones arrive)
  useEffect(() => {
    let live = true
    setList([])
    loadHighlights(slug).then((l) => live && setList(l))
    return () => {
      live = false
    }
  }, [slug, loadHighlights])

  // Repaint whenever the highlights change or the body is rebuilt (mode / language / slug)
  useEffect(() => {
    const el = root()
    if (el) applyHighlights(el, list)
  }, [list, signal, root])

  const persist = useCallback(
    (next: Highlight[]) => {
      setList(next)
      saveHighlights(slug, next).catch(() => {})
    },
    [slug, saveHighlights],
  )

  // A fresh text selection inside the body → offer the colours
  useEffect(() => {
    const el = root()
    if (!el) return

    const onPointerUp = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.rangeCount) return
      const range = sel.getRangeAt(0)
      if (!el.contains(range.commonAncestorContainer)) return
      const a = proseOffsetOf(el, range.startContainer, range.startOffset)
      const b = proseOffsetOf(el, range.endContainer, range.endOffset)
      if (a == null || b == null || a === b) return
      const [s, e] = a < b ? [a, b] : [b, a]
      const text = proseText(el).slice(s, e)
      if (!text.trim()) return
      setMenu({ kind: 'new', s, e, text, rect: range.getBoundingClientRect() })
    }

    // Tapping an existing highlight → recolour or remove it
    const onClick = (ev: MouseEvent) => {
      const mark = (ev.target as HTMLElement).closest?.('mark.hl') as HTMLElement | null
      if (!mark?.dataset.hlId) return
      setMenu({ kind: 'edit', id: mark.dataset.hlId, rect: mark.getBoundingClientRect() })
    }

    el.addEventListener('pointerup', onPointerUp)
    el.addEventListener('click', onClick)
    return () => {
      el.removeEventListener('pointerup', onPointerUp)
      el.removeEventListener('click', onClick)
    }
  }, [root, signal])

  // Dismiss the menu on outside click, scroll or Escape
  useEffect(() => {
    if (!menu) return
    const close = (ev: Event) => {
      if (ev.target instanceof HTMLElement && ev.target.closest('.hl-menu')) return
      setMenu(null)
    }
    const onKey = (ev: KeyboardEvent) => ev.key === 'Escape' && setMenu(null)
    document.addEventListener('pointerdown', close)
    window.addEventListener('scroll', () => setMenu(null), { once: true, capture: true })
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  if (!menu) return null

  const paintNew = (color: HlColor) => {
    if (menu.kind !== 'new') return
    persist([...listRef.current, { id: newHlId(), color, text: menu.text, start: menu.s, end: menu.e }])
    window.getSelection()?.removeAllRanges()
    setMenu(null)
  }
  const recolor = (color: HlColor) => {
    if (menu.kind !== 'edit') return
    persist(listRef.current.map((h) => (h.id === menu.id ? { ...h, color } : h)))
    setMenu(null)
  }
  const remove = () => {
    if (menu.kind !== 'edit') return
    persist(listRef.current.filter((h) => h.id !== menu.id))
    setMenu(null)
  }

  // Place just below the selection/highlight, kept inside the viewport
  const left = Math.max(10, Math.min(menu.rect.left, window.innerWidth - 220))
  const top = Math.min(menu.rect.bottom + 8, window.innerHeight - 56)

  return (
    <div className="hl-menu" style={{ top, left }} role="toolbar" aria-label={tr('Highlight', 'Highlight')}>
      {HL_COLORS.map((c) => (
        <button
          key={c.key}
          type="button"
          className={`hl-swatch hl-${c.key}`}
          title={c.label}
          aria-label={c.label}
          onClick={() => (menu.kind === 'new' ? paintNew(c.key) : recolor(c.key))}
        />
      ))}
      {menu.kind === 'edit' && (
        <button type="button" className="hl-remove" title={tr('Hatao', 'Remove')} aria-label={tr('Hatao', 'Remove')} onClick={remove}>
          <Icon name="trash" size={15} />
        </button>
      )}
    </div>
  )
}
