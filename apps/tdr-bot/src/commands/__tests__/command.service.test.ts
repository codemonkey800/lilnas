import {
  CommandsService,
  RESTART_EXIT_DELAY_MS,
} from 'src/commands/command.service'
import { TdrBotMetricsService } from 'src/tdr-bot-metrics.service'

jest.mock('necord', () => {
  const noopDecorator = () => () => undefined

  return {
    BooleanOption: noopDecorator,
    Context: noopDecorator,
    NumberOption: noopDecorator,
    Options: noopDecorator,
    SlashCommand: noopDecorator,
  }
})

jest.mock('src/utils/crumbl', () => ({
  getWeeklyCookiesMessages: jest.fn(),
}))

function createInteraction() {
  return {
    user: { username: 'tester' },
    reply: jest.fn().mockResolvedValue(undefined),
  }
}

function createService() {
  const metrics = {
    commandExecuted: jest.fn(),
  } as unknown as TdrBotMetricsService

  return new CommandsService(metrics)
}

describe('CommandsService.restart', () => {
  const originalSelfRestart = process.env.SELF_RESTART
  let kill: jest.SpyInstance

  beforeEach(() => {
    jest.useFakeTimers()
    kill = jest.spyOn(process, 'kill').mockImplementation(() => true)
  })

  afterEach(() => {
    jest.useRealTimers()
    kill.mockRestore()
    if (originalSelfRestart === undefined) {
      delete process.env.SELF_RESTART
    } else {
      process.env.SELF_RESTART = originalSelfRestart
    }
  })

  it('replies, then sends itself SIGTERM so the restart policy brings it back', async () => {
    process.env.SELF_RESTART = 'true'

    const interaction = createInteraction()
    await createService().restart([interaction] as never)

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.stringContaining('Restarting TDR bot'),
    )
    expect(kill).not.toHaveBeenCalled()

    jest.advanceTimersByTime(RESTART_EXIT_DELAY_MS)

    expect(kill).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM')
  })

  it('only signals after the reply has been sent', async () => {
    process.env.SELF_RESTART = 'true'

    let resolveReply!: () => void
    const interaction = createInteraction()
    interaction.reply.mockReturnValue(
      new Promise<void>(resolve => (resolveReply = resolve)),
    )

    const pending = createService().restart([interaction] as never)
    jest.advanceTimersByTime(RESTART_EXIT_DELAY_MS * 5)
    expect(kill).not.toHaveBeenCalled()

    resolveReply()
    await pending
    jest.advanceTimersByTime(RESTART_EXIT_DELAY_MS)

    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM')
  })

  it('still restarts when the reply fails', async () => {
    process.env.SELF_RESTART = 'true'

    const interaction = createInteraction()
    interaction.reply.mockRejectedValue(new Error('Unknown interaction'))

    await expect(
      createService().restart([interaction] as never),
    ).resolves.toBeUndefined()
    jest.advanceTimersByTime(RESTART_EXIT_DELAY_MS)

    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM')
  })

  it.each([undefined, 'false', ''])(
    'refuses to restart when SELF_RESTART is %p',
    async value => {
      if (value === undefined) {
        delete process.env.SELF_RESTART
      } else {
        process.env.SELF_RESTART = value
      }

      const interaction = createInteraction()
      await createService().restart([interaction] as never)
      jest.advanceTimersByTime(RESTART_EXIT_DELAY_MS * 5)

      expect(interaction.reply).toHaveBeenCalledWith(
        'Restart is unavailable in this environment',
      )
      expect(kill).not.toHaveBeenCalled()
    },
  )
})
