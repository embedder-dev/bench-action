import http from "node:http";
import https from "node:https";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { UserError } from "./github.js";

const USER_AGENT = "embedder-bench-action/1";

const TRANSIENT_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EPIPE",
	"EAI_AGAIN",
	"ENOTFOUND",
	"ENETUNREACH",
	"ENETDOWN",
	"EHOSTUNREACH",
	"ERR_STREAM_PREMATURE_CLOSE",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

// Server errors the backend sends as a final answer: retrying can't change them.
const FINAL_SERVER_CODES = new Set(["FILES_UNAVAILABLE"]);

export class TransientError extends Error {}

export class ApiError extends UserError {
	constructor(message, status, code) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

function networkReason(error) {
	return error?.cause?.code ?? error?.code ?? error?.name ?? "network error";
}

function isTransientNetworkError(error) {
	if (error instanceof TransientError) return true;
	if (error?.name === "TimeoutError" || error?.name === "AbortError") return true;
	if (error instanceof TypeError && error.message === "fetch failed") return true;
	return TRANSIENT_CODES.has(error?.code) || TRANSIENT_CODES.has(error?.cause?.code);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry(label, attempt, { retryMs, retryBudgetMs, out }) {
	const started = Date.now();
	const capMs = Math.min(30_000, retryMs * 32);
	for (let tries = 0; ; tries++) {
		try {
			return await attempt();
		} catch (error) {
			const transient = error instanceof TransientError || (!(error instanceof UserError) && isTransientNetworkError(error));
			if (!transient) throw error;
			const reason = error instanceof TransientError ? error.message : networkReason(error);
			const delay = Math.min(capMs, retryMs * 2 ** tries);
			if (Date.now() - started + delay > retryBudgetMs) {
				throw new UserError(`${label} kept failing (${reason}); gave up after ${tries + 1} attempts.`);
			}
			out?.line(`${label} failed (${reason}); retrying in ${formatDelay(delay)}.`);
			await sleep(delay);
		}
	}
}

function formatDelay(ms) {
	return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

async function readErrorSentence(response) {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text);
		if (body && typeof body.error === "string" && body.error) return { message: body.error, code: body.code };
	} catch {}
	return { message: null, code: undefined };
}

export async function fetchJson(url, { method = "GET", token, body, timeoutMs = 60_000 }) {
	const headers = { accept: "application/json", "user-agent": USER_AGENT };
	if (token) headers.authorization = `Bearer ${token}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	const response = await fetch(url, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (response.status >= 500) {
		const { message, code } = await readErrorSentence(response);
		if (message && FINAL_SERVER_CODES.has(code)) throw new ApiError(message, response.status, code);
		throw new TransientError(`HTTP ${response.status}`);
	}
	if (!response.ok) {
		const { message, code } = await readErrorSentence(response);
		throw new ApiError(message ?? `The Embedder backend refused the request (HTTP ${response.status}).`, response.status, code);
	}
	return response.json();
}

export class Api {
	constructor(server, { retryMs = 1000, retryBudgetMs = 300_000, out } = {}) {
		this.base = `${server.replace(/\/+$/, "")}/api/v1/ci`;
		this.retry = { retryMs, retryBudgetMs, out };
	}

	call(label, method, path, { token, body, timeoutMs } = {}) {
		return withRetry(label, () => fetchJson(`${this.base}${path}`, { method, token, body, timeoutMs }), this.retry);
	}

	createRun(oidcToken, body) {
		return this.call("Creating the run", "POST", "/runs", { token: oidcToken, body });
	}

	startRun(runId, followToken) {
		return this.call("Starting the run", "POST", `/runs/${encodeURIComponent(runId)}/start`, { token: followToken, body: {} });
	}

	getRun(runId, followToken, after) {
		return this.call("Following the run", "GET", `/runs/${encodeURIComponent(runId)}?after=${after}`, { token: followToken });
	}

	async cancelRun(runId, followToken, timeoutMs) {
		return fetchJson(`${this.base}/runs/${encodeURIComponent(runId)}/cancel`, {
			method: "POST",
			token: followToken,
			body: {},
			timeoutMs,
		});
	}
}

function send(url, { method, headers, bodyPath, idleMs = 120_000 }) {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
		if (!transport) {
			reject(new UserError(`The backend returned a URL with an unsupported scheme (${target.protocol}).`));
			return;
		}
		const request = transport.request(target, { method, headers }, resolve);
		request.setTimeout(idleMs, () => request.destroy(new TransientError("timed out")));
		request.on("error", (error) => reject(isTransientNetworkError(error) ? new TransientError(networkReason(error)) : error));
		if (!bodyPath) {
			request.end();
			return;
		}
		const file = createReadStream(bodyPath);
		file.on("error", (error) => {
			request.destroy();
			reject(error);
		});
		file.pipe(request);
	});
}

async function drain(response) {
	response.resume();
	await new Promise((resolve) => {
		response.on("end", resolve);
		response.on("error", resolve);
		response.on("close", resolve);
	});
}

export async function uploadFile({ url, headers, absPath, size, label }) {
	const merged = { ...(headers ?? {}) };
	if (!Object.keys(merged).some((key) => key.toLowerCase() === "content-length")) merged["content-length"] = String(size);
	const response = await send(url, { method: "PUT", headers: merged, bodyPath: absPath });
	await drain(response);
	if (response.statusCode >= 500) throw new TransientError(`HTTP ${response.statusCode}`);
	if (response.statusCode < 200 || response.statusCode >= 300) {
		throw new UserError(`${label} was refused by storage (HTTP ${response.statusCode}).`);
	}
}

export async function downloadFile({ url, destPath, size, label }) {
	const response = await send(url, { method: "GET", headers: {} });
	if (response.statusCode >= 500) {
		await drain(response);
		throw new TransientError(`HTTP ${response.statusCode}`);
	}
	if (response.statusCode < 200 || response.statusCode >= 300) {
		await drain(response);
		throw new UserError(`${label} was refused by storage (HTTP ${response.statusCode}).`);
	}
	const partial = `${destPath}.part`;
	try {
		await pipeline(response, createWriteStream(partial));
	} catch (error) {
		await rm(partial, { force: true });
		throw isTransientNetworkError(error) ? new TransientError(networkReason(error)) : error;
	}
	const written = (await stat(partial)).size;
	if (typeof size === "number" && written !== size) {
		await rm(partial, { force: true });
		throw new TransientError(`got ${written} of ${size} bytes`);
	}
	await rename(partial, destPath);
}
