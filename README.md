# Telegram Cards for LearnHarness (flipi-sync)

A [LearnHarness](https://github.com/amosblomqvist/learnharness) community plugin that
turns what you learn into flashcards **in your language** and sends them to a
self-hosted [flipi](https://github.com/artemiyDev/flipi) Telegram bot, where you review
them with FSRS spaced repetition and get daily reminders.

```
lesson in LearnHarness → knowledge graph → this plugin → cards (e.g. Russian) → flipi bot in Telegram
```

- **Automatic.** After a lesson turn (and every 15 minutes while LearnHarness is open)
  new graph propositions become cards. No button to press.
- **Your language.** Questions and answers are written in the language you pick
  (default Russian), while commands, API fields and error messages stay as-is.
- **Your model.** Uses a LearnHarness model slot (`cheap` by default) or any configured
  model. No extra API keys. Model usage may cost money, depending on your provider.
- **Sent once.** Every proposition is tracked by id; failures are retried up to 3 times.

## Requirements

- LearnHarness ≥ 0.7.0 (community plugin API v1).
- A flipi bot you run yourself, with its HTTP API reachable from this computer
  (for example [flipi-bot](https://github.com/Krasobas/flipi-bot) with `COMPOSE_PROFILES=api`,
  which listens on `http://127.0.0.1:8094`).

## Install

```bash
git clone https://github.com/Krasobas/learnharness-flipi-sync.git
cd learnharness-flipi-sync
make install          # Linux; macOS: make install LH_DATA="$HOME/Library/Application Support/LearnHarness/data"
```

Or download the zip from Releases and move its `flipi-sync/` folder into
LearnHarness's plugins folder (Settings → Community plugins → folder button), so that
`plugins/flipi-sync/dist/manifest.json` exists.

Then restart LearnHarness → Settings → Community plugins → enable **Telegram Cards (flipi)**.

## Configure

Settings → Community plugins → Telegram Cards (flipi):

| Setting | What to put there |
|---|---|
| flipi URL | where the flipi API listens, e.g. `http://127.0.0.1:8094` |
| Bot token | the token of **your** flipi bot (the same one the flipi server uses) |
| Telegram user id | your numeric id: the account that pressed `/start` in the bot |
| Deck | deck name in flipi; created if missing |
| Card language | Russian by default |
| Model | `cheap`, `strong` or `provider/model-id` |
| Max output tokens | 16000 by default; reasoning models think before answering, so a low limit yields no cards |

Open the **Telegram Cards** view in the sidebar → *Test connection*, then *Sync now*.

**Finding your Telegram id:** send any message to `@userinfobot`, or, if you run
flipi-bot locally: `docker compose exec db psql -U flipi -d flipi -c 'select telegram_id from users'`.

## How it works

flipi's API authenticates its Telegram Mini App with signed
[init data](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app).
Anyone holding the bot token can sign it, so the plugin signs requests for your
Telegram id with your bot's token and calls `POST /api/cards`. This is also why
**the bot token is a secret**: it is stored only in the plugin's `data/settings.json`
(mode 600) inside your LearnHarness data folder, and never sent anywhere except to the
flipi URL you configure. Use HTTPS when flipi is not on localhost.

Card writing is a LearnHarness plugin worker with a JSON result schema. Its prompt is in
[`plugin/lib/cards.cjs`](plugin/lib/cards.cjs).

## Limitations

- Runs only while LearnHarness is open; facts learned meanwhile are picked up on the next start.
- One-way: editing or deleting a card in LearnHarness does not change it in flipi.
- Like every LearnHarness community plugin, it runs as trusted local code without a sandbox.
  Read the code before installing; it is small.

## Development

```bash
make test       # syntax checks + node:test unit tests (fake LearnHarness host, fake flipi)
make package    # release zip
```

No build step and no dependencies: `plugin/` is the installed `dist/` folder as-is.

## License

MIT
