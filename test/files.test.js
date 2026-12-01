import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { artifactDestination, collectFiles, expandBraces, globToRegExp } from "../src/files.js";

let dir;
let workspace;
before(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "bench-action-files-"));
	workspace = path.join(dir, "workspace");
	await mkdir(path.join(workspace, "build/sub"), { recursive: true });
	await writeFile(path.join(workspace, "build/a.bin"), "a");
	await writeFile(path.join(workspace, "build/sub/b.bin"), "bb");
	await writeFile(path.join(workspace, "build/c.elf"), "c");
	await writeFile(path.join(dir, "outside.bin"), "secret");
	await symlink(path.join(dir, "outside.bin"), path.join(workspace, "link.bin"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("files", () => {
	test("globs match relative paths", () => {
		assert.ok(globToRegExp("build/*.bin").test("build/a.bin"));
		assert.ok(!globToRegExp("build/*.bin").test("build/sub/b.bin"));
		assert.ok(globToRegExp("build/**/*.bin").test("build/a.bin"));
		assert.ok(globToRegExp("build/**/*.bin").test("build/sub/b.bin"));
		assert.ok(globToRegExp("**").test("x/y/z"));
		assert.ok(globToRegExp("fw-?.[ch]").test("fw-1.c"));
		assert.deepEqual(expandBraces("build/*.{bin,elf}"), ["build/*.bin", "build/*.elf"]);
	});

	test("collects matching files with size and sha256", async () => {
		const files = await collectFiles(workspace, ["build/**/*.{bin,elf}"]);
		assert.deepEqual(
			files.map((file) => [file.path, file.size]),
			[
				["build/a.bin", 1],
				["build/sub/b.bin", 2],
				["build/c.elf", 1],
			],
		);
		assert.equal(files[0].sha256, "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
	});

	test("rejects paths outside the workspace", async () => {
		await assert.rejects(collectFiles(workspace, ["../outside.bin"]), /can't use "\.\."/);
		await assert.rejects(collectFiles(workspace, ["/etc/hosts"]), /relative to the workspace/);
		await assert.rejects(collectFiles(workspace, ["link.bin"]), /points outside the workspace/);
		await assert.rejects(collectFiles(workspace, ["build"]), /is a directory/);
		await assert.rejects(collectFiles(workspace, ["missing/*.bin"]), /didn't match any file/);
		assert.throws(() => artifactDestination(workspace, "../escape.txt"), /can't use "\.\."/);
	});
});
