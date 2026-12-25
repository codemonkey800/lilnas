import { BaseMessage, HumanMessage } from '@langchain/core/messages'
import { env } from '@lilnas/utils/env'
import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { Client, DiscordAPIError, Message } from 'discord.js'
import type { Client as MinioClient } from 'minio'
import { MINIO_CONNECTION } from 'nestjs-minio'
import { z } from 'zod'

import { EnvKeys } from 'src/env'
import { GenerationInput } from 'src/generation/generation.types'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { extractLinks, parseStorageUrl } from 'src/generation/media/links'
import {
  DISCORD_MEDIA_HOSTS,
  httpRangeReader,
  objectRangeReader,
  RangeReader,
  readMp4DurationSec,
} from 'src/generation/media/media-duration'
import type { MessageMedia, ReplyContext } from 'src/messages/message-media'

/** At most this many inputs from the user's earlier messages. */
const MAX_HISTORY_INPUTS = 5
/** At most this many earlier messages are looked up to learn who wrote them. */
const MAX_HISTORY_LOOKUPS = 20
/** Completed jobs of the channel whose outputs are offered. */
const RECENT_JOBS = 3
const SUMMARY_CHARS = 100

/** Unknown channel, unknown message, missing access, missing permissions. */
const GONE_DISCORD_CODES: ReadonlySet<number> = new Set([
  10003, 10008, 50001, 50013,
])
const MISSING_OBJECT_CODES: ReadonlySet<string> = new Set([
  'NotFound',
  'NoSuchKey',
  'NoSuchBucket',
])

const ATTACHMENT_GONE = 'that attachment is gone, attach it again'
const ATTACHMENT_UNREADABLE =
  "i couldn't re-read that attachment from discord. try again in a bit."
const RESULT_GONE =
  "that earlier result is gone (they're only kept for 30 days). make it again or attach the file."
const RESULT_UNREADABLE =
  "i couldn't check on that earlier result. try again in a bit."

/** A chosen input cannot be used; the message is written for the user. */
export class InputError extends Error {}

const storedMediaSchema = z.object({
  origin: z.enum(['attachment', 'reply']),
  kind: z.enum(['image', 'video']),
  name: z.string(),
  contentType: z.string().nullable(),
  sizeBytes: z.number(),
  channelId: z.string(),
  messageId: z.string(),
  attachmentId: z.string(),
})

type StoredItem = z.infer<typeof storedMediaSchema>

/** A history item with the Discord id stamped on the message that holds it. */
type HistoryItem = StoredItem & { senderId?: string }

/** An input before its group gives it a ref. */
type Candidate = Omit<GenerationInput, 'ref'>

function numbered(prefix: string, items: Candidate[]): GenerationInput[] {
  return items.map((item, index) => ({ ref: `${prefix}${index + 1}`, ...item }))
}

function fromAttachment(
  item: StoredItem,
  source: 'attachment' | 'reply' | 'history',
  url?: string,
): Candidate {
  return {
    kind: item.kind,
    source,
    ...(url ? { url } : {}),
    name: item.name,
    ...(item.contentType ? { contentType: item.contentType } : {}),
    sizeBytes: item.sizeBytes,
    discord: {
      channelId: item.channelId,
      messageId: item.messageId,
      attachmentId: item.attachmentId,
    },
  }
}

/** A job's files, named after the model and prompt so they can be told apart. */
function fromOutputs(job: GenerationJob): Candidate[] {
  const summary = job.promptSummary?.slice(0, SUMMARY_CHARS)
  const name = summary ? `${job.model}: ${summary}` : job.model
  return job.outputs.map((output, outputIndex) => ({
    kind: output.kind,
    source: 'result',
    url: output.publicUrl,
    name,
    contentType: output.contentType,
    sizeBytes: output.sizeBytes,
    jobId: job.id,
    outputIndex,
  }))
}

/** The media stored on the user messages of the history, newest message first. */
function storedMediaOf(history: BaseMessage[]): HistoryItem[] {
  return history.toReversed().flatMap(message => {
    const media: unknown = message.additional_kwargs?.media
    if (!HumanMessage.isInstance(message) || !Array.isArray(media)) return []
    const stamp: unknown = message.additional_kwargs.senderId
    const senderId = typeof stamp === 'string' ? stamp : undefined
    return media.flatMap((item: unknown) => {
      const parsed = storedMediaSchema.safeParse(item)
      return parsed.success ? [{ ...parsed.data, senderId }] : []
    })
  })
}

/**
 * Lists the media a request may use and makes the chosen ones ready to send.
 * MuAPI gets links (it can fetch both Discord's and our storage's), so nothing
 * is copied or uploaded, and a URL from user text is never requested.
 *
 * The Discord client and MinIO are global in the app. They are optional here
 * because the graph-test app has neither and still builds the generation module.
 */
@Injectable()
export class GenerationInputResolver {
  private readonly logger = new Logger(GenerationInputResolver.name)

  constructor(
    private readonly jobs: GenerationJobsRepository,
    @Optional() private readonly client?: Client,
    @Optional()
    @Inject(MINIO_CONNECTION)
    private readonly minio?: MinioClient,
  ) {}

  /** Everything a request in this message could use, labelled for the planning model. */
  async available(ctx: {
    text: string
    media: MessageMedia[]
    replyTo?: ReplyContext
    history: BaseMessage[]
    channelId: string
    userId: string
  }): Promise<GenerationInput[]> {
    const attached = ctx.media
      .filter(media => media.origin === 'attachment')
      .map(media => fromAttachment(media, 'attachment', media.url))
    const replied = await this.repliedTo(ctx.media, ctx.replyTo)
    const current = [...attached, ...replied]

    const links = this.links(
      [ctx.text, ctx.replyTo?.content ?? ''],
      new Set(current.map(input => input.url)),
    )
    const earlier = await this.fromHistory(
      ctx.history,
      ctx.userId,
      new Set(current.map(input => input.discord?.attachmentId)),
    )
    const recent = await this.jobs.recentCompleted(ctx.channelId, RECENT_JOBS)

    return [
      ...numbered('A', attached),
      ...numbered('R', replied),
      ...numbered('L', links),
      ...numbered('H', earlier),
      ...numbered('P', recent.flatMap(fromOutputs)),
    ]
  }

  /**
   * Make chosen inputs ready: fresh links, video lengths.
   *
   * @throws {InputError} With a message for the user.
   */
  async ready(inputs: GenerationInput[]): Promise<GenerationInput[]> {
    const ready: GenerationInput[] = []
    for (const input of inputs) ready.push(await this.readyOne(input))
    return ready
  }

  /**
   * A link to an input's file that works now, for the admin page. Null when
   * there is none: a page not downloaded yet, or a step that has not run.
   *
   * @throws {InputError} When a Discord attachment cannot be re-read.
   */
  async currentUrl(input: GenerationInput): Promise<string | null> {
    if (input.kind === 'page') return null
    if (input.discord) return this.freshAttachmentUrl(input)
    return input.url ?? null
  }

  private async readyOne(input: GenerationInput): Promise<GenerationInput> {
    let next = input
    if (input.source === 'reply' || input.source === 'history') {
      next = { ...input, url: await this.freshAttachmentUrl(input) }
    }
    if (input.source === 'result') await this.requireStored(input)

    if (next.kind !== 'video' || !next.url) return next
    const durationSec = await this.videoDurationSec(next.url, next.source)
    return durationSec === undefined ? next : { ...next, durationSec }
  }

  /** The bot's own delivery stands for its job's files, not its attachments. */
  private async repliedTo(
    media: MessageMedia[],
    replyTo?: ReplyContext,
  ): Promise<Candidate[]> {
    if (replyTo?.fromBot) {
      const job = await this.jobs.findByDeliveryMessageId(replyTo.messageId)
      if (job?.outputs.length) return fromOutputs(job)
    }
    return media
      .filter(item => item.origin === 'reply')
      .map(item => fromAttachment(item, 'reply', item.url))
  }

  private links(
    texts: string[],
    offered: ReadonlySet<string | undefined>,
  ): Candidate[] {
    const found = new Map(
      texts.flatMap(extractLinks).map(link => [link.url, link]),
    )
    return [...found.values()]
      .filter(link => !offered.has(link.url))
      .map(({ url, kind }) => ({
        kind,
        source: kind === 'page' ? 'page' : 'link',
        url,
        name: url,
      }))
  }

  /**
   * History is the whole channel's. A stamped message says who sent it, and all
   * its media is theirs to use, what they replied to included. For an unstamped
   * one Discord is asked who posted the file, which only answers that for an
   * attachment: a reply's `messageId` is the replied-to message.
   */
  private async fromHistory(
    history: BaseMessage[],
    userId: string,
    offered: Set<string | undefined>,
  ): Promise<Candidate[]> {
    const found: Candidate[] = []
    const authors = new Map<string, string | null>()

    for (const item of storedMediaOf(history)) {
      if (found.length >= MAX_HISTORY_INPUTS) break
      if (offered.has(item.attachmentId)) continue

      let owner: string | null | undefined = item.senderId
      if (owner === undefined) {
        if (item.origin !== 'attachment') continue
        owner = authors.get(item.messageId)
        if (owner === undefined) {
          if (authors.size >= MAX_HISTORY_LOOKUPS) break
          owner = await this.authorOf(item.channelId, item.messageId)
          authors.set(item.messageId, owner)
        }
      }
      if (owner !== userId) continue

      offered.add(item.attachmentId)
      found.push(fromAttachment(item, 'history'))
    }
    return found
  }

  /** Null when the message cannot be read; its media is then not offered. */
  private async authorOf(
    channelId: string,
    messageId: string,
  ): Promise<string | null> {
    try {
      const message = await this.fetchMessage(channelId, messageId)
      return message?.author.id ?? null
    } catch (err) {
      this.logger.debug(
        { err, channelId, messageId },
        'could not read an earlier message',
      )
      return null
    }
  }

  private async fetchMessage(
    channelId: string,
    messageId: string,
    options?: { force: boolean },
  ): Promise<Message | null> {
    if (!this.client) return null
    const channel = await this.client.channels.fetch(channelId)
    if (!channel?.isTextBased()) return null
    return channel.messages.fetch({ message: messageId, ...options })
  }

  /** Discord's attachment links are signed and expire, so the message is re-read. */
  private async freshAttachmentUrl(input: GenerationInput): Promise<string> {
    if (!input.discord) throw new InputError(ATTACHMENT_GONE)
    const { channelId, messageId, attachmentId } = input.discord

    let message: Message | null
    try {
      // forced: a cached message keeps its old link and outlives a delete
      message = await this.fetchMessage(channelId, messageId, { force: true })
    } catch (err) {
      if (
        err instanceof DiscordAPIError &&
        GONE_DISCORD_CODES.has(Number(err.code))
      ) {
        throw new InputError(ATTACHMENT_GONE)
      }
      this.logger.warn(
        { err, channelId, messageId },
        'could not re-read an attachment',
      )
      throw new InputError(ATTACHMENT_UNREADABLE)
    }

    const attachment = message?.attachments.get(attachmentId)
    if (!attachment) throw new InputError(ATTACHMENT_GONE)
    return attachment.url
  }

  /** Results are removed from storage after 30 days. */
  private async requireStored(input: GenerationInput): Promise<void> {
    const location = input.url ? this.storedObject(input.url) : null
    if (!location) throw new InputError(RESULT_GONE)
    if (!this.minio) throw new InputError(RESULT_UNREADABLE)

    try {
      await this.minio.statObject(location.bucket, location.key)
    } catch (err) {
      const code = (err as { code?: unknown }).code
      if (typeof code === 'string' && MISSING_OBJECT_CODES.has(code)) {
        throw new InputError(RESULT_GONE)
      }
      this.logger.warn({ err, ...location }, 'could not stat a result')
      throw new InputError(RESULT_UNREADABLE)
    }
  }

  private storedObject(url: string) {
    return parseStorageUrl(url, env(EnvKeys.MINIO_PUBLIC_URL, ''))
  }

  /**
   * Undefined when it cannot be measured; pricing then asks first. Our storage
   * is read through MinIO, Discord's CDN over https, and nothing else at all. A
   * pasted link is never opened, whatever its host.
   */
  private async videoDurationSec(
    url: string,
    source: GenerationInput['source'],
  ): Promise<number | undefined> {
    try {
      const reader = this.rangeReaderFor(url, source)
      if (!reader) return undefined
      return (await readMp4DurationSec(reader)) ?? undefined
    } catch (err) {
      this.logger.warn({ err, source }, 'could not measure a video')
      return undefined
    }
  }

  private rangeReaderFor(
    url: string,
    source: GenerationInput['source'],
  ): RangeReader | null {
    const stored = this.storedObject(url)
    if (stored) {
      return this.minio
        ? objectRangeReader(this.minio, stored.bucket, stored.key)
        : null
    }
    if (source === 'link' || source === 'page') return null

    const host = new URL(url).hostname
    if (!DISCORD_MEDIA_HOSTS.some(allowed => allowed === host)) return null
    return httpRangeReader(url, { allowedHosts: DISCORD_MEDIA_HOSTS })
  }
}
