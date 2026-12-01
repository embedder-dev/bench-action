import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { UserError } from "./github.js";

export const LIMITS = {
	maxFiles: 100,
	maxFileBytes: 1024 ** 3,
	maxTotalBytes: 2 * 1024 ** 3,
	maxArtifactGlobs: 50,
};

const MAGIC = /[*?[]/;

export function normalizeRelative(input, what) {
	const raw = process.platform === "win32" ? input.replace(/\\/g, "/") : input;
	if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
		throw new UserError(`${what}: "${input}" must be a path relative to the workspace.`);
	}
	const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
	if (segments.includes("..")) throw new UserError(`${what}: "${input}" can't use "..".`);
	if (segments.length === 0) throw new UserError(`${what}: "${input}" doesn't name a path.`);
	return segments.join("/");
}

function splitTopLevel(text) {
	const parts = [];
	let depth = 0;
	let current = "";
	for (const char of text) {
		if (char === "{") depth++;
		if (char === "}") depth--;
		if (char === "," && depth === 0) {
			parts.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	parts.push(current);
	return parts;
}

export function expandBraces(pattern) {
	let depth = 0;
	let start = -1;
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i];
		if (char === "{") {
			if (depth === 0) start = i;
			depth++;
		} else if (char === "}" && depth > 0) {
			depth--;
			if (depth > 0) continue;
			const before = pattern.slice(0, start);
			const inner = pattern.slice(start + 1, i);
			const after = pattern.slice(i + 1);
			const parts = splitTopLevel(inner);
			if (parts.length < 2) return expandBraces(after).map((rest) => `${before}{${inner}}${rest}`);
			return parts.flatMap((part) => expandBraces(part + after).map((rest) => before + rest));
		}
	}
	return [pattern];
}

function escapeRegExp(char) {
	return /[\\^$.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char;
}

export function globToRegExp(glob) {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (char === "*") {
			if (glob[i + 1] === "*") {
				const segmentStart = i === 0 || glob[i - 1] === "/";
				const segmentEnd = i + 2 === glob.length || glob[i + 2] === "/";
				if (segmentStart && segmentEnd) {
					if (glob[i + 2] === "/") {
						source += "(?:.*/)?";
						i += 2;
					} else {
						source += ".*";
						i += 1;
					}
					continue;
				}
			}
			while (glob[i + 1] === "*") i++;
			source += "[^/]*";
		} else if (char === "?") {
			source += "[^/]";
		} else if (char === "[") {
			let j = i + 1;
			if (glob[j] === "!" || glob[j] === "^") j++;
			if (glob[j] === "]") j++;
			while (j < glob.length && glob[j] !== "]") j++;
			if (j >= glob.length) {
				source += "\\[";
				continue;
			}
			let body = glob.slice(i + 1, j).replace(/\\/g, "\\\\");
			if (body.startsWith("!")) body = `^${body.slice(1)}`;
			source += `[${body}]`;
			i = j;
		} else {
			source += escapeRegExp(char);
		}
	}
	return new RegExp(`^${source}$`);
}

async function walk(root, relDir, regex, matches) {
	let entries;
	try {
		entries = await readdir(relDir ? path.join(root, relDir) : root, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
		throw error;
	}
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (entry.name !== ".git") await walk(root, rel, regex, matches);
		} else if ((entry.isFile() || entry.isSymbolicLink()) && regex.test(rel)) {
			matches.push(rel);
		}
	}
}

async function matchPattern(root, pattern, original) {
	const segments = pattern.split("/");
	const firstMagic = segments.findIndex((segment) => MAGIC.test(segment));
	if (firstMagic === -1) {
		const info = await stat(path.join(root, pattern)).catch(() => null);
		if (!info) return [];
		if (info.isDirectory()) {
			throw new UserError(`files: "${original}" is a directory; use "${pattern}/**" to send the files in it.`);
		}
		return [{ rel: pattern, explicit: true }];
	}
	const matches = [];
	await walk(root, segments.slice(0, firstMagic).join("/"), globToRegExp(pattern), matches);
	return matches.map((rel) => ({ rel, explicit: false }));
}

async function sha256File(file) {
	const hash = createHash("sha256");
	await pipeline(createReadStream(file), hash);
	return hash.digest("hex");
}

function inside(root, target) {
	const relative = path.relative(root, target);
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function collectFiles(workspace, patterns) {
	if (patterns.length === 0) return [];
	const root = await realpath(workspace);
	const byPath = new Map();
	for (const original of patterns) {
		const normalized = normalizeRelative(original, "files");
		let matched = 0;
		for (const pattern of expandBraces(normalized)) {
			for (const { rel, explicit } of await matchPattern(root, pattern, original)) {
				const abs = path.join(root, rel);
				const real = await realpath(abs).catch(() => null);
				if (!real) continue;
				if (!inside(root, real)) throw new UserError(`files: "${rel}" points outside the workspace.`);
				const info = await stat(real);
				if (!info.isFile()) {
					if (explicit) throw new UserError(`files: "${rel}" isn't a regular file.`);
					continue;
				}
				matched++;
				if (!byPath.has(rel)) byPath.set(rel, { path: rel, absPath: real, size: info.size });
			}
		}
		if (matched === 0) throw new UserError(`files: "${original}" didn't match any file in the workspace.`);
	}
	const files = [...byPath.values()];
	if (files.length > LIMITS.maxFiles) {
		throw new UserError(`files: matched ${files.length} files; a run can take at most ${LIMITS.maxFiles}.`);
	}
	let total = 0;
	for (const file of files) {
		if (file.size > LIMITS.maxFileBytes) throw new UserError(`files: "${file.path}" is larger than 1 GiB.`);
		total += file.size;
	}
	if (total > LIMITS.maxTotalBytes) throw new UserError("files: the matched files add up to more than 2 GiB.");
	for (const file of files) file.sha256 = await sha256File(file.absPath);
	return files;
}

export function checkArtifactGlobs(globs) {
	if (globs.length > LIMITS.maxArtifactGlobs) {
		throw new UserError(`artifacts: ${globs.length} globs given; a run can take at most ${LIMITS.maxArtifactGlobs}.`);
	}
	const unique = [...new Set(globs.map((glob) => normalizeRelative(glob, "artifacts")))];
	return unique;
}

export function artifactDestination(workspace, artifactPath) {
	const rel = normalizeRelative(artifactPath, "artifact");
	const root = path.resolve(workspace);
	const dest = path.resolve(root, ...rel.split("/"));
	if (!inside(root, dest)) throw new UserError(`The bench returned an artifact path outside the workspace: "${artifactPath}".`);
	return { rel, dest };
}
