"""Extend Pi 0.84.2 with a vetoable, awaited model selection hook."""

# ruff: noqa: E501

from pi_precontinuation_patch_types import FilePatch


DIST = "node_modules/@earendil-works/pi-coding-agent/dist"
SESSION = "dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f"
RUNNER = "b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d"
RUNNER_TYPES = "9aca8366afd3a4f0778d294d63d0dc3a9e8b297f499c2a9dfd39ab292bc801cd"
EXTENSION_TYPES = "f2c7df6c808598794ef528d758ea18891828b6d97251a20ea74d92108e63d645"
EXTENSION_INDEX = "54f6e343b9a5542fa5a7dad8400d2450bc3be2ab1d410bc1bfb245d82df38bf9"
SDK_INDEX = "c008e9286b62018fe0c294edb0d2dc9451209a276aaef97e179d15f38504ca89"
PICKER = "3873621f7d703df6d5771c20da7f07978d4cb4235ea413cc2b035785e8dea4e8"
INTERACTIVE = "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6"


PATCHES = (
    FilePatch(
        f"{DIST}/core/sdk.js", "225053853f1a0bee80419001e24cb6676b43cb5cc8f111d60770641bff4370be",
        b"    let model = options.model;\n",
        b"""    let model = options.model;
    if (options.sessionStartEvent?.reason === "new") {
        const backend = globalThis[Symbol.for("coherence.pi.managed-backend")];
        model = await backend?.newSessionModel?.(modelRuntime) ?? model;
    }
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""    async setModel(model) {
        if (!(await this._modelRuntime.checkAuth(model.provider))) {
            throw new Error(`No API key for ${model.provider}/${model.id}`);
        }
        const previousModel = this.model;
        const thinkingLevel = this._getThinkingLevelForModelSwitch();
        this.agent.state.model = model;
        this.sessionManager.appendModelChange(model.provider, model.id);
        this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
        // Re-clamp thinking level for new model's capabilities
        this.setThinkingLevel(thinkingLevel);
        await this._emitModelSelect(model, previousModel, "set");
    }
""",
        b"""    async setModel(model) {
        await this._selectModel(model, "set");
    }
    _modelRequestPreparations = 0;
    _selectingModel = false;
    get isSelectingModel() {
        return this._selectingModel;
    }
    _assertNoModelSelection() {
        if (this._selectingModel) {
            throw new Error("Wait for model selection to finish before starting another operation.");
        }
    }
    async _selectModel(model, source, scopedThinkingLevel) {
        this._assertNoModelSelection();
        const guardSelection = this._extensionRunner.hasHandlers("before_model_select");
        if (guardSelection) {
            if (this.isStreaming || this.isCompacting || this._modelRequestPreparations > 0) {
                throw new Error("Wait for the current request to finish before changing models.");
            }
            this._selectingModel = true;
        }
        let previousModel;
        try {
            if (source === "set" && !(await this._modelRuntime.checkAuth(model.provider))) {
                throw new Error(`No API key for ${model.provider}/${model.id}`);
            }
            previousModel = this.model;
            if (guardSelection) {
                await this._extensionRunner.emitBeforeModelSelect({
                    type: "before_model_select", model, previousModel, source,
                });
            }
            const thinkingLevel = this._getThinkingLevelForModelSwitch(scopedThinkingLevel);
            this.agent.state.model = model;
            this.sessionManager.appendModelChange(model.provider, model.id);
            this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
            this.setThinkingLevel(thinkingLevel);
        }
        finally {
            if (guardSelection) this._selectingModel = false;
        }
        await this._emitModelSelect(model, previousModel, source);
    }
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""        const thinkingLevel = this._getThinkingLevelForModelSwitch(next.thinkingLevel);
        // Apply model
        this.agent.state.model = next.model;
        this.sessionManager.appendModelChange(next.model.provider, next.model.id);
        this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
        // Apply thinking level.
        // - Explicit scoped model thinking level overrides current session level
        // - Undefined scoped model thinking level inherits the current session preference
        // setThinkingLevel clamps to model capabilities.
        this.setThinkingLevel(thinkingLevel);
        await this._emitModelSelect(next.model, currentModel, "cycle");
""",
        b'        await this._selectModel(next.model, "cycle", next.thinkingLevel);\n',
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""        const thinkingLevel = this._getThinkingLevelForModelSwitch();
        this.agent.state.model = nextModel;
        this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
        this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
        // Re-clamp thinking level for new model's capabilities
        this.setThinkingLevel(thinkingLevel);
        await this._emitModelSelect(nextModel, currentModel, "cycle");
""",
        b'        await this._selectModel(nextModel, "cycle");\n',
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""        const preflightResult = options?.preflightResult;
        let messages;
""",
        b"""        const preflightResult = options?.preflightResult;
        let messages;
        let preparingModelRequest = false;
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""            if (this._compactionAbortController !== undefined) {
                throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
""",
        b"""            this._assertNoModelSelection();
            this._modelRequestPreparations++;
            preparingModelRequest = true;
            if (this._compactionAbortController !== undefined) {
                throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""        }
        catch (error) {
            preflightResult?.(false);
            throw error;
        }
        if (!messages) {
            return;
        }
        preflightResult?.(true);
        await this._runAgentPrompt(messages);
""",
        b"""            preflightResult?.(true);
        }
        catch (error) {
            preflightResult?.(false);
            throw error;
        }
        finally {
            if (preparingModelRequest) this._modelRequestPreparations--;
        }
        if (!messages) {
            return;
        }
        await this._runAgentPrompt(messages);
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""        else if (options?.triggerTurn) {
            await this._runAgentPrompt(appMessage);
""",
        b"""        else if (options?.triggerTurn) {
            this._assertNoModelSelection();
            await this._runAgentPrompt(appMessage);
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"""    async compact(customInstructions) {
        await this.abort();
""",
        b"""    async compact(customInstructions) {
        this._assertNoModelSelection();
        this._modelRequestPreparations++;
        try {
            await this.abort();
        }
        finally {
            this._modelRequestPreparations--;
        }
""",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"    async navigateTree(targetId, options = {}) {\n",
        b"    async navigateTree(targetId, options = {}) {\n        this._assertNoModelSelection();\n",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.js", SESSION,
        b"    async reload(options) {\n",
        b"    async reload(options) {\n        this._assertNoModelSelection();\n",
    ),
    FilePatch(
        f"{DIST}/core/extensions/runner.js", RUNNER,
        b"    async emit(event) {\n",
        b"""    async emitBeforeModelSelect(event) {
        const ctx = this.createContext();
        for (const extension of this.extensions) {
            for (const handler of extension.handlers.get(event.type) ?? []) {
                const result = await handler(event, ctx);
                if (result?.error) throw new Error(result.error);
            }
        }
    }
    async emit(event) {
""",
    ),
    FilePatch(
        f"{DIST}/core/extensions/runner.d.ts", RUNNER_TYPES,
        b"BeforeAgentStartEventResult, BeforeProviderHeadersEvent,",
        b"BeforeAgentStartEventResult, BeforeModelSelectEvent, BeforeProviderHeadersEvent,",
    ),
    FilePatch(
        f"{DIST}/core/extensions/runner.d.ts", RUNNER_TYPES,
        b"| BeforeAgentStartEvent | MessageEndEvent",
        b"| BeforeAgentStartEvent | BeforeModelSelectEvent | MessageEndEvent",
    ),
    FilePatch(
        f"{DIST}/core/extensions/runner.d.ts", RUNNER_TYPES,
        b"    private isSessionBeforeEvent;\n",
        b"    private isSessionBeforeEvent;\n    emitBeforeModelSelect(event: BeforeModelSelectEvent): Promise<void>;\n",
    ),
    FilePatch(
        f"{DIST}/core/extensions/types.d.ts", EXTENSION_TYPES,
        b"/** Fired when a new model is selected */\n",
        b"""/** Awaited before setting or cycling the model. Return an error or throw to veto selection. */
export interface BeforeModelSelectEvent {
    type: "before_model_select";
    model: Model<any>;
    previousModel: Model<any> | undefined;
    source: Exclude<ModelSelectSource, "restore">;
}
export interface BeforeModelSelectResult {
    error: string;
}
/** Fired when a new model is selected */
""",
    ),
    FilePatch(
        f"{DIST}/core/extensions/types.d.ts", EXTENSION_TYPES,
        b"| ModelSelectEvent | ThinkingLevelSelectEvent",
        b"| BeforeModelSelectEvent | ModelSelectEvent | ThinkingLevelSelectEvent",
    ),
    FilePatch(
        f"{DIST}/core/extensions/types.d.ts", EXTENSION_TYPES,
        b'    on(event: "model_select", handler: ExtensionHandler<ModelSelectEvent>): void;\n',
        b'    on(event: "before_model_select", handler: ExtensionHandler<BeforeModelSelectEvent, BeforeModelSelectResult>): void;\n'
        b'    on(event: "model_select", handler: ExtensionHandler<ModelSelectEvent>): void;\n',
    ),
    FilePatch(
        f"{DIST}/core/extensions/index.d.ts", EXTENSION_INDEX,
        b"export type { AfterProviderResponseEvent,",
        b'export type { BeforeModelSelectEvent, BeforeModelSelectResult } from "./types.ts";\n'
        b"export type { AfterProviderResponseEvent,",
    ),
    FilePatch(
        f"{DIST}/index.d.ts", SDK_INDEX,
        b"export type { AgentEndEvent,",
        b'export type { BeforeModelSelectEvent, BeforeModelSelectResult } from "./core/extensions/index.ts";\n'
        b"export type { AgentEndEvent,",
    ),
    FilePatch(
        f"{DIST}/core/agent-session.d.ts", "0a40118419785cacb7d2aa9d41a8cf60131ad76fc147bccf6a628b5e8c88fec6",
        b"    get isIdle(): boolean;\n",
        b"    get isIdle(): boolean;\n    get isSelectingModel(): boolean;\n",
    ),
    FilePatch(
        f"{DIST}/modes/interactive/components/model-selector.js", PICKER,
        b"    handleInput(keyData) {\n",
        b"    handleInput(keyData) {\n        if (this.closed) return;\n",
    ),
    FilePatch(
        f"{DIST}/modes/interactive/components/model-selector.js", PICKER,
        b"""    handleSelect(model) {
        this.dispose();
        // Save as new default
        this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
        this.onSelectCallback(model);
""",
        b"""    handleSelect(model) {
        if (this.closed) return;
        this.dispose();
        this.refreshStatusMessage = `Selecting ${model.name || model.id}...`;
        this.refreshStatusSuccess = false;
        this.updateList();
        this.tui.requestRender();
        this.onSelectCallback(model);
""",
    ),
    FilePatch(
        f"{DIST}/modes/interactive/interactive-mode.js", INTERACTIVE,
        b"""            // Handle commands
            if (text === "/settings") {
""",
        b"""            if (this.session.isSelectingModel) {
                this.editor.setText(text);
                this.showStatus("Wait for model selection to finish before submitting.");
                return;
            }
            // Handle commands
            if (text === "/settings") {
""",
    ),
)
