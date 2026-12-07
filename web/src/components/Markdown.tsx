import { memo, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Mermaid } from './Mermaid'
import { CodeBlock, ShowAllCodeContext, useVisibleCode } from './CodeBlock'
import { resolveMdLink } from '../content'
import { deTex } from '../mathText'
import { BASE } from '../router'

function starred(children: ReactNode): ReactNode {
  const list = Array.isArray(children) ? children : [children]
  const first = list[0]
  if (typeof first !== 'string' || !first.startsWith('⭐')) return children
  return [
    <span key="star" className="star-mark" aria-label="important">
      ★
    </span>,
    first.replace(/^⭐\s*/, ' '),
    ...list.slice(1),
  ]
}

// Defined once: if these were created inside the component, React would see new element types on every
// render and rebuild every code block and diagram (they blinked whenever anything on the page changed)
const PLUGINS = [remarkGfm]
const COMPONENTS: Components = {
  // Fenced blocks are handled in `pre`; this only sees inline code
  code({ className, children, ...rest }) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  },
  pre({ node }) {
    const first = node?.children?.[0]
    const cls = first && 'properties' in first ? (first.properties?.className as string[] | undefined) : undefined
    const lang = cls?.find((c) => c.startsWith('language-'))?.slice('language-'.length)
    const text =
      first && 'children' in first
        ? first.children.map((c) => ('value' in c ? String(c.value) : '')).join('').replace(/\n$/, '')
        : ''
    return <Fenced lang={lang} code={text} />
  },
  a({ href = '', children }) {
    const internal = resolveMdLink(href)
    if (internal) return <a href={internal}>{children}</a>
    // In-app paths like /viewinter/agents/labs/rag stay in the same tab
    if (href?.startsWith(BASE)) return <a href={href}>{children}</a>
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  },
  // "⭐" in headings marks the most-asked sections; show it as a quiet accent star instead of an emoji
  h2({ children }) {
    return <h2>{starred(children)}</h2>
  },
  h3({ children }) {
    return <h3>{starred(children)}</h3>
  },
  table({ children }) {
    return (
      <div className="table-wrap">
        <table>{children}</table>
      </div>
    )
  },
  // Images pasted into notes are embedded as data URLs; show them in a tidy, click-to-open frame
  img({ src, alt }) {
    const url = typeof src === 'string' ? src : undefined
    const img = <img className="md-img" src={url} alt={alt || ''} loading="lazy" />
    return url ? (
      <a href={url} target="_blank" rel="noreferrer" className="md-img-link">
        {img}
      </a>
    ) : (
      img
    )
  },
}

// react-markdown strips `data:` URLs by default; let embedded images through (anything else stays safe)
function urlTransform(url: string) {
  return url.startsWith('data:image/') ? url : defaultUrlTransform(url)
}

// `bare` renders without the `.md` wrapper, so a parent (e.g. SectionedMarkdown) can keep one `.md`
// root around several pieces — the highlighter and `.md` styles then apply across the whole article.
export const Markdown = memo(function Markdown({ text, showAllCode = false, bare = false }: { text: string; showAllCode?: boolean; bare?: boolean }) {
  const body = (
    <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS} urlTransform={urlTransform}>
      {deTex(text)}
    </ReactMarkdown>
  )
  return <ShowAllCodeContext.Provider value={showAllCode}>{bare ? body : <div className="md">{body}</div>}</ShowAllCodeContext.Provider>
})

function Fenced({ lang, code }: { lang?: string; code: string }) {
  const visible = useVisibleCode(lang)
  if (lang === 'mermaid') return <Mermaid code={code} />
  if (lang === 'youtube') return <YouTube value={code.trim()} />
  if (!visible) return null
  return <CodeBlock lang={lang} code={code} />
}

/** ```youtube <id or url>``` → a responsive embedded player */
function YouTube({ value }: { value: string }) {
  const m = value.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([A-Za-z0-9_-]{11})/) ?? value.match(/^([A-Za-z0-9_-]{11})$/)
  const id = m?.[1]
  if (!id) return null
  return (
    <div className="video-embed">
      <iframe
        src={`https://www.youtube-nocookie.com/embed/${id}`}
        title="Video"
        loading="lazy"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
        allowFullScreen
      />
    </div>
  )
}
