import { Injectable } from '@nestjs/common'
import { remark } from 'remark'

import { remarkFixLinkPlugin } from 'src/utils/fix-link'

/**
 * Discord tokens that open with '<' + a letter, which remark escapes to '\<'
 * as if they started an HTML tag: animated emoji '<a:name:id>' and timestamps
 * '<t:unix>' / '<t:unix:R>'. Static emoji and mentions start with ':', '@' or
 * '#' and pass through untouched.
 */
const ESCAPED_DISCORD_TOKEN_RE =
  /\\(<a:[A-Za-z0-9_]{2,32}:\d{17,20}>|<t:-?\d+(?::[tTdDfFR])?>)/g

/** Drops the '\' remark puts before Discord tokens so they render. */
export function unescapeDiscordTokens(markdown: string): string {
  return markdown.replace(ESCAPED_DISCORD_TOKEN_RE, '$1')
}

/**
 * A bare http(s) URL in text: not the destination of '[text](url)' or an
 * autolink '<url>' (remark already keeps those intact), and without trailing
 * sentence punctuation or emphasis markers. It also ends where link text
 * closes ('](' or ']['), so '[url](url)' is never consumed as one URL; other
 * brackets stay, as in '?a[0]=1'.
 */
const BARE_URL_RE =
  /(?<![(<\w])https?:\/\/(?:(?!\][([])[^\s<>*`])*[^\s<>*`.,;:!?'")\]]/g

const URL_PLACEHOLDER_RE = /zzurlprotect(\d+)zz/g

/**
 * Swaps bare URLs for alphanumeric placeholders. Remark reads '_' inside a
 * URL as emphasis ('/_abc/gen_x_-0.png') and escapes the rest, which corrupts
 * storage links; a placeholder has no markdown to misread.
 */
export function protectUrls(content: string): {
  text: string
  restore: (markdown: string) => string
} {
  const urls: string[] = []
  const text = content.replace(BARE_URL_RE, url => {
    urls.push(url)
    return `zzurlprotect${urls.length - 1}zz`
  })
  return {
    text,
    restore: markdown =>
      markdown.replace(
        URL_PLACEHOLDER_RE,
        (match, index: string) => urls[Number(index)] ?? match,
      ),
  }
}

/** The stringify settings sanitizeResponse sets on the remark processor. */
interface StringifySettingsHost {
  data(key: 'settings', value: { bullet: '-' | '*' | '+' }): unknown
}

/**
 * Remark plugin that writes list bullets as '-', not remark's default '*', so
 * a skill's '- **name**' lines reach Discord as written.
 */
export function remarkDashBulletsPlugin(this: StringifySettingsHost) {
  this.data('settings', { bullet: '-' })
}

@Injectable()
export class ResponseSanitizer {
  async sanitizeResponse(content: string): Promise<string> {
    const { text, restore } = protectUrls(content)
    const result = await remark()
      .use(remarkFixLinkPlugin)
      .use(remarkDashBulletsPlugin)
      .process(text)
    return unescapeDiscordTokens(restore(result.toString()))
  }
}
