import { parseStreamingJson, type ToolResultMessage } from "@earendil-works/pi-ai";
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
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { getLanguageFromPath, highlightCode, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

type ToolResult = Pick<ToolResultMessage, "content" | "details" | "isError" | "qwenToolElapsedMs" | "durationMs">;

export type { ToolRenderers };
type ToolPrefillScope = "prompt" | "batch";
type ToolBatchPrefill = NonNullable<ToolPrefillCard["batchPrefill"]>;
type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
type TextComponent = Component & { streamingWrapState?: object };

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

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

function formatToolElapsed(elapsedMs: number): string {
	return elapsedMs < 1000 ? `${Math.round(elapsedMs)}ms` : `${(elapsedMs / 1000).toFixed(1)}s`;
}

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
	private contentBox: Box;
	private resultBox: Box;
	private selfRenderContainer: Container;
	private callText = new Text("", 0, 0);
	private callArgumentText: string | undefined;
	private previousMultilineArgument?: { source: string; escaped: string; normalizeNewlines: boolean };
	private editCallPreview: string | undefined;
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
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private builtInToolDefinition?: ToolRenderers;
	private shellCallRenderer: CallRenderer | undefined;
	private writeCallRenderer: CallRenderer | undefined;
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
		this.contentBox = new Box(1, 1);
		this.resultBox = new Box(1, selfRendered ? 0 : 1);
		this.selfRenderContainer = new Container();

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

	private formatEditCall(preview: string | undefined): string {
		const title = theme.fg("toolTitle", theme.bold(this.toolName));
		// Qwen's XML parser can buffer an edits array until its closing tag.
		// Restore transport-escaped JSON whitespace outside strings only.
		const previewJson = preview?.replace(/"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|\\u000[9ad]/g, (part) =>
			part.startsWith('"') ? part : " ",
		);
		const draft = previewJson ? parseStreamingJson(previewJson) : undefined;
		const args = { ...draft, ...this.args };
		const path = args.path ?? args.file_path;
		const language = typeof path === "string" ? getLanguageFromPath(path) : undefined;
		const sections = [
			typeof path === "string" && path ? `${title} ${renderToolPath(escapeControls(path), theme, this.cwd)}` : title,
		];
		let edits = args.edits;
		// Historical providers can serialize edits as a JSON string.
		if (typeof edits === "string") {
			try {
				edits = JSON.parse(edits);
			} catch {
				edits = undefined;
			}
		}
		const replacements = Array.isArray(edits) ? [...edits] : [];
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

	private renderToolCall(): Component {
		if (this.shellCallRenderer) {
			const { command, timeout, cwd, idle_timeout } = this.args ?? {};
			// Canonical streaming deltas already contain the decoded shell string.
			// Keep newlines and indentation while escaping other terminal controls.
			if (typeof command === "string") {
				this.callArgumentText ??= this.escapeMultilineArgument(command, false);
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
			if (
				this.writeCallComponent &&
				this.writeCallWasComplete === this.argsComplete &&
				this.callArgumentText !== undefined
			)
				return this.writeCallComponent;
			const path = this.args?.file_path ?? this.args?.path;
			const content = this.args?.content;
			if (typeof content === "string") {
				this.callArgumentText ??= this.escapeMultilineArgument(content, true);
			}
			const displayArgs = {
				path: typeof path === "string" ? escapeControls(path) : path,
				content: this.callArgumentText ?? content,
			};
			const context = this.getRenderContext(this.writeCallComponent);
			// Show the whole call, even while the card's result is collapsed.
			this.writeCallComponent = this.writeCallRenderer(displayArgs, theme, { ...context, expanded: true });
			this.writeCallWasComplete = this.argsComplete;
			this.writeCallComponent.streamingWrapState = this.argsComplete
				? undefined
				: (this.writeCallComponent.streamingWrapState ?? {});
			return this.writeCallComponent;
		}
		if (this.toolName === "edit_file" || this.toolName === "edit") {
			const preview =
				this.isPartial && !this.argsComplete && !this.executionStarted ? this.argumentPreview : undefined;
			if (preview !== this.editCallPreview) {
				this.editCallPreview = preview;
				this.callArgumentText = undefined;
			}
			this.callArgumentText ??= this.formatEditCall(preview);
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
		this.callArgumentText ??= escapeControls(JSON.stringify(this.args) ?? "");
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

	updateArgs(args: unknown, committed = false): void {
		if (args === this.args && !(committed && this.argumentPreview)) return;
		if (args !== this.args) this.callArgumentText = undefined;
		this.args = args;
		if (committed) this.argumentPreview = undefined;
		this.argsPending = true;
		this.ui.requestRender();
	}
	setArgumentPreview(text: string | undefined): void {
		if (this.argsComplete || !this.isPartial || this.executionStarted) return;
		const preview = text || undefined;
		if (this.argumentPreview === preview) return;
		this.argumentPreview = preview;
		this.argsPending = true;
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStartedAt ??= performance.now();
		this.executionStarted = true;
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
		this.argumentPreview = undefined;
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(result: ToolResult, isPartial = false): void {
		this.argumentPreview = undefined;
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
			? (text: string) => theme.bg("toolPendingBg", text)
			: failed
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		this.hideComponent = false;
		const selfRendered = this.getRenderShell() === "self";
		const selfRenderedEdit = selfRendered && (this.toolName === "edit" || this.toolName === "edit_file");
		const callContainer = this.contentBox;
		const resultContainer = selfRendered ? this.selfRenderContainer : this.resultBox;
		resultContainer.clear();
		callContainer.setBgFn(bgFn);
		this.resultBox.setBgFn(
			this.isPartial ? bgFn : failed ? failedToolResultBackground : successfulToolResultBackground,
		);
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
		if (!selfRenderedEdit && this.callTiming && (component || this.completionTiming)) {
			resultContainer.addChild(new Spacer(1));
		}
		if (component) resultContainer.addChild(component);
		if (this.completionTiming) {
			resultContainer.addChild(
				new Text(`\n${theme.fg("muted", this.completionTiming)}`, selfRenderedEdit ? 1 : 0, 0),
			);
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
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}
}
