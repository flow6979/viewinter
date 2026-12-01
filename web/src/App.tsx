import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { allItems, pageBySlug } from './content'
import { useStore, readLocal, writeLocal } from './store'
import { OPEN_SETTINGS_EVENT, useGemini } from './gemini'
import { useGeminiSync } from './geminiSync'
import { pct } from './progress'
import { Sidebar } from './components/Sidebar'
import { Dashboard } from './components/Dashboard'
import { PageView, type ReadMode } from './components/PageView'
import { Quiz } from './components/Quiz'
import { Resume } from './components/Resume'
import { Lists } from './components/Lists'
import { MyNotes } from './components/MyNotes'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Company } from './company/Company'
import { About } from './components/About'
import { InterviewReport, InterviewSetup } from './interview/Interview'
import { InterviewRoom } from './interview/InterviewRoom'
import type { RoundType } from './interview/prompts'
import { PracticeList, ProblemView } from './dsa/PracticeView'
import { Planner } from './components/Planner'
import { Cockpit } from './components/Cockpit'
import { Review } from './components/Review'
import { NotesPanel } from './components/NotesPanel'
import { ChatPanel } from './components/ChatPanel'
import { AuthModal } from './components/AuthModal'
import { SettingsModal } from './components/SettingsModal'
import { Resizer, useMedia } from './components/Resizer'
import { CodeLangContext, type CodeLang } from './components/CodeBlock'
import { LangSwitch, useLang, useTr } from './i18n'
import { agentPageFor, localize } from './content'
import { lazy, Suspense } from 'react'
import { Checklist } from './components/Checklist'
import { Icon } from './components/Icon'
import { href, usePath } from './router'
import { Avatar, ProfileModal } from './components/ProfileModal'
import { Stats } from './components/Stats'
import { SharedListView } from './components/SharedListView'
import { CoffeeModal } from './components/CoffeeModal'
import { openCoffee, supportEnabled } from './support'

const AgentSection = lazy(() => import('./agents/AgentSection').then((m) => ({ default: m.AgentSection })))

const NAV = { min: 200, max: 440, fallback: 248 }
const PANEL = { min: 300, max: 720, fallback: 380 }

type Tab = 'notes' | 'ask' | 'mock'
type Theme = 'light' | 'dark'

function useRoute() {
  const path = usePath()
  const parts = path.split('/')
  if (parts[0] === 'quiz') return { view: 'quiz' as const, slug: 'quiz' }
  if (parts[0] === 'interview') return { view: (parts[1] === 'live' ? 'interviewLive' : parts[1] === 'report' ? 'interviewReport' : 'interview') as 'interview' | 'interviewLive' | 'interviewReport', slug: 'interview', reportId: parts[2] }
  if (parts[0] === 'about') return { view: 'about' as const, slug: 'about' }
  if (parts[0] === 'stats') return { view: 'stats' as const, slug: 'stats' }
  if (parts[0] === 'company') return { view: 'company' as const, slug: 'company' }
  if (parts[0] === 'practice') return { view: 'practice' as const, slug: 'practice', problem: parts[1] }
  if (parts[0] === 'lists') return { view: 'lists' as const, slug: 'lists' }
  if (parts[0] === 'notes') return { view: 'notes' as const, slug: 'notes' }
  if (parts[0] === 'list' && parts[1]) return { view: 'sharedList' as const, slug: 'lists', shareId: parts[1] }
  if (parts[0] === 'resume') return { view: 'resume' as const, slug: 'resume' }
  if (parts[0] === 'plan') return { view: 'plan' as const, slug: 'plan' }
  if (parts[0] === 'cockpit') return { view: 'cockpit' as const, slug: 'cockpit' }
  if (parts[0] === 'review') return { view: 'review' as const, slug: 'review' }
  if (parts[0] === 'agents') {
    const p = `/${parts.join('/')}`
    return { view: 'agents' as const, slug: agentPageFor(p).slug, path: p }
  }
  if (['topic', 'q', 'lld', 'lldp', 'java', 'db', 'cs', 'behavioral', 'rag', 'dsa', 'ai'].includes(parts[0]) && parts[1]) return { view: 'page' as const, slug: parts[1] }
  return { view: 'home' as const, slug: '' }
}


export function App() {
  const { user, authReady, progress } = useStore()
  useGeminiSync(user)
  const route = useRoute()
  const { view, slug } = route
  const { lang } = useLang()
  const tr = useTr()
  const page = view === 'page' ? pageBySlug.get(slug) : view === 'agents' ? agentPageFor(route.path ?? '/agents') : undefined
  const [tab, setTab] = useState<Tab>(() => readLocal('hld.tab', 'notes'))
  const [readMode, setReadMode] = useState<ReadMode>(() => readLocal('hld.mode', readLocal('hld.revision', false) ? 'revision' : 'full'))
  const [theme, setTheme] = useState<Theme>(() => readLocal('hld.theme', 'dark'))
  const [showAuth, setShowAuth] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showCoffee, setShowCoffee] = useState(false)
  useEffect(() => {
    const open = () => setShowCoffee(true)
    window.addEventListener('viewinter:open-coffee', open)
    return () => window.removeEventListener('viewinter:open-coffee', open)
  }, [])
  const gemini = useGemini()
  const hasKey = !!gemini.settings.apiKey
  // Key icon dot: orange = no key, red = last test failed
  const keyState = !hasKey ? 'attn' : gemini.status?.state === 'error' ? 'bad' : ''
  useEffect(() => {
    const open = () => setShowSettings(true)
    window.addEventListener(OPEN_SETTINGS_EVENT, open)
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open)
  }, [])
  const [navOpen, setNavOpen] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const [showProfile, setShowProfile] = useState(false)
  const [codeLang, setCodeLang] = useState<CodeLang>(() => readLocal('hld.codeLang', 'java'))
  useEffect(() => writeLocal('hld.codeLang', codeLang), [codeLang])
  const langCtx = useMemo(() => ({ lang: codeLang, setLang: setCodeLang }), [codeLang])
  // Desktop: both side columns can be dragged wider/narrower or hidden. Below 1024px they become overlays.
  const desktop = useMedia('(min-width: 1024px)')
  const [navW, setNavW] = useState<number>(() => readLocal('hld.navW', NAV.fallback))
  const [panelW, setPanelW] = useState<number>(() => readLocal('hld.panelW', PANEL.fallback))
  const [navHidden, setNavHidden] = useState<boolean>(() => readLocal('hld.navHidden', false))
  const [panelHidden, setPanelHidden] = useState<boolean>(() => readLocal('hld.panelHidden', true))

  useEffect(() => writeLocal('hld.navW', navW), [navW])
  useEffect(() => writeLocal('hld.panelW', panelW), [panelW])
  useEffect(() => writeLocal('hld.navHidden', navHidden), [navHidden])
  useEffect(() => writeLocal('hld.panelHidden', panelHidden), [panelHidden])
  useEffect(() => {
    if (desktop) {
      setNavOpen(false)
      setPanelOpen(false)
    }
  }, [desktop])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    writeLocal('hld.theme', theme)
  }, [theme])

  useEffect(() => writeLocal('hld.tab', tab), [tab])
  useEffect(() => writeLocal('hld.mode', readMode), [readMode])

  useEffect(() => {
    document.title = page ? `${localize(page, lang).title} · Viewinter` : view === 'quiz' ? 'Quiz · Viewinter' : view === 'plan' ? 'Plan · Viewinter' : view === 'cockpit' ? 'Day-of cockpit · Viewinter' : view === 'review' ? 'Daily review · Viewinter' : view === 'resume' ? 'Resume · Viewinter' : view === 'lists' ? 'My lists · Viewinter' : view === 'notes' ? 'My notes · Viewinter' : view === 'sharedList' ? 'Shared list · Viewinter' : view === 'practice' ? 'Practice · Viewinter' : view === 'company' ? 'Company prep · Viewinter' : view === 'about' ? 'About · Viewinter' : view === 'stats' ? 'Stats · Viewinter' : view.startsWith('interview') ? 'Mock interview · Viewinter' : 'Viewinter'
  }, [page, view, lang])

  // A new page starts at the top; switching language keeps the reader's place (see i18n.tsx)
  useEffect(() => {
    document.querySelector('.main')?.scrollTo(0, 0)
    window.scrollTo(0, 0)
  }, [page?.slug, view])

  const done = allItems.filter((i) => progress[i.id]).length
  const overall = pct(done, allItems.length)
  const effectiveTab: Tab = tab === 'mock' && page?.kind !== 'question' ? 'ask' : tab
  const showNav = desktop ? !navHidden : true
  const showPanel = !!page && (desktop ? !panelHidden : true)
  // The panel slides over the page instead of taking a column, so opening/closing never re-flows the article
  const gridStyle = desktop
    ? ({
        gridTemplateColumns: `${showNav ? navW : 0}px minmax(0, 1fr)`,
        '--panel-offset': `${showPanel ? panelW : 0}px`,
        '--panel-w': `${panelW}px`,
      } as React.CSSProperties)
    : undefined
  const toggleNav = () => (desktop ? setNavHidden((h) => !h) : setNavOpen((o) => !o))
  // "Start mock interview" on HLD problem pages: open the side panel on the Mock tab
  useEffect(() => {
    const open = () => {
      setTab('mock')
      if (desktop) setPanelHidden(false)
      else setPanelOpen(true)
    }
    window.addEventListener('viewinter:open-mock', open)
    return () => window.removeEventListener('viewinter:open-mock', open)
  }, [desktop])
  const togglePanel = () => (desktop ? setPanelHidden((h) => !h) : setPanelOpen((o) => !o))
  const panelVisible = desktop ? showPanel : panelOpen
  const closePanel = useCallback(() => (desktop ? setPanelHidden(true) : setPanelOpen(false)), [desktop])
  // Panel content stays mounted until the slide-out finishes, then unmounts (notes save on unmount)
  const [panelMounted, setPanelMounted] = useState(panelVisible)
  useEffect(() => {
    if (panelVisible) return setPanelMounted(true)
    const t = window.setTimeout(() => setPanelMounted(false), 320)
    return () => window.clearTimeout(t)
  }, [panelVisible])
  // Click anywhere outside the panel (or press Escape) to close it; dialogs opened from it don't count
  useEffect(() => {
    if (!panelVisible) return
    const keep = '.side-panel, .panel-toggle, .fab, .modal-backdrop, [role="dialog"]'
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null
      if (t?.isConnected && !t.closest(keep)) closePanel()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) closePanel()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [panelVisible, closePanel])

  return (
    <CodeLangContext.Provider value={langCtx}>
    <div className="app">
      <header className="topbar">
        <button
          className="icon-btn"
          onClick={toggleNav}
          aria-label={desktop ? (navHidden ? tr('Sidebar dikhao', 'Show sidebar') : tr('Sidebar chhupao', 'Hide sidebar')) : 'Menu'}
          title={desktop ? (navHidden ? tr('Sidebar dikhao', 'Show sidebar') : tr('Sidebar chhupao', 'Hide sidebar')) : 'Menu'}
          aria-expanded={desktop ? !navHidden : navOpen}
        >
          <Icon name="menu" />
        </button>
        <a href={href('')} className="logo" aria-label="Viewinter">
          <svg className="logo-mark" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="2" y="2" width="20" height="20" rx="5" />
            <path d="M7 8l5 9 5-9" />
          </svg>
          <span>Viewinter</span>
        </a>
        <div className="spacer" />
        {supportEnabled() && (
          <button className="icon-btn" onClick={openCoffee} aria-label={tr('Ek coffee pilao', 'Buy me a coffee')} title={tr('Ek coffee pilao', 'Buy me a coffee')}>
            <Icon name="cup" />
          </button>
        )}
        <LangSwitch />
        <button className="icon-btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label={tr('Theme badlo', 'Toggle theme')}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
        <button
          className={`icon-btn ${keyState}`}
          onClick={() => setShowSettings(true)}
          aria-label={tr('AI settings', 'AI settings')}
          title={!hasKey ? tr('AI set up karo', 'Set up AI') : gemini.status?.state === 'ok' ? tr('AI ready', 'AI ready') : 'AI'}
        >
          <Icon name="key" />
        </button>
        {page && (
          <button
            className={`icon-btn panel-toggle ${panelVisible ? 'on' : ''}`}
            onClick={togglePanel}
            aria-expanded={panelVisible}
            aria-label="Notes · AI"
            title="Notes · AI"
          >
            <Icon name="panel" />
          </button>
        )}
        {authReady &&
          (user ? (
            <button className="avatar-btn" onClick={() => setShowProfile(true)} aria-label={tr('Profile', 'Profile')} title={user.email ?? ''}>
              <Avatar name={user.displayName || user.email || '?'} />
            </button>
          ) : (
            <button className="btn primary small" onClick={() => setShowAuth(true)}>
              {tr('Login', 'Log in')}
            </button>
          ))}
      </header>


      <div className={`layout ${desktop ? 'desktop' : 'compact'}`} style={gridStyle}>
        {showNav && (
          <aside className={`nav ${navOpen ? 'open' : ''}`} aria-hidden={!desktop && !navOpen}>
            <Sidebar current={slug} onNavigate={() => setNavOpen(false)} />
            {desktop && (
              <Resizer side="right" width={navW} {...NAV} onChange={setNavW} label={tr('Sidebar ki width', 'Sidebar width')} />
            )}
          </aside>
        )}
        {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}

        <main className="main">
          <ErrorBoundary resetKey={slug}>
          {view === 'home' && <Dashboard />}
          {view === 'plan' && <Planner />}
          {view === 'cockpit' && <Cockpit />}
          {view === 'review' && <Review />}
          {view === 'quiz' && <Quiz hasKey={hasKey} onOpenSettings={() => setShowSettings(true)} />}
          {view === 'lists' && <Lists />}
          {view === 'notes' && <MyNotes onLogin={() => setShowAuth(true)} />}
          {view === 'sharedList' && 'shareId' in route && <SharedListView id={route.shareId} />}
          {view === 'company' && <Company />}
          {view === 'about' && <About />}
          {view === 'stats' && <Stats />}
          {view === 'interview' && <InterviewSetup />}
          {view === 'interviewReport' && 'reportId' in route && route.reportId && <InterviewReport id={route.reportId} />}
          {view === 'interviewLive' && <LiveRoom />}
          {view === 'practice' && (route.problem ? <ProblemView id={route.problem} /> : <PracticeList />)}
          {view === 'resume' && <Resume hasKey={hasKey} onOpenSettings={() => setShowSettings(true)} />}
          {view === 'page' && !page && (
            <div className="empty-state">
              <h1>{tr('Page nahi mila', 'Page not found')}</h1>
              <a href={href('')}>{tr('Dashboard pe jao', 'Go to dashboard')}</a>
            </div>
          )}
          {view === 'agents' && (
            <Suspense fallback={<p className="muted">Loading…</p>}>
              <AgentSection />
              {page && page.checklist.length > 0 && (
                <div className="agent-extra">
                  <Checklist page={localize(page, lang)} />
                </div>
              )}
            </Suspense>
          )}
          {view === 'page' && page && (
            <PageView
              page={page}
              mode={readMode}
              onMode={setReadMode}
              codeLang={codeLang}
              onCodeLang={setCodeLang}
            />
          )}
          </ErrorBoundary>
        </main>

        {page && (
          <aside className={`side-panel ${panelVisible ? 'open' : ''}`} aria-hidden={!panelVisible}>
            {panelMounted && (
            <>
            {desktop && <Resizer side="left" width={panelW} {...PANEL} onChange={setPanelW} label={tr('Panel ki width', 'Panel width')} />}
            <div className="tabs" role="tablist">
              {(['notes', 'ask', ...(page.kind === 'question' ? ['mock'] : [])] as Tab[]).map((t) => (
                <button key={t} role="tab" aria-selected={effectiveTab === t} className={`tab-${t} ${effectiveTab === t ? 'on' : ''}`} onClick={() => setTab(t)}>
                  {{ notes: 'Notes', ask: '✦ Ask AI', mock: 'Mock' }[t]}
                </button>
              ))}
              <button
                className="icon-btn panel-close"
                onClick={closePanel}
                aria-label={tr('Panel band karo', 'Close panel')}
                title={tr('Panel band karo', 'Close panel')}
              >
                ×
              </button>
            </div>
            {effectiveTab === 'notes' && <NotesPanel slug={page.slug} onLogin={() => setShowAuth(true)} />}
            {effectiveTab !== 'notes' && (
              <ChatPanel key={effectiveTab} page={page} mode={effectiveTab} hasKey={hasKey} onOpenSettings={() => setShowSettings(true)} onOpenNotes={() => setTab('notes')} />
            )}
            </>
            )}
          </aside>
        )}
      </div>

      {page && !panelVisible && (
        <button className="fab" onClick={togglePanel} aria-label={tr('Notes aur AI kholo', 'Open notes and AI')}>
          <Icon name="sparkle" size={18} />
          <span>Notes · AI</span>
        </button>
      )}

      {showAuth && <AuthModal onClose={() => setShowAuth(false)} />}
      {showProfile && <ProfileModal onClose={() => setShowProfile(false)} />}
      {showCoffee && <CoffeeModal onClose={() => setShowCoffee(false)} />}
      {showSettings && (
        <SettingsModal
          onClose={() => {
            setShowSettings(false)
          }}
        />
      )}
    </div>
    </CodeLangContext.Provider>
  )
}

/** Reads the room settings from the URL (?type&slug&m&v&c) */
function LiveRoom() {
  const q = new URLSearchParams(window.location.search)
  const type = (['hld', 'lld', 'dsa', 'behavioral'].includes(q.get('type') ?? '') ? q.get('type') : 'hld') as RoundType
  return <InterviewRoom type={type} slug={q.get('slug') ?? ''} minutes={Number(q.get('m')) || 45} voiceOn={q.get('v') !== '0'} camOn={q.get('c') !== '0'} />
}
