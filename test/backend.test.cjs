"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { activate, validateSettings } = require("../plugin/backend.cjs");
const { signInitData } = require("../plugin/lib/flipi.cjs");
const cards = require("../plugin/lib/cards.cjs");

// Same algorithm flipi uses server-side (app/auth.py: validate_init_data).
function verifyInitData(initData, botToken) {
	const params = new URLSearchParams(initData);
	const hash = params.get("hash");
	params.delete("hash");
	const dcs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
	const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
	return crypto.createHmac("sha256", secret).update(dcs).digest("hex") === hash;
}

const TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghij";

function fakeHarness({ propositions, writeCards, failGeneration = false }) {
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
		learning: { graph: () => ({ propositions, sessions: { c1: "Урок про Secret" }, nodeSessions: Object.fromEntries(propositions.map((p) => [p.id, ["c1"]])) }) },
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

function fakeFlipi() {
	const calls = [];
	let nextNote = 1;
	const decks = [];
	const fetchImpl = async (url, init) => {
		const { pathname } = new URL(url);
		calls.push({ method: init.method, pathname, body: init.body && JSON.parse(init.body), initData: init.headers["X-Telegram-Init-Data"] });
		assert.ok(verifyInitData(init.headers["X-Telegram-Init-Data"], TOKEN), "init data must verify with the bot token");
		const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
		if (pathname === "/api/decks" && init.method === "GET") return json(200, decks);
		if (pathname === "/api/decks" && init.method === "POST") {
			const deck = { id: decks.length + 10, name: JSON.parse(init.body).name };
			decks.push(deck);
			return json(201, deck);
		}
		if (pathname === "/api/cards") return json(201, { note_id: nextNote++, cards_created: 1 });
		return json(404, { detail: "not found" });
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

test("init data verifies with the flipi algorithm and fails with another token", () => {
	const data = signInitData(TOKEN, { id: 42 });
	assert.ok(verifyInitData(data, TOKEN));
	assert.ok(!verifyInitData(data, "999:other"));
});

test("settings validation", () => {
	assert.equal(validateSettings({}).language, "ru");
	assert.throws(() => validateSettings({ flipiUrl: "ftp://x" }), /http/);
	assert.throws(() => validateSettings({ telegramUserId: "abc" }), /digits/);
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
	assert.throws(() => validate({ facts: [{ id: "a", cards: [{ question: "q", answer: "a" }] }] }, { input }), /Missing/);
	assert.throws(() => validate({ facts: [{ id: "z", cards: [{ question: "q", answer: "a" }] }] }, { input }), /Unknown/);
});

test("sync sends every new fact once, in the configured language", async () => {
	const flipi = fakeFlipi();
	global.fetch = flipi.fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: (f) => [{ question: `Вопрос про ${f.id}?`, answer: "Ответ" }] });
	activate(h.ctx);
	h.handlers["save-settings"]({ botToken: TOKEN, telegramUserId: "100500", deckName: "k8s" });

	h.handlers["sync-now"]();
	let status = await waitIdle(h.handlers);
	assert.equal(status.sentFacts, 2, JSON.stringify(status.log));
	assert.equal(status.sentCards, 2);
	assert.equal(status.pending, 0);
	const posted = flipi.calls.filter((c) => c.pathname === "/api/cards");
	assert.equal(posted.length, 2);
	assert.deepEqual(posted[0].body, { deck_id: 10, front: "Вопрос про n_1?", back: "Ответ", tags: ["learnharness"] });
	const task = Object.values(h.tasks)[0];
	assert.equal(task.input.language, "ru");
	assert.equal(task.purpose, "user");
	assert.equal(task.options.maxTokens, 16000);

	// Second run: nothing new, nothing re-sent.
	h.handlers["sync-now"]();
	status = await waitIdle(h.handlers);
	assert.equal(flipi.calls.filter((c) => c.pathname === "/api/cards").length, 2);

	// State survives a restart.
	h.stop();
	const state = JSON.parse(fs.readFileSync(path.join(h.dataDirectory, "state.json"), "utf8"));
	assert.ok(state.facts.n_1.sentAt);
	const settingsMode = fs.statSync(path.join(h.dataDirectory, "settings.json")).mode & 0o777;
	assert.equal(settingsMode, 0o600, "settings.json holds the bot token and must be private");
});

test("failed generation is counted and retried later, then given up", async () => {
	global.fetch = fakeFlipi().fetchImpl;
	const h = fakeHarness({ propositions: props, failGeneration: true, writeCards: () => [] });
	activate(h.ctx);
	h.handlers["save-settings"]({ botToken: TOKEN, telegramUserId: "100500" });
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
	assert.match(status.log[0].message, /Not configured: bot token, Telegram user id/);
	h.stop();
});

test("includeExisting=false skips facts learned before the first sync", async () => {
	global.fetch = fakeFlipi().fetchImpl;
	const h = fakeHarness({ propositions: props, writeCards: () => [{ question: "q", answer: "a" }] });
	activate(h.ctx);
	h.handlers["save-settings"]({ botToken: TOKEN, telegramUserId: "100500", includeExisting: false });
	h.handlers["sync-now"]();
	const status = await waitIdle(h.handlers);
	assert.equal(status.sentFacts, 0);
	assert.equal(status.pending, 0);
	h.stop();
});
