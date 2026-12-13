# spam-channel-bot

Telegram group and supergroup bot for spotting reposts, keeping group statistics and replying to in-jokes.

## Running

Use Node.js 20.19+ and MongoDB 7. Run `npm ci`, set the variables in `.env.example` and run `npm start`. Use a separate bot token for local polling. Production registers `WEBHOOK_URL/webhook` with a secret derived from the bot token. The public health check is `GET /health`.

- `/stats` reports the last seven days in the current group. The scheduler uses the same query on Sundays at 12:00 UTC for groups with media history and the optional configured group.
- `/awards` shows just the meme awards from that report.
- `/debug_reactions` is for group admins. Individual reaction changes cannot establish the total for a message.
- `/help` and `/group_info` describe the bot and its group permissions. Private chats cannot access group history.

## Meme archaeology and awards

A repost gets a Russian punchline based on how long ago the bot saw the matching post in this group. The reply credits the earlier poster, shows the date and links to the original in supergroups.

| Award | How to win |
| --- | --- |
| 📦 Мемный дилер | Post the most photos, videos and image documents that pass the duplicate check. |
| 🪗 Баянист недели | Post the most duplicates. |
| 🦴 Археолог недели | Rediscover the oldest meme, at least seven full days after its earlier appearance. |

Only activity from the last seven days earns awards. A meme's age is measured in full days when it is reposted, even if its original falls outside the week. Both posts must belong to this group. Tied winners share the award. The report lists up to three names per title and counts any others. Categories without a qualifying entry are omitted.

## Storage

The database is `duplicate_detector`. Both `chatMessages` and `chatReactions` require numeric Telegram IDs and a unique pair of `chatId` and `messageId`. Queries for a single group go through `forChat(db, chatId)`. Only the scheduler enumerates destination IDs.

A message records its sender, display name, time and type. Originals carry a media hash and reposts carry a local original message ID. Message text and media files are not retained. The read-only `chatUserStats` view groups by both chat and sender. Reposts count separately from original contributions. The bot excludes a sender's own posts from the previous five minutes when looking for duplicates.

## Upgrading the legacy database

Use an account that can create collections, indexes and views, and rename collections in this database. Run these commands in the intended environment. The migration reads `MONGO_PUBLIC_URL`, `MONGODB_URI` or `DATABASE_URL` in that order. On Railway, use the MongoDB service for a local CLI run.

1. Run `node migrate.js --check` to count legacy rows and attributable events without writing.
2. Run `node migrate.js --apply` before deploying. It copies and verifies scoped records, converts reaction IDs to numbers and collapses repeated text deliveries by group, message and sender. Original collections remain untouched.
3. Deploy the new bot and verify startup, webhook registration and group reports. Wait for all old writers to stop.
4. Run `node migrate.js --archive` to repeat the copy, verify it, then rename each old collection with a `legacy_` prefix. The script never drops collections. Repeated runs skip already archived sources.

Old global totals and duplicate records lack a reliable chat ID. They stay in the archive and never feed reports. The live bot does not read archives. Restrict archive access and set a retention period appropriate to your groups.

If verification fails, keep the sources, inspect the conflicting keys and rerun after resolving them. To recover a legacy source for offline reconciliation, stop writers first and rename its archive back only if the original name is unused. Preserve new events in the scoped collections. Avoid serving the old global-report code.

## Tests

`npm test` runs the standalone tests. To include real database and migration tests, run
`TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm test` against a disposable MongoDB 7 server.
Each integration test creates and removes a randomly named test database. Telegram delivery is simulated.
