#!/usr/bin/env tsx
/**
 * End-to-end test driver for tdr-bot (dev only).
 *
 * Logs in as the "TDR Bot Tester" bot, posts a message in the dev guild's
 * chat channel, collects tdr-bot's replies until the channel goes quiet, and
 * prints the result as JSON on stdout. Diagnostics go to stderr.
 *
 * Exit codes: 0 = tdr-bot replied (or stayed silent with --expect-none),
 * 1 = no reply before the timeout (or a reply with --expect-none),
 * 2 = setup error (missing token, channel not found, ...).
 */
import {
  ChannelType,
  Client,
  IntentsBitField,
  Message,
  MessageCreateOptions,
  PartialMessage,
  TextChannel,
} from 'discord.js'
import * as dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'

dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true })

const USAGE = `Usage: pnpm ai-test [options] <message>

Options:
  --channel <name|id>   Channel to post in (default: $TDR_CHAT_CHANNEL or tdr-bot-chat)
  --no-mention          Send the message verbatim instead of @mentioning tdr-bot
  --reply-to <id>       Send as a reply to this message id
  --file <path>         Attach a file (repeatable)
  --idle <seconds>      Stop after this long without a new reply or edit (default 10)
  --timeout <seconds>   Give up after this long overall (default 120)
  --expect-none         Succeed only if tdr-bot does NOT reply
  -h, --help            Show this help`

interface Options {
  text: string
  channel: string
  mention: boolean
  replyTo?: string
  files: string[]
  idleMs: number
  timeoutMs: number
  expectNone: boolean
}

class SetupError extends Error {}

function fail(message: string): never {
  throw new SetupError(message)
}

function parseSeconds(flag: string, value: string | undefined): number {
  const n = Number(value)
  if (!value || !Number.isFinite(n) || n <= 0) {
    fail(`${flag} needs a positive number of seconds`)
  }
  return n * 1000
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    text: '',
    channel: process.env.TDR_CHAT_CHANNEL || 'tdr-bot-chat',
    mention: true,
    files: [],
    idleMs: 10_000,
    timeoutMs: 120_000,
    expectNone: false,
  }
  const positional: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) fail(`${arg} needs a value\n\n${USAGE}`)
      return value
    }

    switch (arg) {
      case '-h':
      case '--help':
        console.log(USAGE)
        process.exit(0)
        break
      case '--channel':
        opts.channel = next()
        break
      case '--no-mention':
        opts.mention = false
        break
      case '--reply-to':
        opts.replyTo = next()
        break
      case '--file': {
        const file = path.resolve(next())
        if (!fs.existsSync(file)) fail(`File not found: ${file}`)
        opts.files.push(file)
        break
      }
      case '--idle':
        opts.idleMs = parseSeconds(arg, next())
        break
      case '--timeout':
        opts.timeoutMs = parseSeconds(arg, next())
        break
      case '--expect-none':
        opts.expectNone = true
        break
      default:
        if (arg.startsWith('--')) fail(`Unknown option ${arg}\n\n${USAGE}`)
        positional.push(arg)
    }
  }

  opts.text = positional.join(' ').trim()
  if (!opts.text && opts.files.length === 0) fail(USAGE)
  return opts
}

interface ReplyRecord {
  id: string
  content: string
  embeds: { title?: string; description?: string; url?: string }[]
  attachments: { name: string | null; url: string }[]
  reactions: string[]
  replyTo: string | null
  msSinceSent: number
  edited: boolean
}

function serialize(msg: Message, sentAt: number, edited: boolean): ReplyRecord {
  return {
    id: msg.id,
    content: msg.content,
    embeds: msg.embeds.map(e => ({
      title: e.title ?? undefined,
      description: e.description ?? undefined,
      url: e.url ?? undefined,
    })),
    attachments: [...msg.attachments.values()].map(a => ({
      name: a.name,
      url: a.url,
    })),
    reactions: [...msg.reactions.cache.values()].map(r =>
      r.emoji.id ? `<:${r.emoji.name}:${r.emoji.id}>` : (r.emoji.name ?? ''),
    ),
    replyTo: msg.reference?.messageId ?? null,
    msSinceSent: msg.createdTimestamp - sentAt,
    edited,
  }
}

async function run(opts: Options, client: Client): Promise<number> {
  const token = process.env.DISCORD_TESTER_TOKEN
  if (!token) {
    fail(
      'DISCORD_TESTER_TOKEN is not set in apps/tdr-bot/.env. Read it with:\n' +
        '  op read "op://lilnas/Discord - TDR Bot Tester/Bot Token"',
    )
  }

  await Promise.all([
    new Promise(resolve => client.once('clientReady', resolve)),
    client.login(token),
  ])

  const guildId = process.env.DEV_GUILD_ID
  const guild =
    (guildId && client.guilds.cache.get(guildId)) || client.guilds.cache.first()
  if (!guild) fail('The tester bot is not in any guild')

  await guild.channels.fetch()
  const channel = /^\d+$/.test(opts.channel)
    ? guild.channels.cache.get(opts.channel)
    : guild.channels.cache.find(
        c => c.name === opts.channel && c.type === ChannelType.GuildText,
      )
  if (!channel || channel.type !== ChannelType.GuildText) {
    fail(`Text channel "${opts.channel}" not found in "${guild.name}"`)
  }
  const textChannel = channel as TextChannel

  const botId = process.env.DISCORD_CLIENT_ID
  if (!botId) fail('DISCORD_CLIENT_ID (tdr-bot) is not set in .env')

  const replies = new Map<string, ReplyRecord>()
  let sentId: string | null = null
  let sentAt = 0
  let lastActivity = 0

  const isBotReply = (msg: Message | PartialMessage) =>
    sentId !== null &&
    msg.channelId === textChannel.id &&
    msg.author?.id === botId &&
    BigInt(msg.id) > BigInt(sentId)

  client.on('messageCreate', msg => {
    if (!isBotReply(msg)) return
    replies.set(msg.id, serialize(msg, sentAt, false))
    lastActivity = Date.now()
  })
  client.on('messageUpdate', async (_old, msg) => {
    if (!isBotReply(msg)) return
    const full = msg.partial ? await msg.fetch() : msg
    replies.set(full.id, serialize(full, sentAt, true))
    lastActivity = Date.now()
  })

  const content = opts.mention ? `<@${botId}> ${opts.text}` : opts.text
  const payload: MessageCreateOptions = {
    content: content || undefined,
    files: opts.files,
    ...(opts.replyTo
      ? { reply: { messageReference: opts.replyTo, failIfNotExists: true } }
      : {}),
  }
  const sent = await textChannel.send(payload)
  sentId = sent.id
  sentAt = sent.createdTimestamp
  const startedAt = Date.now()

  await new Promise<void>(resolve => {
    const timer = setInterval(() => {
      const now = Date.now()
      const idle = lastActivity > 0 && now - lastActivity >= opts.idleMs
      const silent =
        opts.expectNone && lastActivity === 0 && now - startedAt >= opts.idleMs
      if (idle || silent || now - startedAt >= opts.timeoutMs) {
        clearInterval(timer)
        resolve()
      }
    }, 250)
  })

  // Pick up reactions tdr-bot added to the sent message.
  const sentFresh = await sent.fetch().catch(() => sent)
  const reactionsOnSent: string[] = []
  for (const reaction of sentFresh.reactions.cache.values()) {
    const users = await reaction.users.fetch().catch(() => null)
    if (users?.has(botId)) reactionsOnSent.push(reaction.emoji.name ?? '')
  }

  const replyList = [...replies.values()].sort((a, b) =>
    BigInt(a.id) < BigInt(b.id) ? -1 : 1,
  )
  const replied = replyList.length > 0

  console.log(
    JSON.stringify(
      {
        channel: { id: textChannel.id, name: textChannel.name },
        sent: { id: sent.id, content: sent.content, url: sent.url },
        replied,
        replies: replyList,
        reactionsOnSent,
        elapsedMs: Date.now() - startedAt,
        timedOut: !replied && !opts.expectNone,
      },
      null,
      2,
    ),
  )

  if (opts.expectNone) return replied ? 1 : 0
  return replied ? 0 : 1
}

async function main() {
  const client = new Client({
    intents: [
      IntentsBitField.Flags.Guilds,
      IntentsBitField.Flags.GuildMessages,
      IntentsBitField.Flags.GuildMessageReactions,
      IntentsBitField.Flags.MessageContent,
    ],
  })

  let exitCode = 2
  try {
    exitCode = await run(parseArgs(process.argv.slice(2)), client)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(message)
    if (/disallowed intents/i.test(message)) {
      console.error(
        'Enable "Message Content Intent" for TDR Bot Tester: Developer ' +
          'Portal > Applications > TDR Bot Tester > Bot > Privileged Gateway Intents',
      )
    }
  } finally {
    await client.destroy()
  }
  process.exit(exitCode)
}

main()
