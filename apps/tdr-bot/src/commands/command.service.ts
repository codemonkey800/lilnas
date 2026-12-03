import { env } from '@lilnas/utils/env'
import { Injectable, Logger } from '@nestjs/common'
import _ from 'lodash'
import {
  BooleanOption,
  Context,
  NumberOption,
  Options,
  SlashCommand,
  type SlashCommandContext,
} from 'necord'

import { EnvKeys } from 'src/env'
import { TdrBotMetricsService } from 'src/tdr-bot-metrics.service'
import { getWeeklyCookiesMessages } from 'src/utils/crumbl'

class ShowDetailsDto {
  @BooleanOption({
    name: 'show-details',
    description: 'Show image + details for each cookie',
  })
  showDetails!: boolean | null
}

class SidesDto {
  @NumberOption({
    name: 'sides',
    description: 'Select how many sides you want to roll with',
  })
  sides!: number | null
}

// Gives the reply's log lines a moment to flush before the shutdown starts.
export const RESTART_EXIT_DELAY_MS = 1_000

@Injectable()
export class CommandsService {
  private readonly logger = new Logger(CommandsService.name)

  constructor(private readonly metrics: TdrBotMetricsService) {}

  @SlashCommand({
    name: 'cookies',
    description: 'Show list of weekly crumbl cookies',
  })
  async onCookies(
    @Context() [interaction]: SlashCommandContext,
    @Options() { showDetails }: ShowDetailsDto,
  ) {
    this.logger.log(
      { command: '/cookies', user: interaction.user.username },
      'User used command',
    )
    this.metrics.commandExecuted('cookies')
    const messages = await getWeeklyCookiesMessages({
      showEmbeds: showDetails ?? true,
    })
    const [first, ...rest] = messages
    await interaction.reply(first)
    for (const message of rest) {
      await interaction.followUp(message)
    }
  }

  @SlashCommand({
    name: 'flip-coin',
    description: 'Flips a coin',
  })
  async onFlipCoin(@Context() [interaction]: SlashCommandContext) {
    const result = Math.random() <= 0.5 ? 'Heads' : 'Tails'

    this.logger.log(
      {
        command: '/flip-coin',
        user: interaction.user.username,
        result,
      },
      'User used command',
    )
    this.metrics.commandExecuted('flip-coin')
    await interaction.reply(`${result}`)
  }

  @SlashCommand({
    name: 'roll-dice',
    description: 'Rolls a dice',
  })
  async onRollDice(
    @Context() [interaction]: SlashCommandContext,
    @Options() { sides }: SidesDto,
  ) {
    const roundedSides = Math.round(sides ?? 6)
    const randomNum = _.random(1, roundedSides)

    this.logger.log(
      {
        command: '/roll-dice',
        user: interaction.user.username,
        sides: roundedSides,
        randomNum,
      },
      'User used command',
    )
    this.metrics.commandExecuted('roll-dice')
    await interaction.reply(`Rolled a ${randomNum} from a d${roundedSides}`)
  }

  @SlashCommand({
    name: 'restart',
    description: 'Restarts TDR bot',
  })
  async restart(@Context() [interaction]: SlashCommandContext) {
    this.logger.log(
      {
        command: '/restart',
        user: interaction.user.username,
      },
      'User used command',
    )
    this.metrics.commandExecuted('restart')

    // Only deploy.yml sets SELF_RESTART=true, next to `restart: unless-stopped`.
    // In dev the backend runs under `nest start -w`, which would leave it dead
    // until the next file change, so the command stays a no-op there.
    if (env(EnvKeys.SELF_RESTART, 'false') !== 'true') {
      await interaction.reply('Restart is unavailable in this environment')
      return
    }

    try {
      await interaction.reply('Restarting TDR bot <:Sadge:781403152258826281>')
    } catch (error) {
      // Still restart: a bot that can't reply is likely the one that needs it.
      this.logger.warn({ err: error }, 'Could not reply to /restart')
    }

    // SIGTERM takes the same path as `docker stop`: bootstrapApp's handler
    // closes Nest (Discord client, Postgres pool) and exits, start-servers.mjs
    // then stops the frontend and exits non-zero, and Docker's restart policy
    // starts the container again.
    this.logger.log({}, 'Shutting down for /restart')
    setTimeout(
      () => process.kill(process.pid, 'SIGTERM'),
      RESTART_EXIT_DELAY_MS,
    )
  }
}
