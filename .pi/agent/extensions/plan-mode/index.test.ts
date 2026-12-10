import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import planModeExtension from "./index.js";

// Run with the same jiti package aliases used to load extensions.
function harness(mode = "tui", session?: SessionManager) {
	const handlers = new Map<string, Function[]>();
	const renderers = new Map<string, Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const messages: any[] = [];
	const notifications: any[] = [];
	let active = ["read", "bash", "edit", "write", "codemode", "custom_tool"];
	let branch: any[] = [];
	const theme = { fg: (_color: string, text: string) => text, strikethrough: (text: string) => text, bold: (text: string) => text };
	const ctx = {
		mode,
		ui: { theme, setStatus() {}, setWidget() {}, notify: (...args: any[]) => notifications.push(args), setWorkingMessage() {} },
		sessionManager: {
			getBranch: () => session?.getBranch() ?? branch,
			getEntries: () => { throw new Error("Must use active branch"); },
			getLeafId: () => session ? session.getLeafId() : "leaf",
		},
	} as unknown as ExtensionContext;
	const pi = {
		on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerFlag() {}, registerShortcut() {}, getFlag: () => false,
		getActiveTools: () => [...active],
		getAllTools: () => ["read", "bash", "edit", "write", "codemode", "custom_tool"].map((name) => ({ name, exposure: "direct" })),
		setActiveTools(names: string[]) { active = [...names]; },
		registerEntryRenderer: (name: string, renderer: Parameters<ExtensionAPI["registerEntryRenderer"]>[1]) => renderers.set(name, renderer),
		appendEntry(customType: string, data: unknown) {
			if (session) session.appendCustomEntry(customType, data);
			else branch.push({ type: "custom", customType, data: structuredClone(data) });
		},
		sendMessage(message: any) { messages.push(message); },
		setLabel: (id: string, label: string) => session?.appendLabelChange(id, label),
	} as unknown as ExtensionAPI;
	planModeExtension(pi);
	return {
		ctx, tools, messages, notifications, renderers,
		get active() { return active; },
		get branch() { return branch; },
		set branch(value: any[]) { branch = value; },
		async emit(name: string, event: any = {}) {
			if (name === "before_agent_start") event.systemPromptOptions ??= { sections: {} };
			let result: any;
			for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx);
			return result;
		},
		command: (name: string, args = "") => commands.get(name).handler(args, ctx),
		progress: (params: any) => tools.get("plan_progress").execute("call", params, undefined, undefined, ctx),
	};
}

type Harness = ReturnType<typeof harness>;
const boundary = { outcome: "completed", entries: [], continue: false,
	context: { canContinue: true, contextMessages: [], pendingMessages: [] } };
const snapshot = (completed = false) => ({
	type: "custom", customType: "plan-mode", data: {
		enabled: false, executing: true,
		todos: [1, 2, 3, 4].map((step) => ({ step, text: `Task ${step}`, completed })),
	},
});
async function executing(): Promise<Harness> {
	const h = harness();
	h.branch = [snapshot()];
	await h.emit("session_start");
	await h.emit("before_agent_start", { systemPrompt: "System" });
	return h;
}
const steps = async (h: Harness) => {
	const result = await h.progress({ action: "list" });
	assert.deepEqual(result.structuredContent.todos, result.details.todos);
	assert(h.tools.get("plan_progress").outputSchema);
	return result.details.todos;
};
const complete = (h: Harness, ids: number[]) => h.progress({ action: "complete", updates: ids.map((step) => ({ step, evidence: `Verified step ${step}` })) });

let passed = 0;
async function test(name: string, run: () => Promise<void>) {
	await run();
	passed++;
	console.log(`PASS: ${name}`);
}

await test("session 01a18177: one edit, explicit updates, separate validation", async () => {
	const h = await executing();
	await h.emit("turn_end", {
		message: { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path: "reviewer.md" } }] },
		toolResults: [{ toolName: "edit", isError: false }],
	});
	assert((await steps(h)).every((t: any) => !t.completed));
	await complete(h, [1, 2, 3]);
	assert.deepEqual((await steps(h)).map((t: any) => t.completed), [true, true, true, false]);
	const reminder = await h.emit("agent_before_settle", boundary);
	assert.equal(reminder.continue, true);
	assert.match(reminder.entries[0].content, /4\. Task 4/);
	await complete(h, [4]);
	await h.emit("agent_before_settle", boundary);
	await h.emit("agent_before_settle", boundary);
	assert.equal(h.branch.filter((e) => e.customType === "plan-complete").length, 1);
	assert.equal(h.messages.length, 0);
	assert(!h.active.includes("plan_progress"));
});

await test("no inferred completion from failures, markers, headings, or claims", async () => {
	const h = await executing();
	for (const isError of [true, false]) {
		await h.emit("turn_end", {
			message: { role: "assistant", content: [
				{ type: "text", text: "[DONE:1] Step 2: Next action. Step 3 is done. Updated all four steps." },
				{ type: "toolCall", name: "bash", arguments: { command: "make test" } },
			] }, toolResults: [{ toolName: "edit", isError }, { toolName: "bash", isError }],
		});
	}
	assert((await steps(h)).every((t: any) => !t.completed));
});

await test("batch validation is atomic and completion is idempotent", async () => {
	const h = await executing();
	for (const updates of [[], [{ step: 0, evidence: "bad" }], [{ step: 1.5, evidence: "bad" }], [{ step: 1, evidence: "ok" }, { step: 99, evidence: "bad" }], [{ step: 1, evidence: " " }]]) {
		await assert.rejects(h.progress({ action: "complete", updates }));
		assert((await steps(h)).every((t: any) => !t.completed));
	}
	await assert.rejects(h.progress({ action: "complete" }));
	await complete(h, [1, 1]);
	const before = await steps(h);
	await complete(h, [1]);
	assert.deepEqual(await steps(h), before);
	const result = await h.progress({ action: "list" });
	result.details.todos[1].completed = true;
	assert.equal((await steps(h))[1].completed, false);
});

await test("one reconciliation per prompt, unfinished tasks remain unchecked", async () => {
	const h = await executing();
	assert.equal((await h.emit("agent_before_settle", boundary)).continue, true);
	await h.emit("agent_start");
	assert.equal(await h.emit("agent_before_settle", boundary), undefined);
	assert((await steps(h)).every((t: any) => !t.completed));
	assert.equal(h.messages.length, 0);
	await h.emit("before_agent_start", { systemPrompt: "System" });
	assert.equal((await h.emit("agent_before_settle", boundary)).continue, true);
});

await test("aborts, errors, existing continuations, and invalid contexts do not request reconciliation", async () => {
	for (const overrides of [{ outcome: "aborted" }, { outcome: "error" }, { continue: true }, { context: { canContinue: false } }]) {
		const h = await executing();
		assert.equal(await h.emit("agent_before_settle", { ...boundary, ...overrides }), undefined);
		assert.equal((await h.emit("agent_before_settle", boundary)).continue, true);
	}
});

await test("execution snapshots are append-only and tool results expose updated progress", async () => {
	const h = await executing();
	assert(h.active.includes("plan_progress"));
	assert.equal(h.tools.get("plan_progress").exposure, "direct");
	assert.equal(h.tools.get("plan_progress").defaultActive, false);
	assert.equal(h.tools.get("plan_progress").executionMode, "sequential");
	const options = { sections: { plan_mode: "Stale", other: "Preserve" } };
	const start = await h.emit("before_agent_start", { systemPromptOptions: options });
	assert.match((options.sections as any).plan_execution, /call plan_progress/);
	assert.match((options.sections as any).plan_execution, /codemode/);
	assert.equal((options.sections as any).plan_mode, undefined);
	assert.equal(options.sections.other, "Preserve");
	assert.match(start.message.content, /4\. \[ \] Task 4/);
	const messages = [{ role: "custom", ...start.message }];
	for (let i = 0; i < 3; i++) {
		assert.deepEqual((await h.emit("context", { messages })).messages, messages);
	}
	const update = await complete(h, [1]);
	assert.match(update.content[0].text, /1\. \[x\] Task 1/);
	assert.match(start.message.content, /1\. \[ \] Task 1/);
	const resumed = await h.emit("before_agent_start");
	assert.match(resumed.message.content, /1\. \[x\] Task 1/);
	await complete(h, [2, 3, 4]);
	await h.emit("agent_before_settle", boundary);
	assert.equal(await h.emit("before_agent_start", { systemPromptOptions: options }), undefined);
	assert.deepEqual(options.sections, { other: "Preserve" });
});

await test("scratch CLI policy applies to direct and nested planning calls without an artifact tool", async () => {
	const h = harness();
	await h.emit("session_start");
	assert(!h.tools.has("github_artifact"));
	assert(!h.active.includes("github_artifact"));
	assert.equal((await h.emit("tool_call", { toolName: "github_artifact", input: {} })).block, true);
	const options = { sections: {} as Record<string, string> };
	await h.emit("before_agent_start", { systemPromptOptions: options });
	const root = /Session scratch root: (.+)/.exec(options.sections.plan_mode)![1];
	try {
		for (const parentToolCallId of [undefined, "codemode-call"]) {
			const input = { command: "mktemp -d" };
			assert.equal(await h.emit("tool_call", { toolName: "bash", input, parentToolCallId }), undefined);
			assert(input.command.includes(root));
			const download = { command: `gh api repos/o/r/actions/artifacts/1/zip > ${root}/artifact.zip`, timeout: 999 };
			assert.equal(await h.emit("tool_call", { toolName: "bash", input: download, parentToolCallId }), undefined);
			assert(download.command.startsWith("set -C; ")); assert.equal(download.timeout, 60);
		}
		const archive = { command: `unzip -p ${root}/artifact.zip zaqar.log | head -100`, timeout: 999 };
		assert.equal(await h.emit("tool_call", { toolName: "bash", input: archive }), undefined);
		assert.equal(archive.timeout, 60);
		assert.equal((await h.emit("tool_call", { toolName: "bash", input: { command: "gh api endpoint > /tmp/other.zip" } })).block, true);
		assert.equal(await h.emit("tool_call", { toolName: "bash", input: { command: "gh api graphql -f 'query={viewer{login}}'" }, parentToolCallId: "codemode-call" }), undefined);
		assert.equal((await h.emit("tool_call", { toolName: "bash", input: { command: "gh api graphql -f 'query=mutation { x }'" } })).block, true);
	} finally { await rm(root, { recursive: true, force: true }); }
});

await test("planning tools stay restricted and execute restores original tools", async () => {
	const h = harness();
	const original = [...h.active];
	await h.emit("session_start");
	assert(!h.active.includes("edit"));
	assert(!h.active.includes("plan_progress"));
	await assert.rejects(h.progress({ action: "list" }));
	const blocked = await h.emit("tool_call", { toolName: "bash", input: { command: "rm file" } });
	assert.equal(blocked.block, true);
	h.branch.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Plan:\n1. Update **reviewer.md** and validate wording.\n2. Check the referenced session." }] } });
	await h.command("execute");
	assert.deepEqual(h.active, [...original, "plan_progress"]);
	assert.equal((await steps(h))[0].text, "Update reviewer.md and validate wording.");
	await complete(h, [1, 2]);
	await h.emit("agent_before_settle", boundary);
	assert.deepEqual(h.active, original);
});

await test("Pi exposes plan progress to direct calls and Codemode only during execution", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-plan-exposure-test-"));
	const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"] });
	async function start(sessionManager: SessionManager) {
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
			extensionFactories: [createCodemodeExtension({ models: false }), (pi) => planModeExtension({
				...pi,
				// Exercise /execute without starting a model request.
				sendMessage(message, options) {
					if (!options?.triggerTurn) pi.sendMessage(message, options);
				},
			})],
		});
		await resourceLoader.reload();
		return (await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager, sessionManager })).session;
	}
	function direct(session: Awaited<ReturnType<typeof start>>, name: string) {
		return session.agent.state.tools.find((tool) => tool.name === name);
	}
	async function script(session: Awaited<ReturnType<typeof start>>, code: string) {
		const tool = direct(session, "codemode");
		assert(tool);
		const result = await tool.execute("codemode-call", { code });
		assert(!result.isError);
		return result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
	}
	const lookup = 'return await api("plan_progress")';
	const bind = async (session: Awaited<ReturnType<typeof start>>) => {
		const ui = session.extensionRunner.createContext().ui;
		await session.bindExtensions({ mode: "tui", uiContext: {
			...ui, theme: { fg: (_color, text) => text } as typeof ui.theme,
		} });
	};
	try {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage({ role: "user", content: "Plan two steps", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant", content: [{ type: "text", text: "Plan:\n1. First task.\n2. Second task." }],
			api: "openai-responses", provider: "openai", model: "test", stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
		const session = await start(manager);
		try {
			assert(!direct(session, "plan_progress"));
			await bind(session);
			assert(!direct(session, "plan_progress"));
			assert.doesNotMatch(await script(session, lookup), /tools\.plan_progress\(/);
			await session.prompt("/execute");
			const progress = direct(session, "plan_progress");
			assert(progress);
			const result = await progress.execute("progress-call", { action: "list" });
			assert.deepEqual(result.structuredContent, { todos: [
				{ step: 1, text: "First task.", completed: false },
				{ step: 2, text: "Second task.", completed: false },
			] });
			assert.match(await script(session, lookup), /tools\.plan_progress\(.*Promise<\{ todos:/);
			assert.match(await script(session, `
				const { todos } = await tools.plan_progress({
					action: "complete", updates: [{ step: 1, evidence: "Verified by the test" }],
				});
				return todos[0].completed ? todos[0].evidence : "not completed";
			`), /Verified by the test/);
		} finally {
			session.dispose();
		}
		const resumed = await start(SessionManager.open(manager.getSessionFile()!));
		try {
			await bind(resumed);
			assert(direct(resumed, "plan_progress"));
			assert.match(await script(resumed, lookup), /tools\.plan_progress\(/);
			assert.match(await script(resumed, 'return (await tools.plan_progress({ action: "list" })).todos[0].evidence'), /Verified by the test/);
			await resumed.prompt("/done 2");
			assert(!direct(resumed, "plan_progress"));
			assert.doesNotMatch(await script(resumed, lookup), /tools\.plan_progress\(/);
		} finally {
			resumed.dispose();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

await test("manual /done uses the same completion path", async () => {
	const h = await executing();
	await h.command("done", "1.5");
	assert.equal((await steps(h))[0].completed, false);
	await h.command("done", "1");
	assert.equal((await steps(h))[0].completed, true);
	await h.command("done", "1");
	for (const id of [2, 3, 4]) await h.command("done", String(id));
	await h.emit("agent_before_settle", boundary);
	assert.equal(h.branch.filter((e) => e.customType === "plan-complete").length, 1);
	assert.equal(h.messages.length, 0);
});

await test("completion banner renders after reopening without changing model context", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-plan-completion-test-"));
	try {
		const session = SessionManager.create(dir, dir);
		session.appendMessage({ role: "user", content: "Run the plan", timestamp: Date.now() });
		session.appendCustomEntry("plan-mode", snapshot().data);
		const expectedContext = session.buildSessionContext().messages;
		const h = harness("tui", session);
		await h.emit("session_start");
		await complete(h, [1, 2, 3, 4]);
		await h.emit("agent_before_settle", boundary);
		assert.equal(h.messages.length, 0);
		const reopened = SessionManager.open(session.getSessionFile()!);
		assert.deepEqual(reopened.buildSessionContext().messages, expectedContext);
		const banners = reopened.getBranch().filter((e) => e.type === "custom" && e.customType === "plan-complete");
		assert.equal(banners.length, 1);
		const entry = banners[0];
		assert.equal(reopened.getLabel(entry.id), "plan-complete");
		const resumed = harness("tui", reopened);
		await resumed.emit("session_start");
		assert(!resumed.active.includes("plan_progress"));
		const renderer = resumed.renderers.get("plan-complete")!;
		assert(entry.type === "custom");
		const component = renderer(entry, { expanded: false, keyText: () => "", keyHint: () => "" }, resumed.ctx.ui.theme)!;
		assert.match(component.render(80).join("\n"), /Plan Complete! ✓[\s\S]*Task 1[\s\S]*Task 4/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

await test("legacy snapshots restore without replaying markers from other plans", async () => {
	const h = harness();
	h.branch = [
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[DONE:1] [DONE:2] [DONE:3] [DONE:4]" }] } },
		snapshot(),
	];
	h.branch[1].data.todos[0].completed = true;
	await h.emit("session_start");
	assert.deepEqual((await steps(h)).map((t: any) => t.completed), [true, false, false, false]);
	await complete(h, [2]);
	const saved = structuredClone(h.branch);
	const resumed = harness();
	resumed.branch = saved;
	await resumed.emit("session_start");
	assert.deepEqual((await steps(resumed)).map((t: any) => t.completed), [true, true, false, false]);
	assert.equal((await steps(resumed))[1].evidence, "Verified step 2");
});

await test("tree changes restore only the active branch and do not mutate snapshots", async () => {
	const h = await executing();
	const previous = h.branch;
	await complete(h, [1]);
	assert.equal(previous[0].data.todos[0].completed, false);
	h.branch = [snapshot()];
	await h.emit("session_tree");
	assert((await steps(h)).every((t: any) => !t.completed));
	h.branch = [];
	await h.emit("session_tree");
	assert(!h.active.includes("plan_progress"));
	assert(!h.active.includes("edit"));
});

await test("non-TUI runs retain full tools and never reconcile", async () => {
	for (const mode of ["json", "print", "rpc"]) {
		const h = harness(mode);
		const original = [...h.active];
		h.branch = [snapshot()];
		await h.emit("session_start");
		assert.deepEqual(h.active, original);
		await assert.rejects(h.progress({ action: "list" }));
		assert.equal(await h.emit("agent_before_settle", boundary), undefined);
		assert.equal(await h.emit("before_agent_start", { systemPrompt: "System" }), undefined);
	}
});

await test("toggling planning during execution removes progress access and restores baseline tools", async () => {
	const h = await executing();
	const baseline = h.active.filter((name) => name !== "plan_progress");
	await h.command("plan");
	assert(!h.active.includes("plan_progress"));
	await assert.rejects(h.progress({ action: "complete", updates: [{ step: 1, evidence: "Stale" }] }));
	await h.command("plan");
	assert.deepEqual(h.active, baseline);
});

await test("a later plan does not inherit completed tasks from an earlier plan", async () => {
	const h = await executing();
	await complete(h, [1, 2, 3, 4]);
	await h.emit("agent_before_settle", boundary);
	await h.command("plan");
	h.branch.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Plan:\n1. Implement a separate task.\n" }] } });
	await h.command("execute");
	assert.deepEqual((await steps(h)).map((t: any) => t.completed), [false]);
});

await test("plan gate blocks inactive, deferred, and nested unapproved tools", async () => {
	const h = harness();
	await h.emit("session_start");
	for (const parentToolCallId of [undefined, "codemode-call", "nested-call/1"]) {
		for (const toolName of ["edit", "write", "custom_tool", "deferred_mutation", "mcp__server__delete", "plan_progress", "tool_search"]) {
			const result = await h.emit("tool_call", { toolName, input: {}, parentToolCallId });
			assert.equal(result.block, true, `${parentToolCallId}: ${toolName}`);
		}
		for (const toolName of ["read", "grep", "find", "ls", "web_search", "web_fetch", "questionnaire", "codemode"]) {
			assert.equal(await h.emit("tool_call", { toolName, input: {}, parentToolCallId }), undefined);
		}
		assert.equal(await h.emit("tool_call", { toolName: "bash", input: { command: "git status" }, parentToolCallId }), undefined);
		for (const command of ["rm file", undefined, null, 42]) {
			assert.equal((await h.emit("tool_call", { toolName: "bash", input: { command }, parentToolCallId })).block, true);
		}
	}
	await h.command("plan");
	assert.equal(await h.emit("tool_call", { toolName: "deferred_mutation", input: {} }), undefined);
	for (const mode of ["json", "print", "rpc"]) {
		const headless = harness(mode);
		await headless.emit("session_start");
		assert.equal(await headless.emit("tool_call", { toolName: "write", input: {} }), undefined);
	}
});

await test("structured prompt section preserves other sections for user and custom runs", async () => {
	const h = harness();
	await h.emit("session_start");
	for (const messageType of ["user", "custom"]) {
		const options = { sections: { other: "Keep this" }, forceSystemPrompt: undefined };
		assert.equal(await h.emit("before_agent_start", { messageType, systemPromptOptions: options }), undefined);
		assert.equal(options.sections.other, "Keep this");
		assert.match((options.sections as any).plan_mode, /\[PLAN MODE ACTIVE\]/);
		assert.equal(options.forceSystemPrompt, undefined);
	}
	await h.command("plan");
	const options = { sections: { plan_mode: "Stale", other: "Keep this" } };
	await h.emit("before_agent_start", { systemPromptOptions: options });
	assert.deepEqual(options.sections, { other: "Keep this" });
	const headless = harness("json");
	const headlessOptions = { sections: { plan_mode: "Stale", plan_execution: "Stale" } };
	await headless.emit("before_agent_start", { messageType: "custom", systemPromptOptions: headlessOptions });
	assert.deepEqual(headlessOptions.sections, {});
});

await test("execute does not extract an incomplete assistant plan", async () => {
	for (const stopReason of ["aborted", "error", "length", "toolUse"]) {
		const h = harness();
		await h.emit("session_start");
		h.branch = [{ type: "message", message: { role: "assistant", stopReason,
			content: [{ type: "text", text: "Plan:\n1. Partial step." }] } }];
		await h.command("execute");
		assert(!h.active.includes("plan_progress"));
		assert.equal(h.messages.length, 0);
		assert.match(h.notifications[0][0], /No plan extracted/);
	}
});

await test("planning extracts only at successful settlement boundaries and notifies once", async () => {
	const h = harness();
	await h.emit("session_start");
	const assistant = (text: string, stopReason = "stop") => ({ role: "assistant", stopReason,
		content: [{ type: "text", text }] });
	const first = assistant("Plan:\n1. Intermediate step.");
	await h.emit("agent_end", { messages: [first] });
	assert.equal(h.notifications.length, 0);
	assert.equal(h.branch.length, 0);
	const candidate = { ...boundary, context: { ...boundary.context, contextMessages: [first] } };
	for (const overrides of [
		{ outcome: "error" }, { outcome: "aborted" }, { continue: true },
		{ context: { ...candidate.context, pendingMessages: [{ role: "user", content: "Continue" }] } },
		{ context: { ...candidate.context, contextMessages: [assistant("Plan:\n1. Partial.", "aborted")] } },
	]) {
		assert.equal(await h.emit("agent_before_settle", { ...candidate, ...overrides }), undefined);
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.notifications.length, 0);
		assert.equal(h.branch.length, 0);
	}
	const result = await h.emit("agent_before_settle", candidate);
	assert.equal(result.entries[0].data.todos[0].text, "Intermediate step.");
	assert.equal(h.notifications.length, 0);
	// A later boundary handler can continue after this handler has staged a plan.
	await h.emit("agent_start");
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.notifications.length, 0);
	await h.emit("agent_before_settle", candidate);
	await h.emit("agent_settled", { aborted: true });
	assert.equal(h.notifications.length, 0);
	const final = assistant("Plan:\n1. Final step.\n2. Validate.");
	const finalBoundary = { ...boundary, context: { ...boundary.context, contextMessages: [first, final] } };
	const saved = await h.emit("agent_before_settle", finalBoundary);
	h.branch.push(...saved.entries);
	await h.emit("agent_settled", { aborted: false });
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.notifications.length, 1);
	assert.match(h.notifications[0][0], /Plan extracted \(2 steps\)/);
	assert(saved.entries[0].data.todos.every((t: any) => !t.completed));
	const warning = assistant("Updated tasks:\n1. Revised task.\n2. Check it.");
	await h.emit("agent_before_settle", { ...boundary, context: { ...boundary.context, contextMessages: [warning] } });
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.notifications[1][1], "warning");
});

console.log(`\nExtension tests: ${passed} passed`);
