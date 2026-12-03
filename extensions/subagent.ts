/**
 * subagent - run one self-contained task in a fresh pi session.
 *
 * The child is an in-process AgentSession created the same way the CLI creates
 * one: default resource discovery, the default system prompt, and the usual
 * AGENTS.md files for the working directory. It sees nothing of the parent's
 * conversation, so the task must stand on its own.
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

/** Above this the model-facing text is cut; the full messages stay in details. */
const MAX_RESULT_CHARS = 20_000;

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
}

interface SubagentDetails {
	results: SubagentResult[];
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

export default function subagent(pi: ExtensionAPI) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run one self-contained task in a fresh pi session and return its final answer.",
			"The child starts with an empty conversation: it cannot see this conversation, so put everything the task needs in the task text.",
			"It runs in the same working directory with the usual tools and its own system prompt.",
			"Use it to keep a long side investigation out of this context window.",
		].join(" "),
		parameters: Type.Object({
			task: Type.String({
				description: "Self-contained instructions for the child session, including any context it needs.",
			}),
			model: Type.Optional(
				Type.String({
					description:
						'Model for the child as "provider/id" or a bare model id, for example "anthropic/claude-opus-4-5" or "gpt-6-luna". Omit it to use this session\'s model. An unknown value also keeps this session\'s model.',
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const task = params.task;
			const requested = typeof params.model === "string" ? params.model.trim() : "";
			const override = resolveModel(requested, ctx);
			const model = override ?? ctx.model;
			const modelNote =
				requested && override === undefined
					? `Requested model "${requested}" is not available here; the child ran on ${modelLabel(model) ?? "the session default model"}.`
					: undefined;
			const result: SubagentResult = {
				agent: "pi",
				task,
				messages: [],
				finished: false,
				exitCode: 0,
				stderr: "",
				model: modelLabel(model),
			};
			const details = (): SubagentDetails => ({ results: [result] });
			const emit = () =>
				onUpdate?.({
					content: [{ type: "text", text: assistantText(result.messages) || "(running...)" }],
					details: details(),
				});

			let session: AgentSession | undefined;
			let unsubscribe: (() => void) | undefined;
			const abort = () => {
				void session?.abort();
			};

			try {
				const created = await createAgentSession({
					cwd: ctx.cwd,
					model,
					thinkingLevel: ctx.thinkingLevel,
					sessionManager: SessionManager.inMemory(),
					// The child must not spawn grandchildren.
					excludeTools: ["subagent"],
				});
				session = created.session;

				// The transcript is append-only here: compaction may rewrite what the
				// child sends to its model, but a renderer wants everything it did.
				unsubscribe = session.subscribe((event) => {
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
					emit();
				});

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
				unsubscribe?.();
				session?.dispose();
			}

			result.finished = true;
			const failed =
				result.errorMessage !== undefined ||
				result.stopReason === "error" ||
				result.stopReason === "aborted" ||
				assistantText(result.messages).length === 0;
			if (failed) result.exitCode = 1;

			const output = assistantText(result.messages);
			const answer = output || result.errorMessage || result.stopReason || "(no output)";
			const text = modelNote === undefined ? answer : `${modelNote}\n\n${answer}`;
			return {
				content: [{ type: "text", text: cap(text) }],
				details: details(),
				...(failed ? { isError: true as const } : {}),
			};
		},
	});
}
