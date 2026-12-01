---
date: 2026-12-01
topic: open-ideation
focus: open-ended improvements to Viewinter
---

# Ideation: Viewinter improvements

## Codebase Context
React 19 + Vite SPA, no backend; Firebase optional (auth + Firestore sync) else localStorage; GitHub Pages. Bilingual (Hinglish/English) interview-prep content. Features: checklists + progress %, study plan with interview-date countdown, per-article notes (with images), colour line-highlights, Ask AI + live mock-interview room (voice/video/whiteboard) via the user's own Gemini key, revision/quick read modes, MCQ quiz (Gemini-generated, cached in shared Firestore), DSA practice (C++ on godbolt), company prep (web-grounded), resume Q&A, shareable topic lists, agentic-AI labs (Pyodide). Key gap: rich usage signals (quiz accuracy, mock scores, highlights, progress) are captured but siloed and never fed back into the study loop.

## Ranked Ideas

### 1. Adaptive readiness engine (signal spine)  — SELECTED, implementing
**Description:** One per-topic mastery model fusing checklist %, quiz accuracy, DSA solved, and mock scorecards into a per-subject Shaky/Solid/Interview-ready gauge, and a Planner that re-weights toward weak areas.
**Rationale:** "100% read, 40% quiz" misleads; all inputs exist but don't talk.
**Downsides:** scoring-formula tuning.
**Confidence:** 85% · **Complexity:** Medium · **Status:** Explored

### 2. Spaced-repetition review queue  — SELECTED, implementing
**Description:** SM-2 schedule over wrong MCQs, starred items, highlights, and decision-table flashcards; "Due today: N cards" surface.
**Rationale:** highest-ROI retention mechanic; data already captured.
**Confidence:** 85% · **Complexity:** Medium · **Status:** Explored

### 3. Day-of cockpit + cram-triage  — SELECTED, implementing
**Description:** Countdown-aware revision screen stitching quick-looks + notes + starred + first-5-min checklist; cram mode when must-dos don't fit.
**Confidence:** 80% · **Complexity:** Medium · **Status:** Explored

### 4. "Explain it back" voice check in articles  — SELECTED, implementing
**Description:** Per-article mic button; speak a 60s explanation, Gemini checks key points. Reuses mock STT + scoring.
**Confidence:** 72% · **Complexity:** Medium · **Status:** Explored

### 5. Extend live mock room to LLD / DSA / behavioral
**Confidence:** 70% · **Complexity:** High · **Status:** Unexplored

### 6. Company-targeted prep track
**Confidence:** 72% · **Complexity:** Medium · **Status:** Unexplored

### 7. Interactive diagram recall (fill-in-the-blanks)
**Confidence:** 60% · **Complexity:** Medium-High · **Status:** Unexplored

### Quick wins
- Streak + "Continue today" resume rail.
- Resume → auto-seeded STAR story bank.
- Zero-friction AI key setup + no-key fallbacks.

### Also requested
- ER diagrams in the Core-entities section of HLD design questions (implementing alongside #1–#4).

## Rejection Summary
| # | Idea | Reason Rejected |
|---|------|-----------------|
| 1 | Community answer bank / shared highlights / peer-mock | Too expensive; moderation + privacy; not grounded in single-user app |
| 2 | "Trending in interviews" dashboard | Low learner value; owner-only data |
| 3 | Admin cache-seeding tool | Niche owner utility |
| 4 | Full content dependency-graph as primary nav | Speculative, high effort; core folds into #1 |
| 5 | Interview debrief journal | Folds into #1 as a weakness feed |

## Session Log
- 2026-12-01: Initial ideation — ~40 candidates across 5 frames, 7 survivors + 3 quick wins. User selected #1–#4 to implement, plus ER diagrams in HLD core entities.
