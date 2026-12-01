// Spaced repetition over the questions you got wrong or starred. A light Leitner scheme: each card sits in
// a box; answering it right in review moves it up a box (longer interval), wrong resets it to box 0 (due
// tomorrow). The schedule lives in this browser (localStorage); the cards themselves come from your synced
// quiz answers/stars, so what's due follows you, even if the exact intervals don't.
import { readLocal, writeLocal, type QuizState } from './store'

const KEY = 'hld.review'
const DAY = 86_400_000
/** Days until a card is due again, by Leitner box (0 = just missed) */
const INTERVALS = [1, 3, 7, 16, 35]

type Schedule = Record<string, { box: number; due: number }>
const todayNum = () => Math.floor(Date.now() / DAY)

const read = (): Schedule => readLocal<Schedule>(KEY, {})
const write = (s: Schedule) => writeLocal(KEY, s)

/** Cards worth reviewing: questions answered wrong, plus starred ones */
export function sourceIds(quiz: QuizState): string[] {
  const wrong = Object.entries(quiz.a)
    .filter(([, v]) => v === 0)
    .map(([id]) => id)
  return [...new Set([...wrong, ...quiz.s])]
}

/** Of those, the ones due today or earlier (a card never reviewed is due now) */
export function dueIds(quiz: QuizState): string[] {
  const s = read()
  const t = todayNum()
  return sourceIds(quiz).filter((id) => {
    const e = s[id]
    return !e || e.due <= t
  })
}

export const dueCount = (quiz: QuizState): number => dueIds(quiz).length

/** Reschedule a card after a review grade */
export function grade(id: string, correct: boolean) {
  const s = read()
  const t = todayNum()
  const cur = s[id] ?? { box: 0, due: t }
  const box = correct ? Math.min(cur.box + 1, INTERVALS.length - 1) : 0
  s[id] = { box, due: t + INTERVALS[box] }
  write(s)
}
