/**
 * subagent - run one self-contained task in a fresh pi session.
 *
 * The child is an in-process AgentSession created the same way the CLI creates
 * one: default resource discovery, the default system prompt, and the usual
 * AGENTS.md files for the working directory. It sees nothing of the parent's
 * conversation, so the task must stand on its own.
 *
 * Two modes. With `background: false` (or absent) the tool blocks until the
 * child is done and returns its answer, exactly as before. With
 * `background: true` the tool returns a handle at once, the child keeps
 * running in-process, and when it finishes the parent session is woken with
 * the child's answer as a follow-up message. A companion `subagents` tool
 * lists running background children and stops them by id.
 *
 * The tool result carries `details.results[]` (agent, task, messages, exitCode,
 * stopReason, stderr, model, finished). T3 Code reads that array to render a
 * native subagent node, so the shape matters more than the text content does.
 * `messages` is the child's whole transcript, tool calls and tool results
 * included, so a renderer can show more than the final answer.
 */

import {
	type AgentSession,
	createAgentSession,
	type ExtensionAPI,
	type ExtensionToolContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { resolveRole, type Role } from "../custom-tooling/src/model-roles.ts";

/** Above this the model-facing text is cut; the full messages stay in details. */
const MAX_RESULT_CHARS = 20_000;
/** Wall clock cap for a background child. The timer ends it and reports. */
const BACKGROUND_TIMEOUT_MS = 30 * 60 * 1000;

interface SubagentResult {
	agent: string;
	task: string;
	messages: Message[];
	/** True once the child run has ended, so a renderer can tell running from done. */
	finished: boolean;
	exitCode: number;
	stopReason?: string;
	stderr: string;
	model?: string;
	errorMessage?: string;
	/** Handle of a background child. Absent on foreground runs. */
	id?: string;
}

interface SubagentDetails {
	results: SubagentResult[];
}

interface BackgroundChild {
	id: string;
	task: string;
	startedAt: number;
	session: AgentSession;
	result: SubagentResult;
	dispose: () => void;
	timeout: ReturnType<typeof setTimeout>;
	settled: boolean;
	/** True when stopped by the user or torn down with the session: settle quietly. */
	stopped: boolean;
	timedOut: boolean;
}

function modelLabel(model: Model<Api> | undefined): string | undefined {
	return model === undefined ? undefined : `${model.provider}/${model.id}`;
}

/**
 * Resolve a `provider/id` or a bare model id to one of the models this session
 * knows. An empty or unknown reference resolves to undefined, which keeps the
 * parent's model, so a typo never fails the call.
 */
function resolveModel(reference: string | undefined, ctx: ExtensionToolContext): Model<Api> | undefined {
	const text = reference?.trim();
	if (!text) return undefined;
	const registry = ctx.modelRegistry;
	const slash = text.indexOf("/");
	if (slash > 0) {
		const explicit = registry.find(text.slice(0, slash), text.slice(slash + 1));
		if (explicit !== undefined) return explicit;
	}
	const matches = registry.getAll().filter((model) => model.id === text);
	return (
		matches.find((model) => registry.hasConfiguredAuth(model)) ??
		matches.find((model) => model.provider === ctx.model?.provider) ??
		matches[0]
	);
}

/**
 * Resolve a usage role through the shared models file, then find its model in
 * this session's registry. selection.model carries the provider prefix too
 * (opencode-go/<id>), so try that split first and fall back to the bare model
 * id. A missing file or model keeps the session model and says so, the way an
 * unknown model reference did before.
 */
function resolveRoleModel(
	role: Role,
	ctx: ExtensionToolContext,
): { model: Model<Api> | undefined; note: string | undefined } {
	let selection: { provider: string; model: string };
	try {
		selection = resolveRole(role);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			model: undefined,
			note: `Model role "${role}" could not be resolved (${detail}); the child ran on ${modelLabel(ctx.model) ?? "the session default model"}.`,
		};
	}
	const slash = selection.model.indexOf("/");
	const bareId = slash > 0 ? selection.model.slice(slash + 1) : selection.model;
	const model =
		resolveModel(selection.model, ctx) ??
		(bareId !== selection.model ? resolveModel(bareId, ctx) : undefined);
	if (model === undefined) {
		const wanted = `${selection.provider}/${selection.model}`;
		return {
			model: undefined,
			note: `Model role "${role}" resolved to "${wanted}", which is not available here; the child ran on ${modelLabel(ctx.model) ?? "the session default model"}.`,
		};
	}
	return { model, note: undefined };
}

function assistantText(messages: Message[]): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim();
		if (text) return text;
	}
	return "";
}

function cap(text: string): string {
	if (text.length <= MAX_RESULT_CHARS) return text;
	return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[Output truncated: ${text.length - MAX_RESULT_CHARS} characters omitted. Full output preserved in tool details.]`;
}

/** First line of a text, shortened for one-line handles and list rows. */
function oneLine(text: string, max = 120): string {
	const line = text.split("\n", 1)[0]?.trim() ?? "";
	return line.length <= max ? line : `${line.slice(0, max)}...`;
}

/**
 * Start the child session and subscribe its transcript. The caller runs
 * `session.prompt(task)` and owns settling. Nesting is refused here, where
 * the child's tools are decided: the child never gets a `subagent` tool, so
 * it cannot start a grandchild no matter what its prompt says.
 */
async function startChildSession(args: {
	agent: string;
	task: string;
	model: Model<Api> | undefined;
	thinkingLevel: ExtensionToolContext["thinkingLevel"];
	cwd: string;
	id?: string;
	onMessage?: () => void;
}): Promise<{ session: AgentSession; result: SubagentResult; dispose: () => void }> {
	const result: SubagentResult = {
		agent: args.agent,
		task: args.task,
		messages: [],
		finished: false,
		exitCode: 0,
		stderr: "",
		model: modelLabel(args.model),
	};
	if (args.id !== undefined) result.id = args.id;

	const created = await createAgentSession({
		cwd: args.cwd,
		model: args.model,
		thinkingLevel: args.thinkingLevel,
		sessionManager: SessionManager.inMemory(),
		// The child must not spawn grandchildren.
		excludeTools: ["subagent", "subagents"],
	});
	const session = created.session;

	// The transcript is append-only here: compaction may rewrite what the
	// child sends to its model, but a renderer wants everything it did.
	const unsubscribe = session.subscribe((event) => {
		if (event.type !== "message_end") return;
		const message = event.message;
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return;
		result.messages.push(message);
		if (message.role === "assistant") {
			// Only the last assistant message counts, so a retried provider error does not linger.
			result.model = `${message.provider}/${message.model}`;
			result.stopReason = message.stopReason;
			result.errorMessage = message.errorMessage;
		}
		args.onMessage?.();
	});

	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		unsubscribe();
		session.dispose();
	};

	return {
		session,
		result,
		dispose,
	};
}

function finishResult(result: SubagentResult): { failed: boolean; answer: string } {
	result.finished = true;
	const failed =
		result.errorMessage !== undefined ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		assistantText(result.messages).length === 0;
	if (failed) result.exitCode = 1;
	const output = assistantText(result.messages);
	return { failed, answer: output || result.errorMessage || result.stopReason || "(no output)" };
}

export default function subagent(pi: ExtensionAPI) {
	const backgroundChildren = new Map<string, BackgroundChild>();
	let nextBackgroundId = 1;

	/** Abort every running child without waking the session. The session is going away. */
	const shutdownChildren = () => {
		for (const child of backgroundChildren.values()) {
			child.stopped = true;
			child.settled = true;
			clearTimeout(child.timeout);
			child.session.abort().then(undefined, () => undefined);
			child.dispose();
		}
		backgroundChildren.clear();
	};
	pi.on("session_shutdown", () => {
		shutdownChildren();
	});

	/** Settle a background child exactly once and wake the parent with a follow-up. */
	const settleBackgroundChild = (child: BackgroundChild, modelNote: string | undefined) => {
		if (child.settled) return;
		child.settled = true;
		clearTimeout(child.timeout);
		child.dispose();
		backgroundChildren.delete(child.id);

		// The stop call already answered a stopped child. Stay quiet.
		if (child.stopped) return;

		if (child.timedOut) {
			child.result.exitCode = 1;
			child.result.stopReason = "timeout";
			child.result.errorMessage ??= "Subagent timed out after 30 minutes and was stopped.";
		}
		const { failed, answer } = finishResult(child.result);
		const head = `Subagent ${child.id} ${child.timedOut ? "timed out after 30 minutes and was stopped" : failed ? `failed (exit ${child.result.exitCode}${child.result.stopReason ? `, ${child.result.stopReason}` : ""})` : "done"}: ${oneLine(child.task)}`;
		const text = modelNote === undefined ? answer : `${modelNote}\n\n${answer}`;
		pi.sendMessage(
			{
				customType: "subagent-result",
				content: `${head}\n\n${cap(text)}`,
				display: true,
				details: { results: [child.result] } satisfies SubagentDetails,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run one self-contained task in a fresh pi session and return its final answer.",
			"The child starts with an empty conversation: it cannot see this conversation, so put everything the task needs in the task text.",
			"It runs in the same working directory with its own system prompt.",
			"Use it to keep a long side investigation out of this context window.",
			"Pass role fast_worker, deep_worker, reviewer or visual; the role picks the model, never a model name.",
			"Pass background true to return a handle at once while the child keeps running; its answer arrives as a follow-up message. Omit it to wait for the answer in this turn.",
		].join(" "),
		parameters: Type.Object({
			task: Type.String({
				description: "Self-contained instructions for the child session, including any context it needs.",
			}),
			agent: Type.Optional(
				Type.String({
					description:
						'Label recorded as the child agent. The child always runs in-process on pi; the label only names the run. Defaults to "pi".',
				}),
			),
			role: Type.Union(
				[
					Type.Literal("fast_worker"),
					Type.Literal("deep_worker"),
					Type.Literal("reviewer"),
					Type.Literal("visual"),
				],
				{
					description:
						"Model role for the child: fast_worker for scoped edits, boilerplate and test runs; deep_worker for complex multi-step logic, heavy debugging and multi-file refactors; reviewer for fresh-context architectural and edge-case audits across the codebase; visual for frontend and computer-use work.",
				},
			),
			background: Type.Optional(
				Type.Boolean({
					description:
						"Return a handle at once and wake this session with a follow-up when the child finishes. Omit or set false to wait for the answer in this turn.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const task = params.task;
			const agent = typeof params.agent === "string" && params.agent.trim() ? params.agent.trim() : "pi";
			const role = params.role as Role;
			const resolved = resolveRoleModel(role, ctx);
			const model = resolved.model ?? ctx.model;
			const modelNote = resolved.note;

			if (params.background === true) {
				const id = `sub-${nextBackgroundId++}`;
				const startedAt = Date.now();
				const started = await startChildSession({
					agent,
					task,
					model,
					thinkingLevel: ctx.thinkingLevel,
					cwd: ctx.cwd,
					id,
				});
				const child: BackgroundChild = {
					id,
					task,
					startedAt,
					session: started.session,
					result: started.result,
					dispose: started.dispose,
					timeout: setTimeout(() => {
						child.timedOut = true;
						child.session.abort().then(undefined, () => undefined);
						// If the run ignores the abort and never settles, release the slot anyway.
						setTimeout(() => {
							if (!child.settled) {
								child.result.errorMessage ??=
									"Subagent timed out and did not stop after abort; its slot was released.";
								settleBackgroundChild(child, modelNote);
							}
						}, 30_000);
					}, BACKGROUND_TIMEOUT_MS),
					settled: false,
					stopped: false,
					timedOut: false,
				};
				backgroundChildren.set(id, child);
				void (async () => {
					try {
						await child.session.prompt(task);
					} catch (error) {
						child.result.exitCode = 1;
						child.result.errorMessage = error instanceof Error ? error.message : String(error);
					}
					settleBackgroundChild(child, modelNote);
				})();

				const details = (): SubagentDetails => ({ results: [child.result] });
				return {
					content: [
						{
							type: "text",
							text: `Subagent ${id} started (${agent}/${modelLabel(model) ?? "default model"}, ${new Date(startedAt).toISOString()}): ${oneLine(task)}. It runs in the background; its answer arrives as a follow-up message.`,
						},
					],
					details: details(),
				};
			}

			const started = await startChildSession({
				agent,
				task,
				model,
				thinkingLevel: ctx.thinkingLevel,
				cwd: ctx.cwd,
				onMessage: () =>
					onUpdate?.({
						content: [{ type: "text", text: assistantText(started.result.messages) || "(running...)" }],
						details: { results: [started.result] } satisfies SubagentDetails,
					}),
			});
			const result = started.result;
			const details = (): SubagentDetails => ({ results: [result] });
			const emit = () =>
				onUpdate?.({
					content: [{ type: "text", text: assistantText(result.messages) || "(running...)" }],
					details: details(),
				});

			let session: AgentSession | undefined = started.session;
			const abort = () => {
				void session?.abort();
			};

			try {
				if (signal?.aborted) throw new Error("Subagent was aborted before starting");
				signal?.addEventListener("abort", abort, { once: true });

				emit();
				await session.prompt(task);
			} catch (error) {
				result.exitCode = 1;
				result.errorMessage = error instanceof Error ? error.message : String(error);
				if (signal?.aborted) result.stopReason = "aborted";
			} finally {
				signal?.removeEventListener("abort", abort);
				started.dispose();
				session = undefined;
			}

			const { failed, answer } = finishResult(result);
			const text = modelNote === undefined ? answer : `${modelNote}\n\n${answer}`;
			return {
				content: [{ type: "text", text: cap(text) }],
				details: details(),
				...(failed ? { isError: true as const } : {}),
			};
		},
	});

	pi.registerTool({
		name: "subagents",
		label: "Subagents",
		description: [
			"List running background subagents. Pass stop with a child id to end it.",
			"With no arguments it lists what is running: id, agent, model, start time, task.",
		].join(" "),
		parameters: Type.Object({
			stop: Type.Optional(
				Type.String({
					description: "End the running background child with this id. It is aborted and reports nothing further.",
				}),
			),
		}),

		async execute(_toolCallId, params) {
			const snapshot = () =>
				[...backgroundChildren.values()].map((child) => ({
					id: child.id,
					agent: child.result.agent,
					model: child.result.model,
					startedAt: new Date(child.startedAt).toISOString(),
					task: child.task,
				}));
			const stopId = typeof params.stop === "string" ? params.stop.trim() : "";
			if (stopId) {
				const child = backgroundChildren.get(stopId);
				if (child === undefined) {
					const known = [...backgroundChildren.keys()].join(", ") || "none";
					return {
						content: [{ type: "text", text: `No running subagent ${stopId}. Running: ${known}.` }],
						details: { children: snapshot() },
						isError: true as const,
					};
				}
				child.stopped = true;
				clearTimeout(child.timeout);
				try {
					await child.session.abort();
				} catch (error) {
					child.result.errorMessage = error instanceof Error ? error.message : String(error);
				}
				child.dispose();
				backgroundChildren.delete(stopId);
				// The abort settles the child's prompt; settleBackgroundChild stays
				// quiet for a stopped child and only releases its slot.
				child.settled = true;
				return {
					content: [{ type: "text", text: `Subagent ${stopId} stopped.` }],
					details: { children: snapshot() },
				};
			}

			if (backgroundChildren.size === 0) {
				return { content: [{ type: "text", text: "No background subagents running." }], details: { children: [] } };
			}
			const lines = [...backgroundChildren.values()].map(
				(child) =>
					`${child.id} | ${child.result.agent}/${child.result.model ?? "default model"} | started ${new Date(child.startedAt).toISOString()} | ${oneLine(child.task, 80)}`,
			);
			return {
				content: [{ type: "text", text: `Running background subagents (${backgroundChildren.size}):\n${lines.join("\n")}` }],
				details: { children: snapshot() },
			};
		},
	});
}
