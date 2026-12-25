import {
  isCancellable,
  roomAt,
  toGenerationJobView,
} from 'src/api/generation-views'
import { JOB_STATUSES } from 'src/generation/generation.types'
import type { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'

function job(overrides: Partial<GenerationJob> = {}): GenerationJob {
  return {
    id: 'gen_1',
    userId: 'u1',
    userName: 'stored',
    guildId: 'g1',
    channelId: 'c1',
    requestMessageId: 'm1',
    status: 'completed',
    taskType: 'image-to-video',
    model: 'seedance-pro-i2v-fast',
    endpoint: 'seedance-pro-i2v-fast',
    body: { prompt: 'wave', image_url: 'https://cdn.example/in.png' },
    inputs: [
      {
        ref: 'A1',
        kind: 'image',
        source: 'attachment',
        use: 'source',
        name: 'in.png',
        url: 'https://cdn.example/in.png',
        discord: { channelId: 'c1', messageId: 'm1', attachmentId: 'a1' },
      },
      { ref: 'S1', kind: 'image', source: 'step' },
    ],
    promptSummary: 'wave',
    estimatedCostUsd: 0.1234,
    costNote: 'estimated',
    muapiRequestId: 'req-1',
    outputs: [
      {
        sourceUrl: 'https://muapi.example/out.mp4',
        bucket: 'generations',
        key: 'gen_1/0.mp4',
        publicUrl: 'https://files.example/gen_1/0.mp4',
        contentType: 'video/mp4',
        sizeBytes: 2048,
        kind: 'video',
      },
    ],
    error: null,
    deliveryMessageId: 'm2',
    chainId: 'ch',
    stepIndex: 1,
    nextPollAt: null,
    pollCount: 3,
    deliveryAttempts: 1,
    createdAt: new Date('2026-12-22T10:00:00.000Z'),
    updatedAt: new Date('2026-12-22T10:02:00.000Z'),
    submittedAt: new Date('2026-12-22T10:00:01.000Z'),
    completedAt: new Date('2026-12-22T10:01:00.000Z'),
    ...overrides,
  }
}

const names = {
  userName: (id: string) => (id === 'u1' ? 'Ada' : null),
  channelName: (id: string) => (id === 'c1' ? 'art' : null),
}

describe('toGenerationJobView', () => {
  it('maps a job, leaving out storage keys and source links', () => {
    expect(toGenerationJobView(job(), names)).toStrictEqual({
      id: 'gen_1',
      status: 'completed',
      taskType: 'image-to-video',
      model: 'seedance-pro-i2v-fast',
      userId: 'u1',
      userName: 'Ada',
      channelId: 'c1',
      channelName: 'art',
      promptSummary: 'wave',
      estimatedCostUsd: 0.1234,
      costNote: 'estimated',
      inputs: [
        {
          ref: 'A1',
          kind: 'image',
          source: 'attachment',
          use: 'source',
          name: 'in.png',
          previewable: true,
        },
        {
          ref: 'S1',
          kind: 'image',
          source: 'step',
          use: null,
          name: null,
          previewable: false,
        },
      ],
      muapiRequestId: 'req-1',
      body: { prompt: 'wave', image_url: 'https://cdn.example/in.png' },
      outputs: [
        {
          publicUrl: 'https://files.example/gen_1/0.mp4',
          kind: 'video',
          sizeBytes: 2048,
        },
      ],
      error: null,
      chainId: 'ch',
      stepIndex: 1,
      createdAt: '2026-12-22T10:00:00.000Z',
      submittedAt: '2026-12-22T10:00:01.000Z',
      completedAt: '2026-12-22T10:01:00.000Z',
      cancellable: false,
    })
  })

  it('falls back to the stored name, then the id', () => {
    expect(toGenerationJobView(job({ userId: 'u2' }), names).userName).toBe(
      'stored',
    )
    expect(
      toGenerationJobView(job({ userId: 'u2', userName: '' }), names).userName,
    ).toBe('u2')
  })

  it('has no channel name for a channel Discord no longer has', () => {
    const view = toGenerationJobView(job({ channelId: 'gone' }), names)

    expect(view).toMatchObject({ channelId: 'gone', channelName: null })
  })

  it('keeps a missing cost, body and dates as null', () => {
    const view = toGenerationJobView(
      job({
        estimatedCostUsd: null,
        body: null,
        submittedAt: null,
        completedAt: null,
      }),
      names,
    )

    expect(view).toMatchObject({
      estimatedCostUsd: null,
      body: null,
      submittedAt: null,
      completedAt: null,
    })
  })

  it('marks only the cancellable statuses', () => {
    expect(JOB_STATUSES.filter(isCancellable)).toEqual([
      'awaiting_confirmation',
      'preparing',
      'waiting',
      'submitted',
    ])
  })
})

describe('roomAt', () => {
  const windowMs = 24 * 60 * 60 * 1000
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 22, hour))
  const rows = (...costs: number[]) =>
    costs.map((costUsd, i) => ({ createdAt: at(i + 1), costUsd }))
  const leaves = (hour: number) => new Date(at(hour).getTime() + windowMs)

  it('is null below the cap', () => {
    expect(roomAt(rows(4, 5.9999), 10, windowMs)).toBeNull()
    expect(roomAt([], 10, windowMs)).toBeNull()
  })

  it('is when the oldest row leaves, for spend exactly at the cap', () => {
    expect(roomAt(rows(4, 6), 10, windowMs)).toEqual(leaves(1))
  })

  it('waits for as many rows as it takes to get below the cap', () => {
    // 13 → 12 is still over, 12 → 10 is still at the cap, 10 → 4 is under.
    expect(roomAt(rows(1, 2, 6, 4), 10, windowMs)).toEqual(leaves(3))
  })

  it('rounds at each step, so float error does not free room early', () => {
    // Unrounded, 0.1 + 0.1 + 0.7 - 0.1 is 0.7999999999999999, under the cap.
    expect(roomAt(rows(0.1, 0.1, 0.7), 0.8, windowMs)).toEqual(leaves(2))
  })

  it('is null for a cap of 0 or less', () => {
    expect(roomAt(rows(1), 0, windowMs)).toBeNull()
    expect(roomAt(rows(1), -1, windowMs)).toBeNull()
  })

  it('passes over a row without a cost', () => {
    expect(roomAt(rows(0, 10), 10, windowMs)).toEqual(leaves(2))
  })
})
