import { env } from '@lilnas/utils/env'
import { MetricsInterceptor } from '@lilnas/utils/metrics-interceptor'
import { Module } from '@nestjs/common'
import { APP_INTERCEPTOR } from '@nestjs/core'
import { ScheduleModule } from '@nestjs/schedule'
import { PrometheusModule } from '@willsoto/nestjs-prometheus'
import { IntentsBitField } from 'discord.js'
import { NecordModule } from 'necord'
import { NestMinioModule } from 'nestjs-minio'
import { LoggerModule } from 'nestjs-pino'

import { ApiModule } from './api/api.module'
import { AppEventsService } from './app-events.service'
import { CommandsModule } from './commands/commands.module'
import { EmojisModule } from './emojis/emojis.module'
import { EnvKeys } from './env'
import { GenerationWorkerModule } from './generation/generation-worker.module'
import { requestContextMixin } from './llm/observability/request-context'
import { MediaModule } from './media/media.module'
import { MessagesModule } from './messages/messages.module'
import { SchedulesModule } from './schedules/schedules.module'
import { ServicesModule } from './services/services.module'

@Module({
  imports: [
    ApiModule,
    CommandsModule,
    EmojisModule,
    GenerationWorkerModule,
    MediaModule,
    PrometheusModule.register({ defaultMetrics: { enabled: true } }),
    LoggerModule.forRoot(
      (() => {
        const isProduction = env(EnvKeys.NODE_ENV) === 'production'
        const logFilePath = env(EnvKeys.LOG_FILE_PATH, '')

        // Production: always JSON to stdout for container logging
        if (isProduction) {
          return {
            pinoHttp: {
              level: 'info',
              mixin: requestContextMixin,
            },
          }
        }

        // Development with file logging: pretty to both console and file
        if (logFilePath) {
          return {
            pinoHttp: {
              transport: {
                targets: [
                  {
                    target: 'pino-pretty',
                    options: { destination: 1 }, // stdout
                  },
                  {
                    target: 'pino-pretty',
                    options: {
                      destination: logFilePath,
                      mkdir: true,
                    },
                  },
                ],
              },
              level: 'debug',
              mixin: requestContextMixin,
            },
          }
        }

        // Development without file: pino-pretty to stdout
        return {
          pinoHttp: {
            transport: {
              target: 'pino-pretty',
            },
            level: 'debug',
            mixin: requestContextMixin,
          },
        }
      })(),
    ),
    MessagesModule,
    NestMinioModule.register({
      accessKey: env(EnvKeys.MINIO_ACCESS_KEY),
      endPoint: env(EnvKeys.MINIO_HOST),
      port: +env(EnvKeys.MINIO_PORT),
      secretKey: env(EnvKeys.MINIO_SECRET_KEY),
      useSSL: false,
    }),
    NecordModule.forRoot({
      development: [env(EnvKeys.DISCORD_GUILD_ID, '')],
      token: env(EnvKeys.DISCORD_API_TOKEN),
      intents: [
        IntentsBitField.Flags.GuildMessages,
        IntentsBitField.Flags.Guilds,
        IntentsBitField.Flags.MessageContent,
        IntentsBitField.Flags.GuildMembers,
        IntentsBitField.Flags.DirectMessages,
        IntentsBitField.Flags.GuildExpressions,
      ],
    }),
    // Sets up scheduling logic:
    // https://docs.nestjs.com/techniques/task-scheduling
    ScheduleModule.forRoot(),
    ServicesModule,
    // Sets up scheduled functions
    SchedulesModule,
  ],

  providers: [
    AppEventsService,
    { provide: APP_INTERCEPTOR, useClass: MetricsInterceptor },
  ],
})
export class AppModule {}
