// Read a whole article aloud with the browser's speech synthesis. The body is stripped to plain prose
// (code blocks, mermaid, tables and markdown symbols removed), split into short sentence-sized chunks, and
// spoken one after another — short utterances dodge Chrome's ~15s cut-off and let play/pause/stop work.
import { useCallback, useEffect, useRef, useState } from 'react'
import { toDevanagari } from './translit'

export const canSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window

const allVoices = () => (canSpeak() ? window.speechSynthesis.getVoices() : [])
const hasHindiVoice = () => allVoices().some((v) => v.lang.toLowerCase().startsWith('hi'))
function findVoice(prefs: string[]): SpeechSynthesisVoice | undefined {
  const vs = allVoices()
  for (const p of prefs) {
    const v = vs.find((x) => x.lang.toLowerCase().startsWith(p))
    if (v) return v
  }
  return vs[0]
}

/** Markdown → speakable prose: drop code/diagrams/tables/images, keep link and inline-code text. */
export function articleToSpeech(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ') // fenced code + mermaid
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links → text
    .replace(/^\s*\|.*\|\s*$/gm, ' ') // table rows
    .replace(/`([^`]+)`/g, '$1') // inline code
    .replace(/^#{1,6}\s*/gm, '') // heading hashes
    .replace(/^\s*[-*+]\s+/gm, '') // bullet markers
    .replace(/[*_>~#]/g, '') // leftover markdown
    .replace(/\s+/g, ' ')
    .trim()
}

function chunk(text: string): string[] {
  const sentences = text.match(/[^.!?।]+[.!?।]+|\S[^.!?।]*$/g) ?? [text]
  const out: string[] = []
  let buf = ''
  for (const s of sentences) {
    if ((buf + s).length > 220 && buf) {
      out.push(buf.trim())
      buf = s
    } else buf += s
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

type SpeechState = 'idle' | 'playing' | 'paused'

/** Read-aloud controller for one article (or one section). */
export function useReadAloud() {
  const [state, setState] = useState<SpeechState>('idle')
  const chunks = useRef<string[]>([])
  const idx = useRef(0)
  const prefs = useRef<string[]>(['en-us', 'en-gb', 'en-in', 'en'])
  const stopped = useRef(false)
  const keepAlive = useRef<number | undefined>(undefined)

  const clearKeepAlive = () => {
    if (keepAlive.current) window.clearInterval(keepAlive.current)
    keepAlive.current = undefined
  }

  const sayNext = useCallback(() => {
    if (stopped.current || idx.current >= chunks.current.length) {
      clearKeepAlive()
      setState('idle')
      return
    }
    const u = new SpeechSynthesisUtterance(chunks.current[idx.current])
    const v = findVoice(prefs.current)
    if (v) u.voice = v
    u.lang = v?.lang ?? 'en-US'
    u.onend = () => {
      idx.current += 1
      sayNext()
    }
    u.onerror = () => {
      idx.current += 1
      sayNext()
    }
    window.speechSynthesis.speak(u)
  }, [])

  const start = useCallback(
    (md: string, l: 'hi' | 'en') => {
      if (!canSpeak()) return
      window.speechSynthesis.cancel()
      stopped.current = false
      const clean = articleToSpeech(md)
      // Hinglish: if a Hindi voice exists, transliterate to Devanagari and speak it in Hindi so it sounds
      // Hindi. Otherwise fall back to the Roman text read by an Indian-English voice.
      const useHindi = l === 'hi' && hasHindiVoice()
      chunks.current = chunk(useHindi ? toDevanagari(clean) : clean)
      prefs.current = useHindi ? ['hi-in', 'hi'] : l === 'hi' ? ['en-in', 'en-gb', 'en-us', 'en'] : ['en-us', 'en-gb', 'en-in', 'en']
      idx.current = 0
      if (!chunks.current.length) return
      setState('playing')
      // Chrome can silently stall mid-article; a periodic resume keeps the engine alive
      clearKeepAlive()
      keepAlive.current = window.setInterval(() => window.speechSynthesis.resume(), 8000)
      sayNext()
    },
    [sayNext],
  )

  const pause = useCallback(() => {
    window.speechSynthesis.pause()
    setState('paused')
  }, [])
  const resume = useCallback(() => {
    window.speechSynthesis.resume()
    setState('playing')
  }, [])
  const stop = useCallback(() => {
    stopped.current = true
    clearKeepAlive()
    window.speechSynthesis.cancel()
    idx.current = 0
    setState('idle')
  }, [])

  // Stop audio when the component (article) unmounts
  useEffect(
    () => () => {
      stopped.current = true
      clearKeepAlive()
      if (canSpeak()) window.speechSynthesis.cancel()
    },
    [],
  )

  return { supported: canSpeak(), state, start, pause, resume, stop }
}
