import {
  AIMessage,
  type BaseMessage,
  SystemMessage,
} from '@langchain/core/messages'
import dedent from 'dedent'

/** How many recent AI replies the opener note looks at, like the style note. */
export const OPENER_REPLIES = 5

/** How many words of a reply count as its opening. */
const OPENER_WORDS = 3

/** Mentions, mention-like markup and emoji tokens that are not words. */
const NOT_WORDS = /<@[!&]?\d+>|<a?:\w+:\d+>|:\w+:/g

/**
 * The first two or three words of each of the last `count` AI replies in
 * `messages`, newest first, lower-cased, no duplicates.
 */
export function recentOpeners(
  messages: readonly BaseMessage[],
  count = OPENER_REPLIES,
): string[] {
  const openers = new Set<string>()

  const replies = messages
    .filter(message => AIMessage.isInstance(message))
    .slice(-count)
    .reverse()

  for (const reply of replies) {
    const words = String(reply.text)
      .replace(NOT_WORDS, ' ')
      .toLowerCase()
      .split(/\s+/)
      .map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter(word => /[\p{L}\p{N}]/u.test(word))
      .slice(0, OPENER_WORDS)

    if (words.length > 0) openers.add(words.join(' '))
  }

  return [...openers]
}

/**
 * A note naming those openers and telling the model to start differently;
 * null when there are none.
 */
export function openerNote(openers: readonly string[]): SystemMessage | null {
  if (openers.length === 0) return null

  const list = openers.map(opener => `"${opener}"`).join(', ')
  return new SystemMessage(dedent`
    Your last replies in this chat started with: ${list}. Start this one differently: do not reuse the first word or the interjection of any of them.
  `)
}

/** True when `text` has every needle; strings compare case-insensitively. */
export function keepsFacts(
  text: string,
  require: readonly (string | RegExp)[],
): boolean {
  return require.every(needle =>
    typeof needle === 'string'
      ? text.toLowerCase().includes(needle.toLowerCase())
      : needle.test(text),
  )
}

/** Longest slice of user or error text handed to a model as data. */
const TAGGED_CHARS = 300

/** `text` as data for a model: no markup or line breaks, cut short, inside `tag` tags. */
export function tagged(
  tag: 'user_text' | 'error_text',
  text: string,
  max = TAGGED_CHARS,
): string {
  const clean = text
    .replace(/[<>\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
  return `<${tag}>${clean}</${tag}>`
}
