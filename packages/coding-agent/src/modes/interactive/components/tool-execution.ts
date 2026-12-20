import { parseStreamingJson, StreamingJsonParser, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	RENDER_CHUNKS,
	SCROLLBACK_TOOL,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";
import type { ToolBatchTimings, ToolPrefillCard } from "../../../core/session-manager.ts";
import type { ToolName } from "../../../core/tools/index.ts";
import {
	formatToolDuration,
	getTextOutput as getRenderedTextOutput,
	renderToolPath,
	replaceTabs,
} from "../../../core/tools/render-utils.ts";
import { createAllToolRenderers } from "../../../core/tools/renderers/index.ts";
import { WRITE_CALL_PREVIEW } from "../../../core/tools/renderers/write.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { getLanguageFromPath, highlightCode, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

type ToolResult = Pick<ToolResultMessage, "content" | "details" | "isError" | "qwenToolElapsedMs" | "durationMs">;

export type { ToolRenderers };
type ToolPrefillScope = "prompt" | "batch";
type ToolBatchPrefill = NonNullable<ToolPrefillCard["batchPrefill"]>;
type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
export type ToolArgumentPreview =
	| { id: string; name: string; text: string }
	| { id: string; name: string; field: string; delta: string; reset: boolean; format?: "json" };
type TextComponent = Component & { streamingWrapState?: object; [WRITE_CALL_PREVIEW]?: boolean };

const FALLBACK_PREVIEW_LINES = 10;
const toolControls = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const multilineToolControls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

function escapeControl(character: string): string {
	return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function escapeControls(value: string): string {
	return value.replace(toolControls, escapeControl);
}

function escapeMultilineControls(value: string, normalizeNewlines: boolean): string {
	const text = normalizeNewlines ? value.replace(/\r\n/g, "\n") : value;
	return text.replace(multilineToolControls, escapeControl);
}

function coversCodePreview(value: unknown, preview: unknown): boolean {
	if (typeof preview === "string") {
		return typeof value === "string" && (value.length >= preview.length || !preview.startsWith(value));
	}
	if (Array.isArray(preview)) {
		return Array.isArray(value) && preview.every((item, index) => coversCodePreview(value[index], item));
	}
	if (preview && typeof preview === "object") {
		return (
			value !== null &&
			typeof value === "object" &&
			Object.entries(preview).every(([key, item]) =>
				coversCodePreview((value as Record<string, unknown>)[key], item),
			)
		);
	}
	return true;
}

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

function formatToolElapsed(elapsedMs: number): string {
	return elapsedMs < 1000 ? `${Math.round(elapsedMs)}ms` : `${(elapsedMs / 1000).toFixed(1)}s`;
}

const pendingToolBackground = (text: string): string => theme.bg("toolPendingBg", text);

function shadeToolResultBackground(color: "toolSuccessBg" | "toolErrorBg"): (text: string) => string {
	let previous: string | undefined;
	let shaded = "";
	return (text) => {
		const source = theme.getBgAnsi(color);
		if (source !== previous) {
			previous = source;
			shaded = source;
			const rgb = /^\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(source);
			if (rgb) {
				const [r, g, b] = rgb.slice(1).map(Number);
				const target = 0.2126 * r + 0.7152 * g + 0.0722 * b >= 128 ? 255 : 0;
				const tint = (channel: number) => Math.round(channel + (target - channel) * 0.14);
				shaded = `\x1b[48;2;${tint(r)};${tint(g)};${tint(b)}m`;
			} else {
				const indexed = /^\x1b\[48;5;(\d+)m$/.exec(source);
				const index = indexed ? Number(indexed[1]) : 0;
				if (index > 232 && index < 255) {
					shaded = `\x1b[48;5;${index < 244 ? index - 1 : index + 1}m`;
				}
			}
		}
		return `${shaded}${text}\x1b[49m`;
	};
}

const successfulToolResultBackground = shadeToolResultBackground("toolSuccessBg");
const failedToolResultBackground = shadeToolResultBackground("toolErrorBg");

export class ToolExecutionComponent extends Container {
	readonly transcriptStart = "toolCall";
	get transcriptEnd() {
		return this.result ? "toolResult" : "toolCall";
	}
	private contentBox: Box;
	private resultBox: Box;
	private selfRenderContainer: Container | Box;
	private callText = new Text("", 0, 0);
	private callArgumentText: string | undefined;
	private previousMultilineArgument?: { source: string; escaped: string; normalizeNewlines: boolean };
	private editArgumentsStream?: { text: string; parser: StreamingJsonParser };
	private editPreviewPath?: string | null;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	readonly toolName: string;
	readonly toolCallId: string;
	private args: any;
	private argumentPreview: string | undefined;
	private fieldPreview?: { field: string; text: string; parser?: StreamingJsonParser };
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private builtInToolDefinition?: ToolRenderers;
	private shellCallRenderer: CallRenderer | undefined;
	private writeCallRenderer: CallRenderer | undefined;
	private readonly selfRenderedEdit: boolean;
	private readonly editResultPadding?: Spacer | Box;
	private writeCallComponent: TextComponent | undefined;
	private writeCallWasComplete: boolean | undefined;
	private callTimingComponent: Text | undefined;
	private callTimingText: string | undefined;
	private completedRows: { width: number; rows: readonly string[] } | undefined;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private executionStartedAt: number | undefined;
	private callTiming: string | undefined;
	private completionTiming: string | undefined;
	private completionDuration: string | undefined;
	private prefilledTokens: number | undefined;
	private prefilledBatchSize: number | undefined;
	private sharedPrefilledTokens: number | undefined;
	private prefillMs: number | undefined;
	private prefillScope: ToolPrefillScope | undefined;
	private batchTiming: ToolBatchTimings | undefined;
	private batchPrefill: ToolBatchPrefill | undefined;
	private batchPrefillLabel: string | undefined;
	private batchPrefillText = new Text("", 0, 0);
	private prefilledBatchMember = false;
	private argsComplete = false;
	private result: ToolResult | undefined;
	private hideComponent = false;
	private argsPending = false;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		const builtIns = createAllToolRenderers();
		this.builtInToolDefinition = builtIns[(toolName === "edit_file" ? "edit" : toolName) as ToolName];
		this.toolDefinition = toolDefinition ?? this.builtInToolDefinition;
		if (toolName === "run_shell_command" || toolName === "bash") {
			this.shellCallRenderer = this.toolDefinition?.renderCall ?? builtIns.bash.renderCall;
		} else if (toolName === "write_file" || toolName === "write") {
			this.writeCallRenderer = this.toolDefinition?.renderCall ?? builtIns.write.renderCall;
		}
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		const selfRendered = this.getRenderShell() === "self";
		this.selfRenderedEdit = selfRendered && (toolName === "edit" || toolName === "edit_file");
		this.contentBox = new Box(1, 1);
		this.resultBox = new Box(1, selfRendered ? 0 : 1);
		this.selfRenderContainer = this.selfRenderedEdit && ui.mode === "regular" ? new Box(0, 0) : new Container();
		if (this.selfRenderedEdit) {
			const spacer = new Spacer(1);
			if (this.selfRenderContainer instanceof Box) {
				this.editResultPadding = new Box(0, 0);
				this.editResultPadding.addChild(spacer);
			} else {
				this.editResultPadding = spacer;
			}
		}

		if (selfRendered) {
			this.addChild(this.contentBox);
			this.addChild(this.selfRenderContainer);
			this.resultBox.addChild(this.batchPrefillText);
			this.addChild(this.resultBox);
		} else {
			this.addChild({
				render: (width) => this.renderSections(width),
				invalidate: () => {
					this.contentBox.invalidate();
					this.resultBox.invalidate();
				},
			});
		}

		this.updateDisplay();
	}

	private renderSections(width: number): readonly string[] {
		const call = this.contentBox.render(width);
		const result = this.resultBox.render(width);
		if (call.length === 0) return result;
		if (result.length === 0) return call;
		const rows = call.slice(0, -1);
		const callPadding = call[call.length - 1];
		// Split the blank rows evenly between the call and result backgrounds.
		let firstContent = 1;
		while (firstContent < result.length - 1 && !result[firstContent].replace(/\x1b\[[\d;:]*m/g, "").trim()) {
			firstContent++;
		}
		const boundary = 1 + Math.floor((firstContent - 1) / 2);
		for (let index = 1; index < result.length; index++) {
			rows.push(index < boundary ? callPadding : result[index]);
		}
		return rows;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		return this.toolDefinition?.renderResult ?? this.builtInToolDefinition?.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		return (
			this.toolDefinition?.renderShell ??
			(this.toolName === "edit" || this.toolName === "edit_file" ? "self" : "default")
		);
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			executionStartedAt:
				this.executionStartedAt === undefined ? undefined : performance.timeOrigin + this.executionStartedAt,
			completionTiming: this.completionTiming,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private formatEditCall(): string {
		const title = theme.fg("toolTitle", theme.bold(this.toolName));
		const args = this.displayArguments();
		const path = args.path ?? args.file_path;
		this.editPreviewPath = typeof path === "string" && path ? path : null;
		const language = typeof path === "string" ? getLanguageFromPath(path) : undefined;
		const sections = [
			typeof path === "string" && path ? `${title} ${renderToolPath(escapeControls(path), theme, this.cwd)}` : title,
		];
		const edits = this.readPreviewEdits(args.edits);
		const replacements = Array.isArray(edits) ? [...edits] : edits && typeof edits === "object" ? [edits] : [];
		if (typeof args.oldText === "string" || typeof args.newText === "string") {
			replacements.push(args);
		}
		for (const [index, edit] of replacements.entries()) {
			const suffix = replacements.length > 1 ? ` ${index + 1}` : "";
			for (const [label, value] of [
				["Before", edit?.oldText],
				["After", edit?.newText],
			]) {
				if (typeof value !== "string") continue;
				const code = replaceTabs(escapeMultilineControls(value, true));
				const body = code ? highlightCode(code, language).join("\n") : theme.fg("muted", "(empty)");
				sections.push(`${theme.fg("muted", label + suffix)}\n${body}`);
			}
		}
		return sections.join("\n\n");
	}

	private readPreviewEdits(edits: unknown): unknown {
		// Buffered and historical providers can send the edits as a serialized JSON value.
		if (typeof edits === "string" && this.isPartial && !this.argsComplete && !this.executionStarted) {
			let stream = this.editArgumentsStream;
			if (!stream || !edits.startsWith(stream.text)) {
				stream = { text: "", parser: new StreamingJsonParser() };
				this.editArgumentsStream = stream;
			}
			stream.parser.append(edits.slice(stream.text.length));
			stream.text = edits;
			return stream.parser.snapshot();
		}
		this.editArgumentsStream = undefined;
		if (typeof edits !== "string") return edits;
		try {
			return JSON.parse(edits);
		} catch {
			return undefined;
		}
	}

	private escapeMultilineArgument(value: string, normalizeNewlines: boolean): string {
		const previous = this.previousMultilineArgument;
		// An appended newline can turn the last escaped CR into a normalized CRLF.
		const canAppend =
			previous &&
			previous.normalizeNewlines === normalizeNewlines &&
			value.startsWith(previous.source) &&
			!(normalizeNewlines && previous.source.endsWith("\r") && value[previous.source.length] === "\n");
		const escaped = canAppend
			? previous.escaped + escapeMultilineControls(value.slice(previous.source.length), normalizeNewlines)
			: escapeMultilineControls(value, normalizeNewlines);
		this.previousMultilineArgument = { source: value, escaped, normalizeNewlines };
		return escaped;
	}

	private decodeArgumentPreview(): Record<string, unknown> | undefined {
		// Older previews encode JSON whitespace outside strings as text escapes.
		const json = this.argumentPreview?.replace(/"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|\\u000[9ad]/g, (part) =>
			part.startsWith('"') ? part : " ",
		);
		return json ? parseStreamingJson(json) : undefined;
	}

	private pendingLegacyCode(draft: Record<string, unknown>, args: Record<string, unknown>): string[] {
		const fields = this.shellCallRenderer
			? ["command"]
			: this.writeCallRenderer
				? ["content"]
				: this.toolName === "edit" || this.toolName === "edit_file"
					? ["edits", "oldText", "newText"]
					: [];
		return fields.filter((field) => !coversCodePreview(args[field], draft[field]));
	}

	private displayArguments(): Record<string, unknown> {
		const args = this.args ?? {};
		if (!this.isPartial || this.argsComplete || this.executionStarted) return args;
		const draft = this.decodeArgumentPreview();
		const field = this.fieldPreview;
		if (!draft && !field) return args;
		const display = { ...draft, ...args };
		if (draft) for (const key of this.pendingLegacyCode(draft, args)) display[key] = draft[key];
		if (field) {
			const value = field.parser ? field.parser.snapshot() : field.text;
			if (value !== undefined && (!field.parser || (value !== null && typeof value === "object"))) {
				return { ...display, [field.field]: value };
			}
		}
		return display;
	}

	private renderToolCall(): Component {
		// A specialized renderer may omit arbitrary structured fields. Show the
		// live object until the tool's own renderer can take over again.
		if (this.fieldPreview?.parser && !this.isEditArrayPreview()) return this.renderJsonCall();
		if (this.shellCallRenderer) {
			const { command, timeout, cwd, idle_timeout } = this.displayArguments();
			// Canonical streaming deltas already contain the decoded shell string.
			// Keep newlines and indentation while escaping other terminal controls.
			if (typeof command === "string") {
				this.callArgumentText ??= this.escapeMultilineArgument(command, true);
			}
			const displayArgs = {
				command: this.callArgumentText ?? command,
				timeout: Number.isFinite(timeout) ? timeout : undefined,
				cwd: typeof cwd === "string" ? cwd : undefined,
				idle_timeout: Number.isFinite(idle_timeout) ? idle_timeout : undefined,
			};
			return this.shellCallRenderer(displayArgs, theme, this.getRenderContext(this.callText));
		}
		if (this.writeCallRenderer) {
			const argsComplete = this.argsComplete || !this.isPartial;
			if (
				this.writeCallComponent &&
				this.writeCallWasComplete === argsComplete &&
				this.callArgumentText !== undefined
			)
				return this.writeCallComponent;
			const args = this.displayArguments();
			const path = args.file_path ?? args.path;
			const content = args.content;
			if (typeof content === "string") {
				this.callArgumentText ??= this.escapeMultilineArgument(content, true);
			}
			const displayArgs = {
				path: typeof path === "string" ? escapeControls(path) : path,
				content: this.callArgumentText ?? content,
			};
			const context = this.getRenderContext(this.writeCallComponent);
			// Show the whole call, even while the card's result is collapsed.
			this.writeCallComponent = this.writeCallRenderer(displayArgs, theme, {
				...context,
				argsComplete,
				expanded: true,
			});
			this.writeCallWasComplete = argsComplete;
			if (!this.writeCallComponent[WRITE_CALL_PREVIEW]) {
				this.writeCallComponent.streamingWrapState = argsComplete
					? undefined
					: (this.writeCallComponent.streamingWrapState ?? {});
			}
			return this.writeCallComponent;
		}
		if (this.toolName === "edit_file" || this.toolName === "edit") {
			this.callArgumentText ??= this.formatEditCall();
			this.setCallText(this.callArgumentText);
			return this.callText;
		}
		const isWindowsCommand =
			this.toolName === "run_remote_windows_command" || this.toolName === "run_windows_command";
		if (isWindowsCommand || this.toolName === "copy_windows_file") {
			const a = this.args ?? {};
			const host = typeof a.host === "string" && a.host.trim() ? escapeControls(a.host.trim()) : "...";
			const user = typeof a.user === "string" && a.user.trim() ? `${escapeControls(a.user.trim())}@` : "";
			const port = Number.isInteger(a.port) ? `:${a.port}` : "";
			let text: string;
			if (isWindowsCommand) {
				const meta = [];
				if (a.mode === "desktop" || a.mode === "background") meta.push(a.mode);
				if (a.shell === "pwsh") meta.push("pwsh");
				if (typeof a.cwd === "string" && a.cwd.trim()) meta.push(`cwd=${escapeControls(a.cwd.trim())}`);
				if (Number.isFinite(a.timeout)) meta.push(`timeout ${a.timeout}s`);
				if (Number.isFinite(a.idle_timeout)) meta.push(`idle ${a.idle_timeout}s`);
				const suffix = meta.length ? theme.fg("muted", ` (${meta.join(", ")})`) : "";
				text = theme.fg("toolTitle", theme.bold(`win> ${user}${host}${port}`)) + suffix;
				if (typeof a.script_file === "string" && a.script_file.trim()) {
					text += `\n${theme.fg("toolOutput", `file: ${escapeControls(a.script_file.trim())}`)}`;
				} else if (typeof a.script === "string" && a.script.length > 0) {
					this.callArgumentText ??= this.escapeMultilineArgument(a.script, true);
					text += `\n${theme.fg("toolOutput", this.callArgumentText)}`;
				}
			} else {
				const dir = a.direction === "upload" || a.direction === "download" ? a.direction : "...";
				const local = typeof a.local_path === "string" && a.local_path ? escapeControls(a.local_path) : "...";
				const remote =
					typeof a.remote_path === "string" && a.remote_path
						? escapeControls(a.remote_path.replaceAll("\\", "/"))
						: "...";
				const arrow =
					dir === "upload"
						? `${local} -> ${user}${host}${port}:${remote}`
						: `${user}${host}${port}:${remote} -> ${local}`;
				const suffix = a.recursive ? theme.fg("muted", " (recursive)") : "";
				text = theme.fg("toolTitle", theme.bold(`win-cp> ${dir} ${arrow}`)) + suffix;
			}
			if (this.argumentPreview && this.isPartial && !this.argsComplete && !this.executionStarted) {
				text += `\n${theme.fg("muted", "Preview ")}${theme.fg("text", escapeControls(this.argumentPreview))}`;
			}
			this.setCallText(text);
			return this.callText;
		}
		return this.renderJsonCall();
	}

	private isEditArrayPreview(): boolean {
		return (this.toolName === "edit" || this.toolName === "edit_file") && this.fieldPreview?.field === "edits";
	}

	private renderJsonCall(): Component {
		const args = this.fieldPreview ? this.displayArguments() : this.args;
		this.callArgumentText ??= escapeControls(JSON.stringify(args) ?? "");
		let text = theme.fg("toolTitle", theme.bold(escapeControls(this.toolName)));
		if (this.callArgumentText && this.callArgumentText !== "{}") {
			text += `\n${theme.fg("text", this.callArgumentText)}`;
		}
		if (this.argumentPreview && this.isPartial && !this.argsComplete && !this.executionStarted) {
			text += `\n${theme.fg("muted", "Preview ")}${theme.fg("text", escapeControls(this.argumentPreview))}`;
		}
		this.setCallText(text);
		return this.callText;
	}

	private callTextValue = "";

	private setCallText(text: string): void {
		if (text === this.callTextValue) return;
		this.callTextValue = text;
		this.callText.setText(text);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		if (!this.hasRendererDefinition()) return new Text(`\n${output}`, 0, 0);
		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		}
		return new Text(`\n${text}`, 0, 0);
	}

	updateArgs(args: unknown, committed = false, final = false): void {
		if (args === this.args && !(committed && this.argumentPreview) && !(final && this.fieldPreview)) return;
		this.callArgumentText = undefined;
		this.args = args;
		if (committed && this.argumentPreview) {
			const draft = this.decodeArgumentPreview();
			if (final || !draft || !this.pendingLegacyCode(draft, this.args ?? {}).length)
				this.argumentPreview = undefined;
		}
		if (final) this.fieldPreview = undefined;
		this.argsPending = true;
		this.ui.requestRender();
	}
	setArgumentPreview(text: string | undefined): void {
		if (this.argsComplete || !this.isPartial || this.executionStarted) return;
		const preview = text || undefined;
		if (this.argumentPreview === preview && (preview || !this.fieldPreview)) return;
		this.argumentPreview = preview;
		if (!preview) this.fieldPreview = undefined;
		this.callArgumentText = undefined;
		this.argsPending = true;
		this.ui.requestRender();
	}

	appendArgumentPreview(field: string, delta: string, reset: boolean, format?: "json"): void {
		if (this.argsComplete || !this.isPartial || this.executionStarted) return;
		if (reset) {
			const structured = format === "json" || field === "edits";
			this.fieldPreview = { field, text: "", parser: structured ? new StreamingJsonParser() : undefined };
			this.argumentPreview = undefined;
		}
		const pending = this.fieldPreview;
		if (pending?.field !== field) return;
		if (pending.parser) pending.parser.append(delta);
		else pending.text += delta;
		this.callArgumentText = undefined;
		this.argsPending = true;
		this.ui.requestRender();
	}

	private clearArgumentPreviews(): void {
		if (
			this.argumentPreview ||
			this.fieldPreview ||
			(!this.argsComplete && ["edit", "edit_file"].includes(this.toolName))
		) {
			this.callArgumentText = undefined;
		}
		this.argumentPreview = undefined;
		this.fieldPreview = undefined;
	}

	markExecutionStarted(): void {
		this.executionStartedAt ??= performance.now();
		this.executionStarted = true;
		this.clearArgumentPreviews();
		this.updateDisplay();
		this.ui.requestRender();
	}

	setCallTiming(timing: { elapsedMs?: number; tokens?: number; exact?: boolean } | undefined): void {
		let label: string | undefined;
		if (timing !== undefined) {
			const { elapsedMs, tokens, exact } = timing ?? {};
			if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
			label = `Tool Call ${formatToolElapsed(elapsedMs)}`;
			if (exact === true && tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0) {
				label += ` · ${tokens.toLocaleString("en-GB")} tok`;
			}
		}
		if (this.callTiming === label) return;
		this.callTiming = label;
		this.updateDisplay();
		this.ui.requestRender();
	}
	setArgsComplete(): void {
		if (this.argsComplete) return;
		this.clearArgumentPreviews();
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(result: ToolResult, isPartial = false): void {
		this.clearArgumentPreviews();
		this.result = result;
		this.isPartial = isPartial;
		const savedElapsedMs = result.qwenToolElapsedMs ?? result.durationMs;
		const elapsedMs =
			savedElapsedMs !== undefined && Number.isFinite(savedElapsedMs) && savedElapsedMs >= 0
				? savedElapsedMs
				: this.executionStartedAt === undefined
					? undefined
					: performance.now() - this.executionStartedAt;
		if (!isPartial && elapsedMs !== undefined && this.completionDuration === undefined) {
			this.completionDuration = elapsedMs < 1000 ? formatToolElapsed(elapsedMs) : formatToolDuration(elapsedMs);
			this.completionTiming =
				this.prefilledTokens === undefined
					? `Tool Result ${this.completionDuration}`
					: this.prefilledCompletionTiming();
		}
		this.updateDisplay();
	}
	setPrefilledTokens(
		tokens: number,
		batchSize = 1,
		sharedTokens?: number,
		prefillMs?: number,
		prefillScope?: ToolPrefillScope,
		batchMember = false,
	): boolean {
		if (
			!Number.isSafeInteger(tokens) ||
			tokens < 0 ||
			!Number.isSafeInteger(batchSize) ||
			batchSize < 1 ||
			(sharedTokens !== undefined && (batchSize !== 1 || !Number.isSafeInteger(sharedTokens) || sharedTokens < 0))
		) {
			return false;
		}
		if (
			tokens + (sharedTokens ?? 0) === 0 ||
			prefillMs === undefined ||
			!Number.isFinite(prefillMs) ||
			prefillMs < 0
		) {
			prefillMs = undefined;
		}
		if (prefillMs === undefined || (prefillScope !== "prompt" && prefillScope !== "batch")) {
			prefillScope = undefined;
		}
		if (
			this.prefilledTokens === tokens &&
			this.prefilledBatchSize === batchSize &&
			this.sharedPrefilledTokens === sharedTokens &&
			this.prefillMs === prefillMs &&
			this.prefillScope === prefillScope &&
			this.prefilledBatchMember === batchMember
		) {
			return false;
		}
		this.prefilledTokens = tokens;
		this.prefilledBatchSize = batchSize;
		this.sharedPrefilledTokens = sharedTokens;
		this.prefillMs = prefillMs;
		this.prefillScope = prefillScope;
		this.prefilledBatchMember = batchMember;
		this.completionTiming = this.prefilledCompletionTiming();
		if (this.writeCallRenderer) this.updateDisplay();
		else this.invalidate();
		this.ui.requestRender();
		return true;
	}
	setBatchTiming(timing: ToolBatchTimings | undefined): boolean {
		this.batchTiming = timing;
		return this.updateBatchLabel();
	}
	setBatchPrefill(observation: ToolBatchPrefill | undefined): boolean {
		if (!observation) return false;
		const { elapsedMs, toolTokens, batchElapsedMs } = observation;
		if (
			!Number.isFinite(elapsedMs) ||
			elapsedMs < 0 ||
			!Number.isSafeInteger(toolTokens) ||
			toolTokens < 0 ||
			(batchElapsedMs !== undefined && (!Number.isFinite(batchElapsedMs) || batchElapsedMs < 0))
		) {
			return false;
		}
		this.batchPrefill = observation;
		return this.updateBatchLabel();
	}
	private updateBatchLabel(): boolean {
		const { batchElapsedMs, toolsMs, writingMs, writingEstimated } = {
			...this.batchTiming,
			...this.batchPrefill,
		};
		const batchDuration = batchElapsedMs === undefined ? "" : ` ${formatToolElapsed(batchElapsedMs)}`;
		const phases = [];
		if (toolsMs !== undefined && Number.isFinite(toolsMs) && toolsMs >= 0)
			phases.push(`tools ${formatToolElapsed(toolsMs)}`);
		if (writingMs !== undefined && Number.isFinite(writingMs) && writingMs >= 0) {
			phases.push(`call generation ${writingEstimated === true ? "~" : ""}${formatToolElapsed(writingMs)}`);
		}
		const breakdown = phases.length ? ` (${phases.join(" · ")})` : "";
		const prefill = this.batchPrefill
			? ` · ${this.batchPrefill.toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(this.batchPrefill.elapsedMs)}`
			: "";
		const label = breakdown || prefill ? `Tool Batch${batchDuration}${breakdown}${prefill}` : undefined;
		if (this.batchPrefillLabel === label) return false;
		this.batchPrefillLabel = label;
		this.updateBatchPrefillText();
		this.completedRows = undefined;
		this.ui.requestRender();
		return true;
	}
	private updateBatchPrefillText(): void {
		const label = this.batchPrefillLabel;
		const gap = this.completionTiming ? "\n" : "";
		this.batchPrefillText.setText(label ? gap + theme.fg("muted", label) : "");
	}
	private prefilledCompletionTiming(): string {
		const total = (this.prefilledTokens ?? 0) + (this.sharedPrefilledTokens ?? 0);
		const batch = (this.prefilledBatchSize ?? 0) > 1;
		const scope = this.prefillScope && !(batch && this.prefillScope === "batch") ? ` (${this.prefillScope})` : "";
		const prefill = this.prefillMs === undefined ? "" : ` in ${formatToolElapsed(this.prefillMs)}${scope}`;
		const detail = `${total.toLocaleString("en-GB")} tok${this.prefilledBatchMember ? "" : batch ? " for batch" : " prefilled"}${prefill}`;
		const duration = this.completionDuration === undefined ? "" : `${this.completionDuration} · `;
		return `Tool Result ${duration}${detail}`;
	}

	setExpanded(expanded: boolean): void {
		// History sets the current expansion preference even on a new card.
		if (this.expanded === expanded && !this.toolDefinition?.renderCall && !this.toolDefinition?.renderResult) return;
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.callArgumentText = undefined;
		this.updateDisplay();
	}
	[SCROLLBACK_TOOL]() {
		if (this.hideComponent) return;
		return {
			kind: this.shellCallRenderer ? "shell" : this.writeCallRenderer ? "write" : "tool",
			args: this.args,
			editPreviewPath: this.editPreviewPath,
			expanded: this.expanded,
			complete: this.argsComplete,
			pending: this.isPartial,
			output: this.result,
			call: this.callTiming,
			result: this.completionTiming,
			batch: this.batchPrefillLabel,
		};
	}
	override [RENDER_CHUNKS](width: number): readonly (readonly string[])[] {
		const result = this.resultRendererComponent;
		const dynamicResult =
			this.toolDefinition?.renderResult &&
			result &&
			(result.render !== Container.prototype.render ||
				!(result instanceof Container) ||
				result.children.length !== 0);
		if (
			this.render !== ToolExecutionComponent.prototype.render ||
			!this.writeCallRenderer ||
			this.isPartial ||
			dynamicResult ||
			this.imageComponents.length
		) {
			return [this.render(width)];
		}
		if (this.completedRows?.width !== width) {
			this.completedRows = { width, rows: Object.freeze(this.render(width)) };
		}
		return [this.completedRows.rows];
	}

	override render(width: number): readonly string[] {
		if (this.argsPending) this.updateDisplay();
		if (this.hideComponent) {
			return [];
		}

		return super.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const child = super.handleMouse(event);
		if (child) return child;
		if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
		this.setExpanded(!this.expanded);
		return {
			handled: true,
			target: {
				component: this,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}

	private updateDisplay(): void {
		this.argsPending = false;
		this.completedRows = undefined;
		const failed = this.result?.isError;
		const bgFn = this.isPartial
			? pendingToolBackground
			: failed
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		this.hideComponent = false;
		const selfRendered = this.getRenderShell() === "self";
		const selfRenderContainer = this.selfRenderContainer;
		const regularEdit = selfRenderContainer instanceof Box;
		const callContainer = this.contentBox;
		const resultContainer = selfRendered ? selfRenderContainer : this.resultBox;
		const resultBackground = this.isPartial
			? pendingToolBackground
			: failed
				? failedToolResultBackground
				: successfulToolResultBackground;
		resultContainer.clear();
		callContainer.setBgFn(bgFn);
		this.resultBox.setBgFn(resultBackground);
		if (regularEdit) selfRenderContainer.setBgFn(resultBackground);
		const call = this.renderToolCall();
		const timing = this.callTiming ? `\n${theme.fg("muted", this.callTiming)}` : undefined;
		if (callContainer.children[0] !== call || this.callTimingText !== timing) {
			callContainer.clear();
			callContainer.addChild(call);
			this.callTimingText = timing;
			this.callTimingComponent = timing ? new Text(timing, 0, 0) : undefined;
			if (this.callTimingComponent) callContainer.addChild(this.callTimingComponent);
		}
		let component: Component | undefined;
		if (this.result) {
			const resultRenderer = this.getResultRenderer();
			if (resultRenderer) {
				try {
					component = resultRenderer(
						{ content: this.result.content, details: this.result.details },
						{ expanded: this.expanded, isPartial: this.isPartial },
						theme,
						this.getRenderContext(this.resultRendererComponent),
					);
					this.resultRendererComponent = component;
				} catch {
					this.resultRendererComponent = undefined;
				}
			}

			component ??= this.createResultFallback();
		}
		// The edit renderer supplies its own leading spacer and left margin.
		if (!this.selfRenderedEdit && this.callTiming && (component || this.completionTiming)) {
			resultContainer.addChild(new Spacer(1));
		}
		if (component) resultContainer.addChild(component);
		if (this.completionTiming) {
			const timing = theme.fg("muted", this.completionTiming);
			if (regularEdit) resultContainer.addChild(new Spacer(1));
			resultContainer.addChild(new Text(regularEdit ? timing : `\n${timing}`, this.selfRenderedEdit ? 1 : 0, 0));
		}
		this.updateBatchPrefillText();
		if (!selfRendered) resultContainer.addChild(this.batchPrefillText);

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}
		if (this.editResultPadding) {
			this.removeChild(this.editResultPadding);
			if (this.editResultPadding instanceof Box) this.editResultPadding.setBgFn(resultBackground);
			if (this.result && !this.isPartial) this.addChild(this.editResultPadding);
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}
}
