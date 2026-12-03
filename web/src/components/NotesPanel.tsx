import { useRef, useState, type DragEvent } from 'react'
import { useStore } from '../store'
import { firebaseEnabled } from '../firebase'
import { useTr } from '../i18n'
import { newNoteId, useNotes, type Note } from '../notes'
import { imageFilesFrom, imageToMarkdown, isImageFile, MAX_NOTE_CHARS } from '../images'
import { Markdown } from './Markdown'
import { Icon } from './Icon'

/** Notes for one article: a list of headings; open one to read or edit its body; drag or use ↑ ↓ to reorder.
 *  `general` is the "My notes" page's own notes, not tied to any article. `code` is the code-snippets section:
 *  same notes, but new ones open the "Add code" box first so you can paste an algorithm straight away. */
export function NotesPanel({ slug, onLogin, general, code }: { slug: string; onLogin: () => void; general?: boolean; code?: boolean }) {
  const { user } = useStore()
  const tr = useTr()
  const { notes, status, change } = useNotes(slug, tr('Mere notes', 'My notes'))
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<string | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)

  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const update = (id: string, patch: Partial<Note>) => change(notes.map((n) => (n.id === id ? { ...n, ...patch } : n)))
  const move = (from: number, to: number) => {
    if (to < 0 || to >= notes.length || from === to) return
    const next = [...notes]
    const [n] = next.splice(from, 1)
    next.splice(to, 0, n)
    change(next, 300)
  }
  const add = () => {
    const n: Note = { id: newNoteId(), title: '', body: '', at: Date.now() }
    change([...notes, n], 300)
    setOpen((s) => new Set(s).add(n.id))
    setEditing(n.id)
  }
  const remove = (n: Note) => {
    if (!confirm(tr(`"${n.title || 'Ye note'}" delete karein?`, `Delete "${n.title || 'this note'}"?`))) return
    change(
      notes.filter((x) => x.id !== n.id),
      300,
    )
    if (editing === n.id) setEditing(null)
  }
  const allOpen = notes.length > 0 && notes.every((n) => open.has(n.id))

  const onDrop = (e: DragEvent, to: number) => {
    e.preventDefault()
    const from = notes.findIndex((n) => n.id === dragId)
    if (from >= 0) move(from, to)
    setDragId(null)
    setOverId(null)
  }

  const label = {
    loading: tr('Load ho raha hai…', 'Loading…'),
    dirty: tr('Badlav…', 'Editing…'),
    saving: tr('Save ho raha hai…', 'Saving…'),
    saved: user ? tr('Account me saved', 'Saved to your account') : tr('Is browser me saved', 'Saved in this browser'),
    error: tr('Save nahi hua. Internet check karo.', 'Could not save. Check your internet connection.'),
  }[status]

  return (
    <div className="panel-body notes notes-list">
      <div className="notes-bar">
        <b>
          {notes.length} {notes.length === 1 ? tr('note', 'note') : tr('notes', 'notes')}
        </b>
        {notes.length > 1 && (
          <button className="link small" onClick={() => setOpen(allOpen ? new Set() : new Set(notes.map((n) => n.id)))}>
            {allOpen ? tr('Sab band karo', 'Collapse all') : tr('Sab kholo', 'Expand all')}
          </button>
        )}
        <button className="btn primary small notes-new" onClick={add} disabled={status === 'loading'}>
          <Icon name={code ? 'code' : 'plus'} size={14} /> {code ? tr('Naya code note', 'New code note') : tr('Naya note', 'New note')}
        </button>
      </div>

      {status === 'loading' ? (
        <p className="muted small">{label}</p>
      ) : notes.length === 0 ? (
        <div className="notes-empty">
          <Icon name={code ? 'code' : 'pen'} size={20} />
          {code ? (
            <>
              <p>{tr('Code snippets yahan rakho: algorithm, pattern, ya command, heading aur ek line context ke saath.', 'Keep code snippets here: an algorithm, pattern or command, with a heading and a line of context.')}</p>
              <p className="muted small">{tr('"Naya code note" dabao — code block me format bana rehta hai.', 'Press "New code note" — the code keeps its formatting in a code block.')}</p>
            </>
          ) : general ? (
            <p>{tr('Abhi koi note nahi hai. "Naya note" dabao aur likhna shuru karo.', 'No notes yet. Press "New note" to start writing.')}</p>
          ) : (
            <>
              <p>{tr('Is article ke notes yahan banenge: har note ki heading, kholo to poori baat.', 'Your notes for this article live here: a heading per note, open it for the details.')}</p>
              <p className="muted small">{tr('Tip: Ask AI ke kisi bhi jawab pe "Notes me daalo" dabao, AI usse revision note bana dega.', 'Tip: press "Add to notes" on any Ask AI answer and it becomes a revision note.')}</p>
            </>
          )}
        </div>
      ) : (
        <ol className="note-items">
          {notes.map((n, i) => {
            const isOpen = open.has(n.id)
            const isEditing = editing === n.id
            return (
              <li
                key={n.id}
                className={`note ${isOpen ? 'open' : ''} ${dragId === n.id ? 'dragging' : ''} ${overId === n.id && dragId !== n.id ? 'over' : ''}`}
                onDragOver={(e) => {
                  if (!dragId) return
                  e.preventDefault()
                  setOverId(n.id)
                }}
                onDrop={(e) => onDrop(e, i)}
              >
                <div
                  className="note-head"
                  draggable={!isEditing}
                  onDragStart={(e) => {
                    setDragId(n.id)
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragEnd={() => {
                    setDragId(null)
                    setOverId(null)
                  }}
                >
                  <span className="note-grip" aria-hidden="true" title={tr('Kheench ke order badlo', 'Drag to reorder')}>
                    ⋮⋮
                  </span>
                  <button className="note-title" onClick={() => toggle(n.id)} aria-expanded={isOpen}>
                    <span className="note-num mono">{i + 1}</span>
                    <span className="note-title-text">{n.title || <span className="muted">{tr('Bina heading', 'Untitled')}</span>}</span>
                    {n.ai && <span className="note-ai">✦ AI</span>}
                    <span className="note-chev" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                </div>

                {isOpen && (
                  <div className="note-body">
                    {isEditing ? (
                      <NoteEditor
                        note={n}
                        autoFocusTitle={!n.title}
                        autoCode={!!code && !n.title.trim() && !n.body.trim()}
                        onChange={(patch) => update(n.id, patch)}
                        onDone={() => {
                          setEditing(null)
                          // A note left completely empty is dropped
                          if (!n.title.trim() && !n.body.trim()) change(notes.filter((x) => x.id !== n.id), 300)
                        }}
                        onDelete={() => remove(n)}
                        tr={tr}
                      />
                    ) : (
                      <>
                        {n.body.trim() ? (
                          <div className="note-md">
                            <Markdown text={n.body} showAllCode />
                          </div>
                        ) : (
                          <p className="muted small">{tr('Abhi khaali hai.', 'Empty for now.')}</p>
                        )}
                        <div className="note-actions">
                          <button className="ghost-btn" onClick={() => setEditing(n.id)}>
                            <Icon name="pen" size={13} /> {tr('Edit', 'Edit')}
                          </button>
                          <button className="icon-btn" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={tr('Upar', 'Move up')}>
                            ↑
                          </button>
                          <button className="icon-btn" onClick={() => move(i, i + 1)} disabled={i === notes.length - 1} aria-label={tr('Neeche', 'Move down')}>
                            ↓
                          </button>
                          <button className="icon-btn note-del" onClick={() => remove(n)} aria-label={tr('Delete', 'Delete')}>
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}

      <div className="notes-foot">
        <span className={status === 'error' ? 'error small' : 'muted small'}>{label}</span>
        {!user && firebaseEnabled && (
          <button className="link small" onClick={onLogin}>
            {tr('Login karke sync karo', 'Log in to sync')}
          </button>
        )}
      </div>
    </div>
  )
}

// Languages the note code blocks highlight (must match the set registered in CodeBlock.tsx)
const CODE_LANGS: { id: string; label: string }[] = [
  { id: 'cpp', label: 'C++' },
  { id: 'java', label: 'Java' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'sql', label: 'SQL' },
  { id: 'bash', label: 'Bash' },
  { id: 'json', label: 'JSON' },
  { id: 'yaml', label: 'YAML' },
  { id: 'text', label: 'Plain text' },
]

/** The edit form for one note: heading + Markdown body, with image paste / drop / pick and a code block helper. */
function NoteEditor({
  note,
  autoFocusTitle,
  autoCode,
  onChange,
  onDone,
  onDelete,
  tr,
}: {
  note: Note
  autoFocusTitle: boolean
  autoCode?: boolean
  onChange: (patch: Partial<Note>) => void
  onDone: () => void
  onDelete: () => void
  tr: (hi: string, en: string) => string
}) {
  const taRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const codeRef = useRef<HTMLTextAreaElement>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [dragOver, setDragOver] = useState(false)
  // Code-snippet helper: paste code once, it is stored as a fenced block so it keeps its formatting.
  // In the Code notes section it opens straight away for a fresh note.
  const [codeOpen, setCodeOpen] = useState(!!autoCode)
  const [codeLang, setCodeLang] = useState('cpp')
  const [codeText, setCodeText] = useState('')

  // Insert text where the cursor is (or at the end), keeping the caret after it
  const insertAtCursor = (text: string) => {
    const ta = taRef.current
    const start = ta?.selectionStart ?? note.body.length
    const end = ta?.selectionEnd ?? note.body.length
    onChange({ body: note.body.slice(0, start) + text + note.body.slice(end) })
    requestAnimationFrame(() => {
      const el = taRef.current
      if (!el) return
      const pos = start + text.length
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  const addImages = async (files: File[]) => {
    if (!files.length) return
    setBusy(true)
    setErr('')
    try {
      const parts: string[] = []
      for (const f of files) parts.push(await imageToMarkdown(f))
      const md = parts.join('')
      if (note.body.length + md.length > MAX_NOTE_CHARS) {
        setErr(tr('Image bahut badi hai — note ki size limit cross ho jayegi.', 'That image is too large — it would exceed the note size limit.'))
        return
      }
      insertAtCursor(md)
    } catch {
      setErr(tr('Image add nahi ho payi.', 'Could not add that image.'))
    } finally {
      setBusy(false)
    }
  }

  const insertCode = () => {
    const code = codeText.replace(/\n+$/, '')
    if (!code.trim()) {
      setCodeOpen(false)
      return
    }
    insertAtCursor(`\n\n\`\`\`${codeLang}\n${code}\n\`\`\`\n\n`)
    setCodeText('')
    setCodeOpen(false)
  }

  return (
    <div className={`note-edit ${dragOver ? 'drag-over' : ''}`}>
      <input
        autoFocus={autoFocusTitle}
        value={note.title}
        onChange={(e) => onChange({ title: e.target.value })}
        placeholder={tr('Heading, jaise "Write-through vs write-back"', 'Heading, e.g. "Write-through vs write-back"')}
        aria-label={tr('Note ki heading', 'Note heading')}
      />
      <textarea
        ref={taRef}
        value={note.body}
        rows={Math.min(18, Math.max(5, note.body.split('\n').length + 1))}
        onChange={(e) => onChange({ body: e.target.value })}
        onPaste={(e) => {
          const imgs = imageFilesFrom(e.clipboardData)
          if (imgs.length) {
            e.preventDefault()
            void addImages(imgs)
          }
        }}
        onDrop={(e) => {
          const imgs = imageFilesFrom(e.dataTransfer)
          if (imgs.length) {
            e.preventDefault()
            setDragOver(false)
            void addImages(imgs)
          }
        }}
        onDragOver={(e) => {
          if ([...e.dataTransfer.types].includes('Files')) {
            e.preventDefault()
            setDragOver(true)
          }
        }}
        onDragLeave={() => setDragOver(false)}
        placeholder={tr('Body (Markdown chalega: - bullets, **bold**, `code`)', 'Body (Markdown works: - bullets, **bold**, `code`)')}
        aria-label={tr('Note ki body', 'Note body')}
      />
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void addImages([...(e.target.files ?? [])].filter(isImageFile))
          e.target.value = ''
        }}
      />

      {codeOpen && (
        <div className="note-code-box">
          <div className="note-code-bar">
            <label className="muted small">{tr('Bhasha', 'Language')}</label>
            <select value={codeLang} onChange={(e) => setCodeLang(e.target.value)} aria-label={tr('Code ki bhasha', 'Code language')}>
              {CODE_LANGS.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <textarea
            ref={codeRef}
            className="note-code-input"
            value={codeText}
            rows={Math.min(16, Math.max(6, codeText.split('\n').length + 1))}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setCodeText(e.target.value)}
            onKeyDown={(e) => {
              // Keep indentation: Tab inserts two spaces instead of moving focus
              if (e.key === 'Tab') {
                e.preventDefault()
                const t = e.currentTarget
                const s = t.selectionStart
                const en = t.selectionEnd
                setCodeText((v) => v.slice(0, s) + '  ' + v.slice(en))
                requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2))
              }
            }}
            placeholder={tr('Yahan apna code paste karo (indentation bani rahegi)', 'Paste your code here (indentation is kept)')}
            aria-label={tr('Code', 'Code')}
          />
          <div className="note-actions">
            <button className="btn primary small" onClick={insertCode} disabled={!codeText.trim()}>
              {tr('Code daal do', 'Insert code')}
            </button>
            <button
              className="link small"
              onClick={() => {
                setCodeOpen(false)
                setCodeText('')
              }}
            >
              {tr('Cancel', 'Cancel')}
            </button>
          </div>
        </div>
      )}

      <div className="note-actions">
        <button className="btn primary small" onClick={onDone}>
          {tr('Ho gaya', 'Done')}
        </button>
        <button className={`ghost-btn ${codeOpen ? 'on' : ''}`} onClick={() => setCodeOpen((o) => !o)}>
          <Icon name="code" size={13} /> {tr('Code', 'Add code')}
        </button>
        <button className="ghost-btn" onClick={() => fileRef.current?.click()} disabled={busy}>
          <Icon name="upload" size={13} /> {busy ? tr('Lag rahi…', 'Adding…') : tr('Image', 'Add image')}
        </button>
        <button className="link small danger" onClick={onDelete}>
          {tr('Delete', 'Delete')}
        </button>
      </div>
      <p className="note-img-hint small">
        {err ? (
          <span className="error">{err}</span>
        ) : (
          <span className="muted">{tr('Heading do, context likho, aur "Code" se algo/code daalo — format bana rehta hai.', 'Add a heading, write the context, and use "Add code" to drop in an algorithm — formatting is kept.')}</span>
        )}
      </p>
    </div>
  )
}
