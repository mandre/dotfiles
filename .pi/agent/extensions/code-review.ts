/**
 * Code Review Extension
 *
 * Provides /review and /review-diff commands plus a code_review tool.
 *
 * Usage:
 *   /review                          — deep review of current branch changes (sub-agent)
 *   /review staged                   — deep review of staged changes
 *   /review unstaged                 — deep review of unstaged changes
 *   /review all                      — deep review of all local changes
 *   /review HEAD~3..HEAD             — deep review of a commit range
 *   /review src/utils.ts             — deep review of changes in a specific file
 *   /review https://github.com/owner/repo/pull/123
 *                                    — deep PR review in isolated sub-agent with
 *                                      code exploration tools and project context
 *
 *   /review-diff                     — quick review of staged changes (falls back to unstaged)
 *   /review-diff staged|unstaged|all — quick review of specified changes
 *   /review-diff HEAD~3..HEAD        — quick review of a commit range
 *   /review-diff src/utils.ts        — quick review of changes in a specific file
 *   /review-diff <PR URL>            — quick review of PR diff (single-call)
 *
 * Both commands accept the same arguments. /review runs a deep multi-turn
 * sub-agent review with codebase exploration. /review-diff runs a fast
 * single-call LLM review.
 *
 * The code_review tool lets the LLM proactively review changes when asked.
 *
 * Tool isolation: the /review deep sub-agent is spawned as a separate `pi
 * --no-session` process with `--tools` restricted to `pr-reviewer.md`'s
 * frontmatter (read, grep, find, ls, git_diff, git_show, git_log, git_blame
 * — no bash, no edit, no write). It also loads a small generated guard
 * extension (GUARD_EXTENSION_SOURCE below, via `--extension`) that registers
 * those four read-only git_* tools and gates every call by name as
 * defense in depth on top of the --tools allowlist. The git_* tools build a
 * fixed argv from structured parameters and call `pi.exec()` (execFile-
 * style, no shell), so there's no shell string for the model to inject into,
 * and flag-style parameter values are rejected outright. This is a workflow
 * guard, not an OS sandbox: trusted extensions and git configuration still
 * execute with the process's permissions.
 *
 * Deliberately not combined with --no-extensions: this would also disable
 * any pi package the user relies on for model access (e.g. a custom
 * provider installed via `packages` in settings.json), silently breaking
 * the sub-agent. Other auto-discovered extensions still load alongside the
 * guard, but see plan-mode/index.ts — it (and any well-behaved extension)
 * should stay inert for non-interactive runs (`ctx.mode !== "tui"`).
 *
 * Requires: git (always), gh CLI (for PR reviews)
 *
 * Installation:
 *   Copy to ~/.pi/agent/extensions/code-review.ts
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { captureLocalReviewLinks, localCitationResolver, reviewHeadingUrl, type ReviewLinkSource } from "./code-review/links.js";
import { bindChildCancellation, boundedOutput, REVIEW_TOOLS } from "./code-review/support.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { Model, Usage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DynamicBorder, getAgentDir, getMarkdownTheme, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Container, getCapabilities, hyperlink, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Match GitHub PR URLs like https://github.com/owner/repo/pull/123 */
const PR_URL_RE =
	/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/;

function parsePrUrl(url: string): { repo: string; number: number } | undefined {
	const m = url.match(PR_URL_RE);
	if (!m) return undefined;
	return { repo: m[1], number: Number(m[2]) };
}

/** Fetch the diff for a GitHub PR using the gh CLI. */
async function getPrDiff(
	pi: ExtensionAPI,
	repo: string,
	prNumber: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; diff: string; title: string } | { ok: false; error: string }> {
	// Get PR title for display
	const infoResult = await pi.exec(
		"gh",
		["pr", "view", String(prNumber), "--repo", repo, "--json", "title", "--jq", ".title"],
		{ cwd, timeout: 15_000, signal },
	);
	const title = infoResult.code === 0 ? infoResult.stdout.trim() : `PR #${prNumber}`;

	// Get the diff
	const result = await pi.exec(
		"gh",
		["pr", "diff", String(prNumber), "--repo", repo],
		{ cwd, timeout: 30_000, signal },
	);

	if (result.code !== 0) {
		const detail = result.stderr.trim() || `exit code ${result.code}`;
		return { ok: false, error: `Failed to fetch PR diff: ${detail}` };
	}

	if (!result.stdout.trim()) {
		return { ok: false, error: "PR has no changes" };
	}

	return { ok: true, diff: result.stdout, title };
}

/** Structured metadata for a GitHub PR. */
interface PrMetadata {
	title: string;
	body: string;
	author: string;
	baseRefName: string;
	labels: string[];
	files: string[];
}

/** Fetch structured metadata for a GitHub PR using the gh CLI. */
async function getPrMetadata(
	pi: ExtensionAPI,
	repo: string,
	prNumber: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; metadata: PrMetadata } | { ok: false; error: string }> {
	const result = await pi.exec(
		"gh",
		[
			"pr", "view", String(prNumber),
			"--repo", repo,
			"--json", "title,body,author,baseRefName,labels,files",
		],
		{ cwd, timeout: 15_000, signal },
	);

	if (result.code !== 0) {
		const detail = result.stderr.trim() || `exit code ${result.code}`;
		return { ok: false, error: `Failed to fetch PR metadata: ${detail}` };
	}

	try {
		const data = JSON.parse(result.stdout);
		return {
			ok: true,
			metadata: {
				title: data.title ?? `PR #${prNumber}`,
				body: data.body ?? "",
				author: data.author?.login ?? "unknown",
				baseRefName: data.baseRefName ?? "main",
				labels: (data.labels ?? []).map((l: { name: string }) => l.name),
				files: (data.files ?? []).map((f: { path: string }) => f.path),
			},
		};
	} catch {
		return { ok: false, error: "Failed to parse PR metadata" };
	}
}

/** Detect the default branch of the repository (main, master, etc.). */
async function getDefaultBranch(
	pi: ExtensionAPI,
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	// Try symbolic-ref first (works when origin is configured)
	const symRef = await pi.exec(
		"git", ["symbolic-ref", "refs/remotes/origin/HEAD", "--short"],
		{ cwd, timeout: 5_000, signal },
	);
	if (symRef.code === 0 && symRef.stdout.trim()) {
		// Returns e.g. "origin/main" — strip the remote prefix
		const ref = symRef.stdout.trim();
		return ref.replace(/^origin\//, "");
	}

	// Fall back: check if main or master exists
	for (const candidate of ["main", "master"]) {
		const check = await pi.exec(
			"git", ["rev-parse", "--verify", `refs/heads/${candidate}`],
			{ cwd, timeout: 5_000, signal },
		);
		if (check.code === 0) return candidate;
	}

	return "main"; // last resort default
}

/**
 * Detect the base branch that the current feature branch was forked from.
 *
 * Tries multiple strategies in order of reliability:
 * 1. Check for an existing GitHub PR — its baseRefName is authoritative
 * 2. Check the git reflog for "Created from <parent>"
 * 3. Compute the nearest ancestor among local branches (smallest commit distance)
 * 4. Fall back to the repo's default branch (main/master)
 */
async function detectBaseBranch(
	pi: ExtensionAPI,
	cwd: string,
	currentBranch: string,
	signal?: AbortSignal,
): Promise<string> {
	// Strategy 1: Check for an open PR targeting a base branch
	const prView = await pi.exec(
		"gh", ["pr", "view", currentBranch, "--json", "baseRefName", "--jq", ".baseRefName"],
		{ cwd, timeout: 10_000, signal },
	);
	if (prView.code === 0 && prView.stdout.trim()) {
		const prBase = prView.stdout.trim();
		// Verify the branch exists locally
		const verify = await pi.exec(
			"git", ["rev-parse", "--verify", `refs/heads/${prBase}`],
			{ cwd, timeout: 5_000, signal },
		);
		if (verify.code === 0) return prBase;
	}

	// Strategy 2: Check reflog for branch creation event
	const reflog = await pi.exec(
		"git", ["reflog", "show", currentBranch, "--format=%gs"],
		{ cwd, timeout: 5_000, signal },
	);
	if (reflog.code === 0 && reflog.stdout.trim()) {
		const entries = reflog.stdout.trim().split("\n");
		const last = entries[entries.length - 1];
		// Matches "branch: Created from <name>" (but not commit hashes or HEAD)
		const m = last.match(/^branch: Created from (.+)$/);
		if (m) {
			const parent = m[1];
			// Skip if it looks like a commit hash or HEAD (not a branch name)
			if (!/^[0-9a-f]{7,40}$/.test(parent) && parent !== "HEAD") {
				// Verify the branch still exists
				const verify = await pi.exec(
					"git", ["rev-parse", "--verify", `refs/heads/${parent}`],
					{ cwd, timeout: 5_000, signal },
				);
				if (verify.code === 0) return parent;
			}
		}
	}

	// Strategy 3: Find the nearest ancestor branch by commit distance
	const branchList = await pi.exec(
		"git", ["branch", "--format=%(refname:short)"],
		{ cwd, timeout: 5_000, signal },
	);
	if (branchList.code === 0 && branchList.stdout.trim()) {
		const candidates = branchList.stdout.trim().split("\n")
			.filter((b) => b && b !== currentBranch);

		let bestBranch: string | undefined;
		let bestDistance = Infinity;

		for (const candidate of candidates) {
			const mb = await pi.exec(
				"git", ["merge-base", candidate, "HEAD"],
				{ cwd, timeout: 5_000, signal },
			);
			if (mb.code !== 0) continue;

			const dist = await pi.exec(
				"git", ["rev-list", "--count", `${mb.stdout.trim()}..HEAD`],
				{ cwd, timeout: 5_000, signal },
			);
			if (dist.code !== 0) continue;

			const count = Number(dist.stdout.trim());
			if (count > 0 && count < bestDistance) {
				bestDistance = count;
				bestBranch = candidate;
			}
		}

		if (bestBranch) return bestBranch;
	}

	// Strategy 4: Fall back to the repo default branch
	return getDefaultBranch(pi, cwd, signal);
}

const REVIEW_PATCH_PATH_FLAGS = ["--no-relative", "--src-prefix=a/", "--dst-prefix=b/"];

/** Get the diff of the current branch relative to its base branch.
 *  When baseBranchOverride is given it is used directly; otherwise
 *  detectBaseBranch() determines the most likely parent. */
async function getBranchDiff(
	pi: ExtensionAPI,
	cwd: string,
	signal?: AbortSignal,
	baseBranchOverride?: string,
): Promise<{ ok: true; diff: string; branch: string; baseBranch: string; mergeBase: string } | { ok: false; error: string }> {
	// Get current branch name
	const branchResult = await pi.exec(
		"git", ["rev-parse", "--abbrev-ref", "HEAD"],
		{ cwd, timeout: 5_000, signal },
	);
	if (branchResult.code !== 0) {
		return { ok: false, error: "Failed to determine current branch" };
	}
	const branch = branchResult.stdout.trim();

	const baseBranch = baseBranchOverride ?? await detectBaseBranch(pi, cwd, branch, signal);

	if (branch === baseBranch) {
		return { ok: false, error: `Already on ${baseBranch} — use /review-diff for local changes` };
	}

	// Find merge-base
	const mbResult = await pi.exec(
		"git", ["merge-base", baseBranch, "HEAD"],
		{ cwd, timeout: 5_000, signal },
	);
	if (mbResult.code !== 0) {
		return { ok: false, error: `Failed to find merge-base between ${baseBranch} and HEAD` };
	}
	const mergeBase = mbResult.stdout.trim();

	// Get the diff — compare merge-base against the working tree (not HEAD)
	// so that staged and unstaged changes are included alongside commits.
	const diffResult = await pi.exec(
		"git", ["diff", ...REVIEW_PATCH_PATH_FLAGS, mergeBase],
		{ cwd, timeout: 30_000, signal },
	);
	if (diffResult.code !== 0) {
		const detail = diffResult.stderr.trim() || `exit code ${diffResult.code}`;
		return { ok: false, error: `git diff failed: ${detail}` };
	}
	if (!diffResult.stdout.trim()) {
		return { ok: false, error: `No changes on ${branch} relative to ${baseBranch} (committed, staged, or unstaged)` };
	}

	return { ok: true, diff: diffResult.stdout, branch, baseBranch, mergeBase };
}

/** Structured metadata for the current branch. */
interface BranchMetadata {
	branch: string;
	baseBranch: string;
	mergeBase: string;
	files: string[];
	commitLog: string;
	commitCount: number;
}

/** Fetch structured metadata for the current branch vs the default branch. */
async function getBranchMetadata(
	pi: ExtensionAPI,
	branch: string,
	baseBranch: string,
	mergeBase: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; metadata: BranchMetadata } | { ok: false; error: string }> {
	// Get changed file list — use mergeBase (not mergeBase..HEAD) to match
	// getBranchDiff() which compares merge-base against the working tree,
	// including staged and unstaged changes alongside commits.
	const filesResult = await pi.exec(
		"git", ["diff", "--name-only", mergeBase],
		{ cwd, timeout: 10_000, signal },
	);
	const files = filesResult.code === 0
		? filesResult.stdout.trim().split("\n").filter(Boolean)
		: [];

	// Get commit log
	const logResult = await pi.exec(
		"git", ["log", "--oneline", `${mergeBase}..HEAD`],
		{ cwd, timeout: 10_000, signal },
	);
	const commitLog = logResult.code === 0 ? logResult.stdout.trim() : "";
	const commitCount = commitLog ? commitLog.split("\n").length : 0;

	return {
		ok: true,
		metadata: { branch, baseBranch, mergeBase, files, commitLog, commitCount },
	};
}

/** Build the contextual review prompt for the sub-agent (branch review). */
function buildBranchReviewPrompt(
	metadata: BranchMetadata,
	diff: string,
	stats: { files: number; additions: number; deletions: number },
): string {
	const lines: string[] = [];

	lines.push("Review the changes on this branch in detail.");
	lines.push("The diff includes committed, staged, and unstaged changes relative to the base branch.");
	lines.push("");

	lines.push("## Branch Info");
	lines.push(`- **Branch:** ${metadata.branch}`);
	lines.push(`- **Base branch:** ${metadata.baseBranch}`);
	lines.push(`- **Merge base:** \`${metadata.mergeBase.slice(0, 10)}\``);
	lines.push(`- **Commits:** ${metadata.commitCount}`);
	lines.push(`- **Files changed:** ${stats.files} (+${stats.additions}/-${stats.deletions})`);
	lines.push("");

	if (metadata.commitLog) {
		lines.push("## Commit Log");
		lines.push("```");
		lines.push(metadata.commitLog);
		lines.push("```");
		lines.push("");
	}

	lines.push("## Changed Files");
	for (const f of metadata.files) {
		lines.push(`- \`${f}\``);
	}
	lines.push("");

	const diffBytes = Buffer.byteLength(diff, "utf8");
	if (diffBytes <= PR_REVIEW_MAX_DIFF_BYTES) {
		lines.push("<diff>");
		lines.push(diff);
		lines.push("</diff>");
	} else {
		const result = smartTruncateDiff(diff, PR_REVIEW_MAX_DIFF_BYTES);

		if (result.skippedPaths.length > 0) {
			lines.push("## Files NOT Included in Diff (must use tools to review)");
			for (const p of result.skippedPaths) {
				lines.push(`- \`${p}\``);
			}
			lines.push("");
		}

		lines.push(
			`> **Diff truncated**: The full diff is ${Math.round(diffBytes / 1024)}KB. ` +
			`${result.includedCount} of ${result.totalCount} files are shown below ` +
			`(generated files like zz_generated.* are deprioritized). ` +
			`Use \`git diff ${metadata.mergeBase.slice(0, 10)} -- <file>\` to view unseen files.`,
		);
		lines.push(">");
		lines.push("> ⚠️ **Do NOT comment on files whose diff you have not seen.** Use tools to read unseen diffs, or explicitly skip them.");
		lines.push("");
		lines.push("<diff>");
		lines.push(result.diff);
		lines.push("</diff>");
	}

	return lines.join("\n");
}

/** Build the contextual review prompt for the sub-agent (local diff review). */
function buildLocalDeepReviewPrompt(
	diff: string,
	stats: { files: number; additions: number; deletions: number },
	heading: string,
): string {
	const lines: string[] = [];

	lines.push("Review the following local changes in detail.");
	lines.push("");

	lines.push("## Change Info");
	lines.push(`- **Scope:** ${heading}`);
	lines.push(`- **Files changed:** ${stats.files} (+${stats.additions}/-${stats.deletions})`);
	lines.push("");

	// Extract file list from the full diff before any truncation
	const allPaths = [...diff.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map(m => m[1]);

	const diffBytes = Buffer.byteLength(diff, "utf8");
	if (diffBytes <= PR_REVIEW_MAX_DIFF_BYTES) {
		if (allPaths.length > 0) {
			lines.push("## Changed Files");
			for (const f of allPaths) {
				lines.push(`- \`${f}\``);
			}
			lines.push("");
		}
		lines.push("<diff>");
		lines.push(diff);
		lines.push("</diff>");
	} else {
		const result = smartTruncateDiff(diff, PR_REVIEW_MAX_DIFF_BYTES);

		lines.push("## Changed Files");
		for (const f of allPaths) {
			lines.push(`- \`${f}\``);
		}
		lines.push("");

		if (result.skippedPaths.length > 0) {
			lines.push("## Files NOT Included in Diff (must use tools to review)");
			for (const p of result.skippedPaths) {
				lines.push(`- \`${p}\``);
			}
			lines.push("");
		}

		lines.push(
			`> **Diff truncated**: The full diff is ${Math.round(diffBytes / 1024)}KB. ` +
			`${result.includedCount} of ${result.totalCount} files are shown below ` +
			`(generated files like zz_generated.* are deprioritized). ` +
			`Use \`git diff\` variants to view unseen files.`,
		);
		lines.push(">");
		lines.push("> ⚠️ **Do NOT comment on files whose diff you have not seen.** Use tools to read unseen diffs, or explicitly skip them.");
		lines.push("");
		lines.push("<diff>");
		lines.push(result.diff);
		lines.push("</diff>");
	}

	return lines.join("\n");
}

/** Get a local git diff based on scope and optional path filter. */
async function getLocalDiff(
	pi: ExtensionAPI,
	scope: "staged" | "unstaged" | "all",
	path: string | undefined,
	cwd: string,
	signal?: AbortSignal,
	rootRelativePaths = false,
): Promise<{ ok: true; diff: string } | { ok: false; error: string }> {
	const args = ["diff", ...(rootRelativePaths ? REVIEW_PATCH_PATH_FLAGS : [])];

	if (scope === "staged") {
		args.push("--cached");
	} else if (scope === "all") {
		// Show both staged and unstaged
		args.push("HEAD");
	}
	// "unstaged" is just `git diff` with no extra flags

	if (path) {
		args.push("--", path);
	}

	const result = await pi.exec("git", args, { cwd, timeout: 15_000, signal });
	if (result.code !== 0) {
		const detail = result.stderr.trim() || `exit code ${result.code}`;
		return { ok: false, error: `git diff failed: ${detail}` };
	}

	return { ok: true, diff: result.stdout };
}

/** Get a diff for a commit range like HEAD~3..HEAD */
async function getRangeDiff(
	pi: ExtensionAPI,
	range: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; diff: string } | { ok: false; error: string }> {
	const result = await pi.exec("git", ["diff", range], { cwd, timeout: 15_000, signal });
	if (result.code !== 0) {
		const detail = result.stderr.trim() || `exit code ${result.code}`;
		return { ok: false, error: `git diff failed: ${detail}` };
	}

	return { ok: true, diff: result.stdout };
}

/** Build the code review prompt. */
function buildReviewPrompt(diff: string, focus?: string, prTitle?: string): string {
	const lines: string[] = [];

	lines.push("Review this diff for correctness, security, performance, consistency, and readability.");
	lines.push("");

	if (prTitle) {
		lines.push(`PR Title: ${prTitle}`);
		lines.push("");
	}

	lines.push("Evidence: This is a diff-only review with no repository exploration tools. Use only the supplied changes and context lines; do not invent file contents or claim repository-wide checks. Disclose missing evidence and skipped files.");
	lines.push("Consistency: Even for small diffs, compare changed public interfaces (API fields, annotations, configuration keys, CLI flags, defaults, behavior), internal naming, implementation patterns, error handling, and test conventions with visible precedents. Cite concrete existing precedents with file paths and line numbers, explain applicability, and recommend alignment. If none are visible, state that consistency could not be verified.");
	lines.push("Respect established conventions, not personal preferences or mixed patterns; account for intentional deviations, documented reasons, compatibility constraints, and existing public contracts.");
	lines.push("Label mismatches [Consistency], separately from correctness origins. Public-interface mismatches can warrant warnings for discoverability and future compatibility costs; minor internal differences belong under suggestions. A naming mismatch is not a functional regression or merge blocker without separate impact evidence or an explicit requirement.");
	lines.push("");
	lines.push("Output: Start with a brief Summary, then actionable findings ordered by impact, with changed file names and line numbers, evidence, impact, and recommendations. Include suggestions and review limitations when relevant; omit empty sections. If no issues are found, say so briefly.");

	if (focus) {
		lines.push("");
		lines.push(`Focus especially on: ${focus}`);
	}

	lines.push("");
	lines.push("<diff>");
	const budgeted = smartTruncateDiff(diff, PR_REVIEW_MAX_DIFF_BYTES);
	lines.push(budgeted.diff);
	if (budgeted.skippedPaths.length) {
		lines.push(`\n[Diff budget exceeded. Not reviewed: ${budgeted.skippedPaths.join(", ")}]`);
	}
	lines.push("</diff>");

	return lines.join("\n");
}

/** Maximum diff size (bytes) to include inline in the /pr-review prompt. */
const PR_REVIEW_MAX_DIFF_BYTES = 120_000;

/** Build the contextual review prompt for the sub-agent. */
function buildPrReviewPrompt(
	metadata: PrMetadata,
	diff: string,
	stats: { files: number; additions: number; deletions: number },
	repo: string,
	prNumber: number,
	prRef?: string,
): string {
	const lines: string[] = [];

	lines.push("Review this pull request in detail.");
	lines.push("");

	lines.push("## PR Info");
	lines.push(`- **PR:** ${repo}#${prNumber}`);
	lines.push(`- **Title:** ${metadata.title}`);
	lines.push(`- **Author:** ${metadata.author}`);
	lines.push(`- **Base branch:** ${metadata.baseRefName}`);
	lines.push(`- **Files changed:** ${stats.files} (+${stats.additions}/-${stats.deletions})`);
	if (metadata.labels.length > 0) {
		lines.push(`- **Labels:** ${metadata.labels.join(", ")}`);
	}
	lines.push("");

	if (metadata.body.trim()) {
		lines.push("## PR Description");
		lines.push(metadata.body.trim());
		lines.push("");
	}

	lines.push("## Changed Files");
	for (const f of metadata.files) {
		lines.push(`- \`${f}\``);
	}
	lines.push("");

	const diffBytes = Buffer.byteLength(diff, "utf8");
	if (diffBytes <= PR_REVIEW_MAX_DIFF_BYTES) {
		lines.push("<diff>");
		lines.push(diff);
		lines.push("</diff>");
	} else {
		const result = smartTruncateDiff(diff, PR_REVIEW_MAX_DIFF_BYTES);

		if (result.skippedPaths.length > 0) {
			lines.push("## Files NOT Included in Diff (must use tools to review)");
			for (const p of result.skippedPaths) {
				lines.push(`- \`${p}\``);
			}
			lines.push("");
		}

		const exploreCmd = prRef
			? `Use \`git diff ${metadata.baseRefName}...${prRef} -- <file>\` or \`git show ${prRef}:<file>\` to view unseen files.`
			: "The PR ref could not be fetched locally. Shell and GitHub CLI access are unavailable. Explicitly skip unseen diffs; do not substitute working-tree contents for the PR version.";

		lines.push(
			`> **Diff truncated**: The full diff is ${Math.round(diffBytes / 1024)}KB (${stats.files} files). ` +
			`${result.includedCount} of ${result.totalCount} files are shown below ` +
			`(generated files like zz_generated.* are deprioritized). ` +
			exploreCmd,
		);
		lines.push(">");
		lines.push("> ⚠️ **Do NOT comment on files whose diff you have not seen.** Use tools to read unseen diffs, or explicitly skip them.");
		lines.push("");
		lines.push("<diff>");
		lines.push(result.diff);
		lines.push("</diff>");
	}

	return lines.join("\n");
}

type ReviewModel = { provider: string; model: string };

type QuickReviewResult =
	| { ok: true; review: string; usage: Usage; model: ReviewModel }
	| { ok: false; error: string; usage?: never; model?: never }
	| { ok: false; error: string; usage: Usage; model: ReviewModel };

/** Call the LLM to perform the review. */
export async function performReview(
	pi: ExtensionAPI,
	diff: string,
	focus: string | undefined,
	prTitle: string | undefined,
	ctx: ExtensionContext,
	signal?: AbortSignal,
): Promise<QuickReviewResult> {
	const model = ctx.model;
	if (!model) {
		return { ok: false, error: "No active model available in current session for code review" };
	}

	const prompt = buildReviewPrompt(diff, focus, prTitle);

	const response = await ctx.modelRegistry.streamSimple(
		model,
		{
			messages: [
				{
					role: "user" as const,
					content: [{ type: "text" as const, text: prompt }],
					timestamp: Date.now(),
				},
			],
		},
		{
			reasoning: "high",
			signal,
		},
	).result();

	const accounting = {
		usage: response.usage,
		model: { provider: response.provider, model: response.responseModel ?? response.model },
	};
	if (signal?.aborted || response.stopReason !== "stop") {
		return { ok: false, error: response.errorMessage || `Review ${signal?.aborted ? "aborted" : response.stopReason}`, ...accounting };
	}
	const review = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");

	if (!review.trim()) {
		return { ok: false, error: "Model returned an empty review", ...accounting };
	}

	return { ok: true, review, ...accounting };
}



/** Count files and lines in a diff. */
function diffStats(diff: string): { files: number; additions: number; deletions: number } {
	let files = 0;
	let additions = 0;
	let deletions = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git")) files++;
		else if (line.startsWith("+") && !line.startsWith("+++")) additions++;
		else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
	}
	return { files, additions, deletions };
}

/** Split a unified diff into per-file sections. */
function splitDiffByFile(diff: string): Array<{ path: string; content: string }> {
	const sections: Array<{ path: string; content: string }> = [];
	const re = /^diff --git a\/.+? b\/(.+)$/gm;
	const starts: Array<{ pos: number; path: string }> = [];
	let m: RegExpExecArray | null;
	while ((m = re.exec(diff)) !== null) {
		starts.push({ pos: m.index, path: m[1] });
	}
	for (let i = 0; i < starts.length; i++) {
		const end = i + 1 < starts.length ? starts[i + 1].pos : diff.length;
		sections.push({ path: starts[i].path, content: diff.slice(starts[i].pos, end) });
	}
	return sections;
}

/** Patterns for generated/low-value files that should be deprioritized in truncated diffs. */
const GENERATED_FILE_PATTERNS = [
	/(?:^|\/)zz_generated[._]/,
	/(?:^|\/)vendor\//,
	/(?:^|\/)node_modules\//,
	/\.pb\.go$/,
	/(?:^|\/)package-lock\.json$/,
	/(?:^|\/)yarn\.lock$/,
	/(?:^|\/)pnpm-lock\.yaml$/,
	/(?:^|\/)go\.sum$/,
	/\/applyconfiguration\/internal\//,
	/\/fake\/fake_/,
];

function isGeneratedFile(filePath: string): boolean {
	return GENERATED_FILE_PATTERNS.some((p) => p.test(filePath));
}

/**
 * Smart diff truncation: prioritize hand-written source files over generated
 * code. Includes whole files (never truncates mid-file) up to the byte budget,
 * with source files included before generated ones.
 */
function smartTruncateDiff(
	diff: string,
	maxBytes: number,
): { diff: string; includedCount: number; totalCount: number; skippedPaths: string[] } {
	const totalBytes = Buffer.byteLength(diff, "utf8");
	const sections = splitDiffByFile(diff);
	const totalCount = sections.length;

	if (totalBytes <= maxBytes) {
		return { diff, includedCount: totalCount, totalCount, skippedPaths: [] };
	}
	if (sections.length === 0) {
		return { diff: "", includedCount: 0, totalCount: 1, skippedPaths: ["(unparsed diff)"] };
	}

	const source: typeof sections = [];
	const generated: typeof sections = [];
	for (const s of sections) {
		(isGeneratedFile(s.path) ? generated : source).push(s);
	}

	// Sort smaller files first within each group to maximize the number
	// of files included within the byte budget.
	const bySize = (a: typeof sections[0], b: typeof sections[0]) =>
		Buffer.byteLength(a.content, "utf8") - Buffer.byteLength(b.content, "utf8");
	source.sort(bySize);
	generated.sort(bySize);

	const parts: string[] = [];
	const skippedPaths: string[] = [];
	let bytes = 0;

	for (const section of [...source, ...generated]) {
		const sectionBytes = Buffer.byteLength(section.content, "utf8");
		if (bytes + sectionBytes > maxBytes) {
			skippedPaths.push(section.path);
		} else {
			parts.push(section.content);
			bytes += sectionBytes;
		}
	}

	return { diff: parts.join(""), includedCount: parts.length, totalCount, skippedPaths };
}

/** Ensure the PR ref exists locally for sub-agent exploration. Returns the ref name or undefined. */
export async function ensurePrRef(
	pi: ExtensionAPI,
	repo: string,
	prNumber: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const identity = await pi.exec("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { cwd, timeout: 15_000, signal });
	if (identity.code !== 0 || identity.stdout.trim().toLowerCase() !== repo.toLowerCase()) {
		throw new Error(`Deep review requires a checkout of ${repo}. Use /review-diff for a remote diff-only review.`);
	}
	const ref = `refs/pi/reviews/${repo}/${prNumber}/head`;

	// Refresh from the URL's repository, never from an unrelated origin.
	const fetchResult = await pi.exec(
		"git", ["fetch", "--no-tags", `https://github.com/${repo}.git`, `+refs/pull/${prNumber}/head:${ref}`],
		{ cwd, timeout: 30_000, signal },
	);
	if (fetchResult.code === 0) return ref;

	return undefined;
}

/** Maximum diff excerpt size to include in review context for follow-up discussion. */
const DIFF_EXCERPT_MAX_LINES = 200;
const DIFF_EXCERPT_MAX_BYTES = 8_000;

/** Truncate a diff to a reasonable excerpt for inclusion in conversation context. */
function truncateDiff(diff: string): string {
	const lines = diff.split("\n");
	if (lines.length <= DIFF_EXCERPT_MAX_LINES && Buffer.byteLength(diff, "utf8") <= DIFF_EXCERPT_MAX_BYTES) {
		return diff;
	}

	const selected: string[] = [];
	let bytes = 0;
	for (const line of lines) {
		if (selected.length >= DIFF_EXCERPT_MAX_LINES) break;
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (bytes + lineBytes > DIFF_EXCERPT_MAX_BYTES && selected.length > 0) break;
		selected.push(line);
		bytes += lineBytes;
	}

	const remaining = lines.length - selected.length;
	if (remaining > 0) {
		selected.push(`\n… (${remaining} more lines truncated)`);
	}
	return selected.join("\n");
}

/** Build enriched review content with context for follow-up discussion.
 *  The full content goes into `content` (visible to LLM), while the raw
 *  review text is stored separately in `details.review` for TUI display. */
function buildReviewContent(
	review: string,
	heading: string,
	stats: { files: number; additions: number; deletions: number },
	diff: string,
	prMetadata?: {
		repo: string;
		prNumber: number;
		metadata: PrMetadata;
	},
): string {
	const parts: string[] = [];

	parts.push(`## ${heading}`);
	parts.push(`${stats.files} file(s) changed, +${stats.additions}/-${stats.deletions} lines`);
	parts.push("");

	if (prMetadata) {
		const { repo, prNumber, metadata } = prMetadata;
		parts.push(`- **PR:** ${repo}#${prNumber}`);
		parts.push(`- **Author:** ${metadata.author}`);
		parts.push(`- **Base branch:** ${metadata.baseRefName}`);
		if (metadata.labels.length > 0) {
			parts.push(`- **Labels:** ${metadata.labels.join(", ")}`);
		}
		parts.push("");
		parts.push("**Changed files:**");
		for (const f of metadata.files) {
			parts.push(`- \`${f}\``);
		}
		parts.push("");
	}

	parts.push(review);
	parts.push("");
	parts.push("---");
	parts.push("### Reviewed Diff");
	parts.push("<diff>");
	parts.push(truncateDiff(diff));
	parts.push("</diff>");

	return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Sub-agent infrastructure for /pr-review
// ---------------------------------------------------------------------------

function elapsedSuffix(durationMs: unknown): string {
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
	const elapsed = durationMs < 1000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1000).toFixed(1)} s`;
	return ` · ${elapsed}`;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	allCostsReported: boolean;
	contextTokens: number;
	turns: number;
}

interface SubagentResult {
	ok: boolean;
	review: string;
	usage: SubagentUsage;
	model?: ReviewModel;
	error?: string;
}

interface AgentDef {
	model?: string;
	tools?: string[];
	systemPrompt: string;
}

function loadPrReviewerAgent(): AgentDef {
	const agentPath = path.join(getAgentDir(), "agents", "pr-reviewer.md");
	const content = fs.readFileSync(agentPath, "utf-8");
	const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
	const tools = frontmatter.tools
		?.split(",")
		.map((t: string) => t.trim())
		.filter(Boolean);
	return {
		model: frontmatter.model,
		tools: tools && tools.length > 0 ? tools : undefined,
		systemPrompt: body,
	};
}

interface ProgressEvent {
	status: string;
	activity?: string;
}

/**
 * Guard extension loaded into the review sub-agent's own `pi` process via
 * `--extension <tmpfile>`. Provider extensions still load; built-in MCP is
 * disabled with `--no-mcp`. The tool allowlist selects read-only inspection
 * tools, and the hook gates direct and nested calls against the same allowlist.
 *
 * Read-only restrictions:
 * - Unknown tools are blocked regardless of exposure or activation.
 * - Trusted extensions still run with OS permissions. This is not a sandbox.
 * - The only way to inspect git state is through git_diff/git_show/git_log/
 *   git_blame below, each of which builds a fixed git argv itself from
 *   structured parameters and calls `pi.exec()` (execFile-style, no shell),
 *   so there is no shell string for the model to inject into. Path/ref
 *   parameters are rejected outright if they start with "-", closing off
 *   flag injection too, and path arguments are always passed after a
 *   literal `--` separator.
 */
export const GUARD_EXTENSION_SOURCE = `
import { boundedOutput } from ${JSON.stringify(path.join(path.dirname(fileURLToPath(import.meta.url)), "code-review/support.ts"))};
import { Type } from "typebox";

function assertNotFlag(value, field) {
	if (value !== undefined && value.startsWith("-")) {
		throw new Error(\`Invalid \${field}: must not start with "-"\`);
	}
}

export default function guardExtension(pi) {
	const allowed = new Set(${JSON.stringify(REVIEW_TOOLS)});
	pi.on("tool_call", async (event) => {
		if (!allowed.has(event.toolName)) {
			return {
				block: true,
				reason: "This review sub-agent is read-only. File edits and shell access are never permitted here.",
			};
		}
	});

	pi.registerTool({
		name: "git_diff",
		label: "Git Diff",
		description:
			"Show a read-only git diff between two refs (or the working tree if omitted), " +
			"optionally scoped to a path, optionally as a --stat summary.",
		parameters: Type.Object({
			ref1: Type.Optional(Type.String({ description: "First ref (e.g. a commit, branch, or 'main')" })),
			ref2: Type.Optional(Type.String({ description: "Second ref to diff against ref1" })),
			path: Type.Optional(Type.String({ description: "Limit the diff to this path" })),
			stat: Type.Optional(Type.Boolean({ description: "Show a diffstat summary instead of the full diff" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			assertNotFlag(params.ref1, "ref1");
			assertNotFlag(params.ref2, "ref2");
			assertNotFlag(params.path, "path");

			const args = ["diff", "--no-ext-diff", "--no-textconv"];
			if (params.stat) args.push("--stat");
			if (params.ref1 && params.ref2) args.push(\`\${params.ref1}...\${params.ref2}\`);
			else if (params.ref1) args.push(params.ref1);
			if (params.path) args.push("--", params.path);

			const result = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 30_000, signal });
			if (result.code !== 0) {
				throw new Error(result.stderr.trim() || \`git diff exited with code \${result.code}\`);
			}
			return boundedOutput(result.stdout || "(no differences)");
		},
	});

	pi.registerTool({
		name: "git_show",
		label: "Git Show",
		description: "Show a commit, or a file's contents at a specific ref (ref:path).",
		parameters: Type.Object({
			ref: Type.String({ description: "Commit or ref to show" }),
			path: Type.Optional(Type.String({ description: "File path to show at that ref" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			assertNotFlag(params.ref, "ref");
			assertNotFlag(params.path, "path");

			const target = params.path ? \`\${params.ref}:\${params.path}\` : params.ref;
			const result = await pi.exec("git", ["show", "--no-ext-diff", "--no-textconv", target, "--"], { cwd: ctx.cwd, timeout: 30_000, signal });
			if (result.code !== 0) {
				throw new Error(result.stderr.trim() || \`git show exited with code \${result.code}\`);
			}
			return boundedOutput(result.stdout);
		},
	});

	pi.registerTool({
		name: "git_log",
		label: "Git Log",
		description: "Show read-only commit history, optionally scoped to a path or ref range.",
		parameters: Type.Object({
			range: Type.Optional(Type.String({ description: "Ref range, e.g. main..pull/123/head" })),
			path: Type.Optional(Type.String({ description: "Limit history to this path" })),
			oneline: Type.Optional(Type.Boolean({ description: "Use one line per commit" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			assertNotFlag(params.range, "range");
			assertNotFlag(params.path, "path");

			const args = ["log", "--no-ext-diff", "--no-textconv"];
			if (params.oneline) args.push("--oneline");
			if (params.range) args.push(params.range);
			if (params.path) args.push("--", params.path);

			const result = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 30_000, signal });
			if (result.code !== 0) {
				throw new Error(result.stderr.trim() || \`git log exited with code \${result.code}\`);
			}
			return boundedOutput(result.stdout || "(no commits)");
		},
	});

	pi.registerTool({
		name: "git_blame",
		label: "Git Blame",
		description: "Blame a file at a specific ref.",
		parameters: Type.Object({
			ref: Type.String({ description: "Ref to blame at" }),
			path: Type.String({ description: "File path to blame" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			assertNotFlag(params.ref, "ref");
			assertNotFlag(params.path, "path");

			const result = await pi.exec("git", ["blame", "--no-textconv", params.ref, "--", params.path], {
				cwd: ctx.cwd,
				timeout: 30_000,
				signal,
			});
			if (result.code !== 0) {
				throw new Error(result.stderr.trim() || \`git blame exited with code \${result.code}\`);
			}
			return boundedOutput(result.stdout);
		},
	});
}
`;

export async function runPrReviewSubagent(
	task: string,
	cwd: string,
	signal: AbortSignal | undefined,
	parentModel: Model<any> | undefined,
	onProgress: (event: ProgressEvent) => void,
): Promise<SubagentResult> {
	const agent = loadPrReviewerAgent();

	const piArgs: string[] = ["--mode", "json", "-p", "--no-session", "--no-mcp"];
	
	// Prioritize parent session's current model over the hardcoded agent model
	const modelArg = parentModel ? `${parentModel.provider}/${parentModel.id}` : agent.model;
	if (modelArg) {
		piArgs.push("--model", modelArg);
	}
	const selectedTools = (agent.tools ?? REVIEW_TOOLS).filter((name) => REVIEW_TOOLS.includes(name));
	if (selectedTools.length === 0) throw new Error("Reviewer has no approved inspection tools.");
	piArgs.push("--tools", selectedTools.join(","));

	// Write system prompt and task to temp files to avoid E2BIG when
	// the task (prompt + diff) exceeds Linux's per-argument limit
	// (MAX_ARG_STRLEN = 128 KB).
	if (signal?.aborted) throw new Error("Review aborted");
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-pr-review-"));
	try {
		const promptFile = path.join(tmpDir, "system-prompt.md");
		await fs.promises.writeFile(promptFile, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
		piArgs.push("--append-system-prompt", promptFile);

		const taskFile = path.join(tmpDir, "task.md");
		await fs.promises.writeFile(taskFile, task, { encoding: "utf-8", mode: 0o600 });
		piArgs.push("@" + taskFile);

		// Preserve provider discovery while gating every direct and nested tool call.
		// Loaded extensions remain trusted code with the process's OS permissions.
		const guardFile = path.join(tmpDir, "guard.ts");
		await fs.promises.writeFile(guardFile, GUARD_EXTENSION_SOURCE, { encoding: "utf-8", mode: 0o600 });
		piArgs.push("--extension", guardFile);

		const usage: SubagentUsage = {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
			cost: 0, allCostsReported: true, contextTokens: 0, turns: 0,
		};
		let finalOutput = "";
		let model: ReviewModel | undefined = parentModel && { provider: parentModel.provider, model: parentModel.id };
		let stderr = "";

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(piArgs);
			const proc = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try { event = JSON.parse(line); } catch { return; }

				const statusSummary = () =>
					`${usage.turns} turn${usage.turns !== 1 ? "s" : ""}, ` +
					`↑${formatTokens(usage.input)} ↓${formatTokens(usage.output)}`;

				const addUsage = (u?: Usage) => {
					if (!u) return;
					usage.input += u.input || 0;
					usage.output += u.output || 0;
					usage.cacheRead += u.cacheRead || 0;
					usage.cacheWrite += u.cacheWrite || 0;
					const cost = u.cost?.total || 0;
					usage.cost += cost;
					if (cost && u.cost?.totalFromProvider !== true) usage.allCostsReported = false;
				};
				if (event.type === "compaction_end") addUsage(event.result?.usage);
				if (event.type === "message_end" && event.message) {
					const msg = event.message;
					if (msg.role === "assistant" || msg.role === "toolResult") addUsage(msg.usage);
					if (msg.role === "assistant") {
						usage.turns++;
						usage.contextTokens = msg.usage?.totalTokens || 0;
						if (msg.provider && msg.model) model = { provider: msg.provider, model: msg.responseModel ?? msg.model };

						// Only a complete final answer can finish the review.
						if (msg.stopReason === "stop") {
							finalOutput = (msg.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
						} else {
							finalOutput = "";
						}

						onProgress({ status: statusSummary(), activity: `Turn ${usage.turns} complete` });
					}
				}

				if (event.type === "tool_execution_start") {
					const name = event.toolName ?? "tool";
					const args = event.args ?? {};
					let detail = name;
					if (name === "read" && args.path) {
						detail = `read ${args.path}`;
					} else if (name === "bash" && args.command) {
						const cmd = String(args.command).split("\n")[0];
						detail = `bash ${cmd}`;
					} else if (name === "grep" && args.pattern) {
						detail = `grep ${args.pattern}${args.path ? " " + args.path : ""}`;
					} else if (name === "find" && args.pattern) {
						detail = `find ${args.pattern}`;
					} else if (name === "ls" && args.path) {
						detail = `ls ${args.path}`;
					}
					onProgress({ status: `${name}…`, activity: `▸ ${detail}` });
				}

				if (event.type === "tool_execution_end") {
					const name = event.toolName ?? "tool";
					const icon = event.isError ? "✗" : "✓";
					onProgress({ status: statusSummary(), activity: `${icon} ${name}${elapsedSuffix(event.durationMs)}` });
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const l of lines) processLine(l);
			});

			proc.stderr.on("data", (data) => { stderr = (stderr + data.toString()).slice(-50_000); });
			bindChildCancellation(proc, signal);

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 1);
			});

			proc.on("error", () => resolve(1));

			// The cancellation binding removes its listener and timer on exit.
		});

		if (signal?.aborted) {
			return { ok: false, review: "", usage, model, error: "Review aborted" };
		}

		if (exitCode !== 0) {
			return {
				ok: false, review: "", usage, model,
				error: stderr.trim() || `Sub-agent exited with code ${exitCode}`,
			};
		}

		if (!finalOutput.trim()) {
			return { ok: false, review: "", usage, model, error: "Sub-agent returned no output" };
		}

		return { ok: true, review: finalOutput, usage, model };
	} finally {
		await fs.promises.rm(tmpDir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// Parse command arguments
// ---------------------------------------------------------------------------

type ReviewArgs = {
	mode: "pr";
	repo: string;
	prNumber: number;
} | {
	mode: "branch";
	baseBranch?: string;
} | {
	mode: "range";
	range: string;
} | {
	mode: "local";
	scope: "staged" | "unstaged" | "all";
	path?: string;
};

/**
 * Parse review arguments.
 * @param defaultMode What to return when no arguments are given:
 *   - "branch" for /review (deep review of current branch)
 *   - "staged" for /review-diff (quick review of staged changes)
 */
function parseReviewArgs(raw: string, defaultMode: "branch" | "staged"): ReviewArgs {
	const trimmed = raw.trim();

	// Extract --base <branch> flag if present (implies branch mode)
	let baseBranch: string | undefined;
	let rest = trimmed;
	const baseMatch = rest.match(/--base\s+(\S+)/);
	if (baseMatch) {
		baseBranch = baseMatch[1];
		rest = rest.replace(baseMatch[0], "").trim();
	}

	if (baseBranch) {
		return { mode: "branch", baseBranch };
	}

	if (!rest) {
		return defaultMode === "branch"
			? { mode: "branch" }
			: { mode: "local", scope: "staged" };
	}

	// Check for PR URL
	const pr = parsePrUrl(rest);
	if (pr) return { mode: "pr", repo: pr.repo, prNumber: pr.number };

	// Check for scope keywords
	if (rest === "staged") return { mode: "local", scope: "staged" };
	if (rest === "unstaged") return { mode: "local", scope: "unstaged" };
	if (rest === "all") return { mode: "local", scope: "all" };

	// Check for commit range (contains ..)
	if (rest.includes("..")) return { mode: "range", range: rest };

	// Otherwise treat as a file path
	return { mode: "local", scope: "staged", path: rest };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function codeReviewExtension(pi: ExtensionAPI) {
	let activeReview: { controller: AbortController; done: Promise<void> } | undefined;
	const withReview = (run: (args: string, ctx: ExtensionContext, signal: AbortSignal) => Promise<void>) =>
		async (args: string, ctx: ExtensionContext) => {
			if (activeReview) { ctx.ui.notify("A review is already running. Use /cancel-review first.", "warning"); return; }
			const controller = new AbortController();
			let finish!: () => void;
			const done = new Promise<void>((resolve) => { finish = resolve; });
			activeReview = { controller, done };
			try { await run(args, ctx, controller.signal); }
			catch (error) { if (!controller.signal.aborted) ctx.ui.notify(String(error), "error"); }
			finally { activeReview = undefined; finish(); }
		};
	pi.registerCommand("cancel-review", {
		description: "Cancel the running review",
		handler: async () => { activeReview?.controller.abort(); },
	});
	pi.on("session_shutdown", async () => {
		const review = activeReview;
		review?.controller.abort();
		await review?.done;
	});
	const recordUsage = (note: "review" | "review-diff", model?: ReviewModel, usage?: Usage) => {
		if (model && usage) pi.appendUsage({ kind: "code-review", ...model, usage, note });
	};
	// ------------------------------------------------------------------
	// Message renderer for inline review display
	// ------------------------------------------------------------------
	pi.registerMessageRenderer("code-review", (message, _options, theme) => {
		const details = message.details as {
			heading?: string;
			stats?: { files: number; additions: number; deletions: number };
			review?: string;
			linkSource?: ReviewLinkSource;
		} | undefined;

		const container = new Container();
		const border = new DynamicBorder((s: string) => theme.fg("accent", s));
		const mdTheme = getMarkdownTheme();
		const canLink = getCapabilities().hyperlinks;
		if (canLink && details?.linkSource?.kind === "local") {
			const citationUrl = localCitationResolver(details.linkSource);
			const code = mdTheme.code;
			mdTheme.code = (text) => {
				const url = citationUrl(text);
				return url ? hyperlink(theme.underline(code(text)), url) : code(text);
			};
		}

		container.addChild(border);
		if (details?.heading) {
			const url = canLink ? reviewHeadingUrl(details.linkSource) : undefined;
			const heading = theme.fg("accent", theme.bold(details.heading));
			container.addChild(new Text(url ? hyperlink(theme.underline(heading), url) : heading, 1, 0));
		}
		// Use details.review for display (clean review without diff excerpt),
		// falling back to content for legacy messages.
		const displayContent = details?.review
			?? (typeof message.content === "string" ? message.content : "");
		container.addChild(new Markdown(displayContent, 1, 1, mdTheme));
		container.addChild(border);

		return container;
	});

	// ------------------------------------------------------------------
	// PR autocomplete cache
	// ------------------------------------------------------------------
	let cachedPrs: AutocompleteItem[] = [];

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		cachedPrs = [];
		const result = await pi.exec(
			"gh",
			["pr", "list", "--json", "number,title,url", "--limit", "20"],
			{ cwd: ctx.cwd, timeout: 10_000 },
		);
		if (result.code === 0) {
			try {
				const prs = JSON.parse(result.stdout) as Array<{
					number: number;
					title: string;
					url: string;
				}>;
				cachedPrs = prs.map((pr) => ({
					value: pr.url,
					label: `#${pr.number}`,
					description: pr.title,
				}));
			} catch {
				cachedPrs = [];
			}
		}

		// Register # autocomplete so typing #123 suggests cached PRs
		if (ctx.mode === "tui") {
			ctx.ui.addAutocompleteProvider((current) => ({
				triggerCharacters: ["#"],
				async getSuggestions(lines, line, col, options) {
					const beforeCursor = (lines[line] ?? "").slice(0, col);
					const match = beforeCursor.match(/(?:^|[\s])#(\d*)$/);
					if (!match || cachedPrs.length === 0) {
						return current.getSuggestions(lines, line, col, options);
					}
					const typed = match[1] ?? "";
					const filtered = cachedPrs.filter(
						(pr) => pr.label.startsWith(`#${typed}`) || (pr.description?.includes(typed) ?? false),
					);
					if (filtered.length === 0) {
						return current.getSuggestions(lines, line, col, options);
					}
					return { prefix: `#${typed}`, items: filtered };
				},
				applyCompletion(lines, line, col, item, prefix) {
					return current.applyCompletion(lines, line, col, item, prefix);
				},
				shouldTriggerFileCompletion(lines, line, col) {
					return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
				},
			}));
		}
	});

	// ------------------------------------------------------------------
	// Shared autocomplete for both /review and /review-diff
	// ------------------------------------------------------------------
	const getSharedCompletions = (prefix: string): AutocompleteItem[] | null => {
		const localItems: AutocompleteItem[] = [
			{ value: "staged", label: "staged", description: "Review staged changes" },
			{ value: "unstaged", label: "unstaged", description: "Review unstaged changes" },
			{ value: "all", label: "all", description: "Review all changes (staged + unstaged)" },
		];
		const allItems = [...localItems, ...cachedPrs];
		if (!prefix) return allItems.length > 0 ? allItems : null;
		const filtered = allItems.filter(
			(i) =>
				i.value.startsWith(prefix) ||
				i.value.includes(prefix) ||
				i.label.includes(prefix) ||
				(i.description?.includes(prefix) ?? false),
		);
		return filtered.length > 0 ? filtered : null;
	};

	// ------------------------------------------------------------------
	// Shared diff fetcher — resolves ReviewArgs to a diff + heading
	// ------------------------------------------------------------------
	const fetchDiff = async (
		parsed: ReviewArgs,
		cwd: string,
		signal?: AbortSignal,
	): Promise<{
		ok: true; diff: string; heading: string; prTitle?: string; linkScope?: "staged" | "worktree";
	} | { ok: false; error: string }> => {
		if (parsed.mode === "pr") {
			const result = await getPrDiff(pi, parsed.repo, parsed.prNumber, cwd, signal);
			if (!result.ok) return result;
			return { ok: true, diff: result.diff, heading: `Code Review — ${parsed.repo}#${parsed.prNumber}: ${result.title}`, prTitle: result.title };
		}

		if (parsed.mode === "branch") {
			const result = await getBranchDiff(pi, cwd, signal, parsed.baseBranch);
			if (!result.ok) return result;
			return { ok: true, diff: result.diff, heading: `Code Review — ${result.branch} vs ${result.baseBranch}`, linkScope: "worktree" };
		}

		if (parsed.mode === "range") {
			const result = await getRangeDiff(pi, parsed.range, cwd, signal);
			if (!result.ok) return result;
			return { ok: true, diff: result.diff, heading: `Code Review — ${parsed.range}` };
		}

		// Local diff — try staged first, fall back to unstaged if empty
		let result = await getLocalDiff(pi, parsed.scope, parsed.path, cwd, signal, true);
		if (!result.ok) return result;
		if (!result.diff.trim() && parsed.scope === "staged" && !parsed.path) {
			result = await getLocalDiff(pi, "unstaged", undefined, cwd, signal, true);
			if (!result.ok) return result;
			if (!result.diff.trim()) {
				return { ok: false, error: "No changes to review (nothing staged or unstaged)" };
			}
			return { ok: true, diff: result.diff, heading: "Code Review — unstaged changes", linkScope: "worktree" };
		}
		if (!result.diff.trim()) {
			return { ok: false, error: `No changes to review (${parsed.scope}${parsed.path ? ` in ${parsed.path}` : ""})` };
		}
		return {
			ok: true, diff: result.diff,
			heading: `Code Review — ${parsed.scope} changes${parsed.path ? ` in ${parsed.path}` : ""}`,
			linkScope: parsed.scope === "staged" ? "staged" : "worktree",
		};
	};

	// ------------------------------------------------------------------
	// /review command (deep sub-agent review)
	// ------------------------------------------------------------------
	pi.registerCommand("review", {
		description:
			"Deep code review (/review [--base <branch>] [staged|unstaged|all|<range>|<path>|<PR URL>] — no args = current branch)",
		getArgumentCompletions: getSharedCompletions,
		handler: withReview(async (args, ctx, signal) => {
			const parsed = parseReviewArgs(args ?? "", "branch");

			// Shared sub-agent runner
			const runDeepReview = async (
				task: string,
				heading: string,
				stats: { files: number; additions: number; deletions: number },
				diff: string,
				widgetTitle: string,
				reviewContent: (review: string) => string,
				linkSource?: ReviewLinkSource,
			) => {
				if (signal.aborted) return;
				const activityLog: string[] = [];
				const MAX_LOG_LINES = 8;

				ctx.ui.setStatus("review", "Sub-agent starting… (/cancel-review to abort)");

				try {
					const result = await runPrReviewSubagent(
						task,
						ctx.cwd,
						signal,
						ctx.model,
						({ status, activity }) => {
							ctx.ui.setStatus("review", `Review: ${status}`);
							if (activity) {
								activityLog.push(activity);
								if (activityLog.length > MAX_LOG_LINES) activityLog.shift();
								ctx.ui.setWidget("review", [
									widgetTitle,
									...activityLog,
								]);
							}
						},
					);

					recordUsage("review", result.model, {
						input: result.usage.input, output: result.usage.output,
						cacheRead: result.usage.cacheRead, cacheWrite: result.usage.cacheWrite,
						totalTokens: result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite,
						cost: {
							input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: result.usage.cost,
							totalFromProvider: result.usage.cost !== 0 && result.usage.allCostsReported,
						},
					});
					if (signal.aborted) return;
					if (!result.ok) {
						ctx.ui.notify(result.error ?? "Sub-agent failed", "error");
						return;
					}

					const usageParts: string[] = [];
					if (result.usage.turns) usageParts.push(`${result.usage.turns} turns`);
					if (result.usage.input) usageParts.push(`↑${formatTokens(result.usage.input)}`);
					if (result.usage.output) usageParts.push(`↓${formatTokens(result.usage.output)}`);
					if (result.usage.cost) usageParts.push(`${result.usage.allCostsReported ? "" : "~"}$${result.usage.cost.toFixed(4)}`);
					if (result.model) usageParts.push(`${result.model.provider}/${result.model.model}`);
					const usageSuffix = usageParts.length > 0 ? ` (${usageParts.join(", ")})` : "";

					pi.sendMessage({
						customType: "code-review",
						content: reviewContent(result.review),
						display: true,
						details: { heading, stats, review: result.review, linkSource },
					});

					ctx.ui.notify(`Review complete${usageSuffix}`, "info");
				} finally {
					ctx.ui.setStatus("review", undefined);
					ctx.ui.setWidget("review", undefined);
				}
			};

			// ── PR URL: deep sub-agent review ──
			if (parsed.mode === "pr") {
				const { repo, prNumber } = parsed;
				ctx.ui.notify(`Fetching PR #${prNumber} from ${repo}…`, "info");

				const [metaResult, diffResult, prRef] = await Promise.all([
					getPrMetadata(pi, repo, prNumber, ctx.cwd, signal),
					getPrDiff(pi, repo, prNumber, ctx.cwd, signal),
					ensurePrRef(pi, repo, prNumber, ctx.cwd, signal),
				]);

				if (!metaResult.ok) {
					ctx.ui.notify(metaResult.error, "error");
					return;
				}
				if (!diffResult.ok) {
					ctx.ui.notify(diffResult.error, "error");
					return;
				}

				if (signal.aborted) return;
				const { metadata } = metaResult;
				const stats = diffStats(diffResult.diff);
				const heading = `PR Review — ${repo}#${prNumber}: ${metadata.title}`;

				ctx.ui.notify(
					`Reviewing ${repo}#${prNumber}: ${metadata.title} ` +
					`(${stats.files} files, +${stats.additions}/-${stats.deletions})`,
					"info",
				);

				pi.setSessionName(`Review: ${repo}#${prNumber}`);

				const task = buildPrReviewPrompt(
					metadata, diffResult.diff, stats, repo, prNumber, prRef,
				);

				await runDeepReview(
					task, heading, stats, diffResult.diff,
					`PR Review — ${repo}#${prNumber}`,
					(review) => buildReviewContent(
						review, heading, stats, diffResult.diff,
						{ repo, prNumber, metadata },
					),
					{ kind: "pr", repo, number: prNumber },
				);
				return;
			}

			// ── Branch: deep sub-agent review of current branch ──
			if (parsed.mode === "branch") {
				ctx.ui.notify("Analysing branch changes…", "info");

				const branchDiff = await getBranchDiff(pi, ctx.cwd, signal, parsed.baseBranch);
				if (!branchDiff.ok) {
					ctx.ui.notify(branchDiff.error, "error");
					return;
				}

				const metaResult = await getBranchMetadata(
					pi, branchDiff.branch, branchDiff.baseBranch,
					branchDiff.mergeBase, ctx.cwd, signal,
				);
				if (!metaResult.ok) {
					ctx.ui.notify(metaResult.error, "error");
					return;
				}

				if (signal.aborted) return;
				const { metadata } = metaResult;
				const stats = diffStats(branchDiff.diff);
				const heading = `Branch Review — ${metadata.branch} (${metadata.commitCount} commits)`;

				ctx.ui.notify(
					`Reviewing branch ${metadata.branch} vs ${metadata.baseBranch} ` +
					`(${stats.files} files, +${stats.additions}/-${stats.deletions})`,
					"info",
				);

				const task = buildBranchReviewPrompt(metadata, branchDiff.diff, stats);

				await runDeepReview(
					task, heading, stats, branchDiff.diff,
					`Branch Review — ${metadata.branch}`,
					(review) => buildReviewContent(review, heading, stats, branchDiff.diff),
					await captureLocalReviewLinks(pi, ctx.cwd, branchDiff.diff, "worktree", signal),
				);
				return;
			}

			// ── Local / range: deep sub-agent review of local diff ──
			ctx.ui.notify("Fetching diff…", "info");

			const diffResult = await fetchDiff(parsed, ctx.cwd, signal);
			if (!diffResult.ok || signal.aborted) {
				if (!diffResult.ok && !signal.aborted) ctx.ui.notify(diffResult.error, "error");
				return;
			}

			const stats = diffStats(diffResult.diff);
			const heading = diffResult.heading.replace("Code Review", "Deep Review");

			ctx.ui.notify(
				`Reviewing ${stats.files} file(s), +${stats.additions}/-${stats.deletions} lines…`,
				"info",
			);

			const task = buildLocalDeepReviewPrompt(diffResult.diff, stats, heading);

			await runDeepReview(
				task, heading, stats, diffResult.diff,
				heading,
				(review) => buildReviewContent(review, heading, stats, diffResult.diff),
				diffResult.linkScope && await captureLocalReviewLinks(pi, ctx.cwd, diffResult.diff, diffResult.linkScope, signal),
			);
		}),
	});

	// ------------------------------------------------------------------
	// /review-diff command (fast single-call review)
	// ------------------------------------------------------------------
	pi.registerCommand("review-diff", {
		description:
			"Quick code review (/review-diff [--base <branch>] [staged|unstaged|all|<range>|<path>|<PR URL>] — no args = staged)",
		getArgumentCompletions: getSharedCompletions,
		handler: withReview(async (args, ctx, signal) => {
			const parsed = parseReviewArgs(args ?? "", "staged");

			ctx.ui.notify("Fetching diff…", "info");

			const diffResult = await fetchDiff(parsed, ctx.cwd, signal);
			if (!diffResult.ok || signal.aborted) {
				if (!diffResult.ok && !signal.aborted) ctx.ui.notify(diffResult.error, "error");
				return;
			}

			const stats = diffStats(diffResult.diff);
			const heading = diffResult.heading;

			ctx.ui.notify(
				`Reviewing ${stats.files} file(s), +${stats.additions}/-${stats.deletions} lines…`,
				"info",
			);

			const linkSource = parsed.mode === "pr"
				? { kind: "pr", repo: parsed.repo, number: parsed.prNumber } as const
				: diffResult.linkScope && await captureLocalReviewLinks(
					pi, ctx.cwd, smartTruncateDiff(diffResult.diff, PR_REVIEW_MAX_DIFF_BYTES).diff, diffResult.linkScope, signal,
				);
			if (signal.aborted) return;
			const reviewResult = await performReview(pi, diffResult.diff, undefined, diffResult.prTitle, ctx, signal);
			recordUsage("review-diff", reviewResult.model, reviewResult.usage);
			if (signal.aborted) return;
			if (!reviewResult.ok) {
				ctx.ui.notify(reviewResult.error, "error");
				return;
			}

			pi.sendMessage({
				customType: "code-review",
				content: buildReviewContent(reviewResult.review, heading, stats, diffResult.diff),
				display: true,
				details: { heading, stats, review: reviewResult.review, linkSource },
			});
		}),
	});

	// ------------------------------------------------------------------
	// code_review tool (LLM-callable)
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "code_review",
		label: "Code Review",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		outputSchema: Type.Object({
			review: Type.String(), label: Type.String(), empty: Type.Boolean(),
			stats: Type.Object({ files: Type.Number(), additions: Type.Number(), deletions: Type.Number() }),
			skippedPaths: Type.Array(Type.String()),
		}),
		description:
			"Review git changes or a GitHub PR for bugs, security issues, style, and improvements. " +
			"Supports local diffs (staged/unstaged/all), commit ranges, and GitHub PR URLs.",
		promptSnippet:
			"Review a git diff or GitHub PR for bugs, security, style, and improvements",
		promptGuidelines: [
			"Use code_review when the user asks to review code changes, a diff, or a pull request.",
			"Prefer code_review with prUrl when the user provides a GitHub PR link.",
		],
		parameters: Type.Object({
			scope: Type.Optional(
				StringEnum(["staged", "unstaged", "all"] as const, {
					description: "Which local changes to review (default: staged, falls back to unstaged)",
				}),
			),
			range: Type.Optional(
				Type.String({ description: "Git commit range, e.g. HEAD~3..HEAD" }),
			),
			prUrl: Type.Optional(
				Type.String({ description: "GitHub PR URL, e.g. https://github.com/owner/repo/pull/123" }),
			),
			path: Type.Optional(
				Type.String({ description: "Filter to a specific file path" }),
			),
			focus: Type.Optional(
				Type.String({ description: "Specific aspect to focus the review on" }),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let diff: string;
			let prTitle: string | undefined;
			let label: string;

			if (params.prUrl) {
				const pr = parsePrUrl(params.prUrl);
				if (!pr) {
					throw new Error(`Invalid GitHub PR URL: ${params.prUrl}`);
				}
				onUpdate?.({
					content: [{ type: "text", text: `Fetching PR #${pr.number} from ${pr.repo}…` }],
				});
				const result = await getPrDiff(pi, pr.repo, pr.number, ctx.cwd, signal);
				if (!result.ok) throw new Error(result.error);
				diff = result.diff;
				prTitle = result.title;
				label = `${pr.repo}#${pr.number}`;
			} else if (params.range) {
				onUpdate?.({
					content: [{ type: "text", text: `Getting diff for ${params.range}…` }],
				});
				const result = await getRangeDiff(pi, params.range, ctx.cwd, signal);
				if (!result.ok) throw new Error(result.error);
				diff = result.diff;
				label = params.range;
			} else {
				const scope = params.scope ?? "staged";
				onUpdate?.({
					content: [{ type: "text", text: `Getting ${scope} diff…` }],
				});
				let result = await getLocalDiff(pi, scope, params.path, ctx.cwd, signal);
				if (!result.ok) throw new Error(result.error);

				// Fall back to unstaged when staged is empty
				if (!result.diff.trim() && scope === "staged" && !params.path) {
					result = await getLocalDiff(pi, "unstaged", undefined, ctx.cwd, signal);
					if (!result.ok) throw new Error(result.error);
					if (!result.diff.trim()) {
						return {
							content: [{ type: "text", text: "No changes to review (nothing staged or unstaged)." }],
							details: { empty: true },
							structuredContent: { review: "", label: "No changes", empty: true, stats: diffStats(""), skippedPaths: [] },
						};
					}
					label = "unstaged changes";
				} else if (!result.diff.trim()) {
					return {
						content: [{ type: "text", text: `No changes to review (${scope}${params.path ? ` in ${params.path}` : ""}).` }],
						details: { empty: true },
						structuredContent: { review: "", label: "No changes", empty: true, stats: diffStats(""), skippedPaths: [] },
					};
				} else {
					label = `${scope} changes${params.path ? ` in ${params.path}` : ""}`;
				}
				diff = result.diff;
			}

			if (signal?.aborted) {
				throw new Error("Review cancelled");
			}

			const stats = diffStats(diff);
			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Reviewing ${stats.files} file(s), +${stats.additions}/-${stats.deletions} lines…`,
					},
				],
			});

			const reviewResult = await performReview(pi, diff, params.focus, prTitle, ctx, signal);
			if (!reviewResult.ok) return {
				isError: true, content: [{ type: "text", text: reviewResult.error }], details: {}, usage: reviewResult.usage,
			};

			const skippedPaths = smartTruncateDiff(diff, PR_REVIEW_MAX_DIFF_BYTES).skippedPaths;
			const diffExcerpt = truncateDiff(diff);
			const output = await boundedOutput(`${reviewResult.review}\n\n---\n### Reviewed Diff\n<diff>\n${diffExcerpt}\n</diff>`);
			return {
				...output,
				details: { ...output.details, label, stats, prTitle, skippedPaths },
				usage: reviewResult.usage,
				structuredContent: { review: reviewResult.review, label, stats, empty: false, skippedPaths },
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("code_review "));
			if (args.prUrl) {
				const pr = parsePrUrl(args.prUrl);
				if (pr) {
					text += theme.fg("accent", `${pr.repo}#${pr.number}`);
				} else {
					text += theme.fg("muted", args.prUrl);
				}
			} else if (args.range) {
				text += theme.fg("muted", args.range);
			} else {
				text += theme.fg("muted", args.scope ?? "staged");
				if (args.path) text += " " + theme.fg("dim", args.path);
			}
			if (args.focus) {
				text += " " + theme.fg("dim", `(focus: ${args.focus})`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const elapsed = elapsedSuffix(context.durationMs);
			if (context.isError) {
				const error = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
				return new Text(theme.fg("error", error) + theme.fg("dim", elapsed), 0, 0);
			}
			if (isPartial) {
				const partial = result.content?.[0];
				const msg = partial && "text" in partial ? partial.text : "Reviewing…";
				return new Text(theme.fg("warning", msg), 0, 0);
			}

			const details = result.details as
				| { label?: string; stats?: { files: number; additions: number; deletions: number }; empty?: boolean }
				| undefined;

			if (details?.empty) {
				return new Text(theme.fg("dim", `No changes to review${elapsed}`), 0, 0);
			}

			const statsText = details?.stats
				? `${details.stats.files} file(s), +${details.stats.additions}/-${details.stats.deletions}`
				: "";
			let text = theme.fg("success", "✓ Review complete");
			if (details?.label) text += " " + theme.fg("muted", `(${details.label})`);
			if (statsText) text += " " + theme.fg("dim", statsText);
			text += theme.fg("dim", elapsed);

			const content = result.content?.[0];
			if (content?.type === "text" && content.text) {
				if (expanded) text += "\n\n" + content.text;
				else if (context.keyText("app.tools.expand")) text += ` (${context.keyHint("app.tools.expand", "to expand")})`;
			}

			return new Text(text, 0, 0);
		},
	});
}
