import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export class UserError extends Error {}

export function getInput(name, env = process.env) {
	const value = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
	return value === undefined ? "" : value.trim();
}

export function getMultilineInput(name, env = process.env) {
	return getInput(name, env)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function escapeData(value) {
	return String(value)
		.replace(/%/g, "%25")
		.replace(/\r/g, "%0D")
		.replace(/\n/g, "%0A");
}

export function command(name, message) {
	return `::${name}::${escapeData(message)}`;
}

function appendKeyValue(file, key, value) {
	const delimiter = `ghadelimiter_${randomUUID()}`;
	appendFileSync(file, `${key}<<${delimiter}\n${value}\n${delimiter}\n`);
}

export function setOutput(key, value, env = process.env) {
	if (env.GITHUB_OUTPUT) appendKeyValue(env.GITHUB_OUTPUT, key, value);
}

export function saveState(key, value, env = process.env) {
	if (env.GITHUB_STATE) appendKeyValue(env.GITHUB_STATE, key, value);
}

export function appendSummary(markdown, env = process.env) {
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
}

export class Output {
	constructor(stream = process.stdout) {
		this.stream = stream;
		this.atLineStart = true;
	}

	text(chunk) {
		if (!chunk) return;
		this.stream.write(chunk);
		this.atLineStart = chunk.endsWith("\n");
	}

	line(message) {
		if (!this.atLineStart) this.stream.write("\n");
		this.stream.write(`${message}\n`);
		this.atLineStart = true;
	}

	mask(secret) {
		if (secret) this.line(command("add-mask", secret));
	}

	error(message) {
		this.line(command("error", message));
	}

	warning(message) {
		this.line(command("warning", message));
	}

	flush() {
		return new Promise((resolve) => this.stream.write("", resolve));
	}
}
