import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { artifactDestination, checkArtifactGlobs, collectFiles } from "./files.js";
import {
	appendSummary,
	getInput,
	getMultilineInput,
	Output,
	saveState,
	setOutput,
	UserError,
} from "./github.js";
import { Api, downloadFile, fetchJson, TransientError, uploadFile, withRetry } from "./http.js";

export const DEFAULT_SERVER = "https://backend-service-prod.embedder.com";
const TERMINAL = new Set(["succeeded", "failed", "canceled", "timed_out", "error"]);
const MAX_SCRIPT_BYTES = 64 * 1024;

function readInputs(env) {
	const bench = getInput("bench", env);
	if (!bench) throw new UserError("The bench input is required: set it to the bench's name or id.");
	const script = getInput("run", env);
	const scriptBytes = Buffer.byteLength(script);
	if (scriptBytes === 0) throw new UserError("The run input is required: set it to the script to run on the bench.");
	if (scriptBytes > MAX_SCRIPT_BYTES) throw new UserError("The run input is longer than 64 KB; move the script into a file in the repository.");
	const minutesText = getInput("timeout-minutes", env) || "30";
	const minutes = Number(minutesText);
	if (!Number.isFinite(minutes) || minutes < 1 || minutes > 360) {
		throw new UserError(`timeout-minutes must be a number from 1 to 360 (got "${minutesText}").`);
	}
	const serverText = getInput("server", env) || DEFAULT_SERVER;
	let server;
	try {
		server = new URL(serverText);
	} catch {
		throw new UserError(`server isn't a valid URL: "${serverText}".`);
	}
	if (server.protocol !== "https:" && server.protocol !== "http:") {
		throw new UserError(`server must be an https URL (got "${serverText}").`);
	}
	return {
		bench,
		script,
		timeoutSeconds: Math.round(minutes * 60),
		files: getMultilineInput("files", env),
		artifacts: getMultilineInput("artifacts", env),
		server: serverText.replace(/\/+$/, ""),
		audience: server.origin,
	};
}

async function requestOidcToken(env, audience, retry) {
	const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (!requestUrl || !requestToken) {
		throw new UserError(
			"This job can't get a GitHub OIDC token, which the bench action signs in with. Add `permissions: id-token: write` (and `contents: read`) to the job. Pull requests from forks never get one.",
		);
	}
	const url = new URL(requestUrl);
	url.searchParams.set("audience", audience);
	const body = await withRetry("Requesting the GitHub OIDC token", () => fetchJson(url, { token: requestToken }), retry);
	if (!body || typeof body.value !== "string" || !body.value) {
		throw new UserError("GitHub returned no OIDC token. Check that the job has `permissions: id-token: write`.");
	}
	return body.value;
}

function describeWaiting(status, benchName) {
	if (status.status === "uploading") return { key: "uploading", line: "Waiting for the files to finish uploading." };
	if (status.status === "queued") {
		const position = Number.isInteger(status.queuePosition) ? status.queuePosition : null;
		return {
			key: `queued:${position}`,
			line: position ? `Queued for bench ${benchName} (position ${position}).` : `Queued for bench ${benchName}.`,
		};
	}
	if (status.status === "running" && status.waitingFor) {
		return { key: `waiting:${status.waitingFor}`, line: `Waiting for hardware: ${status.waitingFor}.` };
	}
	return { key: status.status, line: status.status === "running" ? `Running on bench ${benchName}.` : `Status: ${status.status}.` };
}

async function follow(api, run, out, pollMs) {
	let after = 0;
	let lastKey = null;
	let truncatedNoted = false;
	for (;;) {
		const status = await api.getRun(run.runId, run.followToken, after);
		const terminal = TERMINAL.has(status.status);
		if (!terminal) {
			const waiting = describeWaiting(status, run.bench.name);
			if (waiting.key !== lastKey) {
				lastKey = waiting.key;
				out.line(waiting.line);
			}
		}
		const log = Array.isArray(status.log) ? status.log : [];
		for (const chunk of log) {
			if (Number.isInteger(chunk.seq) && chunk.seq < after) continue;
			out.text(typeof chunk.text === "string" ? chunk.text : "");
		}
		const advanced = Number.isInteger(status.nextSeq) && status.nextSeq > after;
		if (advanced) after = status.nextSeq;
		if (status.logTruncated && !truncatedNoted) {
			truncatedNoted = true;
			out.line("The bench log reached its size limit; later output wasn't kept.");
		}
		if (terminal) {
			if (log.length === 0 || !advanced) return status;
			continue;
		}
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

async function downloadArtifacts(workspace, artifacts, retry, out) {
	if (!Array.isArray(artifacts) || artifacts.length === 0) return;
	const root = await realpath(workspace);
	for (const artifact of artifacts) {
		const { rel, dest } = artifactDestination(root, artifact.path);
		const dir = path.dirname(dest);
		await mkdir(dir, { recursive: true });
		const realDir = await realpath(dir);
		if (realDir !== root && path.relative(root, realDir).startsWith("..")) {
			throw new UserError(`The artifact "${rel}" would land outside the workspace.`);
		}
		const label = `Downloading artifact ${rel}`;
		await withRetry(label, () => downloadFile({ url: artifact.url, destPath: dest, size: artifact.size, label }), retry);
		out.line(`Downloaded artifact ${rel} (${formatBytes(artifact.size)}).`);
	}
}

function formatBytes(bytes) {
	if (typeof bytes !== "number") return "unknown size";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
	return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function formatDuration(status) {
	const end = Date.parse(status.completedAt);
	const start = Date.parse(status.startedAt ?? status.createdAt);
	if (!Number.isFinite(end) || !Number.isFinite(start) || end < start) return "unknown";
	const seconds = Math.round((end - start) / 1000);
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${rest}s`;
	if (minutes > 0) return `${minutes}m ${rest}s`;
	return `${rest}s`;
}

function cell(value) {
	return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function summaryMarkdown(run, status) {
	const rows = [
		["Bench", `[${cell(run.bench.name)}](${run.benchUrl})`],
		["Status", cell(status.status)],
		["Duration", formatDuration(status)],
		["Exit code", status.exitCode ?? "none"],
	];
	if (status.error) rows.push(["Error", cell(status.error)]);
	return `### Embedder bench run: ${status.status}\n\n| | |\n| --- | --- |\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n\n`;
}

function failureMessage(status, run, timeoutSeconds) {
	const bench = run.bench.name;
	switch (status.status) {
		case "failed":
			return `The script exited with code ${status.exitCode} on bench ${bench}.`;
		case "timed_out": {
			const minutes = Math.round(timeoutSeconds / 60);
			return `The script timed out after ${minutes} minute${minutes === 1 ? "" : "s"} on bench ${bench}.`;
		}
		case "canceled":
			return `The run was canceled on bench ${bench}.`;
		default:
			return `Bench ${bench} couldn't run the script: ${status.error ?? "no reason given"}`;
	}
}

export async function main({
	env = process.env,
	out = new Output(),
	pollMs = 2000,
	retryMs = 1000,
	retryBudgetMs = 300_000,
} = {}) {
	const retry = { retryMs, retryBudgetMs, out };
	const session = { api: null, run: null, finished: false, signal: null, cancelPromise: null };

	const cancelOnBench = (timeoutMs) => {
		if (!session.run || session.finished) return Promise.resolve();
		if (!session.cancelPromise) {
			const { runId, followToken } = session.run;
			out.line(`Canceling run ${runId} on the bench.`);
			session.cancelPromise = session.api
				.cancelRun(runId, followToken, timeoutMs)
				.then(() => {
					session.finished = true;
					saveState("done", "true", env);
					out.line("Canceled the run on the bench.");
				})
				.catch((error) => {
					const reason = error instanceof TransientError ? error.message : (error?.message ?? String(error));
					out.line(`Couldn't cancel the run on the bench (${reason}); the post step will try again.`);
				});
		}
		return session.cancelPromise;
	};

	const exitAfterCancel = async (timeoutMs) => {
		await cancelOnBench(timeoutMs);
		await out.flush();
		process.exit(1);
	};

	const onSignal = (signal) => {
		if (session.signal) return;
		session.signal = signal;
		const timeoutMs = signal === "SIGINT" ? 5000 : 2000;
		out.line(`Received ${signal}.`);
		if (session.run) {
			exitAfterCancel(timeoutMs);
			return;
		}
		setTimeout(() => exitAfterCancel(timeoutMs), timeoutMs).unref();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		const inputs = readInputs(env);
		const workspace = env.GITHUB_WORKSPACE || process.cwd();
		const artifacts = checkArtifactGlobs(inputs.artifacts);
		const files = await collectFiles(workspace, inputs.files);

		const oidcToken = await requestOidcToken(env, inputs.audience, retry);
		out.mask(oidcToken);

		session.api = new Api(inputs.server, retry);
		out.line(`Sending the run to bench ${inputs.bench} on ${inputs.audience}.`);
		const run = await session.api.createRun(oidcToken, {
			requestId: randomUUID(),
			bench: inputs.bench,
			script: inputs.script,
			timeoutSeconds: inputs.timeoutSeconds,
			files: files.map(({ path: filePath, size, sha256 }) => ({ path: filePath, size, sha256 })),
			artifacts,
		});
		if (!run || typeof run.runId !== "string" || typeof run.followToken !== "string") {
			throw new UserError("The Embedder backend answered without a run id; try again.");
		}
		out.mask(run.followToken);
		session.run = run;
		saveState("runId", run.runId, env);
		saveState("followToken", run.followToken, env);
		saveState("server", inputs.server, env);
		setOutput("run-id", run.runId, env);
		run.bench ??= { name: inputs.bench };
		out.line(`Run ${run.runId} on bench ${run.bench.name}: ${run.benchUrl}`);

		if (session.signal) {
			await exitAfterCancel(session.signal === "SIGINT" ? 5000 : 2000);
			return;
		}

		if (files.length > 0) {
			const uploads = new Map((run.uploads ?? []).map((upload) => [upload.path, upload]));
			for (const file of files) {
				const upload = uploads.get(file.path);
				if (!upload) throw new UserError(`The Embedder backend gave no upload URL for "${file.path}".`);
				const label = `Uploading ${file.path}`;
				out.line(`${label} (${formatBytes(file.size)}).`);
				await withRetry(label, () => uploadFile({ url: upload.url, headers: upload.headers, absPath: file.absPath, size: file.size, label }), retry);
			}
			await session.api.startRun(run.runId, run.followToken);
		}

		const status = await follow(session.api, run, out, pollMs);
		session.finished = true;
		saveState("done", "true", env);

		let downloadError = null;
		try {
			await downloadArtifacts(workspace, status.artifacts, retry, out);
		} catch (error) {
			downloadError = error;
		}

		appendSummary(summaryMarkdown(run, status), env);
		setOutput("status", status.status, env);
		setOutput("exit-code", status.exitCode ?? "", env);

		if (status.status === "succeeded") {
			out.line(`The script succeeded on bench ${run.bench.name}.`);
		} else {
			out.error(failureMessage(status, run, inputs.timeoutSeconds));
		}
		if (downloadError) out.error(downloadError instanceof UserError ? downloadError.message : `Downloading artifacts failed: ${downloadError.message}`);
		process.exitCode = status.status === "succeeded" && !downloadError ? 0 : 1;
	} catch (error) {
		if (session.signal) return;
		out.error(error instanceof UserError ? error.message : `The bench action failed unexpectedly: ${error?.message ?? error}`);
		process.exitCode = 1;
	} finally {
		if (!session.signal) {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
		}
	}
}
