import { Collection } from 'discord.js'

import { createMockMessage } from 'src/__tests__/test-utils'
import {
  collectMessageMedia,
  describeMedia,
  toStoredMedia,
} from 'src/messages/message-media'

interface FakeAttachment {
  id: string
  url: string
  name: string
  contentType: string | null
  size: number
}

function attachment(
  id: string,
  name: string,
  contentType: string | null,
): FakeAttachment {
  return {
    id,
    url: `https://cdn.discordapp.com/attachments/c/${id}/${name}?ex=1&sig=x`,
    name,
    contentType,
    size: 2048,
  }
}

function messageWith(id: string, attachments: FakeAttachment[]) {
  return createMockMessage({
    id,
    channelId: 'chan-1',
    attachments: new Collection(attachments.map(a => [a.id, a])),
  })
}

describe('collectMessageMedia', () => {
  it('returns nothing for a message without attachments', () => {
    expect(collectMessageMedia(messageWith('m1', []))).toEqual([])
  })

  it('collects images by content type', () => {
    const message = messageWith('m1', [
      attachment('a1', 'cat.png', 'image/png'),
    ])

    expect(collectMessageMedia(message)).toEqual([
      {
        origin: 'attachment',
        kind: 'image',
        url: 'https://cdn.discordapp.com/attachments/c/a1/cat.png?ex=1&sig=x',
        name: 'cat.png',
        contentType: 'image/png',
        sizeBytes: 2048,
        channelId: 'chan-1',
        messageId: 'm1',
        attachmentId: 'a1',
      },
    ])
  })

  it('collects videos by content type', () => {
    const message = messageWith('m1', [
      attachment('a1', 'clip.mp4', 'video/mp4'),
    ])

    expect(collectMessageMedia(message).map(m => m.kind)).toEqual(['video'])
  })

  it('leaves out other files', () => {
    const message = messageWith('m1', [
      attachment('a1', 'notes.pdf', 'application/pdf'),
      attachment('a2', 'song.mp3', 'audio/mpeg'),
      attachment('a3', 'readme.txt', null),
      attachment('a4', 'cat.png', 'image/png'),
    ])

    expect(collectMessageMedia(message).map(m => m.attachmentId)).toEqual([
      'a4',
    ])
  })

  it('trusts a known content type over the file extension', () => {
    const message = messageWith('m1', [
      attachment('a1', 'image.png', 'application/pdf'),
    ])

    expect(collectMessageMedia(message)).toEqual([])
  })

  it('falls back to the extension when the content type is missing', () => {
    const message = messageWith('m1', [
      attachment('a1', 'photo.JPG', null),
      attachment('a2', 'clip.webm', null),
    ])

    const media = collectMessageMedia(message)

    expect(media.map(m => [m.attachmentId, m.kind, m.contentType])).toEqual([
      ['a1', 'image', null],
      ['a2', 'video', null],
    ])
  })

  it('falls back to the extension for a generic content type', () => {
    const message = messageWith('m1', [
      attachment('a1', 'clip.mov', 'application/octet-stream'),
    ])

    expect(collectMessageMedia(message).map(m => m.kind)).toEqual(['video'])
  })

  it('collects the replied-to message attachments after its own', () => {
    const message = messageWith('m1', [
      attachment('a1', 'cat.png', 'image/png'),
    ])
    const reference = messageWith('m0', [
      attachment('a0', 'dog.mp4', 'video/mp4'),
    ])

    const media = collectMessageMedia(message, reference)

    expect(
      media.map(m => [m.origin, m.kind, m.messageId, m.attachmentId]),
    ).toEqual([
      ['attachment', 'image', 'm1', 'a1'],
      ['reply', 'video', 'm0', 'a0'],
    ])
  })

  it('ignores a null reference', () => {
    expect(collectMessageMedia(messageWith('m1', []), null)).toEqual([])
  })
})

describe('toStoredMedia', () => {
  it('drops the url and keeps the ids', () => {
    const message = messageWith('m1', [
      attachment('a1', 'cat.png', 'image/png'),
    ])

    const [stored] = toStoredMedia(collectMessageMedia(message))

    expect(stored).not.toHaveProperty('url')
    expect(stored).toMatchObject({ messageId: 'm1', attachmentId: 'a1' })
  })
})

describe('describeMedia', () => {
  const media = (origin: 'attachment' | 'reply', kind: 'image' | 'video') => ({
    origin,
    kind,
    url: 'https://cdn.discordapp.com/x',
    name: 'x',
    contentType: null,
    sizeBytes: 1,
    channelId: 'c',
    messageId: 'm',
    attachmentId: 'a',
  })

  it('is null without media', () => {
    expect(describeMedia(undefined)).toBeNull()
    expect(describeMedia([])).toBeNull()
  })

  it('describes the message attachments', () => {
    expect(
      describeMedia([
        media('attachment', 'image'),
        media('attachment', 'video'),
      ]),
    ).toBe('The message has 1 image and 1 video attached.')
  })

  it('describes the replied-to message attachments', () => {
    expect(describeMedia([media('reply', 'image')])).toBe(
      'The message replies to one with 1 image attached.',
    )
  })

  it('describes both', () => {
    expect(
      describeMedia([media('attachment', 'image'), media('reply', 'video')]),
    ).toBe(
      'The message has 1 image attached. The message replies to one with 1 video attached.',
    )
  })
})
