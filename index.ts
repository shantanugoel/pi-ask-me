import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Editor, type EditorTheme, Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { randomUUID } from "node:crypto";

interface AskMeOption {
	value: string;
	label: string;
	description?: string;
}

interface AskMeQuestion {
	id: string;
	label?: string;
	prompt: string;
	options: AskMeOption[];
	allowCustom?: boolean;
	allowChat?: boolean;
}

interface AskMeParams {
	title?: string;
	overview?: string;
	details?: string;
	questions: AskMeQuestion[];
	resumeId?: string;
}

interface NormalizedQuestion extends AskMeQuestion {
	label: string;
	allowCustom: boolean;
	allowChat: boolean;
}

interface AskMeAnswer {
	id: string;
	value: string;
	label: string;
	wasCustom: boolean;
	index?: number;
}

interface AskMeResultDetails {
	title?: string;
	overview?: string;
	details?: string;
	questions: NormalizedQuestion[];
	answers: AskMeAnswer[];
	cancelled: boolean;
	pausedForChat?: boolean;
	resumeId?: string;
}

type AskMeStateStatus = "open" | "resuming" | "closed";

interface AskMeStateEntry {
	resumeId: string;
	status: AskMeStateStatus;
	originLeafId: string | null;
	answers: AskMeAnswer[];
	currentTab: number;
	chatQuestionId?: string;
	params: AskMeParams;
	updatedAt: number;
}

type RenderOption =
	| (AskMeOption & { kind: "option" })
	| { kind: "custom"; label: string }
	| { kind: "chat"; label: string };

type AskMeUiResult =
	| { action: "submit"; answers: AskMeAnswer[]; currentTab: number }
	| { action: "chat"; answers: AskMeAnswer[]; currentTab: number; questionId: string }
	| { action: "cancel" };

const AskMeOptionSchema = Type.Object({
	value: Type.String({ description: "The value returned when selected" }),
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below label" })),
});

const AskMeQuestionSchema = Type.Object({
	id: Type.String({ description: "Unique identifier for this question" }),
	label: Type.Optional(Type.String({ description: "Short label for the tab bar (defaults to Q1, Q2...)" })),
	prompt: Type.String({ description: "The question text" }),
	options: Type.Array(AskMeOptionSchema, { description: "Options to choose from" }),
	allowCustom: Type.Optional(Type.Boolean({ description: "Allow a custom answer option (default: true)" })),
	allowChat: Type.Optional(Type.Boolean({ description: "Allow a chat option (default: true)" })),
});

const AskMeParamsSchema = Type.Object({
	title: Type.Optional(Type.String({ description: "Optional title" })),
	overview: Type.Optional(Type.String({ description: "Short overview context" })),
	details: Type.Optional(Type.String({ description: "Additional details" })),
	questions: Type.Array(AskMeQuestionSchema, { description: "Questions to ask" }),
	resumeId: Type.Optional(Type.String({ description: "Resume a paused ask-me session" })),
});

function normalizeQuestions(questions: AskMeQuestion[]): NormalizedQuestion[] {
	return questions.map((question, index) => ({
		...question,
		label: question.label || `Q${index + 1}`,
		allowCustom: question.allowCustom !== false,
		allowChat: question.allowChat !== false,
	}));
}

function buildStoredParams(params: AskMeParams, questions: NormalizedQuestion[]): AskMeParams {
	return {
		title: params.title,
		overview: params.overview,
		details: params.details,
		questions: questions.map((question) => ({
			id: question.id,
			label: question.label,
			prompt: question.prompt,
			options: question.options,
			allowCustom: question.allowCustom,
			allowChat: question.allowChat,
		})),
	};
}

function getLatestAskMeState(entries: Array<{ type: string; customType?: string; data?: unknown }>, resumeId: string) {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== "ask_me_state") continue;
		const data = entry.data as Partial<AskMeStateEntry> | undefined;
		if (data?.resumeId === resumeId) return data as AskMeStateEntry;
	}
	return undefined;
}

function getOpenAskMeStates(entries: Array<{ type: string; customType?: string; data?: unknown }>) {
	const latest = new Map<string, AskMeStateEntry>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== "ask_me_state") continue;
		const data = entry.data as Partial<AskMeStateEntry> | undefined;
		if (!data?.resumeId) continue;
		latest.set(data.resumeId, data as AskMeStateEntry);
	}
	return Array.from(latest.values()).filter((state) => (state.status ?? "open") === "open");
}

function createResumeId() {
	return randomUUID().slice(0, 8);
}

function findQuestionLabel(questions: NormalizedQuestion[], id: string) {
	return questions.find((question) => question.id === id)?.label ?? id;
}

type ResumeMode = "unchanged" | "summary-as-answer" | "summary-as-context-restart";

function findBranchSummary(
	entries: Array<{ type: string; id?: string; summary?: string }>,
	getLabel: (id: string) => string | undefined,
	label: string,
) {
	let fallback: string | undefined;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry.type !== "branch_summary") continue;
		const summaryEntry = entry as { id: string; summary?: string };
		if (!summaryEntry.id || typeof summaryEntry.summary !== "string") continue;
		fallback = summaryEntry.summary;
		if (getLabel(summaryEntry.id) === label) return summaryEntry.summary;
	}
	return fallback;
}

function parseResumeArgs(args?: string): { mode?: ResumeMode; resumeId?: string } {
	if (!args) return {};
	const tokens = args
		.split(/\s+/)
		.map((token) => token.trim())
		.filter(Boolean);

	const modeAliases: Record<string, ResumeMode> = {
		"summary-as-answer": "summary-as-answer",
		"summary-as-context": "summary-as-context-restart",
		"summary-as-context-restart": "summary-as-context-restart",
		"context-restart": "summary-as-context-restart",
		answer: "summary-as-answer",
		context: "summary-as-context-restart",
		unchanged: "unchanged",
		resume: "unchanged",
	};

	let mode: ResumeMode | undefined;
	let resumeId: string | undefined;

	for (const token of tokens) {
		const alias = modeAliases[token];
		if (alias) {
			mode = alias;
			continue;
		}
		if (!resumeId) resumeId = token;
	}

	return { mode, resumeId };
}

async function runWithLoader<T>(
	ctx: ExtensionCommandContext,
	message: string,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
	return ctx.ui.custom<T | null>((tui, theme, _kb, done) => {
		const loader = new BorderedLoader(tui, theme, message);
		loader.onAbort = () => done(null);

		work(loader.signal)
			.then(done)
			.catch(() => done(null));

		return loader;
	});
}

export default function askMeExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_me",
		label: "Ask Me",
		description:
			"Use this whenever you need user decisions or preferences. Prefer this tool over freeform questions. It collects answers in a tabbed TUI, supports custom responses, and provides a chat escape hatch.",
		parameters: AskMeParamsSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				return {
					content: [{ type: "text", text: "Error: UI not available (non-interactive mode)" }],
					details: {
						questions: [],
						answers: [],
						cancelled: true,
					} satisfies AskMeResultDetails,
				};
			}

			if (!params.questions?.length) {
				return {
					content: [{ type: "text", text: "Error: No questions provided" }],
					details: {
						questions: [],
						answers: [],
						cancelled: true,
					} satisfies AskMeResultDetails,
				};
			}

			const questions = normalizeQuestions(params.questions);
			const invalidQuestion = questions.find(
				(question) => question.options.length === 0 && !question.allowCustom && !question.allowChat,
			);
			if (invalidQuestion) {
				return {
					content: [
						{
							type: "text",
							text: `Error: Question "${invalidQuestion.label}" has no options and both allowCustom/allowChat are false`,
						},
					],
					details: {
						questions,
						answers: [],
						cancelled: true,
					} satisfies AskMeResultDetails,
				};
			}

			const storedParams = buildStoredParams(params, questions);
			const entries = ctx.sessionManager.getEntries();
			const resumeState = params.resumeId ? getLatestAskMeState(entries, params.resumeId) : undefined;
			const answers = new Map<string, AskMeAnswer>(
				(resumeState?.answers ?? []).map((answer) => [answer.id, answer]),
			);

			const isMulti = questions.length > 1;
			const totalTabs = isMulti ? questions.length + 1 : questions.length;
			let startTab = resumeState?.currentTab ?? 0;
			if (startTab < 0 || startTab >= totalTabs) startTab = 0;

			const result = await ctx.ui.custom<AskMeUiResult>((tui, theme, _kb, done) => {
				let currentTab = startTab;
				let optionIndex = 0;
				let inputMode = false;
				let inputQuestionId: string | null = null;
				let cachedLines: string[] | undefined;
				let cachedWidth: number | undefined;

				const editorTheme: EditorTheme = {
					borderColor: (s: string) => theme.fg("accent", s),
					selectList: {
						selectedPrefix: (t: string) => theme.fg("accent", t),
						selectedText: (t: string) => theme.fg("accent", t),
						description: (t: string) => theme.fg("muted", t),
						scrollInfo: (t: string) => theme.fg("dim", t),
						noMatch: (t: string) => theme.fg("warning", t),
					},
				};
				const editor = new Editor(tui, editorTheme);

				function refresh() {
					cachedLines = undefined;
					cachedWidth = undefined;
					tui.requestRender();
				}

				function currentQuestion(): NormalizedQuestion | undefined {
					return questions[currentTab];
				}

				function currentOptions(): RenderOption[] {
					const question = currentQuestion();
					if (!question) return [];
					const opts: RenderOption[] = question.options.map((opt) => ({ ...opt, kind: "option" }));
					if (question.allowCustom) {
						opts.push({ kind: "custom", label: "✎ Custom answer" });
					}
					if (question.allowChat) {
						opts.push({ kind: "chat", label: "💬 Chat with agent" });
					}
					return opts;
				}

				function allAnswered() {
					return questions.every((question) => answers.has(question.id));
				}

				function getInitialOptionIndex(question: NormalizedQuestion | undefined): number {
					if (!question) return 0;
					const opts = currentOptions();
					const answer = answers.get(question.id);
					if (!answer) return 0;
					if (answer.wasCustom) {
						const idx = opts.findIndex((opt) => opt.kind === "custom");
						return idx >= 0 ? idx : 0;
					}
					const idx = opts.findIndex(
						(opt) => opt.kind === "option" && opt.value === answer.value,
					);
					return idx >= 0 ? idx : 0;
				}

				function setTab(index: number) {
					currentTab = index;
					optionIndex = getInitialOptionIndex(currentQuestion());
					refresh();
				}

				function advanceAfterAnswer() {
					if (!isMulti) {
						done({ action: "submit", answers: Array.from(answers.values()), currentTab });
						return;
					}
					if (currentTab < questions.length - 1) {
						setTab(currentTab + 1);
					} else {
						setTab(questions.length);
					}
				}

				function saveAnswer(questionId: string, value: string, label: string, wasCustom: boolean, index?: number) {
					answers.set(questionId, { id: questionId, value, label, wasCustom, index });
				}

				editor.onSubmit = (value) => {
					if (!inputQuestionId) return;
					const trimmed = value.trim();
					const answerValue = trimmed.length > 0 ? trimmed : "(no response)";
					saveAnswer(inputQuestionId, answerValue, answerValue, true);
					inputMode = false;
					inputQuestionId = null;
					editor.setText("");
					advanceAfterAnswer();
				};

				function handleInput(data: string) {
					if (inputMode) {
						if (matchesKey(data, Key.escape)) {
							inputMode = false;
							inputQuestionId = null;
							editor.setText("");
							refresh();
							return;
						}
						editor.handleInput(data);
						refresh();
						return;
					}

					if (isMulti) {
						if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
							setTab((currentTab + 1) % totalTabs);
							return;
						}
						if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
							setTab((currentTab - 1 + totalTabs) % totalTabs);
							return;
						}
					}

					if (isMulti && currentTab === questions.length) {
						if (matchesKey(data, Key.enter) && allAnswered()) {
							done({ action: "submit", answers: Array.from(answers.values()), currentTab });
							return;
						}
						if (matchesKey(data, Key.escape)) {
							done({ action: "cancel" });
							return;
						}
						return;
					}

					if (matchesKey(data, Key.up)) {
						optionIndex = Math.max(0, optionIndex - 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.down)) {
						optionIndex = Math.min(currentOptions().length - 1, optionIndex + 1);
						refresh();
						return;
					}

					if (matchesKey(data, Key.enter)) {
						const question = currentQuestion();
						const opts = currentOptions();
						const opt = opts[optionIndex];
						if (!question || !opt) return;

						if (opt.kind === "custom") {
							inputMode = true;
							inputQuestionId = question.id;
							editor.setText("");
							refresh();
							return;
						}
						if (opt.kind === "chat") {
							done({ action: "chat", answers: Array.from(answers.values()), currentTab, questionId: question.id });
							return;
						}
						saveAnswer(question.id, opt.value, opt.label, false, optionIndex + 1);
						advanceAfterAnswer();
						return;
					}

					if (matchesKey(data, Key.escape)) {
						done({ action: "cancel" });
					}
				}

				function pushWrapped(lines: string[], text: string, width: number, indent: number, color: (s: string) => string) {
					const spacer = " ".repeat(indent);
					const wrapWidth = Math.max(1, width - indent);
					const paragraphs = text.split("\n");
					for (const paragraph of paragraphs) {
						if (!paragraph.trim()) {
							lines.push("");
							continue;
						}
						for (const line of wrapTextWithAnsi(color(paragraph), wrapWidth)) {
							lines.push(truncateToWidth(`${spacer}${line}`, width));
						}
					}
				}

				function pushWrappedWithPrefix(
					lines: string[],
					text: string,
					width: number,
					prefixText: string,
					prefixStyled: string,
					color: (s: string) => string,
				) {
					const indent = prefixText.length;
					const wrapWidth = Math.max(1, width - indent);
					const paragraphs = text.split("\n");
					for (const paragraph of paragraphs) {
						if (!paragraph.trim()) {
							lines.push("");
							continue;
						}
						const wrapped = wrapTextWithAnsi(color(paragraph), wrapWidth);
						for (let i = 0; i < wrapped.length; i += 1) {
							const prefix = i === 0 ? prefixStyled : " ".repeat(indent);
							lines.push(truncateToWidth(`${prefix}${wrapped[i]}`, width));
						}
					}
				}

				function render(width: number): string[] {
					if (cachedLines && cachedWidth === width) return cachedLines;

					const lines: string[] = [];
					const add = (s: string) => lines.push(truncateToWidth(s, width));
					const border = "─".repeat(Math.max(0, width));

					add(theme.fg("accent", border));

					if (params.title) {
						pushWrapped(lines, theme.bold(params.title), width, 1, (s) => theme.fg("accent", s));
					}
					if (params.overview) {
						pushWrapped(lines, params.overview, width, 1, (s) => theme.fg("text", s));
					}
					if (params.details) {
						pushWrapped(lines, params.details, width, 1, (s) => theme.fg("muted", s));
					}
					if (params.title || params.overview || params.details) {
						lines.push("");
					}

					if (isMulti) {
						const tabs: string[] = [];
						tabs.push(theme.fg("muted", "← "));
						for (let i = 0; i < questions.length; i += 1) {
							const question = questions[i];
							const isActive = i === currentTab;
							const isAnswered = answers.has(question.id);
							const box = isAnswered ? "■" : "□";
							const text = ` ${box} ${question.label} `;
							const styled = isActive
								? theme.bg("selectedBg", theme.fg("text", text))
								: theme.fg(isAnswered ? "success" : "muted", text);
							tabs.push(styled);
						}
						const isReview = currentTab === questions.length;
						const canSubmit = allAnswered();
						const reviewText = " ✓ Review ";
						const reviewStyled = isReview
							? theme.bg("selectedBg", theme.fg("text", reviewText))
							: theme.fg(canSubmit ? "success" : "dim", reviewText);
						tabs.push(reviewStyled);
						tabs.push(theme.fg("muted", " →"));
						add(` ${tabs.join(" ")}`);
						lines.push("");
					}

					if (isMulti && currentTab === questions.length) {
						add(theme.fg("accent", theme.bold(" Review & submit")));
						lines.push("");
						for (const question of questions) {
							const answer = answers.get(question.id);
							if (!answer) continue;
							const prefix = answer.wasCustom ? "(wrote) " : "";
							const labelPrefix = ` ${question.label}: `;
							pushWrappedWithPrefix(
								lines,
								`${prefix}${answer.label}`,
								width,
								labelPrefix,
								theme.fg("muted", labelPrefix),
								(s) => theme.fg("text", s),
							);
						}
						lines.push("");
						if (allAnswered()) {
							add(theme.fg("success", " Press Enter to submit"));
						} else {
							const missing = questions
								.filter((question) => !answers.has(question.id))
								.map((question) => question.label)
								.join(", ");
							pushWrapped(lines, `Unanswered: ${missing}`, width, 1, (s) => theme.fg("warning", s));
						}
					} else {
						const question = currentQuestion();
						const opts = currentOptions();
						if (question) {
							pushWrapped(lines, question.prompt, width, 1, (s) => theme.fg("text", s));
							const answer = answers.get(question.id);
							if (answer) {
								const prefix = answer.wasCustom ? "(wrote) " : "";
								const currentPrefix = " Current: ";
								pushWrappedWithPrefix(
									lines,
									`${prefix}${answer.label}`,
									width,
									currentPrefix,
									theme.fg("muted", currentPrefix),
									(s) => theme.fg("muted", s),
								);
							}
							lines.push("");
							for (let i = 0; i < opts.length; i += 1) {
								const opt = opts[i];
								const selected = i === optionIndex;
								const prefixText = selected ? "> " : "  ";
								const prefixStyled = selected ? theme.fg("accent", prefixText) : prefixText;
								const label = opt.label;
								const color = selected ? "accent" : "text";
								pushWrappedWithPrefix(
									lines,
									`${i + 1}. ${label}`,
									width,
									prefixText,
									prefixStyled,
									(s) => theme.fg(color, s),
								);
								if (opt.kind === "option" && opt.description) {
									const descPrefix = "     ";
									pushWrappedWithPrefix(
										lines,
										opt.description,
										width,
										descPrefix,
										theme.fg("muted", descPrefix),
										(s) => theme.fg("muted", s),
									);
								}
							}
							if (inputMode) {
								lines.push("");
								add(theme.fg("muted", " Your answer:"));
								for (const line of editor.render(Math.max(1, width - 2))) {
									add(` ${line}`);
								}
								lines.push("");
								add(theme.fg("dim", " Enter to submit • Esc to go back"));
							}
						}
					}

					lines.push("");
					if (!inputMode) {
						const help = isMulti
							? " Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel"
							: " ↑↓ navigate • Enter confirm • Esc cancel";
						add(theme.fg("dim", help));
					}
					add(theme.fg("accent", border));

					cachedLines = lines;
					cachedWidth = width;
					return lines;
				}

				return {
					render,
					invalidate: () => {
						cachedLines = undefined;
						cachedWidth = undefined;
					},
					handleInput,
				};
			});

			if (result.action === "cancel") {
				if (params.resumeId) {
					const originLeafId = resumeState?.originLeafId ?? ctx.sessionManager.getLeafId();
					pi.appendEntry("ask_me_state", {
						resumeId: params.resumeId,
						status: "closed",
						originLeafId: originLeafId ?? null,
						answers: Array.from(answers.values()),
						currentTab: startTab,
						params: storedParams,
						updatedAt: Date.now(),
					} satisfies AskMeStateEntry);
				}

				return {
					content: [{ type: "text", text: "User cancelled the ask-me flow" }],
					details: {
						title: params.title,
						overview: params.overview,
						details: params.details,
						questions,
						answers: Array.from(answers.values()),
						cancelled: true,
						resumeId: params.resumeId,
					} satisfies AskMeResultDetails,
				};
			}

			if (result.action === "chat") {
				const resumeId = params.resumeId ?? createResumeId();
				const originLeafId = ctx.sessionManager.getLeafId();

				pi.appendEntry("ask_me_state", {
					resumeId,
					status: "open",
					originLeafId: originLeafId ?? null,
					answers: result.answers,
					currentTab: result.currentTab,
					chatQuestionId: result.questionId,
					params: storedParams,
					updatedAt: Date.now(),
				} satisfies AskMeStateEntry);

				if (originLeafId) {
					pi.setLabel(originLeafId, `ask-me:${resumeId}`);
				}

				const chatQuestion = questions.find((question) => question.id === result.questionId);
				const optionLines = chatQuestion
					? chatQuestion.options.map((option, index) => {
							const desc = option.description ? ` — ${option.description}` : "";
							return `  ${index + 1}. ${option.label}${desc}`;
						})
					: [];
				const contextBlock = chatQuestion
					? `User wants to chat more about: ${chatQuestion.prompt}\nOptions shown:\n${optionLines.join("\n")}`
					: "User wants to chat more about a previous question (details unavailable).";

				ctx.ui.notify(`Ask-me paused. Resume with /ask-me-resume ${resumeId} (or /resume-askme ${resumeId})`, "info");
				return {
					content: [
						{
							type: "text",
							text: `Ask-me paused for chat. Resume with /ask-me-resume ${resumeId} (or /resume-askme ${resumeId}).\n\n${contextBlock}`,
						},
					],
					details: {
						title: params.title,
						overview: params.overview,
						details: params.details,
						questions,
						answers: result.answers,
						cancelled: false,
						pausedForChat: true,
						resumeId,
					} satisfies AskMeResultDetails,
				};
			}

			const orderedAnswers = questions
				.map((question) => result.answers.find((answer) => answer.id === question.id))
				.filter(Boolean) as AskMeAnswer[];

			if (params.resumeId) {
				const originLeafId = resumeState?.originLeafId ?? ctx.sessionManager.getLeafId();
				pi.appendEntry("ask_me_state", {
					resumeId: params.resumeId,
					status: "closed",
					originLeafId: originLeafId ?? null,
					answers: orderedAnswers,
					currentTab: result.currentTab,
					params: storedParams,
					updatedAt: Date.now(),
				} satisfies AskMeStateEntry);
			}

			const answerLines = orderedAnswers.map((answer) => {
				const label = findQuestionLabel(questions, answer.id);
				if (answer.wasCustom) {
					return `${label}: user wrote: ${answer.label}`;
				}
				const display = answer.index ? `${answer.index}. ${answer.label}` : answer.label;
				return `${label}: user selected: ${display}`;
			});

			return {
				content: [{ type: "text", text: answerLines.join("\n") }],
				details: {
					title: params.title,
					overview: params.overview,
					details: params.details,
					questions,
					answers: orderedAnswers,
					cancelled: false,
					resumeId: params.resumeId,
				} satisfies AskMeResultDetails,
			};
		},

		renderCall(args, theme) {
			const count = Array.isArray(args.questions) ? args.questions.length : 0;
			let text = theme.fg("toolTitle", theme.bold("ask_me "));
			text += theme.fg("muted", `${count} question${count === 1 ? "" : "s"}`);
			if (args.title) {
				text += theme.fg("dim", ` — ${truncateToWidth(args.title, 40)}`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as AskMeResultDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.pausedForChat) {
				return new Text(
					theme.fg("warning", "⏸ Paused for chat") +
						(details.resumeId ? theme.fg("dim", ` (resumeId: ${details.resumeId})`) : ""),
					0,
					0,
				);
			}
			if (details.cancelled) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			const lines = details.answers.map((answer) => {
				const label = findQuestionLabel(details.questions, answer.id);
				if (answer.wasCustom) {
					return `${theme.fg("success", "✓ ")}${theme.fg("accent", label)}: ${theme.fg(
						"muted",
						"(wrote) ",
					)}${answer.label}`;
				}
				const display = answer.index ? `${answer.index}. ${answer.label}` : answer.label;
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", label)}: ${display}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	const resumeHandler = async (args: string | undefined, ctx: ExtensionCommandContext) => {
		if (!ctx.hasUI) {
			ctx.ui.notify("ask-me resume requires interactive mode", "error");
			return;
		}

		const { mode: forcedMode, resumeId: resumeIdHint } = parseResumeArgs(args);
		const entries = ctx.sessionManager.getEntries();
		const openStates = getOpenAskMeStates(entries);
		if (openStates.length === 0) {
			ctx.ui.notify("No paused ask-me sessions found", "info");
			return;
		}

		let target: AskMeStateEntry | undefined;
		const trimmed = resumeIdHint?.trim();
		if (trimmed) {
			target = openStates.find((state) => state.resumeId.startsWith(trimmed));
			if (!target) {
				ctx.ui.notify(`No paused ask-me session matches: ${trimmed}`, "error");
				return;
			}
		} else if (openStates.length === 1) {
			target = openStates[0];
		} else {
			const labels = openStates.map((state) => {
				const title = state.params.title ?? "Ask Me";
				const answered = state.answers.length;
				const total = state.params.questions.length;
				return `${state.resumeId} • ${title} (${answered}/${total} answered)`;
			});
			const picked = await ctx.ui.select("Resume which ask-me session?", labels);
			if (!picked) return;
			const resumeId = picked.split(" • ")[0];
			target = openStates.find((state) => state.resumeId === resumeId);
		}

		if (!target) return;

		const resumeChoice = forcedMode
			? forcedMode === "unchanged"
				? "Resume unchanged"
				: forcedMode === "summary-as-answer"
					? "Use chat summary as answer to the original question"
					: "Append chat summary to context and restart ask-me"
			: await ctx.ui.select("Resume ask-me:", [
					"Resume unchanged",
					"Use chat summary as answer to the original question",
					"Append chat summary to context and restart ask-me",
				]);
		if (!resumeChoice) return;

		const needsSummary = resumeChoice !== "Resume unchanged";
		let summarize = needsSummary;
		let customInstructions: string | undefined;

		if (needsSummary && !forcedMode) {
			const focusChoice = await ctx.ui.select("Summary focus:", ["Default summary", "Custom focus"]);
			if (!focusChoice) return;
			if (focusChoice === "Custom focus") {
				customInstructions = await ctx.ui.editor("Custom summary focus:", "Focus on decisions and constraints");
				if (customInstructions === undefined) return;
			}
		}

		const summaryLabel = `ask-me:${target.resumeId}`;

		const loaderMessage = needsSummary ? "Summarizing chat branch..." : "Returning to ask-me...";
		const loaderResult = await runWithLoader(ctx, loaderMessage, async () => {
			if (target.originLeafId) {
				const result = await ctx.navigateTree(target.originLeafId, {
					summarize,
					customInstructions,
					replaceInstructions: false,
					label: summaryLabel,
				});
				if (result.cancelled) {
					return { cancelled: true, summaryText: undefined as string | undefined };
				}
			}

			const summaryText = needsSummary
				? findBranchSummary(
						ctx.sessionManager.getEntries(),
						(id) => ctx.sessionManager.getLabel(id),
						summaryLabel,
					)
				: undefined;

			return { cancelled: false, summaryText };
		});

		if (!loaderResult || loaderResult.cancelled) {
			ctx.ui.notify("Resume cancelled", "info");
			return;
		}

		if (summarize && !target.originLeafId) {
			ctx.ui.notify("No origin branch found; you'll be asked to provide a summary manually.", "warning");
		}

		let summaryText: string | undefined = loaderResult.summaryText;
		if (needsSummary) {
			if (!summaryText) {
				const manual = await ctx.ui.editor("Provide a summary for the chat branch:", "");
				if (manual === undefined) return;
				summaryText = manual.trim();
			}
			if (!summaryText) {
				ctx.ui.notify("No summary provided", "error");
				return;
			}
		}

		if (resumeChoice === "Resume unchanged") {
			pi.appendEntry("ask_me_state", {
				...target,
				status: "resuming",
				updatedAt: Date.now(),
			} satisfies AskMeStateEntry);

			const resumeParams: AskMeParams = { ...target.params, resumeId: target.resumeId };
			const payload = JSON.stringify(resumeParams, null, 2);
			pi.sendUserMessage(
				`Resume the ask-me flow by calling the "ask_me" tool with the following JSON parameters. Do not alter the JSON.\n\n${payload}`,
			);
			return;
		}

		if (resumeChoice === "Use chat summary as answer to the original question") {
			let questionId = target.chatQuestionId;
			if (!questionId) {
				const questionLabels = target.params.questions.map(
					(question) => `${question.id} • ${question.label ?? question.id}`,
				);
				const pickedQuestion = await ctx.ui.select("Apply summary to which question?", questionLabels);
				if (!pickedQuestion) return;
				questionId = pickedQuestion.split(" • ")[0];
			}

			const questionLabel =
				target.params.questions.find((question) => question.id === questionId)?.label ?? questionId;
			const editedAnswer = await ctx.ui.editor(`Answer for ${questionLabel}:`, summaryText ?? "");
			if (editedAnswer === undefined) return;
			const answerText = editedAnswer.trim() || (summaryText ?? "").trim();
			if (!answerText) {
				ctx.ui.notify("No answer provided", "error");
				return;
			}

			const updatedAnswers = new Map<string, AskMeAnswer>(
				target.answers.map((answer) => [answer.id, answer]),
			);
			updatedAnswers.set(questionId, {
				id: questionId,
				value: answerText,
				label: answerText,
				wasCustom: true,
			});

			pi.appendEntry("ask_me_state", {
				...target,
				status: "resuming",
				answers: Array.from(updatedAnswers.values()),
				chatQuestionId: questionId,
				updatedAt: Date.now(),
			} satisfies AskMeStateEntry);

			const resumeParams: AskMeParams = { ...target.params, resumeId: target.resumeId };
			const payload = JSON.stringify(resumeParams, null, 2);
			pi.sendUserMessage(
				`Resume the ask-me flow by calling the "ask_me" tool with the following JSON parameters. Do not alter the JSON.\n\n${payload}`,
			);
			return;
		}

		const editedSummary = await ctx.ui.editor("Summary to append to context:", summaryText ?? "");
		if (editedSummary === undefined) return;
		const summaryValue = editedSummary.trim() || (summaryText ?? "").trim();
		if (!summaryValue) {
			ctx.ui.notify("No summary provided", "error");
			return;
		}

		const existingDetails = target.params.details?.trim();
		const summaryBlock = `Chat summary:\n${summaryValue}`;
		const mergedDetails = existingDetails ? `${existingDetails}\n\n---\n${summaryBlock}` : summaryBlock;
		const { resumeId: _resumeId, ...baseParams } = target.params;
		const restartParams: AskMeParams = { ...baseParams, details: mergedDetails };

		pi.appendEntry("ask_me_state", {
			...target,
			status: "closed",
			updatedAt: Date.now(),
		} satisfies AskMeStateEntry);

		const payload = JSON.stringify(restartParams, null, 2);
		pi.sendUserMessage(
			`Start a fresh ask-me flow by calling the "ask_me" tool with the following JSON parameters. Do not alter the JSON.\n\n${payload}`,
		);
	};

	pi.registerCommand("ask-me-resume", {
		description: "Resume a paused ask-me flow (uses /tree navigation under the hood)",
		handler: resumeHandler,
	});

}
