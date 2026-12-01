import { main } from "./run.js";

const number = (name, fallback) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};

await main({
	pollMs: number("EMBEDDER_BENCH_ACTION_POLL_MS", 2000),
	retryMs: number("EMBEDDER_BENCH_ACTION_RETRY_MS", 1000),
});
