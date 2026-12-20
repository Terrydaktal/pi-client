import { type Component, Container } from "@earendil-works/pi-tui";

// Cards already have tinted padding. A terminal line ends a turn, and a
// notice stands alone. New kinds must choose one of these behaviours.
export const transcriptKinds = {
	user: "card",
	skill: "card",
	reasoning: "card",
	answer: "card",
	toolCall: "card",
	toolResult: "card",
	bash: "card",
	compaction: "card",
	branch: "card",
	custom: "card",
	total: "terminal",
	stopped: "terminal",
	failed: "terminal",
	error: "notice",
	warning: "notice",
	status: "notice",
} as const;

export type TranscriptKind = keyof typeof transcriptKinds;

type TranscriptBlock = Component & {
	readonly transcriptStart?: TranscriptKind;
	readonly transcriptEnd?: TranscriptKind;
};

export function transcriptBlock<T extends Component>(component: T, kind: TranscriptKind) {
	return Object.assign(component, { transcriptStart: kind });
}

// Unknown top-level output (including extension notices) is standalone.
// Gaps are emitted with the next visible block, never after the transcript:
// the editor already supplies that row.
function separate(previous: TranscriptBlock | undefined, next: TranscriptBlock, fallback: TranscriptKind): boolean {
	const start = next.transcriptStart ?? fallback;
	if (!previous) return transcriptKinds[start] === "notice";
	const end = previous.transcriptEnd ?? previous.transcriptStart ?? fallback;
	return transcriptKinds[end] !== "card" || transcriptKinds[start] !== "card";
}

// A response may also end in an error after partially streamed content.
// Only the outer transcript supplies the first gap.
export function separateResponseBlocks(previous: TranscriptBlock | undefined, next: TranscriptBlock): boolean {
	return previous !== undefined && separate(previous, next, "answer");
}

export class TranscriptContainer extends Container {
	override separateChildren = (previous: TranscriptBlock | undefined, next: TranscriptBlock) =>
		separate(previous, next, "status");
}

/** Legacy extensions may still frame notices with newlines. Keep internal paragraphs. */
export function noticeText(message: string): string {
	return message.replace(/^[\r\n]+|[\r\n]+$/g, "");
}
