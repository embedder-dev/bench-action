import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FOLLOW_TOKEN, OIDC_TOKEN, REQUEST_TOKEN, startFakeBackend } from "./fake-backend.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = path.join(root, "src", "main.js");
const POST = path.join(root, "src", "post.js");

let scratch;
before(async () => {
	scratch = await mkdtemp(path.join(tmpdir(), "bench-action-test-"));
});
after(async () => {
	await rm(scratch, { recursive: true, force: true });
});

async function setupJob(name, files = {}) {
	const dir = path.join(scratch, name);
	const workspace = path.join(dir, "workspace");
	await mkdir(workspace, { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(workspace, rel)), { recursive: true });
		await writeFile(path.join(workspace, rel), content);
	}
	const paths = {
		workspace,
		output: path.join(dir, "output"),
		state: path.join(dir, "state"),
		summary: path.join(dir, "summary"),
	};
	for (const file of [paths.output, paths.state, paths.summary]) await writeFile(file, "");
	return paths;
}

function jobEnv(job, backend, inputs, { oidc = true } = {}) {
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		GITHUB_WORKSPACE: job.workspace,
		GITHUB_OUTPUT: job.output,
		GITHUB_STATE: job.state,
		GITHUB_STEP_SUMMARY: job.summary,
		EMBEDDER_BENCH_ACTION_POLL_MS: "20",
		EMBEDDER_BENCH_ACTION_RETRY_MS: "10",
		INPUT_SERVER: backend.url,
		"INPUT_TIMEOUT-MINUTES": "30",
		INPUT_FILES: "",
		INPUT_ARTIFACTS: "",
	};
	if (oidc) {
		env.ACTIONS_ID_TOKEN_REQUEST_URL = `${backend.url}/oidc?api-version=2.0`;
		env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = REQUEST_TOKEN;
	}
	for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
	return env;
}

function spawnAction(script, env) {
	const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "pipe"] });
	const result = { stdout: "", stderr: "" };
	child.stdout.on("data", (chunk) => {
		result.stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		result.stderr += chunk;
	});
	result.done = new Promise((resolve) => child.on("close", (code) => resolve({ ...result, code })));
	return { child, result };
}

function runAction(script, env) {
	return spawnAction(script, env).result.done;
}

function parseFileCommands(text) {
	const values = {};
	const pattern = /^([^\n<]+)<<(ghadelimiter_[0-9a-f-]+)\n([\s\S]*?)\n\2$/gm;
	for (const match of text.matchAll(pattern)) values[match[1]] = match[3];
	return values;
}

function assertSecretsOnlyInMaskCommands(output) {
	for (const secret of [FOLLOW_TOKEN, OIDC_TOKEN]) {
		const lines = output.split("\n").filter((line) => line.includes(secret));
		assert.ok(lines.length > 0 || secret === OIDC_TOKEN, "the follow token is masked");
		for (const line of lines) assert.equal(line, `::add-mask::${secret}`);
	}
}

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

describe("bench action", () => {
	test("happy path: uploads files, follows the run, downloads artifacts", async () => {
		const firmware = Buffer.from("firmware-bytes-\u0000\u0001\u0002");
		const config = "baud=115200\n";
		const job = await setupJob("happy", {
			"build/esp32-heartbeat.bin": firmware,
			"build/esp32-heartbeat.elf": "elf",
			"config/bench.ini": config,
		});
		const backend = await startFakeBackend({
			log: ["Flashing...\n", "ok\n", "3 passed\n"],
			timeline: [
				{ status: "queued", queuePosition: 2 },
				{ status: "queued", queuePosition: 2 },
				{ status: "queued", queuePosition: 1 },
				{ status: "running", waitingFor: "the board, held by aidas in VS Code" },
				{ status: "running", logUpTo: 1 },
				{ status: "running", logUpTo: 2 },
				{ status: "succeeded", exitCode: 0, logUpTo: 3 },
			],
			artifacts: { "results.xml": "<testsuite/>", "logs/serial/uart.txt": "boot\n" },
		});
		try {
			const result = await runAction(
				MAIN,
				jobEnv(job, backend, {
					bench: "office1",
					run: "./idf.sh flash\npytest tests/hil --junitxml=results.xml\n",
					files: "build/*.bin\nconfig/bench.ini\n",
					artifacts: "results.xml\nlogs/**/*.txt",
					"timeout-minutes": "20",
				}),
			);
			assert.equal(result.code, 0, result.stdout + result.stderr);

			const oidc = backend.callsTo("GET", /^\/oidc$/);
			assert.equal(oidc.length, 1);
			assert.equal(oidc[0].query.audience, backend.url);

			const [create] = backend.callsTo("POST", /^\/api\/v1\/ci\/runs$/);
			const { requestId, ...createBody } = create.body;
			assert.match(requestId, /^[0-9a-f-]{36}$/);
			assert.deepEqual(createBody, {
				bench: "office1",
				script: "./idf.sh flash\npytest tests/hil --junitxml=results.xml",
				timeoutSeconds: 1200,
				files: [
					{ path: "build/esp32-heartbeat.bin", size: firmware.length, sha256: sha256(firmware) },
					{ path: "config/bench.ini", size: config.length, sha256: sha256(config) },
				],
				artifacts: ["results.xml", "logs/**/*.txt"],
			});

			const upload = backend.uploads.get("build/esp32-heartbeat.bin");
			assert.ok(upload, "the firmware was uploaded");
			assert.deepEqual(upload.body, firmware);
			assert.equal(upload.headers["content-type"], "application/octet-stream");
			assert.equal(upload.headers["x-goog-meta-run"], backend.runId);
			assert.equal(upload.headers.authorization, undefined);
			assert.deepEqual(backend.uploads.get("config/bench.ini").body, Buffer.from(config));
			assert.equal(backend.state.started, true);

			const out = result.stdout;
			const order = [
				"Queued for bench office1 (position 2).",
				"Queued for bench office1 (position 1).",
				"Waiting for hardware: the board, held by aidas in VS Code.",
				"Running on bench office1.",
				"Flashing...\nok\n3 passed\n",
				"The script succeeded on bench office1.",
			];
			let cursor = 0;
			for (const piece of order) {
				const at = out.indexOf(piece, cursor);
				assert.ok(at >= cursor, `expected "${piece}" in order in:\n${out}`);
				cursor = at + piece.length;
			}
			assert.equal(out.split("Queued for bench office1 (position 2).").length, 2, "an unchanged state prints once");

			assert.equal(await readFile(path.join(job.workspace, "results.xml"), "utf8"), "<testsuite/>");
			assert.equal(await readFile(path.join(job.workspace, "logs/serial/uart.txt"), "utf8"), "boot\n");

			const outputs = parseFileCommands(await readFile(job.output, "utf8"));
			assert.deepEqual(outputs, { "run-id": backend.runId, status: "succeeded", "exit-code": "0" });
			const state = parseFileCommands(await readFile(job.state, "utf8"));
			assert.equal(state.runId, backend.runId);
			assert.equal(state.followToken, FOLLOW_TOKEN);
			assert.equal(state.server, backend.url);
			assert.equal(state.done, "true");

			const summary = await readFile(job.summary, "utf8");
			assert.match(summary, /Embedder bench run: succeeded/);
			assert.match(summary, /\[office1\]\(https:\/\/app\.embedder\.com\/benches\/[0-9a-f-]+\)/);
			assert.match(summary, /\| Duration \| 1m 5s \|/);
			assert.match(summary, /\| Exit code \| 0 \|/);

			assertSecretsOnlyInMaskCommands(result.stdout + result.stderr);
			assert.ok(result.stdout.includes(`::add-mask::${OIDC_TOKEN}`));
			assert.ok(!(result.stdout + result.stderr).includes("X-Goog-Signature"), "signed URLs are never printed");
		} finally {
			await backend.close();
		}
	});

	test("a non-zero exit code fails the step and names the code", async () => {
		const job = await setupJob("failing");
		const backend = await startFakeBackend({
			log: ["assert False\n"],
			timeline: [{ status: "failed", exitCode: 3, logUpTo: 1 }],
			artifacts: { "results.xml": "<testsuite failures='1'/>" },
		});
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "pytest", artifacts: "results.xml" }));
			assert.equal(result.code, 1);
			assert.match(result.stdout, /::error::The script exited with code 3 on bench office1\./);
			assert.equal(backend.state.started, false, "no files means no /start");
			assert.equal(await readFile(path.join(job.workspace, "results.xml"), "utf8"), "<testsuite failures='1'/>");
			const outputs = parseFileCommands(await readFile(job.output, "utf8"));
			assert.equal(outputs.status, "failed");
			assert.equal(outputs["exit-code"], "3");
			assert.match(await readFile(job.summary, "utf8"), /\| Exit code \| 3 \|/);
		} finally {
			await backend.close();
		}
	});

	test("a timed-out run fails the step and names its timeout", async () => {
		const job = await setupJob("timed-out");
		const backend = await startFakeBackend({
			log: ["sleeping\n"],
			timeline: [{ status: "timed_out", logUpTo: 1 }],
		});
		try {
			const env = jobEnv(job, backend, { bench: "office1", run: "sleep 120" });
			env["INPUT_TIMEOUT-MINUTES"] = "1";
			const result = await runAction(MAIN, env);
			assert.equal(result.code, 1);
			assert.match(result.stdout, /::error::The script timed out after 1 minute on bench office1\./);
			const outputs = parseFileCommands(await readFile(job.output, "utf8"));
			assert.equal(outputs.status, "timed_out");
			assert.equal(outputs["exit-code"], "");
		} finally {
			await backend.close();
		}
	});

	test("without id-token permission it says to add it and calls nothing", async () => {
		const job = await setupJob("no-oidc");
		const backend = await startFakeBackend();
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "true" }, { oidc: false }));
			assert.equal(result.code, 1);
			assert.match(result.stdout, /::error::.*`permissions: id-token: write`/);
			assert.equal(backend.calls.length, 0);
		} finally {
			await backend.close();
		}
	});

	test("a 4xx prints the backend's sentence and doesn't retry", async () => {
		const job = await setupJob("forbidden");
		const sentence = "CI isn't turned on for acme/firmware on bench office1. Turn it on on the bench page: https://app.embedder.com/benches/x";
		const backend = await startFakeBackend({
			createError: { status: 403, body: { error: sentence, code: "CI_NOT_ENABLED" } },
		});
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "true" }));
			assert.equal(result.code, 1);
			assert.ok(result.stdout.includes(`::error::${sentence}`), result.stdout);
			assert.equal(backend.callsTo("POST", /^\/api\/v1\/ci\/runs$/).length, 1);
			assert.equal(await readFile(job.state, "utf8"), "");
		} finally {
			await backend.close();
		}
	});

	test("a 503 FILES_UNAVAILABLE prints the backend's sentence and doesn't retry", async () => {
		const job = await setupJob("no-storage", { "fw.bin": "fw" });
		const sentence =
			"This Embedder server has no file storage, so it can't take files or artifacts. Remove the files and artifacts inputs.";
		const backend = await startFakeBackend({
			createError: { status: 503, body: { error: sentence, code: "FILES_UNAVAILABLE" } },
		});
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "true", files: "fw.bin" }));
			assert.equal(result.code, 1);
			assert.ok(result.stdout.includes(`::error::${sentence}`), result.stdout);
			assert.doesNotMatch(result.stdout, /retrying/);
			assert.equal(backend.callsTo("POST", /^\/api\/v1\/ci\/runs$/).length, 1);
		} finally {
			await backend.close();
		}
	});

	test("5xx answers and failed uploads are retried", async () => {
		const job = await setupJob("retry", { "fw.bin": "fw" });
		const backend = await startFakeBackend({
			failures: { create: [503, 502], upload: [500], get: [504] },
			log: ["done\n"],
			timeline: [{ status: "succeeded", exitCode: 0, logUpTo: 1 }],
		});
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "true", files: "fw.bin" }));
			assert.equal(result.code, 0, result.stdout);
			const creates = backend.callsTo("POST", /^\/api\/v1\/ci\/runs$/);
			assert.equal(creates.length, 3);
			assert.match(creates[0].body.requestId, /^[0-9a-f-]{36}$/);
			assert.ok(creates.every((call) => call.body.requestId === creates[0].body.requestId));
			assert.equal(backend.callsTo("PUT", /^\/upload\//).length, 2);
			assert.equal(backend.callsTo("GET", /^\/api\/v1\/ci\/runs\/[^/]+$/).length, 3);
			assert.match(result.stdout, /Creating the run failed \(HTTP 503\); retrying in 10ms\./);
			assert.match(result.stdout, /Creating the run failed \(HTTP 502\); retrying in 20ms\./);
			assert.match(result.stdout, /Uploading fw\.bin failed \(HTTP 500\); retrying/);
			assert.match(result.stdout, /Following the run failed \(HTTP 504\); retrying/);
			assert.deepEqual(backend.uploads.get("fw.bin").body, Buffer.from("fw"));
		} finally {
			await backend.close();
		}
	});

	test("log pages are followed with after=nextSeq until drained", async () => {
		const job = await setupJob("pagination");
		const log = Array.from({ length: 7 }, (_, i) => `line ${i}\n`);
		const backend = await startFakeBackend({
			log,
			maxChunksPerResponse: 2,
			timeline: [{ status: "running", logUpTo: 3 }, { status: "running", logUpTo: 3 }, { status: "succeeded", exitCode: 0, logUpTo: 7 }],
		});
		try {
			const result = await runAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "true" }));
			assert.equal(result.code, 0, result.stdout);
			assert.ok(result.stdout.includes(log.join("")), result.stdout);
			const afters = backend.callsTo("GET", /^\/api\/v1\/ci\/runs\/[^/]+$/).map((call) => call.query.after);
			assert.deepEqual(afters, ["0", "2", "3", "5", "7"]);
		} finally {
			await backend.close();
		}
	});

	test("SIGTERM cancels the run on the bench; the post step cancels an unfinished run", async () => {
		const job = await setupJob("cancel");
		const backend = await startFakeBackend({ timeline: [{ status: "running" }] });
		try {
			const { child, result } = spawnAction(MAIN, jobEnv(job, backend, { bench: "office1", run: "sleep 600" }));
			await new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`never started running:\n${result.stdout}`)), 10_000);
				child.stdout.on("data", () => {
					if (result.stdout.includes("Running on bench office1.")) {
						clearTimeout(timer);
						resolve();
					}
				});
			});
			child.kill("SIGTERM");
			const finished = await result.done;
			assert.equal(finished.code, 1);
			const cancels = backend.callsTo("POST", /\/cancel$/);
			assert.equal(cancels.length, 1);
			assert.equal(cancels[0].headers.authorization, `Bearer ${FOLLOW_TOKEN}`);
			assert.match(finished.stdout, /Canceled the run on the bench\./);
			assert.equal(parseFileCommands(await readFile(job.state, "utf8")).done, "true");
			assertSecretsOnlyInMaskCommands(finished.stdout + finished.stderr);

			const postEnv = {
				PATH: process.env.PATH,
				STATE_runId: backend.runId,
				STATE_followToken: FOLLOW_TOKEN,
				STATE_server: backend.url,
			};
			const post = await runAction(POST, postEnv);
			assert.equal(post.code, 0, post.stdout + post.stderr);
			assert.equal(backend.callsTo("POST", /\/cancel$/).length, 2);
			assert.match(post.stdout, /hadn't finished; canceling it/);

			const noop = await runAction(POST, { ...postEnv, STATE_done: "true" });
			assert.equal(noop.code, 0);
			assert.equal(noop.stdout, "");
			assert.equal(backend.callsTo("POST", /\/cancel$/).length, 2);
		} finally {
			await backend.close();
		}
	});
});
