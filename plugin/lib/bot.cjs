"use strict";
// Client for the telegram-cards-bot HTTP API
// (https://github.com/Krasobas/telegram-cards-bot).

class BotError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "BotError";
		this.status = status;
	}
}

function createClient({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
	const base = String(baseUrl).replace(/\/+$/, "");

	async function request(method, path, body) {
		let response;
		try {
			response = await fetchImpl(base + path, {
				method,
				headers: { Authorization: `Bearer ${apiKey}`, ...(body ? { "Content-Type": "application/json" } : {}) },
				body: body ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			throw new BotError(`Bot is not reachable at ${base} (${error.cause?.code || error.message}). Is it running?`);
		}
		const text = await response.text();
		let data = null;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			// non-JSON error page
		}
		if (!response.ok) {
			if (response.status === 401) throw new BotError("The bot rejected the API key. Copy API_KEY from the bot's .env.", 401);
			throw new BotError(`Bot answered ${response.status}: ${data?.error || text.slice(0, 200)}`, response.status);
		}
		return data;
	}

	return {
		health: () => request("GET", "/api/healthz"),
		stats: () => request("GET", "/api/stats"),
		/** @returns {Promise<{id:number, created:boolean, outcome:string}>} */
		addCard: ({ front, back, explanation, deck, deckKey, tags, externalId }) =>
			request("POST", "/api/cards", { front, back, explanation, deck, deck_key: deckKey ?? undefined, tags, external_id: externalId }),
		/** Remove cards the plugin no longer produces (the bot keeps ones the learner edited). */
		retire: (externalIds) => request("POST", "/api/cards/retire", { external_ids: externalIds }),
	};
}

module.exports = { createClient, BotError };
