"use strict";
// Small JSON files under the plugin's data directory, written atomically
// (temp file + rename) so a crash never leaves a half-written record.

const fs = require("node:fs");
const path = require("node:path");

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return fallback;
		throw new Error(`Cannot read ${path.basename(file)}: ${error.message}`);
	}
}

function writeJson(file, value, mode = 0o600) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, "\t") + "\n", { mode });
	fs.renameSync(tmp, file);
}

module.exports = { readJson, writeJson };
