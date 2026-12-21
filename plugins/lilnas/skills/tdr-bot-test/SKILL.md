---
name: tdr-bot-test
description: >
  Test tdr-bot end to end in Discord with `pnpm ai-test`: a dev-only tester bot
  posts a message in the dev guild's #tdr-bot-chat and the script prints
  tdr-bot's replies as JSON. Use when you change tdr-bot's message handling,
  LLM graph, skills or prompts and want to see how the real bot answers, when
  debugging a reply in Discord, or when a plan step says to try something on
  the dev bot. Covers starting the dev stack, testing a branch or trial
  checkout, reading the JSON, exit codes and the fix-and-retry loop.
allowed-tools:
  - Read
  - Bash
---

# Testing tdr-bot end to end

The dev tdr-bot runs in the `lilnas-dev` compose project and talks to the dev
guild (`beenis dev server`). A second bot, **TDR Bot Tester**, can post there
like a user. tdr-bot's message guard drops messages from bots, except the ids
in `DISCORD_TEST_BOT_IDS`, so the tester gets through on dev. Prod never sets
that variable and ignores the tester.

```bash
cd /home/jeremy/lilnas/apps/tdr-bot
pnpm ai-test "what's 2+2?"
```

Full reference: `apps/tdr-bot/README.md`, "AI end-to-end testing".

## 1. Make sure the right bot is running

The script talks to whichever dev tdr-bot is connected to Discord. It does not
start one. Check first:

```bash
docker ps --filter name=lilnas-tdr-dev --format '{{.Names}} {{.Status}}'
docker exec lilnas-tdr-dev sh -c 'echo $DISCORD_TEST_BOT_IDS'   # must print the tester id
```

If `lilnas-tdr-dev` is missing, start it from the checkout whose code you want
to test, then wait for the bot to log in:

```bash
docker compose -p lilnas-dev -f <checkout>/apps/tdr-bot/deploy.dev.yml up -d
docker logs -f lilnas-tdr-dev 2>&1 | grep -m1 "Successfully reloaded application commands"
```

- `<checkout>` is `/home/jeremy/lilnas` for main. A plan run's trial checkout
  (for example `~/.local/share/lilnas-trials/<name>`) or a worktree uses its own
  path. Only one dev tdr-bot runs at a time: starting another checkout replaces
  the container.
- The Start button on dev.lilnas.io always starts the main checkout.
- `apps/dev-idle-reaper` stops idle dev stacks, so the bot may be down after a
  break.
- **Never** run compose against the `lilnas` project (that is production).

### Testing a branch, worktree or trial checkout

The checkout the bot runs from needs two things, or the tester is ignored and
every call ends in exit 1:

| Needs                                                                     | Check                                                                                    |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The guard allowlist code (commit `b7c6fae5` on main)                      | `grep -c testBotIds <checkout>/apps/tdr-bot/src/messages/middleware/guard.middleware.ts` |
| `DISCORD_TEST_BOT_IDS=1583203573058109442` in its `apps/tdr-bot/.env.dev` | `grep DISCORD_TEST_BOT_IDS <checkout>/apps/tdr-bot/.env.dev`                             |

Branches cut before that commit lack the code. Merge main or cherry-pick
`b7c6fae5`, but in a run's checkout, ask the user first. `.env.dev` is
gitignored, so each checkout needs the line added by hand. Restart the bot
after either change.

Features gated by a user allowlist (for example `GENERATION_ALLOWED_USER_IDS`)
also refuse the tester unless its id is on that list in the same `.env.dev`.
That refusal is a useful "unlisted user" test in itself.

Always run `pnpm ai-test` from `/home/jeremy/lilnas/apps/tdr-bot`, whichever
checkout the bot runs from. The script reads the tester token from that
directory's `.env`.

## 2. Send a message and read the result

| Command                                            | What it does                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| `pnpm ai-test "<text>"`                            | @mentions tdr-bot, so it always answers                                     |
| `pnpm ai-test --no-mention "<text>?"`              | Sent verbatim. In `#tdr-bot-chat` it answers only when the text ends in `?` |
| `pnpm ai-test --expect-none --no-mention "<text>"` | Passes when tdr-bot stays silent                                            |
| `pnpm ai-test --reply-to <messageId> "<text>"`     | Discord reply to an earlier message, for example one of tdr-bot's replies   |
| `pnpm ai-test --file <path> "<text>"`              | Attaches a file (repeatable)                                                |
| `--idle <s>` / `--timeout <s>`                     | Wait for quiet (default 10 s) / overall limit (default 120 s)               |

The JSON goes to stdout:

```json
{
  "sent": { "id": "...", "content": "<@...> what's 2+2?", "url": "..." },
  "replied": true,
  "replies": [
    {
      "id": "...",
      "content": "4~",
      "embeds": [],
      "attachments": [],
      "reactions": [],
      "replyTo": "...",
      "msSinceSent": 4719,
      "edited": false
    }
  ],
  "reactionsOnSent": [],
  "elapsedMs": 14981,
  "timedOut": false
}
```

| Exit | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| 0    | tdr-bot replied (with `--expect-none`: it stayed silent) |
| 1    | No reply in time (with `--expect-none`: it replied)      |
| 2    | Setup error: no token, channel not found, login failed   |

## 3. The loop

1. Send the message and read the JSON.
2. If the reply is wrong or missing, read the bot's side:
   `docker logs --since 5m lilnas-tdr-dev 2>&1 | tail -100`.
3. Fix the code. The dev container hot-reloads `src/`. Wait for the reload in
   the logs before sending again.
4. Repeat. Use `sent.id` or a reply's `id` with `--reply-to` to test
   follow-ups in the same conversation.

## Gotchas

- **Replies are LLM output.** Check the meaning (a number, a link, a refusal,
  an attachment), not exact wording. Run a flaky case two or three times
  before you call it fixed.
- **Slow work needs a longer `--idle`.** Tool calls, searches and jobs that
  post their result later (generation, downloads) can go quiet for more than
  10 s between messages. Use `--idle 60 --timeout 600` for those.
  `--expect-none` also waits `--idle` seconds before it passes.
- **History builds up.** Every test message becomes part of tdr-bot's
  per-channel conversation, so earlier tests can colour later answers. For a
  clean slate, `tsx scripts/clear-chats.ts` recreates the dev channels (new ids,
  new conversation). It clears `#general` and `#food` too.
- **Exit 1 on the first try usually means the bot ignored the tester.** Check
  the two things in "Testing a branch" and that `lilnas-tdr-dev` is up, before
  you debug the feature.
- **"Used disallowed intents"** means Message Content Intent is off for the
  tester app in the Discord Developer Portal. Only the user can turn it on.
- Secrets live in 1Password, vault `lilnas`, item "Discord - TDR Bot Tester".
  Never print the token.
