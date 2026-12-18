import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => Promise<void> };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	waitForManagedBackend: (text: string) => Promise<boolean>;
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type InputContext = {
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
};

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	setupEditorSubmitHandler(this: SubmitContext): void;
	getUserInput(this: InputContext): Promise<string>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(): SubmitContext {
	return {
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		waitForManagedBackend: vi.fn(async () => true),
		pendingUserInputs: [],
	};
}

describe("InteractiveMode startup input", () => {
	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Startup is still in progress");
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual(["early prompt"]);
		expect(context.waitForManagedBackend).toHaveBeenCalledWith("early prompt");
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it.each(["idle", "streaming", "compacting"])("keeps invalid commands local while %s", async (mode) => {
		const context = Object.assign(Object.setPrototypeOf(createSubmitContext(), InteractiveMode.prototype), {
			showError: vi.fn(),
			queueCompactionMessage: vi.fn(),
		});
		context.session.isStreaming = mode === "streaming";
		context.session.isCompacting = mode === "compacting";
		context.session.extensionRunner = { getCommand: () => undefined };
		context.session.isPromptCommand = () => false;
		context.setupEditorSubmitHandler();
		context.editor.onSubmit = context.defaultEditor.onSubmit;
		for (const text of ["/", "/bakend status", "/quit extra", "/skill:missing", "/tmp/foo"]) {
			context.editor.getText = () => text;
			await context.editor.onSubmit(text);
			expect(context.editor.setText).toHaveBeenLastCalledWith(text);
			await context.handleFollowUp();
			expect(context.editor.setText).toHaveBeenLastCalledWith(text);
			expect(context.showError).toHaveBeenLastCalledWith(expect.stringContaining("Unknown slash command"));
		}
		expect(context.showError).toHaveBeenCalledTimes(10);
		expect(context.waitForManagedBackend).not.toHaveBeenCalled();
		expect(context.editor.addToHistory).not.toHaveBeenCalled();
		expect(context.pendingUserInputs).toEqual([]);
		expect(context.queueCompactionMessage).not.toHaveBeenCalled();
		expect(context.session.prompt).not.toHaveBeenCalled();
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			pendingUserInputs: ["queued prompt"],
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toBe("queued prompt");
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});
});
