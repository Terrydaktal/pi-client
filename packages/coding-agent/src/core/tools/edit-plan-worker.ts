import { createHash } from "node:crypto";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { type Edit, type FileEditPlan, prepareFileEdits } from "./edit-diff.ts";

interface WorkerRequest {
	bytes: Uint8Array;
	edits: Edit[];
	path: string;
}

type WorkerResponse = { value: FileEditPlan } | { error: string };

// Large previews and actual execution share a plan only for identical bytes and edits.
const editPlans = new Map<string, Promise<FileEditPlan>>();
let editPlanQueue: Promise<void> = Promise.resolve();
let planner: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function acquirePlanner(): Worker {
	clearTimeout(idleTimer);
	if (!planner) {
		const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { piEditPlan: true } });
		const forget = () => {
			if (planner === worker) planner = undefined;
		};
		worker.on("error", forget);
		worker.on("exit", forget);
		planner = worker;
	}
	planner.ref();
	return planner;
}

async function runPlan(request: WorkerRequest): Promise<FileEditPlan> {
	const worker = acquirePlanner();
	let removeListeners: (() => void) | undefined;
	try {
		return await new Promise<FileEditPlan>((resolve, reject) => {
			const message = (response: WorkerResponse) => {
				if ("error" in response) reject(new Error(response.error));
				else resolve(response.value);
			};
			const exited = (code: number) => reject(new Error(`Edit planner exited before returning a result (${code})`));
			removeListeners = () => {
				worker.off("message", message);
				worker.off("error", reject);
				worker.off("exit", exited);
			};
			worker.once("message", message);
			worker.once("error", reject);
			worker.once("exit", exited);
			worker.postMessage(request);
		});
	} finally {
		removeListeners?.();
		worker.unref();
		if (planner === worker) {
			idleTimer = setTimeout(() => {
				planner = undefined;
				void worker.terminate();
			}, 5_000).unref();
		}
	}
}

export function prepareEditPlan(bytes: Uint8Array, edits: Edit[], path: string): Promise<FileEditPlan> {
	const options = JSON.stringify([path, edits.map(({ oldText, newText }) => [oldText, newText])]);
	const key = `${createHash("sha256").update(bytes).digest("hex")}:${createHash("sha256").update(options).digest("hex")}`;
	const existing = editPlans.get(key);
	if (existing) return existing;

	const plan = editPlanQueue.then(() => runPlan({ bytes, edits, path }));
	editPlanQueue = plan.then(
		() => undefined,
		() => undefined,
	);
	editPlans.set(key, plan);
	if (editPlans.size > 2) {
		const oldest = editPlans.keys().next();
		if (!oldest.done) editPlans.delete(oldest.value);
	}
	const forget = () => {
		if (editPlans.get(key) === plan) editPlans.delete(key);
	};
	void plan.then(() => setTimeout(forget, 5_000).unref(), forget);
	return plan;
}

const port = parentPort;
if (!isMainThread && port && workerData?.piEditPlan === true) {
	port.on("message", (request: WorkerRequest) => {
		let response: WorkerResponse;
		try {
			response = { value: prepareFileEdits(request.bytes, request.edits, request.path) };
		} catch (error) {
			response = { error: error instanceof Error ? error.message : String(error) };
		}
		port.postMessage(response);
	});
}
