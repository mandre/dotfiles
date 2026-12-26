import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { captureLocalReviewLinks, localCitationResolver, patchFilePaths, reviewHeadingUrl } from "./links.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const pi = {
	async exec(_command: string, args: string[], options?: { cwd?: string }) {
		return { code: 0, stdout: git(options?.cwd ?? process.cwd(), ...args), stderr: "", killed: false };
	},
};

await test("patch paths include spaces and quoted UTF-8, not deletion or hunk text", () => {
	const diff = [
		"diff --git a/file with spaces.ts b/file with spaces.ts",
		"--- a/file with spaces.ts\t", "+++ b/file with spaces.ts\t", "@@ -1 +1,2 @@",
		"+++ b/not-a-header", "+line",
		'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
		'--- "a/caf\\303\\251.ts"', '+++ "b/caf\\303\\251.ts"', "@@ -1 +1 @@",
		"diff --git a/deleted.ts b/deleted.ts", "--- a/deleted.ts", "+++ /dev/null", "@@ -1 +0,0 @@",
		"diff --git a/../outside.ts b/../outside.ts", "--- a/../outside.ts", "+++ b/../outside.ts",
	].join("\n");
	assert.deepEqual([...patchFilePaths(diff)], ["file with spaces.ts", "café.ts"]);
});

await test("link staged findings from a subdirectory only when checkout matches", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-review-links-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "src");
	mkdirSync(cwd);
	git(root, "init", "-q");
	git(root, "config", "diff.relative", "true");
	const paths = ["src/with spaces.ts", "src/mixed.ts", "src/assumed.ts", "src/deleted.ts", "at-root.ts", "src/linked.ts"];
	for (const path of paths) writeFileSync(join(root, path), "base\n");
	git(root, "add", "--", ...paths);
	git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Baseline");
	for (const path of paths) writeFileSync(join(root, path), "staged\n");
	rmSync(join(root, "src/deleted.ts"));
	git(root, "add", "--", ...paths);
	writeFileSync(join(root, "src/mixed.ts"), "unstaged\n");
	git(root, "update-index", "--assume-unchanged", "--", "src/assumed.ts");
	writeFileSync(join(root, "src/assumed.ts"), "unstaged but ignored by git diff\n");
	rmSync(join(root, "src/linked.ts"));
	symlinkSync(join(root, "at-root.ts"), join(root, "src/linked.ts"));

	const patchFlags = ["--no-relative", "--src-prefix=a/", "--dst-prefix=b/"];
	const staged = git(cwd, "diff", ...patchFlags, "--cached");
	const metadata = await captureLocalReviewLinks(pi, cwd, staged, "staged");
	assert.ok(metadata);
	const resolve = localCitationResolver(metadata);
	const spacedUrl = pathToFileURL(join(root, "src/with spaces.ts")).href;
	assert.equal(resolve("src/with spaces.ts:1"), spacedUrl);
	assert.equal(resolve("at-root.ts:1"), pathToFileURL(join(root, "at-root.ts")).href);
	assert.equal(resolve("src/mixed.ts:1"), undefined);
	assert.equal(resolve("src/assumed.ts:1"), undefined);
	assert.equal(resolve("src/deleted.ts:1"), undefined);
	assert.equal(resolve("src/linked.ts:1"), undefined);
	assert.equal(resolve("with spaces.ts:1"), undefined);
	assert.equal(resolve("../at-root.ts:1"), undefined);

	const unstaged = git(cwd, "diff", ...patchFlags);
	const worktree = localCitationResolver(await captureLocalReviewLinks(pi, cwd, unstaged, "worktree"));
	assert.equal(worktree("src/mixed.ts:1"), pathToFileURL(join(root, "src/mixed.ts")).href);
	assert.equal(worktree("src/linked.ts:1"), undefined);

	const reopened = localCitationResolver(JSON.parse(JSON.stringify(metadata)));
	assert.equal(reopened("src/with spaces.ts:1"), spacedUrl);
	writeFileSync(join(root, "src/with spaces.ts"), "changed since review\n");
	assert.equal(reopened("src/with spaces.ts:1"), undefined);
	rmSync(join(root, "at-root.ts"));
	assert.equal(reopened("at-root.ts:1"), undefined);
});

await test("PR headings link to the pull request, not a file in the checkout", () => {
	const source = { kind: "pr", repo: "owner/repo", number: 123 } as const;
	assert.equal(reviewHeadingUrl(source), "https://github.com/owner/repo/pull/123");
	assert.equal(reviewHeadingUrl({ ...source, repo: "owner/.." }), undefined);
	assert.equal(localCitationResolver(source)("src/file.ts:1"), undefined);
	assert.equal(localCitationResolver()("src/file.ts:1"), undefined);
});
