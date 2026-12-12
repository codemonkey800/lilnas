import type { Attachment } from 'discord.js'

import type { Message } from 'src/messages/types'

export type MediaKind = 'image' | 'video'

export interface MessageMedia {
  /** On the message itself, or on the message it replies to. */
  origin: 'attachment' | 'reply'
  kind: MediaKind
  url: string
  name: string
  contentType: string | null
  sizeBytes: number
  channelId: string
  messageId: string
  attachmentId: string
}

export interface ReplyContext {
  messageId: string
  content: string
  /** The replied-to message was written by this bot. */
  fromBot: boolean
}

/** What is stored with the message in history: MessageMedia without the url. */
export type StoredMedia = Omit<MessageMedia, 'url'>

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'bmp',
  'heic',
  'heif',
])

const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'webm',
  'mkv',
  'm4v',
  'avi',
  'mpeg',
  'mpg',
])

/** Content types that say nothing about the file, so the extension decides. */
const GENERIC_CONTENT_TYPES = new Set(['application/octet-stream'])

function kindFromExtension(name: string): MediaKind | null {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return null
  const extension = name.slice(dot + 1).toLowerCase()
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  return null
}

/**
 * Image or video, from the content type first and the file extension when the
 * content type is missing or generic; null for any other file.
 */
function attachmentKind(attachment: Attachment): MediaKind | null {
  const contentType = attachment.contentType?.toLowerCase().trim()
  if (contentType && !GENERIC_CONTENT_TYPES.has(contentType)) {
    if (contentType.startsWith('image/')) return 'image'
    if (contentType.startsWith('video/')) return 'video'
    return null
  }
  return kindFromExtension(attachment.name ?? '')
}

function mediaOf(message: Message, origin: MessageMedia['origin']) {
  const media: MessageMedia[] = []
  for (const attachment of message.attachments.values()) {
    const kind = attachmentKind(attachment)
    if (!kind) continue
    media.push({
      origin,
      kind,
      url: attachment.url,
      name: attachment.name ?? '',
      contentType: attachment.contentType ?? null,
      sizeBytes: attachment.size,
      channelId: message.channelId,
      messageId: message.id,
      attachmentId: attachment.id,
    })
  }
  return media
}

/** Image and video attachments of `message`, then of `reference`. */
export function collectMessageMedia(
  message: Message,
  reference?: Message | null,
): MessageMedia[] {
  return [
    ...mediaOf(message, 'attachment'),
    ...(reference ? mediaOf(reference, 'reply') : []),
  ]
}

/** `media` without the signed URL, which expires; the IDs re-read the message. */
export function toStoredMedia(media: MessageMedia[]): StoredMedia[] {
  return media.map(m => ({
    origin: m.origin,
    kind: m.kind,
    name: m.name,
    contentType: m.contentType,
    sizeBytes: m.sizeBytes,
    channelId: m.channelId,
    messageId: m.messageId,
    attachmentId: m.attachmentId,
  }))
}

function count(n: number, noun: string): string {
  return `${n} ${noun}`
}

function describeKinds(media: MessageMedia[]): string {
  const images = media.filter(m => m.kind === 'image').length
  const videos = media.filter(m => m.kind === 'video').length
  return [images && count(images, 'image'), videos && count(videos, 'video')]
    .filter(Boolean)
    .join(' and ')
}

/**
 * One line for the router describing the media of a turn, or null when there
 * is none, e.g. "The message has 1 image and 1 video attached." or "The
 * message replies to one with 1 image attached."
 */
export function describeMedia(
  media: MessageMedia[] | undefined,
): string | null {
  if (!media?.length) return null
  const own = media.filter(m => m.origin === 'attachment')
  const replied = media.filter(m => m.origin === 'reply')
  const parts: string[] = []
  if (own.length) {
    parts.push(`The message has ${describeKinds(own)} attached.`)
  }
  if (replied.length) {
    parts.push(
      `The message replies to one with ${describeKinds(replied)} attached.`,
    )
  }
  return parts.join(' ')
}
