/**
 * Question — the agent asks the user a question and waits for the answer.
 *
 * The model calls `question` with a question and optional choices. In TUI
 * mode the user picks with ↑/↓/Enter, or types a custom answer; the answer
 * comes back as the tool result. Outside the TUI (print/rpc, subagents) the
 * tool returns a notice so the agent can put the question in its reply
 * instead of hanging.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	Text,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface OptionWithDesc {
	label: string;
	description?: string;
}

interface QuestionDetails {
	question: string;
	options: string[];
	answer: string | null;
}

const OptionSchema = Type.Object({
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below the label" })),
});

const QuestionParams = Type.Object({
	question: Type.String({ description: "The question to ask the user" }),
	options: Type.Optional(
		Type.Array(OptionSchema, { description: "Choices for the user to pick from" }),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "question",
		label: "Question",
		description:
			"Ask the user a question and wait for their answer. Use when a decision or piece of information only the user can provide is blocking the task. Provide 2-5 concise options when the answer space is limited; the user can always type a custom answer.",
		// Asks the user; never callable from a codemode script.
		exposure: "model-only",
		promptSnippet: "Ask the user a question and wait for their answer before proceeding",
		promptGuidelines: [
			"Use question when the user's input is required to proceed (a choice, a missing detail, a confirmation). Ask one question at a time and keep it short.",
		],
		parameters: QuestionParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const options = (params.options ?? []).map((o) => o.label);

			if (ctx.mode !== "tui" || !ctx.hasUI) {
				return {
					content: [
						{
							type: "text",
							text: `The user cannot answer interactively right now. Ask this in your reply instead:\n${params.question}${
								options.length ? `\nOptions: ${options.join(", ")}` : ""
							}`,
						},
					],
					details: { question: params.question, options, answer: null } satisfies QuestionDetails,
				};
			}

			const allOptions: (OptionWithDesc & { isOther?: boolean })[] = [
				...(params.options ?? []),
				{ label: "Type something.", isOther: true },
			];

			const result = await ctx.ui.custom<{ answer: string; wasCustom: boolean; index?: number } | null>(
				(tui, theme, _kb, done) => {
					let optionIndex = 0;
					let editMode = false;
					let cachedLines: string[] | undefined;

					const editorTheme: EditorTheme = {
						borderColor: (s) => theme.fg("accent", s),
						selectList: {
							selectedPrefix: (t) => theme.fg("accent", t),
							selectedText: (t) => theme.fg("accent", t),
							description: (t) => theme.fg("muted", t),
							scrollInfo: (t) => theme.fg("dim", t),
							noMatch: (t) => theme.fg("warning", t),
						},
					};
					const editor = new Editor(tui, editorTheme);

					editor.onSubmit = (value) => {
						const trimmed = value.trim();
						if (trimmed) {
							done({ answer: trimmed, wasCustom: true });
						} else {
							editMode = false;
							editor.setText("");
							refresh();
						}
					};

					function refresh() {
						cachedLines = undefined;
						tui.requestRender();
					}

					function handleInput(data: string) {
						if (editMode) {
							if (matchesKey(data, Key.escape)) {
								editMode = false;
								editor.setText("");
								refresh();
								return;
							}
							editor.handleInput(data);
							refresh();
							return;
						}
						if (matchesKey(data, Key.up)) {
							optionIndex = Math.max(0, optionIndex - 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.down)) {
							optionIndex = Math.min(allOptions.length - 1, optionIndex + 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.enter)) {
							const selected = allOptions[optionIndex];
							if (selected.isOther) {
								editMode = true;
								refresh();
							} else {
								done({ answer: selected.label, wasCustom: false, index: optionIndex + 1 });
							}
							return;
						}
						if (matchesKey(data, Key.escape)) {
							done(null);
						}
					}

					function render(width: number): string[] {
						if (cachedLines) return cachedLines;
						const lines: string[] = [];
						const renderWidth = Math.max(1, width);

						function addWrapped(text: string) {
							lines.push(...wrapTextWithAnsi(text, renderWidth));
						}
						function addWrappedWithPrefix(prefix: string, text: string) {
							const prefixWidth = visibleWidth(prefix);
							if (prefixWidth >= renderWidth) {
								addWrapped(prefix + text);
								return;
							}
							const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
							const continuationPrefix = " ".repeat(prefixWidth);
							for (let i = 0; i < wrapped.length; i++) {
								lines.push(`${i === 0 ? prefix : continuationPrefix}${wrapped[i]}`);
							}
						}

						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
						addWrappedWithPrefix(" ", theme.fg("text", params.question));
						lines.push("");
						for (let i = 0; i < allOptions.length; i++) {
							const opt = allOptions[i];
							const selected = i === optionIndex;
							const isOther = opt.isOther === true;
							const prefix = selected ? theme.fg("accent", "> ") : "  ";
							const label = `${i + 1}. ${opt.label}${isOther && editMode ? " ✎" : ""}`;
							const color = selected || (isOther && editMode) ? "accent" : "text";
							addWrappedWithPrefix(prefix, theme.fg(color, label));
							if (opt.description) {
								addWrappedWithPrefix("     ", theme.fg("muted", opt.description));
							}
						}
						if (editMode) {
							lines.push("");
							addWrappedWithPrefix(" ", theme.fg("muted", "Your answer:"));
							for (const line of editor.render(Math.max(1, renderWidth - 2))) {
								lines.push(` ${line}`);
							}
						}
						lines.push("");
						addWrappedWithPrefix(
							" ",
							theme.fg(
								"dim",
								editMode ? "Enter to submit • Esc to go back" : "↑↓ navigate • Enter to select • Esc to cancel",
							),
						);
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));

						cachedLines = lines;
						return lines;
					}

					return {
						render,
						invalidate: () => {
							cachedLines = undefined;
						},
						handleInput,
					};
				},
			);

			if (!result) {
				return {
					content: [{ type: "text", text: "User cancelled the question. Do not guess; ask again later or proceed without it." }],
					details: { question: params.question, options, answer: null } satisfies QuestionDetails,
				};
			}
			const display = result.wasCustom
				? `User wrote: ${result.answer}`
				: `User selected: ${result.index}. ${result.answer}`;
			return {
				content: [{ type: "text", text: display }],
				details: { question: params.question, options, answer: result.answer } satisfies QuestionDetails,
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("question ")) + theme.fg("muted", args.question ?? "");
			const opts = Array.isArray(args.options) ? args.options : [];
			if (opts.length) {
				const numbered = [...opts.map((o: OptionWithDesc) => o.label), "Type something."]
					.map((o, i) => `${i + 1}. ${o}`)
					.join(", ");
				text += `\n${theme.fg("dim", `  Options: ${numbered}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.answer === null) {
				return new Text(theme.fg("warning", "Cancelled / not answerable"), 0, 0);
			}
			return new Text(theme.fg("success", "✓ ") + theme.fg("accent", details.answer), 0, 0);
		},
	});
}
