import { useEffect, useMemo, useState } from 'react'
import { localize, pageBySlug, route } from '../content'
import { useLang, useTr } from '../i18n'
import { useStore } from '../store'
import { loadBank, type QuizQuestion } from '../quizBank'
import { dueIds, grade } from '../review'
import { href } from '../router'
import { Markdown } from './Markdown'
import { shortTitle } from './Sidebar'
import { Icon } from './Icon'

/** Spaced-repetition review: step through the questions you got wrong or starred that are due today,
 *  grade each, and reschedule it. One card at a time, answers sync via the normal quiz store. */
export function Review() {
  const { lang } = useLang()
  const tr = useTr()
  const { quiz, answerQuiz, starQuiz } = useStore()
  const [bank, setBank] = useState<QuizQuestion[] | null>(null)
  const [i, setI] = useState(0)
  const [picked, setPicked] = useState<number | null>(null)

  useEffect(() => {
    loadBank().then(setBank)
  }, [])

  // Snapshot the due deck once when the bank loads, so grading doesn't reshuffle mid-session
  const deck = useMemo(() => {
    if (!bank) return []
    const byId = new Map(bank.map((q) => [q.id, q]))
    return dueIds(quiz).map((id) => byId.get(id)).filter((q): q is QuizQuestion => !!q)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bank])

  const current = deck[i] ?? null
  const starred = current ? quiz.s.includes(current.id) : false
  const page = current ? pageBySlug.get(current.topic) : undefined

  function answer(choice: number) {
    if (!current || picked !== null) return
    const correct = choice === current.answer
    setPicked(choice)
    answerQuiz(current.id, correct)
    grade(current.id, correct)
  }

  function next() {
    setPicked(null)
    setI((n) => n + 1)
  }

  if (!bank) return <p className="muted">{tr('Review load ho raha hai…', 'Loading review…')}</p>

  const done = i >= deck.length

  return (
    <div className="review">
      <header className="review-head">
        <span className="eyebrow">{tr('Daily review', 'Daily review')}</span>
        <h1>{tr('Aaj dohrane ke sawal', "Today's review")}</h1>
        {deck.length > 0 && !done && (
          <div className="review-progress" role="progressbar" aria-valuenow={i} aria-valuemin={0} aria-valuemax={deck.length}>
            <i style={{ width: `${(i / deck.length) * 100}%` }} />
          </div>
        )}
        {deck.length > 0 && <p className="muted small">{done ? tr(`${deck.length} ho gaye`, `${deck.length} done`) : `${i + 1} / ${deck.length}`}</p>}
      </header>

      {deck.length === 0 ? (
        <div className="review-empty">
          <Icon name="check" size={22} />
          <p>{tr('Aaj kuch due nahi — sab ho gaya!', "Nothing due today — you're all caught up!")}</p>
          <p className="muted small">{tr('Galat jawab aur star kiye sawal yahan spaced repetition pe wapas aate hain.', 'Wrong answers and starred questions come back here on a spaced schedule.')}</p>
          <a className="btn" href={href('quiz')}>
            {tr('Quiz khelo', 'Take a quiz')} <Icon name="arrow" size={15} />
          </a>
        </div>
      ) : done ? (
        <div className="review-empty">
          <Icon name="check" size={22} />
          <p>{tr('Aaj ke saare review ho gaye. Kal phir aao.', "That's all of today's review. Come back tomorrow.")}</p>
          <a className="btn" href={href('')}>
            {tr('Dashboard', 'Dashboard')} <Icon name="arrow" size={15} />
          </a>
        </div>
      ) : current ? (
        <article className="quiz-card">
          <div className="quiz-meta">
            <span className="muted small">
              {page ? shortTitle(localize(page, lang).title) : current.topic} · {current.level}
            </span>
            <button className={`quiz-star ${starred ? 'on' : ''}`} onClick={() => starQuiz(current.id, !starred)} aria-pressed={starred} title={starred ? tr('Star hatao', 'Unstar') : tr('Star karo', 'Star')}>
              {starred ? '★' : '☆'}
            </button>
          </div>
          <div className="quiz-q">
            <Markdown text={current.q[lang]} showAllCode />
          </div>
          <ol className="quiz-options" type="A">
            {current.options[lang].map((o, idx) => {
              const state = picked === null ? '' : idx === current.answer ? 'right' : idx === picked ? 'wrong' : 'dim'
              return (
                <li key={idx}>
                  <button className={`quiz-option ${state}`} onClick={() => answer(idx)} disabled={picked !== null}>
                    <span className="opt-key mono">{String.fromCharCode(65 + idx)}</span>
                    <span className="opt-text">
                      <Markdown text={o} showAllCode />
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
          {picked !== null && (
            <div className={`quiz-why ${picked === current.answer ? 'right' : 'wrong'}`}>
              <b>{picked === current.answer ? tr('Sahi!', 'Correct!') : tr('Galat.', 'Not quite.')}</b> <Markdown text={current.why[lang]} showAllCode />
              {page && (
                <a href={route(page)} className="small">
                  {tr('Topic padho →', 'Read the topic →')}
                </a>
              )}
            </div>
          )}
          {picked !== null && (
            <div className="row end">
              <button className="btn primary" onClick={next}>
                {tr('Agla', 'Next')} →
              </button>
            </div>
          )}
        </article>
      ) : null}
    </div>
  )
}
