"use strict";
// flipi-sync backend.
//
// After lessons, new knowledge-graph propositions are turned into flashcards
// by a plugin worker (your configured LearnHarness model) and sent to a
// self-hosted flipi Telegram bot. State is kept per proposition id, so every
// fact is sent once; failures are retried on later runs, up to a limit.

const path = require("node:path");
const crypto = require("node:crypto");
const { readJson, writeJson } = require("./lib/store.cjs");
const { createClient } = require("./lib/flipi.cjs");
const cards = require("./lib/cards.cjs");

const DEFAULT_SETTINGS = Object.freeze({
	autoSync: true,
	flipiUrl: "http://127.0.0.1:8094",
	botToken: "",
	telegramUserId: "",
	deckName: "LearnHarness",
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

function validateSettings(next) {
	const s = { ...DEFAULT_SETTINGS, ...next };
	const errors = [];
	if (typeof s.autoSync !== "boolean") errors.push("autoSync must be true/false");
	try {
		const url = new URL(s.flipiUrl);
		if (!["http:", "https:"].includes(url.protocol)) throw new Error();
	} catch {
		errors.push("flipi URL must be an http(s) URL");
	}
	if (s.botToken && !/^\d+:[\w-]{20,}$/.test(s.botToken)) errors.push("bot token looks wrong (expected 123456:ABC…)");
	if (s.telegramUserId && !/^\d{3,15}$/.test(String(s.telegramUserId))) errors.push("Telegram user id must be digits");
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
		throw new Error("This LearnHarness build lacks the worker/learning APIs flipi-sync needs.");
	}

	const files = {
		settings: path.join(ctx.dataDirectory, "settings.json"),
		state: path.join(ctx.dataDirectory, "state.json"),
	};
	let settings = validateSettings(readJson(files.settings, {}));
	let state = readJson(files.state, null) ?? { version: 1, baselineAt: null, facts: {}, deckId: null, lastRun: null, log: [] };
	if (state.version !== 1) throw new Error(`state.json has unsupported version ${state.version}; refusing to rewrite it.`);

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
		const topicOf = (id) => {
			const chat = graph.nodeSessions?.[id]?.[0];
			return chat ? graph.sessions?.[chat] : undefined;
		};
		return graph.propositions
			.filter((p) => !state.facts[p.id]?.sentAt)
			.filter((p) => (state.facts[p.id]?.attempts ?? 0) < MAX_ATTEMPTS)
			.filter((p) => !p.createdAt || p.createdAt >= state.baselineAt)
			.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
			.map((p) => ({ id: p.id, name: p.name, statement: p.statement, aliases: p.aliases, topic: topicOf(p.id) }));
	}

	const flipiClient = () =>
		createClient({ baseUrl: settings.flipiUrl, botToken: settings.botToken, telegramUserId: settings.telegramUserId });

	function missingConfig() {
		const missing = [];
		if (!settings.botToken) missing.push("bot token");
		if (!settings.telegramUserId) missing.push("Telegram user id");
		return missing;
	}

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

		const client = flipiClient();
		const deckId = await client.ensureDeck(settings.deckName.trim());
		state.deckId = deckId;
		const model = await resolveModel();
		log("info", `Writing cards for ${facts.length} new fact(s)…`);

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
				const rec = (state.facts[fact.id] ??= { attempts: 0 });
				rec.notes ??= [];
				// Cards already accepted by flipi in an interrupted earlier run are skipped.
				for (const [index, card] of fact.cards.entries()) {
					if (rec.notes[index]) continue;
					const created = await client.createCard({
						deck_id: deckId,
						front: card.question.trim(),
						back: card.answer.trim(),
						tags: ["learnharness"],
					});
					rec.notes[index] = created.note_id;
					sentCards += 1;
					saveState();
				}
				rec.sentAt = new Date().toISOString();
				delete rec.lastError;
				sentFacts += 1;
				saveState();
			}
			notify(); // progress after every batch, not only at the end of the run
		}
		log("info", `Sent ${sentCards} card(s) for ${sentFacts} fact(s) to “${settings.deckName}”.`);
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
			sentCards: facts.reduce((n, f) => n + (f.notes?.filter(Boolean).length ?? 0), 0),
			failedFacts: facts.filter((f) => !f.sentAt && f.attempts >= MAX_ATTEMPTS).length,
			lastRun: state.lastRun,
			log: state.log.slice(0, 15),
		};
	}

	const publicSettings = () => ({ ...settings, botToken: settings.botToken ? "••••" + settings.botToken.slice(-4) : "", hasBotToken: Boolean(settings.botToken) });

	ctx.handle("get-settings", () => publicSettings());
	ctx.handle("save-settings", (patch = {}) => {
		if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid settings.");
		const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
		for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Unknown setting ${key}.`);
		const next = validateSettings({ ...settings, ...patch });
		if (next.flipiUrl !== settings.flipiUrl || next.deckName !== settings.deckName || next.botToken !== settings.botToken) {
			state.deckId = null;
			saveState();
		}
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
		const client = flipiClient();
		await client.health();
		const decks = await client.listDecks();
		return { ok: true, decks: decks.length };
	});
	ctx.handle("retry-failed", () => {
		for (const rec of Object.values(state.facts)) if (!rec.sentAt) rec.attempts = 0;
		saveState();
		notify();
		return status();
	});
}

module.exports = { activate, validateSettings, DEFAULT_SETTINGS };
