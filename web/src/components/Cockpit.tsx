import { useMemo, useState } from 'react'
import { agentic, behavioral, cs, db, dsa, java, lld, lldProblems, localize, questions, quickLook, rag, route, topics, type Page } from '../content'
import { useStore } from '../store'
import { useLang, useTr } from '../i18n'
import { daysUntil } from '../plan'
import { pageStats } from '../progress'
import { quizAccBySection, readinessFor, READINESS_TEXT } from '../mastery'
import { dueCount } from '../review'
import type { Section } from '../quizBank'
import { href } from '../router'
import { shortTitle } from './Sidebar'
import { Markdown } from './Markdown'
import { Icon } from './Icon'

const SUBJECTS: [string, Page[], Section | null][] = [
  ['HLD', [...topics, ...questions], 'hld'],
  ['LLD', [...lld, ...lldProblems], 'lld'],
  ['Java', java, 'java'],
  ['Databases', db, 'db'],
  ['CS', cs, 'cs'],
  ['Behavioral', behavioral, null],
  ['DSA', dsa, 'dsa'],
  ['RAG', rag, 'rag'],
  ['Agentic AI', agentic, 'agents'],
]

/** A countdown-aware "day of the interview" screen: what to do in the first 5 minutes, your weak spots,
 *  one-minute cheat sheets (weakest subject first) and shortcuts to your starred quiz and notes. */
export function Cockpit() {
  const { progress, profile, quiz } = useStore()
  const { lang } = useLang()
  const tr = useTr()
  const daysLeft = daysUntil(profile.interviewDate)

  const ranked = useMemo(() => {
    const acc = quizAccBySection(quiz.a)
    return SUBJECTS.map(([label, pages, section]) => ({ label, pages, section, r: readinessFor(pages, progress, section, acc) })).sort((a, b) => a.r.score - b.r.score)
  }, [progress, quiz])

  const due = dueCount(quiz)
  const started = ranked.filter((x) => x.r.label !== 'untouched')
  const weak = (started.length ? started : ranked).filter((x) => x.r.label === 'shaky' || x.r.label === 'solid').slice(0, 4)

  // Cheat sheets: pages that have a 1-minute quick look, weakest subject first
  const sheetsOrder = started.length ? started : ranked
  // Cheat sheets are terse text; drop any mermaid (the full page has the diagrams) so nothing renders
  // broken inside a collapsed panel.
  const SHEET_CAP = 24
  const allSheets = useMemo(
    () =>
      sheetsOrder.flatMap((s) =>
        s.pages
          .map((p) => ({ subject: s.label, page: p, ql: quickLook(p.slug, lang)?.replace(/```mermaid[\s\S]*?```/g, '').trim() }))
          .filter((x): x is { subject: string; page: Page; ql: string } => !!x.ql),
      ),
    [sheetsOrder, lang],
  )
  const sheets = allSheets.slice(0, SHEET_CAP)

  const starred = quiz.s.length
  const first5: [string, string][] = [
    [tr('Scope confirm karo', 'Confirm the scope'), tr('Functional + non-functional requirements, interviewer se poochho.', 'Functional + non-functional requirements, ask the interviewer.')],
    [tr('Assumptions + scale', 'Assumptions + scale'), tr('Users, QPS, data size — ek quick estimate bol do.', 'Users, QPS, data size — state one quick estimate.')],
    [tr('High-level diagram', 'High-level diagram'), tr('Components naam ke saath draw karo, data flow dikhao.', 'Draw the components by name, show the data flow.')],
    [tr('Hard part + trade-off', 'Hard part + trade-off'), tr('1-2 mushkil jagah chuno, kyun chuna bolo.', 'Pick the 1-2 hard parts, justify your choice.')],
    [tr('Failures ke liye time', 'Leave time for failures'), tr('Bottlenecks, failure modes, bottleneck pe kya karoge.', 'Bottlenecks, failure modes, what you do when they hit.')],
  ]

  return (
    <div className="cockpit">
      <header className="cockpit-head">
        <span className="eyebrow">{tr('Day-of cockpit', 'Day-of cockpit')}</span>
        <h1>{tr('Interview se pehle, last revision', 'Your last revision before the interview')}</h1>
        {daysLeft !== null && (
          <p className="countdown">
            <span className="mono">{daysLeft}</span> {tr('din baaki', daysLeft === 1 ? 'day left' : 'days left')}
          </p>
        )}
      </header>

      <section className="cockpit-card">
        <h2>{tr('Pehle 5 minute', 'The first 5 minutes')}</h2>
        <ol className="first5">
          {first5.map(([t, d]) => (
            <li key={t}>
              <b>{t}</b>
              <span className="muted small">{d}</span>
            </li>
          ))}
        </ol>
      </section>

      {weak.length > 0 && (
        <section className="cockpit-card">
          <h2>{tr('Tumhari kamzor jagah', 'Your weak spots')}</h2>
          <ul className="cockpit-weak">
            {weak.map((x) => {
              const p = x.pages.find((pg) => !pageStats(pg, progress).complete) ?? x.pages[0]
              return (
                <li key={x.label} className={`rd-${x.r.label}`}>
                  <span className="cw-name">{x.label}</span>
                  <span className="rd-tag">{READINESS_TEXT[x.r.label][lang]}</span>
                  {p && (
                    <a className="link small" href={route(p)}>
                      {shortTitle(localize(p, lang).title)} <Icon name="arrow" size={13} />
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}

      <section className="cockpit-card">
        <div className="cockpit-row">
          <a className="cockpit-chip" href={href('review')}>
            <Icon name="star" size={15} /> {tr('Daily review', 'Daily review')} {due ? `· ${due}` : ''}
          </a>
          <a className="cockpit-chip" href={href('quiz')}>
            <Icon name="quiz" size={15} /> {tr('Starred quiz', 'Starred quiz')} {starred ? `· ${starred}` : ''}
          </a>
          <a className="cockpit-chip" href={href('notes')}>
            <Icon name="pen" size={15} /> {tr('Mere notes', 'My notes')}
          </a>
          <a className="cockpit-chip" href={href('interview')}>
            <Icon name="chat" size={15} /> {tr('Ek mock aur', 'One more mock')}
          </a>
        </div>
      </section>

      {sheets.length > 0 && (
        <section className="cockpit-sheets">
          <div className="dash-head">
            <span className="eyebrow">{tr('1-minute cheat sheets', '1-minute cheat sheets')}</span>
            <span className="muted small">
              {allSheets.length > sheets.length ? tr(`${sheets.length}/${allSheets.length}, kamzor pehle`, `${sheets.length} of ${allSheets.length}, weakest first`) : tr('Kamzor subject pehle', 'Weakest subjects first')}
            </span>
          </div>
          {sheets.map(({ subject, page, ql }) => (
            <details key={page.slug} className="md-section cockpit-sheet">
              <summary>
                <span className="sec-chev" aria-hidden="true">
                  ▾
                </span>
                <span className="sec-title">
                  {shortTitle(localize(page, lang).title)} <span className="muted small">· {subject}</span>
                </span>
              </summary>
              <div className="md-section-body">
                <Markdown text={ql} showAllCode />
                <a className="link small" href={route(page)}>
                  {tr('Poora page', 'Full page')} <Icon name="arrow" size={13} />
                </a>
              </div>
            </details>
          ))}
        </section>
      )}
    </div>
  )
}
