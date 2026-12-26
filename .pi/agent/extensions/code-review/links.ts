import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type ReviewLinkSource =
	| { kind: "local"; root: string; files: [path: string, stamp: string][] }
	| { kind: "pr"; repo: string; number: number };

function isRelativeGitPath(path: string): boolean {
	return !isAbsolute(path) && !/[\\\x00-\x1f\x7f\ufffd]/u.test(path)
		&& path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

// Git quotes unusual names and leaves ordinary spaces unquoted, adding a tab
// after the path in the file header. Quoted paths use byte-wise octal escapes.
function parsePatchPath(header: string): string | undefined {
	const field = header.split("\t", 1)[0];
	let value = field;
	if (field.startsWith('"')) {
		if (!/^"(?:[^"\\]|\\(?:[0-3][0-7]{2}|[abfnrtv"\\]))*"$/.test(field)) return;
		const chunks: Buffer[] = [];
		const escaped: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
		for (const token of field.slice(1, -1).matchAll(/[^\\]+|\\([0-3][0-7]{2}|.)/g)) {
			const escape = token[1];
			chunks.push(escape?.length === 3
				? Buffer.from([Number.parseInt(escape, 8)])
				: Buffer.from(escape === undefined ? token[0] : (escaped[escape] ?? escape)));
		}
		value = Buffer.concat(chunks).toString("utf8");
	}
	if (!value.startsWith("b/")) return;
	const path = value.slice(2);
	return isRelativeGitPath(path) ? path : undefined;
}

export function patchFilePaths(diff: string): Set<string> {
	const paths = new Set<string>();
	let fileHeader = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			fileHeader = true;
		} else if (line.startsWith("@@") || line.startsWith("GIT binary patch")) {
			fileHeader = false;
		} else if (fileHeader && line.startsWith("+++ ")) {
			const path = parsePatchPath(line.slice(4));
			if (path !== undefined) paths.add(path);
			fileHeader = false;
		}
	}
	return paths;
}

function fileStamp(root: string, path: string): string | undefined {
	if (!isRelativeGitPath(path)) return;
	const absolute = resolve(root, path);
	try {
		// Do not link through a symlink, even if its target is in the repo.
		if (realpathSync(absolute) !== absolute) return;
		const stat = statSync(absolute, { bigint: true });
		if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
	} catch {
		// Missing or inaccessible in this checkout.
	}
}

export async function captureLocalReviewLinks(
	pi: Pick<ExtensionAPI, "exec">,
	cwd: string,
	diff: string,
	scope: "staged" | "worktree",
	signal?: AbortSignal,
): Promise<ReviewLinkSource | undefined> {
	const paths = patchFilePaths(diff);
	if (!paths.size) return;
	try {
		const options = { cwd, signal, timeout: 5_000 };
		const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], options);
		if (result.code !== 0) return;
		const root = realpathSync(result.stdout.replace(/\r?\n$/, ""));
		let unstaged: Set<string> | undefined;
		let checkedPaths: Set<string> | undefined;
		if (scope === "staged") {
			const rootOptions = { ...options, cwd: root };
			const tracked = await pi.exec("git", ["ls-files", "-v", "-z", "--"], rootOptions);
			if (tracked.code !== 0) return;
			// Git can omit worktree changes to assume-unchanged and skip-worktree files.
			checkedPaths = new Set(tracked.stdout.split("\0").filter((row) => row.startsWith("H ")).map((row) => row.slice(2)));
			const result = await pi.exec(
				"git", ["diff", "--no-relative", "--no-ext-diff", "--no-renames", "--name-only", "-z", "--"], rootOptions,
			);
			if (result.code !== 0) return;
			unstaged = new Set(result.stdout.split("\0"));
		}
		const files: [string, string][] = [];
		for (const path of paths) {
			if ((checkedPaths && !checkedPaths.has(path)) || unstaged?.has(path)) continue;
			const stamp = fileStamp(root, path);
			if (stamp !== undefined) files.push([path, stamp]);
		}
		if (files.length) return { kind: "local", root, files };
	} catch {
		// A link failure must not prevent the review.
	}
}

export function localCitationResolver(source?: ReviewLinkSource): (text: string) => string | undefined {
	if (source?.kind !== "local" || !isAbsolute(source.root)) return () => undefined;
	const files = new Map(source.files);
	return (text) => {
		const citation = /^(.+):[1-9]\d*$/.exec(text);
		if (!citation) return;
		const path = citation[1];
		const stamp = files.get(path);
		if (stamp !== undefined && fileStamp(source.root, path) === stamp) {
			return pathToFileURL(resolve(source.root, path)).href;
		}
	};
}

export function reviewHeadingUrl(source?: ReviewLinkSource): string | undefined {
	if (source?.kind !== "pr") return;
	const repo = /^[A-Za-z0-9_-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(source.repo);
	if (repo && Number.isSafeInteger(source.number) && source.number > 0) {
		return `https://github.com/${source.repo}/pull/${source.number}`;
	}
}
