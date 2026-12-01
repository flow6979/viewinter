import { useReadAloud } from '../speech'
import { useLang, useTr } from '../i18n'
import { Icon } from './Icon'

/** Read the whole article aloud, in the page's current language. Play → pause/resume + stop. */
export function ListenButton({ text }: { text: string }) {
  const { lang } = useLang()
  const tr = useTr()
  const r = useReadAloud()
  if (!r.supported) return null

  if (r.state === 'idle') {
    return (
      <button type="button" className="listen-btn" onClick={() => r.start(text, lang)}>
        <Icon name="sound" size={15} /> {tr('Sun lo', 'Listen')}
      </button>
    )
  }

  return (
    <span className="listen-ctrl">
      {r.state === 'playing' ? (
        <button type="button" className="listen-btn on" onClick={r.pause}>
          <span aria-hidden="true">❚❚</span> {tr('Ruko', 'Pause')}
        </button>
      ) : (
        <button type="button" className="listen-btn on" onClick={r.resume}>
          <span aria-hidden="true">▶</span> {tr('Chalao', 'Resume')}
        </button>
      )}
      <button type="button" className="listen-stop" onClick={r.stop} aria-label={tr('Band karo', 'Stop')} title={tr('Band karo', 'Stop')}>
        ✕
      </button>
    </span>
  )
}
