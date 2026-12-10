/**
 * Plan Mode Extension
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, only read-only tools are available.
 *
 * Features:
 * - /plan command or Alt+P to toggle
 * - Bash restricted to allowlisted read-only commands
 * - Command normalization: `cd <path> &&` prefixes, leading `# comments`,
 *   and absolute binary paths (e.g. /usr/bin/curl) are stripped before matching
 * - Shell commands are parsed into individually checked invocations
 * - Extracts numbered plan steps from "Plan:" sections
 * - Explicit plan_progress updates to complete steps during execution
 * - Progress tracking widget during execution
 *
 * Inspection commands, read-only CLI operations and bounded sed printing
 * remain available. Interpreters, test runners and output-file options do not.
 *
 * Help/version requests require a standalone argument. Execution wrappers,
 * substitutions and redirections are rejected. See README.md for the policy.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { completeSteps, extractTodoItems, isSafeCommand, normalizeCommand, parseShellCommands, type TodoItem } from "./utils.js";
import { ScratchSpace } from "./scratch.js";

// Enforce the same allowlist for direct and nested calls, regardless of exposure.
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "questionnaire", "web_search", "web_fetch", "codemode"];
const PLAN_MODE_TOOL_NAMES = new Set(PLAN_MODE_TOOLS);

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

// Extract text content from an assistant message
function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

const PROGRESS_TOOL = "plan_progress";
const COMPLETION_ENTRY = "plan-complete";
type PlanCompletion = { steps: string[] };
const EXECUTION_INSTRUCTIONS = `After successfully completing work, call plan_progress with action "complete" and
updates containing each completed step number and a brief evidence explanation.
One edit may complete several steps. Verify every requirement of each step first.
Call the tool after the work succeeds, not alongside work whose result is still unknown.
Use action "list" to inspect progress. The tool is also callable from codemode.
Before your final response, reconcile progress with actual work. Leave blocked,
failed, partial, or unperformed steps unchecked and explain what remains.
Prose, [DONE:n] markers, and attempted tool calls do not update the tracker.`;

export default function planModeExtension(pi: ExtensionAPI): void {
	const scratch = new ScratchSpace();
	let planModeEnabled = true;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let savedActiveTools: string[] | null = null;
	let reconciliationRequested = false;
	let pendingPlanNotification: { message: string; level: "info" | "warning" } | null = null;
	// Counts consecutive blocked bash calls within the current agent run, so the
	// block reason can escalate if the model keeps probing for a workaround
	// instead of stopping. Reset in before_agent_start (once per user prompt).
	let blockedBashCallsThisRun = 0;
	// Set by togglePlanMode() when the mode is flipped mid-conversation (not at
	// session start). Injected once, as an ephemeral message, by the "context"
	// hook for the very next LLM call, then cleared — this makes the mode
	// change visible in the recent transcript rather than only in the system
	// prompt, since models can otherwise discount a system-prompt change against
	// vivid recent tool-call history from before the toggle.
	let pendingModeChangeNotice: string | null = null;

	/** Restore the tool set that was active before plan mode was entered. */
	function restoreActiveTools(): void {
		const tools = savedActiveTools ?? pi.getAllTools()
			.filter((t) => t.exposure === "direct" || t.exposure === "model-only" || t.exposure === undefined)
			.map((t) => t.name);
		pi.setActiveTools(tools.filter((name) => name !== PROGRESS_TOOL));
		savedActiveTools = null;
	}

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("accent", `📋 ${completed}/${todoItems.length}`));
		} else if (planModeEnabled) {
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", " plan"));
		} else {
			ctx.ui.setStatus("plan-mode", undefined);
		}

		// Widget showing todo list
		if (executionMode && todoItems.length > 0) {
			ctx.ui.setWidget("plan-todos", (_tui, theme) => ({
				render(width: number): string[] {
					return todoItems.map((item) => {
						if (item.completed) {
							return truncateToWidth(
								theme.fg("success", " ") + theme.fg("muted", theme.strikethrough(item.text)),
								width,
							);
						}
						return truncateToWidth(`${theme.fg("muted", "󰄱 ")}${item.text}`, width);
					});
				},
				invalidate() {},
			}));
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function togglePlanMode(ctx: ExtensionContext): void {
		planModeEnabled = !planModeEnabled;
		pendingPlanNotification = null;
		executionMode = false;
		todoItems = [];

		if (planModeEnabled) {
			savedActiveTools = (savedActiveTools ?? pi.getActiveTools()).filter((name) => name !== PROGRESS_TOOL);
			pi.setActiveTools(PLAN_MODE_TOOLS);
			ctx.ui.notify(`Plan mode enabled. Tools: ${PLAN_MODE_TOOLS.join(", ")}`);
			pendingModeChangeNotice = `[Mode change] Plan mode has just been enabled by the user. Tool access has changed to read-only: ${PLAN_MODE_TOOLS.join(", ")}. Any file-editing access you had earlier in this conversation (e.g. during a previous plan-execution phase) no longer applies. If a tool call is blocked, do not attempt a workaround — describe it as a plan step instead.`;
		} else {
			restoreActiveTools();
			ctx.ui.notify("Plan mode disabled. Full access restored.");
			pendingModeChangeNotice =
				"[Mode change] Plan mode has just been disabled by the user. Full tool access (including edit/write and unrestricted bash) has been restored.";
		}
		updateStatus(ctx);
		persistState();
	}

	function stateSnapshot() {
		return {
			enabled: planModeEnabled,
			version: 2,
			todos: todoItems.map((item) => ({ ...item })),
			executing: executionMode,
			savedActiveTools,
		};
	}

	function persistState(): void {
		pi.appendEntry("plan-mode", stateSnapshot());
	}

	pi.registerEntryRenderer<PlanCompletion>(COMPLETION_ENTRY, (entry, _options, theme) => {
		if (!entry.data) return;
		const title = theme.fg("success", theme.bold("Plan Complete! ✓"));
		const steps = entry.data.steps.map((step) => theme.strikethrough(step)).join("\n");
		return new Text(`${title}\n\n${steps}`, 1, 0);
	});

	function finishExecution(ctx: ExtensionContext): void {
		if (!executionMode || todoItems.length === 0 || !todoItems.every((t) => t.completed)) return;
		const steps = todoItems.map((t) => t.text);
		executionMode = false;
		todoItems = [];
		restoreActiveTools();
		updateStatus(ctx);
		persistState();
		pi.appendEntry<PlanCompletion>(COMPLETION_ENTRY, { steps });
		const leafId = ctx.sessionManager.getLeafId();
		if (leafId) pi.setLabel(leafId, COMPLETION_ENTRY);
	}

	pi.registerTool({
		name: PROGRESS_TOOL,
		label: "Plan progress",
		description: "List plan tasks or explicitly complete steps after successful work. Each update requires a step number and evidence. Supports multiple steps per call.",
		exposure: "direct",
		defaultActive: false,
		executionMode: "sequential",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		outputSchema: Type.Object({ todos: Type.Array(Type.Object({
			step: Type.Integer(), text: Type.String(), completed: Type.Boolean(), evidence: Type.Optional(Type.String()),
		})) }),
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("complete")]),
			updates: Type.Optional(Type.Array(Type.Object({
				step: Type.Integer({ minimum: 1 }),
				evidence: Type.String({ minLength: 1 }),
			}), { minItems: 1 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!executionMode || planModeEnabled || ctx.mode !== "tui") throw new Error("No active plan execution.");
			if (params.action === "complete") {
				completeSteps(todoItems, params.updates ?? []);
				updateStatus(ctx);
				persistState();
			}
			const todos = todoItems.map((item) => ({ ...item }));
			return {
				content: [{ type: "text", text: todos.map((t) => `${t.step}. [${t.completed ? "x" : " "}] ${t.text}`).join("\n") }],
				details: { todos },
				structuredContent: { todos },
			};
		},
	});

	pi.registerCommand("plan", {
		description: "Toggle plan mode (read-only exploration)",
		handler: async (_args, ctx) => togglePlanMode(ctx),
	});

	pi.registerCommand("todos", {
		description: "Show current plan todo list",
		handler: async (_args, ctx) => {
			if (todoItems.length === 0) {
				ctx.ui.notify("No todos. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems.map((item) => `${item.step}. ${item.completed ? "✓" : "○"} ${item.text}`).join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});

	pi.registerCommand("done", {
		description: "Mark a plan step as completed (e.g. /done 3)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = todoItems
				.filter((t) => !t.completed)
				.map((t) => ({
					value: String(t.step),
					label: `Step ${t.step}`,
					description: t.text,
				}));
			const filtered = items.filter((i) => i.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			if (!executionMode || todoItems.length === 0) {
				ctx.ui.notify("No active plan execution.", "warning");
				return;
			}
			const stepNum = Number(args?.trim());
			if (!Number.isInteger(stepNum) || stepNum < 1) {
				ctx.ui.notify("Usage: /done <step number>", "warning");
				return;
			}
			const item = todoItems.find((t) => t.step === stepNum);
			if (!item) {
				ctx.ui.notify(`Step ${stepNum} not found.`, "warning");
				return;
			}
			if (item.completed) {
				ctx.ui.notify(`Step ${stepNum} already completed.`, "info");
				return;
			}
			completeSteps(todoItems, [{ step: stepNum, evidence: "Manually confirmed via /done." }]);
			updateStatus(ctx);
			persistState();
			ctx.ui.notify(`Step ${stepNum} marked as done.`, "success");

			finishExecution(ctx);
		},
	});

	pi.registerCommand("execute", {
		description: "Execute the current plan (exit plan mode, start tracking)",
		handler: async (_args, ctx) => {
			// Re-sync against the latest completed assistant message so /execute
			// uses a fresh plan even if passive extraction missed its header.
			const entries = ctx.sessionManager.getBranch();
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i] as { type: string; message?: AgentMessage };
				if (entry.type === "message" && entry.message && isAssistantMessage(entry.message)) {
					const extracted = entry.message.stopReason === "stop"
						? extractTodoItems(getTextContent(entry.message)) : [];
					if (extracted.length > 0) {
						todoItems = extracted;
					}
					break;
				}
			}

			if (todoItems.length === 0) {
				ctx.ui.notify("No plan extracted yet. Ask the agent to create a plan first.", "warning");
				return;
			}

			// Show the exact steps about to run so a stale/misparsed plan is
			// visible before committing to execution.
			const todoListText = todoItems.map((t) => `${t.step}. ☐ ${t.text}`).join("\n");
			pi.sendMessage(
				{
					customType: "plan-todo-list",
					content: `**Executing plan (${todoItems.length} steps):**\n\n${todoListText}`,
					display: true,
				},
				{ triggerTurn: false },
			);

			planModeEnabled = false;
			executionMode = true;
			reconciliationRequested = false;
			restoreActiveTools();
			savedActiveTools = pi.getActiveTools();
			pi.setActiveTools([...savedActiveTools, PROGRESS_TOOL]);
			updateStatus(ctx);
			persistState();
			const leafId = ctx.sessionManager.getLeafId();
			if (leafId) {
				pi.setLabel(leafId, "plan-execution-start");
			}
			pi.sendMessage(
				{
					customType: "plan-mode-execute",
					content: `Execute the plan. Start with: ${todoItems[0].text}`,
					display: true,
				},
				{ triggerTurn: true },
			);
		},
	});

	pi.registerShortcut("alt+p", {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Inactive codemode/deferred tools remain callable, so activation is not a gate.
	// Nested calls emit tool_call too and must pass this allowlist independently.
	pi.on("tool_call", async (event, ctx) => {
		if (!planModeEnabled || ctx.mode !== "tui") return;
		if (!PLAN_MODE_TOOL_NAMES.has(event.toolName)) {
			return {
				block: true,
				reason: `Plan mode is active: tool "${event.toolName}" is not allowlisted. Do not retry through another tool or indirect approach. Describe the intended action as a plan step and wait for the user.`,
			};
		}
		if (event.toolName !== "bash") return;

		const command = event.input.command;
		if (typeof command === "string" && isSafeCommand(command)) {
			if (parseShellCommands(command)?.some((args) => normalizeCommand(args[0]) === "unzip")) {
				event.input.timeout = Math.min(Math.max(Number(event.input.timeout) || 60, 1), 60);
			}
			return;
		}
		if (typeof command === "string") {
			try {
				const prepared = await scratch.prepare(command);
				if (prepared !== null) {
					event.input.command = prepared;
					// Bound scratch command runtime.
					event.input.timeout = Math.min(Math.max(Number(event.input.timeout) || 60, 1), 60);
					return;
				}
			} catch {
				// Filesystem validation failures leave the command blocked.
			}
		}
		blockedBashCallsThisRun++;

		const baseReason = `Plan mode is active: this command is intentionally blocked (not allowlisted).\nDo not retry with a different command, tool, or indirect approach (e.g. cp/mv tricks, chaining, or switching to another tool) to achieve the same effect — describe this as a step in your Plan output instead. (A human can run /plan to exit plan mode; you cannot.)`;

		const escalation =
			blockedBashCallsThisRun >= 2
				? `\n\nYou've now hit this restriction ${blockedBashCallsThisRun} times in this turn. Stop trying different commands or tools — none of them will work. Respond with plan text instead (add/update a numbered step describing the intended action) and wait for the user.`
				: "";

		return {
			block: true,
			reason: `${baseReason}${escalation}\nCommand: ${command}`,
		};
	});

	// Legacy cleanup and one-shot mode notices can rebuild Pi's prompt/tool
	// checkpoint. Normal execution requests leave the transcript unchanged.
	pi.on("context", async (event) => {
		// Always filter stale persistent plan/execution messages from prior sessions
		let messages = event.messages.filter((m) => {
			const msg = m as AgentMessage & { customType?: string };
			if (msg.customType === "plan-mode-context") return false;
			if (msg.customType === "plan-execution-context") return false;
			if (msg.role !== "user") return true;

			const content = msg.content;
			if (typeof content === "string") {
				return !content.includes("[PLAN MODE ACTIVE]");
			}
			if (Array.isArray(content)) {
				return !content.some(
					(c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"),
				);
			}
			return true;
		});

		// Mode was just toggled mid-conversation (via /plan or the shortcut, not at
		// session start): append an ephemeral, one-shot notice for the next LLM call.
		if (pendingModeChangeNotice) {
			messages = [
				...messages,
				{ role: "user" as const, content: pendingModeChangeNotice, timestamp: Date.now() },
			];
			pendingModeChangeNotice = null;
		}

		return { messages };
	});

	// Use a named section so Pi can record prompt deltas instead of a full override.
	pi.on("before_agent_start", async (event, ctx) => {
		// Runs can start from user prompts or extension-triggered custom messages.
		reconciliationRequested = false;
		blockedBashCallsThisRun = 0;

		// Never activate in non-TUI runs (see session_start) — there's no human
		// able to run /execute, /plan, or answer questionnaire prompts, so a
		// headless sub-agent forced into "just describe a Plan" mode can never
		// actually finish its task.
		delete event.systemPromptOptions.sections.plan_execution;
		if (!planModeEnabled || ctx.mode !== "tui") {
			delete event.systemPromptOptions.sections.plan_mode;
			if (executionMode && ctx.mode === "tui" && todoItems.length > 0) {
				event.systemPromptOptions.sections.plan_execution = EXECUTION_INSTRUCTIONS;
				const todoList = todoItems.map((t) => `${t.step}. [${t.completed ? "x" : " "}] ${t.text}`).join("\n");
				// Pi persists this snapshot once per prompt. Tool results carry later
				// updates without rewriting earlier prompt or tool transitions.
				return { message: {
					customType: "plan-execution-status",
					content: `[Plan execution status]\n${todoList}`,
					display: false,
				} };
			}
			return;
		}

		const toolList = PLAN_MODE_TOOLS.join(", ");
		event.systemPromptOptions.sections.plan_mode = `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis.

Restrictions:
- Available tools: ${toolList}
- File modifications are disabled (edit and write are not available)
- Bash is restricted to inspection commands and the scratch exceptions below
- Session scratch root: ${scratch.root}
- mktemp -d creates a private subdirectory beneath that root (no substitutions)
- Approved gh api GET or curl GET/HEAD downloads may use one stdout redirect
  to a new absolute file beneath that root; existing files cannot be overwritten
- Use unzip -l or unzip -Z1 to list ZIPs, and unzip -p ZIP MEMBER to read text
- No general extraction, checkout writes, or writes elsewhere under /tmp

This restriction is in effect right now, regardless of what tool access you had earlier in
this same conversation (e.g. during a previous plan-execution phase). Do not assume write
access is still available, or has been restored, because it worked in an earlier turn —
plan mode can be toggled on and off mid-conversation, and the current tool list and any
"blocked" tool results always take precedence over conversation history. If a tool call is
blocked, stop immediately: do not retry with a different command, a different tool, or an
indirect workaround to reach the same effect. Just add or update a step in your plan.

Ask clarifying questions using the questionnaire tool.
Use the web_search and web_fetch tools for web research.

Create a detailed numbered plan under a "Plan:" header:

Plan:
1. First step description
2. Second step description
...

Describe project changes as plan steps. Only the scratch exceptions above may write files.`;
	});

	// Set contextual working message during planning and execution
	pi.on("turn_start", async (_event, ctx) => {
		if (planModeEnabled && !executionMode) {
			ctx.ui.setWorkingMessage("Planning…");
			return;
		}
		if (!executionMode || todoItems.length === 0) return;
		const nextStep = todoItems.find((t) => !t.completed);
		if (nextStep) {
			ctx.ui.setWorkingMessage(`Executing step ${nextStep.step}: ${nextStep.text}…`);
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		if (planModeEnabled || executionMode) ctx.ui.setWorkingMessage();
	});

	// Another extension can request a continuation after our boundary handler.
	// Clear its tentative notification when that next low-level run starts.
	pi.on("agent_start", async () => { pendingPlanNotification = null; });

	pi.on("agent_before_settle", async (event, ctx) => {
		pendingPlanNotification = null;
		if (ctx.mode !== "tui" || event.outcome !== "completed") return;
		if (planModeEnabled) {
			if (event.continue || event.context.pendingMessages.length > 0) return;
			const lastAssistant = [...event.context.contextMessages].reverse().find(isAssistantMessage);
			if (!lastAssistant || lastAssistant.stopReason !== "stop") return;
			const text = getTextContent(lastAssistant);
			const extracted = extractTodoItems(text);
			if (extracted.length > 0) {
				todoItems = extracted;
				const leafId = ctx.sessionManager.getLeafId();
				if (leafId) pi.setLabel(leafId, `plan-${todoItems.length}-steps`);
				pendingPlanNotification = {
					message: `Plan extracted (${todoItems.length} steps). Use /execute to run, or keep exploring.`,
					level: "info",
				};
				return { entries: [...event.entries, {
					type: "custom" as const, customType: "plan-mode", data: stateSnapshot(),
				}] };
			}
			if (todoItems.length > 0 && (text.match(/^\s*\d+[.)]\s+/gm)?.length ?? 0) >= 2) {
				pendingPlanNotification = {
					message: `Plan tracker could not parse an update from that response (no "Plan:" header detected). Still tracking the previous ${todoItems.length}-step plan. Ask for a clean "Plan:" restatement before running /execute, or run /execute to use the last tracked plan.`,
					level: "warning",
				};
			}
			return;
		}
		if (!executionMode) return;
		finishExecution(ctx);
		if (!executionMode || reconciliationRequested || event.continue || !event.context.canContinue) return;
		reconciliationRequested = true;
		const remaining = todoItems.filter((t) => !t.completed).map((t) => `${t.step}. ${t.text}`).join("\n");
		return {
			entries: [...event.entries, {
				type: "custom_message" as const,
				customType: "plan-reconciliation",
				content: `Reconcile the remaining plan steps with work already performed:\n${remaining}\n\nUse plan_progress to record only verified completions, with evidence. Do not do new work merely to clear the checklist. Leave unfinished steps unchecked and explain blockers or remaining work. This is the only automatic reconciliation pass.`,
				display: false,
			}],
			continue: true,
		};
	});

	// Settlement is notification-only. The boundary above persists extraction.
	pi.on("agent_settled", async (event, ctx) => {
		const notification = pendingPlanNotification;
		pendingPlanNotification = null;
		if (event.aborted || !planModeEnabled || ctx.mode !== "tui" || !notification) return;
		updateStatus(ctx);
		ctx.ui.notify(notification.message, notification.level);
	});

	// Snapshots, including legacy snapshots, are authoritative. Do not replay
	// prose or markers from other plans or abandoned branches.
	function restoreState(ctx: ExtensionContext): void {
		planModeEnabled = ctx.mode === "tui";
		executionMode = false;
		todoItems = [];
		reconciliationRequested = false;
		pendingPlanNotification = null;
		pendingModeChangeNotice = null;
		const previousTools = savedActiveTools ?? pi.getActiveTools().filter((name) => name !== PROGRESS_TOOL);
		savedActiveTools = null;
		if (ctx.mode !== "tui") {
			pi.setActiveTools(previousTools);
			updateStatus(ctx);
			return;
		}
		const entries = ctx.sessionManager.getBranch();
		const state = entries
			.filter((e) => e.type === "custom" && e.customType === "plan-mode")
			.pop() as { data?: { enabled: boolean; todos?: TodoItem[]; executing?: boolean; savedActiveTools?: string[] | null } } | undefined;
		if (state?.data) {
			planModeEnabled = state.data.enabled ?? true;
			todoItems = (state.data.todos ?? []).map((item) => ({ ...item }));
			executionMode = !planModeEnabled && (state.data.executing ?? false);
		}
		if (planModeEnabled) {
			savedActiveTools = state?.data?.savedActiveTools ?? previousTools;
			pi.setActiveTools(PLAN_MODE_TOOLS);
		} else if (executionMode) {
			savedActiveTools = state?.data?.savedActiveTools ?? previousTools;
			pi.setActiveTools([...savedActiveTools, PROGRESS_TOOL]);
		} else {
			pi.setActiveTools(previousTools);
		}
		updateStatus(ctx);
	}

	pi.on("session_start", async (_event, ctx) => restoreState(ctx));
	pi.on("session_tree", async (_event, ctx) => restoreState(ctx));
}
