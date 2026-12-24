import { AIMessage } from '@langchain/core/messages'
import { env } from '@lilnas/utils/env'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { Client, DiscordAPIError } from 'discord.js'
import { createWriteStream } from 'fs'
import { access, mkdir, rm } from 'fs/promises'
import type { Client as MinioClient } from 'minio'
import { nanoid } from 'nanoid'
import { MINIO_CONNECTION } from 'nestjs-minio'
import { basename, join } from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'

import { EnvKeys } from 'src/env'
import {
  JobOutput,
  MediaKind,
  OUTPUT_KIND,
} from 'src/generation/generation.types'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { formatUsd } from 'src/generation/money'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'
import {
  GenerationService,
  LATER_STEPS_DROPPED,
} from 'src/generation/service/generation.service'
import {
  GenerationVoiceService,
  Notice,
} from 'src/generation/voice/generation-voice.service'
import { tagged } from 'src/generation/voice/voice'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'

/** The largest output we copy; a bigger one fails the job. */
export const MAX_OUTPUT_BYTES = 500 * 1024 * 1024
/** Failed tries at delivering one job before it is marked failed. */
export const MAX_DELIVERY_ATTEMPTS = 5

const DEFAULT_BUCKET = 'generations'
const TEMP_ROOT = '/tmp/tdr-generations'
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000
const MAX_REDIRECTS = 5
const MAX_ERROR_LENGTH = 1000
const DISCORD_MAX_MESSAGE_LENGTH = 2000
const DISCORD_FILE_TOO_LARGE = 40005
/** Unknown channel, missing access: the channel is not coming back. */
const GONE_CHANNEL_CODES = new Set([10003, 50001])

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
}

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
}

const FALLBACK_EXTENSION: Record<MediaKind, string> = {
  image: 'png',
  video: 'mp4',
}

/** Words in MuAPI's error that mean it could not read one of our inputs. */
const INPUT_FETCH_ERROR = /download|fetch|url|unreachable|\b40[34]\b/i

/** A failure that retrying cannot fix; the job fails at once. */
class PermanentDeliveryError extends Error {}

/** The job's channel is missing or cannot be written to; retrying will not help. */
class GoneChannel extends Error {}

class OutputTooLargeError extends PermanentDeliveryError {
  constructor() {
    super(
      `the result is bigger than ${Math.round(MAX_OUTPUT_BYTES / 1024 / 1024)} MB`,
    )
  }
}

/** The pieces of a discord.js channel this service uses. */
interface SendableChannel {
  send(options: {
    content: string
    files?: { attachment: string; name: string }[]
    reply?: { messageReference: string; failIfNotExists: boolean }
    allowedMentions: { users: string[] }
  }): Promise<{ id: string }>
}

interface SendOptions {
  content: string
  files?: { attachment: string; name: string }[]
  replyTo?: string | null
  /** Who the post may ping; null for a post that mentions nobody. */
  userId: string | null
}

/** Where a job sits in its chain. */
interface ChainPlace {
  /** "step 1 of 2". */
  label: string
  /** True when steps come after it. */
  more: boolean
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function extensionOf(url: URL): string | null {
  const match = /\.([a-z0-9]{2,5})$/i.exec(url.pathname)
  const ext = match?.[1].toLowerCase()
  return ext && ext in EXTENSION_CONTENT_TYPES ? ext : null
}

/** Copies a finished MuAPI job's files to our bucket and tells the channel. */
@Injectable()
export class GenerationDeliveryService {
  private readonly logger = new Logger(GenerationDeliveryService.name)

  constructor(
    private readonly jobs: GenerationJobsRepository,
    private readonly client: Client,
    private readonly orchestration: LLMOrchestrationService,
    private readonly voice: GenerationVoiceService,
    @Inject(MINIO_CONNECTION) private readonly minio: MinioClient,
    private readonly service: GenerationService,
  ) {}

  /**
   * Delivers a job in status 'delivering' whose MuAPI result is terminal.
   * Every step records its progress on the row, so calling it again after a
   * crash or a thrown error carries on without copying or posting twice.
   *
   * @throws On a delivery failure that is worth retrying, until
   *   {@link MAX_DELIVERY_ATTEMPTS} is reached and the job is failed instead.
   */
  async deliver(job: GenerationJob, result: MuapiResult): Promise<void> {
    if (result.status !== 'completed') {
      if (result.status !== 'failed' && result.status !== 'cancelled') {
        throw new Error(
          `Job ${job.id} has a non-terminal MuAPI status '${result.status}'`,
        )
      }
      await this.guarded(job, () => this.deliverFailure(job, result))
      return
    }

    const dir = join(TEMP_ROOT, job.id)
    try {
      await this.guarded(job, () => this.deliverCompleted(job, result, dir))
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(err =>
        this.logger.warn({ err, jobId: job.id, dir }, 'Temp cleanup failed'),
      )
    }
  }

  /**
   * Says `notice` in the bot's voice in the job's channel, with the user's
   * mention in front and replying to the request message when there is one,
   * and writes what was posted to the channel's thread. `followUp` makes the
   * job's user's next message route to that skill. Waits for the channel's
   * turn in flight first, so the post comes after that turn's reply.
   *
   * A failed step of a chain also drops the steps after it, and the post says
   * which step it was and that the later ones were not run or charged.
   */
  async notify(
    job: GenerationJob,
    notice: Notice,
    followUp?: { skill: string; data: unknown },
  ): Promise<void> {
    const said =
      job.status === 'failed' ? await this.failedStep(job, notice) : notice
    await this.orchestration.whenIdle(job.channelId)
    const voiced = await this.voice.voice(job.channelId, said)
    const mention = `<@${job.userId}> `

    await this.send(job, {
      content: `${mention}${voiced.discord}`,
      replyTo: job.requestMessageId,
      userId: job.userId,
    })
    await this.appendToThread(
      job,
      new AIMessage({
        content: `${mention}${voiced.thread}`,
        additional_kwargs: { generation: { jobId: job.id } },
      }),
      followUp && { userId: job.userId, ...followUp },
    )
  }

  /** `notice` about a failed step, with the rest of its chain stopped and said. */
  private async failedStep(
    job: GenerationJob,
    notice: Notice,
  ): Promise<Notice> {
    if (!job.chainId) return notice
    await this.service.stopLaterSteps(job)
    const place = await this.chainPlace(job)
    if (!place) return notice

    return {
      ...notice,
      text: `${place.label}: ${notice.text}${place.more ? ` ${LATER_STEPS_DROPPED}` : ''}`,
      require: [
        ...(notice.require ?? []),
        place.label,
        ...(place.more ? ['not run or charged'] : []),
      ],
    }
  }

  private async chainPlace(job: GenerationJob): Promise<ChainPlace | null> {
    if (!job.chainId) return null
    const total = (await this.jobs.listChain(job.chainId)).length
    if (total < 2) return null
    return {
      label: `step ${job.stepIndex + 1} of ${total}`,
      more: job.stepIndex + 1 < total,
    }
  }

  /**
   * Runs one delivery pass and applies the retry rules to what it throws:
   * permanent failures fail the job, other errors count an attempt and are
   * rethrown until the limit.
   */
  private async guarded(
    job: GenerationJob,
    run: () => Promise<void>,
  ): Promise<void> {
    try {
      await run()
    } catch (err) {
      const reason = reasonOf(err)
      const permanent =
        err instanceof PermanentDeliveryError || err instanceof GoneChannel
      this.logger.error({ err, jobId: job.id, permanent }, 'Delivery failed')

      if (permanent) {
        await this.failJob(job, reason, err instanceof GoneChannel)
        return
      }

      const attempts = (await this.currentAttempts(job)) + 1
      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        await this.failJob(
          job,
          `delivery failed after ${attempts} attempts: ${reason}`,
          false,
        )
        return
      }
      await this.jobs.update(job.id, { deliveryAttempts: attempts })
      throw err
    }
  }

  private async currentAttempts(job: GenerationJob): Promise<number> {
    const fresh = await this.jobs.findById(job.id)
    return fresh?.deliveryAttempts ?? job.deliveryAttempts
  }

  /** Marks the job failed and, unless the channel is gone, tells the user once. */
  private async failJob(
    job: GenerationJob,
    reason: string,
    channelGone: boolean,
  ): Promise<void> {
    const failed = await this.jobs.transition(job.id, 'delivering', {
      status: 'failed',
      error: reason,
    })
    if (!failed) {
      this.logger.warn({ jobId: job.id }, 'Job left delivering before failing')
      return
    }
    // with nowhere to post, the steps after this one are still not wanted
    if (channelGone) {
      if (failed.chainId) await this.service.stopLaterSteps(failed)
      return
    }

    try {
      await this.notify(failed, {
        operation: 'generation.undelivered',
        text: "that one finished but i couldn't deliver it.",
        context: `The finished result could not be posted. ${tagged('user_text', job.promptSummary ?? '')}`,
        tail: `the error was: ${cut(reason, MAX_ERROR_LENGTH)}`,
      })
    } catch (err) {
      this.logger.warn({ err, jobId: job.id }, 'Could not tell the user')
    }
  }

  private async deliverFailure(
    job: GenerationJob,
    result: MuapiResult,
  ): Promise<void> {
    const error = cut(
      result.error?.trim() || 'MuAPI did not say why',
      MAX_ERROR_LENGTH,
    )
    const fetchError = INPUT_FETCH_ERROR.test(error)
    const hint = fetchError
      ? ' try attaching the file instead of linking it.'
      : ''

    await this.notify(
      { ...job, status: 'failed' },
      {
        operation: 'generation.failure',
        text: `that one ${result.status === 'cancelled' ? 'was cancelled' : 'failed'}. you weren't charged.${hint}`,
        context: tagged('user_text', job.promptSummary ?? ''),
        require: ["weren't charged", ...(fetchError ? [/attach/i] : [])],
        tail: `the error was: ${error}`,
      },
    )
    await this.finish(job, { status: 'failed', error })
  }

  private async deliverCompleted(
    job: GenerationJob,
    result: MuapiResult,
    dir: string,
  ): Promise<void> {
    if (result.outputs.length === 0) {
      throw new PermanentDeliveryError('MuAPI finished but returned no files')
    }

    const outputs = await this.copyOutputs(job, result.outputs, dir)

    // a step with more behind it is posted as it lands, without a mention
    const place = await this.chainPlace(job)
    const step = place?.more ? place.label : null
    const userId = step ? null : job.userId

    const notice = this.resultNotice(job, outputs, step)
    const mention = userId ? `<@${userId}> ` : ''
    let line = `${mention}${notice.text}`
    if (!job.deliveryMessageId) {
      // Wait for the turn that submitted the job to post its reply; voicing
      // comes after so the thread already holds the request and the ack.
      await this.orchestration.whenIdle(job.channelId)
      const voiced = await this.voice.voice(job.channelId, notice)
      line = `${mention}${voiced.thread}`
      const messageId = await this.sendResult(
        job,
        outputs,
        dir,
        `${mention}${voiced.discord}`,
        userId,
      )
      await this.jobs.update(job.id, { deliveryMessageId: messageId })
    }

    await this.appendToThread(job, this.resultMessage(job, outputs, line))
    // before the row is finished, so a restart in between comes back here
    if (step) await this.startNextStep(job)
    await this.finish(job, { status: 'completed', completedAt: new Date() })
  }

  /** Submits the step after `job`, and says so when it could not start. */
  private async startNextStep(job: GenerationJob): Promise<void> {
    const next = await this.service.startNextStep(job)
    if (next.kind !== 'failed') return

    try {
      await this.notify(next.job, {
        operation: 'generation.stepFailed',
        text: next.message,
        context: tagged('user_text', next.job.promptSummary ?? ''),
        require: next.mayHaveCharged ? ['may still have charged'] : [],
      })
    } catch (err) {
      this.logger.warn({ err, jobId: next.job.id }, 'Could not tell the user')
    }
  }

  private async finish(
    job: GenerationJob,
    patch: Parameters<GenerationJobsRepository['transition']>[2],
  ): Promise<void> {
    const done = await this.jobs.transition(job.id, 'delivering', patch)
    if (!done) {
      this.logger.warn(
        { jobId: job.id, status: patch.status },
        'Job left delivering before it was finished',
      )
    }
  }

  /** Copies each output not on the row yet, saving the row after every copy. */
  private async copyOutputs(
    job: GenerationJob,
    urls: string[],
    dir: string,
  ): Promise<JobOutput[]> {
    const kind = OUTPUT_KIND[job.taskType]
    const bucket = env(EnvKeys.GENERATION_BUCKET, DEFAULT_BUCKET)
    const publicBase = env(EnvKeys.MINIO_PUBLIC_URL).replace(/\/+$/, '')
    let saved = [...job.outputs]
    const result: JobOutput[] = []

    for (const [index, sourceUrl] of urls.entries()) {
      const existing = saved.find(output => output.sourceUrl === sourceUrl)
      if (existing) {
        result.push(existing)
        continue
      }

      await mkdir(dir, { recursive: true })
      const file = await this.download(sourceUrl, dir, `${job.id}-${index}`)
      const key = `${nanoid(21)}/${basename(file.path)}`
      await this.minio.fPutObject(bucket, key, file.path, {
        'Content-Type': file.contentType,
      })

      const output: JobOutput = {
        sourceUrl,
        bucket,
        key,
        publicUrl: `${publicBase}/${bucket}/${key}`,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        kind,
      }
      saved = [...saved, output]
      result.push(output)
      await this.jobs.update(job.id, { outputs: saved })
      this.logger.log({ jobId: job.id, key, sourceUrl }, 'Output copied')
    }
    return result
  }

  /**
   * Streams one MuAPI output to `dir`. Only https is followed, including each
   * redirect hop; a file over {@link MAX_OUTPUT_BYTES} fails the job.
   */
  private async download(
    sourceUrl: string,
    dir: string,
    stem: string,
  ): Promise<{ path: string; contentType: string; sizeBytes: number }> {
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    let url = this.requireHttps(sourceUrl)
    let response = await fetch(url, { signal, redirect: 'manual' })

    for (
      let hops = 0;
      response.status >= 300 && response.status < 400;
      hops++
    ) {
      const location = response.headers.get('location')
      if (!location || hops >= MAX_REDIRECTS) {
        throw new PermanentDeliveryError('the result link redirected too far')
      }
      await response.body?.cancel()
      url = this.requireHttps(new URL(location, url).toString())
      response = await fetch(url, { signal, redirect: 'manual' })
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error(`downloading the result failed with ${response.status}`)
    }

    const declared = Number(response.headers.get('content-length'))
    if (declared > MAX_OUTPUT_BYTES) {
      await response.body.cancel()
      throw new OutputTooLargeError()
    }

    const headerType = response.headers
      .get('content-type')
      ?.split(';')[0]
      .trim()
      .toLowerCase()
    const urlExt = extensionOf(url)
    const contentType =
      headerType && headerType !== 'application/octet-stream'
        ? headerType
        : urlExt
          ? EXTENSION_CONTENT_TYPES[urlExt]
          : (headerType ?? 'application/octet-stream')
    const ext =
      urlExt ??
      CONTENT_TYPE_EXTENSIONS[contentType] ??
      FALLBACK_EXTENSION[contentType.startsWith('video/') ? 'video' : 'image']
    const path = join(dir, `${stem}.${ext}`)

    let sizeBytes = 0
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length
        if (sizeBytes > MAX_OUTPUT_BYTES) callback(new OutputTooLargeError())
        else callback(null, chunk)
      },
    })
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      createWriteStream(path),
      { signal },
    )
    return { path, contentType, sizeBytes }
  }

  private requireHttps(raw: string): URL {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new PermanentDeliveryError('the result link is not a valid URL')
    }
    if (url.protocol !== 'https:') {
      throw new PermanentDeliveryError('the result link is not https')
    }
    return url
  }

  /** The channel message with the files, or with links when Discord says too large. */
  private async sendResult(
    job: GenerationJob,
    outputs: JobOutput[],
    dir: string,
    line: string,
    userId: string | null,
  ): Promise<string> {
    const files = await this.localFiles(outputs, dir)
    try {
      return await this.send(job, {
        content: line,
        files,
        replyTo: job.requestMessageId,
        userId,
      })
    } catch (err) {
      if (
        err instanceof DiscordAPIError &&
        err.code === DISCORD_FILE_TOO_LARGE
      ) {
        this.logger.log(
          { jobId: job.id },
          'Files too large for Discord, sending links',
        )
        const links = outputs.map(output => output.publicUrl).join('\n')
        return this.send(job, {
          content: `${line}\n${links}`,
          replyTo: job.requestMessageId,
          userId,
        })
      }
      throw err
    }
  }

  /** The files to attach; any not on disk (after a crash) come back from our bucket. */
  private async localFiles(
    outputs: JobOutput[],
    dir: string,
  ): Promise<{ attachment: string; name: string }[]> {
    const files: { attachment: string; name: string }[] = []
    for (const output of outputs) {
      const name = basename(output.key)
      const path = join(dir, name)
      const present = await access(path).then(
        () => true,
        () => false,
      )
      if (!present) {
        await mkdir(dir, { recursive: true })
        await this.minio.fGetObject(output.bucket, output.key, path)
      }
      files.push({ attachment: path, name })
    }
    return files
  }

  /** The finished result as a notice; its fixed text is the fallback line. */
  private resultNotice(
    job: GenerationJob,
    outputs: JobOutput[],
    step: string | null,
  ): Notice {
    const kind = outputs[0]?.kind ?? OUTPUT_KIND[job.taskType]
    const noun = outputs.length > 1 ? `${outputs.length} ${kind}s` : kind
    const lead =
      outputs.length > 1 ? `here are your ${noun}` : `here's your ${noun}`
    const price =
      job.estimatedCostUsd === null ? null : formatUsd(job.estimatedCostUsd)

    const required = price ? [job.model, price] : [job.model]
    const line = `${lead} (${price ? `${job.model}, ${price}` : job.model})`

    return {
      operation: step ? 'generation.stepResult' : 'generation.result',
      text: step ? `${step}: ${line}` : line,
      context: [
        `The finished result is attached to this post: ${noun}, made with ${job.model}${price ? ` for ${price}` : ''}.`,
        step
          ? `It is ${step} of their request, not the final result; do not say the whole request is done.`
          : null,
        job.promptSummary
          ? `What was asked for: ${tagged('user_text', job.promptSummary)}`
          : null,
      ]
        .filter(Boolean)
        .join(' '),
      require: step ? [step, ...required] : required,
    }
  }

  /** The thread note: the line that was posted, then the factual record. */
  private resultMessage(
    job: GenerationJob,
    outputs: JobOutput[],
    line: string,
  ): AIMessage {
    const kind = outputs[0]?.kind ?? OUTPUT_KIND[job.taskType]
    const links = outputs.map(output => output.publicUrl).join(' ')
    const prompt = job.promptSummary ? ` Prompt: ${job.promptSummary}.` : ''
    return new AIMessage({
      content: `${line}\nGenerated ${outputs.length > 1 ? `${outputs.length} ${kind}s` : `${kind === 'image' ? 'an' : 'a'} ${kind}`} with ${job.model} (job ${job.id}).${prompt} Link${outputs.length > 1 ? 's' : ''}: ${links}`,
      additional_kwargs: { generation: { jobId: job.id } },
    })
  }

  /** A thread write that fails is logged; it never fails the delivery. */
  private async appendToThread(
    job: GenerationJob,
    message: AIMessage,
    followUp?: { userId: string; skill: string; data: unknown },
  ): Promise<void> {
    try {
      await this.orchestration.appendToThread({
        channelId: job.channelId,
        messages: [message],
        followUp,
      })
    } catch (err) {
      this.logger.warn(
        { err, jobId: job.id, channelId: job.channelId },
        'Could not write the generation to the thread',
      )
    }
  }

  /**
   * Sends one message to the job's channel and returns its id.
   *
   * @throws {GoneChannel} When the channel no longer exists or cannot be
   *   sent to.
   */
  private async send(
    job: GenerationJob,
    options: SendOptions,
  ): Promise<string> {
    const channel = await this.resolveChannel(job.channelId)
    const message = await channel.send({
      content: cut(options.content, DISCORD_MAX_MESSAGE_LENGTH),
      ...(options.files?.length ? { files: options.files } : {}),
      ...(options.replyTo
        ? {
            reply: {
              messageReference: options.replyTo,
              failIfNotExists: false,
            },
          }
        : {}),
      allowedMentions: { users: options.userId ? [options.userId] : [] },
    })
    return message.id
  }

  private async resolveChannel(channelId: string): Promise<SendableChannel> {
    let channel
    try {
      channel = await this.client.channels.fetch(channelId)
    } catch (err) {
      if (
        err instanceof DiscordAPIError &&
        GONE_CHANNEL_CODES.has(Number(err.code))
      ) {
        throw new GoneChannel(`channel ${channelId} is gone`)
      }
      throw err
    }
    if (!channel?.isSendable()) {
      throw new GoneChannel(`channel ${channelId} is gone or not sendable`)
    }
    return channel
  }
}
