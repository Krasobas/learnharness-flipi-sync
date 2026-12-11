"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { activate, validateSettings, migrateSettings } = require("../plugin/backend.cjs");
const cards = require("../plugin/lib/cards.cjs");

const KEY = "test-api-key-0123456789abcdef0123456789";

function fakeHarness({ propositions, writeCards, failGeneration = false, nodeSessions, chains = [] }) {
	const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "flipi-sync-"));
	const handlers = {};
	const listeners = [];
	const cleanups = [];
	const tasks = {};
	const workerDefs = {};
	const controller = new AbortController();
	const ctx = {
		dataDirectory,
		signal: controller.signal,
		cleanup: (fn) => cleanups.push(fn),
		handle: (name, fn) => (handlers[name] = fn),
		events: { on: (fn) => (listeners.push(fn), () => {}), emit: () => {} },
		learning: {
			graph: () => ({
				propositions,
				chains,
				sessions: { c1: "Урок про Secret", c2: "Сербский" },
				nodeSessions: nodeSessions ?? Object.fromEntries(propositions.map((p) => [p.id, ["c1"]])),
			}),
		},
		inference: {
			catalog: async () => ({
				slots: { cheap: { model: { provider: "custom", id: "fast" }, thinkingLevel: "off" } },
				models: [{ provider: "custom", id: "fast", supportedLevels: ["off"] }],
			}),
		},
		workers: {
			register: (def) => ((workerDefs[def.id] = def), () => {}),
			start: (id, options) => {
				const taskId = crypto.randomUUID();
				tasks[taskId] = options;
				return { id: taskId, status: "queued" };
			},
			wait: async (taskId) => {
				const options = tasks[taskId];
				if (failGeneration) return { id: taskId, status: "failed", error: { code: "no_result", message: "length" } };
				const result = { facts: options.input.facts.map((f) => ({ id: f.id, cards: writeCards(f) })) };
				workerDefs[cards.WORKER_ID].validateResult(result, { input: options.input });
				return { id: taskId, status: "succeeded", result };
			},
		},
	};
	return { ctx, handlers, listeners, tasks, dataDirectory, stop: () => { controller.abort(); cleanups.forEach((fn) => fn()); } };
}

function fakeBot() {
	const calls = [];
	const byExternal = new Map();
	const fetchImpl = async (url, init) => {
		const { pathname } = new URL(url);
		const body = init.body && JSON.parse(init.body);
		calls.push({ method: init.method, pathname, body });
		const json = (status, data) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
		if (pathname === "/api/healthz") return json(200, { status: "ok" }); // no auth, like the real bot
		if (init.headers.Authorization !== `Bearer ${KEY}`) return json(401, { error: "unauthorized" });
		if (pathname === "/api/stats") return json(200, { total: byExternal.size, due_now: 0 });
		if (pathname === "/api/cards/retire") return json(200, { retired: body.external_ids.length });
		if (pathname === "/api/cards") {
			if (byExternal.has(body.external_id)) return json(200, { id: byExternal.get(body.external_id), created: false });
			byExternal.set(body.external_id, byExternal.size + 1);
			return json(201, { id: byExternal.size, created: true });
		}
		return json(404, { error: "not found" });
	};
	return { calls, fetchImpl };
}

const props = [
	{ id: "n_1", name: "Missing Secret", statement: "A pod referencing a missing Secret as a volume stays in ContainerCreating.", aliases: ["секрет как том"], createdAt: "2026-12-04T10:00:00Z" },
	{ id: "n_2", name: "Secret as env", statement: "As an env var it fails with CreateContainerConfigError.", aliases: [], createdAt: "2026-12-04T11:00:00Z" },
];

async function waitIdle(handlers) {
	for (let i = 0; i < 100; i++) {
		if (!handlers["get-status"]().running) return handlers["get-status"]();
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error("run did not finish");
}

test("0.1.x flipi settings migrate: URL kept, flipi credentials dropped", () => {
	const s = validateSettings(migrateSettings({ flipiUrl: "http://127.0.0.1:9000", botToken: "1:x", telegramUserId: "1", deckName: "k8s" }));
	assert.equal(s.botUrl, "http://127.0.0.1:9000");
	assert.equal(s.deckName, "k8s");
	assert.equal(s.apiKey, "");
	assert.ok(!("botToken" in s) && !("telegramUserId" in s));
});

test("settings validation", () => {
	assert.equal(validateSettings({}).language, "ru");
	assert.throws(() => validateSettings({ botUrl: "ftp://x" }), /http/);
	assert.throws(() => validateSettings({ apiKey: "short" }), /API key/);
	assert.throws(() => validateSettings({ model: "bad model" }), /model/);
	assert.equal(validateSettings({ model: "custom/my-model" }).model, "custom/my-model");
});

test("prompt asks for the target language and carries ids", () => {
	const prompt = cards.promptFor({ language: "ru", facts: props });
	assert.match(prompt, /TARGET LANGUAGE: Russian/);
	assert.match(prompt, /n_1/);
});

test("validator rejects unknown and missing ids", () => {
	const validate = cards.makeValidator((c) => c.input.facts.map((f) => f.id));
	const input = { facts: [{ id: "a" }, { id: "b" }] };
	assert.throws(() => validate({ facts: [{ id: "a", cards: [{ question: "q", answer: "a", explanation: "e" }] }] }, { input }), /Missing/);
	assert.throws(() => validate({ facts: [{ id: "z", cards: [{ question: "q", answer: "a", explanation: "e" }] }] }, { input }), /Unknown/);
});

test("sync sends every new fact once, in the configured language", async () => {
	const bot = fakeBot();
	global.fetch = bot.fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: (f) => [{ question: `Вопрос про ${f.id}?`, answer: "Ответ", explanation: "Потому что." }] });
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: KEY, deckName: "k8s" });

	h.handlers["sync-now"]();
	let status = await waitIdle(h.handlers);
	assert.equal(status.sentFacts, 2, JSON.stringify(status.log));
	assert.equal(status.sentCards, 2);
	assert.equal(status.pending, 0);
	const posted = bot.calls.filter((c) => c.pathname === "/api/cards");
	assert.equal(posted.length, 2);
	assert.deepEqual(posted[0].body, {
		deck: "Урок про Secret",
		deck_key: "lh:c1",
		front: "Вопрос про n_1?",
		back: "Ответ",
		explanation: "Потому что.",
		tags: ["learnharness"],
		external_id: "n_1#0",
	});
	const task = Object.values(h.tasks)[0];
	assert.equal(task.input.language, "ru");
	assert.equal(task.purpose, "user");
	assert.equal(task.options.maxTokens, 16000);

	// Second run: nothing new, nothing re-sent.
	h.handlers["sync-now"]();
	status = await waitIdle(h.handlers);
	assert.equal(bot.calls.filter((c) => c.pathname === "/api/cards").length, 2);

	// State survives a restart.
	h.stop();
	const state = JSON.parse(fs.readFileSync(path.join(h.dataDirectory, "state.json"), "utf8"));
	assert.ok(state.facts.n_1.sentAt);
	const settingsMode = fs.statSync(path.join(h.dataDirectory, "settings.json")).mode & 0o777;
	assert.equal(settingsMode, 0o600, "settings.json holds the API key and must be private");
});

test("failed generation is counted and retried later, then given up", async () => {
	global.fetch = fakeBot().fetchImpl;
	const h = fakeHarness({ propositions: props, failGeneration: true, writeCards: () => [] });
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: KEY });
	for (let i = 0; i < 3; i++) {
		h.handlers["sync-now"]();
		await waitIdle(h.handlers);
	}
	const status = h.handlers["get-status"]();
	assert.equal(status.sentFacts, 0);
	assert.equal(status.failedFacts, 2);
	assert.equal(status.pending, 0);
	assert.match(status.log[0].message, /no_result/);
	h.handlers["retry-failed"]();
	assert.equal(h.handlers["get-status"]().pending, 2);
	h.stop();
});

test("not configured: no model call, a clear warning", async () => {
	const h = fakeHarness({ propositions: props, writeCards: () => [] });
	activate(h.ctx);
	h.handlers["sync-now"]();
	const status = await waitIdle(h.handlers);
	assert.equal(Object.keys(h.tasks).length, 0);
	assert.match(status.log[0].message, /Not configured: API key/);
	h.stop();
});

test("includeExisting=false skips facts learned before the first sync", async () => {
	global.fetch = fakeBot().fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: () => [{ question: "q", answer: "a", explanation: "e" }] });
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: KEY, includeExisting: false });
	h.handlers["sync-now"]();
	const status = await waitIdle(h.handlers);
	assert.equal(status.sentFacts, 0);
	assert.equal(status.pending, 0);
	h.stop();
});

test("a wrong API key gives a clear error and sends nothing", async () => {
	const bot = fakeBot();
	global.fetch = bot.fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: () => [{ question: "q", answer: "a", explanation: "e" }] });
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: "wrong-key-wrong-key-wrong-key-123" });
	h.handlers["sync-now"]();
	const status = await waitIdle(h.handlers);
	assert.equal(Object.keys(h.tasks).length, 0, "no model call when the bot refuses the key");
	assert.match(status.log[0].message, /API key/);
	await assert.rejects(h.handlers["test-connection"](), /API key/);
	h.stop();
});

test("validator requires an explanation", () => {
	const validate = cards.makeValidator((c) => c.input.facts.map((f) => f.id));
	const input = { facts: [{ id: "a" }] };
	assert.throws(() => validate({ facts: [{ id: "a", cards: [{ question: "q", answer: "a", explanation: " " }] }] }, { input }), /explanation/);
});

test("premises from reasoning chains go to the model as 'because'", () => {
	const prompt = cards.promptFor({ language: "ru", facts: [{ ...props[0], because: ["Volumes are mounted when the pod starts."] }] });
	assert.match(prompt, /"because"/);
	assert.match(prompt, /Volumes are mounted/);
});

test("one deck per chat; facts from notes go to the fallback deck", async () => {
	const bot = fakeBot();
	global.fetch = bot.fetchImpl;
	const three = [...props, { id: "n_3", name: "Note", statement: "From notes.", aliases: [], createdAt: "2026-12-04T12:00:00Z" }];
	const h = fakeHarness({
		propositions: three,
		nodeSessions: { n_1: ["c1"], n_2: ["c2", "c1"] },
		chains: [{ id: "arg_1", premises: ["n_2"], conclusion: "n_1" }],
		writeCards: () => [{ question: "q", answer: "a", explanation: "e" }],
	});
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: KEY, deckName: "Заметки" });
	h.handlers["sync-now"]();
	await waitIdle(h.handlers);
	const decks = Object.fromEntries(bot.calls.filter((c) => c.pathname === "/api/cards").map((c) => [c.body.external_id, [c.body.deck, c.body.deck_key]]));
	assert.deepEqual(decks, { "n_1#0": ["Урок про Secret", "lh:c1"], "n_2#0": ["Сербский", "lh:c2"], "n_3#0": ["Заметки", undefined] });
	const task = Object.values(h.tasks)[0];
	assert.deepEqual(task.input.facts.find((f) => f.id === "n_1").because, ["As an env var it fails with CreateContainerConfigError."]);
	h.stop();
});

test("rewrite-all sends every fact again and retires cards that disappeared", async () => {
	const bot = fakeBot();
	global.fetch = bot.fetchImpl;
	let count = 2;
	const h = fakeHarness({
		propositions: props,
		writeCards: () => Array.from({ length: count }, (_, i) => ({ question: `q${i}`, answer: "a", explanation: "e" })),
	});
	activate(h.ctx);
	h.handlers["save-settings"]({ apiKey: KEY });
	h.handlers["sync-now"]();
	await waitIdle(h.handlers);
	assert.equal(bot.calls.filter((c) => c.pathname === "/api/cards").length, 4);

	count = 1;
	h.handlers["rewrite-all"]();
	const status = await waitIdle(h.handlers);
	assert.equal(status.pending, 0);
	assert.equal(status.sentCards, 2);
	assert.equal(bot.calls.filter((c) => c.pathname === "/api/cards").length, 6);
	const retired = bot.calls.filter((c) => c.pathname === "/api/cards/retire").flatMap((c) => c.body.external_ids);
	assert.deepEqual(retired.sort(), ["n_1#1", "n_2#1"]);
	h.stop();
});

test("state from 0.2.x counts as already sent", async () => {
	global.fetch = fakeBot().fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: () => [{ question: "q", answer: "a", explanation: "e" }] });
	fs.writeFileSync(
		path.join(h.dataDirectory, "state.json"),
		JSON.stringify({ version: 1, baselineAt: "1970-01-01T00:00:00.000Z", facts: { n_1: { attempts: 0, notes: [5], sentAt: "2026-12-08T00:00:00Z" } }, lastRun: null, log: [] }),
	);
	activate(h.ctx);
	assert.equal(h.handlers["get-status"]().pending, 1);
	h.stop();
});
