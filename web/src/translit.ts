// Best-effort Roman-Hinglish -> Devanagari so a Hindi (hi-IN) TTS voice pronounces it like Hindi instead
// of spelling out Latin letters. It is phonetic and imperfect (Hinglish spelling is inconsistent and can't
// tell dental त from retroflex ट), but for common words it reads far more naturally than Roman-on-English.
// English tech terms get a Devanagari phonetic spelling too — which is how Hindi speakers actually say them.

// Longest keys first so digraphs win over single letters.
const CONS: [string, string][] = [
  ['chh', 'छ'], ['ksh', 'क्ष'], ['shh', 'ष'],
  ['kh', 'ख'], ['gh', 'घ'], ['ch', 'च'], ['jh', 'झ'], ['th', 'थ'], ['dh', 'ध'], ['ph', 'फ'], ['bh', 'भ'], ['sh', 'श'],
  ['k', 'क'], ['g', 'ग'], ['c', 'क'], ['j', 'ज'], ['t', 'त'], ['d', 'द'], ['n', 'न'], ['p', 'प'], ['f', 'फ'], ['b', 'ब'],
  ['m', 'म'], ['y', 'य'], ['r', 'र'], ['l', 'ल'], ['v', 'व'], ['w', 'व'], ['s', 'स'], ['h', 'ह'], ['z', 'ज़'], ['x', 'क्स'], ['q', 'क'],
]
// Independent vowel + its matra (the sign placed after a consonant). 'a' matra is empty (inherent vowel).
const VOW: [string, string, string][] = [
  ['aa', 'आ', 'ा'], ['ai', 'ऐ', 'ै'], ['au', 'औ', 'ौ'], ['ee', 'ई', 'ी'], ['ii', 'ई', 'ी'], ['oo', 'ऊ', 'ू'], ['uu', 'ऊ', 'ू'],
  ['a', 'अ', ''], ['i', 'इ', 'ि'], ['u', 'उ', 'ु'], ['e', 'ए', 'े'], ['o', 'ओ', 'ो'],
]
const HALANT = '्'

function matchCons(s: string, i: number): [string, string] | null {
  for (const [k, d] of CONS) if (s.startsWith(k, i)) return [k, d]
  return null
}
function matchVow(s: string, i: number): [string, string, string] | null {
  for (const v of VOW) if (s.startsWith(v[0], i)) return v
  return null
}

/** Transliterate one lowercase a-z word. */
function word(w: string): string {
  let out = ''
  let i = 0
  while (i < w.length) {
    const c = matchCons(w, i)
    if (c) {
      i += c[0].length
      const v = matchVow(w, i)
      if (v) {
        out += c[1] + v[2] // consonant + vowel sign
        i += v[0].length
      } else {
        // no vowel after this consonant: add halant (kills the inherent 'a') for clusters and word-end
        out += c[1] + HALANT
      }
      continue
    }
    const v = matchVow(w, i)
    if (v) {
      out += v[1] // independent vowel (word start or after a vowel)
      i += v[0].length
      continue
    }
    out += w[i]
    i += 1
  }
  return out
}

/** Transliterate mixed text; only a-z runs are converted, everything else is left as-is. */
export function toDevanagari(text: string): string {
  return text.replace(/[A-Za-z]+/g, (w) => word(w.toLowerCase()))
}
