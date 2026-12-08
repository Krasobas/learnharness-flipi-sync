"use strict";
// Client for the flipi HTTP API (https://github.com/artemiyDev/flipi).
//
// flipi authenticates its Mini App with Telegram WebApp init data: a query
// string signed with HMAC-SHA256 using a key derived from the bot token
// (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app).
// Whoever holds the bot token can produce it, so this plugin signs requests
// on behalf of the configured Telegram user — this is why the token is a
// secret and must belong to a bot you operate yourself.

const crypto = require("node:crypto");

function signInitData(botToken, user, authDate = Math.floor(Date.now() / 1000)) {
	const fields = { auth_date: String(authDate), user: JSON.stringify(user) };
	const dataCheckString = Object.keys(fields)
		.sort()
		.map((key) => `${key}=${fields[key]}`)
		.join("\n");
	const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
	const hash = crypto.createHmac("sha256", secret).update(dataCheckString).digest("hex");
	return new URLSearchParams({ ...fields, hash }).toString();
}

class FlipiError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

function createClient({ baseUrl, botToken, telegramUserId, fetchImpl = fetch, timeoutMs = 20000 }) {
	const root = String(baseUrl).replace(/\/+$/, "");
	// flipi copies these fields onto its user record on every request; the bot
	// restores them on the user's next message. Only the id matters here.
	const user = { id: Number(telegramUserId), first_name: "LearnHarness", language_code: "ru" };

	async function request(method, path, body) {
		const headers = { "X-Telegram-Init-Data": signInitData(botToken, user), Accept: "application/json" };
		if (body !== undefined) headers["Content-Type"] = "application/json";
		let response;
		try {
			response = await fetchImpl(`${root}/api${path}`, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			throw new FlipiError(`flipi is unreachable at ${root}: ${error.cause?.code || error.message}`, 0);
		}
		const text = await response.text();
		let data = null;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			data = text;
		}
		if (!response.ok) {
			const detail = typeof data === "object" && data?.detail ? JSON.stringify(data.detail) : String(text).slice(0, 200);
			const hint = response.status === 401 ? " (bot token does not match the flipi server)" : "";
			throw new FlipiError(`flipi ${method} ${path} → ${response.status}${hint}: ${detail}`, response.status);
		}
		return data;
	}

	return {
		health: () => request("GET", "/healthz"),
		listDecks: () => request("GET", "/decks"),
		createDeck: (name, description) => request("POST", "/decks", { name, description }),
		createCard: (card) => request("POST", "/cards", card),
		async ensureDeck(name) {
			const decks = await request("GET", "/decks");
			const existing = decks.find((d) => d.name === name);
			if (existing) return existing.id;
			const created = await request("POST", "/decks", { name, description: "Cards generated from LearnHarness" });
			return created.id;
		},
	};
}

module.exports = { signInitData, createClient, FlipiError };
