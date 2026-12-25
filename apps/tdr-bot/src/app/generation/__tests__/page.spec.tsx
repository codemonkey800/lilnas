import { ToastProvider } from '@lilnas/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { ApiRequestError } from 'src/api/api.client'
import type {
  GenerationJobsResponse,
  GenerationJobView,
  GenerationModelOption,
  GenerationSettingsResponse,
  GenerationSummary,
  MemberInfo,
} from 'src/api/api.types'
import GenerationPage from 'src/app/generation/page'
import {
  JOB_STATUSES,
  type JobStatus,
  type TaskType,
} from 'src/generation/generation.types'

const mockGetSettings = jest.fn()
const mockUpdateSettings = jest.fn()
const mockGetModels = jest.fn()
const mockGetSummary = jest.fn()
const mockGetJobs = jest.fn()
const mockGetJob = jest.fn()
const mockCancelJob = jest.fn()
const mockGetMembers = jest.fn()

// The ApiClient is the boundary: the react-query hooks are real, the network
// is not. The delegating arrows keep the mocks out of the module-eval TDZ.
jest.mock('src/api/api.client', () => ({
  ...jest.requireActual('src/api/api.client'),
  ApiClient: class {
    getGenerationSettings = () => mockGetSettings()
    updateGenerationSettings = (patch: unknown) => mockUpdateSettings(patch)
    getGenerationModels = (taskType: string) => mockGetModels(taskType)
    getGenerationSummary = () => mockGetSummary()
    getGenerationJobs = (page: unknown) => mockGetJobs(page)
    getGenerationJob = (id: string) => mockGetJob(id)
    cancelGenerationJob = (id: string) => mockCancelJob(id)
    getMembers = () => mockGetMembers()
  },
}))

const OWNER = '100000000000000001'
const SAM = '100000000000000002'
const SASHA = '100000000000000003'

const member = (
  id: string,
  username: string,
  displayName: string,
): MemberInfo => ({ id, username, displayName, avatarUrl: null })

const MEMBERS = [
  member(OWNER, 'jeremy', 'Jeremy'),
  member(SAM, 'sam_k', 'Sam K'),
  member(SASHA, 'sasha_r', 'Sasha Reyes'),
]

const SETTINGS: GenerationSettingsResponse = {
  enabled: true,
  allowedUserIds: [SAM],
  autoRunMaxUsd: 0.25,
  dailyCapUsd: 10,
  maxConcurrentPerUser: 2,
  maxConcurrentTotal: 4,
  defaultModels: {
    'text-to-image': 'z-image-turbo',
    'image-to-image': 'flux-edit',
    'text-to-video': 'wan-t2v',
    'image-to-video': 'seedance-i2v',
    'video-to-video': 'wan-edit',
  },
  ownerUserIds: [OWNER],
  updatedAt: '2026-12-12T09:12:00.000Z',
}

const option = (
  name: string,
  costUsd: number,
  dynamicPricing = false,
): GenerationModelOption => ({
  name,
  family: name,
  costUsd,
  dynamicPricing,
})

const MODELS: Record<TaskType, GenerationModelOption[]> = {
  'text-to-image': [
    option('z-image-turbo', 0.007),
    option('flux-schnell', 0.01),
  ],
  'image-to-image': [option('flux-edit', 0.0078)],
  'text-to-video': [option('wan-t2v', 0.016, true), option('runway', 0.09)],
  'image-to-video': [option('seedance-i2v', 0.06, true)],
  'video-to-video': [option('wan-edit', 0.1, true)],
}

const SUMMARY: GenerationSummary = {
  sandbox: false,
  balanceUsd: 42.18,
  activeJobs: 0,
  spend: [
    {
      userId: SAM,
      userName: 'Sam K',
      spentUsd: 0.92,
      capUsd: 10,
      roomAt: null,
    },
  ],
}

function job(
  id: string,
  overrides: Partial<GenerationJobView> = {},
): GenerationJobView {
  return {
    id,
    status: 'completed',
    taskType: 'text-to-image',
    model: 'z-image-turbo',
    userId: SAM,
    userName: 'Sam K',
    channelId: 'c1',
    channelName: 'art',
    promptSummary: `prompt of ${id}`,
    estimatedCostUsd: 0.007,
    costNote: null,
    inputs: [],
    body: { prompt: `prompt of ${id}` },
    outputs: [],
    error: null,
    chainId: null,
    stepIndex: 0,
    createdAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    submittedAt: null,
    completedAt: null,
    cancellable: false,
    muapiRequestId: null,
    ...overrides,
  }
}

/** A page whose counts match its own rows, unless told otherwise. */
function jobs(
  list: GenerationJobView[],
  nextCursor: string | null = null,
  counts: Partial<GenerationJobsResponse['counts']> = {},
): GenerationJobsResponse {
  const byStatus = Object.fromEntries(
    JOB_STATUSES.map(status => [
      status,
      list.filter(item => item.status === status).length,
    ]),
  ) as Record<JobStatus, number>

  return {
    jobs: list,
    nextCursor,
    counts: {
      total: list.length,
      matching: list.length,
      byStatus,
      ...counts,
    },
  }
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <GenerationPage />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** Toasts are dialogs too, so the confirm dialog is found by its title. */
const dialog = (name: string) => screen.findByRole('dialog', { name })

const section = (name: string) => screen.getByRole('region', { name })

/**
 * The desktop table. The phone cards are in the DOM too (CSS picks one), so
 * queries about rows stay inside it.
 */
const table = () => screen.findByRole('table', { name: 'Jobs' })

async function row(id: string): Promise<HTMLElement> {
  const element = (await table()).querySelector<HTMLElement>(
    `[data-job="${id}"]`,
  )
  if (!element) throw new Error(`No row for ${id}`)
  return element
}

const picker = (name: string) => screen.getByRole('combobox', { name })

/** The settings are in and every default model picker has its catalog. */
async function loaded() {
  await screen.findByRole('switch')
  await waitFor(() => expect(picker('Video edit')).toBeEnabled())
}

describe('GenerationPage', () => {
  beforeEach(() => {
    mockGetSettings.mockResolvedValue(SETTINGS)
    mockUpdateSettings.mockImplementation(async patch => ({
      ...SETTINGS,
      ...patch,
      defaultModels: { ...SETTINGS.defaultModels, ...patch.defaultModels },
    }))
    mockGetModels.mockImplementation(
      async (taskType: TaskType) => MODELS[taskType],
    )
    mockGetSummary.mockResolvedValue(SUMMARY)
    mockGetJobs.mockResolvedValue(jobs([job('job_1')]))
    mockGetMembers.mockResolvedValue(MEMBERS)
  })

  describe('loading and loaded', () => {
    it('shows skeletons while the settings and jobs load', () => {
      mockGetSettings.mockReturnValue(new Promise(() => undefined))
      mockGetJobs.mockReturnValue(new Promise(() => undefined))
      renderPage()

      expect(
        screen.getByRole('heading', { name: 'Generation' }),
      ).toBeInTheDocument()
      expect(
        screen.getByRole('status', { name: 'Loading generation settings' }),
      ).toBeInTheDocument()
      expect(
        screen.getByRole('status', { name: 'Loading jobs' }),
      ).toHaveTextContent('Fetching jobs…')
      expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    })

    it('shows every section once loaded', async () => {
      renderPage()
      await loaded()

      for (const name of [
        'Status',
        'Access',
        'Limits',
        'Default models',
        'Spend',
        'Jobs',
      ]) {
        expect(screen.getByRole('heading', { name })).toBeInTheDocument()
      }
      expect(
        screen.getByRole('switch', { name: 'Generation is on' }),
      ).toBeChecked()
      const status = section('Status')
      expect(await within(status).findByText('$42.18')).toBeInTheDocument()
      expect(within(status).getByText('0 of 4')).toBeInTheDocument()
      expect(within(status).queryByText('Sandbox key.')).not.toBeInTheDocument()
      expect(
        screen.getByRole('textbox', { name: 'Auto-run threshold (USD)' }),
      ).toHaveValue('0.25')
      expect(
        screen.getByRole('textbox', {
          name: 'Cap per person, per 24 hours (USD)',
        }),
      ).toHaveValue('10.00')
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      expect(picker('Text to image')).toHaveTextContent('z-image-turbo')
      expect(picker('Text to image')).toHaveTextContent('$0.007')
      expect(picker('Text to video')).toHaveTextContent('from $0.016')
    })

    it('shows an error note when the settings fail, and still lists jobs', async () => {
      mockGetSettings.mockRejectedValue(new Error('down'))
      renderPage()

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t load the generation settings.',
      )
      expect(await row('job_1')).toHaveTextContent('prompt of job_1')
    })

    it('notes a sandbox key and an unreadable balance', async () => {
      const user = userEvent.setup()
      mockGetSummary.mockResolvedValue({
        ...SUMMARY,
        sandbox: true,
        balanceUsd: null,
      })
      renderPage()
      await loaded()

      const status = section('Status')
      expect(
        await within(status).findByText('Couldn’t read the MuAPI balance.'),
      ).toBeInTheDocument()
      expect(within(status).getByText('—')).toBeInTheDocument()
      expect(within(status).getByText('Sandbox key.')).toBeInTheDocument()

      mockGetSummary.mockResolvedValue(SUMMARY)
      await user.click(
        within(status).getByRole('button', { name: 'Try again' }),
      )

      expect(await within(status).findByText('$42.18')).toBeInTheDocument()
    })

    it('turns generation off from the switch', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.click(screen.getByRole('switch'))

      expect(mockUpdateSettings).toHaveBeenCalledWith({ enabled: false })
      expect(
        await screen.findByRole('switch', { name: 'Generation is off' }),
      ).not.toBeChecked()
      expect(
        await screen.findByText('Generation turned off'),
      ).toBeInTheDocument()
    })
  })

  describe('limits', () => {
    const cap = () =>
      screen.getByRole('textbox', {
        name: 'Cap per person, per 24 hours (USD)',
      })

    it('saves only what changed and toasts', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.clear(cap())
      await user.type(cap(), '15')

      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(mockUpdateSettings).toHaveBeenCalledWith({ dailyCapUsd: 15 })
      expect(await screen.findByText('Limits saved')).toBeInTheDocument()
      expect(cap()).toHaveValue('15.00')
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    })

    it('stays clean when a value is only rewritten', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.clear(cap())
      await user.type(cap(), '10')

      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    })

    it('puts a rejected field’s error under it', async () => {
      const user = userEvent.setup()
      mockUpdateSettings.mockRejectedValue(
        new ApiRequestError('Invalid', 400, [
          { path: 'dailyCapUsd', message: 'Too big: expected <=1000' },
        ]),
      )
      renderPage()
      await loaded()

      await user.clear(cap())
      await user.type(cap(), '15')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(cap()).toHaveAttribute('aria-invalid', 'true'))
      expect(cap()).toHaveAccessibleDescription('Too big: expected <=1000')
      expect(
        screen.getByText('Can’t save — fix the highlighted field'),
      ).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()

      await user.type(cap(), '0')

      expect(cap()).not.toHaveAttribute('aria-invalid')
    })

    it('rejects a bad value without calling the API', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      const perPerson = screen.getByRole('textbox', {
        name: 'Jobs in flight per person',
      })
      await user.clear(cap())
      await user.type(cap(), 'ten')
      await user.clear(perPerson)
      await user.type(perPerson, '5')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(cap()).toHaveAccessibleDescription(
        'Enter an amount in dollars, like 10.00.',
      )
      expect(perPerson).toHaveAccessibleDescription(
        'Per person can’t be more than the 4 allowed overall.',
      )
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })

    it('shows a non-field failure in a note', async () => {
      const user = userEvent.setup()
      mockUpdateSettings.mockRejectedValue(new Error('Gateway timeout'))
      renderPage()
      await loaded()

      await user.clear(cap())
      await user.type(cap(), '15')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Gateway timeout',
      )
    })

    it('resets to the defaults after a confirm', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.click(
        screen.getByRole('button', { name: 'Reset to defaults' }),
      )
      const confirm = await dialog('Reset limits to the defaults?')
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      await user.click(
        within(confirm).getByRole('button', { name: 'Reset limits' }),
      )

      expect(mockUpdateSettings).toHaveBeenCalledWith({
        autoRunMaxUsd: 0.25,
        dailyCapUsd: 10,
        maxConcurrentPerUser: 2,
        maxConcurrentTotal: 4,
      })
      expect(
        await screen.findByText('Limits reset to the defaults'),
      ).toBeInTheDocument()
    })
  })

  describe('access', () => {
    const people = () =>
      screen.getByRole('list', { name: 'People with access' })

    it('lists owners read-only and added people with Remove', async () => {
      renderPage()
      await loaded()

      const [owner, sam] = within(people()).getAllByRole('listitem')

      await waitFor(() => expect(owner).toHaveTextContent('@jeremy'))
      expect(owner).toHaveTextContent('Owner')
      expect(within(owner).queryByRole('button')).not.toBeInTheDocument()
      expect(sam).toHaveTextContent('Sam K')
      expect(
        within(sam).getByRole('button', { name: 'Remove Sam K' }),
      ).toBeEnabled()
    })

    it('removes a person at once', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.click(
        await screen.findByRole('button', { name: 'Remove Sam K' }),
      )

      expect(mockUpdateSettings).toHaveBeenCalledWith({ allowedUserIds: [] })
      expect(
        await screen.findByText('Removed Sam K’s access'),
      ).toBeInTheDocument()
      expect(within(people()).getAllByRole('listitem')).toHaveLength(1)
      expect(
        screen.getByText(/No one else can generate yet/),
      ).toBeInTheDocument()
    })

    it('adds a member picked by name, but not one already listed', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.click(screen.getByRole('button', { name: 'Add a person' }))
      await user.type(
        await screen.findByRole('combobox', { name: 'Add a person' }),
        'sa',
      )

      expect(
        await screen.findByRole('option', { name: /Sam K/ }),
      ).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('option', { name: /Sasha Reyes/ }))

      expect(mockUpdateSettings).toHaveBeenCalledWith({
        allowedUserIds: [SAM, SASHA],
      })
      expect(
        await screen.findByText('Access granted to Sasha Reyes'),
      ).toBeInTheDocument()
      expect(
        await screen.findByRole('button', { name: 'Remove Sasha Reyes' }),
      ).toBeInTheDocument()
    })

    it('says when a change fails', async () => {
      const user = userEvent.setup()
      mockUpdateSettings.mockRejectedValue(new Error('Gateway timeout'))
      renderPage()
      await loaded()

      await user.click(
        await screen.findByRole('button', { name: 'Remove Sam K' }),
      )

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t change access. Gateway timeout',
      )
    })
  })

  describe('default models', () => {
    it('saves a picked model at once', async () => {
      const user = userEvent.setup()
      renderPage()
      await loaded()

      await user.click(picker('Text to image'))
      await user.click(
        await screen.findByRole('option', { name: /flux-schnell/ }),
      )

      expect(mockUpdateSettings).toHaveBeenCalledWith({
        defaultModels: { 'text-to-image': 'flux-schnell' },
      })
      expect(await screen.findByText('Default saved')).toBeInTheDocument()
      expect(picker('Text to image')).toHaveTextContent('flux-schnell')
    })

    it('warns about a saved default that left the catalog', async () => {
      const user = userEvent.setup()
      mockGetSettings.mockResolvedValue({
        ...SETTINGS,
        defaultModels: {
          ...SETTINGS.defaultModels,
          'text-to-video': 'retired-t2v',
        },
      })
      renderPage()
      await loaded()

      const models = section('Default models')
      expect(
        await within(models).findByText(
          'retired-t2v is no longer in MuAPI’s catalog.',
        ),
      ).toBeInTheDocument()
      expect(picker('Text to video')).toHaveTextContent('retired-t2v')
      expect(picker('Text to video')).toHaveTextContent('Not in the catalog')

      await user.click(
        within(models).getByRole('button', { name: 'Pick another' }),
      )
      await user.click(await screen.findByRole('option', { name: /runway/ }))

      expect(mockUpdateSettings).toHaveBeenCalledWith({
        defaultModels: { 'text-to-video': 'runway' },
      })
      await waitFor(() =>
        expect(
          screen.queryByText(/is no longer in MuAPI’s catalog/),
        ).not.toBeInTheDocument(),
      )
    })

    it('says the catalog failed without calling the default missing', async () => {
      mockGetModels.mockRejectedValue(new ApiRequestError('Bad gateway', 502))
      renderPage()
      await screen.findByRole('switch')

      await waitFor(() =>
        expect(screen.getAllByText('Couldn’t load the models.')).toHaveLength(
          5,
        ),
      )
      expect(picker('Text to image')).toHaveTextContent('z-image-turbo')
      expect(
        screen.queryByText(/is no longer in MuAPI’s catalog/),
      ).not.toBeInTheDocument()
    })
  })

  describe('spend', () => {
    it('meters everyone who may spend against the cap', async () => {
      renderPage()
      await loaded()

      const spend = section('Spend')
      const sam = await within(spend).findByRole('meter', { name: 'Sam K' })

      expect(sam).toHaveAttribute('aria-valuenow', '0.92')
      expect(sam).toHaveAttribute('aria-valuemax', '10')
      expect(spend).toHaveTextContent('$0.92 of $10.00')
      // the owner has no cap, so nothing to meter
      expect(spend).toHaveTextContent('$0, no cap')
      expect(
        within(spend).queryByRole('meter', { name: 'Jeremy' }),
      ).not.toBeInTheDocument()
      expect(within(spend).queryByText(/At the cap/)).not.toBeInTheDocument()
    })

    it('says who is at the cap, and when nobody has spent', async () => {
      mockGetSummary.mockResolvedValue({
        ...SUMMARY,
        spend: [{ ...SUMMARY.spend[0], spentUsd: 10 }],
      })
      const { unmount } = renderPage()
      await loaded()

      expect(await screen.findByText(/At the cap\./)).toHaveTextContent(
        'At the cap. New jobs wait until older ones pass 24 hours.',
      )
      expect(screen.queryByText(/Room again at/)).not.toBeInTheDocument()
      unmount()

      mockGetSummary.mockResolvedValue({ ...SUMMARY, spend: [] })
      renderPage()

      expect(
        await screen.findByText(
          'No one has spent anything in the last 24 hours.',
        ),
      ).toBeInTheDocument()
    })
  })

  describe('spend at the cap', () => {
    it('says what time there is room again', async () => {
      const roomAt = '2026-12-13T03:10:00.000Z'
      mockGetSummary.mockResolvedValue({
        ...SUMMARY,
        spend: [{ ...SUMMARY.spend[0], spentUsd: 10, roomAt }],
      })
      renderPage()
      await loaded()

      const clock = new Date(roomAt).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
      })
      const when = await screen.findByText(`Room again at ${clock}`)
      expect(when).toHaveClass('font-mono')
      expect(when.parentElement).toHaveTextContent('At the cap')
      expect(
        screen.queryByText(/New jobs wait until older ones/),
      ).not.toBeInTheDocument()
    })
  })

  describe('jobs', () => {
    it.each([
      ['awaiting_confirmation', 'Waiting for a yes', true],
      ['preparing', 'Fetching input', true],
      ['waiting', 'Waiting on earlier step', true],
      ['submitted', 'Running', true],
      ['delivering', 'Delivering', false],
      ['completed', 'Done', false],
      ['failed', 'Failed', false],
      ['cancelled', 'Cancelled', false],
      ['expired', 'Expired', false],
    ] as const)(
      'shows a %s job as “%s”',
      async (status, label, cancellable) => {
        mockGetJobs.mockResolvedValue(
          jobs([job('job_1', { status, cancellable })]),
        )
        renderPage()

        const found = await row('job_1')

        expect(within(found).getByText(label)).toBeInTheDocument()
        expect(
          within(found).queryByRole('button', { name: 'Cancel' }) !== null,
        ).toBe(cancellable)
      },
    )

    it('shows who, what, the cost and where it ended up', async () => {
      mockGetJobs.mockResolvedValue(
        jobs([
          job('job_1', {
            outputs: [
              {
                publicUrl: 'https://storage.lilnas.io/generations/a.png',
                kind: 'image',
                sizeBytes: 10,
              },
            ],
          }),
          job('job_2', { status: 'failed', error: 'no input image' }),
        ]),
      )
      renderPage()

      const done = await row('job_1')
      expect(done).toHaveTextContent('6m ago')
      expect(done).toHaveTextContent('Sam K')
      expect(done).toHaveTextContent('Text to image')
      expect(done).toHaveTextContent('$0.007')
      expect(within(done).getByRole('link')).toHaveAttribute(
        'href',
        'https://storage.lilnas.io/generations/a.png',
      )
      expect(await row('job_2')).toHaveTextContent('no input image')
    })

    it('says there are no jobs yet', async () => {
      mockGetJobs.mockResolvedValue(jobs([]))
      renderPage()

      expect(
        await screen.findByRole('heading', { name: 'No jobs yet' }),
      ).toBeInTheDocument()
      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      expect(screen.getByText('0 jobs')).toBeInTheDocument()
    })

    it('counts the rows shown against every job and every match', async () => {
      mockGetJobs.mockResolvedValue(
        jobs([job('job_1'), job('job_2')], '2026-12-20T00:00:00.000Z', {
          total: 47,
          matching: 36,
        }),
      )
      renderPage()
      await row('job_1')

      expect(screen.getByText('2 of 47')).toBeInTheDocument()
      expect(screen.getByText('Showing 2 of 36')).toBeInTheDocument()
    })

    it('keeps the total when a filter matches nothing', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockImplementation(async (page: { status?: string }) =>
        jobs(page.status ? [] : [job('job_1')], null, {
          total: 47,
          matching: page.status ? 0 : 47,
        }),
      )
      renderPage()
      await row('job_1')
      expect(screen.getByText('1 of 47')).toBeInTheDocument()

      await user.click(picker('Filter by status'))
      await user.click(await screen.findByRole('option', { name: 'Failed' }))

      expect(await screen.findByText('0 of 47')).toBeInTheDocument()
    })

    it('shows how many jobs have each status in the filter', async () => {
      const user = userEvent.setup()
      const byStatus = {
        ...jobs([]).counts.byStatus,
        completed: 36,
        failed: 3,
      }
      mockGetJobs.mockResolvedValue(
        jobs([job('job_1')], null, { total: 39, matching: 39, byStatus }),
      )
      renderPage()
      await row('job_1')

      await user.click(picker('Filter by status'))

      for (const [name, count] of [
        ['All statuses', '39'],
        ['Done', '36'],
        ['Failed', '3'],
        ['Expired', '0'],
      ]) {
        const option = await screen.findByRole('option', { name })
        expect(option).toHaveAccessibleDescription(count)
        expect(option).toHaveTextContent(`${name}${count}`)
      }
      expect(picker('Filter by status')).toHaveTextContent(/^All statuses$/)
    })

    it('filters by status and person, and clears a filter with no match', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockImplementation(async (page: { status?: string }) =>
        jobs(page.status ? [] : [job('job_1')]),
      )
      renderPage()
      await row('job_1')

      await user.click(picker('Filter by status'))
      await user.click(await screen.findByRole('option', { name: 'Failed' }))

      expect(
        await screen.findByRole('heading', { name: 'No jobs match' }),
      ).toBeInTheDocument()

      await user.click(picker('Filter by person'))
      await user.click(await screen.findByRole('option', { name: 'Sam K' }))

      await waitFor(() =>
        expect(mockGetJobs).toHaveBeenLastCalledWith({
          status: 'failed',
          userId: SAM,
          cursor: undefined,
        }),
      )
      await user.click(
        await screen.findByRole('button', { name: 'Clear filters' }),
      )

      expect(await row('job_1')).toBeInTheDocument()
    })

    it('says the list failed to load and tries again', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockRejectedValue(new Error('down'))
      renderPage()
      await loaded()

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t load the jobs.',
      )
      expect(screen.queryByRole('table')).not.toBeInTheDocument()

      mockGetJobs.mockResolvedValue(jobs([job('job_1')]))
      await user.click(screen.getByRole('button', { name: 'Try again' }))

      expect(await row('job_1')).toBeInTheDocument()
    })

    it('loads the next page on request', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockImplementation(async (page: { cursor?: string }) =>
        page.cursor
          ? jobs([job('job_2')], null, { total: 2, matching: 2 })
          : jobs([job('job_1')], '2026-12-20T00:00:00.000Z', {
              total: 2,
              matching: 2,
            }),
      )
      renderPage()
      await row('job_1')

      expect(screen.getByText('1 of 2')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Load more' }))

      expect(await screen.findByText('2 of 2')).toBeInTheDocument()
      expect(await row('job_2')).toBeInTheDocument()
      expect(mockGetJobs).toHaveBeenLastCalledWith({
        status: undefined,
        userId: undefined,
        cursor: '2026-12-20T00:00:00.000Z',
      })
      expect(
        screen.queryByRole('button', { name: 'Load more' }),
      ).not.toBeInTheDocument()
    })

    it('opens a row to its inputs, request, error and details', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockResolvedValue(
        jobs([
          job('job_1', {
            status: 'failed',
            error: 'MuAPI couldn’t fetch the input image.',
            costNote: 'priced for 5 seconds',
            inputs: [
              {
                ref: 'L1',
                kind: 'image',
                source: 'link',
                use: 'source',
                name: 'dog.jpg',
                previewable: false,
              },
            ],
          }),
        ]),
      )
      renderPage()
      const found = await row('job_1')

      await user.click(
        within(found).getByRole('button', { name: 'Show details for job_1' }),
      )

      const open = await table()
      expect(within(open).getByRole('alert')).toHaveTextContent(
        'MuAPI couldn’t fetch the input image.',
      )
      expect(
        within(open).getByRole('list', { name: 'Inputs' }),
      ).toHaveTextContent('Link · dog.jpg')
      expect(open).toHaveTextContent('"prompt": "prompt of job_1"')
      expect(open).toHaveTextContent('Not sent to MuAPI.')
      expect(open).toHaveTextContent('priced for 5 seconds')
      expect(mockGetJob).not.toHaveBeenCalled()

      await user.click(
        within(found).getByRole('button', { name: 'Hide details for job_1' }),
      )

      expect(within(open).queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shows the input files and links to the job on MuAPI', async () => {
      const user = userEvent.setup()
      const page = 'https://www.youtube.com/shorts/abc'
      mockGetJobs.mockResolvedValue(
        jobs([
          job('job_1', {
            muapiRequestId: 'req-1',
            inputs: [
              {
                ref: 'L1',
                kind: 'video',
                source: 'page',
                use: 'source',
                name: page,
                previewable: true,
              },
              {
                ref: 'A1',
                kind: 'image',
                source: 'attachment',
                use: 'source',
                name: 'image.png',
                previewable: true,
              },
            ],
          }),
        ]),
      )
      renderPage()
      const found = await row('job_1')

      await user.click(
        within(found).getByRole('button', { name: 'Show details for job_1' }),
      )

      const open = within(await table())
      expect(open.getByLabelText('Input video')).toHaveAttribute(
        'src',
        '/api/generation/jobs/job_1/inputs/L1',
      )
      expect(
        open.getByRole('link', { name: `Downloaded from a page · ${page}` }),
      ).toHaveAttribute('href', page)
      expect(open.getByRole('link', { name: 'View on MuAPI' })).toHaveAttribute(
        'href',
        'https://muapi.ai/predictions/req-1',
      )

      const image = open.getByRole('img', { name: 'Input image' })
      expect(image).toHaveAttribute(
        'src',
        '/api/generation/jobs/job_1/inputs/A1',
      )
      fireEvent.error(image)
      expect(
        open.getByText('This file is no longer available.'),
      ).toBeInTheDocument()
    })

    it('shows the steps of a chain in order', async () => {
      const user = userEvent.setup()
      const first = job('job_1', {
        status: 'submitted',
        chainId: 'c1',
        submittedAt: new Date().toISOString(),
      })
      const second = job('job_2', {
        status: 'waiting',
        taskType: 'image-to-video',
        chainId: 'c1',
        stepIndex: 1,
      })
      mockGetJobs.mockResolvedValue(jobs([second, first]))
      mockGetJob.mockResolvedValue({ ...second, chain: [first, second] })
      renderPage()
      const found = await row('job_2')

      expect(found).toHaveTextContent('Step 2 of 2')
      await user.click(
        within(found).getByRole('button', { name: 'Show details for job_2' }),
      )

      const steps = await within(await table()).findByRole('list', {
        name: 'Chain steps',
      })
      const [one, two] = within(steps).getAllByRole('listitem')
      expect(one).toHaveTextContent('Running')
      expect(two).toHaveTextContent('Starts when step 1 is done')
      expect(two).toHaveAttribute('aria-current', 'step')
      expect(mockGetJob).toHaveBeenCalledWith('job_2')
    })

    it('cancels a job after a confirm', async () => {
      const user = userEvent.setup()
      const running = job('job_1', {
        status: 'submitted',
        cancellable: true,
        submittedAt: new Date().toISOString(),
      })
      mockGetJobs.mockResolvedValue(jobs([running]))
      mockCancelJob.mockImplementation(async () => {
        const cancelled = {
          ...running,
          status: 'cancelled' as const,
          cancellable: false,
        }
        mockGetJobs.mockResolvedValue(jobs([cancelled]))
        return cancelled
      })
      renderPage()

      await user.click(
        within(await row('job_1')).getByRole('button', { name: 'Cancel' }),
      )
      const title = 'Cancel Sam K’s text to image?'
      const confirm = await dialog(title)
      expect(confirm).toHaveTextContent('still counts toward Sam K’s cap')
      expect(mockCancelJob).not.toHaveBeenCalled()
      await user.click(
        within(confirm).getByRole('button', { name: 'Cancel job' }),
      )

      expect(mockCancelJob).toHaveBeenCalledWith('job_1')
      expect(await screen.findByText('Job cancelled')).toBeInTheDocument()
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: title }),
        ).not.toBeInTheDocument(),
      )
      expect(await row('job_1')).toHaveTextContent('Cancelled')
    })

    describe('cancelling a waiting step of a chain', () => {
      const first = job('job_1', {
        status: 'submitted',
        chainId: 'c1',
        cancellable: true,
        submittedAt: new Date().toISOString(),
      })
      const second = job('job_2', {
        status: 'waiting',
        chainId: 'c1',
        stepIndex: 1,
        cancellable: true,
      })

      async function openCancel() {
        const user = userEvent.setup()
        mockGetJobs.mockResolvedValue(jobs([second, first]))
        renderPage()
        await user.click(
          within(await row('job_2')).getByRole('button', { name: 'Cancel' }),
        )
        return dialog('Cancel Sam K’s text to image?')
      }

      it('warns of the bill for an earlier step that is running', async () => {
        mockGetJob.mockResolvedValue({ ...second, chain: [first, second] })
        const confirm = await openCancel()

        await waitFor(() =>
          expect(confirm).toHaveTextContent(
            'MuAPI may still bill work it already started',
          ),
        )
        expect(confirm).not.toHaveTextContent('Nothing has been sent')
        expect(mockGetJob).toHaveBeenCalledWith('job_2')
      })

      it('does not trust a chain cached before the dialog opened', async () => {
        const user = userEvent.setup()
        const queued = { ...first, status: 'preparing' as const }
        mockGetJobs.mockResolvedValue(jobs([second, queued]))
        mockGetJob.mockResolvedValue({ ...second, chain: [queued, second] })
        renderPage()
        const found = await row('job_2')
        await user.click(
          within(found).getByRole('button', { name: 'Show details for job_2' }),
        )
        await within(await table()).findByRole('list', { name: 'Chain steps' })
        await user.click(
          within(found).getByRole('button', { name: 'Hide details for job_2' }),
        )

        mockGetJob.mockReturnValue(new Promise(() => undefined))
        await user.click(within(found).getByRole('button', { name: 'Cancel' }))

        expect(
          await dialog('Cancel Sam K’s text to image?'),
        ).not.toHaveTextContent('Nothing has been sent')
      })

      it.each([
        ['is loading', () => new Promise(() => undefined)],
        ['failed to load', () => Promise.reject(new Error('down'))],
      ])('claims nothing while the chain %s', async (_, answer) => {
        mockGetJob.mockImplementation(answer)
        const confirm = await openCancel()

        await waitFor(() => expect(mockGetJob).toHaveBeenCalledWith('job_2'))
        expect(confirm).toHaveTextContent('If MuAPI has already started')
        expect(confirm).not.toHaveTextContent('Nothing has been sent')
      })
    })

    it('keeps the dialog open and says why a cancel failed', async () => {
      const user = userEvent.setup()
      mockGetJobs.mockResolvedValue(
        jobs([job('job_1', { status: 'preparing', cancellable: true })]),
      )
      mockCancelJob.mockRejectedValue(
        new ApiRequestError('This job can no longer be cancelled', 409),
      )
      renderPage()

      await user.click(
        within(await row('job_1')).getByRole('button', { name: 'Cancel' }),
      )
      const confirm = await dialog('Cancel Sam K’s text to image?')
      await user.click(
        within(confirm).getByRole('button', { name: 'Cancel job' }),
      )

      expect(await within(confirm).findByRole('alert')).toHaveTextContent(
        'This job can no longer be cancelled',
      )
      await user.click(within(confirm).getByRole('button', { name: 'Keep it' }))

      await waitFor(() => expect(confirm).not.toBeInTheDocument())
    })
  })

  describe('refreshing', () => {
    afterEach(() => {
      jest.useRealTimers()
    })

    const tick = () => act(() => jest.advanceTimersByTimeAsync(5000))

    it('re-reads the jobs every 5 seconds until none is in flight', async () => {
      jest.useFakeTimers()
      mockGetSummary.mockResolvedValue({ ...SUMMARY, activeJobs: 1 })
      mockGetJobs.mockResolvedValue(
        jobs([job('job_1', { status: 'submitted' })]),
      )
      renderPage()
      expect(await row('job_1')).toHaveTextContent('Running')

      mockGetSummary.mockResolvedValue(SUMMARY)
      mockGetJobs.mockResolvedValue(jobs([job('job_1')]))
      await tick()

      const jobsTable = await table()
      expect(await within(jobsTable).findByText('Done')).toBeInTheDocument()
      await tick()
      const reads = mockGetJobs.mock.calls.length
      await tick()
      await tick()

      expect(mockGetJobs).toHaveBeenCalledTimes(reads)
    })

    it('leaves a list with nothing in flight alone', async () => {
      jest.useFakeTimers()
      renderPage()
      await row('job_1')
      const reads = mockGetJobs.mock.calls.length

      await tick()
      await tick()

      expect(mockGetJobs).toHaveBeenCalledTimes(reads)
    })
  })
})
