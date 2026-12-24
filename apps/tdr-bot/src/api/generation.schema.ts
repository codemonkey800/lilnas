import { z } from 'zod'

import { JOB_STATUSES, TASK_TYPES } from 'src/generation/generation.types'

export { GenerationSettingsPatchSchema as generationSettingsPatchBodySchema } from 'src/generation/settings/generation-settings.schema'

/** An empty query value (`?userId=`) means the filter is not set. */
const optionalQuery = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => (value === '' ? undefined : value), schema.optional())

export const generationModelsQuerySchema = z.object({
  taskType: optionalQuery(z.enum(TASK_TYPES)),
})

export const generationJobsQuerySchema = z.object({
  status: optionalQuery(z.enum(JOB_STATUSES)),
  userId: optionalQuery(z.string()),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  /** `createdAt` of the last job seen. */
  cursor: optionalQuery(z.iso.datetime({ offset: true })),
})

export type GenerationModelsQuery = z.infer<typeof generationModelsQuerySchema>
export type GenerationJobsQuery = z.infer<typeof generationJobsQuerySchema>
