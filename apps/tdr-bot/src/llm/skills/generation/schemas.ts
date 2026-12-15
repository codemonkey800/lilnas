import { z } from 'zod'

import { TASK_TYPES } from 'src/generation/generation.types'

export const PLAN_INTENTS = [
  'generate',
  'list_models',
  'confirm',
  'cancel',
  'status',
  'other',
] as const

/**
 * What the plan step reads from a generation message. Strict-output safe:
 * every property is required and nullable rather than optional.
 */
export const PlanSchema = z.object({
  intent: z.enum(PLAN_INTENTS),
  /** What to make; null unless intent is generate or list_models. */
  taskType: z.enum(TASK_TYPES).nullable(),
  /** The model as the user named it, word for word; null when none was named. */
  modelQuery: z.string().nullable(),
  /** What to generate or the edit to make, in the user's words; null for other intents. */
  prompt: z.string().nullable(),
  /** Free-text narrowing for a listing ("flux", "edit", "cheap"); null otherwise. */
  listQuery: z.string().nullable(),
  options: z.object({
    aspectRatio: z.string().nullable(),
    durationSeconds: z.number().nullable(),
    resolution: z.string().nullable(),
    count: z.number().nullable(),
  }),
})

export type Plan = z.infer<typeof PlanSchema>
export type PlanIntent = Plan['intent']
