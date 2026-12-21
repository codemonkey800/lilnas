import { env } from '@lilnas/utils/env'
import { Injectable } from '@nestjs/common'
import { Client } from 'discord.js'

import { EnvKeys } from 'src/env'
import { Message } from 'src/messages/types'

import { IMessageMiddleware } from './middleware.interface'

/**
 * Parses `DISCORD_TEST_BOT_IDS` (comma-separated bot user ids). Only the dev
 * stack sets it, so a tester bot can drive tdr-bot end to end; prod leaves it
 * unset and every bot message is dropped.
 */
function parseTestBotIds(): Set<string> {
  return new Set(
    env(EnvKeys.DISCORD_TEST_BOT_IDS, '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean),
  )
}

@Injectable()
export class GuardMiddleware implements IMessageMiddleware {
  private readonly testBotIds = parseTestBotIds()

  constructor(private readonly client: Client) {}

  process(message: Message): boolean {
    if (message.author.id === this.client.user?.id) return false
    if (message.system) return false
    if (message.author.bot && !this.testBotIds.has(message.author.id)) {
      return false
    }
    return true
  }
}
