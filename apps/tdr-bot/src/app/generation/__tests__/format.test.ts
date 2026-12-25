import type { GenerationJobView } from 'src/api/api.types'
import {
  ago,
  cancelCopy,
  clockOrDate,
  costLabel,
  inputLines,
  jobOutcome,
  shortUrl,
  STATUS_DISPLAY,
  STATUS_OPTIONS,
  stepLabel,
  stepNote,
  TASK_LABELS,
  timestamp,
} from 'src/app/generation/format'
import { JOB_STATUSES, TASK_TYPES } from 'src/generation/generation.types'

const NOW = new Date('2026-12-20T15:00:00.000Z')

describe('statuses and tasks', () => {
  it('gives every status its own label', () => {
    const labels = JOB_STATUSES.map(s => STATUS_DISPLAY[s].label)

    expect(new Set(labels).size).toBe(JOB_STATUSES.length)
    expect(STATUS_OPTIONS.map(o => o.value)).toEqual([...JOB_STATUSES])
  })

  it('tones waiting, running and finished jobs apart', () => {
    expect(STATUS_DISPLAY.awaiting_confirmation.tone).toBe('warn')
    expect(STATUS_DISPLAY.submitted).toMatchObject({
      tone: 'accent',
      live: true,
    })
    expect(STATUS_DISPLAY.completed.tone).toBe('ok')
    expect(STATUS_DISPLAY.failed.tone).toBe('bad')
    expect(STATUS_DISPLAY.expired.tone).toBe('mute')
  })

  it('names every task type', () => {
    for (const task of TASK_TYPES) expect(TASK_LABELS[task]).toBeTruthy()
  })
})

describe('costLabel', () => {
  const job = (
    status: GenerationJobView['status'],
    estimatedCostUsd: number | null = 0.9,
    submittedAt: string | null = null,
  ) => ({ status, estimatedCostUsd, submittedAt })

  it('marks a price not charged yet', () => {
    expect(costLabel(job('awaiting_confirmation'))).toBe('~$0.90')
    expect(costLabel(job('waiting'))).toBe('~$0.90')
    expect(costLabel(job('submitted'))).toBe('$0.90')
    expect(costLabel(job('completed', 0.007))).toBe('$0.007')
  })

  it('shows $0 for what never counts toward the cap', () => {
    expect(costLabel(job('failed'))).toBe('$0')
    expect(costLabel(job('expired'))).toBe('$0')
    expect(costLabel(job('cancelled'))).toBe('$0')
  })

  it('keeps the price of a cancelled job MuAPI had accepted', () => {
    expect(costLabel(job('cancelled', 0.9, NOW.toISOString()))).toBe('$0.90')
  })

  it('shows a dash with no estimate', () => {
    expect(costLabel(job('preparing', null))).toBe('—')
  })
})

describe('times', () => {
  const before = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

  it('says how long ago', () => {
    expect(ago(before(30_000), NOW)).toBe('just now')
    expect(ago(before(6 * 60_000), NOW)).toBe('6m ago')
    expect(ago(before(3 * 3_600_000), NOW)).toBe('3h ago')
    expect(ago(before(50 * 3_600_000), NOW)).toBe('2d ago')
  })

  it('gives the clock today and the date before that', () => {
    expect(clockOrDate(before(60_000), NOW)).toMatch(/\d{1,2}:\d{2}/)
    expect(clockOrDate(before(72 * 3_600_000), NOW)).not.toMatch(/:/)
  })

  it('dashes a missing timestamp', () => {
    expect(timestamp(null)).toBe('—')
    expect(timestamp(NOW.toISOString())).toMatch(/\d{2}:\d{2}:\d{2}/)
  })
})

describe('row formatting', () => {
  it('describes an input by kind, source and name', () => {
    expect(
      inputLines({
        ref: 'A1',
        kind: 'image',
        source: 'attachment',
        use: 'source',
        name: 'market.jpg',
        previewable: false,
      }),
    ).toEqual({ label: 'Image', value: 'Attachment · market.jpg' })
    expect(
      inputLines({
        ref: 'S1',
        kind: 'video',
        source: 'step',
        use: 'reference',
        name: null,
        previewable: false,
      }),
    ).toEqual({
      label: 'Video, as a reference',
      value: 'The result of an earlier step',
    })
  })

  it('drops the scheme of a result link', () => {
    expect(shortUrl('https://storage.lilnas.io/a.png')).toBe(
      'storage.lilnas.io/a.png',
    )
  })

  it('says where a job ended up', () => {
    const output = { publicUrl: 'https://s/a.png', kind: 'image', sizeBytes: 1 }

    expect(
      jobOutcome({
        status: 'completed',
        outputs: [output, output],
        error: null,
      }),
    ).toEqual({ kind: 'result', url: 'https://s/a.png', more: 1 })
    expect(
      jobOutcome({ status: 'failed', outputs: [], error: 'no image' }),
    ).toEqual({ kind: 'error', text: 'no image' })
    expect(
      jobOutcome({ status: 'expired', outputs: [], error: null }),
    ).toMatchObject({ kind: 'note' })
    expect(
      jobOutcome({ status: 'cancelled', outputs: [], error: null }),
    ).toMatchObject({ kind: 'note' })
    expect(
      jobOutcome({ status: 'submitted', outputs: [], error: null }),
    ).toBeNull()
  })

  it('numbers the steps of a chain it can see', () => {
    const first = { chainId: 'c1', stepIndex: 0 }
    const second = { chainId: 'c1', stepIndex: 1 }
    const alone = { chainId: null, stepIndex: 0 }

    expect(stepLabel(first, [first, second, alone])).toBe('Step 1 of 2')
    expect(stepLabel(second, [first, second])).toBe('Step 2 of 2')
    // Filters can hide the rest: no total is claimed then.
    expect(stepLabel(second, [second])).toBe('Step 2')
    expect(stepLabel(alone, [alone])).toBeNull()
  })

  it('says where each step of a chain stands', () => {
    const step = {
      stepIndex: 1,
      submittedAt: null,
      completedAt: null,
    }

    expect(stepNote({ ...step, status: 'waiting' })).toBe(
      'Starts when step 1 is done',
    )
    expect(
      stepNote({
        ...step,
        status: 'submitted',
        submittedAt: NOW.toISOString(),
      }),
    ).toMatch(/^Started /)
    expect(
      stepNote({
        ...step,
        status: 'completed',
        completedAt: NOW.toISOString(),
      }),
    ).toMatch(/^Finished /)
    expect(stepNote({ ...step, status: 'cancelled' })).toBe('Not started')
  })
})

describe('cancelCopy', () => {
  const job = {
    userName: 'Lee',
    taskType: 'image-to-video' as const,
    chainId: null,
  }

  it('says a running job may still be billed and counted', () => {
    expect(cancelCopy({ ...job, status: 'submitted' })).toEqual({
      title: 'Cancel Lee’s image to video?',
      body: 'It stops now. MuAPI may still bill work it already started, so it still counts toward Lee’s cap.',
    })
  })

  it.each(['awaiting_confirmation', 'preparing', 'waiting'] as const)(
    'says a %s job was never sent',
    status => {
      expect(cancelCopy({ ...job, status }).body).toBe(
        'It stops now. Nothing has been sent to MuAPI, so it won’t count toward Lee’s cap.',
      )
    },
  )

  it('says a waiting step may be billed when an earlier one is running', () => {
    expect(
      cancelCopy({ ...job, status: 'waiting', chainId: 'c1' }, [
        { status: 'submitted' },
        { status: 'waiting' },
      ]).body,
    ).toBe(
      'It stops now. The rest of its chain stops too. MuAPI may still bill work it already started, so it still counts toward Lee’s cap.',
    )
  })

  it('says nothing was sent when no step of the chain is running', () => {
    expect(
      cancelCopy({ ...job, status: 'waiting', chainId: 'c1' }, [
        { status: 'preparing' },
        { status: 'waiting' },
      ]).body,
    ).toContain('Nothing has been sent to MuAPI')
  })

  it('does not claim nothing was sent while the chain is unknown', () => {
    expect(cancelCopy({ ...job, status: 'waiting', chainId: 'c1' }).body).toBe(
      'It stops now. The rest of its chain stops too. If MuAPI has already started a step of that chain, it may still bill it, and it would still count toward Lee’s cap.',
    )
  })

  it('says the rest of a chain stops too', () => {
    expect(
      cancelCopy({ ...job, status: 'submitted', chainId: 'c1' }).body,
    ).toContain('The rest of its chain stops too.')
  })
})
