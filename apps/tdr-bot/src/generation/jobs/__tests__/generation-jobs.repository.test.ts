import { PgDialect } from 'drizzle-orm/pg-core'

import { DrizzleService } from 'src/db/drizzle.service'
import {
  ACTIVE_STATUSES,
  CHARGED_STATUSES,
  JOB_STATUSES,
} from 'src/generation/generation.types'
import {
  GenerationJobsRepository,
  newJobId,
} from 'src/generation/jobs/generation-jobs.repository'

interface Chain {
  [method: string]: jest.Mock
}
type Calls = Array<{ method: string; args: unknown[] }>

/** Fake Drizzle: every builder method returns the chain; awaiting yields `result`. */
function fakeDb(result: unknown) {
  const calls: Calls = []
  const chain: Chain = {}
  for (const method of [
    'select',
    'from',
    'where',
    'orderBy',
    'limit',
    'groupBy',
    'insert',
    'values',
    'update',
    'set',
    'returning',
  ]) {
    chain[method] = jest.fn((...args: unknown[]) => {
      calls.push({ method, args })
      return chain
    })
  }
  ;(chain as unknown as PromiseLike<unknown>).then = ((
    resolve: (v: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve)) as never
  const repo = new GenerationJobsRepository({
    db: chain,
  } as unknown as DrizzleService)
  return { repo, calls }
}

const dialect = new PgDialect()
const sqlOf = (arg: unknown) => dialect.sqlToQuery(arg as never)
const argOf = (calls: Calls, m: string) =>
  calls.find(c => c.method === m)?.args[0]
const orderSql = (calls: Calls) =>
  calls
    .find(c => c.method === 'orderBy')
    ?.args.map(a => sqlOf(a).sql)
    .join(', ')
const has = (calls: Calls, m: string) => calls.some(c => c.method === m)

const jobRow = (over: Record<string, unknown> = {}) => ({
  id: 'gen_a',
  status: 'submitted',
  estimatedCostUsd: '0.2500',
  ...over,
})

describe('newJobId', () => {
  it('prefixes the id with gen_', () => {
    expect(newJobId()).toMatch(/^gen_.+/)
  })
})

describe('GenerationJobsRepository', () => {
  it('inserts, converting the cost to a 4-decimal string and back', async () => {
    const { repo, calls } = fakeDb([jobRow()])
    const created = await repo.insert({
      id: 'gen_a',
      userId: 'u',
      userName: 'n',
      guildId: 'g',
      channelId: 'c',
      status: 'awaiting_confirmation',
      taskType: 'text-to-image',
      model: 'm',
      endpoint: 'e',
      estimatedCostUsd: 0.25,
    })
    expect(calls.map(c => c.method)).toEqual(['insert', 'values', 'returning'])
    expect(argOf(calls, 'values')).toMatchObject({ estimatedCostUsd: '0.2500' })
    expect(created.estimatedCostUsd).toBe(0.25)
  })

  it('leaves the cost out of an insert that has none', async () => {
    const { repo, calls } = fakeDb([jobRow({ estimatedCostUsd: null })])
    const created = await repo.insert({
      id: 'gen_a',
      userId: 'u',
      userName: 'n',
      guildId: 'g',
      channelId: 'c',
      status: 'preparing',
      taskType: 'text-to-image',
      model: 'm',
      endpoint: 'e',
    })
    expect(argOf(calls, 'values')).not.toHaveProperty('estimatedCostUsd')
    expect(created.estimatedCostUsd).toBeNull()
  })

  it('inserts a chain in one statement and returns it in step order', async () => {
    const { repo, calls } = fakeDb([
      jobRow({ id: 'gen_b', stepIndex: 1 }),
      jobRow({ id: 'gen_a', stepIndex: 0 }),
    ])
    const step = {
      userId: 'u',
      userName: 'n',
      guildId: 'g',
      channelId: 'c',
      status: 'waiting' as const,
      taskType: 'text-to-image' as const,
      model: 'm',
      endpoint: 'e',
      estimatedCostUsd: 0.25,
    }
    const created = await repo.insertMany([
      { ...step, id: 'gen_a', stepIndex: 0 },
      { ...step, id: 'gen_b', stepIndex: 1 },
    ])
    expect(calls.map(c => c.method)).toEqual(['insert', 'values', 'returning'])
    expect(argOf(calls, 'values')).toEqual([
      expect.objectContaining({ id: 'gen_a', estimatedCostUsd: '0.2500' }),
      expect.objectContaining({ id: 'gen_b', estimatedCostUsd: '0.2500' }),
    ])
    expect(created.map(job => job.id)).toEqual(['gen_a', 'gen_b'])
  })

  it('never returns a string cost', async () => {
    const { repo } = fakeDb([jobRow({ estimatedCostUsd: '1.5000' })])
    const job = await repo.findById('gen_a')
    expect(job?.estimatedCostUsd).toBe(1.5)
    expect(typeof job?.estimatedCostUsd).toBe('number')
  })

  it('finds by id and returns null when missing', async () => {
    const { repo, calls } = fakeDb([])
    expect(await repo.findById('gen_a')).toBeNull()
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"id" = $1')
    expect(where.params).toEqual(['gen_a'])
  })

  it('updates with a fresh updatedAt and a cost string', async () => {
    const { repo, calls } = fakeDb([jobRow()])
    const before = Date.now()
    const job = await repo.update('gen_a', {
      error: 'x',
      estimatedCostUsd: 0.12345,
    })
    const set = argOf(calls, 'set') as {
      error: string
      estimatedCostUsd: string
      updatedAt: Date
    }
    expect(set.error).toBe('x')
    expect(set.estimatedCostUsd).toBe('0.1235')
    expect(set.updatedAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(sqlOf(argOf(calls, 'where')).sql).toContain('"id" = $1')
    expect(job?.estimatedCostUsd).toBe(0.25)
  })

  it('update can clear the cost and returns null for an unknown id', async () => {
    const { repo, calls } = fakeDb([])
    expect(await repo.update('nope', { estimatedCostUsd: null })).toBeNull()
    expect(argOf(calls, 'set')).toMatchObject({ estimatedCostUsd: null })
  })

  it('transitions only from the given statuses and bumps updatedAt', async () => {
    const { repo, calls } = fakeDb([jobRow({ status: 'delivering' })])
    const before = Date.now()
    const job = await repo.transition('gen_a', ['submitted', 'delivering'], {
      status: 'completed',
    })
    const set = argOf(calls, 'set') as { status: string; updatedAt: Date }
    expect(set.status).toBe('completed')
    expect(set.updatedAt.getTime()).toBeGreaterThanOrEqual(before)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"id" = $1')
    expect(where.sql).toContain('"status" in ($2, $3)')
    expect(where.params).toEqual(['gen_a', 'submitted', 'delivering'])
    expect(job).not.toBeNull()
  })

  it('accepts a single status and returns null when it already moved on', async () => {
    const { repo, calls } = fakeDb([])
    expect(
      await repo.transition('gen_a', 'submitted', { status: 'delivering' }),
    ).toBeNull()
    expect(sqlOf(argOf(calls, 'where')).params).toEqual(['gen_a', 'submitted'])
  })

  it('lists due polls: submitted, nextPollAt <= now, oldest first, limited', async () => {
    const { repo, calls } = fakeDb([jobRow()])
    const now = new Date('2026-12-12T12:00:00Z')
    const jobs = await repo.listDuePolls(now, 20)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" = $1')
    expect(where.sql).toContain('"next_poll_at" <= $2')
    expect(where.params).toEqual(['submitted', now.toISOString()])
    expect(orderSql(calls)).toMatch(/"next_poll_at"/)
    expect(orderSql(calls)).not.toMatch(/desc/)
    expect(calls.find(c => c.method === 'limit')?.args).toEqual([20])
    expect(jobs[0].estimatedCostUsd).toBe(0.25)
  })

  it('lists by status, oldest first, with an optional limit', async () => {
    const { repo, calls } = fakeDb([])
    await repo.listByStatus(['preparing', 'waiting'])
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" in ($1, $2)')
    expect(where.params).toEqual(['preparing', 'waiting'])
    expect(orderSql(calls)).toMatch(/"created_at"/)
    expect(has(calls, 'limit')).toBe(false)

    const limited = fakeDb([])
    await limited.repo.listByStatus(['preparing'], 5)
    expect(limited.calls.find(c => c.method === 'limit')?.args).toEqual([5])
  })

  it('counts active jobs overall and for one user', async () => {
    const all = fakeDb([{ value: '3' }])
    expect(await all.repo.countActive()).toBe(3)
    const allWhere = sqlOf(argOf(all.calls, 'where'))
    expect(allWhere.sql).toContain('"status" in ($1, $2, $3, $4)')
    expect(allWhere.sql).not.toContain('"user_id"')
    expect(allWhere.params).toEqual([...ACTIVE_STATUSES])

    const one = fakeDb([{ value: 1 }])
    expect(await one.repo.countActive('u1')).toBe(1)
    const oneWhere = sqlOf(argOf(one.calls, 'where'))
    expect(oneWhere.sql).toContain('"user_id" = $5')
    expect(oneWhere.params).toEqual([...ACTIVE_STATUSES, 'u1'])
  })

  it("sums a user's charged spend since a date as a number", async () => {
    const { repo, calls } = fakeDb([{ total: '1.2500' }])
    const since = new Date('2026-12-11T12:00:00Z')
    expect(await repo.spentSince('u1', since)).toBe(1.25)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"user_id" = $1')
    expect(where.sql).toContain('"status" in ($2, $3, $4, $5)')
    expect(where.sql).toContain(
      '("generation_jobs"."status" = $6 and "generation_jobs"."muapi_request_id" is not null)',
    )
    expect(where.sql).toContain('"created_at" >= $7')
    expect(where.params).toEqual([
      'u1',
      ...CHARGED_STATUSES,
      'cancelled',
      since.toISOString(),
    ])
  })

  it('reports zero spend when the user has no charged jobs', async () => {
    const { repo } = fakeDb([{ total: null }])
    expect(await repo.spentSince('u1', new Date())).toBe(0)
  })

  const noJobs = Object.fromEntries(JOB_STATUSES.map(status => [status, 0]))

  it('counts jobs per status, with 0 for the missing ones', async () => {
    const { repo, calls } = fakeDb([
      { status: 'completed', value: '36' },
      { status: 'failed', value: 3 },
    ])

    expect(await repo.countByStatus()).toEqual({
      ...noJobs,
      completed: 36,
      failed: 3,
    })
    expect(argOf(calls, 'where')).toBeUndefined()
    expect(has(calls, 'groupBy')).toBe(true)
  })

  it('counts jobs per status for one user', async () => {
    const { repo, calls } = fakeDb([])

    expect(await repo.countByStatus('u1')).toEqual(noJobs)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"user_id" = $1')
    expect(where.params).toEqual(['u1'])
  })

  it("lists a user's charged rows since a date, oldest first", async () => {
    const first = new Date('2026-12-11T13:00:00Z')
    const second = new Date('2026-12-11T14:00:00Z')
    const { repo, calls } = fakeDb([
      { createdAt: first, costUsd: '1.2500' },
      { createdAt: second, costUsd: null },
    ])
    const since = new Date('2026-12-11T12:00:00Z')

    expect(await repo.chargedSince('u1', since)).toEqual([
      { createdAt: first, costUsd: 1.25 },
      { createdAt: second, costUsd: 0 },
    ])
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"user_id" = $1')
    expect(where.sql).toContain('"status" in ($2, $3, $4, $5)')
    expect(where.sql).toContain(
      '("generation_jobs"."status" = $6 and "generation_jobs"."muapi_request_id" is not null)',
    )
    expect(where.sql).toContain('"created_at" >= $7')
    expect(where.params).toEqual([
      'u1',
      ...CHARGED_STATUSES,
      'cancelled',
      since.toISOString(),
    ])
    expect(orderSql(calls)).toMatch(/"created_at"/)
    expect(orderSql(calls)).not.toMatch(/desc/)
  })

  it('sums spend per user, biggest first, with numeric amounts', async () => {
    const { repo, calls } = fakeDb([
      { userId: 'u1', userName: 'ann', total: '3.0000' },
      { userId: 'u2', userName: null, total: '0.0050' },
    ])
    const since = new Date('2026-12-11T12:00:00Z')
    expect(await repo.spentSinceByUser(since)).toEqual([
      { userId: 'u1', userName: 'ann', spentUsd: 3 },
      { userId: 'u2', userName: '', spentUsd: 0.005 },
    ])
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" in ($1, $2, $3, $4)')
    expect(where.sql).toContain(
      '("generation_jobs"."status" = $5 and "generation_jobs"."muapi_request_id" is not null)',
    )
    expect(where.sql).toContain('"created_at" >= $6')
    expect(where.params).toEqual([
      ...CHARGED_STATUSES,
      'cancelled',
      since.toISOString(),
    ])
    expect(has(calls, 'groupBy')).toBe(true)
    expect(orderSql(calls)).toMatch(/desc/)
  })

  it('finds the latest awaiting confirmation for a user in a channel', async () => {
    const { repo, calls } = fakeDb([
      jobRow({ status: 'awaiting_confirmation' }),
    ])
    const job = await repo.latestAwaitingConfirmation('u1', 'c1')
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" = $1')
    expect(where.sql).toContain('"user_id" = $2')
    expect(where.sql).toContain('"channel_id" = $3')
    expect(where.params).toEqual(['awaiting_confirmation', 'u1', 'c1'])
    expect(orderSql(calls)).toMatch(/"created_at" desc/)
    expect(calls.find(c => c.method === 'limit')?.args).toEqual([1])
    expect(job?.id).toBe('gen_a')
  })

  it('returns null when nothing awaits confirmation', async () => {
    const { repo } = fakeDb([])
    expect(await repo.latestAwaitingConfirmation('u1', 'c1')).toBeNull()
  })

  it('lists recent completed jobs in a channel, newest first', async () => {
    const { repo, calls } = fakeDb([])
    await repo.recentCompleted('c1', 4)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" = $1')
    expect(where.sql).toContain('"channel_id" = $2')
    expect(where.params).toEqual(['completed', 'c1'])
    expect(orderSql(calls)).toMatch(/"created_at" desc/)
    expect(calls.find(c => c.method === 'limit')?.args).toEqual([4])
  })

  it("lists a user's recent jobs in a channel in any status", async () => {
    const { repo, calls } = fakeDb([])
    await repo.recentForUser('u1', 'c1', 6)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).not.toContain('"status"')
    expect(where.params).toEqual(['u1', 'c1'])
    expect(orderSql(calls)).toMatch(/"created_at" desc/)
    expect(calls.find(c => c.method === 'limit')?.args).toEqual([6])
  })

  it('finds a job by its delivery message', async () => {
    const { repo, calls } = fakeDb([jobRow()])
    expect((await repo.findByDeliveryMessageId('m1'))?.id).toBe('gen_a')
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"delivery_message_id" = $1')
    expect(where.params).toEqual(['m1'])
  })

  it('returns null for an unknown delivery message', async () => {
    const { repo } = fakeDb([])
    expect(await repo.findByDeliveryMessageId('m1')).toBeNull()
  })

  it('lists a chain in step order', async () => {
    const { repo, calls } = fakeDb([jobRow(), jobRow({ id: 'gen_b' })])
    const jobs = await repo.listChain('chain1')
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"chain_id" = $1')
    expect(where.params).toEqual(['chain1'])
    expect(orderSql(calls)).toMatch(/"step_index"/)
    expect(orderSql(calls)).not.toMatch(/desc/)
    expect(jobs).toHaveLength(2)
  })

  it('expires stale confirmations and returns the count', async () => {
    const { repo, calls } = fakeDb([{ id: 'a' }, { id: 'b' }])
    const before = new Date('2026-12-12T11:00:00Z')
    expect(await repo.expireStaleConfirmations(before)).toBe(2)
    expect(argOf(calls, 'set')).toMatchObject({ status: 'expired' })
    expect(
      (argOf(calls, 'set') as { updatedAt: Date }).updatedAt,
    ).toBeInstanceOf(Date)
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" = $1')
    expect(where.sql).toContain('"created_at" < $2')
    expect(where.params).toEqual([
      'awaiting_confirmation',
      before.toISOString(),
    ])
  })

  it('lists for the admin newest first with no filters', async () => {
    const { repo, calls } = fakeDb([])
    await repo.list({ limit: 25 })
    expect(argOf(calls, 'where')).toBeUndefined()
    expect(orderSql(calls)).toMatch(/"created_at" desc/)
    expect(calls.find(c => c.method === 'limit')?.args).toEqual([25])
  })

  it('filters the admin list by status, user and cursor', async () => {
    const { repo, calls } = fakeDb([jobRow()])
    const cursor = new Date('2026-12-10T00:00:00Z')
    const jobs = await repo.list({
      status: 'failed',
      userId: 'u1',
      limit: 10,
      cursor,
    })
    const where = sqlOf(argOf(calls, 'where'))
    expect(where.sql).toContain('"status" = $1')
    expect(where.sql).toContain('"user_id" = $2')
    expect(where.sql).toContain('"created_at" < $3')
    expect(where.params).toEqual(['failed', 'u1', cursor.toISOString()])
    expect(jobs[0].estimatedCostUsd).toBe(0.25)
  })
})
