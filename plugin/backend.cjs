"use strict";
// Telegram Cards backend (plugin id kept as "flipi-sync" so existing installs keep their state).
//
// After lessons, new knowledge-graph propositions are turned into flashcards
// by a plugin worker (your configured LearnHarness model) and sent to your
// telegram-cards-bot, one deck per LearnHarness chat. State is kept per
// proposition id, so every fact is sent once; failures are retried on later
// runs, up to a limit. "Rewrite all cards" starts a new generation: every fact
// is written again and the bot updates its cards in place, keeping progress.

const path = require("node:path");
const crypto = require("node:crypto");
const { readJson, writeJson } = require("./lib/store.cjs");
const { createClient } = require("./lib/bot.cjs");
const cards = require("./lib/cards.cjs");

const DEFAULT_SETTINGS = Object.freeze({
	autoSync: true,
	botUrl: "http://127.0.0.1:8094",
	apiKey: "",
	deckName: "LearnHarness", // deck for facts that come from imported notes, not from a chat
	language: "ru",
	model: "cheap", // "cheap" | "strong" | "<provider>/<model id>"
	maxTokens: 16000, // generous: reasoning models spend output on thinking first
	batchSize: 8,
	includeExisting: true, // on first sync, also cover propositions learned before install
	delayMinutes: 3, // wait after a lesson turn so graph extraction can finish
});

const MAX_ATTEMPTS = 3;
const PERIODIC_MS = 15 * 60 * 1000;
const LOG_LIMIT = 50;
const MAX_PREMISES = 6;

// Settings from 0.1.x (flipi) are converted: the URL is kept, flipi credentials are dropped.
function migrateSettings(raw) {
	const { flipiUrl, botToken, telegramUserId, ...rest } = raw || {};
	if (flipiUrl && !rest.botUrl) rest.botUrl = flipiUrl;
	return rest;
}

function validateSettings(next) {
	const s = { ...DEFAULT_SETTINGS, ...next };
	const errors = [];
	if (typeof s.autoSync !== "boolean") errors.push("autoSync must be true/false");
	try {
		const url = new URL(s.botUrl);
		if (!["http:", "https:"].includes(url.protocol)) throw new Error();
	} catch {
		errors.push("bot URL must be an http(s) URL");
	}
	if (s.apiKey && !/^\S{24,}$/.test(s.apiKey)) errors.push("API key looks wrong (expected the API_KEY from the bot's .env)");
	if (!String(s.deckName).trim()) errors.push("deck name is empty");
	if (!(s.language in cards.LANGUAGES)) errors.push(`language must be one of ${Object.keys(cards.LANGUAGES).join(", ")}`);
	if (!/^(cheap|strong|[^/\s]+\/\S+)$/.test(s.model)) errors.push('model must be "cheap", "strong" or "provider/model-id"');
	for (const [key, min, max] of [["maxTokens", 1024, 200000], ["batchSize", 1, 30], ["delayMinutes", 0, 120]]) {
		if (!Number.isInteger(s[key]) || s[key] < min || s[key] > max) errors.push(`${key} must be a whole number ${min}–${max}`);
	}
	if (typeof s.includeExisting !== "boolean") errors.push("includeExisting must be true/false");
	if (errors.length) throw new Error(errors.join("; "));
	return s;
}

function activate(ctx) {
	if (!ctx.workers?.register || !ctx.learning?.graph) {
		throw new Error("This LearnHarness build lacks the worker/learning APIs this plugin needs.");
	}

	const files = {
		settings: path.join(ctx.dataDirectory, "settings.json"),
		state: path.join(ctx.dataDirectory, "state.json"),
	};
	let settings = validateSettings(migrateSettings(readJson(files.settings, {})));
	let state = readJson(files.state, null) ?? { version: 1, baselineAt: null, facts: {}, lastRun: null, log: [] };
	if (state.version !== 1) throw new Error(`state.json has unsupported version ${state.version}; refusing to rewrite it.`);
	state.generation ??= 1; // facts sent by 0.2.x belong to generation 1
	const isCurrent = (rec) => Boolean(rec?.sentAt) && (rec.gen ?? 1) >= state.generation;

	let running = null; // Promise of the current run
	let timer = null;
	let disposed = false;

	const saveState = () => writeJson(files.state, state);
	const notify = () => {
		if (!disposed && !ctx.signal.aborted) ctx.events.emit("status");
	};
	function log(level, message) {
		state.log.unshift({ at: new Date().toISOString(), level, message });
		state.log.length = Math.min(state.log.length, LOG_LIMIT);
		saveState();
		notify();
	}

	ctx.cleanup(
		ctx.workers.register({
			id: cards.WORKER_ID,
			instructions: cards.instructions,
			resultSchema: cards.resultSchema,
			validateResult: cards.makeValidator((context) => context.input.facts.map((f) => f.id)),
		}),
	);

	// ── Selecting work ──────────────────────────────────────────────

	function pendingFacts() {
		const graph = ctx.learning.graph();
		if (!Array.isArray(graph.propositions)) throw new Error("Could not read the knowledge graph.");
		if (!state.baselineAt) {
			// First run decides whether earlier knowledge is included.
			state.baselineAt = settings.includeExisting ? "1970-01-01T00:00:00.000Z" : new Date().toISOString();
			saveState();
		}
		const statements = new Map(graph.propositions.map((p) => [p.id, p.statement]));
		const premisesOf = new Map();
		for (const chain of graph.chains ?? []) {
			const list = premisesOf.get(chain.conclusion) ?? [];
			for (const id of chain.premises) if (statements.has(id) && !list.includes(statements.get(id))) list.push(statements.get(id));
			premisesOf.set(chain.conclusion, list);
		}
		// The chat that first taught a fact is its deck; facts from imported notes go to the fallback deck.
		const deckOf = (id) => {
			const chat = graph.nodeSessions?.[id]?.[0];
			if (!chat) return { deck: settings.deckName.trim(), deckKey: null, topic: undefined };
			const title = String(graph.sessions?.[chat] || "").trim();
			return { deck: title || settings.deckName.trim(), deckKey: `lh:${chat}`, topic: title || undefined };
		};
		return graph.propositions
			.filter((p) => !isCurrent(state.facts[p.id]))
			.filter((p) => (state.facts[p.id]?.attempts ?? 0) < MAX_ATTEMPTS)
			.filter((p) => !p.createdAt || p.createdAt >= state.baselineAt)
			.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
			.map((p) => ({
				id: p.id,
				name: p.name,
				statement: p.statement,
				aliases: p.aliases,
				because: (premisesOf.get(p.id) ?? []).slice(0, MAX_PREMISES),
				...deckOf(p.id),
			}));
	}

	const botClient = () => createClient({ baseUrl: settings.botUrl, apiKey: settings.apiKey });

	const missingConfig = () => (settings.apiKey ? [] : ["API key"]);

	async function resolveModel() {
		const catalog = await ctx.inference.catalog();
		let pin;
		if (settings.model === "cheap" || settings.model === "strong") {
			pin = catalog.slots?.[settings.model];
			if (!pin?.model) throw new Error(`The ${settings.model} model slot is not configured in LearnHarness settings.`);
		} else {
			const slash = settings.model.indexOf("/");
			pin = { model: { provider: settings.model.slice(0, slash), id: settings.model.slice(slash + 1) } };
		}
		const entry = catalog.models?.find((m) => m.provider === pin.model.provider && m.id === pin.model.id);
		if (!entry) throw new Error(`Model ${pin.model.provider}/${pin.model.id} is not available.`);
		const thinkingLevel = pin.thinkingLevel && entry.supportedLevels?.includes(pin.thinkingLevel) ? pin.thinkingLevel : undefined;
		return { ...pin.model, ...(thinkingLevel ? { thinkingLevel } : {}) };
	}

	// ── One run ─────────────────────────────────────────────────────

	async function generate(batch, model, purpose) {
		const input = { language: settings.language, facts: batch };
		const task = ctx.workers.start(cards.WORKER_ID, {
			requestId: crypto.randomUUID(),
			input,
			prompt: cards.promptFor(input),
			model,
			purpose,
			maxTurns: 4,
			timeoutMs: 10 * 60 * 1000,
			options: { maxTokens: settings.maxTokens, timeoutMs: 5 * 60 * 1000, maxRetries: 1 },
		});
		const outcome = await ctx.workers.wait(task.id, ctx.signal);
		if (outcome.status !== "succeeded") {
			throw new Error(`model did not return cards (${outcome.error?.code || outcome.status}${outcome.error?.message ? `: ${outcome.error.message}` : ""})`);
		}
		return outcome.result.facts;
	}

	async function run(purpose) {
		const missing = missingConfig();
		if (missing.length) {
			log("warn", `Not configured: ${missing.join(", ")}. Open the plugin settings.`);
			return;
		}
		const facts = pendingFacts();
		state.lastRun = new Date().toISOString();
		if (!facts.length) {
			saveState();
			notify();
			return;
		}

		const client = botClient();
		await client.stats(); // authenticated: a wrong key fails here, before any model call
		const model = await resolveModel();
		log("info", `Writing cards for ${facts.length} new fact(s)…`);

		const byId = new Map(facts.map((f) => [f.id, f]));
		const decks = new Set();
		let sentFacts = 0;
		let sentCards = 0;
		for (let i = 0; i < facts.length; i += settings.batchSize) {
			if (disposed || ctx.signal.aborted) return;
			const batch = facts.slice(i, i + settings.batchSize);
			let written;
			try {
				written = await generate(batch, model, purpose);
			} catch (error) {
				for (const f of batch) {
					const rec = (state.facts[f.id] ??= { attempts: 0 });
					rec.attempts += 1;
					rec.lastError = error.message;
				}
				saveState();
				throw error; // stop the run: the next batch would most likely fail the same way
			}
			for (const fact of written) {
				const source = byId.get(fact.id);
				const rec = (state.facts[fact.id] ??= { attempts: 0 });
				rec.notes ??= [];
				// The bot updates a card with a known external_id in place (progress kept,
				// learner edits kept), so sending a card again is always safe.
				for (const [index, card] of fact.cards.entries()) {
					const sent = await client.addCard({
						deck: source.deck,
						deckKey: source.deckKey,
						front: card.question.trim(),
						back: card.answer.trim(),
						explanation: card.explanation.trim(),
						tags: ["learnharness"],
						externalId: `${fact.id}#${index}`,
					});
					rec.notes[index] = sent.id;
					sentCards += 1;
					saveState();
				}
				// A rewrite may produce fewer cards than before: remove the extra old ones.
				const extra = rec.notes.map((id, i) => (id && i >= fact.cards.length ? `${fact.id}#${i}` : null)).filter(Boolean);
				if (extra.length) await client.retire(extra);
				rec.notes.length = fact.cards.length;
				decks.add(source.deck);
				rec.gen = state.generation;
				rec.sentAt = new Date().toISOString();
				delete rec.lastError;
				sentFacts += 1;
				saveState();
			}
			notify(); // progress after every batch, not only at the end of the run
		}
		log("info", `Sent ${sentCards} card(s) for ${sentFacts} fact(s) to ${[...decks].map((d) => `“${d}”`).join(", ")}.`);
	}

	function startRun(purpose) {
		if (running) return running;
		running = run(purpose)
			.catch((error) => {
				if (!disposed && !ctx.signal.aborted) log("error", error.message);
			})
			.finally(() => {
				running = null;
				notify();
			});
		notify();
		return running;
	}

	function schedule(delayMs) {
		if (!settings.autoSync || disposed) return;
		clearTimeout(timer);
		timer = setTimeout(() => startRun("background"), delayMs);
		timer.unref?.();
	}

	// ── Triggers ────────────────────────────────────────────────────

	ctx.cleanup(
		ctx.events.on((event) => {
			// A finished lesson turn or newly imported notes can add propositions;
			// extraction runs asynchronously after the turn, hence the delay.
			if (event.type === "turn-settled" || event.type === "sources-changed") {
				schedule(settings.delayMinutes * 60 * 1000);
			}
		}),
	);
	const interval = setInterval(() => {
		if (settings.autoSync) startRun("background");
	}, PERIODIC_MS);
	interval.unref?.();
	schedule(60 * 1000); // catch up shortly after the app starts

	ctx.cleanup(() => {
		disposed = true;
		clearTimeout(timer);
		clearInterval(interval);
	});

	// ── Operations for the frontend ─────────────────────────────────

	function status() {
		let pending = null;
		try {
			pending = pendingFacts().length;
		} catch {
			// graph unreadable right now; report as unknown
		}
		const facts = Object.values(state.facts);
		return {
			running: Boolean(running),
			configured: missingConfig().length === 0,
			missing: missingConfig(),
			pending,
			sentFacts: facts.filter((f) => f.sentAt).length,
			generation: state.generation,
			sentCards: facts.reduce((n, f) => n + (f.notes?.filter(Boolean).length ?? 0), 0),
			failedFacts: facts.filter((f) => !isCurrent(f) && f.attempts >= MAX_ATTEMPTS).length,
			lastRun: state.lastRun,
			log: state.log.slice(0, 15),
		};
	}

	const publicSettings = () => ({ ...settings, apiKey: settings.apiKey ? "••••" + settings.apiKey.slice(-4) : "", hasApiKey: Boolean(settings.apiKey) });

	ctx.handle("get-settings", () => publicSettings());
	ctx.handle("save-settings", (patch = {}) => {
		if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid settings.");
		const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
		for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Unknown setting ${key}.`);
		const next = validateSettings({ ...settings, ...patch });
		settings = next;
		writeJson(files.settings, settings);
		notify();
		return publicSettings();
	});
	ctx.handle("get-status", () => status());
	ctx.handle("sync-now", () => {
		startRun("user"); // progress arrives through "status" notifications
		return status();
	});
	ctx.handle("test-connection", async () => {
		const missing = missingConfig();
		if (missing.length) throw new Error(`Fill in: ${missing.join(", ")}.`);
		const stats = await botClient().stats();
		return { ok: true, total: stats.total, dueNow: stats.due_now };
	});
	ctx.handle("retry-failed", () => {
		for (const rec of Object.values(state.facts)) if (!isCurrent(rec)) rec.attempts = 0;
		saveState();
		notify();
		return status();
	});
	ctx.handle("rewrite-all", () => {
		// Every fact is written again with the current prompt, language and model.
		state.generation += 1;
		for (const rec of Object.values(state.facts)) rec.attempts = 0;
		log("info", "Rewriting all cards: every fact will be written again; progress in the bot is kept.");
		startRun("user");
		return status();
	});
}

module.exports = { activate, validateSettings, migrateSettings, DEFAULT_SETTINGS };
