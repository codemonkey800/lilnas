// Copy and sample data for generation.pug: the admin page for image and video
// generation. People, prompts, job ids and links are invented; the model names
// are in MuAPI's catalog (checked 2026-12-12) and the prices are its base
// prices, which the bot's own estimate refines per request.

export { navLinks } from './shared.mjs'

export const copy = {
  title: 'Generation',
  lede: 'Who may ask the bot for images and video, what it may spend, and what every job did.',
  status: {
    title: 'Status',
    caption: 'Whether the bot takes generation requests.',
    on: 'Generation is on',
    off: 'Generation is off',
    onHint: 'The bot takes requests from the people listed under Access.',
    offHint: 'The bot refuses every request until you turn this back on.',
    sandbox: {
      lead: 'Sandbox key.',
      body: 'Mock results, nothing is charged.',
    },
    balanceDown: {
      lead: 'Couldn’t read the MuAPI balance.',
      body: 'MuAPI didn’t answer. Try again in a minute.',
      code: 'GET /api/generation/balance 502',
    },
  },
  access: {
    title: 'Access',
    caption: 'People who may ask the bot for images and video.',
    ownerHint: 'Set in the server’s configuration',
    emptyHint:
      'No one else can generate yet. Add someone and they can ask in Discord.',
    pickerHint: 'Search by display name or username.',
    listed: 'On the list',
    listedNote: 'Sam K is already on the list.',
  },
  limits: {
    title: 'Limits',
    caption: 'What one request, one person and the whole bot may spend.',
    threshold: {
      label: 'Auto-run threshold (USD)',
      hint: 'Default $0.25. A job under this starts at once; anything else asks first.',
    },
    cap: {
      label: 'Cap per person, per 24 hours (USD)',
      hint: 'Default $10.00. Counted over the last 24 hours, not the calendar day.',
    },
    perPerson: {
      label: 'Jobs in flight per person',
      hint: 'Default 2.',
    },
    overall: {
      label: 'Jobs in flight overall',
      hint: 'Default 4.',
    },
    capError: 'Enter an amount in dollars, like 10.00.',
    perPersonError: 'Per person can’t be more than the 4 allowed overall.',
  },
  models: {
    title: 'Default models',
    caption:
      'Used when a request names no model. Picking one saves it. Prices are MuAPI’s base prices.',
    missing: {
      lead: 'wan2.2-5b-fast-t2v is no longer in MuAPI’s catalog.',
      body: 'Pick another for text to video.',
      pick: 'Pick another',
    },
  },
  spend: {
    title: 'Spend',
    caption:
      'The bot’s estimates for the last 24 hours, against each person’s cap. Failed, cancelled and expired jobs don’t count.',
    footnote:
      'These are estimates. The MuAPI balance under Status is what was really charged.',
    nobody: 'No one has spent anything in the last 24 hours.',
    atCap: 'At the cap',
    atCapNote: 'New jobs wait until older ones pass 24 hours.',
  },
  jobs: {
    title: 'Jobs',
    caption:
      'Newest first. Open a row for its inputs, the request and any error.',
    empty: {
      title: 'No jobs yet',
      body: 'Ask the bot for an image or a video in Discord and the job shows up here.',
    },
    filtered: {
      title: 'No jobs match',
      body: 'Nothing has that status for that person. Clear the filters to see them all.',
      action: 'Clear filters',
    },
    loading: 'Fetching jobs…',
    error: {
      lead: 'Couldn’t load the jobs.',
      body: 'The bot’s API didn’t answer. Try again in a minute.',
      code: 'GET /api/generation/jobs 502',
      action: 'Try again',
    },
    more: 'Load more',
    cancel: {
      title: 'Cancel Lee’s image to video?',
      chainTitle: 'Cancel Maya’s text to image?',
      body: 'It stops now and no longer counts toward Lee’s cap. MuAPI may still bill work it already started.',
      chainBody:
        'It stops now, and so does the step waiting on it. Neither counts toward Maya’s cap any more. MuAPI may still bill work it already started.',
      confirm: 'Cancel job',
      dismiss: 'Keep it',
    },
  },
}

// ── People ────────────────────────────────────────────────────────────────
export const owners = [{ name: 'Jeremy', user: 'jeremy', initials: 'JA' }]

const sam = { name: 'Sam K', user: 'sam_k', initials: 'SK' }
const maya = { name: 'Maya Ortiz', user: 'mayao', initials: 'MO' }
const lee = { name: 'Lee Park', user: 'leepark', initials: 'LP' }

export const allowed = [sam, maya, lee]

// The guild members the picker finds for "sa". Sam is already on the list.
export const pickerMembers = [
  { name: 'Sasha Reyes', user: 'sasha_r', initials: 'SR' },
  { name: 'Sandy Wu', user: 'sandyw', initials: 'SW' },
  { name: 'Sage Moreau', user: 'sage', initials: 'SM' },
  { ...sam, listed: true },
]

// ── Default models ────────────────────────────────────────────────────────
export const tasks = [
  {
    key: 't2i',
    label: 'Text to image',
    id: 'z-image-turbo',
    price: 'from $0.007',
    unit: 'per image',
  },
  {
    key: 'edit',
    label: 'Image edit',
    id: 'flux-2-klein-4b-turbo-edit',
    price: 'from $0.0078',
    unit: 'per image',
  },
  {
    key: 't2v',
    label: 'Text to video',
    id: 'wan2.2-5b-fast-t2v',
    price: 'from $0.016',
    unit: 'per second',
  },
  {
    key: 'i2v',
    label: 'Image to video',
    id: 'seedance-pro-i2v-fast',
    price: 'from $0.06',
    unit: 'per second',
  },
  {
    key: 'vedit',
    label: 'Video edit',
    id: 'wan2.7-video-edit',
    price: 'from $0.10',
    unit: 'per second',
  },
]

// What the text-to-video picker offers when it is open.
export const t2vOptions = [
  { id: 'wan2.2-5b-fast-t2v', price: 'from $0.016', unit: 'per second' },
  { id: 'grok-imagine-extend', price: 'from $0.05', unit: 'per second' },
  { id: 'hunyuan-fast-text-to-video', price: 'from $0.05', unit: 'per second' },
  { id: 'seedance-pro-t2v-fast', price: 'from $0.06', unit: 'per second' },
  { id: 'runway-text-to-video', price: 'from $0.09', unit: 'per second' },
]

// The same list once wan2.2-5b-fast-t2v has left the catalog.
export const t2vOptionsGone = t2vOptions.slice(1)

// ── Spend ─────────────────────────────────────────────────────────────────
const cap = 10

const spendRow = (person, spent, extra) => ({
  ...person,
  spent,
  cap,
  pct: Math.min(100, Math.round((spent / cap) * 100)),
  ...extra,
})

const jeremy = owners[0]

export const spend = {
  normal: [
    spendRow(jeremy, 1.37),
    spendRow(sam, 0.92),
    spendRow(maya, 0.47),
    spendRow(lee, 0.01),
  ],
  nobody: [
    spendRow(jeremy, 0),
    spendRow(sam, 0),
    spendRow(maya, 0),
    spendRow(lee, 0),
  ],
  near: [
    spendRow(sam, 8.6),
    spendRow(jeremy, 1.37),
    spendRow(maya, 0.47),
    spendRow(lee, 0.01),
  ],
  atCap: [
    spendRow(sam, 10, { atCap: true, frees: 'Room again at 03:10' }),
    spendRow(jeremy, 1.37),
    spendRow(maya, 0.47),
    spendRow(lee, 0.01),
  ],
}

// ── Jobs ──────────────────────────────────────────────────────────────────
// The nine statuses, each with its own badge. `cancel` marks the ones that can
// still be stopped.
export const statuses = {
  confirm: { tone: 'warn', label: 'Waiting for a yes', cancel: true },
  fetching: { tone: 'accent', label: 'Fetching input', cancel: true },
  waiting: { tone: 'mute', label: 'Waiting on earlier step', cancel: true },
  running: { tone: 'accent', label: 'Running', live: true, cancel: true },
  delivering: { tone: 'accent', label: 'Delivering', live: true },
  done: { tone: 'ok', label: 'Done' },
  failed: { tone: 'bad', label: 'Failed' },
  cancelled: { tone: 'mute', label: 'Cancelled' },
  expired: { tone: 'mute', label: 'Expired' },
}

// Filter counts, for the status filter when it is open.
export const statusCounts = {
  all: 47,
  confirm: 1,
  fetching: 1,
  waiting: 1,
  running: 1,
  delivering: 1,
  done: 36,
  failed: 3,
  cancelled: 2,
  expired: 1,
}

const result = key => `storage.lilnas.io/generations/${key}.png`

export const jobs = {
  runningT2i: {
    id: 'job_4c91e2',
    when: '1m ago',
    at: '14:29',
    who: maya.name,
    task: 'Text to image',
    model: 'z-image-turbo',
    status: 'running',
    cost: '$0.01',
    prompt:
      'A red fox standing in a snowy forest at dawn, film photograph, soft mist between the trees',
    step: 'Step 1 of 2',
    chain: 'a7d3',
    request: {
      model: 'z-image-turbo',
      endpoint: '/api/v1/z-image-turbo',
      body: {
        prompt:
          'A red fox standing in a snowy forest at dawn, film photograph, soft mist between the trees',
        width: 1024,
        height: 1024,
      },
    },
    inputs: [],
    estimate: '$0.0070',
    submitted: '14:29:04',
  },
  waitingI2v: {
    id: 'job_4c91e3',
    when: '1m ago',
    at: '14:29',
    who: maya.name,
    task: 'Image to video',
    model: 'seedance-pro-i2v-fast',
    status: 'waiting',
    cost: '~$0.45',
    prompt:
      'Slow push-in, leaves drifting across the frame, breath in the cold air',
    step: 'Step 2 of 2',
    chain: 'a7d3',
    request: {
      model: 'seedance-pro-i2v-fast',
      endpoint: '/api/v1/seedance-pro-i2v-fast',
      body: {
        prompt:
          'Slow push-in, leaves drifting across the frame, breath in the cold air',
        image_url: '(the result of step 1)',
        duration: 5,
      },
    },
    inputs: [{ label: 'Image', link: 'The result of step 1' }],
    estimate: '$0.4500',
    submitted: '14:29:04',
  },
  delivering: {
    id: 'job_4c8f10',
    when: '3m ago',
    at: '14:27',
    who: 'Jeremy',
    task: 'Video edit',
    model: 'wan2.7-video-edit',
    status: 'delivering',
    cost: '$1.35',
    prompt: 'Change the sky to a deep sunset, keep everything else the same',
    inputs: [
      {
        label: 'Video',
        link: 'cdn.discordapp.com/attachments/1180/2210/harbour.mp4',
      },
    ],
    estimate: '$1.3500',
    submitted: '14:26:40',
  },
  confirm: {
    id: 'job_4c8a77',
    when: '6m ago',
    at: '14:24',
    who: sam.name,
    task: 'Text to video',
    model: 'wan2.2-5b-fast-t2v',
    status: 'confirm',
    cost: '~$0.90',
    prompt:
      'A paper boat drifting down a rain gutter, macro shot, shallow focus',
    inputs: [],
    estimate: '$0.9000',
    submitted: '14:24:11',
  },
  fetching: {
    id: 'job_4c8a02',
    when: '9m ago',
    at: '14:21',
    who: sam.name,
    task: 'Image edit',
    model: 'flux-2-klein-4b-turbo-edit',
    status: 'fetching',
    cost: '$0.01',
    prompt: 'Remove the person standing in the background',
    inputs: [
      {
        label: 'Image',
        link: 'cdn.discordapp.com/attachments/1180/2198/market.jpg',
      },
    ],
    estimate: '$0.0078',
    submitted: '14:21:30',
  },
  done: {
    id: 'job_4c7d3b',
    when: '14m ago',
    at: '14:16',
    who: lee.name,
    task: 'Text to image',
    model: 'z-image-turbo',
    status: 'done',
    cost: '$0.01',
    prompt: 'A lighthouse on a cliff in a storm, oil painting, dramatic clouds',
    result: result('9f2b61c0'),
    inputs: [],
    estimate: '$0.0070',
    submitted: '14:16:02',
  },
  failed: {
    id: 'job_4c7a90',
    when: '26m ago',
    at: '14:04',
    who: lee.name,
    task: 'Image to video',
    model: 'seedance-pro-i2v-fast',
    status: 'failed',
    cost: '$0.00',
    prompt: 'The dog runs toward the camera and jumps, golden hour',
    error: 'MuAPI couldn’t fetch the input image.',
    errorFull:
      'The job stopped before it started and nothing was charged. The link has to be public. Ask for the file as an attachment in Discord instead.',
    errorCode: '422 · image_url could not be fetched',
    inputs: [
      {
        label: 'Image',
        link: 'photos.example.invalid/albums/park/IMG_2204.jpg',
      },
    ],
    request: {
      model: 'seedance-pro-i2v-fast',
      endpoint: '/api/v1/seedance-pro-i2v-fast',
      body: {
        prompt: 'The dog runs toward the camera and jumps, golden hour',
        image_url: 'https://photos.example.invalid/albums/park/IMG_2204.jpg',
        duration: 5,
      },
    },
    estimate: '$0.4500',
    submitted: '14:04:19',
    finished: '14:04:23',
  },
  cancelled: {
    id: 'job_4c6e14',
    when: '41m ago',
    at: '13:49',
    who: 'Jeremy',
    task: 'Text to video',
    model: 'wan2.2-5b-fast-t2v',
    status: 'cancelled',
    cost: '$0.00',
    prompt: 'Timelapse of clouds rolling over a mountain ridge',
    note: 'Cancelled by Jeremy from this page.',
    inputs: [],
    estimate: '$0.8000',
    submitted: '13:49:50',
  },
  expired: {
    id: 'job_4c5b02',
    when: '1h ago',
    at: '13:12',
    who: sam.name,
    task: 'Image to video',
    model: 'seedance-pro-i2v-fast',
    status: 'expired',
    cost: '$0.00',
    prompt: 'Make the candle flame flicker and the shadows move slowly',
    note: 'Nobody said yes within 30 minutes, so the job never started.',
    inputs: [
      {
        label: 'Image',
        link: 'cdn.discordapp.com/attachments/1180/2150/candle.png',
      },
    ],
    estimate: '$0.9000',
    submitted: '13:12:08',
  },
  done2: {
    id: 'job_4c4a8e',
    when: '2h ago',
    at: '12:38',
    who: maya.name,
    task: 'Image edit',
    model: 'flux-2-klein-4b-turbo-edit',
    status: 'done',
    cost: '$0.01',
    prompt: 'Make the background a plain white studio sweep',
    result: result('3c80de71'),
    inputs: [
      {
        label: 'Image',
        link: 'cdn.discordapp.com/attachments/1180/2101/portrait.jpg',
      },
    ],
    estimate: '$0.0078',
    submitted: '12:38:44',
  },
  done3: {
    id: 'job_4c3f21',
    when: '3h ago',
    at: '11:52',
    who: 'Jeremy',
    task: 'Text to image',
    model: 'z-image-turbo',
    status: 'done',
    cost: '$0.01',
    prompt: 'Isometric cutaway of a tiny library inside a hollow tree',
    result: result('b7a5290e'),
    inputs: [],
    estimate: '$0.0070',
    submitted: '11:52:31',
  },
  done4: {
    id: 'job_4c2b17',
    when: '5h ago',
    at: '09:47',
    who: sam.name,
    task: 'Text to image',
    model: 'z-image-turbo',
    status: 'done',
    cost: '$0.01',
    prompt: 'A cat wearing a tiny astronaut helmet, studio lighting',
    result: result('e41c8f93'),
    inputs: [],
    estimate: '$0.0070',
    submitted: '09:47:12',
  },
}

// The chain behind two of the rows: its steps in order, as they stand now.
export const chainSteps = [
  {
    n: 1,
    task: 'Text to image',
    model: 'z-image-turbo',
    status: 'running',
    cost: '$0.01',
    note: 'Started 14:29:04',
  },
  {
    n: 2,
    task: 'Image to video',
    model: 'seedance-pro-i2v-fast',
    status: 'waiting',
    cost: '~$0.45',
    note: 'Starts when step 1 is done',
  },
]

const j = jobs

// The full page: one of every status, newest first.
export const jobsFull = [
  j.runningT2i,
  j.waitingI2v,
  j.delivering,
  j.confirm,
  j.fetching,
  j.done,
  j.failed,
  j.cancelled,
  j.expired,
  j.done2,
  j.done3,
  j.done4,
]

export const jobsOverview = [j.runningT2i, j.confirm, j.done, j.failed]

// Two rows that can still be cancelled, for the confirm dialog's backdrop.
export const jobsCancel = [
  {
    ...j.failed,
    status: 'running',
    cost: '$0.45',
    prompt: j.failed.prompt,
    error: undefined,
    result: undefined,
  },
  j.fetching,
]

export const jobsChain = [j.runningT2i, j.waitingI2v]

// ── Frames ────────────────────────────────────────────────────────────────
// Each frame is a section of the page, drawn at both widths. `parts` are the
// panels it shows, in order; `state` picks the variant. Ids are stable.
const status = (state, opts) => ({ part: 'status', state, ...opts })
const access = state => ({ part: 'access', state })
const limits = state => ({ part: 'limits', state })
const models = state => ({ part: 'models', state })
const spendPart = state => ({ part: 'spend', state })
const jobsPart = (state, opts) => ({ part: 'jobs', state, ...opts })

export const frames = [
  {
    key: 'overview',
    label: 'Whole page',
    caption:
      'Generation is on, three people are on the list, nobody is at a cap, and the newest jobs show first.',
    nav: true,
    parts: [
      status('on'),
      access('three'),
      limits('saved'),
      models('normal'),
      spendPart('normal'),
      jobsPart('overview'),
    ],
  },

  // Status
  {
    key: 'status-on',
    label: 'Status · on',
    caption:
      'The switch is on, the balance is read from MuAPI and one count shows jobs in flight against the overall limit. Production: no sandbox note.',
    parts: [status('on')],
  },
  {
    key: 'status-off',
    label: 'Status · off',
    caption:
      'The switch is off. The bot refuses every request; jobs already running still finish.',
    parts: [status('off')],
  },
  {
    key: 'status-balance-unavailable',
    label: 'Status · balance unavailable',
    caption: 'MuAPI didn’t answer, so the balance is blank and says why.',
    parts: [status('balance-unavailable')],
  },
  {
    key: 'status-sandbox',
    label: 'Status · sandbox key',
    caption:
      'Outside production the page says results are mock and nothing is charged. It never appears in production.',
    parts: [status('on', { sandbox: true, balance: '$100.00' })],
  },

  // Access
  {
    key: 'access-owner-only',
    label: 'Access · only the owner',
    caption:
      'Owners come from the server’s configuration and can’t be removed here.',
    parts: [access('owner-only')],
  },
  {
    key: 'access-three-people',
    label: 'Access · three people',
    caption: 'Remove is one click, with no confirm; a toast says who.',
    parts: [access('three')],
  },
  {
    key: 'access-picker-open',
    label: 'Access · picker open',
    caption:
      'Adding means picking a guild member by name. The search found four; Sam is already on the list.',
    parts: [access('picker')],
  },
  {
    key: 'access-already-listed',
    label: 'Access · member already on the list',
    caption: 'A member who is already listed can’t be picked twice.',
    parts: [access('listed')],
  },

  // Limits
  {
    key: 'limits-saved',
    label: 'Limits · saved',
    caption: 'The defaults, saved. Save is off until something changes.',
    parts: [limits('saved')],
  },
  {
    key: 'limits-unsaved',
    label: 'Limits · unsaved',
    caption: 'Two fields changed; the status line says so and Save turns on.',
    parts: [limits('unsaved')],
  },
  {
    key: 'limits-saving',
    label: 'Limits · saving',
    caption: 'Fields lock while the save is in flight.',
    parts: [limits('saving')],
  },
  {
    key: 'limits-just-saved',
    label: 'Limits · saved just now',
    caption: 'The status line goes green and names the time.',
    parts: [limits('just-saved')],
  },
  {
    key: 'limits-error',
    label: 'Limits · validation error',
    caption:
      'Each bad field says what a good value looks like. Nothing is saved.',
    parts: [limits('error')],
  },

  // Default models
  {
    key: 'models-normal',
    label: 'Default models · normal',
    caption: 'One picker per task, each showing the model and its price.',
    parts: [models('normal')],
  },
  {
    key: 'models-picker-open',
    label: 'Default models · picker open',
    caption: 'Text to video is open, with the cheapest catalog models first.',
    parts: [models('open')],
  },
  {
    key: 'models-missing',
    label: 'Default models · saved model left the catalog',
    caption:
      'The saved text-to-video default is gone from MuAPI’s catalog. The row warns and offers a way to pick another.',
    parts: [models('missing')],
  },

  // Spend
  {
    key: 'spend-nobody',
    label: 'Spend · nobody has spent',
    caption: 'Every cap is still full.',
    parts: [spendPart('nobody')],
  },
  {
    key: 'spend-near-cap',
    label: 'Spend · one person near the cap',
    caption: 'The bar goes amber past 80% of the cap.',
    parts: [spendPart('near')],
  },
  {
    key: 'spend-at-cap',
    label: 'Spend · one person at the cap',
    caption: 'The bar goes red at the cap, with when the next job can start.',
    parts: [spendPart('at-cap')],
  },

  // Jobs
  {
    key: 'jobs-full',
    label: 'Jobs · a full page',
    caption:
      'Twelve of 47 jobs, newest first, with every status badge. Load more fetches the next page.',
    parts: [jobsPart('full')],
  },
  {
    key: 'jobs-chain',
    label: 'Jobs · a chain of two steps',
    caption:
      'A chain is one row per step. Opening either shows both steps in order, here with step 2 waiting on step 1.',
    parts: [jobsPart('chain')],
  },
  {
    key: 'jobs-failed-open',
    label: 'Jobs · a failed row opened',
    caption:
      'The inputs, the request that was sent and the full error, with the machine code after it.',
    parts: [jobsPart('failed')],
  },
  {
    key: 'jobs-filter-open',
    label: 'Jobs · status filter open',
    caption: 'Every status with how many jobs have it.',
    parts: [jobsPart('filter')],
  },
  {
    key: 'jobs-filtered-empty',
    label: 'Jobs · filters hide everything',
    caption:
      'Jobs exist but none match. This is a different line from the empty page, and it offers Clear filters.',
    parts: [jobsPart('filtered')],
  },
  {
    key: 'jobs-empty',
    label: 'Jobs · empty',
    caption: 'No job has ever run.',
    parts: [jobsPart('empty')],
  },
  {
    key: 'jobs-loading',
    label: 'Jobs · loading',
    caption: 'Rows in the shape of the table while the first page loads.',
    parts: [jobsPart('loading')],
  },
  {
    key: 'jobs-load-error',
    label: 'Jobs · load failed',
    caption:
      'Says what broke and what to do; the rest of the page still works.',
    parts: [jobsPart('error')],
  },
  {
    key: 'jobs-cancel-confirm',
    label: 'Jobs · cancel confirm',
    caption:
      'Running, waiting and fetching rows have Cancel. The dialog names the job and what stops.',
    height: { desktop: 560, mobile: 760 },
    parts: [jobsPart('cancel')],
  },
  {
    key: 'jobs-cancel-chain',
    label: 'Jobs · cancel a chain step',
    caption:
      'Cancelling a step that has a step waiting on it says the next step stops too.',
    height: { desktop: 560, mobile: 760 },
    parts: [jobsPart('cancel-chain')],
  },

  {
    key: 'toasts',
    label: 'Toasts',
    caption: 'Each action that happens at once says what happened.',
    parts: [{ part: 'toasts' }],
  },
]

export const toasts = [
  { tone: 'ok', title: 'Generation turned on' },
  { tone: 'ok', title: 'Generation turned off' },
  { tone: 'ok', title: 'Access granted to Sasha Reyes' },
  { tone: 'ok', title: 'Removed Sam K’s access' },
  { tone: 'ok', title: 'Limits saved' },
  { tone: 'ok', title: 'Default saved' },
  { tone: 'ok', title: 'Job cancelled' },
]

export const jump = frames.map(f => [f.label, f.key])
