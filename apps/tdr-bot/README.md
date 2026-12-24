# tdr-bot

Bot for the bois

<p align="center">
  <img width="400" src="https://i.guim.co.uk/img/media/327e46c3ab049358fad80575146be9e0e65686e7/0_56_1023_614/master/1023.jpg?width=1200&quality=85&auto=format&fit=max&s=4592a7be8bdbebd0e0b97e5e10a6c433">
</p>

## Slash commands

### `/tldr`

Catch up on a conversation: a summary of what you missed, in TDR voice.

| Option     | What it does                                                        |
| ---------- | ------------------------------------------------------------------- |
| `since`    | How far back: `2h`, `30m`, `3d`, `8:30pm`, `yesterday`, `10/13`     |
| `from`     | Only summarize what this person said                                |
| `channel`  | Another channel or thread to catch up on (default: the current one) |
| `question` | Ask something about the conversation instead of getting a summary   |

- **Default window:** with no `since`, it covers everything since your last
  message in that channel. If you have not posted there, it falls back to the
  newest 100 messages.
- **Cap:** a window reads at most 1,000 messages (the channel plus its
  threads). When it hits the cap the summary is clipped to the newest 1,000.
- **Access:** it only reads channels both you and the bot can read.
- **Visibility:** replies are public. Errors raised before the reply is
  deferred (not in a server, unreadable `since`, already busy) are ephemeral.
- **One at a time:** each user can have one `/tldr` running at once.
- **Cost:** one call on the `chat` role. A full 1,000-message window costs
  well under a cent on gpt-6-luna, the default chat model (about $0.50 on the
  retired gpt-4-turbo).

## LLM service

Every model call goes through `src/llm/`. Nothing outside `src/llm/providers/`
builds a `ChatOpenAI` or `DallEAPIWrapper`.

### Layout

| Path                     | Role                                                                    |
| ------------------------ | ----------------------------------------------------------------------- |
| `src/llm/client/`        | `LlmClient`: retries, timeouts, usage, cost, metrics, audit row         |
| `src/llm/models/`        | `catalog.ts` (model specs, pricing), `roles.ts`, `model-registry.ts`    |
| `src/llm/settings/`      | Runtime settings (zod schema, Postgres-backed service)                  |
| `src/llm/providers/`     | OpenAI provider, the only place SDK models are constructed              |
| `src/llm/conversation/`  | Token-budget trimming and Discord display-name sanitising               |
| `src/llm/graph/`         | LangGraph state, router/skill/finalize graph, checkpointer              |
| `src/llm/skills/`        | One folder per skill, plus `skill.interface.ts` and `skill.registry.ts` |
| `src/llm/observability/` | Request context (`AsyncLocalStorage`) and Prometheus metrics            |
| `src/llm/audit/`         | `llm_calls` repository                                                  |
| `src/llm/testing/`       | `fake-llm-client.ts`, golden cases, live tests                          |

### Message flow

1. `src/messages/messages.service.ts` receives a Discord message and wraps the
   rest of the work in `runWithRequestContext` (request id, channel, user).
2. `src/messages/llm/llm-orchestration.service.ts` invokes the graph from
   `src/llm/graph/build-graph.ts`, with one thread per channel
   (`thread-id.ts`). The checkpointer stores the conversation in Postgres.
3. `router` picks a skill: the author's own pending follow-up first, then a skill's
   `match()` fast path, then an LLM call over the skills' `description`s.
4. `runSkill` runs the chosen skill. A skill can set `followUp` (the next
   message from the same user in the channel returns to it) or `reroute` (decline the message;
   the graph goes back to `router`).
5. `finalize` checks the skill ended with a non-empty AI message and the graph
   ends. The reply, and any images, go back to Discord.

Skills call models only through the `LlmClient` in their `SkillContext`, so
every call is retried, metered and audited the same way.

### Adding a skill

1. Create `src/llm/skills/<id>/` with `skill.ts` (an `@Injectable()` class
   implementing `Skill` from `skill.interface.ts`) and `prompts.ts`. Copy
   `src/llm/skills/chat/` as a starting point.
2. Register the class in `SKILL_CLASSES` in `src/llm/skills/skills.module.ts`;
   it is collected under the `SKILLS` token. Duplicate ids throw at boot.
3. Add the id to `RouterSkill` and `ROUTER_SKILLS` and at least six cases to
   `ROUTER_CASES` in `src/llm/testing/golden/router-cases.ts`
   (`fixtures.test.ts` enforces the minimum). Add multi-turn cases to
   `scenarios.ts` if it uses follow-ups.
4. Write a unit test using `FakeLlmClient` from `src/llm/testing/`.

### Settings and models

- `src/llm/settings/settings.schema.ts` defines the settings: a model per
  role (`chat`, `reasoning`, `image`), `temperature`, `reasoningEffort` and
  `systemPrompt`. They are edited on the web Settings page (or the settings
  API) and apply to the next call, including in existing channels.
- `src/llm/models/catalog.ts` lists every selectable model with its
  capabilities (tools, structured output, temperature, reasoning effort,
  vision, image) and pricing per 1M tokens. Settings only accept catalog ids
  whose `roles` include the role. To add a model, add a `ModelSpec` there.
  Pricing drives the cost metric and the `cost_usd` column.

### Audit log: `llm_calls`

`src/llm/audit/llm-calls.repository.ts` writes one row per LLM call to the
`llm_calls` table (`src/db/schema.ts`): request, channel, user, skill,
operation, model, role, status, tokens, cost, duration, retries, finish
reason and a prompt hash. The `prompt` and `output` columns stay empty unless
`LLM_AUDIT_CONTENT=true`, since they hold user messages. The transcript page
(`src/app/transcript/`) reads these rows through `src/api/transcript.controller.ts`.

### Metrics and Grafana

`src/llm/observability/llm-metrics.service.ts` exports, at `/metrics`:
`tdr_bot_llm_calls_total`, `tdr_bot_llm_call_duration_seconds`,
`tdr_bot_llm_tokens_by_model_total`, `tdr_bot_llm_cost_usd_total`,
`tdr_bot_llm_retries_total`, `tdr_bot_llm_inflight`,
`tdr_bot_llm_schema_failures_total` and `tdr_bot_router_decisions_total`.

The dashboard is
`infra/monitoring/grafana/provisioning/dashboards/json/tdr-bot.json`. LLM
rows: **LLM Performance**, **LLM Calls**, **Tokens and Cost**, **Resilience**
(retries) and **Router** (decisions by skill and source).

### Running without Postgres

`GRAPH_CHECKPOINTER=memory` swaps the Postgres checkpointer for an in-memory
one (`src/llm/graph/checkpointer.ts`). `pnpm dev:graph-test` sets it by
default (`src/main.ts`). Conversations are lost on restart.

### Tests

- `pnpm test` runs the unit and integration tests with `FakeLlmClient`.
  No network, no API key.
- `pnpm test:live` runs `*.live.test.ts` against the real OpenAI API (router
  accuracy over the golden cases, structured-output schemas). It needs
  `LIVE_LLM=1` and `OPENAI_API_KEY` (see `.env.example`); without them the
  files skip. A run fails if it spends more than `MAX_RUN_COST_USD`
  ($0.50, in `src/llm/testing/live/live-env.ts`).

## Image and video generation (MuAPI)

The bot can generate images and videos on request through MuAPI
(`https://api.muapi.ai`). Results are copied to the public `generations`
bucket on `storage.lilnas.io` and kept for 30 days.

| Variable                      | Where                          | Purpose                                                                                                                |
| ----------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `MUAPI_API_KEY`               | `.env.prod` (encrypted)        | Real key, read only by the production process. Generations cost real money.                                            |
| `MUAPI_SANDBOX_API_KEY`       | `.env.dev` (gitignored)        | Test key for dev and live tests. Returns mock results and is not charged.                                              |
| `MUAPI_USE_LIVE_KEY`          | any non-production env         | Set to `true` to make a non-production process use the real key instead of the sandbox key. It then spends real money. |
| `GENERATION_ALLOWED_USER_IDS` | `.env.prod` (encrypted)        | Comma-separated Discord user IDs allowed to generate. Nobody can generate while it is unset.                           |
| `GENERATION_BUCKET`           | env, defaults to `generations` | Bucket the results are copied to.                                                                                      |

To rotate the key, run
`pnpm exec dotenvx set MUAPI_API_KEY "<new key>" -fk .env.keys -f apps/tdr-bot/.env.prod`,
check with `pnpm lilnas secrets verify`, then commit and push. The deploy
re-decrypts it on the host. Never print or commit a key value.

### Which models are offered for what

MuAPI has about 690 image and video models, and its categories mix ordinary
editors with upscalers, face changers and effects. Two tables in the code say
what is what:

- `src/generation/catalog/job-labels.ts` gives each model its job: one of the
  five general jobs, a special job (upscale, extend, face swap, ...) offered
  only when the user asks for it, or `never` for models the bot cannot run.
- `src/generation/request/field-roles.ts` gives each media field its role, so
  that a photo goes in `images_list` and never in `mask_url`.

How a request picks a model (`src/generation/catalog/model-match.ts`):

- Only models labelled with the job and able to take the attached media are
  offered. A named model, the defaults, alternatives, chains and listings all
  use the same rules.
- A full catalog name ("nano-banana") means that model. Looser words ("nano
  banana") mean every fitting model with those words: one is used directly,
  more are listed to pick from.
- If nothing by that name fits, the bot says why and lists the family's models
  that do, or the families that can.
- Two pictures to animate means a first and a last frame, and a reference
  picture means a reference-to-video model.
- Spicy, intl, vip and fixed-resolution (`-1080p`) versions are left out unless
  named. A listing says how many were left out.

MuAPI adds models and fields without notice. To check both tables against the
live catalog, run this from `apps/tdr-bot` (no API key, nothing is charged,
about 10 seconds):

```bash
pnpm audit:models
```

It fails with a line for each model that has no label, each media field the bot
does not know, and each label the model's schema contradicts. Fix those in the
two files above. Until then nothing breaks: an unlabelled model stays out of
the lists, and an unknown field is left empty.

### Storage setup

Production storage (`storage` in `infra/shared.yml`, container
`lilnas-storage-1`) has no init step, and `infra/init-minio.sh` runs only for
the dev stack. The generation bucket and the bot's access to it were set up by
hand with `mc`. A deploy does not create them, so if production storage is
rebuilt or migrated, they must be recreated or the bot's deliveries fail.

What exists:

- Bucket `generations`.
- Anonymous `s3:GetObject` on its objects only. There is no anonymous listing
  and no anonymous write.
- A lifecycle rule that expires objects after 30 days.
- Objects are served at `https://storage.lilnas.io/generations/<key>`.
- The service account `lilnas-tdr-bot` (parent user `jeremy`), whose access key
  is the access key in `MINIO_ACCESS_KEY`, has a policy that adds read, write
  and delete on `generations` to its read access to `videos`.

To recreate it, run this on the host from the repo root. It needs
`apps/tdr-bot/.env.prod.decrypted` (`pnpm lilnas secrets decrypt`), and the
`lilnas-tdr-bot` service account must already exist. If the account has to be
recreated too, create it under user `jeremy` with
`mc admin user svcacct add` and put the new key into `MINIO_ACCESS_KEY` and
`MINIO_SECRET_KEY` before running the last step. `svcacct edit --policy`
replaces the account's policy, so the file must hold the whole policy below.

```bash
export AK=$(grep '^MINIO_ACCESS_KEY=' apps/tdr-bot/.env.prod.decrypted | cut -d= -f2-)

docker exec -i -e AK lilnas-storage-1 sh -s <<'SH'
set -e
[ -n "$AK" ] || { echo 'AK empty'; exit 1; }
export MC_HOST_r="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@localhost:9000"

# 1. the bucket
mc mb --ignore-existing r/generations

# 2. anonymous read of objects (no listing, no write)
cat > /tmp/generations-anon.json <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::generations/*"]}]}
JSON
mc anonymous set-json /tmp/generations-anon.json r/generations

# 3. expire objects after 30 days
mc ilm rule add --expire-days 30 r/generations

# 4. tdr-bot's key: videos (as before) plus generations
cat > /tmp/tdr-bot-policy.json <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::videos"]},{"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::videos/*"]},{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::generations"]},{"Effect":"Allow","Action":["s3:AbortMultipartUpload","s3:DeleteObject","s3:GetObject","s3:ListMultipartUploadParts","s3:PutObject"],"Resource":["arn:aws:s3:::generations/*"]}]}
JSON
mc admin user svcacct edit r "$AK" --policy /tmp/tdr-bot-policy.json

rm -f /tmp/generations-anon.json /tmp/tdr-bot-policy.json
SH
```

`mc ilm rule add` appends a rule, so on a bucket that already has the 30-day
rule, skip step 3 (check with `mc ilm rule ls r/generations`).

The anonymous policy, as `mc anonymous get-json r/generations` returns it:

```json
{
  "Statement": [
    {
      "Action": ["s3:GetObject"],
      "Effect": "Allow",
      "Principal": { "AWS": ["*"] },
      "Resource": ["arn:aws:s3:::generations/*"]
    }
  ],
  "Version": "2012-10-17"
}
```

The policy of the `lilnas-tdr-bot` service account, as
`mc admin user svcacct info` returns it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetBucketLocation",
        "s3:ListBucket",
        "s3:ListBucketMultipartUploads"
      ],
      "Resource": ["arn:aws:s3:::videos"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::videos/*"]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetBucketLocation",
        "s3:ListBucket",
        "s3:ListBucketMultipartUploads"
      ],
      "Resource": ["arn:aws:s3:::generations"]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:AbortMultipartUpload",
        "s3:DeleteObject",
        "s3:GetObject",
        "s3:ListMultipartUploadParts",
        "s3:PutObject"
      ],
      "Resource": ["arn:aws:s3:::generations/*"]
    }
  ]
}
```

To check it, with the bot's key a write to `generations` must work and a write
to `videos` must be refused. Without credentials an object URL answers 200 and
the bucket URL answers 403:

```bash
export AK=$(grep '^MINIO_ACCESS_KEY=' apps/tdr-bot/.env.prod.decrypted | cut -d= -f2-)
export SK=$(grep '^MINIO_SECRET_KEY=' apps/tdr-bot/.env.prod.decrypted | cut -d= -f2-)

docker exec -i -e AK -e SK lilnas-storage-1 sh -s <<'SH'
[ -n "$AK" ] && [ -n "$SK" ] || { echo 'AK or SK empty'; exit 1; }
export MC_HOST_b="http://$AK:$SK@localhost:9000"
echo probe > /tmp/probe.txt
mc cp /tmp/probe.txt b/generations/probe/check.txt   # works
mc cp /tmp/probe.txt b/videos/probe-check.txt        # refused: Insufficient permissions
rm -f /tmp/probe.txt
SH

curl -s -o /dev/null -w '%{http_code}\n' https://storage.lilnas.io/generations/probe/check.txt  # 200
curl -s -o /dev/null -w '%{http_code}\n' https://storage.lilnas.io/generations/                 # 403

docker exec -i -e AK -e SK lilnas-storage-1 sh -c \
  'MC_HOST_b="http://$AK:$SK@localhost:9000" mc rm b/generations/probe/check.txt'
```

## AI end-to-end testing

`pnpm ai-test` lets an agent check tdr-bot's behavior in Discord itself. A
second bot, **TDR Bot Tester**, posts a message in the dev guild's
`#tdr-bot-chat`. The script collects tdr-bot's replies and prints them as
JSON.

### Setup (once)

- The tester's token goes in `apps/tdr-bot/.env` as `DISCORD_TESTER_TOKEN`
  (from 1Password: `op read "op://lilnas/Discord - TDR Bot Tester/Bot Token"`).
- Its user id goes in `apps/tdr-bot/.env.dev` as `DISCORD_TEST_BOT_IDS`.
  `GuardMiddleware` normally drops every bot message. It lets ids on this
  comma-separated list through, but never tdr-bot's own messages.
- The tester app needs **Message Content Intent** turned on in the Developer
  Portal, or login fails with "Used disallowed intents".
- The tester is dev-only. Never set `DISCORD_TEST_BOT_IDS` in `.env.prod`.

### The loop

1. Start the dev stack:
   `docker compose -p lilnas-dev -f apps/tdr-bot/deploy.dev.yml up -d`
2. Send a message: `pnpm ai-test "what's 2+2?"`
3. Read the JSON, and the bot's logs if needed:
   `docker compose -p lilnas-dev -f apps/tdr-bot/deploy.dev.yml logs tdr-dev`
4. Fix the code (the dev container hot-reloads), then repeat from step 2.

```bash
pnpm ai-test "what's 2+2?"                        # @mentions tdr-bot by default
pnpm ai-test --no-mention "is the sky blue?"      # verbatim; replies in #tdr-bot-chat because of the ?
pnpm ai-test --no-mention --expect-none "hello"   # passes only if tdr-bot stays silent
pnpm ai-test --reply-to <messageId> "and then?"   # reply to an earlier message
pnpm ai-test --file ./cat.png "what is this?"     # attach a file (repeatable)
pnpm ai-test --help                               # --channel, --idle, --timeout
```

The script stops once there has been no new reply or edit for `--idle`
seconds (default 10), or after `--timeout` seconds (default 120). The JSON
contains:

- `sent`: the message sent (id, content, url)
- `replies`: tdr-bot's replies (content, embeds, attachment URLs, reactions,
  `msSinceSent`, `edited`)
- `reactionsOnSent`: reactions tdr-bot added to the message sent
- `elapsedMs`

| Exit code | Meaning                                                        |
| --------- | -------------------------------------------------------------- |
| 0         | tdr-bot replied (with `--expect-none`: it stayed silent)       |
| 1         | No reply before the timeout (with `--expect-none`: it replied) |
| 2         | Setup error: missing token, channel not found, login failed    |

The tester's messages become part of tdr-bot's dev conversation history for
the channel. To start fresh, `tsx scripts/clear-chats.ts` recreates the dev
channels, which gives them new ids and a new conversation.

## Emoji dictionary

The `emoji_dictionary` table (`src/db/schema.ts`) is the source of truth for
the guild emojis the bot knows and their descriptions. The system and
reminder prompts read it through the cache in
`src/emojis/emoji-dictionary.service.ts`.

`EmojiSyncService` (`src/emojis/emoji-sync.service.ts`) reconciles it in two
phases: phase 1 upserts every guild emoji and soft-deletes ones that are
gone; phase 2 fills missing descriptions, first from the old static
dictionary, then with the LLM. It runs:

- on boot (`clientReady`), in the background, so startup never waits on it;
- nightly at `EMOJI_RECONCILE_CRON` (`src/emojis/emoji.constants.ts`);
- for a single emoji on `emojiCreate`, `emojiUpdate` and `emojiDelete`
  (`src/emojis/emoji-events.service.ts`, needs the `GuildExpressions`
  intent).

The describer model is `EMOJI_DESCRIBER_MODEL` in
`src/emojis/emoji.constants.ts`. The first boot seeds descriptions from
`src/utils/emojis.ts`; once prod has populated the table, that file can be
deleted along with `src/emojis/emoji-seed.ts`.
