import { z } from 'zod'

import { SPECIAL_JOBS, SpecialJob } from 'src/generation/catalog/job-labels'
import {
  GenerationInput,
  TASK_TYPES,
  TaskType,
} from 'src/generation/generation.types'

export const PLAN_INTENTS = [
  'generate',
  'list_models',
  'confirm',
  'cancel',
  'status',
  'balance',
  'other',
] as const

const OptionsSchema = z.object({
  aspectRatio: z.string().nullable(),
  durationSeconds: z.number().nullable(),
  resolution: z.string().nullable(),
  count: z.number().nullable(),
})

/** The listed images and videos a request uses; empty for none. */
const InputsSchema = z.array(
  z.object({
    ref: z.string(),
    use: z.enum(['source', 'reference']),
  }),
)

/** One step of a chain; its inputs may also name `S1`, `S2`: earlier results. */
const StepSchema = z.object({
  taskType: z.enum(TASK_TYPES).nullable(),
  specialJob: z.enum(SPECIAL_JOBS).nullable(),
  modelQuery: z.string().nullable(),
  prompt: z.string().nullable(),
  options: OptionsSchema,
  inputs: InputsSchema,
})

export type PlanStep = z.infer<typeof StepSchema>

/**
 * What the plan step reads from a generation message. Strict-output safe:
 * every property is required and nullable rather than optional.
 */
export const PlanSchema = z.object({
  intent: z.enum(PLAN_INTENTS),
  /** What to make; null unless intent is generate or list_models. */
  taskType: z.enum(TASK_TYPES).nullable(),
  /** A job beyond making, editing or animating; null unless asked for. */
  specialJob: z.enum(SPECIAL_JOBS).nullable(),
  /** The model as the user named it, word for word; null when none was named. */
  modelQuery: z.string().nullable(),
  /** What to generate or the edit to make, in the user's words; null for other intents. */
  prompt: z.string().nullable(),
  /** Free-text narrowing for a listing ("flux", "edit", "cheap"); null otherwise. */
  listQuery: z.string().nullable(),
  options: OptionsSchema,
  inputs: InputsSchema,
  /** Every step of a request for several results in order; empty otherwise. */
  steps: z.array(StepSchema),
})

export type Plan = z.infer<typeof PlanSchema>
export type PlanIntent = Plan['intent']

export type PlanOptions = Plan['options']

/**
 * What the fill step returns: one entry per model field it sets. A list of
 * name and value pairs rather than a record, since the field names differ per
 * model and strict output needs a fixed shape.
 */
export const FillSchema = z.object({
  values: z.array(
    z.object({
      name: z.string(),
      value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
    }),
  ),
})

export type Fill = z.infer<typeof FillSchema>

/** The voiced frame around a list that code inserts: strict-output safe. */
export const ListReplySchema = z.object({
  /** One or two short sentences before the list. */
  intro: z.string(),
  /** One short line after the list; empty when there is nothing to add. */
  outro: z.string(),
})

export type ListReply = z.infer<typeof ListReplySchema>

/** A request waiting on the user's choice of model. */
export interface PendingGeneration {
  taskType: TaskType
  /** Absent in follow-ups saved before it existed. */
  specialJob?: SpecialJob | null
  prompt: string
  options: PlanOptions
  /**
   * Discord id of the message that asked, so the result replies to it even
   * when a later turn (the model pick) creates the job. Absent in follow-ups
   * saved before it existed.
   */
  requestMessageId?: string
  /** The chosen media, each with `use` set; absent for text alone. */
  inputs?: GenerationInput[]
}

/** What a generation turn waits on; kept for the next message in the channel. */
export type GenerationFollowUp =
  | { stage: 'confirm'; jobId: string }
  | { stage: 'pick_model'; candidates: string[]; pending: PendingGeneration }

/** Narrows the untyped `SkillInput.followUp` to ours. */
export function isGenerationFollowUp(
  value: unknown,
): value is GenerationFollowUp {
  if (typeof value !== 'object' || value === null || !('stage' in value)) {
    return false
  }
  if (value.stage === 'confirm') {
    return 'jobId' in value && typeof value.jobId === 'string'
  }
  if (value.stage === 'pick_model') {
    return (
      'candidates' in value &&
      Array.isArray(value.candidates) &&
      value.candidates.every(name => typeof name === 'string') &&
      'pending' in value &&
      typeof value.pending === 'object' &&
      value.pending !== null &&
      (!('inputs' in value.pending) || Array.isArray(value.pending.inputs))
    )
  }
  return false
}
