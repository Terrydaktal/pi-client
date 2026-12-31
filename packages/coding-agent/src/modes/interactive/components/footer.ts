import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Component, sliceByColumn, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { areExperimentalFeaturesEnabled } from "../../../core/experimental.ts";
import type { ContextUsage, ModelFooterStatus } from "../../../core/extensions/types.ts";
import type { ReadonlyFooterDataProvider } from "../../../core/footer-data-provider.ts";
import { addUsageToTotals, createUsageTotals, type UsageTotals } from "../../../core/usage-totals.ts";
import { getModelDisplayId, type ModelSearchItem } from "../model-search.ts";
import { theme } from "../theme/theme.ts";

/**
 * Sanitize text for display in a single-line status.
 * Removes newlines, tabs, carriage returns, and other control characters.
 */
const compactionProgressKey = Symbol.for("qwen.radiance.compaction.progress");
const requestContextKey = Symbol.for("qwen.radiance.request.context");
type ContextMetrics = Map<string | undefined, { getContextTokens?(): number | undefined }>;
const contextMetrics = globalThis as typeof globalThis & {
	[compactionProgressKey]?: ContextMetrics;
	[requestContextKey]?: ContextMetrics;
};

function sanitizeStatusText(text: string, preserveSpacing = false): string {
	// Controlled telemetry reserves numeric columns; retain their layout padding.
	// Still flatten line controls, and keep normal status sanitization unchanged.
	const cleaned = text.replace(/[\r\n\t]/g, " ");
	return preserveSpacing ? cleaned : cleaned.replace(/ +/g, " ").trim();
}

/**
 * Format token counts for compact footer display.
 */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;

	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const relativeToHome = relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));

	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

interface SessionStats {
	session: AgentSession;
	sessionId: string;
	sessionName: string | undefined;
	leafRevision: number;
	leafId: string | null;
	entryCount: number;
	limitsModel: unknown;
	usageTotals: UsageTotals;
	compactionCount: number;
	contextUsage: ContextUsage | undefined;
}

/**
 * Footer component that shows pwd, token stats, and context usage.
 * Computes token/context stats from session, gets git branch and extension statuses from provider.
 */
export class FooterComponent implements Component {
	private autoCompactEnabled = true;
	private session: AgentSession;
	private footerData: ReadonlyFooterDataProvider;
	private sessionStats?: SessionStats;
	private modelStatus?: ModelSearchItem & ModelFooterStatus;

	constructor(session: AgentSession, footerData: ReadonlyFooterDataProvider) {
		this.session = session;
		this.footerData = footerData;
	}

	setSession(session: AgentSession): void {
		this.session = session;
		this.modelStatus = undefined;
	}

	setModelStatus(model: ModelSearchItem, status: ModelFooterStatus | undefined): boolean {
		const current = this.modelStatus;
		const matches = current?.provider === model.provider && current.id === model.id;
		if (status) {
			if (matches && current.tone === status.tone && current.text === status.text) return false;
			this.modelStatus = { provider: model.provider, id: model.id, tone: status.tone, text: status.text };
		} else {
			if (!matches) return false;
			this.modelStatus = undefined;
		}
		return true;
	}

	setAutoCompactEnabled(enabled: boolean): void {
		this.autoCompactEnabled = enabled;
	}

	/**
	 * No-op: git branch caching now handled by provider.
	 * Kept for compatibility with existing call sites in interactive-mode.
	 */
	invalidate(): void {
		// No-op: git branch is cached/invalidated by provider
	}

	/**
	 * Clean up resources.
	 * Git watcher cleanup now handled by provider.
	 */
	dispose(): void {
		// Git watcher cleanup handled by provider
	}

	/**
	 * Usage totals and context usage scan the whole session, and the footer renders on every frame.
	 * Entries are append-only and every append moves the leaf, so the results only change with the
	 * session, leaf, entry count, or the model whose context window applies.
	 */
	private getSessionStats(): SessionStats {
		const sessionManager = this.session.sessionManager;
		const entryCount = sessionManager.getEntryCount();
		const sessionId = sessionManager.getSessionId();
		const leafId = sessionManager.getLeafId();
		const limitsModel = this.session.routedModel?.model ?? this.session.model;
		const cached = this.sessionStats;
		if (
			cached &&
			cached.session === this.session &&
			cached.sessionId === sessionId &&
			cached.leafId === leafId &&
			cached.leafRevision === sessionManager.leafRevision &&
			cached.entryCount === entryCount &&
			cached.limitsModel === limitsModel
		) {
			return cached;
		}

		// Calculate cumulative usage from ALL session entries (not just post-compaction messages)
		const usageTotals = createUsageTotals();
		let compactionCount = 0;

		for (const entry of sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				addUsageToTotals(usageTotals, entry.message.usage);
			} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
				addUsageToTotals(usageTotals, entry.message.usage);
			} else if (entry.type === "compaction") {
				compactionCount += 1;
				if (entry.usage) addUsageToTotals(usageTotals, entry.usage);
			} else if (entry.type === "branch_summary" && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
		}

		// Calculate context usage from session (handles compaction correctly).
		// After compaction, tokens are unknown until the next LLM response.
		const contextUsage = this.session.getContextUsage("saved");
		this.sessionStats = {
			session: this.session,
			sessionId,
			sessionName: sessionManager.getSessionName(),
			leafRevision: sessionManager.leafRevision,
			leafId,
			entryCount,
			limitsModel,
			usageTotals,
			compactionCount,
			contextUsage,
		};
		return this.sessionStats;
	}

	render(width: number): string[] {
		const state = this.session.state;
		const { usageTotals, compactionCount, sessionName, contextUsage: savedContextUsage } = this.getSessionStats();
		// Measured live request usage is display-only and scoped to this session.
		// A prompt's size is known before its KV state has finished prefilling.
		const sessionKey = this.session.sessionManager.getSessionFile?.() ?? this.session.sessionManager.getSessionId?.();
		const compaction = contextMetrics[compactionProgressKey]?.get(sessionKey);
		const compactionTokens = compaction?.getContextTokens?.();
		const requestContext = contextMetrics[requestContextKey]?.get(sessionKey);
		const liveTokens = compactionTokens ?? requestContext?.getContextTokens?.();
		const modelContextWindow = state.model?.contextWindow;
		const contextUsage =
			liveTokens !== undefined &&
			Number.isSafeInteger(liveTokens) &&
			liveTokens >= 0 &&
			modelContextWindow !== undefined &&
			Number.isSafeInteger(modelContextWindow) &&
			modelContextWindow > 0
				? {
						tokens: liveTokens,
						contextWindow: modelContextWindow,
						percent: (liveTokens / modelContextWindow) * 100,
					}
				: state.isStreaming
					? (this.session.getContextUsage("streaming") ?? savedContextUsage)
					: savedContextUsage;
		const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow ?? 0;
		const contextPercentValue = contextUsage?.percent ?? 0;
		const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

		// Replace home directory with ~
		let pwd = formatCwdForFooter(this.session.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);

		// Add git branch if available
		const branch = this.footerData.getGitBranch();
		if (branch) {
			pwd = `${pwd} (${branch})`;
		}

		// Add session name if set
		if (sessionName) {
			pwd = `${pwd} • ${sessionName}`;
		}

		// Build stats line. The GPU monitor is an inline status: extensions
		// publish it through the ordinary status API while the footer keeps it
		// alongside the counters instead of allocating a permanent extra row.
		const extensionStatuses = this.footerData.getExtensionStatuses();
		const gpuTemperatureStatus = extensionStatuses.get("qwen-gpu-temperature");
		const provider = state.model?.provider;
		// Cache status is scoped to its publishing backend, including legacy keys.
		const legacyCacheKey =
			provider === "qwen-r9700"
				? "qwen-cache-residency"
				: provider === "qwen4-r9700"
					? "qwen4-cache-residency"
					: undefined;
		const cacheResidencyStatus = provider
			? (extensionStatuses.get(`${provider}-cache-residency`) ??
				(legacyCacheKey === undefined ? undefined : extensionStatuses.get(legacyCacheKey)))
			: undefined;
		const statsParts = [];
		const uncachedInput = usageTotals.input + usageTotals.cacheWrite;
		if (usageTotals.cacheRead) statsParts.push(`c${formatTokens(usageTotals.cacheRead)}`);
		if (uncachedInput) statsParts.push(`u${formatTokens(uncachedInput)}`);
		if (usageTotals.output) statsParts.push(`o${formatTokens(usageTotals.output)}`);

		// Kimi Coding is subscription-backed despite using API-key authentication.
		const usingSubscription = state.model
			? state.model.provider === "kimi-coding" || this.session.modelRuntime.isUsingSubscription(state.model.provider)
			: false;
		if (usageTotals.cost || usingSubscription) {
			const costStr = `$${usageTotals.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`;
			statsParts.push(costStr);
		}

		const usageParts = statsParts.splice(0);
		// Colorize context percentage based on usage
		let contextPercentStr: string;
		const autoIndicator = this.autoCompactEnabled ? `auto (${compactionCount})` : "";
		// Show the full counter and limit with thousands separators.
		// Preserve unknown usage after compaction until Pi has fresh usage.
		const contextTokens = contextUsage?.tokens;
		const contextCount =
			contextTokens !== undefined &&
			contextTokens !== null &&
			Number.isSafeInteger(contextTokens) &&
			contextTokens >= 0
				? contextTokens.toLocaleString("en-GB")
				: "?";
		const contextLimit =
			Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow.toLocaleString("en-GB") : "?";
		const percentDisplay = contextCount === "?" || contextLimit === "?" ? "?" : contextPercent;
		const contextPercentDisplay = `${contextCount} / ${contextLimit} (${percentDisplay}%)`;
		if (contextPercentValue > 90) {
			contextPercentStr = theme.fg("error", contextPercentDisplay);
		} else if (contextPercentValue > 75) {
			contextPercentStr = theme.fg("warning", contextPercentDisplay);
		} else {
			contextPercentStr = contextPercentDisplay;
		}
		statsParts.push(contextPercentStr);
		if (autoIndicator) statsParts.push(autoIndicator);
		const telemetry = [];
		for (const status of [cacheResidencyStatus, gpuTemperatureStatus]) {
			if (typeof status === "string" && status.trim().length > 0) {
				telemetry.push(theme.fg("dim", sanitizeStatusText(status, true)));
			}
		}
		if (usageParts.length > 0) {
			statsParts.push("·", ...usageParts);
		}
		if (areExperimentalFeaturesEnabled()) {
			statsParts.push(`${theme.fg("dim", "•")} ${theme.bold(theme.fg("warning", "xp"))}`);
		}

		const styledStats = statsParts.map((part) => (part === "·" ? part : theme.fg("dim", part))).join(" ");
		const modelName = sanitizeStatusText(getModelDisplayId(state.model) || "no-model");
		const status =
			this.modelStatus && this.modelStatus.provider === provider && this.modelStatus.id === state.model?.id
				? this.modelStatus
				: undefined;
		const modelColor = status?.tone ?? "dim";
		const thinkingLevel = state.model?.reasoning ? state.thinkingLevel || "off" : "";
		const thinking = thinkingLevel === "off" ? "thinking off" : thinkingLevel;
		const statuses: string[] = [];
		const plan = extensionStatuses.get("qwen-plan");
		if (plan) statuses.push(theme.fg(plan === "Read-only" ? "warning" : "error", sanitizeStatusText(plan)));
		if (status?.text) statuses.push(theme.fg("dim", sanitizeStatusText(status.text)));
		for (const [key, text] of extensionStatuses) {
			if (key === "qwen-gpu-temperature" || key === "qwen-plan" || key.endsWith("-cache-residency")) continue;
			statuses.push(theme.fg("dim", sanitizeStatusText(text)));
		}
		const routed = this.session.routedModel;
		const separator = routed ? " • " : " · ";
		const thinkingStatus = thinking ? `${separator}${sanitizeStatusText(thinking)}` : "";
		const routeStatus = routed
			? ` → ${sanitizeStatusText(routed.model.id)}${routed.thinkingLevel ? ` • ${sanitizeStatusText(routed.thinkingLevel)}` : ""}`
			: "";
		const workspace = theme.fg("dim", sanitizeStatusText(pwd));
		const footerWidth = Math.max(1, width);
		const prefix = `${[workspace, styledStats, ...telemetry].filter((part) => part.length > 0).join(" · ")} ·`;
		const rows = wrapTextWithAnsi(prefix, footerWidth);
		const last = rows.pop() ?? "";
		const remaining = footerWidth - visibleWidth(last) - 1;
		// The model can use the rest of the current row even when its whole name would fit on a new row.
		const head =
			remaining > 0 && visibleWidth(modelName) > remaining ? sliceByColumn(modelName, 0, remaining, true) : "";
		if (head) rows.push(`${last} ${theme.fg(modelColor, head)}`);
		const tail = theme.fg(modelColor, modelName.slice(head.length));
		const ending = [tail + theme.fg("dim", thinkingStatus + routeStatus), ...statuses].join(" · ");
		return rows.concat(wrapTextWithAnsi(head ? ending : `${last} ${ending}`, footerWidth));
	}
}
