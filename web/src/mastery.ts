// Per-subject "readiness": blends how much you've read (checklist completion) with how well you answer
// (quiz accuracy) so the dashboard shows confidence, not just coverage. Quiz accuracy is computed from the
// questions whose section we know synchronously (the shipped SEED bank); AI-generated answers are ignored,
// which is fine — readiness degrades gracefully to read-% when a subject has little quiz data.
import type { Page } from './content'
import { groupStats } from './progress'
import { SEED, type Section } from './quizBank'

const seedSection = new Map(SEED.map((q) => [q.id, q.section]))

export type ReadinessLabel = 'untouched' | 'shaky' | 'solid' | 'ready'

export interface Readiness {
  readPct: number
  /** 0-100 over answered questions we can place in a section, or null if too few */
  quizAcc: number | null
  answered: number
  /** blended 0-100 */
  score: number
  label: ReadinessLabel
}

/** right/total per section, from the answers we can map to a section via the SEED bank */
export function quizAccBySection(a: Record<string, 0 | 1>): Map<Section, { right: number; total: number }> {
  const m = new Map<Section, { right: number; total: number }>()
  for (const [id, v] of Object.entries(a)) {
    const sec = seedSection.get(id)
    if (!sec) continue
    const e = m.get(sec) ?? { right: 0, total: 0 }
    e.total++
    if (v === 1) e.right++
    m.set(sec, e)
  }
  return m
}

const MIN_ANSWERED = 3

export function readinessFor(pages: Page[], progress: Record<string, boolean>, section: Section | null, accBySection: Map<Section, { right: number; total: number }>): Readiness {
  const readPct = groupStats(pages, progress).percent
  const acc = section ? accBySection.get(section) : undefined
  const answered = acc?.total ?? 0
  const quizAcc = acc && answered >= MIN_ANSWERED ? Math.round((acc.right / answered) * 100) : null
  // Blend read and quiz when we have enough quiz data; otherwise readiness is just coverage
  const score = quizAcc === null ? readPct : Math.round(0.5 * readPct + 0.5 * quizAcc)
  const label: ReadinessLabel = readPct === 0 && answered === 0 ? 'untouched' : score >= 75 ? 'ready' : score >= 40 ? 'solid' : 'shaky'
  return { readPct, quizAcc, answered, score, label }
}

export const READINESS_TEXT: Record<ReadinessLabel, { hi: string; en: string }> = {
  untouched: { hi: 'Shuru nahi kiya', en: 'Not started' },
  shaky: { hi: 'Kamzor', en: 'Shaky' },
  solid: { hi: 'Theek', en: 'Solid' },
  ready: { hi: 'Interview-ready', en: 'Interview-ready' },
}
