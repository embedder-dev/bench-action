import http from "node:http";

const RUN_ID = "4f1c7a52-8d3e-4b1a-9a57-2f0f3c9d6e11";
const BENCH_ID = "9b2d61f0-3c4e-4f5a-8e7d-1a2b3c4d5e6f";
export const FOLLOW_TOKEN = "fT0k3n-secret-value_abcdefghijklmnopqrstuvwxyz0";
export const OIDC_TOKEN = "eyJhbGciOiJSUzI1NiJ9.fake-oidc-payload.fake-signature";
export const REQUEST_TOKEN = "runner-request-token";

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function json(res, status, body) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

export async function startFakeBackend(scenario = {}) {
	const calls = [];
	const uploads = new Map();
	const failures = Object.fromEntries(Object.entries(scenario.failures ?? {}).map(([key, list]) => [key, [...list]]));
	const timeline = scenario.timeline ?? [{ status: "succeeded", exitCode: 0, logUpTo: (scenario.log ?? []).length }];
	const log = scenario.log ?? [];
	const maxChunks = scenario.maxChunksPerResponse ?? Number.POSITIVE_INFINITY;
	const artifacts = scenario.artifacts ?? {};
	const state = { getCount: 0, started: false, canceled: false };
	let base = "";

	const injectFailure = (key, res) => {
		const status = failures[key]?.shift();
		if (!status) return false;
		json(res, status, { error: `injected ${status}`, code: "INJECTED" });
		return true;
	};

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, base);
		const body = await readBody(req);
		const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers };
		if (req.headers["content-type"] === "application/json" && body.length > 0) call.body = JSON.parse(body.toString());
		calls.push(call);

		if (req.method === "GET" && url.pathname === "/oidc") {
			if (req.headers.authorization !== `Bearer ${REQUEST_TOKEN}`) return json(res, 401, {});
			return json(res, 200, { value: OIDC_TOKEN });
		}

		if (req.method === "POST" && url.pathname === "/api/v1/ci/runs") {
			if (injectFailure("create", res)) return;
			if (req.headers.authorization !== `Bearer ${OIDC_TOKEN}`) {
				return json(res, 401, { error: "The OIDC token is invalid.", code: "INVALID_OIDC_TOKEN" });
			}
			if (scenario.createError) return json(res, scenario.createError.status, scenario.createError.body);
			const files = call.body.files ?? [];
			return json(res, 201, {
				runId: RUN_ID,
				followToken: FOLLOW_TOKEN,
				status: files.length > 0 ? "uploading" : "queued",
				bench: { id: BENCH_ID, name: "office1" },
				benchUrl: `https://app.embedder.com/benches/${BENCH_ID}`,
				uploads: files.map((file) => ({
					path: file.path,
					url: `${base}/upload/${encodeURIComponent(file.path)}?X-Goog-Signature=signed`,
					headers: { "content-type": "application/octet-stream", "x-goog-meta-run": RUN_ID },
				})),
			});
		}

		if (req.method === "PUT" && url.pathname.startsWith("/upload/")) {
			if (injectFailure("upload", res)) return;
			uploads.set(decodeURIComponent(url.pathname.slice("/upload/".length)), { body, headers: req.headers });
			res.writeHead(200);
			return res.end();
		}

		if (req.method === "GET" && url.pathname.startsWith("/artifact/")) {
			const name = decodeURIComponent(url.pathname.slice("/artifact/".length));
			res.writeHead(200, { "content-type": "application/octet-stream" });
			return res.end(artifacts[name]);
		}

		const match = url.pathname.match(/^\/api\/v1\/ci\/runs\/([^/]+)(\/start|\/cancel)?$/);
		if (match) {
			if (req.headers.authorization !== `Bearer ${FOLLOW_TOKEN}`) {
				return json(res, 401, { error: "The follow token is invalid.", code: "INVALID_FOLLOW_TOKEN" });
			}
			if (match[2] === "/start") {
				state.started = true;
				return json(res, 200, { status: "queued" });
			}
			if (match[2] === "/cancel") {
				state.canceled = true;
				return json(res, 200, { status: "canceled" });
			}
			if (injectFailure("get", res)) return;
			const snapshot = timeline[Math.min(state.getCount, timeline.length - 1)];
			state.getCount++;
			const after = Number(url.searchParams.get("after") ?? 0);
			const end = Math.min(snapshot.logUpTo ?? 0, after + maxChunks);
			const chunks = [];
			for (let seq = after; seq < end; seq++) chunks.push({ seq, text: log[seq] });
			const finished = !["uploading", "queued", "running"].includes(snapshot.status);
			return json(res, 200, {
				status: snapshot.status,
				exitCode: snapshot.exitCode ?? null,
				error: snapshot.error ?? null,
				queuePosition: snapshot.queuePosition ?? null,
				waitingFor: snapshot.waitingFor ?? null,
				log: chunks,
				nextSeq: after + chunks.length,
				logTruncated: false,
				artifacts: finished
					? Object.entries(artifacts).map(([name, content]) => ({
							path: name,
							size: Buffer.byteLength(content),
							url: `${base}/artifact/${encodeURIComponent(name)}?X-Goog-Signature=signed`,
						}))
					: [],
				createdAt: "2026-11-30T10:00:00.000Z",
				startedAt: finished ? "2026-11-30T10:00:05.000Z" : null,
				completedAt: finished ? "2026-11-30T10:01:10.000Z" : null,
			});
		}

		json(res, 404, { error: "Not found", code: "NOT_FOUND" });
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${server.address().port}`;
	return {
		url: base,
		runId: RUN_ID,
		calls,
		uploads,
		state,
		callsTo: (method, pathPattern) => calls.filter((c) => c.method === method && pathPattern.test(c.path)),
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
