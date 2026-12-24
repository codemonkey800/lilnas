import { Injectable } from '@nestjs/common'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  max,
  or,
  SQL,
  sum,
} from 'drizzle-orm'
import { nanoid } from 'nanoid'

import { DrizzleService } from 'src/db/drizzle.service'
import {
  GenerationJobRow,
  generationJobs,
  NewGenerationJobRow,
} from 'src/db/schema'
import {
  ACTIVE_STATUSES,
  CHARGED_STATUSES,
  JOB_STATUSES,
  JobStatus,
} from 'src/generation/generation.types'
import { roundUsd } from 'src/generation/money'

/** A job row with the cost as a number (pg returns numeric as a string). */
export type GenerationJob = Omit<GenerationJobRow, 'estimatedCostUsd'> & {
  estimatedCostUsd: number | null
}

/** Insert and patch payload; the cost is a number, stored at 4 decimals. */
export type NewGenerationJob = Omit<NewGenerationJobRow, 'estimatedCostUsd'> & {
  estimatedCostUsd?: number | null
}

export interface GenerationJobListFilter {
  status?: JobStatus
  userId?: string
  limit: number
  /** The createdAt of the last row seen. */
  cursor?: Date
}

export function newJobId(): string {
  return `gen_${nanoid(12)}`
}

export function newChainId(): string {
  return `chain_${nanoid(12)}`
}

function fromRow(row: GenerationJobRow): GenerationJob {
  const cost = row.estimatedCostUsd
  return {
    ...row,
    estimatedCostUsd: cost === null || cost === undefined ? null : Number(cost),
  }
}

/** Numbers go in as numeric strings at the column's 4 decimals. */
function toRow<T extends Partial<NewGenerationJob>>(
  value: T,
): Omit<T, 'estimatedCostUsd'> & { estimatedCostUsd?: string | null } {
  const { estimatedCostUsd, ...rest } = value
  if (estimatedCostUsd === undefined) return rest
  return {
    ...rest,
    estimatedCostUsd:
      estimatedCostUsd === null ? null : roundUsd(estimatedCostUsd).toFixed(4),
  }
}

/** Drizzle access to the `generation_jobs` table; rules live in the services. */
@Injectable()
export class GenerationJobsRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async insert(row: NewGenerationJob): Promise<GenerationJob> {
    const [created] = await this.drizzle.db
      .insert(generationJobs)
      .values(toRow(row))
      .returning()
    return fromRow(created)
  }

  /** Inserts the rows in one statement, so a chain is stored whole or not at all. */
  async insertMany(rows: NewGenerationJob[]): Promise<GenerationJob[]> {
    const created = await this.drizzle.db
      .insert(generationJobs)
      .values(rows.map(toRow))
      .returning()
    return created.map(fromRow).sort((a, b) => a.stepIndex - b.stepIndex)
  }

  async findById(id: string): Promise<GenerationJob | null> {
    const [found] = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(eq(generationJobs.id, id))
    return found ? fromRow(found) : null
  }

  /** Applies `patch`, always bumping `updatedAt`. Null when the id is unknown. */
  async update(
    id: string,
    patch: Partial<NewGenerationJob>,
  ): Promise<GenerationJob | null> {
    const [updated] = await this.drizzle.db
      .update(generationJobs)
      .set({ ...toRow(patch), updatedAt: new Date() })
      .where(eq(generationJobs.id, id))
      .returning()
    return updated ? fromRow(updated) : null
  }

  /**
   * Compare-and-set: applies `patch` only while the row's status is one of
   * `from`. Null when the status had already moved on (or the id is unknown).
   */
  async transition(
    id: string,
    from: JobStatus | JobStatus[],
    patch: Partial<NewGenerationJob>,
  ): Promise<GenerationJob | null> {
    const [updated] = await this.drizzle.db
      .update(generationJobs)
      .set({ ...toRow(patch), updatedAt: new Date() })
      .where(
        and(
          eq(generationJobs.id, id),
          inArray(generationJobs.status, Array.isArray(from) ? from : [from]),
        ),
      )
      .returning()
    return updated ? fromRow(updated) : null
  }

  /** Submitted jobs whose next poll is at or before `now`, oldest first. */
  async listDuePolls(now: Date, limit: number): Promise<GenerationJob[]> {
    const rows = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.status, 'submitted'),
          lte(generationJobs.nextPollAt, now),
        ),
      )
      .orderBy(asc(generationJobs.nextPollAt))
      .limit(limit)
    return rows.map(fromRow)
  }

  /** Jobs in any of `statuses`, oldest created first. */
  async listByStatus(
    statuses: JobStatus[],
    limit?: number,
  ): Promise<GenerationJob[]> {
    const query = this.drizzle.db
      .select()
      .from(generationJobs)
      .where(inArray(generationJobs.status, statuses))
      .orderBy(asc(generationJobs.createdAt))
    const rows = await (limit ? query.limit(limit) : query)
    return rows.map(fromRow)
  }

  /** Jobs in ACTIVE_STATUSES; for one user when given. */
  async countActive(userId?: string): Promise<number> {
    const conditions: SQL[] = [
      inArray(generationJobs.status, [...ACTIVE_STATUSES]),
    ]
    if (userId) conditions.push(eq(generationJobs.userId, userId))
    const [row] = await this.drizzle.db
      .select({ value: count() })
      .from(generationJobs)
      .where(and(...conditions))
    return Number(row?.value ?? 0)
  }

  /** Rows per status, for one user when given. Statuses with no rows are 0. */
  async countByStatus(userId?: string): Promise<Record<JobStatus, number>> {
    const rows = await this.drizzle.db
      .select({ status: generationJobs.status, value: count() })
      .from(generationJobs)
      .where(userId ? eq(generationJobs.userId, userId) : undefined)
      .groupBy(generationJobs.status)

    const counts = Object.fromEntries(
      JOB_STATUSES.map(status => [status, 0]),
    ) as Record<JobStatus, number>
    for (const row of rows) counts[row.status] = Number(row.value)
    return counts
  }

  /**
   * Rows that count toward the 24-hour spend: CHARGED_STATUSES, plus cancelled
   * jobs MuAPI had already accepted (cancelling stops our polling, not the bill).
   */
  private chargedCondition(): SQL {
    const charged = or(
      inArray(generationJobs.status, [...CHARGED_STATUSES]),
      and(
        eq(generationJobs.status, 'cancelled'),
        isNotNull(generationJobs.muapiRequestId),
      ),
    )
    if (!charged) throw new Error('charged condition is empty')
    return charged
  }

  /** Sum of the user's charged estimates created since `since`; see chargedCondition. */
  async spentSince(userId: string, since: Date): Promise<number> {
    const [row] = await this.drizzle.db
      .select({ total: sum(generationJobs.estimatedCostUsd) })
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.userId, userId),
          this.chargedCondition(),
          gte(generationJobs.createdAt, since),
        ),
      )
    return roundUsd(Number(row?.total ?? 0))
  }

  /**
   * The rows `spentSince` sums for this user, oldest first. A row without a
   * cost counts as 0.
   */
  async chargedSince(
    userId: string,
    since: Date,
  ): Promise<{ createdAt: Date; costUsd: number }[]> {
    const rows = await this.drizzle.db
      .select({
        createdAt: generationJobs.createdAt,
        costUsd: generationJobs.estimatedCostUsd,
      })
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.userId, userId),
          this.chargedCondition(),
          gte(generationJobs.createdAt, since),
        ),
      )
      .orderBy(asc(generationJobs.createdAt))
    return rows.map(row => ({
      createdAt: row.createdAt,
      costUsd: Number(row.costUsd ?? 0),
    }))
  }

  /** Charged spend per user since `since`, biggest spender first. */
  async spentSinceByUser(
    since: Date,
  ): Promise<{ userId: string; userName: string; spentUsd: number }[]> {
    const total = sum(generationJobs.estimatedCostUsd)
    const rows = await this.drizzle.db
      .select({
        userId: generationJobs.userId,
        userName: max(generationJobs.userName),
        total,
      })
      .from(generationJobs)
      .where(and(this.chargedCondition(), gte(generationJobs.createdAt, since)))
      .groupBy(generationJobs.userId)
      .orderBy(desc(total))
    return rows.map(row => ({
      userId: row.userId,
      userName: row.userName ?? '',
      spentUsd: roundUsd(Number(row.total ?? 0)),
    }))
  }

  /** The user's newest job in this channel still waiting for a yes. */
  async latestAwaitingConfirmation(
    userId: string,
    channelId: string,
  ): Promise<GenerationJob | null> {
    const [found] = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.status, 'awaiting_confirmation'),
          eq(generationJobs.userId, userId),
          eq(generationJobs.channelId, channelId),
        ),
      )
      .orderBy(desc(generationJobs.createdAt))
      .limit(1)
    return found ? fromRow(found) : null
  }

  /** The channel's newest completed jobs. */
  async recentCompleted(
    channelId: string,
    limit: number,
  ): Promise<GenerationJob[]> {
    const rows = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.status, 'completed'),
          eq(generationJobs.channelId, channelId),
        ),
      )
      .orderBy(desc(generationJobs.createdAt))
      .limit(limit)
    return rows.map(fromRow)
  }

  /** The user's newest jobs in this channel, in any status. */
  async recentForUser(
    userId: string,
    channelId: string,
    limit: number,
  ): Promise<GenerationJob[]> {
    const rows = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(
        and(
          eq(generationJobs.userId, userId),
          eq(generationJobs.channelId, channelId),
        ),
      )
      .orderBy(desc(generationJobs.createdAt))
      .limit(limit)
    return rows.map(fromRow)
  }

  async findByDeliveryMessageId(
    messageId: string,
  ): Promise<GenerationJob | null> {
    const [found] = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(eq(generationJobs.deliveryMessageId, messageId))
      .limit(1)
    return found ? fromRow(found) : null
  }

  /** Every step of a chain, in step order. */
  async listChain(chainId: string): Promise<GenerationJob[]> {
    const rows = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(eq(generationJobs.chainId, chainId))
      .orderBy(asc(generationJobs.stepIndex))
    return rows.map(fromRow)
  }

  /** Marks awaiting_confirmation rows created before `before` 'expired'. */
  async expireStaleConfirmations(before: Date): Promise<number> {
    const expired = await this.drizzle.db
      .update(generationJobs)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(generationJobs.status, 'awaiting_confirmation'),
          lt(generationJobs.createdAt, before),
        ),
      )
      .returning({ id: generationJobs.id })
    return expired.length
  }

  /** Admin list, newest first; `cursor` is the createdAt of the last row seen. */
  async list(filter: GenerationJobListFilter): Promise<GenerationJob[]> {
    const conditions: SQL[] = []
    if (filter.status) conditions.push(eq(generationJobs.status, filter.status))
    if (filter.userId) conditions.push(eq(generationJobs.userId, filter.userId))
    if (filter.cursor)
      conditions.push(lt(generationJobs.createdAt, filter.cursor))
    const rows = await this.drizzle.db
      .select()
      .from(generationJobs)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(generationJobs.createdAt))
      .limit(filter.limit)
    return rows.map(fromRow)
  }
}
