import { Output } from "./github.js";
import { Api } from "./http.js";

const out = new Output();
const runId = process.env.STATE_runId;
const followToken = process.env.STATE_followToken;
const server = process.env.STATE_server;

if (runId && followToken && server && process.env.STATE_done !== "true") {
	out.mask(followToken);
	out.line(`Bench run ${runId} hadn't finished; canceling it.`);
	try {
		await new Api(server).cancelRun(runId, followToken, 10_000);
		out.line("Canceled the run on the bench.");
	} catch (error) {
		out.warning(`Couldn't cancel bench run ${runId}: ${error?.message ?? error}`);
	}
}
