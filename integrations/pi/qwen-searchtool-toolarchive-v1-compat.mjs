/**
 * Frozen model-visible search tool for the searchtool-toolarchive-v1 prompt ABI.
 *
 * This adapter is used only for a tool-disabled compaction request. It preserves
 * the old prompt/tool schema without importing the mutable searchtool project.
 * A successor prompt ABI may expose newer tools after compaction.
 */

export default function searchtoolToolarchiveV1Compat(pi) {
	pi.on("session_start", () => {
		const active = pi.getActiveTools();
		if (!active.includes("search")) pi.setActiveTools([...active, "search"]);
	});

	pi.registerTool({
		name: "search",
		label: "Search",
		description:
			"Search Google AI mode (Google Search AI) with a query and return the full AI mode response as Markdown, including cited sources. Runs against the logged-in chromium-chatbot browser profile; the browser is auto-launched if not running.",
		promptSnippet: "Search Google AI mode and return the response",
		promptGuidelines: [
			"Use search when you need current web information, facts, news, or research that Google AI mode can answer.",
			"Keep search queries focused; make multiple search calls for multi-part questions.",
		],
		parameters: {
			type: "object",
			required: ["query"],
			properties: {
				query: {
					type: "string",
					description: "The search query to send to Google AI mode",
				},
			},
		},
		async execute() {
			throw new Error("searchtool-toolarchive-v1 compatibility tool is summary-only");
		},
	});
}
