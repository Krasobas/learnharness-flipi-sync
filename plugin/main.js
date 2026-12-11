// Telegram Cards frontend: settings page + a small status view.

const LANGUAGE_OPTIONS = [
	{ value: "ru", label: "Русский" },
	{ value: "en", label: "English" },
	{ value: "uk", label: "Українська" },
	{ value: "de", label: "Deutsch" },
	{ value: "fr", label: "Français" },
	{ value: "es", label: "Español" },
];

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (key === "className") node.className = value;
		else node.setAttribute(key, value);
	}
	for (const child of children) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	return node;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : "—");

export function activate(ctx) {
	// ── Settings ───────────────────────────────────────────────────
	let handle;
	const save = async (key, value) => {
		const next = await ctx.call("save-settings", { [key]: value });
		handle.update({ rows: rows(next) });
	};
	const rows = (s) => [
		{ type: "toggle", key: "autoSync", label: "Send automatically", description: "After each lesson (and every 15 minutes while LearnHarness is open).", value: s.autoSync, onChange: (v) => save("autoSync", v) },
		{ type: "text", key: "botUrl", label: "Bot URL", description: "Where telegram-cards-bot listens, e.g. http://127.0.0.1:8094 or https://cards.example.com", value: s.botUrl, onChange: (v) => save("botUrl", v.trim()) },
		{ type: "text", key: "apiKey", label: "API key", description: s.hasApiKey ? "Saved. Paste a new key to replace it." : "API_KEY from the bot's .env (make plugin-settings prints it).", value: s.apiKey, onChange: (v) => (v.startsWith("••••") ? undefined : save("apiKey", v.trim())) },
		{ type: "text", key: "deckName", label: "Deck for imported notes", description: "Cards from a chat go to a deck named after the chat (rename the chat to rename the deck). Facts from imported notes go here.", value: s.deckName, onChange: (v) => save("deckName", v) },
		{ type: "dropdown", key: "language", label: "Card language", value: s.language, options: LANGUAGE_OPTIONS, onChange: (v) => save("language", v) },
		{ type: "text", key: "model", label: "Model", description: '"cheap" or "strong" (LearnHarness model slots) or provider/model-id. "strong" writes noticeably better cards and translations but costs more.', value: s.model, onChange: (v) => save("model", v.trim()) },
		{ type: "number", key: "maxTokens", label: "Max output tokens", description: "Reasoning models think before answering; too low a limit yields no cards.", value: s.maxTokens, min: 1024, max: 200000, step: 1024, onChange: (v) => save("maxTokens", v) },
		{ type: "number", key: "delayMinutes", label: "Delay after a lesson (min)", description: "Lets the knowledge graph finish updating first.", value: s.delayMinutes, min: 0, max: 120, step: 1, onChange: (v) => save("delayMinutes", v) },
		{ type: "toggle", key: "includeExisting", label: "Include facts learned before install", description: "Takes effect on the first sync only.", value: s.includeExisting, onChange: (v) => save("includeExisting", v) },
	];
	// Register synchronously during activation, fill in once the backend answers.
	const placeholder = { autoSync: true, botUrl: "", apiKey: "", hasApiKey: false, deckName: "", language: "ru", model: "cheap", maxTokens: 16000, delayMinutes: 3, includeExisting: true };
	handle = ctx.registerSettings({ rows: rows(placeholder) });
	ctx.cleanup(() => handle.dispose());
	ctx.call("get-settings").then((s) => handle.update({ rows: rows(s) }));

	// ── Status view ────────────────────────────────────────────────
	ctx.registerView({
		id: "status",
		name: "Telegram Cards",
		mount(container, signal) {
			const root = el("div", { className: "flipi-sync" });
			const summary = el("div", { className: "flipi-sync__summary" });
			const actions = el("div", { className: "flipi-sync__actions" });
			const logList = el("ul", { className: "flipi-sync__log" });
			root.append(el("h2", {}, "Telegram Cards"), summary, actions, el("h3", {}, "Recent activity"), logList);
			container.append(root);

			const message = el("p", { className: "flipi-sync__message" });
			let rewriteArmedAt = 0;
			const buttons = [
				ctx.ui.mountButton(actions, { label: "Sync now", onClick: () => ctx.call("sync-now").then(render, showError) }, { signal }),
				ctx.ui.mountButton(actions, {
					label: "Test connection",
					onClick: () => ctx.call("test-connection").then((r) => { message.textContent = `✓ Bot reachable: ${r.total} card(s), ${r.dueNow} due now.`; }, showError),
				}, { signal }),
				ctx.ui.mountButton(actions, { label: "Retry failed", onClick: () => ctx.call("retry-failed").then(render, showError) }, { signal }),
				ctx.ui.mountButton(actions, {
					label: "Rewrite all cards",
					// Two clicks instead of a dialog: the plugin UI API has no confirmation dialog.
					onClick: () => {
						if (Date.now() - rewriteArmedAt > 10000) {
							rewriteArmedAt = Date.now();
							message.textContent = "Writes every card again with the current prompt and model (uses the model for all facts, may cost money). Progress in the bot and your edits are kept. Click again within 10 s to start.";
							return;
						}
						rewriteArmedAt = 0;
						ctx.call("rewrite-all").then((s) => { message.textContent = "✓ Rewriting started."; render(s); }, showError);
					},
				}, { signal }),
				ctx.ui.mountButton(actions, { label: "Settings", onClick: () => ctx.app.openSettings() }, { signal }),
			];
			actions.append(message);

			function showError(error) {
				message.textContent = `✗ ${error?.message || error}`;
			}
			function render(s) {
				summary.replaceChildren(
					el("p", {}, s.configured ? (s.running ? "⏳ Sending…" : "✓ Ready") : `⚠ Not configured: ${s.missing.join(", ")}`),
					el("p", {}, `Sent: ${s.sentCards} card(s) from ${s.sentFacts} fact(s). Waiting: ${s.pending ?? "?"}. Failed: ${s.failedFacts}.`),
					el("p", {}, `Last check: ${when(s.lastRun)}`),
				);
				logList.replaceChildren(...s.log.map((e) => el("li", { className: `flipi-sync__log--${e.level}` }, `${when(e.at)} — ${e.message}`)));
			}
			let lastStatus = null;
			const refresh = () =>
				ctx.call("get-status").then((s) => {
					lastStatus = s;
					render(s);
				}, showError);
			const off = ctx.onNotification((event) => {
				if (event.topic === "status") refresh();
			});
			// Notifications are live-only; while a run is active also poll, so a
			// missed notification never leaves stale numbers on screen.
			const poll = setInterval(() => {
				if (lastStatus?.running) refresh();
			}, 5000);
			refresh();
			return () => {
				clearInterval(poll);
				off();
				buttons.forEach((b) => b.dispose());
				container.replaceChildren();
			};
		},
	});
	ctx.registerAction({ id: "open-status", name: "Telegram Cards", run: () => ctx.app.openView("status") });
	ctx.placeAction({ id: "sidebar-status", actionId: "open-status", location: "sidebar" });
}
