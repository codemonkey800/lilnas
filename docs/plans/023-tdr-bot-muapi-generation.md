---
nexus-plan: 2
title: 'tdr-bot: image and video generation and editing through MuAPI'
branch: feat/tdr-bot-muapi-generation
base: main
setup:
  - pnpm install --frozen-lockfile
checks:
  - pnpm --filter @lilnas/utils build && pnpm --filter @lilnas/ui build && pnpm --filter @lilnas/media build && pnpm --filter @lilnas/tdr-bot lint && pnpm --filter @lilnas/tdr-bot type-check
  - pnpm --filter @lilnas/utils build && pnpm --filter @lilnas/ui build && pnpm --filter @lilnas/media build && NODE_OPTIONS='--experimental-vm-modules --no-warnings=ExperimentalWarning' pnpm --filter @lilnas/tdr-bot exec jest --maxWorkers=2 src/generation src/llm src/messages src/api src/app src/components src/commands/__tests__
  - pnpm lilnas secrets verify
  - pnpm mockups:lint
parallel: 3
model: frontier
review: per-phase
review-model: strong
commit-style: 'conventional, scope required, e.g. feat(tdr-bot): …, test(tdr-bot): …, docs(tdr-bot): …'
---

# tdr-bot: image and video generation and editing through MuAPI

## Goal
tdr-bot can chat, do math, manage the media library and set reminders, but it cannot make or
edit an image or a video, and it drops every attachment before the LLM sees the message. This
plan adds a `generation` skill that calls the MuAPI cloud API (muapi.ai) directly, so a person
in Discord can write "generate an image of a fox in snow", "animate this" with a picture
attached, or "replace the person in <Instagram link> with the person I pasted using happy wan
prime video edit", and get the result posted back in the channel.

MuAPI is paid and some models bill per second of video (a 30 s clip at 720p on
`happywan-prime-video-edit` costs $4.50), so the spending guard ships in the same push as the
first paid path: an allowlist of Discord users, a cost estimate before every job, a yes/no
question above $0.25, a $10 per-user cap per 24 hours and limits on jobs in flight.

How it works after the change:

```mermaid
flowchart TD
  msg["Discord message<br/>text, attachments, links, reply"] --> skill["generation skill<br/>plan, resolve model, read its schema, fill inputs"]
  skill --> guard{"spending guard<br/>allowlist, estimate, caps"}
  guard -->|"refused"| refuse["reply with the reason"]
  guard -->|"0.25 USD or more"| ask["reply with the estimate<br/>wait for a yes"]
  ask -->|"yes"| send
  guard -->|"under 0.25 USD"| send["submit to MuAPI<br/>save a job row, reply at once"]
  send --> poller["one poller for every job<br/>backs off by job age, survives restarts"]
  poller --> deliver["copy the result to S3<br/>post it in the channel<br/>write it into the thread history"]
```

A graph turn holds a per-channel lock and LLM calls time out after 30 to 45 s, so the skill
never waits for a result. It saves a job, replies, and a background poller delivers later with
its own channel message. The result is also written into the channel's thread history, which is
what makes "now make it darker" work.

Observable outcome when done:

- "what image models are available?" and "what muapi video edit models are there?" are answered
  from the live catalog, with prices, without spending anything.
- A model named loosely ("happy wan prime video edit") resolves to the catalog model; an
  ambiguous name gets a "which one?" question.
- Text to image and text to video; image edit, image to video and video edit from attached
  files, pasted image or video links, attachments on the replied-to message, links to video
  pages (through the existing download service) and earlier results.
- A model that cannot take what was supplied says so and offers the nearest ones that can
  (`happywan-prime-video-edit` has no reference-image input; `happy-horse-1.1-video-edit` and
  `wan2.7-video-edit` do).
- Results arrive as a Discord attachment, or as a public `storage.lilnas.io/generations/…` link
  when the file is too large. Every result is also kept on S3 for 30 days.
- A request that needs two steps (generate an image, then animate it) runs as one chain.
- An admin page at `tdr.lilnas.io/generation` shows the allowlist, limits, default models,
  spend and job history, and can cancel a job.
- Nobody outside the allowlist can spend; a job that would cost $0.25 or more never starts
  without a yes; a restart of the bot loses no job.

Four human checkpoints: the go-ahead for the key, bucket and a paid probe (H1), the admin page
mockup (H2), and a go/no-go before each of the two pushes to `main` (H3, H4).

## Decisions
From the design session, unless marked "(planner)".

- **MuAPI directly.** ComfyUI, `gpu-comfy` and the GPU box are out of scope. No node graphs.
- **MuAPI's own agent loop:** discover, inspect, estimate, run, poll. The model's schema is read
  every time and the run posts to the `endpoint` field that schema returns.
- **Polling only, no webhooks.** One poller for all jobs: every 3 s for the first 30 s of a job,
  every 10 s up to 5 minutes, then every 30 s. A 429 means wait (honour `Retry-After`, else
  double the interval); a refused poll never fails a job. In-flight jobs resume after a restart.
- **Background jobs** in a `generation_jobs` table; the skill replies at once and the poller
  delivers.
- **Delivery like `/download`:** Discord attachment first, a public link on Discord error 40005.
  Every result is copied to a new public-read bucket, `generations`, under an unguessable key.
- **Inputs are passed as links.** Discord attachment links and pasted links go straight to
  MuAPI. The bot never fetches a URL taken from user text. If MuAPI cannot fetch a link the job
  fails uncharged and the bot asks for the file as an attachment.
- **Video page links go through the download service** (`packages/utils/src/download/client.ts`),
  which stores the file in the public `videos` bucket.
- **Capability check** from the model's input fields, with alternatives offered.
- **Spending guard with the first paid path:** allowlist (Jeremy only at first); always
  estimate; under $0.25 runs, otherwise ask; $10 per user per 24 h; caps on jobs in flight.
- **No model named:** a cheap default per task type, kept in settings.
- **Dev and tests use a sandbox key;** the real key lives in tdr-bot's encrypted env file.
- **Ruled out:** ComfyUI, webhooks, re-hosting inputs on S3, fetching pasted URLs, MuAPI's MCP
  server (the guard and the S3 copy must sit between the model and the spend).
- **(planner) Two steps of LLM, the rest in code.** One structured "plan" call reads the
  message, one "fill" call writes the model's non-media fields. Model resolution, media URLs,
  validation, pricing and every Discord string are code. Ruled out: a free tool loop, which is
  harder to test and lets the model touch URLs and spend.
- **(planner) New model role `generation`,** default `gpt-6.1-sol` (the strongest model in the
  catalog), editable on the settings page. Reusing `reasoning` would tie it to the router.
- **(planner) Video length is read by the bot.** Checked on 2026-12-12: `estimate-cost` does not
  read a video's length from its link (it prices 5 s), but it accepts a `duration` in the
  estimate body ($4.50 for 30 s at 720p). The bot reads the MP4/MOV header with range requests,
  only from Discord's CDN hosts and our own storage. A length it cannot read is priced at 60 s
  and always asks.
- **(planner) Separate key variables.** Production reads `MUAPI_API_KEY`; everything else reads
  `MUAPI_SANDBOX_API_KEY`, so a dev bot cannot spend by falling through to production's key.
- **(planner) Confirmations live on the job row** (30 minutes). The 5-minute follow-up only
  routes the "yes"; a later "yes, run it" still finds the job.
- **(planner) Cap window is a rolling 24 hours,** not a calendar day; a job counts at its
  estimate from submit, and failed, cancelled and expired jobs do not count.
- **(planner) Defaults:** 2 jobs in flight per user, 4 overall; results kept 30 days; default
  models `z-image-turbo`, `flux-2-klein-4b-turbo-edit`, `wan2.2-5b-fast-t2v`,
  `seedance-pro-i2v-fast`, `wan2.7-video-edit` (all in the catalog on 2026-12-12).
- **(planner) Two pushes,** each after a human go/no-go, pushed by a task agent as in plan 022:
  text generation with the guard first, then inputs, video, chains and the admin page.
- **(planner) H1 lets task agents do the key and bucket steps** (copy the key from the GPU box
  into the encrypted env file, create a sandbox key, create the bucket on production storage).
  Request changes on H1 to do them by hand instead.
- **Out of scope:** audio, 3D, lipsync, LoRA and text models in the MuAPI catalog; MuAPI's
  prebuilt recipes; Prometheus metrics and a Grafana panel for generation; a `generations`
  bucket on the dev MinIO.

## Context
- pnpm + Turbo monorepo. This plan's code is in `apps/tdr-bot` (`@lilnas/tdr-bot`): a NestJS 12
  backend (wired in `apps/tdr-bot/src/app.module.ts`, API on :8081) and a Next.js 16 admin UI
  (`apps/tdr-bot/src/app/`, :8080) in one package; Postgres through drizzle
  (`apps/tdr-bot/src/db/schema.ts`, migrations in `apps/tdr-bot/drizzle/`).
- Commands, from the repo root. This host is the production server: jest always with
  `--maxWorkers=2`, only your own paths, never the unscoped suite.
  - `pnpm --filter @lilnas/tdr-bot lint` (`… lint:fix` fixes) and `… type-check`
  - `NODE_OPTIONS='--experimental-vm-modules --no-warnings=ExperimentalWarning' pnpm --filter @lilnas/tdr-bot exec jest --maxWorkers=2 <paths>`;
    read the `Tests:` line
  - once per fresh worktree, because workspace packages export from `dist/`:
    `pnpm --filter @lilnas/utils build && pnpm --filter @lilnas/ui build && pnpm --filter @lilnas/media build`
- Tests sit in `__tests__/` beside the source (`*.test.ts`; `*.spec.tsx` for components).
  Build the class under test by hand with fakes
  (`apps/tdr-bot/src/llm/skills/math/__tests__/skill.test.ts`), script LLM calls with
  `FakeLlmClient` (`apps/tdr-bot/src/llm/testing/fake-llm-client.ts`), fake drizzle as
  `apps/tdr-bot/src/reminders/__tests__/reminder.repository.test.ts` does. Unit tests touch no
  network, Discord, Postgres or MinIO; `*.live.test.ts` is excluded from the normal run.
- Style: `src/…` import alias, no semicolons, single quotes, no `any`, pino-style
  `logger.log({ obj }, 'msg')`, `dedent` for prompts, zod for outside data, `cns()` for class
  names, UI components from `@lilnas/ui` only.
- Feature code goes in `apps/tdr-bot/src/generation/`, the skill in
  `apps/tdr-bot/src/llm/skills/generation/`, shared types in
  `apps/tdr-bot/src/generation/generation.types.ts`. LLM calls go through `LlmClient`
  (`apps/tdr-bot/src/llm/client/llm-client.ts`) with role `generation`; structured-output
  schemas make every property required and `.nullable()`. Follow-ups use
  `SkillOutput.followUp` (5-minute TTL), never LangGraph `interrupt()`.
- MuAPI is `https://api.muapi.ai` (guide: `https://muapi.ai/SKILL.md`). Catalog, model schema
  and `estimate-cost` need no key; submit, result, upload and balance need `x-api-key`.
- Keys: production reads `MUAPI_API_KEY` from `apps/tdr-bot/.env.prod` (dotenvx-encrypted).
  Everything else reads `MUAPI_SANDBOX_API_KEY`, kept in
  `/home/jeremy/lilnas/apps/tdr-bot/.env.dev` (the main checkout, gitignored, not in your
  worktree). Read a key into a shell variable; never print, log or commit one.
- **Always:** format and lint what you write; build Discord text and every URL in code, not from
  model output; keep money as USD numbers; remove temp files and containers you created.
- **Ask first** (raise `plan-impact`): a new dependency; a change to
  `apps/tdr-bot/src/db/schema.ts`, `apps/tdr-bot/drizzle/` or a type in `generation.types.ts`
  outside the task that owns it; a file outside your `files`; CI or deploy config.
- **Never:** call a paid MuAPI endpoint with the real key unless your task says so; fetch a URL
  taken from user text (only MuAPI, links MuAPI returns, Discord's CDN hosts and our own storage
  are fetched); push to `main` or run `docker compose` against the `lilnas` project unless your
  task says so; delete or weaken a failing test; edit a generated mockup `*.html` by hand; use
  ComfyUI, webhooks or MuAPI's MCP server.

## Done means
The behaviour the task describes is implemented and each case the body lists under tests has a
test in the package's style; the checks pass; no `any` and no new eslint-disable; unit tests
make no network, Discord, database or MinIO call; no key or secret value appears in the diff or
in the task's notes; a task that changes `apps/tdr-bot/src/db/schema.ts` commits the migration
`drizzle-kit generate` wrote, and `pnpm --filter @lilnas/tdr-bot db:generate` afterwards reports
no schema changes; text sent to Discord and URLs sent to MuAPI are built in code. A task with
`files: []` commits nothing and reports what it observed, with failures under `defects:`.

## Planner notes
Research on 2026-12-12, so a cleared context does not lose it.

- **Checks were run in a clean worktree at `main` a82f7012:** lint, type-check and the jest
  check (60 suites, 698 tests) exit 0; `secrets verify` and `mockups:lint` exit 0;
  `db:generate` works without a database ("No schema changes").
- **MuAPI, verified without a key:** `GET /api/v1/models` returns `{ models, total, currency }`,
  921 models, about 710 KB. A model has `name, description, category, family, cost,
  dynamic_pricing, endpoint, input_fields, required_fields, is_enabled, is_coming_soon`.
  `GET /api/v1/models/{name}` adds `input_schema.schemas.input_data.{properties, required}`;
  properties carry `description`, `examples`, `enum`, `default`, `maxItems`, a `field` hint
  (`video`, `images_list`) and non-standard `"type":"int"` with `minValue`/`maxValue`.
  `POST …/estimate-cost` returns `{ model, cost, original_cost, currency, dynamic_pricing,
  cost_strategy }` and fails with `COST_CALC_FAILED` when a field the price depends on is
  missing (`flux-schnell` without `num_images`), so estimate bodies need schema defaults.
  Unknown model: 404 `{"detail":{"error":{"code":"MODEL_NOT_FOUND",…}}}`.
- **Estimate and video length:** `happywan-prime-video-edit` prices 5 s whatever the link;
  `duration: 30` in the body gives $4.50; `duration: 7.4` gives $1.05 (rounded down, so the bot
  rounds up). `wan2.7-video-edit` has a real `duration` input (max 10) at $0.13/s.
  `happy-horse-1.1-video-edit` is flat: $0.70 at 720p, $0.90 at 1080p.
- **Sandbox keys need an existing key:** `POST /api/v1/keys` without credentials is 403, and the
  body needs a `name`. T4 creates one with the real key.
- **From MuAPI's docs, not called:** submit returns `{ request_id, status }`; the result is
  `{ id, status, outputs[], error, urls.get, created_at, has_nsfw_contents }`; statuses
  queued, pending, processing, completed, failed, cancelled; failed jobs are not charged.
- **Storage:** production buckets are `build, equations, files, images, videos`. `videos` and
  `equations` expire objects after 1 day and allow anonymous `s3:GetObject` only. tdr-bot's key
  (`lilnas-tdr-bot`, a service account under user `jeremy`) can only read `videos`, so T5 has to
  widen it. The dev bot uses production storage (`MINIO_HOST=storage`).
- **Download service:** a finished video job has `media.downloadUrls`
  (`https://storage.lilnas.io/videos/<key>`), always H.264/AAC, and no duration field.
  Instagram is only mentioned in comments; T16 tests it.
- **Dev Discord token works** (`GET /users/@me` returned 200 on 2026-12-12), so no new token is
  needed. `apps/tdr-bot/.env.dev` points `DOWNLOAD_API_URL` at the download dev container,
  which is usually stopped; the trial tasks remove those two lines from their copy.
- **Found, not fixed here:** `apps/tdr-bot/scripts/dev-container.sh` compares the Discord token
  with the value in `.env.prod`, which is now encrypted, so that guard only catches an unset
  variable.
- **Residual risk:** the bot records the estimate as the charge. The admin page shows MuAPI's
  balance so drift is visible; nothing reconciles them.
- **Follow-ups not in this run:** Prometheus counters and a Grafana panel; the `generations`
  bucket in `infra/init-minio.sh` for the dev MinIO; audio and lipsync models.

### C8: push 2 carries `packages/utils`, so it redeploys 12 services (2026-12-24; newest, read first)
- State when written: every task but T34 is done; H4 is approved. T34's first attempt
  stopped before pushing (nothing changed in production, dev bot and trial checkout
  untouched) and opened a `task_blocked` checkpoint (`a7613270-…`). Run branch tip
  afe5b665; `origin/main` and the newest successful push run are both ec74c69f (push 1
  plus later main merges), so CI's base is `origin/main`.
- C8 (from T34): R13 (ba14f120, review finding F32) fixed the header problem in
  `packages/utils/src/download/client.ts` (`withDiscordIdentity`, plus tests in
  `client.spec.ts`), as its finding suggested. T34's old preconditions ("only
  `apps/tdr-bot/**` and `docs/**`", "only the tdr-bot image") could not hold. I ran
  `pnpm lilnas ci detect --base origin/main --head HEAD --json` myself: 10 images
  (auth, dashcam, dev-dashboard, download, equations, icloud-backup, me-token-tracker,
  portal, tdr-bot, theater), 12 services in `pull`, `full`/`baseImages`/`decrypt`
  false, 13 packages checked (tdr-code is checked, never deployed).
- The owner decided, in this chat on 2026-12-24 (a question with two options): push
  as is, 12 services. He was told it restarts auth, download, theater and
  icloud-backup now and that the other services can only be rolled back by a revert.
  The option he declined (my recommendation): a task moving the fix into
  `apps/tdr-bot` and restoring `packages/utils` to main. Only tdr-bot calls
  `withDiscordIdentity` (`DownloadClientFactory.forDiscord` and
  `download-command.service.ts`), so that would have lost nothing.
- Resolved `planned` with T34: body rewritten (allowed paths, the exact 10 and 12, a
  `@lilnas/utils` test/lint/type-check precheck, CI-base check, a baseline of revision
  labels and address status codes, per-service checks after the deploy, partial-deploy
  handling, wider rollback text). No task added. `nexus_plan_check` ok (69 tasks, old
  skill-path warnings only).
- Facts measured on 2026-12-24 for judging T34's report:
  - Before the push tdr-bot runs revision ec74c69f, the other eleven 40c22157 (a full
    deploy on 2026-12-22), all restart count 0. Health checks exist only on auth,
    auth-frontend, dev-dashboard, icloud-backup, icloud-backup-frontend.
  - Unauthenticated status codes: auth 307, dashcam 200, dev 302, download 302,
    equations 404, icloud-backup 302, portal 302 (`portal.lilnas.io`),
    tdr `/generation` 302, theater 200. The 404 on equations is normal.
  - A red check or build holds back only its own image (`docs/deploy.md`, "Partial
    deploys"); the run is then red and is not a base, so the next push redeploys
    everything since ec74c69f. T34 reports a held-back image and does not re-run.
  - Rollback: `LILNAS_TAG=ec74c69f…` exists only for tdr-bot (that run built one
    image); the other apps' last tag is 40c22157 if the registry cleanup has kept it.
- If T34 reports another app held back by a red check that has nothing to do with this
  diff (a flaky suite in `apps/download`, say): the owner's choices are
  `gh run rerun <id> --failed` or a dispatch (`docs/deploy.md`, "Manual deploys"); T34
  was told to do neither.
- H4's card still says "deploys tdr-bot again" and "the bot is away for about a
  minute"; an approved card's text cannot be changed. The owner's later answer here
  supersedes it.
- Phase 5's review runs after T34, so it reads the pushed code.
- C9 is the same request again: the first `task_blocked` checkpoint was answered with
  retry (not by me) at 09:14 on 2026-12-24, two minutes before the new body was on
  disk, so attempt 2 ran the old body, stopped at the same gate and raised C9 with a
  second checkpoint (`80f4d3b4-…`). Resolved `planned` with T34, no further edit
  beyond a note that a missing `tdr-dev` container is fine (attempt 2 found none).
  Lesson: when a blocked task's body needs a rewrite, `pause` the run first; a retry
  from the run page reads whatever body is on disk at that moment.
- Left at 09:25 on 2026-12-24: I answered the second checkpoint with retry (the owner
  had chosen the push and had already retried once himself). T34's third attempt read
  the new body, removed the trial checkout and pushed e1defee4 to `main`; CI run
  51633047705 was in progress, the run `running`, no change request or checkpoint
  open. Next, not mine: T34's report (the per-service table), then phase 5's review
  and the final report. The summary of C8 and C9 was given in this chat.
- Open threads with the owner: none waiting for an answer. One thing he has not
  confirmed in words: I answered the second checkpoint with retry myself, reading his
  "push as is" answer plus the H4 approval as the go-ahead; I told him so in the
  summary. He was also told that re-running failed CI jobs or dispatching a deploy is
  his to do if an app is held back.
- The plan doc and tasks file were uncommitted in the run worktree when I left (the
  runner commits them itself). The pushed commit e1defee4 holds the notes up to C9 but
  not the rewritten T34 body: the runner gives a task its body from the file on disk,
  which is why the third attempt followed it though its own worktree copy was old.
- Ruled out for C8, and why:
  - Deciding the scope myself: restarting twelve production services goes beyond what
    H4's card told the owner, and a code change after the push-2 report goes beyond
    what he had read, so either way it was his call. I asked with the question tool.
  - An H task for the choice with a conditional fix task behind it: the run was
    already waiting on him at T34's checkpoint, and a task that does nothing on one
    branch is clumsy.
  - Letting T34 re-run failed jobs (`gh run rerun --failed`) on its own: judging a
    flake against a real failure in another app is not a call for the push task.
  - A blocking pre-check for downloads or backups in flight: the owner accepted that
    they are cut, and I know no read-only way to list them.
  - Running the other apps' suites on this host before the push: CI does that on
    GitHub's runners, and the full `apps/download` suite has nearly run this host out
    of memory before.
- If the fix must later move out of `packages/utils` after all (the declined option),
  the facts are: `withDiscordIdentity` has two callers,
  `apps/tdr-bot/src/commands/download-command.service.ts` and
  `DownloadClientFactory.forDiscord` in
  `apps/tdr-bot/src/media-operations/request-handling/download-client.factory.ts`
  (used by the movie, tv and wrong-pick strategies and by the prepare service's
  `identityOf`). R13's tests in
  `apps/tdr-bot/src/generation/prepare/__tests__/generation-prepare.service.test.ts`
  go through the real factory and `new Headers`, so they would keep proving it. The
  factory's own test is under `src/media-operations`, which the plan's jest check does
  not run. After the push this would be a separate change on `main`, not part of this
  run, and it would again rebuild the 10 images.
- If T34 comes back failed or partial:
  - A held-back app other than tdr-bot is expected to be reported as a defect, not
    fixed. With `review-gate: auto` the runner may then write an R task for it; an R
    task cannot fix another app's red check from this plan's files, so skip that R
    task or dismiss it with the owner's word and leave the re-run to him.
  - A service down or unhealthy after the deploy is the owner's to roll back (agents
    have no sudo): the commands are in T34's body and in the facts above.
  - T34 must never push twice. If it has to run again after the push went out, first
    rewrite its body to verify only (`origin/main` is already e1defee4 or later), then
    retry; the old body's "ancestor" check would pass and it would push the plan-log
    commits, which is harmless (docs only, no image) but pointless.
- Runner behaviour seen today: a `task_blocked` checkpoint offers retry and skip, and
  a retry from the run page does not wait for an open change request from the same
  task; resolving the change request does not close the checkpoint; a change request
  still `queued` (not yet delivered to this chat) can be resolved by id.

### C7: the flaky poller chain test (2026-12-23 night)
- C7 (from R19): `generation-poller.chain.test.ts` "runs the steps one after the other
  to the end" sometimes ends with the last step `delivering`. It failed the jest check
  in the run worktree at 9e288153 and opened an `integration_conflict` (stage
  `run_checks`) on R13.
- Cause, checked: `tick()` in
  `apps/tdr-bot/src/generation/__tests__/helpers/chain-harness.ts` polled the rows for
  200 `setImmediate` turns after `poller.tick`, and the delivery it waits for writes
  real files under `/tmp/tdr-generations`. A node probe of only the file part (mkdir,
  stream to a file, access, rm) on this host at load average 43 took a median of 67
  turns, at most 646, and over 200 in 8 of 300 tries. The four test files that call
  `h.tick` or `delivery.deliver` (poller, delivery, prepare and skill chain tests) run
  several such deliveries per jest run.
- R17 had already fixed it in its own commit: `tick()` now polls until a 3-second
  clock deadline. R17's `files` does not list the harness; it edited it anyway. On
  R17's branch the poller and delivery chain tests passed 12 of 12 (1.1 to 1.3 s a
  run, so no test sits out the 3 s).
- Resolved `no_change`: a second task on the same lines would only conflict with R17.
  No task was added or edited.
- R17 landed as 84fcca52 (checked off in 8a1e827e) with the harness change in it;
  C7 was resolved after that. `nexus_plan_check` ok (68 tasks, 5 human; only the old
  skill-path warnings on T37, T38, T39). No change request is open. Still open when I
  left: R13's conflict checkpoint (below), R18 in its resolver, T44 `todo`.
- The summary of C7 was given in this chat on 2026-12-23, with the advice to resolve
  R13's checkpoint as `manual_resolved`.
- If R17 is skipped or lands without the harness change (check with
  `grep -n deadline` on the harness at the run branch tip), add a phase-4 task for it,
  files: the harness only, and put it in T33's `after`. A stricter fix than the clock:
  wrap `delivery.deliver` in the harness, keep the promises, and await them in `tick`.
- Second cause with the same symptom, reasoned and not reproduced, not fixed: the
  delivery's temp directory is `/tmp/tdr-generations/<job id>`, the chain tests mock
  `nanoid` to `n1, n2, …`, and jest runs two workers (plus one jest per task worktree
  during a run). One process's `rm` of the directory between another's `mkdir` and its
  write stream opening gives ENOENT, the delivery throws, and the row stays
  `delivering`. The window is a few file-system calls wide, so I left it as a
  follow-up: a per-process temp root (an env var read by the delivery service, set in
  `apps/tdr-bot/src/__tests__/setup.ts`) or job ids that include `process.pid` in the
  four mocks. If the test fails again after R17's change, this is the first suspect.
- R13's conflict checkpoint (`d0cb6701-…`) is the owner's to resolve; the fitting
  verdict is `manual_resolved` (it retries the integration and keeps R13's work), best
  once R17 is on the run branch. I did not resolve it: nobody asked me to.
- When I looked, the host's load average was 25 to 43 with four tasks' checks running.
  The bounded waits in the other generation tests (`flush` of 50 turns in
  `generation-prepare.service.test.ts`, 100 turns in `generation-prepare.chain.test.ts`)
  wait on promises only, no file I/O, so load does not stretch them.

- Open thread with the owner: I offered to resolve R13's checkpoint as
  `manual_resolved` if he says so (`nexus_run_resolve_checkpoint`, checkpoint id
  `d0cb6701-cc00-4f18-93eb-ac12c4ce2547`, run_checks stage: only `manual_resolved` and
  `skip` are offered). He had not answered when my context was cleared. The tool says
  to resolve only what the user asked, so do not do it unasked. Nothing else from the
  owner or the parent session `ede26a25-52b8-4c16-acb3-182ecc38003c` is unanswered.
- Code facts behind C7, checked at 8a1e827e, for judging a recurrence:
  - `GenerationPollerService.startDelivery` is fire-and-forget (`void
    this.delivery.deliver(...)`, tracked only in the private `deliveringNow` set), so a
    test can wait for it only by polling the rows or by wrapping `delivery.deliver`.
  - `GenerationDeliveryService` has `TEMP_ROOT = '/tmp/tdr-generations'` hard-coded and
    uses `join(TEMP_ROOT, job.id)`; `deliver` removes that directory in a `finally`.
    A thrown non-permanent error counts a `deliveryAttempts` and leaves the row
    `delivering`, which is the symptom the test showed. `localFiles` copes with a
    missing file (it asks MinIO again), so only a failed write gives the symptom.
  - `h.tick` callers: `generation-poller.chain.test.ts`,
    `generation-prepare.chain.test.ts` and
    `apps/tdr-bot/src/llm/skills/generation/__tests__/chain.test.ts`;
    `generation-delivery.chain.test.ts` awaits `delivery.deliver` itself.
    `generation-delivery.service.test.ts` asserts exact paths under
    `/tmp/tdr-generations/gen_*`, so a per-process temp root must change those too.
  - The logger is mocked silent in these tests, so a failed check's output never shows
    which cause it was; to tell them apart, run the file with the `Logger.prototype.error`
    spy removed and look for "Delivery failed".
- Ruled out for C7: a new task that rewrites `tick()` to await the delivery promises
  (R17's clock wait already holds, and the edit would hit the lines R17 had just
  changed); adding the harness to R17's `files` or naming R17 in a `planned` answer (I
  did not change R17, and it was in its merge resolver); a task for the shared temp
  directory now (rare, not reproduced, and its clean fix touches the delivery service,
  which ships in push 2); reproducing the temp-directory race by removing
  `/tmp/tdr-generations` in a loop (it would have failed the live tasks' own checks).
- How I measured, to repeat it: a throwaway node script outside the repository that
  runs mkdir, `Readable.fromWeb(new Response(...).body)` piped to a file, access and
  rm 300 times and counts `setImmediate` turns until each is done; and
  `pnpm exec jest --runInBand --silent <the two chain test files>` twelve times in
  R17's task worktree (it has node_modules and the built packages). Both scratch
  files are deleted.

### C6 and T44: a cancel during the call to MuAPI (2026-12-23)
- State when written: phase 4's tasks are done and its review (cycle 1) made seven P1 fix
  tasks in phase "R5": R13 (non-Latin-1 display names break page links), R14 (chat cancel
  for a job being fetched or a running chain), R15 (an edit with no input ran as text
  only; now asks for the media), R16 (history media reached by a reply), R17 (a page
  link in a later chain step), R18 (cancel dialog wording for chains), R19 (alternatives
  for a chain step). R15 and R16 were done, the rest running or waiting. F39 is noted.
- C6 (from R14) is review finding F17 (P2, noted since phase 2): `submit()` in
  `apps/tdr-bot/src/generation/service/generation.service.ts` writes `submitted` (or
  `failed`) with an unconditional `jobs.update`, so a cancel that lands during the call
  to MuAPI is undone and the job is polled and posted. I read the code and it is so.
- Resolved `planned` with T44 and T33. T44 (phase 4, `after` T29; files: the service
  and `service/__tests__/generation.service.test.ts` and `generation.chain.test.ts`):
  `submit` writes its result with `transition` from `submitted`; a row cancelled
  meanwhile gets only `muapiRequestId` and `submittedAt` (so the spend still counts it),
  and a failed call leaves such a row alone; `startNextStep` returns `{ kind: 'none' }`
  for a step cancelled during the call. No exported type or signature changes. T33 is
  `after` T32 and T44.
- Why the window is real: a chat turn holds the channel lock while it submits, so a
  chat "cancel that" cannot land inside its own channel's submit. It can land while the
  delivery worker starts the next step of a chain (`startNextStep`, outside any turn),
  while a fetched page-link job is continued, and from the admin page at any time.
- T44 shares `generation.service.ts` with R17 (still to run), so the two never run
  together; whichever is second starts from the other's result. R17's `files` lists
  only the service, though it will also edit the prepare service and the chain test.
  If T44 and R17 conflict in `generation.chain.test.ts`, that is why.
- Planner picks, not confirmed by the owner: doing T44 in this run instead of leaving
  F17 noted; a cancelled step whose call failed stays `cancelled` and its error text is
  not stored (a row without a request id is never in the spend, cancelled or failed);
  the reply of a chat turn whose own submit was cancelled from the admin page in that
  instant still says "on it" (the row is right; the skill was not touched because R14
  and R19 are editing it); no new T40 check, since a sandbox submit takes milliseconds
  and the window cannot be hit from Discord on purpose.
- Not checked: whether the runner's second review cycle for phase 4 reads T44's diff.
  If it does not, T44 reaches push 2 on its own tests and the checks, as T36 to T38 did
  for push 1.
- Left on 2026-12-23: `nexus_plan_check` ok (68 tasks, 5 human; only the old skill-path
  warnings on T37, T38, T39). C6 resolved; no change request is open. The summary was
  given in this chat the same day.
- T44 had not started when I left: all four slots were taken by R13, R17, R18 and R19,
  and R17 holds T44's file. The runner had already committed the tasks file with T44 in
  it. If the run sits idle with T44 still `todo` after R17 lands, `pause` then `resume`
  makes the runner read the plan again (that worked for T37 and T38).

- Code facts behind T44, checked at 56cb1674, for judging its result or a follow-up:
  - `submit(job)` is private and reached only through `trackedSubmit` (which feeds the
    shutdown wait). Callers: `startNextStep` (from the delivery worker's own
    `startNextStep`, which posts only when the result is `failed`), `submitChain`, and
    the locked paths of `request`, `confirm` and the continued page-link job.
  - `cancel(jobId, userId)` moves every row of the chain whose status is in
    `CANCELLABLE` (`awaiting_confirmation`, `preparing`, `waiting`, `submitted`) to
    `cancelled` with `jobs.transition`; `delivering` cannot be cancelled.
  - The repository has `update` (unconditional) and `transition` (compare-and-set on
    status); T44 needs no repository change. The poller lists rows due for a poll by
    status `submitted`, so a cancelled row is never polled whatever its `nextPollAt`.
  - Test files: `service/__tests__/generation.service.test.ts` (`FakeJobs`, `FakeGuard`,
    a describe "shutdown while a submit is in flight" with an `untilSent` helper that
    holds a submit open, and a describe "cancel") and `generation.chain.test.ts`
    ("confirming and cancelling a chain").
  - The live test (`apps/tdr-bot/src/generation/__tests__/generation.live.test.ts`)
    builds the service by hand; T44 changes no constructor, so it is not affected.
- Ruled out for C6: `no_change` (F17 was only noted, but R14 made the window reachable
  from chat, and the result is a paid job posted after a cancel); folding the fix into
  R17, which owns the same file (R17 is a runner-made task tied to finding F36, with a
  "Not reproduced" exit that must not cover a second change); a new `RequestResult`
  kind for "cancelled meanwhile" (the skill would have to handle it, and R14 and R19
  hold `skill.ts`); storing the error text on a cancelled row whose call failed (no
  reader needs it, and the row is outside the spend either way); putting T44 in phase 5
  (phase 5's review runs after the push, so the fix would ship unreviewed for certain;
  in phase 4 the second review cycle may read it); listing R17 in T44's `after` (a
  numbered-phase task may not name an R-phase task; the shared file keeps them apart).
- If T44 comes back failed or partial: T33 is `after` it, so phase 5 waits. Fix T44's
  body, or set T44 to `status: skipped` and take it out of T33's `after`; F17 then
  stays a noted finding and push 2 ships with the race.
- Nothing from the owner or the parent session `ede26a25-52b8-4c16-acb3-182ecc38003c`
  is unanswered. Open picks the owner has not confirmed are listed in this section, in
  "C5" (leaving `allowedDevOrigins` alone) and in "C4 and T43".

### C5: the dev admin page in a browser needs `localhost` (2026-12-23)
- State when written: phase 4's tasks are all done or landing (T26 to T31, T43, T28, T29
  done; T32 finished its work and committed its live test as 57d9660d on its own branch,
  9 of 9 live tests passing). Run branch tip 6ab8c03b. Phase 5 (T33, T40, H4, T34) pending.
- C5 (from T32): in a browser, `http://127.0.0.1:8091/generation` never loads its data.
  Next 16.4.2's dev server blocks `/_next/hmr` for that origin ("Blocked cross-origin
  request to Next.js dev resource /_next/hmr from "127.0.0.1"" in `docker logs
  lilnas-tdr-dev`), the page never hydrates and makes no `/api/` call; `/reminders` does
  the same. `http://localhost:8091/generation` works (T32 saw the API calls and took its
  screenshots there). `curl` works on both. I read this in T32's transcript and the
  container log; I did not start the dev stack to repeat it.
- Resolved `planned` with T40: its admin-page block now opens `http://localhost:8091`,
  says why, waits for `/api/generation/` requests before check 12, and forbids editing
  `apps/tdr-bot/next.config.js`. Its `curl` lines keep `127.0.0.1`. T33 only curls the
  page for a 200, which still works, so it is unchanged.
- Declined: adding `'127.0.0.1'` to `allowedDevOrigins` in `apps/tdr-bot/next.config.js`
  (today `['dev.lilnas.io', '*.dev.lilnas.io']`). It is a file that ships in push 2, it
  would need its own task and a check pass in phase 4, and T40 does not need it. It is a
  fair follow-up outside this run: the comment in `apps/tdr-bot/deploy.dev.yml` says the
  loopback port is for curl and headless-browser checks.
- T32 also reported (for the phase-4 review or T40, not change requests): the page hides
  "Set in the server's configuration" below the `sm` width though the 390 mockup shows it
  (`AccessSection.tsx`); a cancelled row shows `$0` only when it has no `submittedAt`
  (`format.ts`), which is as designed; the "1 Insight" badge is Next's own advisory for
  16.4.2. The trial checkout was still on 7a0d2194; T33 moves it. `lilnas-tdr-dev` was
  stopped by T32's clean-up.
- Left on 2026-12-23: `nexus_plan_check` ok (60 tasks, 5 human; the only warnings are
  the old skill path in done tasks T37, T38, T39). C5 resolved `planned` with T40; no
  change request is open. Both plan files were uncommitted in the run worktree (the
  runner commits them as "record plan edits"). Next, not mine: T32 lands, phase 4's
  review, then phase 5 (T33, T40, H4 for the owner, T34).
- The summary of C5 was given in this chat on 2026-12-23. Planner pick the owner has not
  confirmed: leaving `allowedDevOrigins` alone in this run.

### C4 and T43: counts and "Room again at" on the admin page (2026-12-23)
- State when written: push 1 is in production (H5 approved, T25 done, phase 3 reviewed, R11
  and R12 fixed). Phase 4: T26, T27, T30, T31 done; T28 running; T43 new; T29 and T32
  pending. Run branch tip e642294d. No change request is open.
- C4 (from T31) asked for three optional server additions to restore parts of the mockup.
  Resolved `planned` with T43, T32 and T40:
  - T43 (phase 4, `after` T31; files: the generation controller, views, `api.types.ts`,
    `api.client.ts`, their tests, `apps/tdr-bot/src/generation/jobs/`,
    `apps/tdr-bot/src/app/generation/`, `useGeneration.ts`) adds `counts: { total, matching,
    byStatus }` to `GET /generation/jobs` and `roomAt` to each spend row of
    `GET /generation/summary`, and the page shows them. Its files do not overlap T28 or T29,
    so it runs beside them.
  - Declined: a price unit on `GenerationModelOption`. The catalog model has `cost` and
    `dynamic_pricing` only; `cost_strategy` is an opaque name, and a unit by task type is
    wrong for flat-priced video models. Reading every model's schema for a `duration` field
    would be one request per model.
  - T32 is `after` T43 and lists the missing unit as a known difference. T40's checks 14 and
    15 gained a cap check (set the cap to $0.01 on the page, see "Room again at", put 50
    back) and a count check against the database. T40's skill path now points at
    `/home/jeremy/lilnas/.claude/skills/tdr-bot-test/SKILL.md` (review finding F31; the
    `plan_check` warnings that remain are for done tasks T37, T38, T39).
- Planner picks, not confirmed by the owner: doing T43 at all (the mockup was approved at
  H2 and the cost is one small task); `total` counts every job even with a person filter,
  to match the mockup's "0 of 47"; `byStatus` follows the person filter but not the status
  filter; "room" means the 24-hour spend is below the cap (the guard refuses when spend
  plus price is above it), so a job dearer than the gap still waits.
- T31 also left out, and nobody asked for: input links in an open row, the request
  endpoint, and who cancelled a job. Its note for T29: the cancel dialog says the rest of a
  chain stops, which is true only once T29 makes `cancel` apply to the chain (T29's body
  already says so).
- T31 saw `next dev` (16.4.2) write `apps/tdr-bot/AGENTS.md` and report a security advisory
  for that version; neither is handled in this run.
- If T40's cap check fails for a reason that is not the code: the page's limits form saves
  through `PUT /generation/settings`, which is seen at once; a database edit takes up to 30 s.

- Left on 2026-12-23 after resolving C4: `nexus_plan_check` ok (60 tasks, 5 human; the only
  warnings are the old skill path in done tasks T37, T38, T39, which I left alone). The run
  stayed `running` and dispatched T43 at once, beside T28 (worktree `…--T43`). Both plan
  files were uncommitted in the run worktree; the runner commits them as "record plan
  edits". Next, not mine: T43 and T28 land, T29, then T32, phase 4 review, phase 5 (T33,
  T40, H4 for the owner, T34).
- The summary of C4 was given in this chat on 2026-12-23 (the table of the three items, the
  T32 and T40 edits, the three picks above, what T31 left out unasked). Nothing from the
  owner or the parent session `ede26a25-52b8-4c16-acb3-182ecc38003c` is unanswered.
- Code facts behind T43, checked at e642294d, for judging its result or a follow-up:
  - `GenerationJobsRepository` (`apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts`)
    has `list(filter)` (status, userId, cursor, limit; newest first), `countActive`,
    `spentSince`, `spentSinceByUser` and a private `chargedCondition()` (`CHARGED_STATUSES`
    plus cancelled rows with a request id). Its test renders SQL with `PgDialect` over a
    fake db; no database is needed.
  - `listJobs` in `apps/tdr-bot/src/api/generation.controller.ts` reads `limit + 1` rows;
    `summary()` uses `SPEND_WINDOW_MS` (24 h) and sets `capUsd` from `settings.dailyCapUsd`
    on every row. The guard (`apps/tdr-bot/src/generation/guard/`) refuses when
    `roundUsd(spent + cost) > dailyCapUsd`.
  - The page: `JobsSection.tsx` showed "12+ jobs" and "Showing N"; the status filter is a
    `Select` from `@lilnas/ui` fed by `STATUS_OPTIONS` in `format.ts` (label "Done" for
    `completed`); `people.ts` sets `atCap: spentUsd > 0 && spentUsd >= capUsd`;
    `SpendSection.tsx` shows "At the cap. New jobs wait until older ones pass 24 hours.";
    `ModelsSection.tsx` shows "from $X" when `dynamicPricing`. `clockOrDate` in `format.ts`
    shows a date for any other day, which is why T43 asks for the time of day only.
  - The limits form (`limits.ts`) rejects a per-person limit above the overall one and has
    no rule tying the auto-run price to the cap; `UsdSchema` allows 0 to 1000, so T40 can
    set the cap to $0.01 on the page.
  - `GenerationJobsResponse` and `GenerationSummary` are used only by the controller,
    `api.client.ts`, `useGeneration.ts` and `apps/tdr-bot/src/app/generation/` (all in T43's
    `files`); the live test builds the repository by hand and is not broken by new methods.
- Ruled out for C4: `no_change` for all three (the owner approved the mockup with the
  counts and the room time); a unit guessed per task type or from each model's schema; a
  new T40 check number (the report's numbering stays 1 to 18, so the cap and count checks
  were added inside checks 14 and 15); adding input links, the endpoint and "who cancelled"
  to T43 (not asked, and "who cancelled" would need a schema change).
- If T43 fails or comes back partial: T32 is `after` it, so phase 4 waits. Either fix
  T43's body, or set T43 to `status: skipped` and take the count and cap parts out of
  T32's paragraph and T40's checks 14 and 15, which would then fail on purpose.
- If the phase-4 reviewer flags the mockup's price unit as missing: it is the declined part
  of C4; dismissing that finding needs the owner's word first.

### State on 2026-12-21 (read this first; the 2026-12-12 sections below are history)
- **Newest first:** the sections above ("C7", "C6 and T44", "C5", then "C4 and T43", 2026-12-23) are the current state; push 1
  has shipped since this list was written. Then "C3, T42 and the restart check" below. The
  "Latest" bullet here is two steps behind.
- The owner started the run with tasks on `sonnet` at high effort, 4 in parallel, reviewer
  `strong` (not `frontier` as first written). Phases 1 and 2 are done and reviewed (R1 to R5
  fixed the P1 findings; P2 findings F3 to F23 are noted, not fixed, F20 excepted).
- Phase 3: T24, T36, T37 and T38 done (T38 at f9f8cbf4, no defects; no voice fallback seen in
  its two rounds). H3 is skipped by a plan edit and replaced by H5; T25 is `after` H5, T36,
  T37, T38, T39. Phases 4 and 5 pending. See "Report tasks replace hand testing" below.
- **Latest, 2026-12-21 evening (read "C2 and T41" below):** T39 round 1 ended partial with
  three blocking defects; R6, R7 and R8 are done (run branch at ca1f7f9b). C2 (from R7) is
  resolved as `planned` with T41 and T39. I stopped T39's round-2 re-check, added T41, and
  resumed: when my context was cleared the run was `running` with T41 in progress and T39
  (`status: todo`, round 2, `after` T41) waiting. No change request is open. The plan doc
  and tasks file were uncommitted in the run worktree; the runner commits them itself as
  "record plan edits".
- Next expected steps, not mine: T41 lands, T39 moves the trial checkout to the new tip and
  writes a fresh report (`/storage/files/tdr-bot/plan-023/push-1/report.md`, 12 checks now),
  then H5 opens for the owner. Round 2 is T39's last automatic defect round
  (`maxReviewCycles` 2): if it reports a blocking defect again, no R task is made and H5
  opens with `FAIL` rows. Then I add the fix task by hand and set T39 back to `status: todo`
  (delete its `commit`).
- The summary of the C2 decision was given in this chat on 2026-12-21, with three planner
  picks the owner has not confirmed (listed under "C2 and T41"). The parent session
  `ede26a25-52b8-4c16-acb3-182ecc38003c` acts for the owner and expects replies in this chat;
  nothing from it is unanswered.
- T38 found the dev guild has no custom emojis, so shortcode-to-emoji rendering is proven by
  unit tests only; a report cannot show `<:name:id>` until the dev guild has emojis.
- No change request is open (C1 was resolved with T35 on 2026-12-12). The uncommitted mockup
  edits I flagged in the run worktree on 2026-12-12 are gone; the worktree was clean on
  2026-12-21 apart from the plan files, which the runner commits as "record plan edits".
- T37 facts worth keeping: `SkillInput.replyTo` already means "the message this one replies
  to", so the new field is `messageId`. Delivery tests already assert
  `reply: { messageReference, failIfNotExists: false }`; `GenerationService.confirm` takes no
  message id, which is why the confirm path replies to the original request without a service
  change. T37 may not edit `apps/tdr-bot/src/generation/service/`.
- T36 had to edit `apps/tdr-bot/src/llm/observability/llm-metrics.service.ts` (its test needs
  every `operation:` literal listed in `OPERATIONS`); a later skill task that adds an LLM
  operation will hit the same file, so list it in `files` when writing one.
- `pnpm ai-test` (run from `/home/jeremy/lilnas/apps/tdr-bot`, skill
  `plugins/lilnas/skills/tdr-bot-test/SKILL.md`) records every message tdr-bot posts after the
  sent one, with each one's `replyTo`, so it can check delayed results; use `--idle 60` for
  generation. The dev container does not build `@lilnas/ui`
  (`apps/tdr-bot/scripts/dev-container.sh`), so a fresh trial checkout needs
  `docker exec lilnas-tdr-dev sh -c 'pnpm --filter @lilnas/ui build'` and a restart.
- The owner's instructions ask for Nexus sub-sessions, not native subagents, when delegating.

### C3, T42 and the restart check (2026-12-21 night; newer than "State" above)
- Since the "Latest" bullet above: T41 landed; T39 ran again (its attempt 4, on b5f65e15)
  and reported two blocking defects, which the runner sent to R9 (links with underscores,
  1eb29ef0) and R10 (job lost by a restart during submit, f28d8b12). The round cap of 2
  did not stop that: T39 is now `round: { number: 3, after: R10 }`. Run branch tip
  7a0d2194.
- R10 chose not to resend a row left `submitted` without a request id (MuAPI has no
  idempotency key and no lookup without the id, so a resend could charge twice). It added
  `GenerationService.onModuleDestroy`: on SIGTERM the bot waits up to 6 s
  (`SHUTDOWN_DRAIN_MS`) for submits already sent; `bootstrapApp` force-exits at 8 s. A hard
  kill or crash in that window still loses the job, by design. R10 raised C3: the lost
  notice claims "nothing should have been charged", and check 9 should restart gracefully.
- C3 is resolved as `planned` with T42 and T39:
  - T42 (phase 3, `after` T38, files: the poller service and its test) changes the
    `generation.lost` notice to "MuAPI may still have charged for it" with
    `require: ['may still have charged']`, and the row's `error` to "lost while it was
    being sent to MuAPI; it may have run and been charged". Planner pick: the row is not
    added to the 24-hour spend (the query counts by status and request id; a rare
    undercount of one estimate falls under the residual risk above). This also settles the
    wording half of review finding F22; F18 and F23 stay noted.
  - T39 is `after` T42 too. Check 9 is now two rows. 9a: `docker restart -t 1` once the row
    has its request id (the case that already passed as T39's control); a try with an empty
    id or an already delivered job is not exercised, 3 tries, then `inconclusive`. 9b:
    SIGTERM straight to the backend process at the moment the row is `submitted`, wait for
    the exit, then `docker restart`; a row that ends `failed` without a request id is
    blocking. Check 11 does not count error lines between that SIGTERM and the exit. H5
    gained a paragraph naming the accepted loss.
- Measured on 2026-12-21, which is why 9b signals the process and does not use docker:
  - Dev container: the backend is `node --enable-source-maps /source/apps/tdr-bot/dist/main`
    under pnpm, `run-p`, pnpm, `nest start -w` and a shell. `kill -TERM` on that process
    gives a clean close ("Closing database pool", exit code 0, gone in under a second);
    `nest start -w` then waits for a file change, so the backend stays down (health says
    "Internal Server Error") until `docker restart`, which is back in about 15 s.
    `docker restart -t 15` took 11 s and logged no clean close, so docker's own stop does
    not show the wait on dev.
  - Production image: a throwaway container from `ghcr.io/codemonkey800/lilnas-tdr-bot`
    running a toy `pnpm start` → `run-s` → `node` chain got SIGTERM 40 ms after
    `docker stop` and its 3 s handler ran to the end (the container exited after 3.2 s,
    code 143). So R10's wait works behind production's entrypoint;
    `apps/tdr-bot/bin/start-servers.mjs` forwards SIGTERM to the backend's process group
    and waits 10 s. The toy's stdout was lost once pnpm's children died, so judge such a
    test by a file, not by `docker logs`.
- A stranded row is failed about 60 s after it was written (`SUBMIT_GRACE_MS` in the
  service sets its first poll), so the lost notice arrives about a minute after a restart.
- How I stopped T39 this time: R10 landed while I was reading, and the runner dispatched
  T39's re-check with the old check 9 seconds before my plain `pause`. A second `pause`
  with `interrupt: true` is refused on a paused run (`paused` to `paused`), so `resume`
  then at once `pause` with `interrupt: true`. The interrupted attempt had moved the trial
  checkout to 7a0d2194 and restarted the dev bot; it may have left the dev cap at 50
  (T39's setup covers that). I restarted `lilnas-tdr-dev` three times for the measurements
  and left it healthy.
- Left on 2026-12-21 at 17:45: C3 resolved, `nexus_plan_check` ok (57 tasks), run resumed
  and `running` with T42 in progress; T39 (round 3) waits for it, then H5 opens. No change
  request is open.
- The summary of C3 was given in this chat on 2026-12-21 (what T42 and the new check 9 do,
  the two measurements, the interrupted T39 attempt, the three unconfirmed picks). Nothing
  from the owner or the parent session `ede26a25-52b8-4c16-acb3-182ecc38003c` is
  unanswered.
- Code facts behind T42 and 9b, checked at 7a0d2194:
  - The lost branch is in `pollJob` of
    `apps/tdr-bot/src/generation/poller/generation-poller.service.ts` (a row without
    `muapiRequestId`): `jobs.transition(id, 'submitted', { status: 'failed', error })`, a
    warning "Submitted job has no request id", then `delivery.notify` with a `Notice`
    (`operation`, `text`, `context`, `require`). Only the poller and its test hold the old
    error text and the old phrase; `generation.lost` is already in `OPERATIONS` in
    `llm-metrics.service.ts`, so T42 does not need that file.
  - The timeout notice in the same file already requires "may still have charged"; T42
    reuses the phrase. `keepsFacts` in `apps/tdr-bot/src/generation/voice/voice.ts` is what
    checks `require`.
  - The spend query in `apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts`
    counts cancelled rows only when `muapiRequestId` is not null; a failed row is never
    counted. Counting the lost row would need a match on its error text, which is why I
    left it out.
  - `GenerationService.submit` marks a row failed and says "nothing was charged" when the
    submit call throws (review finding F18, still noted, not part of T42).
  - The backend's process inside the dev container is found with
    `pgrep -f "^node --enable-source-maps .*dist/main"` (one pid; the wrapping
    `/bin/sh -c node …` does not match the anchor). `pgrep` and `ps` exist in the dev
    image; the production runtime image has no `ps`.
- Ruled out for C3: `no_change` (the post would keep a money claim the bot cannot know);
  resending a row without a request id, or a `preparing` state until the id is stored
  (R10 ruled both out: no idempotency key at MuAPI, and the second needs the same
  recovery decision); adding the lost row to the spend; changing the dev start command so
  `docker restart` is graceful (a wider change to `apps/tdr-bot/scripts/dev-container.sh`
  than a test needs); a blocking 9b when the signal lands after the request id is stored
  (that is timing, not a defect).
- If the owner rejects the accepted loss: the fix is a new task, not a T39 change. The
  only safe forms are an idempotency token MuAPI honours (it has none today) or leaving
  such a row for a person to settle on the admin page.
- Not confirmed by the owner: accepting the hard-kill loss instead of resending (R10's
  decision, which I kept); the notice wording; leaving the lost row out of the spend; 9b
  being allowed to end `inconclusive`.
- If T39 fails 9b: first check that the signal hit while the request id was empty and
  that the process logged "Waiting for submits to MuAPI before shutting down". If the
  process exited without that line, the submit was not tracked (`trackedSubmit` covers
  `request()`'s run branch and `confirm()`).

### C2 and T41: result posts wait for the turn's reply (2026-12-21, planner pick)
- T39 round 1 reported three blocking defects; the runner made R6 (bullets), R7 (ack after
  result) and R8 (error-level log), all done. R7 could only edit `skill.ts`, so it capped the
  ack's voice call at 2.5 s and raised C2: a certain order needs delivery to wait.
- Measured in Loki (`{service="tdr-dev"}`, 15:30 to 16:20 on 2026-12-21, about 14 requests):
  the `generation.submitted` voice call takes 1.7 to 3.9 s (it sends about 15k input tokens),
  the `generation.result` call starts 0.3 to 1.5 s after it and takes 1.5 to 2.8 s. So the
  2.5 s cap falls back to the fixed "on it: …" text about half the time, which undoes what
  the owner asked for in T38, and the order is still a coin flip on close runs.
- Answer: T41 (phase 3, `after` T38; it cannot list R7, a phase-3 task may not name an R
  phase). The chat reply is sent inside the channel's thread lock (`sendMessage` gets
  `onResponse`), delivery awaits a new `LLMOrchestrationService.whenIdle(channelId)` before it
  voices and posts, and `ACK_TIMEOUT` goes to 6 s, one try. No schema change: C2 suggested a
  flag on the job row, but the bot and the worker are one process and the job is submitted
  inside the turn, so the existing per-thread mutex is enough.
- T39's round-2 re-check had already been dispatched on R7's commit (ca1f7f9b) when C2
  reached me. I stopped it with `pause` and `interrupt: true` (not counted as an attempt) so
  the last allowed defect round is not spent on a fix that would likely fail check 3 again,
  added T41 to T39's `after`, then resumed. The interrupted attempt left the dev cap at 50;
  T39's setup now says the value to restore is 10.
- T39 body edits: check 3 runs three times and a result ahead of its reply is a failure, not
  a flake; new check 12 (a plain chat message still gets one reply), because T41 changes how
  every reply is sent. T28 and T29 got a line: posts keep the wait, and nothing inside a
  turn may call delivery, `whenIdle` or `appendToThread` (the mutex is not reentrant).
- Not confirmed by the owner: holding the lock during the Discord send (a next message in
  the channel waits a few hundred ms longer), a result held behind an unrelated turn in the
  same channel, and the 6 s ack cap.
- Ruled out: a flag on the job row set by the message handler (schema change, and the
  handler would need to know about jobs); an in-memory gate keyed by request message id
  (more code, covers only the ack); leaving R7's cap and waiting for T39 (spends the last
  defect round, and a pass would still ship mostly fixed-text acks).
- If T41 comes back failed or partial, T39 stays blocked behind it: fix T41's body or drop
  T41 from T39's `after` and accept R7's behaviour.
- Code facts behind T41, checked at ca1f7f9b, for judging its result or a follow-up:
  - `LLMOrchestrationService` (`apps/tdr-bot/src/messages/llm/llm-orchestration.service.ts`)
    has `withThreadLock` (one `async-mutex` `Mutex` per thread, not reentrant, with a
    `holders` count in `threadLocks`), `sendMessage`, `appendToThread` and
    `getThreadMessages` (no lock). Only `ChatHandler` and `graph-test.module.ts` call
    `sendMessage`. Before T41 the lock covered the graph only, and `ChatHandler.handle`
    sent the Discord reply after it was released.
  - Only the poller calls `GenerationDeliveryService` (`deliver` through a fire-and-forget
    `startDelivery`; `notify` awaited inside the tick for the lost and timed-out posts). No
    skill calls it, so the wait cannot deadlock today. `ResponseService.sendReply` uses the
    LLM client directly (shortening), never the orchestration service.
  - The result post is `deliverCompleted`: `copyOutputs`, `voice.voice`, `sendResult`,
    `appendToThread`, `finish`. The poller's first poll is due at submit time (`TICK_MS`
    1000), so a sandbox job is `delivering` about 1 s after submit.
  - R7 added `overrides` to `Say` and `ACK_TIMEOUT` in the skill, and two assertions in
    `apps/tdr-bot/src/llm/skills/generation/__tests__/voiced.test.ts` (line 639 expects
    2500 and 1; T41 changes it to 6000 and 1). The fixed ack text is `formatSubmitted`:
    "on it: <model>, about <price>. i'll post it here when it's done."
  - `apps/tdr-bot/src/generation/__tests__/generation.live.test.ts` builds delivery with a
    hand-made `orchestration` that had only `appendToThread`; T41 adds `whenIdle` there.
- How I measured, to repeat it: Loki is the container `lilnas-loki-1` (IP from
  `docker inspect`, port 3100), `query_range` on `{service="tdr-dev"}` filtered to
  `Executing generation.(submitted|result)`, `operation:` and `durationMs` lines; the pino
  lines are separate entries, so pair an `operation:` line with the next `durationMs`.
  The chat role on dev is `gpt-6-luna`.
- Runner behaviour seen today: `nexus_run_control` `pause` with `interrupt: true` stops a
  live task without counting an attempt, and after `resume` the task waits for a
  dependency added to its `after` meanwhile (T39 did not restart; only T41 ran). A phase-3
  task may not list an R-phase task in `after` (`after_forward_phase`); the runner's own
  link from T39 to R8 is the `round: { number: 2, after: R8 }` block, which I left alone.
  A re-check can be dispatched while a change request from its fix task is still open, so
  answer a request from an R task fast or pause first.

### Report tasks replace hand testing (2026-12-21, owner-approved, via the parent session)
- The human gates stay; the testing moved into agent tasks that drive the dev bot with
  `pnpm ai-test`. T39 (phase 3, `after` T24, T36, T37, T38) runs H3's old list; T40 (phase 5,
  `after` T33) runs H4's old list plus the admin page with `playwright-cli`. Both hold the
  dev-stack lock (`apps/tdr-bot/deploy.dev.yml`), commit nothing, and move the trial checkout
  to their own `HEAD` (the run branch's tip).
- Reports are files outside the repository, behind the lilnas login:
  `/storage/files/tdr-bot/plan-023/push-1/report.md` and `…/push-2/` (report and screenshots),
  at `https://files.lilnas.io/tdr-bot/plan-023/…`. Planner picks, not the owner's: that
  location (the repository is public and the Log is pushed, so only the table goes in the
  task notes), and the per-check pass conditions.
- An open H card's text is fixed when it opens (`openHumanTask` in nexus-code
  `packages/server/src/plan-run/gates.ts` returns early when the checkpoint is open), so H3
  could not be rewritten. H3 is `status: skipped` in the tasks file (the runner then resolves
  its checkpoint as "settled by an edit to the plan", `reparse.ts`) and H5 is the new card.
  H4 was still pending, so it was rewritten in place and is now `after` T40.
- Objective failures: the task reports them as blocking `defects:`. The runner then adds one
  R task per defect in a phase "Defects (T39)" and runs the task again as a re-check
  (`defects.ts`; only while `review-gate` is `auto` and under 2 rounds). The R task sees the
  defect and 4 KB of the notes, so the bodies tell the task to put the evidence in the
  defect. After the round cap the H card opens with `FAIL` rows; the card says not to approve.
- Neither card can take "request changes" (no mockup): to hold a push the owner does not
  approve and asks here; add a fix task, set the report task back to `status: todo` (delete
  its `commit`), and it writes a fresh report.
- False-failure risks I wrote around: the tester's 24-hour spend against the $10 cap (both
  tasks raise the dev cap to 50 and put it back); sandbox jobs finish on the first poll, so
  the restart check polls the row and uses `docker restart -t 1`, with `inconclusive` after 3
  tries; the refusal check edits `GENERATION_ALLOWED_USER_IDS` in the trial's `.env.dev`
  (`ownerUserIds()` reads the env on every call, so a recreate is enough) and runs last.
- The trial's `.env.dev` differs from the main checkout's (it has the tester in
  `GENERATION_ALLOWED_USER_IDS`; main's has no such line), so T33 no longer copies over it.
- T32 lost its admin click-through (its live test's jobs sit in a scratch database, so the
  page never listed them); it keeps the live test and the mockup comparison. T40 does the
  click-through against jobs made through Discord.
- Dispatch, 2026-12-21: `nexus_plan_check` ok with no warnings (50 tasks, 5 human); `pause`
  then `resume` made the runner re-read the plan: H3 skipped and its card closed, T39
  running, T25 still pending. If T39 comes back with `FAIL` rows that are really a wrong pass
  condition of mine, fix T39's body and set it back to `status: todo`, not the code.
- T40's pass conditions come from the bodies of T26 to T29, which are not built yet: input
  sources `attachment`, `reply`, `link`, `result`, `step`; intermediate chain steps posted
  without a mention and marked "step 1 of 2". If those tasks change the design, fix T40's
  checks before it runs. Its video check uses a plain ffmpeg MP4 (index at the end of the
  file); if the length reader cannot read that, the check fails on purpose.
- The summary the parent session asked for was given in this chat on 2026-12-21 (new ids,
  ordering, what H5 and H4 ask). Open threads, all planner picks the owner has not confirmed:
  the report location on files.lilnas.io; raising the dev cap to 50 during the test tasks; the
  restart check being allowed to end `inconclusive` (not blocking); the extra off-switch check
  in T40 (check 18); H5 replacing H3 instead of leaving the stale card open.
- Ruled out, and why:
  - Leaving H3 open with its old try-it list and only adding T39 to T25's `after`: safe, but
    the owner would see the wrong instructions and could approve before the report existed.
  - A report committed under `docs/` with an Open button on the card: the repository is
    public, the transcript and admin screenshots (guild member names, spend) would be pushed.
  - The report only in the task's notes: notes go to the Log, which is pushed, and a result
    block is capped at 32 KB (`MAX_RESULT_BLOCK_BYTES`), too small for a full transcript.
  - Merging T33 into T40: the owner asked to keep the full-suite run as its own step.
  - Repeating the not-on-the-list refusal in T40: T39 covers it.
- Facts gathered for these tasks, for judging a result or writing a fix:
  - `pnpm ai-test` options: `--file <path>` (repeatable), `--reply-to <id>`, `--idle`,
    `--timeout`, `--no-mention`, `--expect-none`; exit 1 means no reply. Tester id
    `1583203573058109442`.
  - Dev database: `docker exec lilnas-tdr-dev-db psql -U tdr_bot -d tdr_bot`; it is tmpfs and
    is wiped only when `lilnas-tdr-dev-db` restarts (restarting `lilnas-tdr-dev` keeps it).
    Recreate only the bot with `up -d --force-recreate --no-deps tdr-dev`.
  - Settings: `UsdSchema` allows 0 to 1000, concurrency 1 to 20; a database edit is seen
    within 30 s (`SETTINGS_CACHE_MS`). Allowed = env `GENERATION_ALLOWED_USER_IDS` (read on
    each call) plus `allowedUserIds` in the row.
  - Job statuses: `awaiting_confirmation`, `preparing`, `waiting`, `submitted`, `delivering`,
    `completed`, `failed`, `cancelled`, `expired`. Spend counts `waiting`, `submitted`,
    `delivering`, `completed`, and cancelled rows with a `muapi_request_id`.
  - Trial `.env.dev` keys: `DISCORD_API_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`,
    `MUAPI_SANDBOX_API_KEY`, `DISCORD_TEST_BOT_IDS`, `GENERATION_ALLOWED_USER_IDS` (two ids).
    The main checkout's has `DOWNLOAD_API_URL` and `DOWNLOAD_URL` and no allowed-ids line.
  - Links T16 proved through the download service on 2026-12-12: YouTube `jNQXAC9IVRw`
    (19 s) and `https://www.instagram.com/reel/CbLrODBlxCE/` (15 s); yt-dlp fails on about
    half of Instagram reels, so T40 accepts a clear error and falls back to the YouTube link.
  - files.lilnas.io is copyparty over `/storage/files` behind `lilnas-auth`
    (`infra/files.yml`); `/storage/files` is writable by jeremy; `ffmpeg` and `playwright-cli`
    are on the host. Loopback `http://127.0.0.1:8091` skips the login for the dev admin UI
    (for `curl`; a browser must use `http://localhost:8091`, see "C5" above).
  - T38's fallback warnings in the logs read "dropped a fact" and "could not voice".
- Runner behaviour seen in nexus-code (`~/dev/nexus-code/packages/server/src/plan-run/`):
  the plan is re-read on every advance pass (a task settling triggers one, which is how T40
  was picked up before I finished editing, so write dependency edits first); a gated or
  failed task the file marks done or skipped is mirrored and its checkpoint resolved; a
  partial task with blocking defects gets R tasks and a re-check with a fresh attempt
  counter. Not checked: whether a `partial` task satisfies its dependents' `after`.

### State of the plan (2026-12-12)
- Written by the planner session `54172a05-ee53-4adc-a4d4-54d911f40e65` from the brief of chat
  session `6010ca9b-8328-44a4-b466-cf852d290167` ("ComfyUI Natural Language Workflows"), which
  holds the design discussion. Attached to the draft run
  `nexus-run:27c8b039-34a3-4bad-84f9-a05a9c74df7e` (tasks on `frontier` at high effort, reviewer
  `strong`, 3 in parallel). `nexus_plan_check` returned ok with no warnings. Not started; both
  plan files are uncommitted in the main checkout, which is what Start expects.
- 34 agent tasks, 4 human tasks, 5 phases. The user has seen a summary of the plan and has not
  answered yet.

### Open threads with the user
None of these was confirmed; each is a planner pick the user was told about and may change
before Start. If he changes one, these are the tasks to edit:
- H1 lets agents do the key, sandbox-key and bucket steps (T4, T5) and spend up to $0.25 (T7).
  By hand instead: rewrite T4/T5 as verify-only and put the commands in H1.
- H1 asks for his Discord user ID in the approval note. Without it T4 leaves
  `GENERATION_ALLOWED_USER_IDS` unset and nobody can generate (safe default, reported as a
  defect).
- Two pushes (phases 3 and 5). One push: delete phase 3 and move the full-suite run to T33.
- Run model `frontier`: he said "start a run with fable high" in the source session, which I
  read as the whole run. The Start screen can change it.
- New role `generation` (T12); rolling 24 h cap; 2 and 4 jobs in flight; 30-day expiry; the
  five default models; separate `MUAPI_SANDBOX_API_KEY`; the trial checkout path
  `/home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi`.

### Fix tasks added during H3 (phase 3)
- H3's checkpoint has stayed open at round 1 since 2026-12-14; `nexus_run_resolve_checkpoint`
  refuses request_changes on it (no mockup comments), so fixes from the owner's testing are
  added by the planner as phase 3 tasks that T25 lists in `after`. H3 is never closed or
  reopened: the owner retests on the dev bot and approves the same card. T25 needs H3 and every
  fix task, so approving early does not push before a fix lands, but it does skip the retest.
- While the run is `waiting_for_human` the runner does not re-read the plan, and
  `nexus_run_control` `resume` is refused. `pause` then `resume` wakes it: it re-reads the plan
  and dispatches the new task (done for T37 on 2026-12-21; H3 stayed open).
- T36 (2026-12-17, done, 807b40a8): voiced replies, bullet listings, provider words ignored.
- T37 (2026-12-21, from parent session `ede26a25-52b8-4c16-acb3-182ecc38003c` for the owner;
  review finding F20): results did not reply to the request because the skill never set
  `requestMessageId` and `SkillInput` had no message id. T37 adds optional
  `SkillInput.messageId` (chat handler → `sendMessage` → graph state → `toSkillInput`) and sets
  it on every draft. Planner decision: a result always replies to the original request, also
  after a "yes" or a model pick (the confirm row already holds that id; `pick_model` carries it
  in `PendingGeneration`). T27, T28 and T29 got a line to keep the id on the paths they add.
- T38 (2026-12-21, same parent session; owner found every generation reply opening with
  "OMG" and the delayed posts flat). Cause: `say()`/`sayList()` sent only the system prompt,
  the reply prompt and the facts; delivery and poller posts were fixed strings. T38 passes the
  whole history, `PromptService.getStyleNote`, an opener note and the user's message (in
  `<user_text>`) to the reply call, and voices delayed posts through a new
  `GenerationVoiceService` and `Notice` in `apps/tdr-bot/src/generation/voice/`, provided in the
  worker module only (the core module would make a cycle through `SkillsModule`). Planner
  decisions, not the owner's: the mention, error reasons and fallback links are written by
  code, never by the model; charge wording ("weren't charged", "may still have charged",
  "nothing should have been charged") is in `require`, so a reworded money statement falls back
  to fixed text; the result's thread note gains the voiced line in front of its factual record
  so later replies can see their own openers and emojis; `notify` now takes a `Notice`, not a
  string. T27, T28 and T29 got a line to use `say()`/`sayList()` and `Notice`, and
  `llm-metrics.service.ts` in `files`; T29 also got `apps/tdr-bot/src/generation/voice/`.
- Seen while writing T38: `userText()` in the skill's `format.ts` cuts to 40 characters, so T38
  adds a longer variant for the user's message. The trial checkout was on 40c0f44b (T37's own
  pre-squash commit, not on the run branch) and `lilnas-tdr-dev` was stopped for being idle;
  T38 moves and starts it. If the owner finds the voiced failure posts fall back to fixed text
  too often, loosening the charge-wording `require` is the lever.
- T38 dispatch, 2026-12-21: `nexus_plan_check` ok (47 tasks); `pause` then `resume` moved the
  run to `running` with `currentTaskId` T38 and a worktree `…--T38` at 7de36221; H3 stayed
  open. The plan files were still uncommitted in the run worktree right after (the runner
  records them later). The summary the parent session asked for was given in this chat,
  including the four planner decisions above, which the owner has not confirmed or rejected.
- Code facts behind T38, checked at 7de36221, for judging its result or a follow-up fix:
  - `ChatSkill` sends `[...history, styleNote, message]`; `getStyleNote` returns null when the
    emoji dictionary is empty. `SkillInput.history` is already trimmed and led by the system
    prompt. `SkillsModule` already imports `PromptsModule`.
  - Skill replies get their emoji shortcodes resolved by `resolveEmojis` in
    `apps/tdr-bot/src/messages/response/response.service.ts`; worker posts do not pass through
    it, so the voice service resolves them itself with `EmojiDictionaryService.resolve`.
  - `GenerationWorkerModule` imported only `GenerationModule` and `LLMModule`; `LlmClient`
    comes from `LlmCoreModule` (`apps/tdr-bot/src/llm/llm-core.module.ts`), which `LLMModule`
    does not re-export, `PromptService` from `PromptsModule`, the dictionary from
    `apps/tdr-bot/src/emojis/emoji-dictionary.module.ts`.
  - `LLMOrchestrationService.getThreadMessages(channelId)` gives the worker the channel's
    conversation. The graph stores replies with shortcodes unresolved.
  - Fixed delayed texts lived in `resultLine`, `deliverFailure`, `failJob` (delivery) and two
    `delivery.notify` calls in the poller (lost before MuAPI; gave up after 2 hours). MuAPI
    `cancelled` goes through `deliverFailure`; there is no separate cancel post. The skill's
    own "cancelled" reply is immediate and goes through `say()`.
  - `apps/tdr-bot/src/generation/__tests__/generation.live.test.ts` builds the delivery service
    and the poller by hand (skipped unless `MUAPI_LIVE=1`), so a constructor change there must
    still compile; T32 owns that file in phase 4.
  - The metrics test scans every `operation:` line in `src` for dotted literals, so `Notice`
    objects with a new `operation` fail it until `OPERATIONS` lists them.
- Ruled out for T38: splitting it into a skill task and a delivery task (the parent asked for
  one task, both halves share the dev-stack lock and the metrics file, and the dev check needs
  both); an in-memory list of recent voiced lines per channel (lost on restart; the thread
  note carries the line instead); putting the user's message in the conversation untagged, as
  the chat skill does (the request was to keep it inside `<user_text>`); letting the model
  write the mention or repeat MuAPI's error text.
- Phase 3's review runs at the end of the phase, after T25, so T36, T37 and T38 reach
  production before the reviewer reads them. Their own tests and the checks are the gate.
- Since T36: `main` is merged into the run branch as 0d69ebb4 (brings b7c6fae5, the test-bot
  allowlist in the message guard, and `pnpm ai-test`). The trial checkout's `.env.dev` holds
  `DISCORD_TEST_BOT_IDS=1583203573058109442` and the tester id in
  `GENERATION_ALLOWED_USER_IDS`; both stay. T25's precheck "diff touches only
  `apps/tdr-bot/**` and `docs/**`" is against `origin/main`, so the merge does not break it.

### Options ruled out, and why
- **A free tool loop for the skill** (search, inspect, estimate, submit as LLM tools): harder
  to test with `FakeLlmClient`, slower inside the channel lock, and it lets the model handle
  URLs and reach the spend. Chosen: one plan call, one fill call, everything else in code.
- **ffprobe in the image** for video length: needs an image change and a child process. Chosen:
  a small MP4/MOV header reader over range requests (T15). WebM and other containers come back
  as unknown length, which always asks.
- **Waiting for a video-page download inside the chat turn:** downloads take up to about 100 s
  and the turn holds the channel lock. Chosen: status `preparing` and a background worker (T28),
  with the price question posted afterwards through `appendToThread` with a follow-up.
- **Pushing from the start of the next build phase** to avoid an idle ship phase: the push would
  carry unreviewed work merged meanwhile. Chosen: separate ship phases, as plan 022 did.
- **Leaving the dev stack running from a task worktree for the human trial:** task worktrees go
  away. Chosen: a fixed detached worktree that T24/T33 update and T34 removes. The Start button
  on dev.lilnas.io starts the main checkout, not the trial.
- **One wiring task per provider:** would serialise every service task on the module files.
  Chosen: service tasks build classes with hand-made fakes; T22 owns the modules for phase 2;
  in phase 4 only T26 (core module) and T28 (worker module) touch them.
- **Reading the per-model `llms.txt` pages** for prompt conventions: the schema's field
  descriptions and examples already carry them ("Refer to the source as Video1", `@image1`).
- **A dev-only guard in `dev-container.sh`** against the real key: unnecessary once production
  and non-production read different variables.
- **Changing `infra/init-minio.sh`** for the dev MinIO: it would widen what push 1 touches, and
  the dev bot uses production storage anyway.
- **C1 (from T5, 2026-12-12): add `generations` to `infra/init-minio.sh`.** Not done. The
  script is mounted only by `storage-init` in `infra/shared.dev.yml` (data dir
  `/storage/app-data/minio-dev`); production's `infra/shared.yml` has no init step, so the
  change would not protect production storage. The script also holds no expiry rule or service
  account policy for the existing buckets: production storage is set up by hand throughout.
  Answered with T35 (phase 1, after T4 and T5), which writes the recreate commands and both
  policy documents into `apps/tdr-bot/README.md`. The dev MinIO bucket stays a follow-up.
- **Verifying per-second billing with a paid call:** the cheapest case costs more than the whole
  probe budget. The estimate is trusted; see residual risk above.
- **Sending Discord identity headers in the Instagram probe (T16):** they would register a fake
  person in the auth linking roster.

### How the pieces fit, for steering
- Module split: `GenerationModule` (client, catalog, repository, settings, guard, service; no
  Discord, MinIO or graph) is imported by `SkillsModule`; `GenerationWorkerModule` (delivery,
  poller, later the prepare worker) imports it and `LLMModule` and is imported by `AppModule`.
  This avoids a cycle, since `LLMModule` imports `SkillsModule`. T26 puts the input resolver,
  which needs Discord and MinIO, in the core module; `SkillsModule`'s tree already needs the
  Discord client through `RemindersModule`, so that is not new.
- T2 is the only owner of `apps/tdr-bot/src/db/schema.ts` and `apps/tdr-bot/drizzle/` (one
  migration, expected as `0008_*`). The table already has `chainId`, `stepIndex` and the
  statuses `preparing` and `waiting` so phase 4 needs no migration; T34 checks push 2 carries
  none. A schema change request from a later task is a real `plan-impact`.
- Findings that later tasks branch on: T6 (real shapes of submit, result, upload, balance; may
  fix the client but must keep exported signatures), T7 (do `storage.lilnas.io` and Discord CDN
  links work as MuAPI inputs: T26 adds an `upload_file` path only if not, and T29 picks which URL
  feeds the next chain step), T16 (Instagram through the download service: T28's failure
  wording). If T7 says neither kind of link works, T26 grows; consider splitting it.
- The 5-minute follow-up TTL only routes the reply. The job row is the source of truth:
  `awaiting_confirmation` lasts 30 minutes and the skill looks it up when a late "yes" arrives
  through the router.
- Tasks that use the dev stack list `apps/tdr-bot/deploy.dev.yml` in `files` as a lock, without
  editing it: T23, T24, T25, T32, T33, T34.
- Checks build the three workspace packages first because the run worktree has no `dist/`. The
  jest check names `src/generation`, which matches nothing until T1 lands; that is fine because
  the other paths match.
- Push 1 changes `apps/tdr-bot/.env.prod`, so the deploy recreates `tdr-bot-db` as well as
  `tdr-bot` (both load that env file).
- Production storage facts T5 relies on: the container is `lilnas-storage-1`; `mc` works inside
  it with `MC_HOST_<alias>` built from `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`; it has no `grep`
  or `awk`. tdr-bot's service account policy today is `s3:GetBucketLocation`, `s3:ListBucket`,
  `s3:ListBucketMultipartUploads` on `videos` and `s3:GetObject` on `videos/*`.
- The real MuAPI key exists only on the GPU box at `/opt/lilnas-gpu/comfyui/muapi.json`
  (`api_key`); the box sleeps and `node scripts/gpu/gpu-comfy.mjs wake` wakes it.
- Catalog prices seen on 2026-12-12, used for defaults and the probe: `flux-schnell` $0.003,
  `z-image-turbo` $0.007, `flux-2-klein-4b-turbo-edit` $0.0078, `wan2.2-5b-fast-t2v` $0.016,
  `seedance-pro-i2v-fast` $0.06, `video-background-remover` $0.01, `remix-video` $0.025. Model
  counts: Text to Image 89, Image to Image 105, Text to Video 128, Image to Video 218, Video to
  Video 101.

## Log
<!-- Written by Nexus: findings, review cycles, checkpoint verdicts, the final report,
     the rollout record. Humans may add notes here too. -->

### 2026-12-12 · T12 · done
Model role `generation` (default gpt-6.1-sol) is usable as llm.call({ role: 'generation', ... }); DefaultLlmClient resolves it from settings.models. Old stored settings rows load with the default via the existing merge in settings.service.ts. The settings-page hint is rendered in page.tsx below the select rather than adding a prop to ModelSelect (out of task files). All four plan checks pass (jest: 60 suites, 708 tests).

### 2026-12-12 · T2 · done
- Migration is 0008_sweet_hercules.sql, generated by drizzle-kit. Nothing in it is hand-written.
- `generation_settings.data` is `jsonb` typed `Record<string, unknown> | null`. The task that owns the settings shape can narrow the type, but that is a schema.ts edit, so it needs a plan-impact.
- `NewGenerationJob` and `GenerationJob` carry `estimatedCostUsd` as `number | null`. `insert`, `update` and `transition` convert it to a 4-decimal string on the way in and back to a number on the way out. `schema.ts` also exports the raw `GenerationJobRow` and `NewGenerationJobRow` with the string cost, which callers shouldn't use.
- `spentSince` and `spentSinceByUser` return `roundUsd`-ed numbers. `spentSinceByUser` groups by `userId`, takes `max(userName)`, and orders by spend descending. Users with no charged jobs are left out.
- `listByStatus` orders by `createdAt` ascending, so the oldest jobs come first. The spec gave no ordering. `findByDeliveryMessageId` uses `limit(1)`.
- `schema.ts` imports types from `src/generation/generation.types` with `import type`. That file has no imports, so there is no cycle.
- `nanoid` is globally mocked in `src/__tests__/setup.ts`, so `newJobId` is only tested for its `gen_` prefix.

### 2026-12-12 · T13 · done
- `SkillInput.media` / `SkillInput.replyTo` are optional and filled from untracked graph state, so they never carry into a later turn.
- Stored human messages hold `additional_kwargs.media: StoredMedia[]` only when the turn had media. The URL is dropped, and the IDs (`channelId`, `messageId`, `attachmentId`) are what a later turn needs to re-fetch the message.
- Attachment kind uses a known content type first. The extension is used only when the content type is missing or `application/octet-stream`. So `image.png` with `application/pdf` is left out.
- `ReplyContext.content` is the raw `content` of the replied-to message. `fromBot` compares the replied-to author id with `client.user.id`.
- Extra helpers beyond the spec: `toStoredMedia` (used by `sendMessage`) and `describeMedia` (builds the router line). Both are in `message-media.ts`.
- The router line is appended to the classify system prompt, e.g. "The message has 1 image and 1 video attached." and/or "The message replies to one with 1 image attached."
- Callers without media (graph-test, playground) are unchanged. Only the scoped jest paths were run, with `--maxWorkers=2`.

### 2026-12-12 · T1 · done
Written, nothing run against the live keyed API:
- EnvKeys gained GENERATION_ALLOWED_USER_IDS, GENERATION_BUCKET, MINIO_PUBLIC_URL, MUAPI_API_KEY, MUAPI_BASE_URL, MUAPI_SANDBOX_API_KEY and MUAPI_USE_LIVE_KEY, alphabetical. .env.example has a new "Image and video generation (MuAPI)" section; MINIO_PUBLIC_URL was already in it.
- Fixtures module: apps/tdr-bot/src/generation/muapi/__tests__/fixtures/index.ts. It exports modelsResponse (37 models), modelDetailResponses (keyed by model name, 5 models), estimateResponse (flux-schnell, 0.003 USD), modelNotFoundBody, costCalcFailedBody and forbiddenBody. The JSON sits beside it.
- The fixtures are loaded with readFileSync(__dirname), not `import x from './x.json'`. tsconfig `include` has no *.json, so a JSON import fails type-check with TS6307. Raw wire types (RawMuapiModel etc.) are exported from the same module. I did not touch tsconfig.
- jest testMatch excludes __tests__/fixtures/*.ts, so the fixtures module is not run as a test.
- muapiOptionsFromEnv(env = process.env) takes an optional env object so tests and callers need not mutate process.env. Calling it with no argument matches the spec.
- MuapiError codes the client raises itself (status 0 unless noted): NOT_CONFIGURED, INVALID_ENDPOINT, TIMEOUT, NETWORK_ERROR, FILE_UNREADABLE, and INVALID_RESPONSE (status = the HTTP status, for a 2xx body that is not JSON or fails the schema). Server codes pass through (MODEL_NOT_FOUND, COST_CALC_FAILED, FORBIDDEN).
- For the docs-only parts (submit, result, upload, balance), the follow-up task that runs them against a sandbox key should correct muapi.schemas.ts. The parsing is lenient:
  - submit reads request_id or id.
  - result reads id or request_id.
  - upload reads url or file_url.
  - balance reads balance or balance_usd.
  - result status is lowercased and aliased: succeeded/success become completed, error becomes failed, canceled becomes cancelled, in_progress/running become processing.
  - A status outside that set gives INVALID_RESPONSE, not a guess.
  - getResult keeps the whole response in `raw`.
- The key is redacted (split/join on the key value) from the response text before parsing, so it cannot reach MuapiError.message or .body. No logger is used in the client.
- Retry-After is read only on 429: seconds are multiplied by 1000, an HTTP date becomes max(0, date - now), and junk or a missing header gives undefined.
- uploadFile reads the file with fs.readFile and posts multipart field "file" with no explicit content-type, so fetch sets the boundary. Its timeout defaults to 120_000 and options.timeoutMs overrides every method.
- Live checks on 2026-12-12 (no key):
  - Catalog: 921 models.
  - wan2.2-5b-fast-t2v estimate without `resolution` gives COST_CALC_FAILED (400).
  - seedance-pro-i2v-fast without `duration` gives COST_CALC_FAILED (400).
  - Estimates with just a prompt worked for flux-schnell, happywan-prime-video-edit, wan2.7-video-edit, happy-horse-1.1-video-edit and flux-2-klein-4b-turbo-edit.
- Four of the 37 fixture models are enabled=true but not Image/Video: Image to 3D, Text to Audio, other and Text to Text. Eight are is_coming_soon in the full catalog; the fixture has at least one.

### 2026-12-12 · T15 · done
- `httpRangeReader` throws synchronously when it is called, not on the first read. That covers a non-https URL, a host off the list, a port, and credentials in the URL. It never fetches in those cases. Callers can wrap the call in try/catch.
- `httpRangeReader` only accepts a 206 response to a range read. A 200 (the server ignored Range) is an error, so a whole file is never downloaded. A 416 returns an empty read.
- `readMp4DurationSec` reads each box header as 8 bytes, plus 8 more only for a 64-bit size. The task says 16-byte headers, but a 16-byte read at `mdat` would read 8 bytes of its payload. The tests check that no `mdat` payload byte is read.
- A reader error propagates out of `readMp4DurationSec`. Only a limit hit, or a file that isn't an MP4, gives null.
- `extractLinks` returns the cleaned URL string as written, not the normalised `URL.href`. It strips trailing `.,;:!?'"*~|` and unmatched `)]}`, so a link ending in `Foo_(bar)` keeps its parenthesis.
- `parseStorageUrl` expects path-style URLs, `<publicBase path>/<bucket>/<key>`. It returns null for a different origin, `.`/`..` segments, bad percent-encoding, or a missing bucket or key.

### 2026-12-12 · T3 · done
Frame ids (stable, in page order): overview; status-on, status-off, status-balance-unavailable, status-sandbox; access-owner-only, access-three-people, access-picker-open, access-already-listed; limits-saved, limits-unsaved, limits-saving, limits-just-saved, limits-error; models-normal, models-picker-open, models-missing; spend-nobody, spend-near-cap, spend-at-cap; jobs-full, jobs-chain, jobs-failed-open, jobs-filter-open, jobs-filtered-empty, jobs-empty, jobs-loading, jobs-load-error, jobs-cancel-confirm, jobs-cancel-chain; toasts. 31 frames, each a direct section.sec child of the .page column, 1280 and 390 side by side.
Checks run: pnpm mockups exit 0; pnpm mockups:lint passes; pnpm lilnas secrets verify prints only "ok" lines. The tdr-bot lint, type-check and jest checks were not run (only docs/ mockup files changed); the runner reruns them.
I looked at 11 of the 31 frames in a headless browser at both widths and fixed what I saw (duplicated error lead, long URL overflow in the request pre, chain heading). The other 20 were not inspected visually.
Decisions recorded here (not asked, since the run is unattended):
- Status switch, access add/remove and default-model picks act immediately with a toast; only Limits has a Save row (status line reuses Settings' settingsStatus).
- Each chain step is its own job row; opening either lists all steps in order. "Waiting on earlier step" appears on step 2.
- Cancel appears on waiting-for-a-yes, fetching, waiting-on-earlier-step and running rows. Dialog copy: "Cancel job" / "Keep it".
- Cancel dialogs say "MuAPI may still bill work it already started"; that hedge is unverified against MuAPI's behaviour, so confirm it or cut it at H2.
- "Expired" is drawn as a confirmation that nobody answered within 30 minutes (plan: confirmations live 30 minutes on the job row).
- Spend shows the bot's estimates with a footnote that the MuAPI balance is what was really charged (plan: residual risk).
- Model prices are MuAPI catalog base prices fetched 2026-12-12, shown as "from $X per image/second".
- The index.pug card list is driven by src/data/index.mjs, so the new card was added there, with a one-word edit to index.pug's intro line.
- The empty Jobs state has no action button (voice.md asks for one; nothing on this page fits).
- Anything the T-tasks that build the real page need: the API shapes implied are jobs list with filters (status, person) and "load more" paging (12 of 47), balance read that can fail independently, access list with owners read-only, default model per task with a catalog-missing flag.

### 2026-12-12 · T10 · done
- `GENERATION_ALLOWED_USER_IDS` was not in `EnvKeys`, so I added that one line to `apps/tdr-bot/src/env.ts`. That file is outside the task's own files. The variable is not yet in `apps/tdr-bot/.env.example` or `.env.prod`, and I did not touch either.
- `GenerationSettings` and `GenerationSettingsPatch` are zod-inferred types, not hand-written interfaces. The shapes match the spec. The patch type is strict, so unknown keys are rejected. `defaultModels` in a patch may be partial and is merged over the current value, and `allowedUserIds` replaces the whole list.
- `GenerationSettingsError.issues` is a list of `{ path, message }`, with a dotted path such as `defaultModels.text-to-video` or `allowedUserIds.1`.
- The clock is the second constructor argument, `{ now?: () => number }`, injected through `@Optional() @Inject(GENERATION_SETTINGS_OPTIONS)`. The Nest module only needs to provide `DrizzleService` and the service. It does not need to provide the token.
- A missing row is seeded with `insert … onConflictDoNothing`. `update()` uses `insert … onConflictDoUpdate`, so it also works if the row was deleted. A repaired stored value is never written back.
- `get()` and `updatedAt()` share one cache. `update()` replaces the cache straight away. `isAllowed()` checks the owner IDs first, so an owner never causes a database read.
- `enabled` is not checked by `isAllowed`. The caller reads `enabled` from `get()`.
- `schema.ts` still types `generation_settings.data` as `Record<string, unknown> | null`. I left it, since changing it needs a `plan-impact`.

### 2026-12-12 · T16 · done
Verdict: Instagram links work.
Control (YouTube jNQXAC9IVRw), job Io-lPUuPznOi52tDIIPlh: completed, no error, ~5.7s (createdAt 16:54:25.576Z to completedAt 16:54:31.243Z). File: mp4, H.264 High 320x240 + AAC, 502061 bytes, 19.0s.
Instagram reel https://www.instagram.com/reel/CbLrODBlxCE/ (@nfl), job sP57kFsaharWIqQ1wlxlG: completed on the first try, no error, ~9.0s (16:59:30.062Z to 16:59:39.105Z). File: mp4, H.264 High 720x1280 + AAC LC, 2142093 bytes, 15.0s. media.title "Video by nfl", channel "nfl", platform "Instagram".
Shape: POST /download/videos {url} returns 201 with status "pending"; GET /download/videos/:id returns status "completed" (lowercase) with media.downloadUrls = ["https://storage.lilnas.io/videos/<jobId>/part0.mp4"] (single-element array, one per part), plus media.posterUrl, media.file {resolution, size, fps for YouTube only}, media.sourceUrl. The URL answers 200 video/mp4 with no credentials and supports Range (accept-ranges: bytes). Hostname is storage.lilnas.io (public); storage:9000 inside the network answers 403, so use downloadUrls as returned.
Status values are lowercase ("pending", "completed"); poll for completed/failed/cancelled, not capitalized forms.
Requests without x-discord-* headers are stored with requester null and discordRequester null (no roster registration). Callers that want attribution must send x-discord-user-id and x-discord-username (see apps/download/src/auth/discord-user.ts).
Caveat for the later task: yt-dlp (2026.12.06, in lilnas-download-1) failed on roughly half of the Instagram shortcodes I probed with --simulate (older Wikipedia-cited reels) with "Instagram sent an empty media response" or "content isn't available to everyone". Public reels that resolve exist (NFL, Gap, DNCE, others), so the error text should be surfaced to the user rather than assumed a service fault. I did not run a failing reel through the service, so the job-level error text for an unavailable Instagram link was not observed. Instagram /p/ post links that hold no video fail in yt-dlp with "No video formats found!".
Cleanup: both jobs deleted via DELETE /download/videos/:id (200, downloadUrls cleared, files now 404). Throwaway containers and temp files removed. Nothing committed; tree clean.

No commits: nothing to integrate.

### 2026-12-12 · T8 · done
- Not wired into `app.module.ts`. That is outside this task's files, so the wiring task needs to add `MuapiCatalogService` as a provider.
- The constructor is `(client: MuapiClient, @Optional() options?: { now?: () => number })`. Nest injects `undefined` for the options, so the clock defaults to `Date.now`. Tests pass `{ now }`.
- `list()` keeps only the five task types, enabled and not coming soon. It sorts by family, then price, then name.
- `list({ query })` needs every query word to appear as part of a word in the model's name, family or description. `list({ family })` ignores case and punctuation.
- `get(name)` looks in the filtered list, so a coming-soon or disabled model returns null.
- `detail()` calls `client.getModel` for any name, listed or not. A cold failure, such as MODEL_NOT_FOUND, is not remembered.
- `size()` counts the filtered list, not the raw 920 models.
- Cache rules: the list lives 6 hours and details 1 hour per model. After that, callers get the old value while one shared background fetch replaces it. A failed refresh keeps the old value and is not retried for 60 seconds. With nothing cached, the failure propagates and the next call tries again. Failed background refreshes are logged as `warn`.
- `resolve()` order:
  1. A query whose letters and digits equal a model's name is `exact`, whatever the task type. If several names collapse to the same string, the literal name wins, then the preferred task type, then the cheapest.
  2. Otherwise each query word scores 10 for an equal word in the name or family and 5 for a partial match.
     - A partial match is a word of 3 or more letters inside a longer word, like "wan" inside "happywan".
     - Each name word the query never mentioned costs 1, and a match on the preferred task type adds 3.
  3. Models within 5 points of the best are candidates. Ties go to the cheaper model. One candidate is `exact`, two to five are `ambiguous`, and none is `none` with the 3 cheapest models of the task type (or of all types).
  4. The preferred task type only reorders. It never excludes models.
- The brief's cases hold against the fixture:
  - "wan video edit" is ambiguous between `wan2.7-video-edit` and `happywan-prime-video-edit`.
  - "flux schnell" is exact.
  - "happy horse video edit" is exact `happy-horse-1.1-video-edit`.
  - "banana unicorn" is none.
- The fixture has no disabled models, so the disabled-model test adds one to a copy of the catalog.
- The fixture has 37 models and 32 are listable. Four are other categories, and `flux-3-image-to-image` is coming soon.
- `families()` returns `{ family, count, fromUsd }` sorted by family name.

### 2026-12-12 · T14 · done
appendToThread({ channelId, messages, followUp? }) takes withThreadLock(threadIdFor({channelId})), reads state with getState, then calls app.updateState(config, { messages: [...messages, ...pruneHistory(existing+new)], pendingFollowUps? }, 'finalize'). The 'finalize' asNode leaves the thread finished, so the next turn starts at the router.
pendingFollowUps is a plain last-value channel, so the method writes back the merged map: existing entries kept, [userId] replaced with { skill, data, createdAt: Date.now() }. Without followUp it doesn't write the channel.
Messages without an id get randomUUID(), as the skill node does. Callers needn't set ids.
Expired follow-ups are not dropped on append (only turns drop them). The 5-minute TTL is measured from createdAt, so a background job's question is live for 5 minutes after the append.
Tests that run several turns on one thread must mock nanoid with a counter, as llm-orchestration.integration.test.ts does. The global mock gives every human message the same id and each turn overwrites the earlier ones.

### 2026-12-12 · T9 · done
All seven functions are implemented as specified, and I added the extras below.

Decisions I made:
- `FieldSpec` gained two optional flags. `endFrame` marks `last_image` and `end_image_url`. `unsupportedMedia` marks audio, mask and other media-looking fields. `describeFields` leaves out both media and unsupported fields.
- Unsupported-media detection is by name suffix (`_url`, `_urls`, `_list`) plus the plural words `images`, `videos`, `audios`, `masks` and `files`, and by a non-standard `field` hint. Bare words are deliberately not matched, because happywan's `audio` is a boolean.
- End-frame slots count toward image capacity. Placement fills them only after `image_url` and `images_list` are used up.
- If a required `image_url` has no source image, the first reference image takes it, even when `images_list` exists. The task text only covered models with no `images_list`.
- Failure sentences:
  - "<model> takes no reference images", "<model> takes no reference videos" and "<model> takes only one source video".
  - "<model> takes no source image" and "<model> takes no source video".
  - "<model> takes at most N reference images".
  - "this model needs a source video" and "this model needs a source image" (also used when a required `images_list` is empty).
  - "<model> requires <field>, which this bot cannot fill in".
- `mediaCapacity` and `mediaCapacityFromList` return max 0 and required false for both kinds when a required media field is unsupported. The list version assumes `images_list` holds 4, since the list entry has no `maxItems`.
- `buildBody`:
  - Values for media fields are ignored, so only `placeMedia` output can set them.
  - Null and undefined values count as not given.
  - It also coerces `'true'` and `'false'` strings for boolean fields.
  - Issue messages are full sentences that include the field name, for example "width must be at most 2048".
- `findAlternatives`:
  - It also excludes a model that requires a media kind the user is not supplying.
  - Sort order is same family, then cheapest, then name. The category is already equal, so the "same task type" tier is the filter.
  - The default limit is 5.
  - For video plus one reference image near happywan, it returns `wan2.7-video-edit` ($0.10), then `happy-horse-1.1-video-edit` ($0.70).
- If a schema has no `properties`, `parseInputSpec` falls back to the list entry's `input_fields` as untyped fields.

### 2026-12-12 · T11 · done
- Constructor is `(MuapiClient, GenerationJobsRepository, GenerationSettingsService, @Optional() @Inject(GENERATION_GUARD_OPTIONS) { now? })`. The Nest module must provide the first three; the options token is optional and only tests use it, to fake the clock. `precheck` reads `client.configured` for `not_configured`.
- `precheck` order: not_configured, disabled, not_allowed, user_concurrency, total_concurrency. `decide` re-runs disabled and not_allowed only (not concurrency), then the cap, then the threshold. `estimate_failed` is in `Refusal` but the guard never returns it. Callers catch the error from `price` and build that refusal themselves.
- Rolling 24 hours is `now - 24h` passed to `spentSince`. The cap refuses only when spent + cost is strictly over `dailyCapUsd`, so landing exactly on the limit runs. `confirmed` skips only the threshold, not the cap. `lengthUnknown` always asks when not confirmed.
- Decision beyond the spec: `price` leaves a positive `duration` already in the body alone in every case, including when the length is `'unknown'` (one estimate, `lengthUnknown: false`). That duration is what MuAPI bills, so probing 5 and 10 seconds would overwrite the user's value.
- A known length is `max(1, ceil(sec))`, then clamped to `maxDuration`. In the unknown, per-second case the 60-second cost is clamped to `maxDuration` too. The note states the clamped seconds, and the estimate reuses the 5- or 10-second probe when the clamp lands on one.
- Costs and `perSecondUsd` go through `roundUsd`. Message text is lower case, amounts go through `formatUsd`, and the cap message is "that would take you over today's $10.00 limit ($7.40 used). you have $2.60 left." (`formatUsd` gives `$10.00`, not `$10`.) The not_allowed message names nobody.

### 2026-12-12 · H1 · approved
Approved as written: key (T4), generations bucket (T5), paid probe up to $0.25 (T7). Seed GENERATION_ALLOWED_USER_IDS with the user's Discord user ID: 218579527041941507

### 2026-12-12 · T5 · done
H1 approved as written (bucket `generations`, 30-day expiry); applied to production storage (lilnas-storage-1) with mc via MC_HOST env aliases, nothing written to mc config.
- Bucket `r/generations` created (did not exist). Anonymous policy: s3:GetObject only on arn:aws:s3:::generations/* for principal *.
- Lifecycle: no prior config; one rule dcf4bm08hnrkrvnd863g, 30 days, enabled.
- Service account `lilnas-tdr-bot` (access key WMRW…, parent user jeremy): policy replaced with old statements plus ListBucket/GetBucketLocation/ListBucketMultipartUploads on arn:aws:s3:::generations and GetObject/PutObject/DeleteObject/AbortMultipartUpload/ListMultipartUploadParts on arn:aws:s3:::generations/*.
- OLD POLICY (rollback): {"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::videos"]},{"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::videos/*"]}]}
- Verified with tdr-bot's own key: PUT generations/probe/e8934134c5c7.txt OK, read back matched, PUT to videos refused (Insufficient permissions). Anonymous GET of probe = 200, anonymous GET https://storage.lilnas.io/generations/ = 403, anonymous PUT = 403. Probe deleted (public URL then 404); bucket empty; no temp files left in the container or on the host.
- Rollback: restore old policy via `mc admin user svcacct edit r <key> --policy <file with old JSON>`; remove bucket via `mc rb --force r/generations`.
- Public object URLs are https://storage.lilnas.io/generations/<key>; tdr-bot should use endpoint/credentials it already has (MINIO_ACCESS_KEY / MINIO_SECRET_KEY), bucket name `generations`.

No commits: nothing to integrate.

### 2026-12-12 · T4 · run worktree has uncommitted changes
This is not a merge conflict. T4 is done and verified, but its integration couldn’t start: the run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation` has uncommitted changes to tracked files nobody on the run owns:

- `docs/features/tdr-bot/designs/generation.html`
- `docs/features/tdr-bot/designs/src/data/generation.mjs`
- `docs/features/tdr-bot/designs/src/mixins/generation.pug`
- `docs/features/tdr-bot/designs/src/pages/generation.pug`

Integration waits until they are gone. Commit them onto the run branch (**Commit to run branch**), discard them (**Discard changes**), or clean them up yourself and press **I cleaned it up**; then the integration is retried. Skipping the task is also an option, but these changes would still block the next one.

### 2026-12-12 · T4 · conflict: manual_resolved
This is not a merge conflict: the run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation` had uncommitted changes to `docs/features/tdr-bot/designs/generation.html`, `docs/features/tdr-bot/designs/src/data/generation.mjs`, `docs/features/tdr-bot/designs/src/mixins/generation.pug`, `docs/features/tdr-bot/designs/src/pages/generation.pug`, so the integration couldn’t start.

The run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation` was cleaned up by hand.

The four mockup files are now committed on the run branch (62d778bd, slimming the generation mockup for phone review); the run worktree is clean apart from the runner's plan files.

### 2026-12-12 · T4 · done
Ran: step 1 (key was not yet in .env.prod; read from the GPU box, balance 200, dotenvx set), step 2 (no sandbox key existed; created via POST /api/v1/keys, written to /home/jeremy/lilnas/apps/tdr-bot/.env.dev, balance 200), step 3 (allowlist set from H1's ID), step 4 (secrets verify rc=0, commit with only encrypted: values), step 5 (README section).
Skipped as already done: nothing.
A first sandbox-key create call lost its secret (my mistake); that key (id 361465) was deleted via DELETE /api/v1/keys/361465 (200) and recreated. Keys on the account now: content, lilnas, tdr-bot-dev.
The GPU box is awake now (woken for this task).
MuAPI key endpoints observed: POST /api/v1/keys returns JSON with api_key, id, name, is_test, message; GET /api/v1/keys lists keys without secrets; DELETE /api/v1/keys/{id} works.
No key value appears in the diff or in these notes.

### 2026-12-12 · T35 · done
Added "### Storage setup" under "Image and video generation (MuAPI)" in apps/tdr-bot/README.md: what exists, one pasteable bash block to recreate the bucket, anonymous policy, 30-day expiry rule (`mc ilm rule add --expire-days 30`) and the lilnas-tdr-bot service account policy, both policy documents as json blocks, and a verification block.
Live state read from lilnas-storage-1 matches T5's result: anonymous policy is only s3:GetObject on arn:aws:s3:::generations/*; one enabled rule, 30 days; the service account policy is the old videos statements plus generations bucket-level (GetBucketLocation, ListBucket, ListBucketMultipartUploads) and object-level (AbortMultipartUpload, DeleteObject, GetObject, ListMultipartUploadParts, PutObject) statements. No differences, so no defects.
I changed nothing on production storage, and the verify block was not run against it (its probe writes would change storage). The README holds no key ID, secret key or root credentials; the commands read them from the container environment and apps/tdr-bot/.env.prod.decrypted. Prettier -c exits 0; secrets verify and mockups:lint pass. lint, type-check and jest were not run because only a README changed.

### 2026-12-12 · T7 · done
Paid probe finished. No defects; balance delta 0.0956 USD against the 0.25 limit.
Balance before 60.892608, after 60.797008. Sum of the five estimates 0.1112; the four completed jobs charged 0.0956 (2 x 0.0078 image, 2 x 0.04 video); the failed job was refunded.
Request ids and results:
- image, storage link: 8012d84a-ac47-4421-b6fb-e6742ff18533, completed, 7.4 s
- image, Discord link: 2ed5de11-1da9-4804-b5db-a21713390d0a, completed, 6.8 s
- video, storage link: e5519ac7-0753-4f81-b0a2-a091a7d85090, completed, 14.1 s
- video, Discord link: f703e5f0-158d-4b66-8407-8c5db351dea7, completed, 13.5 s
- missing link: 634e7924-193c-41d2-9507-226d2aac3047, failed in 3.5 s.
Findings later tasks branch on:
- storage.lilnas.io links work as image and video inputs.
- Discord CDN links, with the signed ?ex=&is=&hm= query string, work as image and video inputs.
- Estimate-cost response key is `cost` (not estimated_cost) and runs above the charge for the image model: 0.0104 vs 0.0078 charged. For video-background-remover the estimate and the charge were both 0.04 (the catalog lists 0.01).
- Submit response: {request_id, status: processing, cost: {amount_usd, amount_credits, bonus_credits_used, refunded}}.
- Completed result: id, model, inputs, outputs[] (URLs), urls.get, has_nsfw_contents[], status, created_at, expires_at (30 days), error (""), executionTime and timings.inference (both look like milliseconds), cost {amount_usd, amount_credits, bonus_credits_used, refunded}. The result model field read "unknown" for the video model.
- A bad input link is accepted at submit (200, status processing). GET /predictions/{id}/result then returns HTTP 400 with body {"detail":{"id","status":"failed","error":"Invalid value for 'referenceImages[0]' parameter. Failed to transfer the provided image. ..."}}. The client must parse detail.status and detail.error from the 400 body. Response headers x-muapi-cost-refunded: true, x-muapi-cost-usd: 0.000000, x-muapi-cost-credits: 0; balance did not move for that job.
- Outputs are on https://cdn.muapi.ai/outputs/generated/<id>_<hash>.<ext>: image/png (about 3.1 MB for a 1:1 edit) and video/mp4 (requested webm_vp9 but the URL ends in .mp4 and the server serves video/mp4).
- GET /account/balance returns {balance, bonus_balances, topup_totals, currency, email, web_safety_forced}; responses also carry an x-account-balance header.
Cleanup: probe objects removed from generations/probe/, Discord message deleted (204), temp dir removed, worktree clean. No key value was printed or stored.

No commits: nothing to integrate.

### 2026-12-12 · T6 · done
Live test result: Tests: 13 passed, 13 total (MUAPI_LIVE=1, sandbox key, --runInBand).
Checks: lint and type-check clean; jest on src/generation src/llm src/messages src/api src/app src/components src/commands/__tests__ gave Tests: 1086 passed, 1086 total; secrets verify and mockups:lint pass.

Client fix: MuapiModel.endpoint is now built as /api/v1/<endpoint_url> when the catalog gives endpoint_url, else the catalog `endpoint`. 48 of 921 models list an `endpoint` that 404s (flux-schnell: /api/v1/flux-schnell 404, /api/v1/flux-schnell-image works). endpoint_url routes exist for every model; 15 models also answer on the catalog endpoint. The mmaudio-v2 models (2) have a slash in endpoint_url, so ENDPOINT_PATTERN now allows one extra segment, still refusing "." and ".." segments. Class, method names, parameter lists and result types are unchanged. Tasks must submit to detail.endpoint / model.endpoint from the client, never to a path built from the model name.

Findings:
- Submit: 200 {"request_id","status":"processing","cost":{amount_usd,amount_credits,bonus_credits_used,refunded}}. Headers include x-sandbox-key: true, x-account-balance, x-account-plan, x-muapi-cost-usd.
- Result: 200 {"id","status":"completed","outputs":[url],"cost":{...}}; image models also send "images" (copy of outputs). Unknown id: 404 {"detail":{"error":{"code":"REQUEST_NOT_FOUND"}}}. No error field was observed on any result.
- Validation: none. flux-schnell-image without prompt, or with {}, returns a normal 200 job.
- Timing: zero. The first poll (~0.23 s after a ~0.3 s submit) is already completed. "processing" was never observed, so result-processing.synthetic.json is documented-shape, not recorded.
- Output URLs: https://d3adwkbyhxyrtq.cloudfront.net/...; images always muapi/homepage/flux-schnell.avif; the video model (wan2.2-5b-fast-t2v) always the same .mp4 under webassets/videomodels/; happywan-prime-video-edit returned an .avif, not a video.
- Upload: POST /api/v1/upload_file multipart "file" gives {"url":"https://cdn.muapi.ai/outputs/generated/<hex>.png"}.
- Balance: {"balance":<number>,"bonus_balances":{},"topup_totals":{},"currency":"USD","email":"...","web_safety_forced":true}. The email is replaced in the fixture.
- Wrong or missing key: 403 {"detail":"Not authorized: missing or invalid credentials","error":{"code":"FORBIDDEN","message":"..."}} on every keyed call.
- 429: polling one job 30 times at 1 s intervals returned 200 every time.
- Sandbox vs real: keyed responses carry x-sandbox-key: true. Nothing else in the body distinguishes them. The client does not read headers.
- Balance is account-wide: it moved from about 60.89 to 60.80 during the session although sandbox calls cost 0, and T4 recorded 200, so something else (probably the real key) spends from it.
- Estimates: happywan-prime-video-edit with video_url and duration 5 gives 0.75, duration 30 gives 4.5; without duration it gives 0.75.
- The live test lives in the file the task named and is skipped unless MUAPI_LIVE=1 and MUAPI_SANDBOX_API_KEY are set. `pnpm test:live` does not set MUAPI_LIVE, so it skips this file.

### 2026-12-13 · H2 · approved
Approved.

### 2026-12-15 · Phase 1 · review cycle 1
Pass 1 (T12): T12 adds the `generation` model role (default gpt-6.1-sol) consistently across roles.ts, catalog.ts, the settings schema, the settings service merge, the API, the settings page and DefaultLlmClient role resolution. Every test case the task asked for is present, and no defects were found.
Pass 2 (T2): T2 adds the generation_jobs and generation_settings tables, a migration generated by drizzle-kit, the shared types, money helpers and GenerationJobsRepository, all as the task body asks, with query-shape tests for every method. One P2: the admin list's createdAt cursor loses microseconds and can skip a job created in the same millisecond.
Pass 3 (T13): T13 carries attachments and reply context from the Discord handler through sendMessage, graph state and SkillInput as specified, stores URL-less StoredMedia on the human message, and adds a code-built router line; all required tests are present. One P2: the router line never pluralizes counts.
Pass 4 (T1): T1 (MuAPI client, schemas, errors, env keys, fixtures, tests) matches its task body; every hunk read and no P0/P1/P2 defect found. A few docs-only parsing choices are noted as suspicions or declined items.
Pass 5 (T15): T15 adds an MP4/MOV length reader over range reads (http with a host list, and MinIO) and link classification, with thorough tests. One P1: a movie header that stores a length of 0 (fragmented MP4) comes back as 0 seconds instead of null, which would price per-second jobs at $0. One P2: truncated objects read from storage throw instead of returning null.
Pass 6 (T3): T3 is a mockup-only change: the generation page sources, nav link, index card and the regenerated HTML. All 31 frame ids render as section.sec frames at both widths, there is no script, and every kit option used exists. Coverage is partial because the ~1 MB of generated HTML bodies were checked with greps, not read hunk by hunk. Only P2 notes on the copy and the sample data.
Pass 7 (T10, T8): T8 (MuAPI catalog service) and T10 (generation settings service) match their task bodies, and the tests cover each listed case. The only finding is a P2 lost-write window in GenerationSettingsService.update.
Pass 8 (T14, T9): T14's appendToThread is correct and fully tested: it uses the same per-channel lock as sendMessage, writes via updateState as 'finalize', gives messages ids, prunes, and merges follow-ups. T9's request builder follows the spec; the findings are two P2 edge cases (an empty-string value deletes a schema default, and findAlternatives can offer a model it cannot fill when nothing is supplied) and one suspicion about how media fields are classified.
Pass 9 (T11): T11's guard matches the task: precheck order, the price branches, the cap (strictly over refuses), the threshold (at refuses to auto-run) and confirmed skipping only the threshold all match, and the caller's body is never changed. No defects found.
Pass 10: Pass 10 is one commit outside any task (62d778bd). It slims the generation admin mockup by merging small states into strip frames and gathering the 390 views into two phone frames. It touches only mockup sources and the generated HTML, and I found no defects. Coverage is partial: I read every Pug and data hunk, but checked the generated generation.html by rebuilding it (byte-identical to the commit) instead of reading each line.
Pass 11 (T4, T35, T6): Pass 11 (T4, T35, T6). The client changes (endpoint_url, the endpoint check that blocks dot segments), fixtures and live test look correct, and the env values are encrypted. One P1: the README's restore and check commands never export AK/SK, so docker exec passes empty values into the container and both blocks fail.
Seams pass: Seams pass over Phase 1: the shared types, statuses, settings fields, env keys and orchestration call sites agree across tasks. Only three P2 mismatches remain (extension sets, a mockup validation rule the backend lacks, and spend caption wording), plus one suspicion about 'preparing' jobs and the 24-hour cap.
Consolidation: Consolidated 12 passes over Phase 1 into 13 distinct findings: two P1s (a movie header length of 0 returned as 0 seconds instead of null, which prices per-second jobs at $0; README storage recreate and check blocks that never export AK and SK) and eleven P2 notes in the code and the mockup.

- F1 · P1 · A length of 0 in the movie header comes back as 0 seconds, not null — apps/tdr-bot/src/generation/media/media-duration.ts:125 → R1
- F2 · P1 · README storage recreate and check blocks never export AK and SK — apps/tdr-bot/README.md:183 → R2

Notes:
- F3 · P2 · Settings update() merges onto a cached snapshot, so a concurrent or recent change can be overwritten — apps/tdr-bot/src/generation/settings/generation-settings.service.ts:115
- F4 · P2 · An empty-string value wipes a schema default in the request builder — apps/tdr-bot/src/generation/request/request-builder.ts:417
- F5 · P2 · findAlternatives offers models it cannot fill when no media is supplied — apps/tdr-bot/src/generation/request/request-builder.ts:507
- F6 · P2 · Truncated objects in storage throw instead of returning null — apps/tdr-bot/src/generation/media/media-duration.ts:128
- F7 · P2 · Attachment and link media extension sets disagree — apps/tdr-bot/src/generation/media/links.ts:9
- F8 · P2 · The per-person ≤ overall concurrency rule shown in the mockup is not enforced — apps/tdr-bot/src/generation/settings/generation-settings.service.ts:109
- F9 · P2 · Admin list cursor can skip jobs created in the same millisecond — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts:316
- F10 · P2 · Router media line does not pluralize — apps/tdr-bot/src/messages/message-media.ts:124
- F11 · P2 · Mockup spend and cancel copy disagrees with what the cap counts — docs/features/tdr-bot/designs/src/data/generation.mjs:96
- F12 · P2 · A waiting chain step in the mockup shows a 'Request sent' body — docs/features/tdr-bot/designs/src/data/generation.mjs:265
- F13 · P2 · The at-cap caption disagrees with the meter threshold, and a dl holds an h4 — docs/features/tdr-bot/designs/src/mixins/generation.pug:330

Suspicions:
- Limits are checked before the job is counted: preparing jobs are not charged, and concurrency is not re-checked on confirm — apps/tdr-bot/src/generation/generation.types.ts:56 · ACTIVE_STATUSES includes 'preparing' but CHARGED_STATUSES does not, so jobs that pass decide() and sit in preparing are not seen by spentSince(). The guard also checks concurrency only in precheck, before a confirmation that can stay open for minutes. Two $8 requests could both pass a $10 cap, and several confirmed requests could exceed maxConcurrentPerUser. · confirm by: In Phase 2's skill and poller, check whether decide() runs before the job leaves 'preparing' and whether precheck runs again after a 'yes'. If not, add 'preparing' to CHARGED_STATUSES or re-check the cap and concurrency at submit.
- A mention-only message with an attachment reaches the LLM with empty text — apps/tdr-bot/src/messages/handlers/chat.handler.ts:90 · A mention plus an attachment becomes a HumanMessage with content '' sent to router.classify and the chosen skill. No skill reads media yet, so chat answers an empty prompt, and a provider could reject empty user content. · confirm by: Send a mention plus an image in dev and check that the OpenAI call succeeds and the reply makes sense.
- Balance coerce turns null or empty into 0 USD — apps/tdr-bot/src/generation/muapi/muapi.schemas.ts:222 · z.coerce.number() turns balance: null or "" into 0, so the ?? raw.balance_usd fallback never runs and the admin page would show $0 instead of failing. · confirm by: Check the sandbox /api/v1/account/balance response for a null or string balance. If it can be either, use z.number() plus an explicit string parse.
- A 206 answer is trusted without checking its Content-Range — apps/tdr-bot/src/generation/media/media-duration.ts:236 · read() buffers the whole 206 body and does not check that Content-Range starts at the requested offset. A server answering an open or shifted range would download more than asked or misalign the box walk. · confirm by: Stub fetch to answer 206 with 'bytes 0-999999/1000000' to a request for bytes 100-107.
- The schema field hint is checked before the unsupported-name rule — apps/tdr-bot/src/generation/request/request-builder.ts:64 · classifyMedia checks the field hint first, so a reference_video_url or mask_url field that carries field: 'video' or 'image' becomes a usable slot, although the spec lists those names as unsupported. The source video could be placed there and video_url left empty. · confirm by: Check live MuAPI schemas for models with reference_video_url, mask_url or *_image_url fields that carry a field hint.
- A NaN or non-finite source length would be sent as the duration — apps/tdr-bot/src/generation/guard/generation-guard.service.ts:155 · Math.max(1, Math.ceil(NaN)) is NaN, so the estimate body would carry duration: null. Nothing guards against a caller passing a bad number instead of 'unknown'. · confirm by: Check that the skill passes only finite numbers or 'unknown' from readMp4DurationSec.
- The confirmation lifetime in the mockup may not be 30 minutes — docs/features/tdr-bot/designs/src/data/generation.mjs:416 · The expired copy says nobody said yes within 30 minutes, but the plan gives SkillOutput.followUp a 5-minute TTL. · confirm by: Check the task that owns confirmations (T11 or later) for the confirmation lifetime.
- Submit paths built from endpoint_url are checked only against fixtures — apps/tdr-bot/src/generation/muapi/muapi.schemas.ts:44 · runEndpoint prefixes /api/v1/ to endpoint_url without checking it. An entry with a leading slash or more than two segments would be refused at submit (failing safe), which leaves that model unusable even if its endpoint works. · confirm by: Run the endpoint check against the full live catalog of about 921 models.

Spec check:
- missing: add a recorded fixture for each keyed call (submit, result while processing, …) (apps/tdr-bot/src/generation/muapi/__tests__/fixtures/result-processing.synthetic.json) — The processing fixture is synthetic because the sandbox finished every job before the first poll. It is named and documented as synthetic.
- extra: Provides: (the listed exports of T2, T13 and T10) (schema.ts, message-media.ts, generation-settings.schema.ts) — Also exports raw row types, MediaKind, toStoredMedia, describeMedia, SETTINGS_CACHE_MS and the per-key schemas. No behaviour change.
- extra: listByStatus(statuses, limit?) (apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts) — Orders oldest first; the spec gave no ordering.
- extra: Running, waiting and fetching rows have a Cancel action (docs/features/tdr-bot/designs/src/data/generation.mjs) — 'Waiting for a yes' rows can also be cancelled.
- extra: price: when the length is 'unknown', estimate copies with duration 5 and 10 (apps/tdr-bot/src/generation/guard/generation-guard.service.ts) — A positive duration already in the body skips the probes, as the notes document.
- extra: keep the exported class, method names, parameter lists and result types as they are (apps/tdr-bot/src/generation/muapi/muapi.client.ts) — The endpoint check now accepts a second path segment (for mmaudio-v2). No exported signature changed.
- misunderstood: Walk the top-level boxes by reading each 16-byte header and skipping to the next (apps/tdr-bot/src/generation/media/media-duration.ts) — Reads 8 bytes, plus 8 more only for a 64-bit size, so no payload byte is read. Better than the spec, and the notes explain it.
- unverifiable: Running it again must print "No schema changes" (apps/tdr-bot/drizzle/) — Run pnpm --filter @lilnas/tdr-bot db:generate on the merged branch.
- unverifiable: the page shows every state listed above at both widths (docs/features/tdr-bot/designs/generation.html) — Only 11 of 31 frames were looked at in a browser.
- unverifiable: Take the Discord user ID from H1's note … dotenvx set GENERATION_ALLOWED_USER_IDS (apps/tdr-bot/.env.prod) — Encrypted. Decrypt it and check that it matches H1's ID.
- unverifiable: Proven by … a 200 from the balance endpoint with each key; submit/result/upload/balance shapes (MuAPI account; muapi.schemas.ts) — Rests on the T4 and T6 notes, and the live run used only the sandbox key. Whether a cancelled job is still billed is also unverified.
- unverifiable: Later callers: constant host list for httpRangeReader, price errors turned into estimate_failed, GENERATION_BUCKET defaulting to `generations` (later-phase skill and delivery tasks) — Check that each caller passes DISCORD_MEDIA_HOSTS (never hosts from extractLinks), catches price errors, and applies the bucket default.

Declined to judge:
- The generated *.html mockup bodies (about 1 MB of Tailwind CSS and markup) were not read line by line — Build output. Pass 6 checked them with greps for frame ids, scripts, undefined/NaN and nav links, and Pass 10 rebuilt generation.html and got a byte-identical file.
- The generation guard is not registered in a Nest module yet — The T11 notes say a module must provide it, and wiring it is outside this phase's task files.
- appendToThread is not idempotent when a caller retries without message ids — This belongs to the caller (the poller), which comes in a later phase.
- Forwarded messages keep attachments in messageSnapshots, which are not collected — The task did not ask for it, and a fetch failure there is logged and ignored as required.
- submit posted to endpoint (/api/v1/<name>) rather than endpoint_url in T1 — The T1 task body mandated it, and commit 2cff466c (T6) fixes it.
- parseStorageUrl: an encoded slash or %2e%2e can put '..' in a key — The bucket comes from its own segment and S3 keys don't traverse. Which buckets are allowed is the consumer's job.
- MediaKind is declared again in message-media.ts instead of imported from generation.types.ts — The two definitions are identical today, so this is duplication, not a disagreement.
- The other tdr-bot mockup pages were not rebuilt and their inlined shared CSS is stale — None of those pages uses the changed classes; the next mockup build refreshes them.

Checked:
- Places that list the model roles by hand would miss generation — apps/tdr-bot/src (MODEL_ROLES, ModelRole, settings page): Only settings/page.tsx lists them by hand and it now includes generation. API and service validation iterate MODEL_ROLES, and DefaultLlmClient resolves the role.
- The migration chain matches the previous snapshot — apps/tdr-bot/drizzle/meta/0007_snapshot.json: 0008's prevId equals 0007's id.
- Timestamps without time zone compared with times computed in JS — tdr-bot Postgres servers (prod and dev): Both servers have timezone = UTC.
- The compare-and-set in transition is atomic — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts: A single UPDATE with id AND status IN … RETURNING, so there is no gap between check and act.
- additional_kwargs.media leaking into the OpenAI payload, or media persisting across turns — @langchain/openai converters; apps/tdr-bot/src/llm/graph/state.ts: The outbound conversion copies only specific keys. Media is an UntrackedValue that is not checkpointed, and a test shows it is gone on the second turn.
- The dev container picks up the live MuAPI key from .env.prod.decrypted — apps/tdr-bot/deploy.dev.yml: NODE_ENV is pinned to development, so muapiOptionsFromEnv picks the sandbox key unless MUAPI_USE_LIVE_KEY=true.
- The MuAPI key leaks into errors, the diff or fixtures — apps/tdr-bot/src/generation/muapi/muapi.client.ts; .env.prod; fixtures: Response and network error text is redacted (tested), the new env values are encrypted, the balance fixture's email is redacted, and no fixture holds a key.
- appendToThread and sendMessage use different thread locks, or the T13 and T14 edits to llm-orchestration.service.ts collided — apps/tdr-bot/src/messages/llm/llm-orchestration.service.ts: Both use withThreadLock(threadIdFor({channelId})). The merged file keeps both the media and replyTo flow and appendToThread.
- The guard (T11) and the settings and repository APIs (T10, T2) disagree — generation-guard.service.ts, generation-settings.schema.ts, generation-jobs.repository.ts: All settings fields exist, and countActive(userId?) and spentSince(userId, since) match their callers. The defaultModels keys match TASK_TYPES.
- The changed contract of model.endpoint, now built from endpoint_url — apps/tdr-bot/src/generation/request/request-builder.ts:149; fixtures/models.json: The only consumer takes detail.endpoint from the parsed model. All 37 fixture models resolve and pass the endpoint check.
- Generated mockup HTML edited by hand — docs/features/tdr-bot/designs/generation.html: A rebuild at HEAD gives a byte-identical generation.html.
- env() with '' as the default for GENERATION_ALLOWED_USER_IDS — packages/utils/src/env.ts: It returns '' (it throws only on null or undefined), so an unset variable means no owners.

### 2026-12-15 · R1 · done
readMvhdSeconds now returns null for duration 0 or all ones (0xFFFFFFFF v0, 2^64-1 v1). Four regression tests added and verified failing before the fix. Optional mvex/mehd fragment_duration fallback not implemented; callers that get null from readMp4DurationSec already handle "unknown length".

### 2026-12-15 · R2 · done
README recreate and check blocks now `export AK` / `export SK` before `docker exec -e`, with an empty-variable guard inside the container scripts. The regression test runs the README's bash blocks against a fake docker that mimics `-e NAME` semantics (fails on an unexported variable) and a fake curl; it failed on the old README and passes now.

### 2026-12-15 · Phase 1 · review cycle 2
Re-review of the cycle 1 remediation. R1 makes readMvhdSeconds return null for a duration of 0 or all ones in both mvhd versions, with four regression tests. R2 exports AK and SK in both README blocks, adds empty-variable guards and adds a test that runs the blocks against a fake docker with the real -e NAME behaviour. The remediation diff adds no new defects.

Earlier findings: F1 fixed, F2 fixed.

Spec check:
- unverifiable: T35: the commands to recreate it, in order, as one fenced bash block that can be pasted on the host (apps/tdr-bot/README.md) — The test checks the blocks against a fake docker only. Nobody has run them against a real rebuilt storage container, which would need a scratch MinIO.

Declined to judge:
- export AK=$(grep ...) hides grep's exit status (ShellCheck SC2155) — The new guard inside the container script catches an empty AK or SK, so the failure still shows.
- storage-readme.test.ts spawns bash with a PATH shim for docker and curl only — Every command the blocks run today is either shimmed or local (grep, cut). The test touches no network or MinIO.
- Optional mvex/mehd fragment_duration fallback in R1 — The finding marked it optional. Callers are told null means unknown length, and the guard then asks the user to confirm.

Checked:
- R2 regression test would pass on the old README — apps/tdr-bot/src/generation/__tests__/storage-readme.test.ts: The fake docker reads ${!name} from its own environment. An unexported AK is not in it, so the old blocks fail. Node's spawnSync skips env entries whose value is undefined, so AK and SK really are unset in the test.
- README path resolution in the test — apps/tdr-bot/src/generation/__tests__/storage-readme.test.ts: From src/generation/__tests__, '../../..' resolves to apps/tdr-bot/README.md. The test also asserts it finds exactly two docker exec blocks.
- R2 README blocks still pass no secret on a command line — apps/tdr-bot/README.md: AK and SK go through -e NAME from the exported environment. The root credentials are read inside the container.
- v1 all-ones detection loses precision through Number() — apps/tdr-bot/src/generation/media/media-duration.ts: The check runs on the BigInt (duration64 === 0xffffffffffffffffn) before the conversion, so it is exact.
- R1 regression tests compute the expectation with the code under test — apps/tdr-bot/src/generation/media/__tests__/media-duration.test.ts: No. The tests build the bytes by hand and assert toBeNull. They would fail if the zero or all-ones guard were removed.

### 2026-12-15 · T17 · done
Wiring: the service is not in `app.module.ts`, which is outside this task. The module task must provide `GenerationService`. Its constructor is `(MuapiClient, MuapiCatalogService, GenerationGuardService, GenerationJobsRepository, @Optional() { now? })`. The last argument is for tests only, as in the guard.

Decisions:
- **Charged row before the submit.** A `run` is inserted already as `submitted`, with `nextPollAt` and `muapiRequestId` empty, and only then sent to MuAPI. The 24-hour cap counts only charged statuses, so an `awaiting_confirmation` row would not stop a second request under the same user lock. `listDuePolls` ignores a null `nextPollAt`, so the poller won't pick the row up early.
- **After the send.** Success sets `muapiRequestId`, `submittedAt` and `nextPollAt` to now. A failure sets the row to `failed` with the error text, and the submit is never retried.
- **Stranded rows.** If the process dies between the insert and the submit result, a `submitted` row with no request id and no poll time is left behind. A later sweeper task may want to handle those.
- **Lock scope.** The per-user `async-mutex` lock covers price, decide and the insert (for confirm, decide and the compare-and-set claim). It is released before the MuAPI submit, so a slow call blocks nobody.
- **Confirm.** It runs `guard.precheck` first (allowlist, concurrency) and then `guard.decide` with `confirmed: true`. It claims the row with `transition('awaiting_confirmation' → 'submitted')`. A wrong user, an unknown id, a job no longer awaiting and a lost claim all return `refused` with reason `not_found`. A cap or precheck refusal returns `refused` with the guard's reason and leaves the job awaiting.
- **Cancel.** Allowed from `awaiting_confirmation`, `preparing`, `waiting` and `submitted`, and only for the job's own user. It uses a compare-and-set. It returns null for other users, unknown ids and other statuses (including `delivering`).
- **Input `use`.** An input with no `use` is treated as `'source'` for placement and as the source video for pricing.
- **Duration.** `maxDuration` is the model's `duration` field `max`, or the largest numeric enum value when there is no `max`. `buildBody` already drops any `duration` the model has no field for, and a test checks that.
- **Catalog errors.** A throw from `catalog.detail` returns `{ kind: 'error' }`, and `alternatives` falls back to `[]` if the catalog throws.
- **Page links.** The `kind: 'page'` check in step 3 is the seam where the later `preparing` path goes. `RequestResult` already has the `preparing` kind.
- **Row names.** `userName` is `displayName ?? username`. `costNote` is `price.note ?? null`.
- **Test setup.** `nanoid` is mocked to a constant in the test setup, so the fake jobs table makes its ids unique.

### 2026-12-15 · T20 · done
Checks: lint and type-check pass. The scoped jest run passed 75 suites and 1160 tests. `pnpm lilnas secrets verify` and `pnpm mockups:lint` pass.
- **Not registered:** `GenerationSkill` is not in `skills.module.ts`, as the task says. The constructor takes `MuapiCatalogService`, so the wiring task must provide that service and import whatever module holds it.
- **Metrics file:** I added `'generation.plan'` to `OPERATIONS` in `llm-metrics.service.ts`. This is a file outside the task's list, but the LlmMetrics test failed without it. Later tasks that add LLM operations need the same entry.
- **Plan step:**
  - One call, `generation.plan` with role `generation` and a 30 s timeout. It carries the system prompt, the last 4 non-system history messages with orphaned tool messages dropped, and the message.
  - A code-built line names the media (via `describeMedia`) and a reply, with a quote of the replied-to text cut to 200 characters. The quote is whitespace-collapsed and sits in the system prompt.
  - The skill does not read `followUp` yet, so the next task has to add that.
- **`other`:** returns `{ messages: [], followUp: null, reroute: true }`.
- **Placeholders:** `generate`, `confirm`, `cancel` and `status` are private methods with no parameters. Each returns "…isn't built yet…". The next task replaces them and adds the parameters it needs.
- **`match()`:**
  - It matches `muapi`, or a question that starts with what/which/list/show/tell me/any and says image, video or animation followed by up to two words and then "model(s)".
  - It does not match "the image you sent earlier was pretty funny lol" or "what is the best image format for photos". Both cases are tests.
- **Listings:**
  - The listing code is in `skill.ts` and `format.ts`; no LLM writes the answer.
  - The query is `listQuery ?? modelQuery` with price and quality words dropped (cheap, best, price, model…). If nothing is left, it counts as no query.
  - A query that is exactly a family's name only narrows to that family when the plain query returns more than 15 models. That way "ask for a family" followed by "flux" doesn't loop back to the family list.
  - With no task type and more than 15 results, the reply groups them by task type, using the overview formatter.
  - Every formatter caps its output at 1900 characters by dropping trailing items and adding "and N more".
  - User text echoed in a reply goes through `cleanForReply`, which strips mentions, backticks and angle brackets and cuts it to 40 characters.
  - "Nothing matches" ranks families by bigram similarity to the query and falls back to the biggest ones.
  - If the catalog fails to load, the reply is an apology, and the error is logged as `warn`.
- **Fixture shape:** every fixture model has `dynamicPricing` true, so fixture lines all read "from $X". The fixture has no task type with more than 15 models, so the family-list and over-15 tests use a synthetic 40-model catalog.

### 2026-12-15 · T18 · done
Constructor: (GenerationJobsRepository, discord.js Client, LLMOrchestrationService, @Inject(MINIO_CONNECTION) minio Client). The wiring task has to provide all four. No module wiring was done here, since that is outside this task's files.
Decisions:
- Output numbering: `<n>` in `<nanoid(21)>/<job id>-<n>.<ext>` is the 0-based index in `result.outputs`. The extension comes from the URL path when known, else the response content type, else png or mp4.
- Permanent failures (no retry, row marked failed, user told "that one finished but i couldn't deliver it: ..."): non-https URL or redirect hop, a redirect chain over 5, a declared or streamed size over MAX_OUTPUT_BYTES, and a completed result with no outputs. A gone channel (null, not sendable, or Discord 10003/50001) also fails the job without retrying but sends no message.
- Redirects are followed by hand, and every hop must be https. The 5-minute timeout covers the whole download.
- Transient failures: `deliveryAttempts` is incremented through `repo.update`, the error is rethrown, and the row stays 'delivering'. At MAX_DELIVERY_ATTEMPTS the row goes 'failed' with "delivery failed after N attempts: <reason>", the user is told once on a best-effort basis, and `deliver` returns without throwing. The caller must therefore treat a normal return as "done with this job", and read the row to see the outcome.
- Resume: outputs already on the row are matched by `sourceUrl`. If the message must be sent but the temp file is gone, the file is fetched back from our own bucket with `fGetObject`, so the resent message still has attachments. If the crash fell between send and complete, the thread message is appended again, because there is no way to tell whether the first append happened. The failed-result message does not store `deliveryMessageId`, so a crash between send and transition can post it twice.
- The "you weren't charged" text is only on MuAPI failed/cancelled results. Delivery-side failures don't say it, since MuAPI did finish those.
- Mentions: sends use `allowedMentions: { users: [userId] }` so MuAPI error text can't ping anyone else. Content is cut at Discord's 2000 characters.
- `notify` throws if the channel send fails. It ignores thread-append errors.
- Env is read at delivery time: `GENERATION_BUCKET` (default `generations`) and `MINIO_PUBLIC_URL` (required, trailing slash trimmed). A missing `MINIO_PUBLIC_URL` counts as a retryable delivery failure.
- Temp directory: `/tmp/tdr-generations/<job id>/` is removed in a finally block for completed results.
- Tests write real temp files under `/tmp/tdr-generations` (the fs mock in setup only covers fs-extra) and assert the directory is gone afterwards.

### 2026-12-15 · T19 · done
The wiring task has to provide the service. Its constructor is (GenerationJobsRepository, MuapiClient, GenerationDeliveryService, discord.js Client). `@Interval(1000)` is on `tick(now?)`, the same way ReminderSchedulerService does it; `ScheduleModule.forRoot()` is already in app.module. The service is not added to any module and `running` is not hooked to the health endpoint. `running` is a getter that turns true on the first tick that gets past the not-ready and not-configured guards.

Decisions:
- **Delivery runs beside the loop, not inside it.** `deliver` can take minutes, so the poller starts it without awaiting. A `deliver` that throws is logged and the row stays `delivering`. An in-memory set stops the retry pass from picking up a row that is being delivered right now.
- **Retry timing.** A job handed to delivery, by the poll or by a retry, is not retried for 30 s. After a restart the set is empty, so stuck `delivering` rows are retried on the first tick.
- **Per-poll writes use `transition('submitted', ...)`, not `update`.** The `nextPollAt` and `pollCount` writes do this, so a job cancelled or delivered by someone else is not overwritten. A failed poll (network error, 5xx, 404 or any non-429) sets `nextPollAt` from the normal delay and does not count the poll. A 429 leaves the job's row untouched and ends the batch.
- **Timeout check comes first.** A job older than `JOB_TIMEOUT_MS` (age = now − `submittedAt ?? createdAt`) is failed with "timed out waiting for MuAPI" without one last poll. The user gets "<@id> i gave up waiting on that one after 2 hours. MuAPI may still have charged for it." Only the caller that wins the transition sends it.
- **Missing request id.** A `submitted` row with no `muapiRequestId` is failed with "the job has no MuAPI request id".
- **Pause.** A 429's `retryAfterMs` is used when it is above 0. Otherwise the pause is 5 s, then doubles, capped at 5 min. A successful poll resets the sequence. The pause is measured from the tick's `now`. During a pause the tick does nothing, including confirmation expiry and delivery retries.
- **Spacing.** The 250 ms gap is enforced between every `getResult` call, delivery retries included, and it carries across ticks.
- **Confirmations.** They expire at most once a minute, before polling.
- **Startup.** `onModuleInit` only logs `{ submitted, delivering }` counts, or a warning when MuAPI is not configured.

### 2026-12-15 · T21 · done
Wiring: GenerationSkill is still not in skills.module.ts. Its constructor is now (MuapiCatalogService, GenerationService, GenerationSettingsService), so the module task must provide all three.

Metrics file: I added 'generation.fill' to OPERATIONS in llm-metrics.service.ts. It is outside the task's file list, but the metrics test fails without it, as with 'generation.plan' in T20.

Decisions:
- Order in run(): a valid follow-up is checked before the plan call. An unknown or malformed follow-up is ignored and the turn plans normally.
- Generate: the precheck comes first and its message is the whole reply. After that, a private method refuseEditing() refuses media on the message or reply (input.media), any link in the text, and any task type other than text-to-image or text-to-video. The later editing task replaces that one method. A missing taskType means text-to-image.
- Model choice:
  - A model named by the user goes to catalog.resolve. Ambiguous asks "which one?" with a numbered list of name and price and a pick_model follow-up. None offers up to 3 suggestions and stops.
  - With no model named, it uses defaultModels[taskType].
  - If that name is not in the catalog, it uses the cheapest model of the task type, and the reply starts with a line naming the stand-in.
- Fill step: `operation: 'generation.fill'`, `role: 'generation'`, 30 s timeout.
  - Messages: a system prompt (model name and description, `describeFields` output, the options as lines, retry issues) and the plan's prompt as the human message.
  - Only non-media fields the model has are kept. Null values and unknown names are dropped. URLs (http(s) and www.) are stripped out of string values. `inputs` is always [].
- Invalid: one retry with the issues appended, then "i couldn't work out valid settings for <model> from that…".
- Replies are code-built and capped at 1900 characters. Preparing and invalid results get short fallback texts.
- Incapable alternatives become a numbered list with a pick_model follow-up carrying the same pending request.
- Follow-ups:
  - confirm: a yes calls service.confirm. A no calls service.cancel and says "ok, cancelled. nothing was charged." Anything else reroutes. Yes and no use CONFIRM_YES-style regexes in parse.ts.
  - pick_model: by number, ordinal, or name (exact, or contained in the reply with the longest winning). Anything else reroutes.
- Late confirm/cancel with no follow-up: pendingConfirmation(userId, channelId) is the job acted on; with none the reply is "there's nothing waiting for a yes right now."
- Status: service.recent(userId, channelId), one line per job as "model: state — about $cost — link". The link shows only for completed jobs and comes from outputs[].publicUrl.
- A pick_model for a model since removed from the catalog replies "i couldn't find a model called …".
- The draft's user is { ...input.discord, userId: input.userId }.

### 2026-12-15 · T22 · done
GenerationHealth is exported from apps/tdr-bot/src/api/generation.controller.ts, not api.types.ts; move it if the admin UI should import it from there.
GenerationController injects (MuapiClient, MuapiCatalogService, GenerationJobsRepository, GenerationSettingsService, GenerationPollerService). ApiModule imports GenerationModule and GenerationWorkerModule for them; GenerationWorkerModule exports GenerationDeliveryService and GenerationPollerService. A later task adding admin routes to the controller can inject GenerationService / settings from the same modules.
No constructor needed changing: the @Optional() options parameters (typed as interfaces, so emitted as Object) resolve to undefined under DI.
Router golden data now has 8 generation cases (the fixture test requires at least 6 per skill).
The DI tests replace LLMModule with a fake module in the generation test (its real tree needs the graph and Postgres), and give the skills test placeholder RADARR/SONARR/EQUATIONS env vars because those client factories read env at build time.

### 2026-12-15 · T23 · done
Live test result: Tests: 4 passed, 4 total (MUAPI_LIVE=1, sandbox key, --runInBand, run in lilnas-tdr-dev). Checks: lint and type-check clean; scoped jest Tests: 1370 passed, 1370 total; secrets verify and mockups:lint pass.
Decision: the test works in a scratch Postgres database (created on tdr-dev-db, migrated with apps/tdr-bot/drizzle, dropped in afterAll) instead of the dev app's own tdr_bot database. The running dev app has its own poller on the same database. It would deliver or fail the test's rows against real Discord (fake channel IDs are Unknown Channel), which makes the test racy, and it would also change the dev generation_settings allowlist. The test needs POSTGRES_USER set (true in tdr-dev) and the tdr_bot role may create databases (true: it is the container's superuser). Dev DB was left as found (3 databases before and after, 0 generation_jobs rows, allowlist []).
The test unmocks 'nanoid' and 'minio' (the shared jest setup stubs both) and builds MuapiClient directly with MUAPI_SANDBOX_API_KEY and sandbox: true; MUAPI_API_KEY is never read. Objects the test wrote to production bucket `generations` are removed in afterAll; all three public URLs returned 404 afterwards.
Observed: sandbox jobs complete on the first poll; z-image-turbo returns a .jpeg, kling-v2.1-master-t2v returns an .mp4, both delivered. Discord's attachment file existed at send time (checked by the fake channel). Kling 10 s is estimated at 2.4 USD, so it goes through awaiting_confirmation with the default 0.25 threshold.
Health observed: {"configured":true,"sandbox":true,"enabled":true,"catalogModels":639,"pollerRunning":true,"activeJobs":0}.
Cleanup done: lilnas-tdr-dev stopped, apps/tdr-bot/.env.dev and all *.decrypted removed from the worktree, lilnas-tdr-dev-db left running.

Defects:

- not blocking · Dev container does not build @lilnas/ui, so the admin UI 500s in a fresh worktree · apps/tdr-bot/scripts/dev-container.sh (builds only utils and media)
  GET / 500 in 486ms; next dev: Module not found: Can't resolve '@lilnas/ui' (./apps/tdr-bot/src/components/Provider.tsx); packages/ui/dist did not exist in the worktree until built for the checks. Backend and generation unaffected.

### 2026-12-15 · Phase 2 · review cycle 1
Pass 1 (T17): T17's GenerationService follows the task's order, lock, compare-and-set confirm and no-retry submit, and its tests cover every listed case. The main defect: cancelling a submitted job drops its estimate from the 24-hour spend while MuAPI still bills it, so the cap can be bypassed. Three smaller gaps are around the window between the insert and the end of the submit.
Pass 2 (T20): T20's plan step, match(), PlanSchema and listing formatters do what the task body asks, and every hunk of the slice was read. One P2: the test meant for narrowing to a family never runs that branch. Suspicions cover what the plan prompt may put in the listing search.
Pass 3 (T18): T18's delivery service matches its task body. The copy-then-send-then-complete order resumes correctly from the row, the retry and permanent-failure rules are as specified, and every listed test case is present. Only two P2 notes: a missing Attach Files permission ends in a failed job with no links, and the failure text is misleading when a failed-result message cannot be sent.
Pass 4 (T19): T19's poller matches the spec except in the delivery-retry pass: a 'delivering' row whose fresh getResult fails or is non-terminal is re-fetched every 1 s tick instead of at most once every 30 s, and nothing ever ends it. Polling, 429 pause and doubling, timeout, spacing, startup and the delivery hand-off are otherwise correct.
Pass 5 (T21): T21's text path of the generation skill matches the task body and has tests for every listed case; no P0/P1 defects found. All 19 hunks were read from the full diff file; a few edge cases are recorded as suspicions.
Pass 6 (T22, T23): T22 wires GenerationModule, GenerationWorkerModule, the generation skill and GET /generation/health with no import cycle and no key leak. T23's live test covers all four required cases and cleans up after itself. The only finding is a P2 DI test that cannot fail. Two of T23's boot checks (migration applied, skill list logged) are not reported in its notes.
Seams pass: Seams pass over T17–T23: no type, name or call-site mismatches. One P1 (T17 against T19): a job saved before MuAPI is called can be stranded by a restart and keep using job slots. One P2 (T21 against T18): results never reply to the request message.
Consolidation: Merged 7 passes into 3 P1s and 7 distinct P2s. The 8-finding cap cut two P2s: the 'shares one instance' DI test that compares a lookup with itself (generation.modules.test.ts:107, pass 6) and the 'that one finished' failure wording that replaces MuAPI's error (generation-delivery.service.ts:235, pass 3). The suspicion cap cut four: confirm doesn't check the confirmation's age, a family search under 15 results mixes in other families, the resume relies on a freshly read row, and a bare-domain link survives the URL strip.

- F14 · P1 · Cancelling a submitted job removes its cost from the daily cap though MuAPI still bills it — apps/tdr-bot/src/generation/service/generation.service.ts:286 → R3
- F15 · P1 · A job stranded between insert and submit is never polled and holds a job slot forever — apps/tdr-bot/src/generation/service/generation.service.ts:240 → R4
- F16 · P1 · Delivery retry re-polls MuAPI every tick when the fetch fails or is not terminal — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:253 → R5

Notes:
- F17 · P2 · A cancel during the submit call is overwritten back to submitted — apps/tdr-bot/src/generation/service/generation.service.ts:338
- F18 · P2 · 'nothing was charged' is claimed for submit errors that aren't MuAPI's — apps/tdr-bot/src/generation/service/generation.service.ts:333
- F19 · P2 · Missing Attach Files permission fails the job instead of falling back to links — apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts:452
- F20 · P2 · requestMessageId is never set, so results never reply to the request — apps/tdr-bot/src/llm/skills/generation/skill.ts:461
- F21 · P2 · The family-narrowing branch has no test — apps/tdr-bot/src/llm/skills/generation/__tests__/skill.test.ts:279

Suspicions:
- Per-user concurrency precheck runs outside the user lock — apps/tdr-bot/src/generation/service/generation.service.ts:131 · precheck (maxConcurrentPerUser, maxConcurrentTotal) runs before withUserLock, and decide doesn't recheck concurrency, so two parallel requests from one user in different channels can both pass a limit of 1. · confirm by: A test with two concurrent requests from one user, maxConcurrentPerUser=1 and countActive read from the fake jobs, counting submits.
- A price question may start a paid job — apps/tdr-bot/src/llm/testing/golden/router-cases.ts · T22 routes 'how much would a 10 second video of a dragon cost?' to the generation skill, and T20's plan prompt has no estimate-only intent, so it may be planned as 'generate' and a job under $0.25 would run without being asked for. · confirm by: A plan-step test or live check with that sentence.
- A named editing model gets past the text-only gate — apps/tdr-bot/src/llm/skills/generation/skill.ts:330 · refuseEditing checks plan.taskType only; catalog.resolve can return an exact-name match of another task type and makeWith sends model.taskType, so 'make waves with wan2.7-video-edit' becomes a video-to-video draft with inputs [] and may end in the misleading 'couldn't work out valid settings'. · confirm by: A test planning text-to-video with modelQuery naming a video-edit model, asserting an editing-unavailable or incapable reply.
- Listing search may pick up 'muapi' or 'edit' and shrink the list — apps/tdr-bot/src/llm/skills/generation/prompts.ts:70 · Nothing keeps 'muapi' out of listQuery/modelQuery, LIST_NOISE doesn't drop it, and catalog.list requires every query word to match. So 'what muapi video edit models are there?' could find nothing, or only the models whose text says 'edit'. · confirm by: Run the plan prompt on that phrase and 'what image models are available?' and check that listQuery and modelQuery come back null, or add 'muapi' and the task-type words to LIST_NOISE.
- Very large uploads may not come back as DiscordAPIError 40005 — apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts:452 · discord.js reads attachments into memory (up to 500 MB). A body far over the limit may be refused by Cloudflare as a plain 413 HTTPError, so the link fallback never runs and each retry holds hundreds of MB. · confirm by: Send a ~200 MB file to a test channel and inspect the thrown error, or check output size against the guild upload limit before attaching.
- A deliver() that never settles blocks retries forever — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:299 · deliveringNow is cleared only in finally; a hung Discord send or S3 upload with no timeout keeps the row from being retried until restart. · confirm by: Check that every await in GenerationDeliveryService (Discord send, MinIO put, thread append) has a timeout or abort signal.
- A cancelled submitted job still says 'nothing was charged' — apps/tdr-bot/src/llm/skills/generation/skill.ts:584 · service.cancel also cancels submitted jobs, and cancelJob always replies CANCELLED_TEXT. From the skill this is reachable only through a race between lookup and cancel. · confirm by: Check whether a job can leave awaiting_confirmation between the follow-up and the 'no'.
- Numbered lists can be cut while the follow-up keeps every candidate — apps/tdr-bot/src/llm/skills/generation/skill.ts:131 · formatAmbiguous, formatModelNotFound and formatIncapable build numbered lists without fit(), and reply() slices to 1900 chars, but pick_model keeps every candidate, so a number can pick a model the user never saw. · confirm by: Check the largest candidate count resolve and alternatives() can return against 1900 chars.

Spec check:
- missing: retry rows in delivering that are not being delivered right now (each at most once every 30 s) (apps/tdr-bot/src/generation/poller/generation-poller.service.ts) — A failed or non-terminal retry fetch repeats every tick (P1).
- missing: Check the boot: the new migration applied and the backend started with no error or unresolved dependency; the skill list logged at startup includes generation (T23 task notes) — Notes give no log excerpt for the migration or the skill list; only the health JSON shows the app booted.
- extra: confirm: Run guard.decide again with confirmed: true (apps/tdr-bot/src/generation/service/generation.service.ts) — confirm also runs guard.precheck first; stricter, and the notes say so.
- extra: When SkillInput.media or replyTo is set, add a line built in code saying what is attached. (apps/tdr-bot/src/llm/skills/generation/prompts.ts describeAttachments) — Also quotes up to 200 characters of the replied-to message in the system role; spending decisions stay in code.
- extra: Failed or cancelled result: no copy. Send '<@id> that one failed: <error>' (apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts) — A completed result with no outputs and a gone channel (10003/50001) also fail permanently; reasonable additions.
- extra: GenerationWorkerModule imported by AppModule (apps/tdr-bot/src/api/api.module.ts) — ApiModule also imports both modules for the controller; Nest dedupes, no behaviour change.
- misunderstood: cancel: a submitted job is marked cancelled and no longer polled (apps/tdr-bot/src/generation/service/generation.service.ts) — Marking it cancelled also takes it out of the 24-hour spend though MuAPI still bills it (P1).
- unverifiable: a restart of the bot loses no job (apps/tdr-bot/src/generation/poller/generation-poller.service.ts) — Holds after a submit succeeds; a crash during the submit strands the row (P1). A person should decide the recovery.
- unverifiable: 'what image models are available?' and 'what muapi video edit models are there?' are answered from the live catalog, with prices (apps/tdr-bot/src/llm/skills/generation/prompts.ts) — Unit tests script the plan; try both phrases on the dev bot.
- unverifiable: The public link is ${MINIO_PUBLIC_URL}/<bucket>/<key> (MinIO bucket policy for 'generations') — Confirm the bucket is public-read with a 30-day lifecycle and the link opens without auth.
- unverifiable: The prompt must follow the wording conventions in the field descriptions and examples (apps/tdr-bot/src/llm/skills/generation/prompts.ts buildFillPrompt) — Only shows in live or golden runs.
- unverifiable: Router golden cases route as labelled (apps/tdr-bot/src/llm/testing/golden/router-cases.ts) — The fixture test checks only shape and counts; run the router eval.

Declined to judge:
- Thread message appended again after a crash between send and complete — Documented trade-off in the task notes; harmless duplicate context.
- Poller pause end measured from the tick start, not the 429 — Shortens a pause by at most a few seconds; the task notes chose it.
- Hard-coded lengthUnknown: false in confirm's decide — Only matters when confirmed is false; the stored estimate is used as is.
- MuapiError message relayed to the user — The task asks for MuAPI's message; the text around it is built in code.
- health() throws when settings.get() or countActive() fails — The task only requires no throw on a MuAPI failure.
- GenerationController has no guard — Matches every other controller in src/api; the health payload holds no secret.
- Live test uses a scratch database instead of the dev tdr_bot database — The task note explains the dev poller would race the test's rows; it still uses a real DrizzleService and real migrations.
- YES regex accepts 'sure, but make it darker' as a yes — Follows the CONFIRM_YES style the task asked for; the guard runs again on confirm.

Checked:
- Poller picking up 'submitted' rows with null nextPollAt — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts listDuePolls: lte(nextPollAt, now) excludes null rows, so they are never recovered (P1).
- Cancelled status leaving the spend total — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts spentSince: Filters on CHARGED_STATUSES, which excludes cancelled (P1).
- Double counting the job's own cost in confirm's cap check — apps/tdr-bot/src/generation/generation.types.ts CHARGED_STATUSES: awaiting_confirmation isn't charged, so the job is counted once.
- transition compare-and-set contract — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts: Returns null when the status moved on; delivery and poller handle null.
- Poller to delivery hand-off and throw-or-return contract — apps/tdr-bot/src/generation/poller/generation-poller.service.ts: Poller moves submitted to delivering before deliver(), catches rejections and dedupes in-flight deliveries per job.
- Stuck delivering row costing user capacity — apps/tdr-bot/src/generation/generation.types.ts ACTIVE_STATUSES: Includes 'delivering', so a stuck row counts against in-flight limits.
- Lock map cleanup racing a waiter — apps/tdr-bot/src/generation/service/generation.service.ts withUserLock: Check and delete are synchronous in finally; the concurrent-request test passes.
- Module import cycle — apps/tdr-bot/src/messages/llm/llm.module.ts: LLMModule to SkillsModule to GenerationModule, which imports only DrizzleModule; no cycle.
- MuapiClient factory choosing the wrong key — apps/tdr-bot/src/generation/muapi/muapi.client.ts muapiOptionsFromEnv: Live key only in production or with MUAPI_USE_LIVE_KEY=true; otherwise the sandbox key.
- Follow-up answered by another user, or a job cancelled by another user — apps/tdr-bot/src/llm/graph/build-graph.ts; generation.service.ts cancel: Follow-up is keyed by userId; cancel returns null unless the userId matches.
- Echoed user text mentioning @everyone or breaking formatting — apps/tdr-bot/src/llm/skills/generation/format.ts cleanForReply: Every echoed query strips @, backticks, angle brackets and line breaks.
- Live test cleanup on failure paths — apps/tdr-bot/src/generation/__tests__/generation.live.test.ts afterAll: Objects removed, drizzle closed, POSTGRES_DB restored, scratch DB dropped WITH (FORCE) in finally.

### 2026-12-15 · R5 · done
Retry fetches in retryDelivering now stamp lastDeliveryAt every attempt (success, failure or non-terminal), so each 'delivering' row is fetched at most every 30 s.
A 'delivering' row whose fetch fails or is non-terminal and whose age (submittedAt ?? createdAt) exceeds JOB_TIMEOUT_MS is transitioned delivering -> failed (error 'timed out waiting for MuAPI') and the user is notified; timeOut() now takes the from-status. 429 never fails a row.

### 2026-12-15 · R3 · done
F14 reproduced, then fixed. spentSince and spentSinceByUser now count CHARGED_STATUSES rows plus rows with status 'cancelled' and a non-null muapi_request_id (private chargedCondition() in GenerationJobsRepository). Cancelled jobs without a request id (never sent to MuAPI) still drop out of the spend. No schema or migration change; CHARGED_STATUSES is unchanged, and only its comment in generation.types.ts was updated.
Tests: the old 'stops a job already in flight…' test is replaced by three service tests (spend unchanged after cancel, confirm-then-cancel cannot dodge the cap, never-sent cancel is not counted), and the two repository SQL-shape tests assert the new condition. The fake FakeJobs.spent() in the service test mirrors the rule.
All four plan checks pass (lint and type-check, jest 82 suites / 1372 tests, secrets verify, mockups lint).
One thing the fix does not cover: submit() sets status 'submitted' unconditionally after the MuAPI call returns, so a cancel that lands while a submit is in flight is overwritten back to 'submitted'. That is pre-existing, not part of F14, and is not wrong for spend.

### 2026-12-15 · R4 · done
Chose the grace-period fix over an isNull branch in listDuePolls, because an isNull branch would fail rows that are legitimately mid-submit.
run() inserts the 'submitted' row, and confirm() moves the row to 'submitted', both with nextPollAt = now + SUBMIT_GRACE_MS (60 s, above the 15 s MuAPI client timeout).
A stranded row is then polled, hits the existing no-request-id branch and is failed. That branch now also calls delivery.notify (it used to fail silently), guarded by the compare-and-set and by try/catch.
The test fake's insert now honors row.nextPollAt.
Existing stranded rows with a null nextPollAt are not covered. The feature is not deployed yet, so there should be none.
All four plan checks ran. Lint, type-check and the scoped jest run (501 tests in src/generation, plus the plan's other paths) pass. secrets verify printed ok lines in the part I read, and mockups:lint passed prettier.

### 2026-12-15 · Phase 2 · review cycle 2
The remediation fixes F14 (a cancelled job MuAPI accepted stays in the 24-hour spend), F15 (a row counted as submitted gets a 60 s grace poll time, so a stranded row is polled, failed and the user told) and F16 (retry fetches are stamped, so each runs at most every 30 s, with a 2-hour fail and notify). No new P0 or P1; two P2 notes on recovery paths that understate MuAPI charges.

Earlier findings: F14 fixed, F15 fixed, F16 fixed.

Notes:
- F22 · P2 · Stranded-job notice claims no charge and drops the row from spend — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:178
- F23 · P2 · A delivering row that times out leaves the daily spend though MuAPI billed it — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:271

Suspicions:
- Submit's unconditional update can revert a poller-failed row — apps/tdr-bot/src/generation/service/generation.service.ts:351 · submit() writes status 'submitted' with update, not transition. If the submit ever took longer than SUBMIT_GRACE_MS (60 s), the poller would already have failed the row, and the late update would bring it back. The client's 15 s AbortSignal timeout should prevent this. · confirm by: Check that no MuapiClient caller passes a timeoutMs over 60 s for submit, or switch the post-submit write to transition('submitted', …).

Spec check:
- extra: R4: insert or confirm with nextPollAt = now + grace (apps/tdr-bot/src/generation/poller/generation-poller.service.ts) — Also adds a user notify to the no-request-id branch, which was silent before; a reasonable extension.
- unverifiable: R4: existing stranded rows with a null nextPollAt (generation_jobs table) — Not covered by the fix; R4 says the feature isn't deployed, so there should be none. A person can check that production has no such rows before the push.

Declined to judge:
- F17: a cancel during an in-flight submit is overwritten back to submitted — Prior P2 note, not changed by the remediation; R3's notes say it is not wrong for spend.
- lastDeliveryAt map pruning — Lines the diff didn't touch; already pruned against the current rows.
- The `if (!charged) throw` guard in chargedCondition — drizzle's or() is typed SQL | undefined; with constant arguments the guard can't fire. Not a hidden error.

Checked:
- Grace period shorter than the submit timeout — apps/tdr-bot/src/generation/muapi/muapi.client.ts: DEFAULT_TIMEOUT_MS is 15 s and SUBMIT_GRACE_MS is 60 s, so a live submit finishes before the poller looks.
- listDuePolls reaching grace rows — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts:133: status 'submitted' with nextPollAt <= now, so grace rows come due after 60 s.
- Other consumers of CHARGED_STATUSES that miss the cancelled rule — apps/tdr-bot/src/generation: Only the repository's chargedCondition uses it; the guard goes through spentSince.
- A 429 during the delivery retry failing an old row — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:266: The isPaused check returns before the timeout branch; a test covers it.
- startDelivery and retry stamping disagreeing — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:322: Both set lastDeliveryAt to now; deliveringNow still blocks a concurrent retry.

### 2026-12-15 · T24 · done
Full suite (jest --maxWorkers=2, run alone): Test Suites: 139 passed, 139 total; Tests: 2680 passed, 2680 total. No failing suites.
Trial checkout: /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi, detached at 7a12a3b6c84296a92b37ac8a8d7f997e2755b4cc, clean tree. The trial's .env.dev has no DOWNLOAD_API_URL/DOWNLOAD_URL lines and holds only MUAPI_SANDBOX_API_KEY (no MUAPI_API_KEY). The trial's apps/tdr-bot/.env.prod.decrypted is a copy of the decrypted prod env, which deploy.dev.yml mounts. The *.decrypted files are removed from the T24 worktree, which is clean.
Stack: lilnas-tdr-dev healthy and left running (lilnas-tdr-dev-db too). Health: {"configured":true,"sandbox":true,"enabled":true,"catalogModels":639,"pollerRunning":true,"activeJobs":0}.
Logs: "TDR bot initialized", the Discord ready event, MinIO connected, generation poller started, no error-level lines. They never print an explicit "logged in" line, so the login is inferred from the ready event.
The admin UI (:8080) still fails to compile with "Can't resolve '@lilnas/ui'". This is T23's known non-blocking defect: scripts/dev-container.sh does not build @lilnas/ui. It does not affect the bot or the generation API.
Restart (idle dev stacks are auto-stopped): docker compose -p lilnas-dev -f /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi/apps/tdr-bot/deploy.dev.yml up -d

Defects:

- not blocking · Dev container does not build @lilnas/ui, so the admin UI fails to compile · apps/tdr-bot/scripts/dev-container.sh (builds only utils and media)
  docker logs lilnas-tdr-dev: Module not found: Can't resolve '@lilnas/ui' in src/components/AppShell.tsx and Provider.tsx

No commits: nothing to integrate.

### 2026-12-17 · T36 · done
Voiced replies: skill.ts `say()` (plain text, role chat, operation generation.<case>) and `sayList()` (structured {intro, outro}; the bullet list is inserted in code by format.ts renderVoicedListing, cut with "- …and N more" under MAX_REPLY_CHARS, intro/outro capped at 300 chars). Messages are [history[0] if it is a SystemMessage, reply prompt, HumanMessage(facts)]. Timeout 15 s, maxAttempts 2. On any throw, or a blank/dropped required fact (model name, price, yes/no word boundaries for the price ask and "on it"), the fixed format.ts text goes out; followUp objects are unchanged, so isYes/isNo still drive the confirm stage. Bullet formats: families `- **flux**: 3 models, from $0.003`, models `- **name**: from $0.003` (with kind when no task type), numbered picks `1. **name**: from $x`, jobs `- **model**: state — about $x`. User text in facts is wrapped in <user_text> and run through cleanForReply.
Decision: ambiguous / incapable / model-not-found pick lists and the status list are voiced with the same code-inserted list mechanism, since they are lists with links or numbers a model must not rewrite.
Outside the named files: I added the 18 new generation.* operation names to OPERATIONS in apps/tdr-bot/src/llm/observability/llm-metrics.service.ts, because its test requires every `operation:` literal in src to be listed.
Existing generation tests now count only role 'generation' calls (workCalls) since each reply adds a chat-role call; existing text expectations were updated to the bullet format. FakeLlmClient throws on unscripted operations, so those tests exercise the fallback path.
Dev bot: trial checkout /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi detached at 5005c23d2cab962774ed79ebf46fe32d0c17b84c, clean. @lilnas/ui built in the container, lilnas-tdr-dev restarted and healthy. Health: {"configured":true,"sandbox":true,"enabled":true,"catalogModels":646,"pollerRunning":true,"activeJobs":0}. Logs: "TDR bot initialized", MinIO connected, no error lines; no explicit Discord login line (the ready event is the signal).
Retest in the dev guild before H3: (1) "what muapi video edit models are there?" lists all video-to-video models as bullets; (2) "what muapi image models do you have?" lists the image models; (3) a no-match listing such as "what banana image models are there?" gets a voiced reply naming closest families; (4) an image request gets a voiced "on it" with the model and price; (5) a price ask keeps model, price and yes/no, and "yes"/"no" still run and cancel it; (6) "how are my generations doing?" gives a voiced lead-in around the bullet list.

### 2026-12-21 · T37 · done
All three paths reply to the original request message: direct (draft.requestMessageId = input.messageId), confirm/late "yes" (job row already holds it, service untouched), pick_model (pending.requestMessageId, falling back to the pick message id for follow-ups saved without it). One expression: pending.requestMessageId ?? input.messageId.
No file edited outside the task's files.
Trial checkout /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi detached at 40c0f44b; lilnas-tdr-dev healthy, left running. Health: {"configured":true,"sandbox":true,"enabled":true,"catalogModels":682,"pollerRunning":true,"activeJobs":0}. No error log lines.
ai-test (all exit 0): direct image sent 1584656755043074100 -> result 1584656807362568354 replyTo 1584656755043074100. Pick path: request sent 1584657418585903175 (kling-v2.1-master-t2v candidates), pick "1" sent 1584657605207392297 -> price ask; "yes" sent 1584657892618018921 -> result 1584657905993384149 replyTo 1584657418585903175. Direct price ask sent 1584658185434697821 -> "yes" sent 1584658364862824499 -> result 1584658377295007886 replyTo 1584658185434697821.
Failure-notice reply is covered by unit tests only; no sandbox job failed. Owner retest list is in the message above.

### 2026-12-21 · T38 · done
Decisions: GenerationVoiceService.voice(channelId, notice) returns { thread, discord } WITHOUT the mention; the delivery service adds `<@userId> ` in front for both. The tail goes on its own line after the voiced text and is also shown to the model inside <error_text> tags. Notice texts are written without the old "that one failed: <reason>" shape: the fixed failure text is now "that one failed. you weren't charged.<hint>" then "the error was: <reason>" on its own line (same for the undelivered post). A voiced text over 1000 characters, empty, or missing a required fact falls back to the fixed text. Curly apostrophes in the model's answer are normalised before checking required phrases. I also exported a small `tagged(tag, text, max)` helper from voice.ts (user_text/error_text wrapper) used by delivery and the poller.
Result thread note = `<@user> <voiced line as the model wrote it, shortcodes kept>\nGenerated an image with … Link: …`; when deliveryMessageId was already set the fixed line is used and the LLM is not called.
New operations in OPERATIONS: generation.result, generation.failure, generation.undelivered, generation.lost, generation.timeout. A later follow-up notice (price question) should pass require with the price and /\byes\b/i and /\bno\b/i and its own operation name, which must be added to OPERATIONS.
Tests: unit tests added for voice.ts, the voice service, the delivery service (voiced result, links fallback, failure, undeliverable, notify, already-sent job, fallback), the poller notices, and the skill's reply messages. The live test's delivery service gets a fake voice that returns each notice's fixed text.
Dev bot: trial checkout /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi detached at 6659001f, clean; lilnas-tdr-dev healthy; health {"configured":true,"sandbox":true,"enabled":true,"catalogModels":682,"pollerRunning":true,"activeJobs":0}. No "dropped a fact" or "could not voice" warnings in the logs across both rounds.
Emoji caveat: the dev guild has no custom emojis, so the dev DB emoji_dictionary was empty (reconcile synced 0). I temporarily inserted four fake rows (guild 9000000000000000000) to exercise shortcodes and removed them afterwards (table count 0 again). Discord rewrites fake-id custom emoji tokens to :name:, so `<:name:id>` could not be seen in the dev guild; a normal chat reply showed the same `:name:` form, confirming it is Discord behaviour, not the generation path. Resolution of shortcodes to tokens is covered by unit tests only. The owner must add emojis to the dev guild or test elsewhere to see them render.
Rounds: round 1 at e05148f5 (no dictionary, then fake emojis), round 2 at 6659001f after adding "put the facts in your own words" to both prompts.

### 2026-12-21 · T39 · partial
Report: /storage/files/tdr-bot/plan-023/push-1/report.md (https://files.lilnas.io/tdr-bot/plan-023/push-1/report.md). First run, trial checkout at 5692e0fa8c9e6bd672113036ff774fb2fcaf307a, dev bot left running and healthy on it. Cap and GENERATION_ALLOWED_USER_IDS restored to what they were.
Checks: 1 FAIL (bullets are "* **", not "- **"), 2 pass, 3 FAIL (the "underway" ack arrives after the result, twice), 4 pass, 5 pass, 6 pass, 7 pass, 8 pass, 9 flaky (attempt 1 restarted at the instant the row was submitted with no request id: job lost, row failed; attempt 2 restarted once the request id was stored: one result post, completed), 10 pass, 11 FAIL (one error line, "Submitted job has no request id", from check 9 attempt 1; 0 warnings, 0 fallback posts).
Blocking: check 1, check 3, check 11. Not blocking: check 9 flaky, escaped underscores in the status-list links.

Defects:

- blocking · Listings post "* **" bullets instead of "- **" · apps/tdr-bot/src/messages/response/response-sanitizer.ts
  Sent 'what image models are available?' (1584719465264979970) and 'which image models can you make stuff with?' (1584719691526701107). Expected lines starting '- **'. Both replies came back with 46 lines starting '* **' and none with '- **' (1857 characters, a price on every line). The skill's own output (format.ts, logged) has '- **', so the change happens after the skill, in the reply sanitizer's markdown pass. It renders as a bullet list in Discord either way; the fix is to keep '-' bullets, or relax the checklist's condition.
- blocking · The 'underway' ack can be posted after the finished result · apps/tdr-bot/src/llm/skills/generation/skill.ts
  Sent 'generate an image of a red fox in snow' (1584719978597449829): result post 1584720023862251541 (10792 ms, attachment gen_L6aqClLFGfp8-0.jpeg), then the ack 1584720025749815372 (11242 ms, 'is underway ... I'll share it here when it's done'). Sent 'make me a picture of a lighthouse in a storm' (1584720309179650071): result 1584720351726932139 (10144 ms), ack 1584720353546993717 (10578 ms). Job rows gen_L6aqClLFGfp8 and gen_XX62nDXP2LdB are completed, z-image-turbo, 0.0070. Expected an immediate reply, then the result. It is a race: checks 4, 5 and 6 had the ack first. A sandbox job completes ~3 s after submit and the voiced ack takes ~10 s.
- blocking · Error-level log line when a job is lost to a restart during submit · apps/tdr-bot/src/generation/poller/generation-poller.service.ts
  Loki {service="tdr-dev"}: '[16:05:32.607] ERROR (625): Submitted job has no request id  jobId: "gen_ozO1G8g4_yN-"', the only error-level line in the test window. It is the designed recovery for the check 9 attempt 1 job; the pass condition for check 11 is no error-level line from the generation code, so either log it at warn level or accept it.
- not blocking · A restart in the sub-second submit window loses the job (check 9 flaky) · apps/tdr-bot/src/generation/service/generation.service.ts (submit)
  Attempt 1: 'generate an image of a snow leopard on a ridge' (1584723247532871701). The 50 ms poller saw gen_ozO1G8g4_yN- as 'submitted' at 00:04:32.42 and docker restart -t 1 ran at once; the row had no muapi_request_id (the row is inserted as 'submitted' before MuAPI answers). After the restart the poller failed it with 'the job has no MuAPI request id' and posted one 'lost while being sent' notice; no result. Attempt 2: 'generate an image of a heron at sunrise' (1584724727879172174), restarted once the request id was stored (container finished 00:10:29.07): one result post 1584724819805474856, row gen_HhHSpLD607Ab completed.
- not blocking · Status list links show escaped underscores · apps/tdr-bot/src/messages/response/response-sanitizer.ts
  Reply 1584723108340957246 to 'how are my generations doing?' has links like https://storage.lilnas.io/generations/nvPUCnTw10QRCIGIFuM1O/gen\_tViFw72eRVj0-0.png. Not tested whether Discord opens these.

No commits: nothing to integrate.

### 2026-12-21 · T39 · defects → R6, R7, R8
T39 reported 3 blocking defects at attempt 1, sent to R6, R7, R8; it runs again at round 2 to re-check.

- R6 · Listings post "* **" bullets instead of "- **" (`apps/tdr-bot/src/messages/response/response-sanitizer.ts`): Sent 'what image models are available?' (1584719465264979970) and 'which image models can you make stuff with?' (1584719691526701107). Expected lines starting '- **'. Both replies came back with 46 lines starting '* **' and none with '- **' (1857 characters, a price on every line). The skill's own output (format.ts, logged) has '- **', so the change happens after the skill, in the reply sanitizer's markdown pass. It renders as a bullet list in Discord either way; the fix is to keep '-' bullets, or relax the checklist's condition.
- R7 · The 'underway' ack can be posted after the finished result (`apps/tdr-bot/src/llm/skills/generation/skill.ts`): Sent 'generate an image of a red fox in snow' (1584719978597449829): result post 1584720023862251541 (10792 ms, attachment gen_L6aqClLFGfp8-0.jpeg), then the ack 1584720025749815372 (11242 ms, 'is underway ... I'll share it here when it's done'). Sent 'make me a picture of a lighthouse in a storm' (1584720309179650071): result 1584720351726932139 (10144 ms), ack 1584720353546993717 (10578 ms). Job rows gen_L6aqClLFGfp8 and gen_XX62nDXP2LdB are completed, z-image-turbo, 0.0070. Expected an immediate reply, then the result. It is a race: checks 4, 5 and 6 had the ack first. A sandbox job completes ~3 s after submit and the voiced ack takes ~10 s.
- R8 · Error-level log line when a job is lost to a restart during submit (`apps/tdr-bot/src/generation/poller/generation-poller.service.ts`): Loki {service="tdr-dev"}: '[16:05:32.607] ERROR (625): Submitted job has no request id  jobId: "gen_ozO1G8g4_yN-"', the only error-level line in the test window. It is the designed recovery for the check 9 attempt 1 job; the pass condition for check 11 is no error-level line from the generation code, so either log it at warn level or accept it.

### 2026-12-21 · R6 · done
Cause: remark's stringifier defaults to '*' bullets. ResponseSanitizer.sanitizeResponse now uses a small plugin (remarkDashBulletsPlugin) that sets the processor's stringify setting bullet to '-'. It is added with .use(), so the global remark mock in setup.ts (use: mockReturnThis) needed no change. Test uses jest.unmock('remark') to run real remark, and fails without the fix ("* **flux**" received). T39 should re-check 1 against a restarted dev bot on this commit.

### 2026-12-21 · R7 · done
Cause: the ack is voiced after service.request has submitted the job, and the poller polls it immediately (nextPollAt = submit time). A sandbox job completes ~3 s later and the result is voiced by the delivery service, so the slow (~10 s) voiced ack lost the race. Fix: Say got an optional `overrides`; the 'generation.submitted' ack uses ACK_TIMEOUT { timeoutMs: 2500, maxAttempts: 1 } and falls back to the fixed formatSubmitted text if the voice call is missed, so the ack posts at most ~2.5 s after submit. Two tests in voiced.test.ts assert the ack's call overrides and that other replies keep { 15000, 2 }; they would fail without the fix (the ack would carry the 15 s/2-attempt default). Limitation: the ordering is still not enforced, only made very likely (ack <= ~2.5 s after submit vs result >= ~3 s completion plus download and voicing); a hard guarantee would need delivery to wait for the ack to be posted, which is outside this task's files. T39 should re-check check 3 on a restarted dev bot at this commit and look at whether a missed voice shows the fixed "on it: ..." text.

### 2026-12-21 · R8 · done
Decision: I kept the recovery as is and changed only the level. 'Submitted job has no request id' (a job found with no MuAPI request id) now logs with logger.warn instead of logger.error. The job is still failed and the user is still told ("nothing should have been charged"). T39's check 11 passes only if the generation code logs no error-level line, and this was the one it saw.
Test: 'logs the lost job as a warning, not an error' asserts warn is called with { jobId } and the message, and error is never called. I did not run it against the old code to see it fail, but the old code called error, so it would.
T39 should re-run check 11. Check 9 attempt 1 (restart exactly at submit) will now show one warning for the lost job, so a pass condition of "0 warnings" would need to allow that line.

### 2026-12-21 · T41 · done
Orchestration tests are in a new file beside append-to-thread.test.ts (on-response.test.ts). The chat handler's llm.sendMessage mock now calls the onResponse it is given. The delivery tests' orchestration fake has whenIdle. A delivery retry for a row that already has deliveryMessageId skips the wait. The dev stack was not touched, so the order is untested on the dev bot; that is the next task's job.

### 2026-12-21 · T39 · partial
Report: /storage/files/tdr-bot/plan-023/push-1/report.md (https://files.lilnas.io/tdr-bot/plan-023/push-1/report.md).
Trial commit: b5f65e1536207504643c557992a592895cb47935 (tip of feat/tdr-bot-muapi-generation, includes T41). The T39 worktree HEAD ca1f7f9b was behind the run branch tip, so I ran on the tip; a first pass on ca1f7f9b is summarised in the report.
Pass: 1, 2, 3, 4, 5, 6, 7, 10, 11, 12. FAIL: 8 (corrupted link) and 9 (job lost on restart at submit). The R6, R7 and R8 defects are fixed.
Check 11: 0 error lines, 2 warnings (both the lost job of check 9), 0 fallback posts.
Check 3 voice: all three acks were in the bot's own voice, each posted before its result.
Not a defect: the word "cabin" in a request hits the existing keyword handler (keywords.handler.ts), which answers "wen cabin" before generation runs.
Restored: dailyCapUsd 50 → 10 (it was already 50 at start), GENERATION_ALLOWED_USER_IDS identical to before. Dev bot healthy on b5f65e15.

Defects:

- blocking · Status reply corrupts a storage link that contains underscores · apps/tdr-bot/src/messages/response/response-sanitizer.ts
  Sent 'how are my generations doing?' (1584735641541808350) and 'what's the status of my recent generations?' (1584735833217310767). Job gen_9VCJ-aRaNNw_ has outputs[0].publicUrl https://storage.lilnas.io/generations/_P-diMFY36kmDyo4MRo0J/gen_9VCJ-aRaNNw_-0.png. Both replies posted https://storage.lilnas.io/generations/*P-diMFY36kmDyo4MRo0J/gen\_9VCJ-aRaNNw*-0.png: the leading and trailing underscores became asterisks (read as emphasis by the markdown round trip) and the other underscore got a backslash, so the link 404s. Other rows' links only gained a backslash (gen\_BOxtxEDXItHu-0.mp4). Expected the exact stored URL. The skill's own text (format.ts listJobs) holds the plain URL; the change happens in the sanitizer's remark pass. Fails twice. Fix idea: keep URLs out of the markdown round trip (protect them, or stringify with unsafe/escape rules that leave them alone).
- blocking · A restart right after submit loses the job (row failed, no request id) · apps/tdr-bot/src/generation/service/generation.service.ts
  Check 9, two attempts on b5f65e15, restart issued on the first poll that saw the row 'submitted' (about 50 ms after insert). Attempt 1: row gen_1IUxwjQIIac3, request 1584736105868300404, restarted 00:55:37.385Z, status before restart 'submitted' with no muapi_request_id; ended failed, error 'the job has no MuAPI request id'; the only post was 1584736405379088538 'the sleepy owl request got lost while it was being sent to MuAPI … Try again~'. Attempt 2: row gen_DXswauItZFgf, request 1584737459189715031, restarted 01:01:05.092Z, reqid NULL; ended failed, same error, post 1584737771472294070. Log: 'WARN Submitted job has no request id' twice. Expected the job to complete after the restart with one result post. Cause: request() 'run' branch and confirm() write the row as 'submitted' before the MuAPI submit returns a request id; generation-poller.service.ts:165-178 then fails any submitted job without a request id. Control: with the restart fired after muapi_request_id was set (row gen_jnIQf-S29VHs, 01:06:26.334Z) the job completed with exactly one result post (1584738898599354500). Fix idea: recover a request-id-less job by resubmitting it when it is safe (for example mark it 'preparing' until the id is stored, or keep a client-side idempotency token), or accept the loss and change the check's trigger.

No commits: nothing to integrate.

### 2026-12-21 · T39 · defects → R9, R10
T39 reported 2 blocking defects at attempt 4, sent to R9, R10; it runs again at round 3 to re-check.

- R9 · Status reply corrupts a storage link that contains underscores (`apps/tdr-bot/src/messages/response/response-sanitizer.ts`): Sent 'how are my generations doing?' (1584735641541808350) and 'what's the status of my recent generations?' (1584735833217310767). Job gen_9VCJ-aRaNNw_ has outputs[0].publicUrl https://storage.lilnas.io/generations/_P-diMFY36kmDyo4MRo0J/gen_9VCJ-aRaNNw_-0.png. Both replies posted https://storage.lilnas.io/generations/*P-diMFY36kmDyo4MRo0J/gen\_9VCJ-aRaNNw*-0.png: the leading and trailing underscores became asterisks (read as emphasis by the markdown round trip) and the other underscore got a backslash, so the link 404s. Other rows' links only gained a backslash (gen\_BOxtxEDXItHu-0.mp4). Expected the exact stored URL. The skill's own text (format.ts listJobs) holds the plain URL; the change happens in the sanitizer's remark pass. Fails twice. Fix idea: keep URLs out of the markdown round trip (protect them, or stringify with unsafe/escape rules that leave them alone).
- R10 · A restart right after submit loses the job (row failed, no request id) (`apps/tdr-bot/src/generation/service/generation.service.ts`): Check 9, two attempts on b5f65e15, restart issued on the first poll that saw the row 'submitted' (about 50 ms after insert). Attempt 1: row gen_1IUxwjQIIac3, request 1584736105868300404, restarted 00:55:37.385Z, status before restart 'submitted' with no muapi_request_id; ended failed, error 'the job has no MuAPI request id'; the only post was 1584736405379088538 'the sleepy owl request got lost while it was being sent to MuAPI … Try again~'. Attempt 2: row gen_DXswauItZFgf, request 1584737459189715031, restarted 01:01:05.092Z, reqid NULL; ended failed, same error, post 1584737771472294070. Log: 'WARN Submitted job has no request id' twice. Expected the job to complete after the restart with one result post. Cause: request() 'run' branch and confirm() write the row as 'submitted' before the MuAPI submit returns a request id; generation-poller.service.ts:165-178 then fails any submitted job without a request id. Control: with the restart fired after muapi_request_id was set (row gen_jnIQf-S29VHs, 01:06:26.334Z) the job completed with exactly one result post (1584738898599354500). Fix idea: recover a request-id-less job by resubmitting it when it is safe (for example mark it 'preparing' until the id is stored, or keep a client-side idempotency token), or accept the loss and change the check's trigger.

### 2026-12-21 · R9 · done
Bare URLs are replaced with placeholders (zzurlprotect<N>zz) before the remark pass and restored afterwards, so underscores in storage links can no longer be read as emphasis or escaped. Markdown link destinations and <url> autolinks are left to remark, and their output is unchanged.
Not exercised on the dev bot. T39's re-run should check the status reply on Discord.

### 2026-12-21 · R10 · done
Decision: no resubmit. MuAPI has no idempotency key and no lookup of a request without its id, so a row 'submitted' with no request id cannot be told apart from one MuAPI accepted; resending could charge twice. Instead GenerationService implements onModuleDestroy and waits (up to SHUTDOWN_DRAIN_MS, 6 s; bootstrapApp force-exits at 8 s) for in-flight submits to store their request id. This covers SIGTERM restarts (/restart, docker restart) and runs before DrizzleService closes the pool, because Nest destroys the dependent module first.
Not covered: SIGKILL/crash mid-submit still ends 'failed' ("the job has no MuAPI request id"), by design. T39's check 9 should use a graceful restart (docker restart / SIGTERM). If it still loses the job, the likely cause is SIGTERM not reaching the node process under `nest start -w | pino-pretty` in the dev container. Verify that and change the trigger or the dev start command if so.
The poller's lost-job notice says "nothing should have been charged", which may not hold when MuAPI did receive the request; left untouched (poller file outside this task).
Not run on the dev bot; only unit tests.

### 2026-12-21 · T42 · done
The lost-job notice (generation.lost) and the row error now say MuAPI may have charged. grep over src found the old error text 'the job has no MuAPI request id' only in the poller and its test, both replaced; nothing else matches on it. The timeout path, spend, resend, delivery service and skill are unchanged. The dev stack was not touched. The jest run covered src/generation src/llm src/messages src/api src/app src/components src/commands/__tests__: 86 suites, 1527 tests, all passed.

### 2026-12-21 · T39 · done
Re-check on trial commit 7a0d2194b02ed1a64257595163b8d56abd413dfb (health: configured, sandbox, pollerRunning true).
All 12 checks pass; no blocking defects. Report: https://files.lilnas.io/tdr-bot/plan-023/push-1/report.md (/storage/files/tdr-bot/plan-023/push-1/report.md).
Table: 1 pass, 2 pass, 3 pass (3/3), 4 pass, 5 pass, 6 pass, 7 pass, 8 pass, 9a pass, 9b pass, 10 pass, 11 pass (0 error lines, 0 warn lines, 0 fallback posts), 12 pass.
R9 fixed: all 4 storage links in the status reply are byte-identical to the rows' publicUrl, including a leading underscore and "gen__-".
R10 fixed: a graceful SIGTERM while the request id was still empty (9b) ended completed with one result post. An extra hard restart on the first poll that saw "submitted" also completed. The lost-job path and its "MuAPI may have charged" post were not reproduced in this run (unit tests only).
The "cozy cabin" subject in check 3 was swallowed by the existing "cabin" keyword handler ("wen cabin"), so another subject was used. Not a generation failure.
Put back: dailyCapUsd was already 50 at the start, so it was restored to 10. The trial's GENERATION_ALLOWED_USER_IDS line is back byte-identical and the container was recreated. The dev bot is left running healthy on 7a0d2194. Nothing committed.

No commits: nothing to integrate.

### 2026-12-23 · H5 · approved
Approved.

### 2026-12-23 · T25 · done
Production runs text generation with the guard.
Pushed sha: ec74c69f07dac27c20f2c4b41a30334bb5519c30
Rollback sha: 40c221573cc3fa73a7ab7f8bc7041e3faa1ec556 (its tdr-bot image tag exists in GHCR)
CI run (success, nothing held back): https://github.com/codemonkey800/lilnas/actions/runs/51513723225
Pre-push: ancestor check ok; only apps/tdr-bot and docs changed; migration 0008 creates both tables; MUAPI_API_KEY non-empty; CI planned only the tdr-bot image; bucket returned 403; all four plan checks passed (86 suites, 1527 tests).
Production: tdr-bot and tdr-bot-db up, db healthy, 0 restarts; migration applied; "TDR bot initialized"; skills include generation; 0 log lines at warn or higher; both tables exist (0 jobs, no settings row); health configured true, sandbox false, enabled true, catalogModels 688, pollerRunning true; https://tdr.lilnas.io/ 302 to the login page.
The deploy also recreated tdr-bot-db (likely because the shared .env.prod changed); it came back healthy.
The dev bot had no container before the push, so the stop was a no-op; lilnas-tdr-dev-db is still running.
GENERATION_ALLOWED_USER_IDS in production holds one ID. Defaults apply: auto-run under $0.25, $10 per person per day, z-image-turbo for text-to-image.
No MuAPI call was made with the production key, so the owner's first image is the first real charge and the first test of the key and balance.
Owner to try in the production guild: "what muapi image models do you have?", then "generate an image of a red fox in the snow".
Rollback, image only: cd /opt/lilnas && sudo -u deploy env LILNAS_TAG=40c221573cc3fa73a7ab7f8bc7041e3faa1ec556 docker compose up -d tdr-bot
Rollback, lasting (not run; also undoes later tdr-bot commits): on a branch from origin/main, git restore --source=40c22157 --staged --worktree -- apps/tdr-bot, commit, push to main.

No commits: nothing to integrate.

### 2026-12-24 · Phase 3 · review cycle 1
Pass 1 (T36): T36 meets its task: conversational replies are voiced with the fixed text as fallback, listings are code-built bullets, provider words are dropped from listing queries, and the price ask keeps its follow-up. No P0 or P1 found; two P2 notes on the facts handed to the chat model.
Pass 2 (T37): T37's change is correct end to end: the Discord message id flows from chat.handler through the graph to the generation skill, and the direct, confirm and pick-a-model paths all keep the original request's id. Only two P2 test gaps remain. The main-branch commits merged into this slice (ai-test script, guard allowlist, comfy.yml mount) showed no blocking defect.
Pass 3 (T38): T38 does what its body asks: both skill replies get the history, style note, opener note and tagged user text, and every worker post goes through a voice service that never throws and falls back to the fixed text. No P0 or P1 found; one P2 about LLM voicing running inside the poller's tick, plus a few unproven risks.
Pass 4 (R6, R7, R8, T41, R9, R10, T42): T41 (reply posted inside the thread lock, result posts wait on whenIdle) and T42 (lost-job wording) are built as specified and tested. The bare-URL protection added to the response sanitizer breaks markdown links whose visible text contains a URL; I confirmed this by running the old and new remark pipelines side by side.
Seams pass: The types, names, operation labels, lock usage and follow-up data that tasks share agree across the phase. One seam defect: a submit that times out is reported as refused, while the lost-job path treats the same uncertainty as possibly charged. One P2 note covers the poller waiting on the channel lock and voicing. I read the export-level diff in full, plus the current files at each boundary.
Consolidation: Consolidated five passes into 8 distinct findings: 2 P1 (a failed or timed-out submit is told as a refusal with no charge warning; markdown links whose text holds a URL are broken by the sanitizer) and 6 P2. The error/refusal reports from pass 1 and the seams pass were merged, as were the two poll-loop reports.

- F24 · P1 · A submit that failed or timed out is told as "refused", though MuAPI may have run and charged it — apps/tdr-bot/src/llm/skills/generation/skill.ts:860 → R11
- F25 · P1 · Markdown links whose text contains a URL are broken by protectUrls — apps/tdr-bot/src/messages/response/response-sanitizer.ts:25 → R12

Notes:
- F26 · P2 · Lost-job and timeout notices hold up the single poll loop — apps/tdr-bot/src/generation/poller/generation-poller.service.ts:238
- F27 · P2 · A bare URL in parentheses is still corrupted by remark — apps/tdr-bot/src/messages/response/response-sanitizer.ts:25
- F28 · P2 · No test covers sendMessage passing messageId to the graph — apps/tdr-bot/src/messages/llm/llm-orchestration.service.ts:286
- F29 · P2 · Test named 'asks again' never exercises asking again — apps/tdr-bot/src/llm/skills/generation/__tests__/generate.test.ts:817
- F30 · P2 · Family listing facts say "familys" — apps/tdr-bot/src/llm/skills/generation/format.ts:199
- F31 · P2 · Plan task T40 still points at the moved tdr-bot-test skill path — docs/plans/023-tdr-bot-muapi-generation.tasks.yaml:3751

Suspicions:
- A voiced 'incapable' list can lose the reason — apps/tdr-bot/src/llm/skills/generation/skill.ts:877 · On success, renderVoicedListing replaces the fixed head, which holds the reasons and any default-model note, with the model's intro cut at 300 characters. sayList has no equivalent of say()'s require check, so an intro that omits why the model can't do it still goes out. · confirm by: A test that scripts generation.incapable with an intro that leaves out the reason, or several live runs of a request the named model cannot take.
- The unknown-length note on a price ask can be dropped — apps/tdr-bot/src/llm/skills/generation/skill.ts · The needs_confirmation reply requires the model, price, yes and no, but not result.note. The guard uses that note to say a video's length could not be read and the price assumes a number of seconds. It should only matter once video inputs ship. · confirm by: Script generation.priceAsk without the note for a job whose length is unknown and see whether the reply is accepted.
- The model may copy the thread note's 'Link: ...' line into a new post — apps/tdr-bot/src/generation/voice/generation-voice.service.ts:88 · Result notes are stored as AI messages reading 'Generated an image with ... Link: https://...', and up to 12 recent messages are fed back to the voice call. Code strips mentions, but links are only forbidden by the prompt, while the task lists links as 'written by code, never by the model'. A copied line would pass keepsFacts and post an older result's link beside the new file. · confirm by: Send many generation requests in a row on the dev bot and look for URLs or 'Generated an image with' in the voiced part of result posts, or add a unit test that scripts such an answer and decide whether it should be stripped or fall back.
- Immediate generation replies may now mention people — apps/tdr-bot/src/llm/skills/generation/skill.ts:289 · say() and sayList() now see the whole history, including bot messages that start with '<@userId>', and their output is not stripped of mentions. The normal reply path in response.service.ts sends message.reply without allowedMentions, so a copied mention would ping. The chat skill already has the same exposure. · confirm by: Check dev-bot immediate replies after several result posts for a leading '<@...>', especially when a different user asks next.
- An undeliverable-job post has no required wording to hold the model to the facts — apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts:251 · The notice has no `require`, as the task specified, so any voiced text up to 1000 characters goes out. With recent 'you weren't charged' failure posts in the history, the model could repeat that claim for a job MuAPI did complete and bill. · confirm by: Voice generation.undelivered a number of times with a thread that contains recent failure posts and read the answers for charge claims.
- A result can still post before a failed turn's error reply — apps/tdr-bot/src/messages/handlers/chat.handler.ts:172 · Only the success reply is sent inside the thread lock. If a turn throws after its job was submitted, sendErrorReply runs after the lock is released, so a queued result can post first. Pass 4 set this aside: T41 keeps the error path unchanged, and sendReply catches its own Discord errors, so it is rarely reached. · confirm by: A test where the graph throws after a submit while whenIdle is pending. The skill's say() catches LLM errors, so this may need a finalize or checkpoint write failure.

Spec check:
- extra: Cases: model listings, no match with the closest families, status, the price confirmation ask, refusals, catalog unavailable, invalid request, and the "on it" acknowledgement. (apps/tdr-bot/src/llm/skills/generation/skill.ts) — Ambiguous, incapable, model-not-found, cancelled, nothing-waiting and similar replies are voiced too, which fits "every conversational reply". The operation names were also added to llm-metrics.service.ts, outside the named files.
- extra: Shared pure helpers: recentOpeners, openerNote, keepsFacts (apps/tdr-bot/src/generation/voice/voice.ts) — Also exports tagged(), used by the delivery service, the poller and the voice service; harmless.
- extra: On an error, a timeout, an empty answer or a missing required fact, use notice.text (apps/tdr-bot/src/generation/voice/generation-voice.service.ts) — Also falls back when the voiced text is over 1000 characters; reasonable and tested.
- extra: T41 and T42 list no response sanitizer change (apps/tdr-bot/src/messages/response/response-sanitizer.ts) — URL protection and dash bullets come from other commits in the slice whose task bodies were not in that packet. The regression is reported as a finding.
- extra: T41 and T42 list no shutdown change (apps/tdr-bot/src/generation/service/generation.service.ts) — The drain in onModuleDestroy is not in either task's change list, though T42 describes it as existing behaviour. It is tested.
- extra: T41 and T42 list no infra change (infra/files.yml, infra/files/Dockerfile, .github/workflows/ghcr-cleanup.yml) — The copyparty to serv switch and the image cleanup lists are unrelated to this phase and appear to have come in with the merge of main.
- unverifiable: Then restart the dev bot on this commit / Leave the dev bot running on the fixed commit (lilnas-tdr-dev, trial checkout tdr-bot-muapi) — Commits and health output appear only in the T36 and T38 task notes (T38 claims 6659001f), with no explicit Discord login line, and later tasks may have moved the checkout. Confirm the bot answers in the dev guild on the expected commit.
- unverifiable: If a result has replyTo: null or the wrong id, read docker logs and fix the code before finishing (Dev guild, T37 task notes) — The ai-test message ids exist only in the notes. Confirm in the dev guild that an image result replies to the request, and that a priced request answered 'yes' replies to the request, not to the 'yes'.
- unverifiable: a request that fails, if they can cause one: the failure notice is a reply too (apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts) — Covered by unit tests only. The notes say no sandbox job failed during the live check.
- unverifiable: custom ones show as <:name:id> or <a:name:id>, not as bare :name: (dev guild) — The task note says the dev guild has no custom emojis, so this was never seen in Discord; only unit tests cover it. Check result posts in a guild that has them.
- unverifiable: no opening word is shared by more than two of the immediate replies (dev guild ai-test output) — The reply texts are cut from the packet's task note. A person should read the last round's replies and result posts.
- unverifiable: Make the order certain and give the ack its voice back (apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts) — Unit tests prove the order. The T41 note says it was not tried on the dev bot, so check there that a fast sandbox job posts after its ack.

Declined to judge:
- Voicing the 'on it' reply adds latency; sendReply, with its retries and shortening LLM call, holds the channel lock with no timeout; an unrelated turn in the same channel delays a result. — T36 and T41 ask for exactly this; T41 says not to add a timeout and lists the delay as wanted.
- Stale wording: the comment in generate() ('costs the plan call and nothing else') now that refusals cost a chat call too, and the ack test title 'so it posts before the result'. — Refusals are voiced because the task asks for it; only the comment and title wording are out of date.
- Weak fact checks: refusals and no-match replies have no code check on amounts and family names, the attach hint is only checked with /attach/i, and the skill calls keepsFacts without curly-quote normalisation. — The task puts the first rule in the prompt, the attach harm is small, and the skill's require lists contain no apostrophes.
- Charge wording and spend: the lost-job notice said 'nothing should have been charged', lost jobs are not counted toward the 24-hour spend, and GenerationService.submit says 'nothing was charged' for errors that are not a MuapiError. — T42 changes the notice wording and says not to add the row to the spend; the submit lines were outside pass 4's slice and T42's scope.
- A model-not-found list is numbered but has no pick follow-up. — It behaved this way before the diff.
- Work merged from main and plan files: ai-test.ts reports timedOut: false when the timeout expires while replies still arrive; the guard allowlist, ai-test script, README and comfy.yml mount are not in T37's body; the CLAUDE.md and skill location; docs/plans changes. — The first is a dev-only diagnostic and exit codes match the contract. The rest came through the merge and were reviewed for defects only, agree with the current tree, or were not in the packet's diff.
- Voice details: tagged() and longUserText() clean text differently, worker posts skip ResponseSanitizer, the result context says 'attached' even when the fallback sends links, poller tests check `require` but not `text`, and recentOpeners counts empty tool-call messages. — T38 asked for the separate variant and both strip brackets and line breaks; worker posts never pass through remark; the links are still in the post; the shipped text contains the phrase; the opener effect is slight.
- A result post could go out before the reply of the turn that requested it. — T41 owns this and adds whenIdle before voicing.

Checked:
- Price confirmation breaks after voicing, or confirm / a late yes changes the stored id or creates a second job — apps/tdr-bot/src/llm/skills/generation/skill.ts: The followUp is attached on both voiced and fallback paths, and yes/no are parsed from the user's text. A voiced ask missing the model, price, yes or no falls back to the fixed text. Both confirm paths call service.confirm with the job id only; requestMessageId is written only at creation.
- A failed or timed-out voice call leaves no reply, or makes a delivery fail, retry or count an attempt — apps/tdr-bot/src/llm/client/default-llm-client.ts, apps/tdr-bot/src/generation/voice/generation-voice.service.ts: Calls are time-limited and throw. say() and sayList() catch, log and send the fixed text; the voice service has every step inside its try and returns the fixed text with its tail.
- Provider words still narrow a listing; list entries dropped or reworded; a reply or post exceeds Discord's limit — apps/tdr-bot/src/generation/catalog/muapi-catalog.service.ts, apps/tdr-bot/src/llm/skills/generation/format.ts, generation-delivery.service.ts send: 'muapi' and 'mu-api' give a null query. Items are inserted by code, fit() keeps under MAX_REPLY_CHARS with an '…and N more' line, and intros and outros are cut to 300. Voiced posts are capped at 1000 characters, with error reasons cut before the tail is built.
- User or error text breaks out of its tag and becomes an instruction — apps/tdr-bot/src/llm/skills/generation/format.ts, apps/tdr-bot/src/generation/voice/voice.ts: cleanForReply removes angle brackets, @ and line breaks; tagged() and longUserText() remove angle brackets and line breaks and cut to 300 characters.
- messageId lost or stale between the chat handler, graph, skill, follow-ups and job row — apps/tdr-bot/src/llm/graph/build-graph.ts, state.ts, skill.ts, schemas.ts, graph-test.module.ts: Passed through at each step; the single service.request call uses pending.requestMessageId ?? input.messageId. A second pick keeps the id, old follow-ups are accepted, the UntrackedValue is undefined on the next turn, and the optional parameter leaves the stdin loop unaffected.
- Delivery replies missing on some message kinds, a null id unhandled, or a retried delivery voices or posts twice — apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts: send() replies only when replyTo is set, with failIfNotExists: false, and tests cover result, links fallback, failure, notice and null ids. Voice and send are skipped when deliveryMessageId is set.
- Changed notify signature leaves a caller passing a string or a doubled mention — generation-poller.service.ts, generation-delivery.service.ts (failJob, deliverFailure): All four callers pass a Notice without a mention; notify adds it once.
- Deadlock from whenIdle or appendToThread inside a turn, a lock leak when onResponse rejects, or whenIdle stalling the poll loop — apps/tdr-bot/src/messages/llm/llm-orchestration.service.ts, apps/tdr-bot/src/generation/poller/generation-poller.service.ts: Only the delivery service calls them, only the poller calls the delivery service, and sendReply never takes the lock. runExclusive and the finally block release the lock and map entry. Completed deliveries run beside the loop; lost and timeout notices are awaited in the tick (see the P2 finding).
- Shutdown drain runs after the database pool closes, or grace periods disagree with the client timeout and forced exit — apps/tdr-bot/src/generation/generation.module.ts, generation.service.ts, bootstrap.ts: GenerationModule imports DrizzleModule, so its drain finishes before the pool closes. The 6 s drain fits the 8 s forced exit, and the 60 s grace exceeds the 15 s client timeout.
- Sanitizer output changes for links, bullets and emphasis — apps/tdr-bot/src/messages/response/response-sanitizer.ts: Pass 4 ran the old and new pipelines on 15 inputs: links whose text holds a URL regressed and parenthesised URLs are still corrupted (both reported). Plain bare URLs, dash bullets and listJobs links are correct.
- Worker module wiring, new operation labels, or history, system prompt and style note lost in voiced calls — generation-worker.module.ts, llm-metrics.service.ts, build-graph.ts, trim.ts, skill.ts: Needed modules are imported with no cycle and the module test lists the provider. Every generation.* label is in OPERATIONS. History is trimmed with the system prompt in front and orphaned tool messages dropped; message order matches the task.
- Access and infra changes: guard lets some bots through, comfy.yml mount exposes a secret, files service without its compose healthcheck, leftover references to moved or renamed things — guard.middleware.ts, infra/comfy.yml, infra/files.yml, infra/files/Dockerfile, docs: The allowlist is empty when unset, no committed compose or .env.prod file sets it, and own and system messages are blocked first. No secrets were found in comfy.yml, lilnas-files-1 reports healthy, only plan documents use the old skill path, and copyparty mentions are historical.

### 2026-12-23 · R12 · done
Reproduced first: both link-text cases returned '\[...](url)' on the old code.
Fix: BARE_URL_RE now ends a match before '](' or '][' instead of excluding every '[' and ']'
(the finding's suggestion), so bracketed URLs such as '?f[x]=1' or IPv6 hosts are still
protected whole. A test pins this.
Test change: src/__tests__/setup.ts also mocks unist-util-visit, which made remarkFixLinkPlugin
a no-op in the sanitizer tests. The file now unmocks it, so the existing
"keeps the destination of a markdown link" test expects '(<url>)', which is what production emits.

### 2026-12-23 · R11 · done
- `RequestResult` kind 'error' has a new optional `mayHaveCharged`. It is set when `submit` gets a MuapiError with code TIMEOUT, NETWORK_ERROR or INVALID_RESPONSE; the row error then starts "no answer from MuAPI, so it may still have charged:". Nothing is resent.
- `render()` now voices 'error' under the new operation `generation.error` (added to OPERATIONS), and requires "may still have charged" when the flag is set. 'refused' is unchanged.
- HTTP rejections, including 402, keep their old message. That includes 5xx: a 502 or 504 from a gateway could also have reached MuAPI, but the task named only the three codes, so it is left as is.
- Unchanged: a 'failed' row does not count against the daily cap, including one MuAPI may have charged for.

### 2026-12-24 · Phase 3 · review cycle 2
Both P1 findings (F24, F25) are fixed with regression tests, and the remediation diff introduces no new defects. The six earlier P2 notes are untouched by this diff and remain open.

Earlier findings: F24 fixed, F25 fixed.

Suspicions:
- A gateway 502/504 on submit is treated as a definite failure — apps/tdr-bot/src/generation/service/generation.service.ts:98 · UNANSWERED_CODES covers only TIMEOUT, NETWORK_ERROR and INVALID_RESPONSE. A 502 or 504 from a proxy in front of MuAPI can also arrive after MuAPI accepted the job, but the user is told 'i couldn't start that generation: ... failed with 504' with no charge warning. R11's note acknowledges this and leaves it because the finding named only the three codes. · confirm by: Check whether MuAPI's submit endpoint sits behind a proxy that returns 502/504 after forwarding the request, for example by comparing a 5xx submit with the MuAPI account history.

Declined to judge:
- A failed job that MuAPI may have charged for does not count against the 24-hour cap. — The failed-status rule existed before this diff, and T42 explicitly said not to add the equivalent lost-job row to the spend.
- A plain HTTP rejection has no `require`, so the voiced reply could omit the status or reason. — F24's fix asked for a required phrase only in the ambiguous case; the full message is still given to the model as facts and is the fallback.
- A bare URL containing '](' or '][' is now protected only up to that point. — Deliberate trade-off documented in the comment; such URLs are outside normal use.

Checked:
- The three ambiguous error codes match what the client throws on submit — apps/tdr-bot/src/generation/muapi/muapi.client.ts: request() throws TIMEOUT or NETWORK_ERROR with status 0, and INVALID_RESPONSE for a non-JSON 2xx; parse() throws INVALID_RESPONSE for a wrong shape. NOT_CONFIGURED and INVALID_ENDPOINT are raised before anything is sent and stay definite failures.
- Changed contract: consumers of RequestResult kind 'error' — apps/tdr-bot/src/llm/skills/generation/skill.ts: Results from both request and confirm go through render(), which now has its own 'error' case. The new field is optional, so the model-detail failure still compiles and is no longer told as a refusal.
- The charge warning is lost in voicing — apps/tdr-bot/src/llm/skills/generation/skill.ts: keepsFacts compares case-insensitively and the fixed text contains 'may still have charged', so a reply that drops the phrase falls back to text that has it. withNoteSay keeps `require`.
- New operation name missing from metrics — apps/tdr-bot/src/llm/observability/llm-metrics.service.ts: generation.error is in OPERATIONS.
- Boundary cases of the new BARE_URL_RE — apps/tdr-bot/src/messages/response/response-sanitizer.ts: Ran the regex and a real remark round trip on [url](url), [text url](url), [text url text](url), reference links, link definitions and titles; all kept their structure. '?f[_a_]=1' still matches whole.
- Sanitizer tests ran against a mocked plugin — apps/tdr-bot/src/messages/response/__tests__/response-sanitizer.test.ts: setup.ts mocks unist-util-visit, which made the link plugin a no-op. Unmocking it makes the changed expectation '(<url>)' match what remarkFixLinkPlugin does in production, so the test is stronger, not weaker.
- Whether F28 to F31 were resolved elsewhere on the branch — apps/tdr-bot/src/messages/llm/__tests__, generate.test.ts, format.ts, docs/plans/023-tdr-bot-muapi-generation.tasks.yaml: No sendMessage test passes a messageId of its own, the 'asks again' test still uses empty alternatives, plural() still yields 'familys', and line 3751 still names the old skill path.

### 2026-12-23 · T30 · done
For the admin page task:
- `GET /generation/jobs` returns `GenerationJobsResponse`; `GET /generation/jobs/:id` returns `GenerationJobDetail` (`chain` only when the job has a `chainId`). Both types are additions in `api.types.ts`.
- `POST /generation/jobs/:id/cancel` returns the cancelled `GenerationJobView` with 200, 404 for an unknown id, and 409 when it can't be cancelled.
- 400 bodies are `{ message, issues: [{ path, message }] }`, the same shape as `PUT /settings`. Errors from query validation also carry the pipe's message "Invalid request body".
- A MuAPI catalog failure is 502 on `GET /generation/models`, and on a `PUT` that changes a default model. A balance failure leaves `balanceUsd: null`.
- `GenerationHealth` is still exported from the controller, not `api.types.ts`.
- `api/api.client.ts` has no methods for these routes; it is not in this task.
Decisions:
- `PUT /generation/settings` checks only default models that differ from the stored ones. The kill switch and limits can still be saved while MuAPI is down, or after it drops a current default, even if the page sends all five back.
- A changed default is stored under the catalog's spelling.
- `GET /generation/models` without `taskType` lists all five task types.
- The job list reads `limit + 1` rows, so `nextCursor` is null on the last page.
Known limit: the cursor is an ISO time with millisecond precision while `createdAt` can hold microseconds, so an older job created in the same millisecond as a page's last job would be skipped.
Route tests run a Nest app on 127.0.0.1 with fakes, as the reminders controller tests do. No `api.module.ts` change was needed. I did not run the routes against the live app.

### 2026-12-23 · T26 · done
- `GenerationInputResolver` is provided and exported by `GenerationModule`. Inject it and call `available(...)`. The skill still passes `inputs: []`, so nothing calls `available` yet.
- No upload path: T7 found that MuAPI accepts both Discord and storage.lilnas.io links. The resolver does not use `MuapiClient` or `GENERATION_BUCKET`; the bucket comes from the URL.
- DI: `Client` and `MINIO_CONNECTION` are `@Optional()` in the resolver. `GraphTestModule` builds `GenerationModule` with neither, and a new DI test covers that.
- `GenerationService`'s constructor now takes the resolver fifth, before the test-only options.
- `ready` throwing `InputError` makes `request` return `{ kind: 'error', message }` and write no row. `confirm` does not re-ready; it sends the stored body.
- History: stored messages carry no author id, so `available` asks Discord who wrote each one (cache first, at most 20 messages per call). Stamping `userId` into `additional_kwargs` in `llm-orchestration.service.ts` would remove those lookups.
- Duplicates are left out: a link already offered as an A or R URL, and history media already offered as A or R. P is not filtered, so a replied-to delivery can show under both R and P.
- Pasted links (`source: 'link'` or `'page'`) are never fetched over HTTP, even on Discord's CDN, so such a video has no length and pricing asks first. A pasted link to our own storage is measured through MinIO.
- `available` returns link and page inputs with `name` set to the URL. `request` still refuses `kind: 'page'`.
- `generation.live.test.ts` got the new constructor argument. It was type-checked but not run.

### 2026-12-23 · T27 · done
Wiring
- GenerationSkill's constructor is now (catalog, service, settings, prompts, GenerationInputResolver, GenerationJobsRepository). GenerationModule already exports the last two.
- The jobs repository is only used to date earlier results in the plan's input list ("made 3 minutes ago").
- `available()` runs before every plan call (not on follow-ups), so it also runs for list and status messages.

For T28 (page links)
- A page source settles as `video-to-video` and reaches `service.request` unchanged, with `kind: 'page'` and `use: 'source'`.
- A `preparing` result now always says "fetching the video from that link first, i'll come back with the price." (`PREPARING_TEXT` replaces `formatPreparing`), and the voiced reply must keep the word "price".

Decisions
- As the task says, no chosen inputs means text-to-image or text-to-video, even if the plan said it was an edit. So "make it darker" with nothing to work on is generated from text rather than asked about.
- A video marked only as "reference", with no source at all, is treated as the source. No model takes reference videos.
- Models offered as alternatives, or used in place of the default, must take a `prompt` field. Otherwise an upscaler or captioner would win on price.
- The incapable list now keeps the exact reason as a code-written line under the voiced lead-in (`Listing.keep`), so voicing cannot drop it.
- URLs are stripped from the pending prompt before the fill step. The plan step still sees the user's message as typed.
- I removed the `generation.editingUnavailable` operation along with the old refusal.

### 2026-12-23 · T31 · done
Where the page differs from the approved mockup:
- Copy: cancelled jobs that MuAPI had accepted still count toward the cap (the R3 change), so the Spend caption and cancel dialog say so. The dialog says nothing was sent for jobs that are waiting for a yes, fetching input or waiting on a step. The cost column keeps the price of an accepted cancelled job and shows $0 for failed, expired and never-sent ones.
- Left out because the API has no data for it: the total ("4 of 47") and per-status counts, the price unit ("per image"), "Room again at 03:10", input links, the request endpoint and who cancelled a job.
- The member picker shows people already listed as disabled "On the list" rows, with no separate warning line.
- "Reset to defaults" asks first, then saves the four default limits. They are copied into `limits.ts`, and a test keeps them equal to `DEFAULT_GENERATION_SETTINGS`.
- The limits form also rejects a per-person limit above the overall one. The server does not check this.
- The job table shows from `xl` (1280px) up, with cards below that.
For the chains task: the cancel dialog says "The rest of its chain stops too" for any job with a `chainId`. Cancel must apply to the whole chain for that to be true; today `service.cancel` cancels one row.
Visual check used a faked API, not the live backend. `next dev` wrote `apps/tdr-bot/AGENTS.md`, which I deleted along with `.next`. It will reappear whenever someone runs the dev server.
`next dev` (16.4.2) reported a known security vulnerability in that version. Its log asked agents to run `next upgrade` and offer it to the user; I did neither and have not verified the advisory.

### 2026-12-23 · T28 · done
Service (for T29)
- `request` now does precheck, then model schema, then either inserts a `preparing` row or calls the private `priceAndSend(draft, spec, preparedId?)`. `continuePrepared` calls the same method with the row id.
- The preparing insert repeats the precheck under the user's lock, so two links at once cannot both pass the cap.
- `continuePrepared` expects every page input to have been rewritten to `kind: 'video'` with the storage URL (`source` stays 'page'). The prepare worker does that on the row before calling it.
- It updates the row only while it is still `preparing`. Otherwise it returns `refused` with reason `NOT_PREPARING`, so a cancel is never undone.

Worker
- It runs on its own 2 s interval, not the poller's tick. The poller is unchanged.
- A cancel is noticed on the next tick, which stops the wait and cancels the download job.
- The row has no Discord handle, so the worker asks Discord for the user. If that fails it sends the stored display name as the username.
- `DownloadClientFactory` is provided a second time in GenerationWorkerModule. It is stateless.
- New operations: generation.prepared, generation.preparedPrice, generation.preparedStopped, generation.downloadFailed.
- Instagram links work per T16, so there is no Instagram-specific message. The download service's error is shown to the user.

Limits
- Fill values are not checked until after the download. An `invalid` result then fails the job and tells the user, with no retry of the fill step.
- A restart between pricing and the post loses that message. A price question then expires unseen after 30 minutes. A submitted job's result is still delivered.

### 2026-12-23 · T43 · done
- `GET /generation/jobs` now returns `counts`; each spend row of `GET /generation/summary` has `roomAt` (ISO or null). `api.client.ts` and `useGeneration.ts` needed no change.
- The status filter shows each count as a trailing detail inside `Select.Item`. The count is aria-hidden and set as the option's description, so option names are still "Failed", "Done" and so on.
- Counts come from the first page of the current query, so the toolbar count and filter counts are absent while a newly picked filter is loading.
- Existing page tests that expected "1+ jobs" and "2 jobs" now expect "1 of 2" and "2 of 2".
- Not checked visually in a browser; layout of the filter counts and the at-cap line is covered only by jsdom tests.

### 2026-12-23 · T29 · done
Behaviour
- A later step gets the finished step's public URL on our storage (T7: MuAPI can fetch it). There is no fallback to MuAPI's own output URL, so the tests cover only the storage branch.
- A video page link works only in step 1. The chain is stored as `preparing` + `waiting` and priced as a whole once the video is fetched. A page link in a later step refuses the whole request.
- A step whose model name is ambiguous or unknown stops the chain with a message. There is no pick-a-number follow-up, so the user asks again.
- A later step that needs media but names none takes the previous step's result.
- Starting a later step rechecks that generation is on and the user is still allowed. It does not reprice or ask again.
- A chain counts one active job per step against the concurrency limits (default 2 per user), so a 2 or 3 step chain blocks new requests from that user until it shrinks.
- A later step priced on an earlier video with no set length uses the unknown-length rule, so the chain asks for a yes.
- The admin cancel and `confirm`/`cancel` on any row apply to the whole chain.

For later tasks
- `GenerationDeliveryService` now takes `GenerationService` as its 6th constructor argument. `notify` adds the "step N of M" wording and stops later steps when the job it is given is `failed` and part of a chain.
- New LLM operations: generation.stepResult, generation.stepFailed, generation.stepBlocked, generation.tooManySteps.
- No schema, migration or `generation.types.ts` change.

Not verified
- The planner prompt for `steps` has only run against the fake LLM. Try "generate an image of a knight, then animate it" on the dev bot.
- A database error between marking a step failed and cancelling the steps after it could leave a `waiting` row. It can be cancelled from the admin page.

### 2026-12-23 · T32 · done
Live test (MUAPI_LIVE=1, sandbox key, in lilnas-tdr-dev): "Tests: 9 passed, 9 total", 1 suite, 15.9 s.

What was observed
- Image edit (qwen-image-edit, $0.03): a PNG in `generations`, passed as its public link, was sent as `image_url` and delivered.
- Video edit (happywan-prime-video-edit, 4 s MP4 made by ffmpeg in the container): durationSec 4, cost $0.60, equal to the 4-second estimate ($0.75 with no duration). It stopped at awaiting_confirmation with no `duration` in the body.
- Incapable: two images on qwen-image-edit gave "takes no reference images" and 5 alternatives (first qwen-image-edit-plus). No row was written.
- Chain (z-image-turbo, then wan2.2-image-to-video, $0.307): asked first, ran to the end after confirm. Step 2's image_url was step 1's stored output. Posts were "step 1 of 2: ..." with no mention, then the video with a mention.
- Page link (19 s YouTube video): preparing, then downloaded to `videos`, durationSec 19.013, $3.00 (billed as 20 s, rounded up), awaiting_confirmation, with the price post and follow-up.
- API: `jobs?limit=5` has counts {total, matching, byStatus}; with a status filter, total stays and matching narrows. Spend rows have `roomAt`: set for the person at the cap (oldest charged job + 24 h), null below it.

Admin page against the mockup (1280 and 390)
- Matches: panel order, two-column Limits and Default models, spend bars (amber, red, "At the cap, Room again at ..."), table columns, phone cards, no horizontal scroll at 390.
- Known and wanted: no price unit; count reads "5 of 5".
- Differences: the owner's "Set in the server's configuration" line is missing at 390 (defect below); zero shows as "$0", mockup has "$0.00"; dates and times are 12-hour US style ("Dec 23, 2026, 09:55 PM", mockup "12 Dec 2026, 09:12"), likely the browser locale; the Spend caption adds "nor do jobs cancelled before MuAPI accepted them" (intended per T31); no user avatar in the header, likely because the loopback port has no login.
- Not compared: Load more, opened rows, pickers, cancel buttons and dialog.
- A "1 Insight" dev badge is Next's security advisory for 16.4.2 (also noted by T31). Not upgraded.

Decisions
- The page-link test gives the download client no Discord identity, so the made-up user is not added to lilnas-auth's Discord account list. The real DownloadClientFactory headers are therefore not exercised.
- It adds a unique query parameter to the YouTube URL, because videos are keyed by exact URL and deleting the job would otherwise remove an earlier download's files.
- The dev database had no jobs, so I inserted 5 finished rows to check `roomAt` and the populated layout, then deleted them (count back to 0). Nothing was clicked that changes settings or jobs.

Cleanup
- Test inputs, outputs and the downloaded video return 404; the scratch database was dropped.
- The production download service keeps one history row for the test (job KETxj-0BYZBaVdcJ2_8ck, completed, no files). Its delete route removes files only.
- tdr-dev is stopped, tdr-dev-db left running; .env.dev, *.decrypted and screenshots removed.
- `@lilnas/ui` was built on the host before starting the stack, to avoid the T23 defect.

Checks: lint and type-check clean; scoped jest "Tests: 1822 passed, 1822 total"; secrets verify and mockups:lint pass.

Defects:

- not blocking · Admin UI never hydrates on the 127.0.0.1 loopback port · apps/tdr-bot/next.config.js (allowedDevOrigins)
  Dev server logs: Blocked cross-origin request to Next.js dev resource /_next/hmr from "127.0.0.1". The browser makes 0 /api requests and stays on 'Fetching jobs…'; /reminders does the same, so it is not specific to this page. http://localhost:8091 works. Dev server only.
- not blocking · Owner's configuration note is hidden at phone width · apps/tdr-bot/src/app/generation/AccessSection.tsx:51
  At 390 only the Owner badge shows (class max-sm:hidden); the 390 mockup shows 'Set in the server's configuration' under the owner's username.
- not blocking · Console 404 for favicon.ico · apps/tdr-bot admin app
  GET http://localhost:8091/favicon.ico: 404, the only console error on the generation page.

### 2026-12-24 · Phase 4 · review cycle 1
Pass 1 (T30): T30 adds the routes, types and view mapping the task asked for. They agree with the settings, catalog, repository and service contracts. The one finding is a narrow race where cancelling a chain step can return a different step's job.
Pass 2 (T26): The resolver, its module wiring and the service change mostly match the task: groups, link freshness, host limits and InputError handling hold up. One P1: history media the user reached by replying to another person's message is silently dropped, because ownership is checked on the message holding the file instead of the user's own history message.
Pass 3 (T27): T27 matches its task body on input listing, task-type rules, capability check, alternatives, follow-up inputs and requestMessageId, and I read the whole slice. One plan-mandated P1: an edit or animate request with no usable input silently becomes a paid text-only generation. The two P2s are wrong or run-together text in capability refusals.
Pass 4 (T31): The /generation page matches its task body: every section, route, nav link and required test is present, and all hunks were read. One P1: the cancel dialog says nothing was sent and nothing counts toward the cap when you cancel a waiting chain step whose earlier step is already running. Three P2 notes cover the same copy flipping mid-cancel, saves waiting on MuAPI, and a page that never notices new jobs while idle.
Pass 5 (T28): The prepare/continue flow matches the task: one row updated by compare-and-set, cap re-checked under the lock, and cancel, timeout and restart resume all handled. One deterministic bug: a requester whose Discord display name has characters outside Latin-1 can never use a page link, because the name goes out as a raw HTTP header. Three smaller gaps are noted as P2.
Pass 6 (T43): T43 matches its task body: job counts, roomAt, the toolbar, the status filter and the at-cap line are built as specified, and each listed case has a test. I read every hunk of this slice and found no defects.
Pass 7 (T29): The core chain path is sound: one decision on the sum, compare-and-set hand-off, failure and cancel across the chain, and intermediate posts without a mention. Two chain requests are handled worse than their single-step equivalents: a video page link in a later step is refused, and a model that cannot take a step's media is reported without the models that can.
Pass 8 (T32): T32 only extends the live test. All five requested cases are present, their assertions match the current service, prepare, delivery and guard code, and cleanup covers objects, the scratch database and the download job. No defects found; the live run's own result is not visible in the packet.
Seams pass: Seams pass: types, call sites, operation names, API shapes and the chain hand-off agree across the tasks. Two user-facing disagreements remain around cancelling: chat cancel never reaches the new preparing jobs or running chains, and the admin cancel dialog misstates a chain's charges. There is also a P2 on confirmation expiry.
Consolidation: Nine passes merge into 19 distinct findings: 7 P1 and 12 P2. The 7 P1s and one P2 are listed as findings; the other 11 P2s are over the 8-finding cap and are kept under declined, marked 'P2 over the cap'.

- F32 · P1 · Page links always fail for users whose display name is not Latin-1 — apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts:447 → R13
- F33 · P1 · Chat 'cancel that' cannot stop a page-link job being fetched or a running chain — apps/tdr-bot/src/llm/skills/generation/skill.ts:1406 → R14
- F34 · P1 · plan-mandated · Edit request with no usable input runs as a paid text-only generation — apps/tdr-bot/src/llm/skills/generation/inputs.ts:155 → R15
- F35 · P1 · History drops media the user reached by replying to someone else's message — apps/tdr-bot/src/generation/inputs/generation-input-resolver.service.ts:251 → R16
- F36 · P1 · A video page link in step 2 or 3 refuses the whole chain — apps/tdr-bot/src/generation/service/generation.service.ts:441 → R17
- F37 · P1 · Cancel dialog says nothing was sent to MuAPI while an earlier chain step is running — apps/tdr-bot/src/app/generation/format.ts:197 → R18
- F38 · P1 · A chain step whose model cannot take the media offers no alternatives — apps/tdr-bot/src/llm/skills/generation/skill.ts:679 → R19

Notes:
- F39 · P2 · Price question can expire right after it is posted for a job resumed late — apps/tdr-bot/src/generation/jobs/generation-jobs.repository.ts:373

Suspicions:
- @image numbers can be wrong when a model has both image_url and images_list — apps/tdr-bot/src/llm/skills/generation/inputs.ts:236 · With two source images, placeMedia puts the second at the head of images_list, but describeCarried calls the first reference @image1, so the prompt may point at the wrong picture. · confirm by: Compare describeCarried with placeMedia for two sources and one reference on a catalog model that has both fields.
- A database error while listing inputs now fails every generation turn — apps/tdr-bot/src/llm/skills/generation/skill.ts:269 · resolver.available() runs unguarded before the plan step and reads the jobs table, so even a question about models would throw. · confirm by: Run the skill with a repository whose recentCompleted rejects and a list_models plan.
- Removing one person and adding another quickly can restore the removed one — apps/tdr-bot/src/app/generation/AccessSection.tsx:150 · Each change sends the whole allowedUserIds list from cached settings, and the picker is not disabled while an update is pending. · confirm by: A page.spec.tsx case that holds the Remove request pending, picks a member, and checks the second patch.
- Shutdown drain may miss a prepared job that is still being priced — apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts:127 · onModuleDestroy does not wait for a running continuePrepared, so a submit could reach MuAPI without its request id being stored. · confirm by: A test that calls both onModuleDestroy hooks while guard.price is pending, then checks whether client.submit is called.
- A crash between failing a step and stopping the rest leaves a waiting row for good — apps/tdr-bot/src/generation/service/generation.service.ts:558 · stopLaterSteps is a separate write after a step is marked failed, and nothing scans for waiting rows whose earlier step has ended. Such a row holds a concurrency slot and counts as spend. · confirm by: Mark step 1 failed without calling notify, run a fresh poller tick, and check whether the waiting rows are released.
- A voiced stepBlocked reply may drop the suggested model names — apps/tdr-bot/src/llm/skills/generation/skill.ts:780 · For an ambiguous or unknown model, stepModel returns no require, so only the step number must survive voicing. · confirm by: Run a chain with an ambiguous model name on the dev bot several times and check that the candidates are always named.

Spec check:
- missing: Fetching a video from a link is not a step: it is an input. (apps/tdr-bot/src/generation/service/generation.service.ts) — Works only for step 1. Reported as a P1.
- extra: GET /generation/models by taskType, 400 for an unknown task type (apps/tdr-bot/src/api/generation.controller.ts) — Leaving out taskType lists all five types, and a catalog failure answers 502.
- extra: A default model must exist in the catalog and belong to that task type (apps/tdr-bot/src/api/generation.controller.ts) — Only defaults that differ from the stored ones are checked.
- extra: Say exactly what does not fit (apps/tdr-bot/src/llm/skills/generation/format.ts) — Listing.keep always prints the exact reason under the voiced lead-in.
- extra: The cheapest model that can (apps/tdr-bot/src/llm/skills/generation/inputs.ts) — Alternatives and stand-ins must also have a prompt field.
- extra: Save behaves like the Settings page (apps/tdr-bot/src/app/generation/limits.ts) — The form also rejects a per-person limit above the overall one; the server does not.
- misunderstood: H refs: media on this user's earlier messages in history, newest first, at most 5 (apps/tdr-bot/src/generation/inputs/generation-input-resolver.service.ts) — Built as media whose original message this user wrote. Reported as a P1.
- misunderstood: Any step that cannot be built stops the whole request with that step's message. (apps/tdr-bot/src/llm/skills/generation/skill.ts) — The chain message leaves out the alternatives. Reported as a P1.
- misunderstood: cancel on it also cancels the download (apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts) — A queued download is not cancelled. P2 over the cap.
- misunderstood: The job list refreshes every 5 seconds while any job is in flight. (apps/tdr-bot/src/queries/useGeneration.ts) — Only when the page already knows of one. P2 over the cap.
- unverifiable: The whole site is behind lilnas-auth; these routes add no auth of their own. (apps/tdr-bot/deploy.yml) — Confirm the new PUT and POST routes are only reachable through the authenticated router.
- unverifiable: Branch on the paid probe's finding (T7), and on T16's Instagram result (T26 and T28 task notes) — The notes say both kinds of link work, but neither recorded result is in the packets.
- unverifiable: 'this' and 'it' with nothing attached mean the most recent result or the replied-to message; most requests are one step (apps/tdr-bot/src/llm/skills/generation/prompts.ts) — Tests script the plan output; check the choice of input and step count on the dev bot.
- unverifiable: The page has the mockup's sections, status counts and at-cap line (apps/tdr-bot/src/app/generation/) — Compare with the mockup in a browser at 1280 and 390 px.
- unverifiable: Proven by: the live test's Tests line and the screenshots' comparison (T32 task notes) — The only line shown is the normal suite, which excludes live tests. Also confirm the dev API check and the worktree cleanup.

Declined to judge:
- P2 over the cap: cancelling during a later step's submit is overwritten back to submitted, then polled and delivered (apps/tdr-bot/src/generation/service/generation.service.ts:538). Fix: store the outcome with a compare-and-set transition. — Only 8 findings are kept. The seams pass says the unconditional update was already recorded as F17 in an earlier phase.
- P2 over the cap: lowering the daily cap mid-chain fails an already agreed step, because guard.decide with cost 0 still checks the cap (apps/tdr-bot/src/generation/service/generation.service.ts:530). Fix: use an access-only check. — Only 8 findings are kept.
- P2 over the cap: a restart after pricing loses the price question or failure message, since only preparing rows are resumed (apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts:198). Fix: record that it was posted and re-post on startup. — Only 8 findings are kept.
- P2 over the cap: cancel or timeout does not stop a download that is still queued, because the download service refuses to cancel a Pending job (apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts:463). — Only 8 findings are kept.
- P2 over the cap: the 'got the video' post for a chain does not require its prices or total, so voicing can drop the cost (apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts:314). — Only 8 findings are kept.
- P2 over the cap, two in refusal text: 'takes no images' is said of models that do take images but need an unfillable field (apps/tdr-bot/src/llm/skills/generation/inputs.ts:197), and several service reasons run together with no punctuation when there are no alternatives (apps/tdr-bot/src/llm/skills/generation/skill.ts:775). — Only 8 findings are kept.
- P2 over the cap, two on cancel: the route can answer 200 with a different chain step's job (apps/tdr-bot/src/api/generation.controller.ts:230), and the dialog flips to 'Nothing has been sent' while a submitted job's cancel is finishing (apps/tdr-bot/src/app/generation/JobsSection.tsx:276). — Only 8 findings are kept.
- P2 over the cap, two in apps/tdr-bot/src/queries/useGeneration.ts: saves and cancels stay pending until the MuAPI balance call returns, up to 15 s (line 60), and an idle page never notices a job that starts or a yes given in Discord (line 79). — Only 8 findings are kept.

Checked:
- Cancelling one step cancels the whole chain — apps/tdr-bot/src/generation/service/generation.service.ts cancel(): True: it loops over listChain, submitted steps included.
- Header-safety of the Discord identity — packages/utils/src/download/client.ts withDiscordIdentity: Names are sent raw; Node's fetch throws a TypeError for emoji or CJK names.
- Reply media in stored history carries another message's id — apps/tdr-bot/src/messages/message-media.ts: Confirmed: it is stored on the user's message with the replied-to message's id.
- Next step started twice after a delivery retry or restart — apps/tdr-bot/src/generation/delivery/generation-delivery.service.ts: Only a waiting row is claimed, by compare-and-set.
- Cancel racing with pricing, or two page links passing the concurrency cap — apps/tdr-bot/src/generation/service/generation.service.ts: The compare-and-set from preparing submits nothing after a cancel, and the precheck is repeated under the user lock.
- Spend, counts or response shapes disagree between guard, API and page — apps/tdr-bot/src/generation/guard/generation-guard.service.ts, apps/tdr-bot/src/api/api.types.ts: They agree, and waiting steps count toward the cap.
- Fetching a URL taken from user text — apps/tdr-bot/src/generation/inputs/generation-input-resolver.service.ts: Link and page sources never reach httpRangeReader.

### 2026-12-23 · R16 · done
- The history HumanMessage built in sendMessage now carries additional_kwargs.senderId (the Discord user id). Anything else that writes a human message with media into a thread must set it too.
- In history, a stamped message's media (attachment and reply items) is offered only to its sender, with no Discord author lookup.
- Unstamped messages (checkpointed before this change) offer only attachment items, by author lookup. Their reply items are no longer offered, even if the user had replied to their own message.
- A reply item on another user's message is not offered, even when the replied-to file is this user's own. This follows the finding's ownership rule.

### 2026-12-23 · R15 · done
Reproduced first: the 7 new cases failed on the old code, then passed after the fix.
GenerationSkill now replies through say() with the new operation `generation.missingMedia` when the planned task is image-to-image, image-to-video or video-to-video and no input was chosen. There is no fill call, no service call and no follow-up. The precheck still runs first.
Decision: the same guard covers the first step of a chain, which had the same silent downgrade. Later steps still take the previous step's result.
A voiced reply must still mention attach, link and reply, or the fixed text is sent.
`inputs.ts` and `settleTaskType` are unchanged. Text-to-image and text-to-video plans behave as before; the two `nothing` rows in inputs.test.ts now plan text tasks.
The check is on the chosen inputs, so if the plan step picks none despite an attachment, the user is now asked for it instead of getting a text-only generation.

### 2026-12-23 · R14 · done
Reproduced first: the four new cancel scenarios failed on the old code, then passed with the fix.
- cancelWaiting now falls back to the newest of the user's last 25 jobs in the channel that is
  `preparing` or `waiting`. It uses the existing `service.recent`, so there is no new repository query.
- cancelJob replies CANCELLED_AFTER_SEND_TEXT when any row of the job or chain has a
  muapiRequestId or nextPollAt (counted for a submit).
- A lone `submitted` job (no chain) still gets "nothing is waiting for a yes", as before; the
  finding did not cover it.
- The new tests add `latestAwaitingConfirmation` and `recentForUser` to the harness's fake jobs
  inside chain.test.ts, so the shared chain-harness.ts is unchanged.

### 2026-12-23 · R13 · run branch fails its own checks
This is not a merge conflict. R13 is done and verified, but the run branch fails its own checks in the run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation`, with or without R13:

- `pnpm --filter @lilnas/utils build && pnpm --filter @lilnas/ui build && pnpm --filter @lilnas/media build && NODE_OPTIONS='--experimental-vm-modules --no-warnings=ExperimentalWarning' pnpm --filter @lilnas/tdr-bot exec jest --maxWorkers=2 src/generation src/llm src/messages src/api src/app src/components src/commands/__tests__`

That is usually a gitignored build output or install the run worktree lacks, or a check already red on the run branch. No resolver can fix it, since resolvers work in the task worktree. Fix the run worktree (or the plan’s `setup:`/`checks:`) and press **Retry integration**, which keeps R13’s work. Skipping the task is also possible, but the next task’s checks will fail the same way.

### 2026-12-23 · R19 · done
Reproduced first: the two new expectations failed before the fix.
generateChain's misfit reply now adds "these could: A, B. ask again with one of those." and requires those names in the voiced reply.
If the catalog list fails, or nothing fits, the plain reason is kept. There is no pick follow-up, as for other chain step problems.
offerAlternatives and the chain branch now share a private alternativesFor helper.
Checks: lint, type-check, secrets verify and mockups:lint pass. Jest: 1837 passed, 1 failed.
The failure is src/generation/poller/__tests__/generation-poller.chain.test.ts, "runs the steps one after the other to the end"
(got delivering/waiting, expected completed/submitted). Run alone three times it failed twice and passed once.
That test does not import the generation skill, and I did not change it or its harness.

### 2026-12-23 · R17 · done
F36 reproduced by the new tests, then fixed.
- A chain with a page link in any step is stored with step 1 `preparing` and the rest `waiting`, even if step 1 has no link. So step 1 doesn't run until every linked video is in.
- GenerationPrepareService now fetches page inputs from every row of the chain, keeping each `downloadJobId` on its own row, then calls continuePrepared once.
- A failed download for a later step marks step 1 `failed` and cancels the rest. Nothing is priced, submitted or charged.
- PAGE_IN_LATER_STEP_MESSAGE is gone. The test that expected the refusal was replaced, as the finding suggested.
- Test harness: added a `swap` model (video + image). `tick()` now waits up to 3 s on the clock instead of 200 setImmediate turns. With the old wait, one new test and the existing poller chain test "runs the steps one after the other to the end" failed in the full run and passed alone.
- Unit tests only; nothing was tried against Discord or MuAPI.

### 2026-12-23 · T44 · done
No exported name, type or public signature changed. The repository, skill, delivery and poller are untouched.
- `submit` now writes its outcome with `transition` from `submitted`. If MuAPI accepted a job whose row has moved on, it stores only `muapiRequestId` and `submittedAt`.
- `request` / `confirm` / `continuePrepared` can now return `{ kind: 'submitted', job }` with `job.status === 'cancelled'` (an admin cancel during the call). The skill's wording for that case is unchanged, as the task asked.
- In the service test, `held` and `untilSent` moved to module level (`held` also has `fail`), and `FakeJobs` gained `listDuePolls`.

### 2026-12-23 · R13 · conflict: manual_resolved
This is not a merge conflict: the run branch fails its own checks in the run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation` (`pnpm --filter @lilnas/utils build && pnpm --filter @lilnas/ui build && pnpm --filter @lilnas/media build && NODE_OPTIONS='--experimental-vm-modules --no-warnings=ExperimentalWarning' pnpm --filter @lilnas/tdr-bot exec jest --maxWorkers=2 src/generation src/llm src/messages src/api src/app src/components src/commands/__tests__`), with or without the task.

The run worktree `/home/jeremy/.nexus-code/worktrees/lilnas/feat-tdr-bot-muapi-generation` was fixed by hand; the integration is retried with R13’s work kept.

### 2026-12-23 · R13 · done
`DownloadClient.withDiscordIdentity` now omits a display name that has characters outside header-safe Latin-1, and sends the user id when `discordUsername` is not header-safe. `generation-prepare.service.ts` needed no change, because its lookup-failure fallback goes through the same method.
All four plan checks pass (tdr-bot jest: 1825 passed). Also run: `@lilnas/utils` lint, type-check and `src/download` tests (558 passed), and the `download-client.factory` tests (5 passed). Rebuild `@lilnas/utils` before running tdr-bot tests.
Unchanged: when the user lookup fails and the stored display name is header-safe, it is still sent as `x-discord-username`, although that field is meant to hold the handle.

### 2026-12-23 · R18 · conflict: delegate_agent
The squash merge conflicted in `apps/tdr-bot/src/generation/__tests__/helpers/chain-harness.ts`. Integrated since its base: R15 · P1 Edit request with no usable input runs as a paid text-only generation; R14 · P1 Chat 'cancel that' cannot stop a page-link job being fetched or a running chain; R19 · P1 A chain step whose model cannot take the media offers no alternatives; R17 · P1 A video page link in step 2 or 3 refuses the whole chain; T44 · A cancel that lands while a job is being sent to MuAPI stays a cancel.

Resolve with an agent: claude, opus (try 1).

### 2026-12-23 · R18 · resolver: done
Merged feat/tdr-bot-muapi-generation (at ba14f120) into R18. The only conflict was `tick` in chain-harness.ts, where both sides fixed the same flaky wait. The merged version waits for the delivery promises to settle (R18), limited to 3 seconds (run branch). SWAP_MODEL and extraModels from the run branch are kept, and R18's cancelCopy change is intact.
Checks: builds, lint, type-check, secrets verify and mockups:lint pass; jest 1861/1861 tests in 99 suites.
The run branch has since gained two plan-doc-only commits (80e30656, e8d3090d). They are not in this merge; a trial merge with them has no conflicts.

### 2026-12-23 · R18 · done
Reproduced and fixed F37. The new tests failed on the old code and pass now.
- `cancelCopy(job, steps?)` says MuAPI may still bill when the job or any step of its chain is `submitted`. For a chain job whose steps are unknown, it uses a conditional sentence ("If MuAPI has already started a step of that chain…") instead of claiming nothing was sent.
- `CancelJobDialog` loads the chain with `useGenerationJob`. It trusts the steps only once they have been fetched since the dialog opened and without error, so a chain cached from an opened row is ignored until it is re-read.
- Left as is, outside the finding: with an earlier step `delivering` or `completed` (sent, but not cancelled by this action), a waiting step's dialog still says "Nothing has been sent to MuAPI".
Checks: lint, type-check, `secrets verify` and `mockups:lint` pass. The full jest run had 1830 of 1831 passing. The one failure was `generation/poller/__tests__/generation-poller.chain.test.ts` ("runs the steps one after the other to the end"), server code this task doesn't touch. The `src/generation/poller` suites passed 63/63 when rerun alone, so it looks flaky under load.

### 2026-12-24 · Phase 4 · review cycle 2
All seven P1 findings from cycle 1 (F32-F38) are fixed with regression tests, and T44's compare-and-set submit matches its task. I read every hunk of the remediation diff and found no new P0 or P1 defects; two low-impact wording and targeting cases are noted for a person.

Earlier findings: F32 fixed, F33 fixed, F34 fixed, F35 fixed, F36 fixed, F37 fixed, F38 fixed.

Suspicions:
- 'cancel that' may cancel an older price question instead of the page-link job just posted — apps/tdr-bot/src/llm/skills/generation/skill.ts:1453 · cancelWaiting always prefers a job awaiting confirmation, even when a newer job of the same user is preparing. The user is told 'ok, cancelled. nothing was charged' while the newer job carries on, and it may run if it is under the auto-run limit. R14's suggested fix asked for this order, so it may be accepted. · confirm by: A skill test with an awaiting_confirmation row and a newer preparing row for the same user and channel, plus a decision on which one 'that' means.

Declined to judge:
- The cancel dialog on a waiting step still says 'Nothing has been sent to MuAPI' while the earlier step is delivering. — The window is short, the cancel does not touch the delivering step, and the sentence is true of the steps being cancelled. R18 disclosed it.
- Reply media on history messages stored before the senderId stamp is no longer offered. — It only affects old checkpointed messages. The stored item cannot show who replied, and the F35 fix asked for the author lookup on attachments only.
- Invalid fill values on a step with a page link only surface after the download. — T28 already behaved this way for a single job, and nothing is charged.
- 'cancel that' does not stop a lone submitted job, or a chain whose last step is already submitted. — This behaviour predates the fix and is outside F33. MuAPI bills an accepted job anyway.
- No cancel record of a possible charge when a job is cancelled mid-submit and MuAPI then never answers. — T44 says to leave the row alone when the call failed and the row is no longer submitted.

Checked:
- A cancel during submit is overwritten — apps/tdr-bot/src/generation/service/generation.service.ts submit and startNextStep: Both outcomes use transition from 'submitted'. An accepted job on a cancelled row stores only the request id and submittedAt, and startNextStep returns none in both cases.
- A cancel interleaves with claiming a prepared chain's rows — apps/tdr-bot/src/generation/service/generation.service.ts claimPrepared and cancel: Both walk the rows in step order with compare-and-set. No order leaves a row submitted without the cancel also reaching it.
- Later-step page inputs are lost or written to the wrong row — apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts prepare and fetchVideo: Each row stores its own inputs under its own held status (preparing or waiting). A restart skips converted inputs and resumes on a stored downloadJobId.
- A failed later-step download leaves waiting rows — apps/tdr-bot/src/generation/prepare/generation-prepare.service.ts fail: Step 1 is marked failed and stopLaterSteps cancels the rest. The post says none of the steps were run or charged.
- senderId does not match the id the resolver compares — apps/tdr-bot/src/messages/llm/llm-orchestration.service.ts sendMessage: The stamp and the graph state's userId are both finalUserId.
- The cancel dialog trusts a stale cached chain — apps/tdr-bot/src/app/generation/CancelJobDialog.tsx with the 60 s staleTime in components/Provider.tsx: Steps are used only after a fetch made since the dialog opened and without an error. Otherwise the conditional sentence is shown, so it fails safe.
- A cancelled job is wrongly described as not charged — apps/tdr-bot/src/llm/skills/generation/skill.ts cancelJob: nextPollAt is set only when a row is counted for a submit, and is null on waiting and awaiting_confirmation chain rows, so sent and unsent are told apart.
- The header check rejects valid names or lets bad ones through — packages/utils/src/download/client.ts HEADER_SAFE: It allows tab, printable ASCII and 0x80-0xFF only. Tests check it against real Headers.

### 2026-12-24 · T33 · done
Full suite, run once with --maxWorkers=2: "Tests: 3160 passed, 3160 total" (156 suites). No failing suites.

Trial checkout: /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi, detached at 93632d36 (same as this branch's HEAD).

Health (http://127.0.0.1:8091/api/generation/health):
{"configured":true,"sandbox":true,"enabled":true,"catalogModels":688,"pollerRunning":true,"activeJobs":0}
/generation answers 200. lilnas-tdr-dev is healthy with 0 restarts. The log has "TDR bot initialized" (Discord ready event) and 6 guild commands registered in the dev guild. No errors and no "Can't resolve" lines since the last start.

Restart command: docker restart lilnas-tdr-dev
If the container was removed:
docker compose -p lilnas-dev -f /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi/apps/tdr-bot/deploy.dev.yml up -d

For the push-2 checklist:
- The idle reaper's default is 2 hours (DEFAULT_MAX_IDLE_HOURS=2). I did not check whether Discord traffic counts as activity, so confirm lilnas-tdr-dev is up before testing and restart it if not.
- The trial's .env.dev already had both tester-id lines and no DOWNLOAD_API_URL or DOWNLOAD_URL, so it was not edited.
- The trial keeps apps/tdr-bot/.env.prod.decrypted, which compose needs. All *.decrypted files in this task's worktree were removed.
- tdr-dev-db was already running and was not recreated.
- The entrypoint still does not build @lilnas/ui. The trial already had packages/ui/dist, and packages/ui has not changed since the previous trial commit.

Plan checks: lint and type-check clean, scoped jest "Tests: 1861 passed, 1861 total", secrets verify and mockups:lint pass.

No commits: nothing to integrate.

### 2026-12-24 · T40 · partial
Report: /storage/files/tdr-bot/plan-023/push-2/report.md (screenshots beside it)
https://files.lilnas.io/tdr-bot/plan-023/push-2/report.md
Trial commit: 24ffcd89 (dev bot left running on it, healthy, sandbox). First run of push-2.

| # | check | result |
|---|---|---|
| 1-3 | edit attachment, edit result, animate | pass |
| 4 | video priced by length ($0.52 for 4 s) | pass |
| 5-6 | link reference, reply to picture | pass |
| 7-8 | capability check, page link | pass |
| 9-11 | chain, status, voice (0 fallbacks) | pass |
| 12 | page loads | FAIL |
| 13-15 | settings, spend and cap, job history | pass |
| 16-18 | cancel, people, off switch | pass |

Plan checks: lint and type-check clean; jest "Tests: 1861 passed, 1861 total"; secrets verify and mockups:lint pass.
Dev settings row equals the copy taken before the run. 12 test job rows remain in the dev database.

For the owner, none counted as failures:
- The sandbox's video-edit mock is an AVIF picture, which the bot posts as "-0.png" and calls a video (generation-delivery.service.ts has no image/avif extension).
- The Next dev overlay reports a known security vulnerability in Next.js 16.4.2, the version the repo runs. I did not verify it; it is outside this plan.
- DISCORD_SCRIPTS_DEV_TOKEN in the main checkout's apps/tdr-bot/.env is rejected (TokenInvalid) by scripts/get-channel-messages.ts.

Defects:

- blocking · Reloading /generation soon after a load returns 500 on /api/reminders/members, with console errors and a members error on the page · apps/tdr-bot/src/api/reminders.controller.ts:103
  Check 12 (page shows its data with no console error). No Discord message and no job row involved.
  Steps: open http://localhost:8091/generation, then reload within about 30 s.
  Expected: members load, no console error.
  Got: GET /api/reminders/members -> 500 {"statusCode":500,"message":"Internal server error"} (4 times with retries);
  console "Failed to load resource: the server responded with a status of 500"; the Access card shows
  "Couldn't load the server's members. People show as ids until the bot's API answers. Reload the page to try again."
  and a person cannot be added.
  Log: "[00:29:52.942] ERROR (642): Request with opcode 8 was rate limited. Retry after 21.095 seconds."
  (GatewayRateLimitError, url /reminders/members). 9 such ERROR lines in the window, the only errors.
  Reproduced twice; loads more than 30 s apart are clean.
  Cause: members() calls guild.members.fetch() on every request and Discord rate-limits that gateway call.
  The endpoint is also on main, where the reminders page calls it only from the reminder dialog; the new
  generation page (src/app/generation/page.tsx:45, useMembers) calls it on every load.
  curl http://127.0.0.1:8091/api/reminders/members inside the window also returns 500.
  Screenshot: /storage/files/tdr-bot/plan-023/push-2/12-members-error-after-reload-1280.png

No commits: nothing to integrate.

### 2026-12-24 · T40 · defects → R20
T40 reported 1 blocking defect at attempt 1, sent to R20; it runs again at round 2 to re-check.

- R20 · Reloading /generation soon after a load returns 500 on /api/reminders/members, with console errors and a members error on the page (`apps/tdr-bot/src/api/reminders.controller.ts:103`): Check 12 (page shows its data with no console error). No Discord message and no job row involved.
Steps: open http://localhost:8091/generation, then reload within about 30 s.
Expected: members load, no console error.
Got: GET /api/reminders/members -> 500 {"statusCode":500,"message":"Internal server error"} (4 times with retries);
console "Failed to load resource: the server responded with a status of 500"; the Access card shows
"Couldn't load the server's members. People show as ids until the bot's API answers. Reload the page to try again."
and a person cannot be added.
Log: "[00:29:52.942] ERROR (642): Request with opcode 8 was rate limited. Retry after 21.095 seconds."
(GatewayRateLimitError, url /reminders/members). 9 such ERROR lines in the window, the only errors.
Reproduced twice; loads more than 30 s apart are clean.
Cause: members() calls guild.members.fetch() on every request and Discord rate-limits that gateway call.
The endpoint is also on main, where the reminders page calls it only from the reminder dialog; the new
generation page (src/app/generation/page.tsx:45, useMembers) calls it on every load.
curl http://127.0.0.1:8091/api/reminders/members inside the window also returns 500.
Screenshot: /storage/files/tdr-bot/plan-023/push-2/12-members-error-after-reload-1280.png

### 2026-12-24 · R20 · done
RemindersController.members() calls guild.members.fetch() only when members.cache.size < guild.memberCount, and concurrent requests share the one in-flight fetch. Otherwise it serves the cache, which the GuildMembers intent keeps current (read in discord.js 14.27.0 source).
For T40 re-check 12: move the dev bot's trial checkout to a commit containing 61ed7497, load /generation, then reload within 30 s. Not verified against real Discord here, only with fakes.
Remaining edge: on a freshly restarted bot, if the previous process fetched all members less than about 30 s earlier, the first load can still be rate limited and return 500 until a later request succeeds. So leave about 30 s between the restart and the first load if the old process had just served the page.

### 2026-12-24 · T40 · done
Re-check: 18 of 18 checks pass on trial commit 0dbbf265. No blocking defect.
Report: /storage/files/tdr-bot/plan-023/push-2/report.md
https://files.lilnas.io/tdr-bot/plan-023/push-2/report.md (screenshots beside it)

| # | check | result |
|---|---|---|
| 1 | edit attachment | pass |
| 2 | edit earlier result | pass |
| 3 | animate attachment | pass |
| 4 | video priced by length ($0.52 for 4 s) | pass |
| 5 | image link as reference | pass |
| 6 | reply to a picture | pass |
| 7 | capability check | pass |
| 8 | video page link | pass |
| 9 | chain | pass |
| 10 | status | pass |
| 11 | voice (0 fallbacks) | pass |
| 12 | page loads and reloads | pass |
| 13 | settings | pass |
| 14 | spend and cap | pass |
| 15 | job history | pass |
| 16 | cancel | pass |
| 17 | people | pass |
| 18 | off switch | pass |

R20: quick reloads and concurrent member requests all returned 200, with 0 rate-limit lines.
The dev guild is tiny, so the remaining members.fetch() branch was probably not exercised
live (not measured); only R20's unit tests cover it.
Not failures, listed in the report for the owner: the page shows 500s if opened before the
API is up after a restart; sandbox video-edit output is image/avif posted as .png.
Logs: 0 ERROR and 0 WARN lines. Settings row restored, dev bot left running.
Plan checks: lint, type-check, jest (1865/1865), secrets verify and mockups:lint pass.

No commits: nothing to integrate.

### 2026-12-24 · H4 · approved
Approved.

### 2026-12-24 · T34 · blocked
NOT PUSHED. Nothing was changed: no push, no production command beyond read-only
inspect, dev bot not stopped, trial checkout still at
/home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi (0dbbf265).

Needed to proceed (owner decision):
A (recommended): accept that the push rebuilds 10 images and redeploys 12 services
(auth, auth-frontend, dashcam, dev-dashboard, download, equations, icloud-backup,
icloud-backup-frontend, me-token-tracker, portal, tdr-bot, theater), and amend T34's
diff-scope and image-plan conditions.
B: move R13's header-safety fix into apps/tdr-bot and restore packages/utils to main.

Head: afe5b665. origin/main and rollback sha: ec74c69f07dac27c20f2c4b41a30334bb5519c30.
Pushed sha: none. CI run for this push: none. Production checks: not run.
Newest successful push run is at ec74c69f
(https://github.com/codemonkey800/lilnas/actions/runs/51513723225), so the CI base
matches the base used for `ci detect`.

Passing conditions: ancestor, work present, no migration.

Rollback for tdr-bot (once pushed): revert on main and push, or
`cd /opt/lilnas && sudo -u deploy env LILNAS_TAG=ec74c69f07dac27c20f2c4b41a30334bb5519c30 docker compose up -d tdr-bot`.
The running lilnas-tdr-bot-1 has revision label ec74c69f. That run built only the
tdr-bot image, so under option A the other services cannot be rolled back with this
tag; revert on main instead.

Plan checks on this branch: lint and type-check pass, jest 1865/1865 (99 suites),
secrets verify and mockups:lint pass.

Follow-ups carried from T40, for the final report:
- the generation page shows 500s if opened before the API is up after a restart
- sandbox video-edit output is image/avif posted as .png
- R20's remaining members.fetch() branch was probably not exercised live

Retried.

### 2026-12-24 · T34 · blocked
NOT PUSHED. No push, no production change, no trial cleanup. Do not retry until T34 is
amended or the code changes, or it will stop at the same gate.

Needed: an owner or planner decision on change request C8 (delivered, unresolved).
A (recommended): amend T34 to allow packages/utils/src/download/** in the diff and the
10-image, 12-service plan, and to check that all 12 services come up.
B: move R13's fix into apps/tdr-bot and restore the two packages/utils files to main.

Shas
- head: 8f7f35ab
- pushed: none
- rollback (origin/main): ec74c69f07dac27c20f2c4b41a30334bb5519c30
- CI run for this push: none. Production checks: not run.

What A would redeploy
- images: auth, dashcam, dev-dashboard, download, equations, icloud-backup,
  me-token-tracker, portal, tdr-bot, theater
- services: those, plus auth-frontend and icloud-backup-frontend
- the 11 non-tdr-bot services run revision 40c221573cc3fa73a7ab7f8bc7041e3faa1ec556;
  `git diff 40c22157..ec74c69f` outside apps/tdr-bot and docs is empty
- withDiscordIdentity has two non-test callers, both in apps/tdr-bot
- auth restarting may briefly affect sign-in on protected sites; download restarting
  may interrupt downloads in progress (neither measured)

Rollback after a push: revert the pushed commits on main and push. For tdr-bot only:
`cd /opt/lilnas && sudo -u deploy env LILNAS_TAG=ec74c69f07dac27c20f2c4b41a30334bb5519c30 docker compose up -d tdr-bot`.
That tag does not cover the other 11 services.

Plan checks at 8f7f35ab: build, lint, type-check, jest 1865/1865 (99 suites),
secrets verify and mockups:lint all pass. Tree is clean.

Current state
- trial checkout still at /home/jeremy/.local/share/lilnas-trials/tdr-bot-muapi (0dbbf265)
- there is no tdr-dev container now, though T40 left the dev bot running; I did not
  check why. lilnas-tdr-dev-db is up.

Skipped or follow-up, for the final report
- H3 was skipped (push-1 manual try and go/no-go)
- 25 P2 review findings are noted and not fixed (F3-F13, F17-F23, F26-F31, F39)
- the generation page shows 500s if opened before the API is up after a restart
- sandbox video-edit output is image/avif posted as .png
- R20's remaining members.fetch() branch was probably not exercised live

Retried.

The owner chose option A in the planner chat on 2026-12-24: push as is, 10 images and 12 services. Your task body was rewritten for that after the last attempt started, and C8 and C9 are resolved. Read the body again from the start and follow it, not the earlier version: the two packages/utils files and the 10-image, 12-service CI plan are now expected and are not a reason to stop. Do not raise the same plan-impact again.

### 2026-12-24 · T34 · done
Push 2 is deployed and verified. Nothing was committed.

- Pushed sha: e1defee49b4421efc620697718d345d00be2b234 (2026-12-24T17:18:50Z)
- Rollback sha: ec74c69f07dac27c20f2c4b41a30334bb5519c30
- CI run: [51633047705](https://github.com/codemonkey800/lilnas/actions/runs/51633047705). 13 checks, 10 image builds and deploy succeeded; base-images skipped as planned
- Held-back images: none (the "Held back" text in the log is only workflow script source)

Pre-push gates, all passed
- origin/main was an ancestor of HEAD; outside apps/tdr-bot and docs only the two named packages/utils files, changing only withDiscordIdentity and its tests
- utils: 612/612 tests, lint and type-check clean. My first test call exited 1 because an extra `--` made jest treat `--maxWorkers=2` as a path; the rerun passed
- no migration; detect gave the expected 10 images and 12 services; newest successful CI sha equalled origin/main

Services (before: tdr-bot ec74c69f, the other eleven 40c22157; after: all e1defee4, running; rechecked at 17:28:30Z with StartedAt unmoved; 0 error lines since push)

| service | health | restarts | address before -> after | result |
|---|---|---|---|---|
| auth | healthy | 0 | 307 -> 307 | pass |
| auth-frontend | healthy | 0 | (auth's) | pass |
| dashcam | none | 0 | 200 -> 200 | pass |
| dev-dashboard | healthy | 0 | 302 -> 302 | pass |
| download | none | 0 | 302 -> 302 | pass |
| equations | none | 0 | 404 -> 404 | pass |
| icloud-backup | healthy | 0 | 302 -> 302 | pass |
| icloud-backup-frontend | healthy | 0 | (icloud-backup's) | pass |
| me-token-tracker | none | 0 | no address | pass |
| portal | none | 0 | 302 -> 302 | pass |
| tdr-bot | none | 0 | 302 -> 302 | pass |
| theater | none | 0 | 200 -> 200 | pass |

Log lines judged by
- auth, dev-dashboard, download, equations, icloud-backup, me-token-tracker, theater: "Nest application successfully started"
- download, equations: also "Successfully connected to minio."
- me-token-tracker: also "Successfully reloaded application commands."
- auth-frontend, dev-dashboard, icloud-backup-frontend, portal, theater: "✓ Ready in 0ms"
- dashcam: "Configuration complete; ready for start up", then GET / 200

tdr-bot checks, all passed
- compose ps: Up
- bot logged in: "TDR bot initialized" (the ready handler), emoji.reconcile synced 165, "Successfully reloaded application commands."
- skills: ["chat","generation","math","media","reminder"]
- jobs in flight at boot: submitted 0, delivering 0 (none to resume)
- no error or warn lines; one discord.js deprecation notice for the `ready` event name
- health: configured true, sandbox false, enabled true, pollerRunning true, catalogModels 688, activeJobs 0
- settings: 1 owner ID, 0 allowed user IDs, autoRunMaxUsd 0.25, dailyCapUsd 10
- summary: balanceUsd 50.365008; jobs?limit=5: empty list
- https://tdr.lilnas.io/generation: 302 to the auth.lilnas.io login

Plan checks at e1defee4: build, lint, type-check, jest 1865/1865 (99 suites), secrets verify and mockups:lint all pass.

Trial cleanup
- tdr-dev stop was a no-op (no container); the trial worktree is removed and pruned
- lilnas-tdr-dev-db (run from the main checkout's compose file) is still up
- the removed checkout's apps/tdr-bot/.env.dev had GENERATION_ALLOWED_USER_IDS, which the main checkout's .env.dev lacks; add it again before trying generation on a dev bot

Rollback for the owner (not run)
- everything: revert ec74c69f..e1defee4 on main and push (rebuilds the 10 images)
- tdr-bot alone: `cd /opt/lilnas && sudo -u deploy env LILNAS_TAG=ec74c69f07dac27c20f2c4b41a30334bb5519c30 docker compose up -d tdr-bot`
- another service alone: same command with LILNAS_TAG=40c221573cc3fa73a7ab7f8bc7041e3faa1ec556 and its name. This works only while the registry still holds that tag (not checked); the ec74c69f tag does not exist for the other apps

Skipped, partial or follow-up
- no real generation was run in production, so the first paid one is still unobserved
- H3 (push-1 manual try and go/no-go) was skipped
- 25 P2 review findings are noted and not fixed (F3-F13, F17-F23, F26-F31, F39)
- the generation page shows 500s if opened before the API is up after a restart
- sandbox video-edit output is image/avif posted as .png
- R20's remaining members.fetch() branch was probably not exercised live
- the deploy log warns of an orphan container, lilnas-nexus-code-mbp-1; this task did not touch it
- project memory now records the feature as deployed

No commits: nothing to integrate.

### 2026-12-24 · Phase 5 · review cycle 1
The phase's only code change makes /reminders/members serve from the guild member cache and share one gateway fetch when the cache is short. It holds up against the discord.js 14.27.0 source and its tests cover the new paths; no findings.

Suspicions:
- A drifted memberCount would bring the rate limit back — apps/tdr-bot/src/api/reminders.controller.ts:219 · The cache is trusted only when its size reaches guild.memberCount, which discord.js takes from the gateway's member_count and then only increments or decrements. If that number is ever higher than the members Discord returns, every request fetches again and quick reloads return 500, as before the change. · confirm by: On the production bot, compare guild.memberCount with guild.members.cache.size after a full members.fetch().

Spec check:
- extra: Commit nothing (apps/tdr-bot/src/api/reminders.controller.ts) — None of the three task bodies asks for this change. T40's notes attribute it to a separate fix, R20, for quick reloads and concurrent member requests.
- unverifiable: the 12 services on the pushed revision, or the held-back ones named (T34 notes) — The start of the note is cut off in the packet, so the per-service table was not visible. Check the CI run and the revision label of each of the 12 containers.
- unverifiable: which of the 18 checks pass on the run branch's latest commit (/storage/files/tdr-bot/plan-023/push-2/report.md) — The notes claim 18 of 18 on trial commit 0dbbf265, while T34 names e1defee4 as the pushed end. Confirm that only docs changed between the two.
- unverifiable: Production running the whole feature (T34 notes) — The notes say no real generation has been run in production. A person should watch the first paid job through to delivery.
- unverifiable: The dev bot logged in to Discord; full-suite result (T33 notes) — The full-suite line (3160 passed) and the bot login appear only in the notes; the packet's check results cover the scoped run.

Declined to judge:
- A rate-limited or timed-out members fetch still returns a 500 instead of a 503 or the partial cache — The endpoint behaved this way before the change, the error stays visible, and the next request retries.
- memberFetch is one field, not one per guild — The controller only ever uses the first cached guild, so there is one key in practice.
- The generation page shows 500s when opened before the API is up after a restart, and sandbox video-edit output is image/avif posted as .png — Both are reported in the task notes for the owner and neither is in this diff.

Checked:
- The cache goes stale or incomplete, so members are missing from the list — apps/tdr-bot/src/app.module.ts and discord.js GUILD_MEMBER_ADD, GuildMemberRemove and Guild._patch: The GuildMembers intent is set and no makeCache or sweepers option was found. Join and leave events update the cache and memberCount together, and a new guild payload resets both, so a short cache triggers a fetch.
- The shared promise stays set after a failed fetch — apps/tdr-bot/src/api/reminders.controller.ts allMembers: finally() clears it on success and on failure, and callers await the same chained promise, so there is no unhandled rejection. A test covers the retry.
- Returning the cache instead of the fetched collection changes the contract — discord.js GuildMemberManager._fetchMany and RemindersController.members: The full fetch adds members to the same cache. members() copies, filters and sorts the values without mutating the cache, and the response shape is unchanged.
- Another full-member fetch still hits the gateway limit — apps/tdr-bot/src: The only other members.fetch call outside tests is a single thread member lookup in commands/tldr/window.service.ts.
- The new tests would pass if the behaviour broke — apps/tdr-bot/src/api/__tests__/reminders.controller.test.ts: They assert fetch call counts and response contents for cached, concurrent, short-cache and failed-fetch cases. Removing the cache check or the shared promise would fail them.

### 2026-12-24 · Final report
The run finished with every task integrated. Push 1 and push 2 are both on `main`. Push 2 (pushed sha `e1defee4`, rollback `ec74c69f`) is deployed and its checks passed. Not all planned work happened: H3 was skipped, and 25 P2 review findings are open.

Task outcomes and commits (8-character shas)

Foundations, pushed in push 1
- `T1` MuAPI HTTP client, env keys, recorded fixtures: done, `84099fe6`
- `T2` jobs and settings tables, shared types, jobs repository: done, `9625043c`
- `T3` generation admin page mockup: done, `5a7e1e5f`
- `H1` go-ahead for keys, sandbox, production bucket and paid probe: approved
- `H2` mockup review: approved
- `T4` MuAPI key in encrypted env, sandbox key, allowlist seeded: done, `6f277ebc`
- `T5` generations bucket on production storage, tdr-bot write access: done, `f1101f13`
- `T6` live check against a sandbox key: done, `2cff466c`
- `T7` paid probe: MuAPI accepts storage and Discord links as inputs: done, `844afba5`
- `T8` cached model catalog, loose name resolution, listings: done, `0a127b39`
- `T9` request builder (schema, media placement, validation, alternatives): done, `c46d501f`
- `T10` settings service (allowlist, limits, default models): done, `840c15c6`
- `T11` spending guard (allowlist, price, threshold, 24-hour cap, concurrency): done, `33f4dd63`
- `T12` model role `generation`, selectable on the settings page: done, `26509951`
- `T13` attachments and replied-to message carried to skills: done, `db3a3ce2`
- `T14` appending to a channel thread from outside a turn: done, `6f7915ee`
- `T15` video length from the MP4 header; link classification: done, `c504f96a`
- `T16` finding: download service fetches an Instagram link end to end: done, `8b8a72e2`
- `T35` doc for recreating the bucket and tdr-bot's storage policy: done, `00011d5f`
- `T17` generation service, guard in the path: done, `dafde460`
- `T18` delivery: S3 copy, channel post, thread write: done, `789dc06a`
- `T19` poller: one loop, backoff by age, restart recovery: done, `64c79e45`
- `T20` generation skill: plan step and listings: done, `b726b41c`
- `T21` generation skill: make from text, ask before spending, report status: done, `34527339`
- `T22` module wiring, skill registration, health endpoint: done, `56e391c9`
- `T23` live check: dev stack boots, sandbox job runs end to end: done, `1db3cf8f`
- `T24` full suite once, dev bot on the reviewed branch: done, `d59a0f3b`
- `H3` manual text-generation try on the dev bot, and go/no-go for push 1: skipped
- `T36` voiced, readable generation replies; "muapi" ignored in listings: done, `807b40a8`
- `T37` generation results reply to the message that asked for them: done, `43639198`
- `T38` varied replies; voiced result and failure posts: done, `f9f8cbf4`
- `T41` hold a result post until the turn's reply is sent; ack keeps its voice: done, `accafadc`
- `T42` lost-job post says MuAPI may have charged: done, `b4f497ef`
- `T39` automated push-1 checklist on the dev bot, owner report: done, `aed158fb`
- `H5` read push-1 report, go/no-go: approved
- `T25` push 1 to `main`, deploy watched, production verified: done, `4718e595`

Features, pushed in push 2
- `T26` input resolver (attachments, reply attachments, links, earlier results): done, `2ceb6bbf`
- `T27` edit and animate from inputs, with the capability check: done, `bf929105`
- `T28` video page links: fetch through the download service, then price and run: done, `a2e91066`
- `T29` chained requests: several steps from one message: done, `58f26a37`
- `T30` admin API: settings, spend, job history, cancel: done, `665c959a`
- `T31` generation admin page: done, `622374c9`
- `T43` admin page job counts and "Room again at" from the server: done, `806ebba3`
- `T32` live check of inputs, video, chain and admin page on the dev stack: done, `3754b77e`
- `T44` a cancel that lands while a job is being sent stays a cancel: done, `3c1b7145`
- `T33` full suite once (3160 passed, 156 suites), dev bot on the reviewed branch: done, `766e8459`
- `T40` automated push-2 checklist on the dev bot and admin page: done on round 2, `2247daaf` (round 1 was partial, see below)
- `H4` read push-2 report, go/no-go: approved
- `T34` push 2 to `main`, deploy watched, production verified, trial checkout removed: done, `ff3e7df8`

Review fixes (P1 and P2 from phase 4 review cycle 2, plus one from T40)
- `R1` zero-length movie header reads as 0 seconds, not null: done, `d37c56b6`
- `R2` README storage recreate and check blocks no longer export the access key or secret: done, `66d88a9b`
- `R3` cancelling a submitted job keeps its cost in the daily cap, since MuAPI still bills it: done, `601c114c`
- `R4` a job stranded between insert and submit is polled and releases its slot: done, `4b282c08`
- `R5` delivery retry no longer re-polls MuAPI every tick when the fetch fails or is not terminal: done, `3177c2bc`
- `R6` listings use "- **" bullets, not "* **": done, `aad7e3ee`
- `R7` the "underway" ack can no longer post after the finished result: done, `43f64d65`
- `R8` error-level log when a job is lost to a restart during submit: done, `40925d54`
- `R9` status reply no longer corrupts storage links containing underscores: done, `1eb29ef0`
- `R10` a restart right after submit no longer loses the job: done, `f28d8b12`
- `R11` a failed or timed-out submit is no longer reported as "refused": done, `e2a662b7`
- `R12` markdown links whose text contains a URL are no longer broken by protectUrls: done, `e003163e`
- `R13` page links work for users whose display name is not Latin-1: done, `ba14f120`
- `R14` "cancel that" stops a page-link job being fetched or a running chain: done, `6fd03cbd`
- `R15` edit request with no usable input no longer runs as a paid text-only generation: done, `a2bec4c3`
- `R16` history keeps media reached by replying to someone else's message: done, `4d111bd9`
- `R17` a video page link in step 2 or 3 no longer refuses the whole chain: done, `84fcca52`
- `R18` cancel dialog says when a chain step may already have reached MuAPI: done, `c532b1df`
- `R19` a chain step whose model cannot take the media offers alternatives: done, `65dae8bd`
- `R20` `/api/reminders/members` no longer 500s on a quick reload of `/generation`: done, `c0dec735`

Deviations from the plan
- H3 is marked skipped, but T36 to T38 and T41 to T42 are labelled as fixes from H3 testing. The record does not say how much manual testing happened. Push 1 went ahead on H5, which rested on the automated checklist T39.
- T34 was blocked twice (change requests C8 and C9), then pushed on the third attempt. The owner chose option A. The push therefore included the two `packages/utils/src/download` files, and it rebuilt and redeployed 10 images and 12 services, not only tdr-bot.
- R20 was not in the original plan. It came from T40 round 1, which found a blocking defect and returned partial. Round 2 re-ran all 18 checks on trial commit `0dbbf265` and all passed. Between `0dbbf265` and the pushed `e1defee4`, only docs changed (checked with git diff), so those results cover the pushed code.
- Push 2 deploy checks (T34): all 12 services healthy or running on `e1defee4` with no restarts and no error lines since push. tdr-bot's health reports configured, poller running, 0 active jobs. The first paid generation in production has not run yet.

Defects reported and how they were resolved
- Phase 4 review cycle 2: the P1 findings became R1 to R19, all integrated.
- T40 round 1: `/generation` reload returned 500 on `/api/reminders/members` when Discord rate-limited the members fetch. Fixed by R20 (serve from the member cache, share one in-flight fetch). Verified only with fakes, not against live Discord.
- T34 gates (C8, C9): resolved by the owner's choice of option A.

Unfixed review findings and known issues
- 25 P2 review findings are not fixed: F3 to F13, F17 to F23, F26 to F31, F39.
- The generation page shows 500s if it is opened before the API is up after a restart.
- Sandbox video-edit output is `image/avif` but is posted as `.png`.
- R20's remaining branch: on a freshly restarted bot, if the previous process fetched all members less than about 30 seconds earlier, the first load can still be rate-limited and return 500. The `members.fetch()` branch was probably not exercised live.
- Phase 5 review cycle 1 found no defects. It raised one unverified suspicion: if `guild.memberCount` drifts above the real member count, every request refetches and quick reloads return 500 again (`apps/tdr-bot/src/api/reminders.controller.ts:219`).

Open follow-ups
- No real generation has run in production yet. Watch the first paid job through to delivery.
- The trial's `apps/tdr-bot/.env.dev` had `GENERATION_ALLOWED_USER_IDS`, which the main checkout's `.env.dev` lacks. Add it before trying generation on the dev bot.
- `lilnas-tdr-dev-db` is still up, started from the main checkout's compose file.
- The deploy log warns of an orphan container, `lilnas-nexus-code-mbp-1`. This run did not touch it.
- Why T40 left the dev bot running with no `tdr-dev` container afterwards was not checked.
- Rollback, not run: for everything, revert `ec74c69f..e1defee4` on `main` and push. For tdr-bot only: `cd /opt/lilnas && sudo -u deploy env LILNAS_TAG=ec74c69f07dac27c20f2c4b41a30334bb5519c30 docker compose up -d tdr-bot`. The effect of restarting auth and download was not measured.

### 2026-12-24 · Landed
Squash-merge of `feat/tdr-bot-muapi-generation` into `main` as `feat(tdr-bot): generate and edit images and video through MuAPI`, authored as Jeremy Asuncion.
