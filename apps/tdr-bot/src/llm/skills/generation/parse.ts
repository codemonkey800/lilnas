/** Reading a person's short answer to a question the skill asked. */

const YES = /^\s*(y|yes|yep|yeah|yup|sure|do it|confirm)\b/i
const NO = /^\s*(n|no|nope|nah|cancel|stop|never\s*mind|don'?t)\b/i

const ORDINALS = [
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
]

const NUMBER_PICK = new RegExp(
  `^\\s*(?:the\\s+|number\\s+|no\\.?\\s*|#)?(\\d+|${ORDINALS.join('|')})(?:st|nd|rd|th)?(?:\\s+one)?\\s*[.!]?\\s*$`,
  'i',
)

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Words that can stand around a name in an answer: "let's go with X please". */
const PICK_FILLER = new Set(
  "a and choose do for go i i'd i'll it just let let's lets like model number ok okay one option pick please pls sure take thanks that the then this try use want will with yeah yep yes".split(
    ' ',
  ),
)

/**
 * Whether the text is about nothing but the name. "edit this with nano banana
 * 2, make it night" names a candidate too, but it is a new request, and taking
 * it for a pick would run, and charge for, the old one.
 */
function onlyNames(text: string, name: string): boolean {
  const spelled = [...normalise(name)].join('[^a-z0-9]*')
  const rest = text.toLowerCase().replace(new RegExp(spelled), ' ')
  return (rest.match(/[a-z0-9']+/g) ?? []).every(word => PICK_FILLER.has(word))
}

export const isYes = (text: string) => YES.test(text)
export const isNo = (text: string) => NO.test(text)

/** A bare number or ordinal ("2", "the second one") as a 1-based index. */
function pickedIndex(text: string): number | null {
  const match = NUMBER_PICK.exec(text)
  if (!match) return null
  const word = match[1].toLowerCase()
  const ordinal = ORDINALS.indexOf(word)
  return ordinal >= 0 ? ordinal + 1 : Number(word)
}

/**
 * The candidate a reply picks: by number, by ordinal, or by name (the whole
 * reply, or a name with only filler around it; the longest wins). Null when it
 * picks none.
 */
export function pickCandidate(
  text: string,
  candidates: string[],
): string | null {
  const index = pickedIndex(text)
  if (index !== null) return candidates[index - 1] ?? null

  const reply = normalise(text)
  if (!reply) return null

  const exact = candidates.find(name => normalise(name) === reply)
  if (exact) return exact

  const inside = candidates
    .filter(name => reply.includes(normalise(name)) && onlyNames(text, name))
    .sort((a, b) => b.length - a.length)
  return inside[0] ?? null
}
