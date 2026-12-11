"use strict";
// Card-writing worker: instructions, result schema, validation and prompt.

const LANGUAGES = {
	ru: "Russian",
	en: "English",
	uk: "Ukrainian",
	de: "German",
	fr: "French",
	es: "Spanish",
};

const WORKER_ID = "write-cards-v2";

const instructions = `You write spaced-repetition flashcards from facts a learner has been taught.

For every fact you receive, write 1–2 cards (2 only when the fact has two genuinely
separate things worth recalling). Each card has three parts:

question — tests ONE idea and makes sense on its own, without the other cards or the
  lesson; never "what does the fact say", "as discussed", "which of the following";
  prefer "why / what happens if / how to / what is the difference" over yes-no questions.
answer — short: one sentence or one command/snippet, recallable in under ~10 seconds.
explanation — what the learner reads AFTER answering, to understand and remember WHY the
  answer is so: the mechanism or reason behind it, in 2–5 sentences, and a short
  concrete example or consequence when it helps. Use the "because" premises given with
  the fact: they are the reasoning the lesson used. You may add well-established general
  knowledge of the subject to make the reasoning clear, but never contradict the fact
  and never invent specifics (numbers, versions, flags, defaults) you are not sure of.

Be faithful to the fact: question and answer must not claim more than the fact supports.

Language: write all three parts in the TARGET LANGUAGE given in the input, even when the
fact is written in another language. Write the way a practitioner who speaks that
language natively would actually say it, not a word-for-word translation:
- keep technical terms, commands, API fields, resource kinds, statuses and error
  messages in their original form (usually English), wrapped in <code>;
- professional jargon that practitioners say in English (resolve, mount, deploy,
  rollout, pull, commit…) is either kept in English or rendered with the usual
  professional loanword (Russian: "резолвится", "монтируется", "деплой"); never replaced
  by a dictionary word that changes the meaning;
- if a sentence reads like a translation, rephrase it until it reads like normal speech.
  Example (Russian). Fact: "A missing Secret is resolved at different times for env vars
  and volumes." Bad: "Когда должна быть разрешена ссылка на Secret?" Good: "Когда
  Kubernetes ищет Secret, если он подключён через env, и когда — если через volume?"

Formatting (cards are shown in Telegram, which renders a small HTML subset):
- plain text; wrap commands, field names, resource kinds and code in <code>…</code>;
- multi-line YAML/shell goes in <pre>…</pre>; escape <, > and & inside it as &lt; &gt; &amp;;
- no Markdown, no other tags.

Submit the result with submit_result. Return cards for every fact id you received, using
the ids verbatim.`;

const resultSchema = {
	type: "object",
	additionalProperties: false,
	required: ["facts"],
	properties: {
		facts: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["id", "cards"],
				properties: {
					id: { type: "string", minLength: 1 },
					cards: {
						type: "array",
						minItems: 1,
						maxItems: 3,
						items: {
							type: "object",
							additionalProperties: false,
							required: ["question", "answer", "explanation"],
							properties: {
								question: { type: "string", minLength: 1, maxLength: 1000 },
								answer: { type: "string", minLength: 1, maxLength: 2000 },
								explanation: { type: "string", minLength: 1, maxLength: 3000 },
							},
						},
					},
				},
			},
		},
	},
};

function makeValidator(expectedIdsByInput) {
	return function validateResult(result, context) {
		const expected = new Set(expectedIdsByInput(context));
		const seen = new Set();
		for (const fact of result.facts) {
			if (!expected.has(fact.id)) throw new Error(`Unknown fact id ${fact.id}; use the ids from the input verbatim.`);
			if (seen.has(fact.id)) throw new Error(`Fact ${fact.id} appears twice; merge its cards.`);
			seen.add(fact.id);
			for (const card of fact.cards) {
				if (!card.question.trim() || !card.answer.trim() || !card.explanation.trim()) {
					throw new Error(`Fact ${fact.id} has an empty question, answer or explanation.`);
				}
			}
		}
		const missing = [...expected].filter((id) => !seen.has(id));
		if (missing.length) throw new Error(`Missing cards for: ${missing.join(", ")}.`);
	};
}

function promptFor({ language, facts }) {
	const target = LANGUAGES[language] || language;
	const payload = facts.map((f) => ({
		id: f.id,
		title: f.name,
		fact: f.statement,
		...(f.aliases?.length ? { learner_phrasings: f.aliases.slice(0, 4) } : {}),
		...(f.because?.length ? { because: f.because } : {}),
		...(f.topic ? { lesson: f.topic } : {}),
	}));
	return `TARGET LANGUAGE: ${target}\n\nFacts (JSON):\n${JSON.stringify(payload, null, 1)}`;
}

module.exports = { WORKER_ID, LANGUAGES, instructions, resultSchema, makeValidator, promptFor };
