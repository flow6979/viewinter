import { href } from '../router'
import { agentic, agentPages, behavioral, cs, db, dsa, java, rag, lld, lldProblems, localize, questions, route, topics, type Page } from '../content'
import { useStore } from '../store'
import { useLang, useTr } from '../i18n'
import { groupStats, pageStats } from '../progress'
import { quizAccBySection, readinessFor, READINESS_TEXT } from '../mastery'
import { dueCount } from '../review'
import type { Section } from '../quizBank'
import { shortTitle } from './Sidebar'
import { buildPlan, daysUntil, type PlanInput } from '../plan'
import { withListPages } from '../lists'
import { Guide } from './Guide'
import { Icon, type IconName } from './Icon'

/** Overall progress as a thin ring */
function Ring({ value }: { value: number }) {
  const r = 52
  const c = 2 * Math.PI * r
  return (
    <svg className="ring" viewBox="0 0 120 120" role="img" aria-label={`${value}%`}>
      <circle cx="60" cy="60" r={r} className="ring-track" />
      <circle cx="60" cy="60" r={r} className="ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - value / 100)} />
      <text x="60" y="60" className="ring-value">
        {value}%
      </text>
    </svg>
  )
}

export function Dashboard() {
  const { progress, profile, user, quiz } = useStore()
  const { lang } = useLang()
  const tr = useTr()
  const firstName = user?.displayName?.split(' ')[0]
  const daysLeft = daysUntil(profile.interviewDate)
  const subjects: [string, Page[], Section | null][] = [
    ['HLD', [...topics, ...questions], 'hld'],
    ['LLD', [...lld, ...lldProblems], 'lld'],
    ['Java', java, 'java'],
    ['Databases', db, 'db'],
    ['CS', cs, 'cs'],
    ['Behavioral', behavioral, null],
    ['DSA', dsa, 'dsa'],
    ['RAG', rag, 'rag'],
    ['Agentic AI', [...agentic, ...agentPages], 'agents'],
  ]
  const everything = subjects.flatMap(([, p]) => p)
  const all = groupStats(everything, progress)
  const started = everything.filter((p) => pageStats(p, progress).done > 0).length
  const due = dueCount(quiz)


  const quick: [IconName, string, string, string][] = [
    ['code', tr('Practice DSA', 'Practice DSA'), tr('C++ judge + points', 'C++ judge + points'), href('practice')],
    ['target', tr('Company prep', 'Company prep'), tr('Asli sawal, web se', 'Real questions, from the web'), href('company')],
    ['quiz', 'Quiz', tr('Har subject ke MCQs', 'MCQs, every subject'), href('quiz')],
    ['plan', tr('Mera plan', 'My plan'), tr('Day-by-day', 'Day by day'), href('plan')],
    ['bolt', tr('Day-of cockpit', 'Day-of cockpit'), tr('Last-minute revision', 'Last-minute revision'), href('cockpit')],
    ['star', tr('Daily review', 'Daily review'), tr('Spaced repetition', 'Spaced repetition'), href('review')],
    ['list', tr('Meri lists', 'My lists'), tr('Revise sets', 'Revise sets'), href('lists')],
    ['file', 'Resume', tr('Sawal + score', 'Questions + score'), href('resume')],
  ]

  return (
    <div className="dashboard">
      <header className="greet">
        <h1>{firstName ? tr(`Namaste, ${firstName}`, `Hi, ${firstName}`) : tr('Namaste', 'Welcome')}</h1>
        <a className="dash-link about-link" href={href('about')}>
          {tr('Viewinter kya kya karta hai?', 'What can Viewinter do?')} <Icon name="arrow" size={14} />
        </a>
        {daysLeft !== null && (
          <p className="countdown">
            <span className="mono">{daysLeft}</span> {tr('din baaki', daysLeft === 1 ? 'day left' : 'days left')}
          </p>
        )}
      </header>

 <a className="mock-hero" href={href('interview')}>
        <span className="mock-hero-text">
          <span className="eyebrow">{tr('Mock interview room', 'Mock interview room')}</span>
          <b>{tr('Asli interview jaisa, bina kisi ke saamne baithe', 'Practise the real thing before the real thing')}</b>
          <span className="muted">{tr('AI interviewer bolta aur sunta hai, camera on, whiteboard pe system design ya editor me code. End me score, verdict aur feedback.', 'An AI interviewer that talks and listens, your camera on, a whiteboard for system design or an editor for code. A score, a verdict and feedback at the end.')}</span>
          <span className="mock-hero-tags">
            <span>HLD</span>
            <span>LLD</span>
            <span>DSA</span>
            <span>Behavioral</span>
          </span>
        </span>
        <span className="mock-hero-cta">
          {tr('Interview shuru karo', 'Start an interview')} <Icon name="arrow" size={16} />
        </span>
      </a>

      <nav className="quick" aria-label={tr('Jaldi jao', 'Jump to')}>
        {quick.map(([icon, title, sub, link]) => (
          <a key={title} className="quick-card" href={link}>
            <Icon name={icon} size={18} />
            <span className="quick-text">
              <b>{title}</b>
              <span>{sub}</span>
            </span>
            <span className="quick-arrow">
              <Icon name="arrow" size={15} />
            </span>
          </a>
        ))}
      </nav>

      <PlanCard />

      {due > 0 && (
        <a className="review-banner" href={href('review')}>
          <span className="rb-icon">
            <Icon name="star" size={18} />
          </span>
          <span className="rb-text">
            <b>{tr(`${due} sawal review ke liye due`, `${due} ${due === 1 ? 'question' : 'questions'} due for review`)}</b>
            <span className="muted small">{tr('Galat aur starred sawal, spaced repetition pe wapas', 'Wrong and starred questions, spaced out')}</span>
          </span>
          <span className="rb-cta">
            {tr('Review karo', 'Review')} <Icon name="arrow" size={15} />
          </span>
        </a>
      )}

      <Readiness subjects={subjects} progress={progress} quizA={quiz.a} />

      <section className="dash-section" aria-label="Progress">
        <div className="dash-head">
          <span className="eyebrow">{tr('Progress', 'Progress')}</span>
          <span className="muted small">{tr('Har square ek page hai, click karke kholo', 'Each square is a page, click to open')}</span>
        </div>
        <div className="progress-map">
          <div className="progress-summary">
            <Ring value={all.percent} />
            <dl>
              <div>
                <dt>{tr('Pages poore', 'Pages done')}</dt>
                <dd className="mono">
                  {all.complete}/{everything.length}
                </dd>
              </div>
              <div>
                <dt>{tr('Shuru kiye', 'Started')}</dt>
                <dd className="mono">{started}</dd>
              </div>
              <div>
                <dt>{tr('Checklist', 'Checklist')}</dt>
                <dd className="mono">
                  {all.done}/{all.total}
                </dd>
              </div>
            </dl>
          </div>
          <div className="tiles">
            {subjects.map(([label, pages]) => {
              const st = groupStats(pages, progress)
              return (
                <div key={label} className="tile-row">
                  <span className="tile-label">{label}</span>
                  <span className="tile-grid">
                    {pages.map((p) => {
                      const s = pageStats(p, progress)
                      const state = s.complete ? 'done' : s.done > 0 ? 'half' : ''
                      return <a key={p.slug} href={route(p)} className={`tile ${state}`} title={`${shortTitle(localize(p, lang).title)}${s.total ? ` · ${s.done}/${s.total}` : ''}`} aria-label={shortTitle(localize(p, lang).title)} />
                    })}
                  </span>
                  <span className="tile-pct mono">{st.percent}%</span>
                </div>
              )
            })}
            <div className="tile-legend">
              <span>
                <i className="tile" /> {tr('baaki', 'to do')}
              </span>
              <span>
                <i className="tile half" /> {tr('shuru', 'started')}
              </span>
              <span>
                <i className="tile done" /> {tr('poora', 'done')}
              </span>
            </div>
          </div>
        </div>
      </section>

      <Guide />
    </div>
  )
}

/** Per-subject readiness: how much you've read blended with how well you answer quizzes, not just % done */
function Readiness({ subjects, progress, quizA }: { subjects: [string, Page[], Section | null][]; progress: Record<string, boolean>; quizA: Record<string, 0 | 1> }) {
  const { lang } = useLang()
  const tr = useTr()
  const acc = quizAccBySection(quizA)
  const rows = subjects.map(([label, pages, section]) => ({ label, pages, r: readinessFor(pages, progress, section, acc) }))
  const started = rows.filter((x) => x.r.label !== 'untouched')
  if (!started.length) return null
  const weakest = [...started].sort((a, b) => a.r.score - b.r.score)[0]
  const focusPage = weakest.pages.find((p) => !pageStats(p, progress).complete)

  return (
    <section className="dash-section readiness" aria-label={tr('Readiness', 'Readiness')}>
      <div className="dash-head">
        <span className="eyebrow">{tr('Readiness', 'Readiness')}</span>
        <span className="muted small">{tr('Padhai + quiz accuracy, sirf % nahi', 'Reading + quiz accuracy, not just % done')}</span>
      </div>
      <ul className="rd-list">
        {rows.map((x) => (
          <li key={x.label} className={`rd rd-${x.r.label}`}>
            <span className="rd-name">{x.label}</span>
            <span className="rd-bar" role="progressbar" aria-valuenow={x.r.score} aria-valuemin={0} aria-valuemax={100}>
              <i style={{ width: `${x.r.label === 'untouched' ? 0 : Math.max(4, x.r.score)}%` }} />
            </span>
            <span className="rd-tag">
              {x.r.label === 'untouched' ? '—' : READINESS_TEXT[x.r.label][lang]}
              {x.r.quizAcc !== null && <span className="muted"> · {x.r.quizAcc}%</span>}
            </span>
          </li>
        ))}
      </ul>
      {focusPage && (
        <p className="rd-focus small">
          {tr('Abhi yahan dhyan do', 'Focus here next')}: <a href={route(focusPage)}>{weakest.label} — {shortTitle(localize(focusPage, lang).title)}</a>
        </p>
      )}
    </section>
  )
}

const fmtMin = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m}m`)

/** The plan at a glance: make one, or follow it (progress, today's load, next page) */
function PlanCard() {
  const { progress, profile } = useStore()
  const { lang } = useLang()
  const tr = useTr()

  if (!profile.plan) {
    return (
      <section className="plan-card empty">
        <div className="plan-card-main">
          <span className="eyebrow">{tr('Study plan', 'Study plan')}</span>
          <h2>{tr('30 second me apna plan banao', 'Make your plan in 30 seconds')}</h2>
          <p className="muted">
            {tr(
              'Kitne din baaki aur roz kitne ghante, bas. Hum day-by-day plan bana denge, must-do topics pehle, aur roz tumhari progress se update hoga.',
              'Days left and hours a day, that is it. You get a day-by-day plan with must-do topics first, updated every day from your progress.',
            )}
          </p>
        </div>
        <div className="plan-card-actions">
          <a className="btn primary" href={href('plan')}>
            {tr('Plan banao', 'Make plan')} <Icon name="arrow" size={15} />
          </a>
        </div>
      </section>
    )
  }

  const daysLeft = daysUntil(profile.interviewDate)
  const input: PlanInput = profile.plan
  const plan = buildPlan(withListPages(input, profile.lists ?? []), (daysLeft ?? input.days ?? 14) + 1, (p) => pageStats(p, progress).complete)
  const today = plan.days[0]
  const remaining = plan.days.reduce((n, d) => n + d.items.length, 0) + plan.later.length
  const total = remaining + plan.doneCount
  const pct = total ? Math.round((plan.doneCount / total) * 100) : 0
  const next = today?.items.find((it) => !pageStats(it.page, progress).complete) ?? plan.days.find((d) => d.items.length)?.items[0]
  const todayMin = today?.items.reduce((n, it) => n + it.minutes, 0) ?? 0
  const list = input.list ? profile.lists?.find((l) => l.id === input.list) : undefined

  return (
    <section className="plan-card">
      <div className="plan-card-main">
        <div className="plan-card-top">
          <span className="eyebrow">{list ? `${tr('Plan', 'Plan')} · ${list.name}` : tr('Tumhara plan', 'Your plan')}</span>
        </div>
        <h2>
          {today?.revision
            ? tr('Aaj revision day hai', 'Today is revision day')
            : remaining === 0
              ? tr('Plan poora ho gaya', 'Plan complete')
              : tr(`Aaj: ${today?.items.length ?? 0} pages · ${fmtMin(todayMin)}`, `Today: ${today?.items.length ?? 0} pages · ${fmtMin(todayMin)}`)}
        </h2>
        <div className="plan-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={tr('Plan progress', 'Plan progress')}>
          <i style={{ width: `${pct}%` }} />
        </div>
        <p className="plan-card-stats mono small">
          <span>{pct}%</span>
          <span>
            {plan.doneCount}/{total} {tr('pages', 'pages')}
          </span>
          {plan.mustDoMissing > 0 && <span>{tr(`${plan.mustDoMissing} must-do fit nahi hue`, `${plan.mustDoMissing} must-do do not fit`)}</span>}
        </p>
      </div>
      <div className="plan-card-actions">
        {next && !today?.revision && (
          <a className="btn primary" href={route(next.page)}>
            {tr('Continue', 'Continue')}: {shortTitle(localize(next.page, lang).title)} <Icon name="arrow" size={15} />
          </a>
        )}
        {today?.revision && (
          <a className="btn primary" href={href('quiz')}>
            {tr('Starred quiz', 'Starred quiz')} <Icon name="arrow" size={15} />
          </a>
        )}
        <a className="btn" href={href('plan')}>
          {tr('Plan dekho / badlo', 'View / edit plan')}
        </a>
      </div>
    </section>
  )
}
