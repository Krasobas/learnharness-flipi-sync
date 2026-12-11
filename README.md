# Telegram Cards for LearnHarness

A [LearnHarness](https://github.com/amosblomqvist/learnharness) community plugin that
turns what you learn into flashcards **in your language** and sends them to your own
small Telegram bot, [telegram-cards-bot](https://github.com/Krasobas/telegram-cards-bot).
There you review them with FSRS spaced repetition and get a daily reminder.

```
lesson in LearnHarness → knowledge graph → this plugin → cards (e.g. Russian) → your Telegram bot
```

- **Automatic.** New graph propositions become cards after each lesson turn, and every
  15 minutes while LearnHarness is open. You don't press anything.
- **Your language.** Questions and answers are written in the language you choose
  (Russian by default), the way a practitioner would say it, not word for word.
  Commands, API fields and error messages are kept as they are.
- **With the why.** Each card has an explanation (🔎 Подробнее in the bot), based on the
  reasoning chains of the lesson in the knowledge graph.
- **One deck per chat.** Each LearnHarness chat is its own deck in the bot, with its own
  reminders. Rename the chat to rename the deck.
- **Your model.** It uses a LearnHarness model slot (`cheap` by default) or any model you
  have configured, so it needs no extra API key. Your provider may charge for model use.
- **Sent once.** Each card has a stable id (`<proposition>#<n>`), so the bot never stores a card twice.

## Requirements

- LearnHarness 0.7.0 or newer (community plugin API v1).
- [telegram-cards-bot](https://github.com/Krasobas/telegram-cards-bot) running and
  reachable from this computer. Locally it listens on `http://127.0.0.1:8094`.

## Install

```bash
git clone https://github.com/Krasobas/learnharness-flipi-sync.git
cd learnharness-flipi-sync
make install          # Linux; macOS: make install LH_DATA="$HOME/Library/Application Support/LearnHarness/data"
```

Or download the zip from Releases and move its `flipi-sync/` folder into
LearnHarness's plugins folder (Settings → Community plugins → folder button), so that
`plugins/flipi-sync/dist/manifest.json` exists.

Then restart LearnHarness → Settings → Community plugins → enable **Telegram Cards**.

## Configure

Open Settings → Community plugins → Telegram Cards:

| Setting | What to put there |
|---|---|
| Bot URL | where the bot's API listens, e.g. `http://127.0.0.1:8094` |
| API key | `API_KEY` from the bot's `.env`; `make plugin-settings` in the bot repo prints it |
| Deck for imported notes | deck for facts that come from imported notes rather than a chat |
| Card language | Russian by default |
| Model | `cheap`, `strong` or `provider/model-id`; `strong` writes noticeably better cards |
| Max output tokens | 16000 by default; reasoning models think before answering, so a low limit gives no cards |

Then open the **Telegram Cards** view in the sidebar, click *Test connection*, then *Sync now*.

The API key is stored only in the plugin's `data/settings.json` (mode 600) inside your
LearnHarness data folder. It is sent only to the bot URL you configure. If the bot is
not on localhost, use HTTPS.

Upgrading from 0.1.x (the flipi version): the plugin id stays the same, so progress is kept.
Enter the API key; the old bot token and Telegram id are removed from the settings.

Upgrading from 0.2.x: cards already sent stay as they are. To give them explanations,
per-chat decks and the new wording, click **Rewrite all cards** in the Telegram Cards
view. Every fact is written again (this uses the model for all of them); the bot
updates the cards in place, so your progress, notes and edits are kept.

## How it works

Cards are written by a LearnHarness plugin worker that returns JSON matching a schema.
Its prompt is in [`plugin/lib/cards.cjs`](plugin/lib/cards.cjs). Each card is sent with
`POST /api/cards`; cards a rewrite no longer produces are removed with `POST /api/cards/retire`.

## Limitations

- It runs only while LearnHarness is open. Facts learned while it is closed are picked up at the next start.
- Sync is one-way: editing or deleting a fact in LearnHarness does not change the card in Telegram
  until you click *Rewrite all cards*. Edits you make in the bot are kept.
- Like every LearnHarness community plugin, it runs as trusted local code without a sandbox.
  It is small, so read the code before you install it.

## Development

```bash
make test       # syntax checks + node:test unit tests (fake LearnHarness host, fake bot)
make package    # release zip
```

No build step and no dependencies: `plugin/` is the installed `dist/` folder as-is.

## License

MIT
