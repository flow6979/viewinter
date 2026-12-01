import { useEffect, useRef, useState } from 'react'
import { useLang, useTr } from '../i18n'
import { NO_TEX, longJson, openSettings, useGemini } from '../gemini'
import { useDictation, MicButton } from './MicButton'
import { Icon } from './Icon'

interface Result {
  score: number
  hits: string[]
  misses: string[]
  tip: string
}

function explainPrompt(title: string, body: string, answer: string, lang: 'hi' | 'en') {
  return `A candidate is revising "${title}" for interviews. They were asked to explain it in their own words and said:

"""${answer}"""

Using the reference notes below, judge how well they explained it. Return ONLY JSON:
{"score": number, "hits": string[], "misses": string[], "tip": string}
- score: 0-100, how well they covered the key points and explained clearly.
- hits: 2-4 short phrases naming the key points they got right.
- misses: 0-4 short phrases naming important points they missed or got wrong (empty array if they covered everything).
- tip: one concrete sentence to make the answer more interview-ready.
Write hits, misses and tip in ${lang === 'en' ? 'simple English' : 'simple Hinglish (Roman Hindi + English tech terms)'}. ${NO_TEX}

Reference notes:
${body}`
}

/** "Explain it out loud" self-check at the end of an article: speak (or type) an explanation, AI grades it
 *  against the page and shows what you covered, what you missed and one tip. Reuses the dictation + Gemini. */
export function ExplainBack({ title, body, slug }: { title: string; body: string; slug: string }) {
  const { lang } = useLang()
  const tr = useTr()
  const { settings } = useGemini()
  const hasKey = !!settings.apiKey
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState('')
  const voice = useDictation((spoken) => setText((t) => `${t} ${spoken}`.trim()))

  // Fresh start when the article changes
  useEffect(() => {
    setOpen(false)
    setText('')
    setResult(null)
    setError('')
  }, [slug])

  async function check() {
    const answer = text.trim()
    if (!answer || busy) return
    setBusy(true)
    setError('')
    setResult(null)
    try {
      setResult(await longJson<Result>(explainPrompt(title, body, answer, lang)))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="explain-back">
      <button type="button" className="eb-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="eb-head-icon">
          <Icon name="mic" size={16} />
        </span>
        <span className="eb-head-text">
          <b>{tr('Khud ko test karo: ise bolke samjhao', 'Test yourself: explain this out loud')}</b>
          <span className="muted small">{tr('Bolo ya likho, AI check karega key points cover hue ya nahi', 'Speak or type — AI checks if you hit the key points')}</span>
        </span>
        <span className="eb-chev" aria-hidden="true">
          {open ? '−' : '+'}
        </span>
      </button>

      {open &&
        (!hasKey ? (
          <div className="eb-body">
            <p className="muted small">{tr('Iske liye AI set up karo (apni Gemini key).', 'Set up AI (your own Gemini key) to use this.')}</p>
            <button type="button" className="btn small" onClick={openSettings}>
              {tr('AI set up karo', 'Set up AI')}
            </button>
          </div>
        ) : (
          <div className="eb-body">
            <textarea
              className="eb-input"
              rows={4}
              value={voice.listening ? `${text} ${voice.interim}`.trim() : text}
              readOnly={voice.listening}
              onChange={(e) => setText(e.target.value)}
              placeholder={tr('Jaise interviewer ko samjha rahe ho… (ya mic dabake bolo)', 'Explain it like you would to an interviewer… (or tap the mic and speak)')}
              aria-label={tr('Apna jawab', 'Your explanation')}
            />
            <div className="eb-actions">
              {voice.supported && <MicButton listening={voice.listening} disabled={busy} onStart={voice.start} onStop={() => voice.stopAndKeep((t) => setText((v) => `${v} ${t}`.trim()))} />}
              <button type="button" className="btn primary small" onClick={check} disabled={busy || !text.trim()}>
                {busy ? tr('Check ho raha hai…', 'Checking…') : tr('Mera jawab check karo', 'Check my answer')}
              </button>
              {text.trim() && !busy && (
                <button type="button" className="link small" onClick={() => (setText(''), setResult(null))}>
                  {tr('Saaf karo', 'Clear')}
                </button>
              )}
            </div>
            {error && <p className="error small">{error}</p>}
            {result && (
              <div className="eb-result">
                <div className={`eb-score ${result.score >= 75 ? 'good' : result.score >= 45 ? 'ok' : 'low'}`}>
                  <span className="eb-score-num mono">{Math.round(result.score)}</span>
                  <span className="muted small">/100</span>
                </div>
                <div className="eb-feedback">
                  {result.hits?.length > 0 && (
                    <ul className="eb-hits">
                      {result.hits.map((h, i) => (
                        <li key={i}>
                          <span className="eb-mark ok">✓</span> {h}
                        </li>
                      ))}
                    </ul>
                  )}
                  {result.misses?.length > 0 && (
                    <ul className="eb-misses">
                      {result.misses.map((m, i) => (
                        <li key={i}>
                          <span className="eb-mark no">✗</span> {m}
                        </li>
                      ))}
                    </ul>
                  )}
                  {result.tip && <p className="eb-tip small">{result.tip}</p>}
                </div>
              </div>
            )}
          </div>
        ))}
    </section>
  )
}
