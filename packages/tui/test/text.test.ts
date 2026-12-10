import assert from "node:assert";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";

describe("Text", () => {
	it("keeps its wrapped lines when the same text is set again", () => {
		const text = new Text("hello world", 0, 0);
		const lines = text.render(5);
		text.setText("hello world");
		assert.strictEqual(text.render(5), lines);
	});

	it("wraps only the supplied changed logical lines and preserves their ANSI context", () => {
		const source = ["\x1b[31mstart of styled text", "\twide 字字 and e\u0301", "old tail"];
		const readLines: number[] = [];
		const lines = new Proxy(source, {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) readLines.push(Number(key));
				return Reflect.get(target, key, receiver);
			},
		});
		const background = (line: string) => `\x1b[45m${line}\x1b[49m`;
		const width = 12;
		const text = new Text("", 1, 1, background);
		text.setLines(lines);
		const first = text.render(width);
		const firstSnapshot = [...first];
		assert.deepStrictEqual(first, new Text(source.join("\n"), 1, 1, background).render(width));

		source[2] = "new styled tail";
		text.setLines(lines, 2);
		source.push("still styled\x1b[39m normal", "");
		text.setLines(lines, 3);
		readLines.length = 0;
		const updated = text.render(width);
		assert.deepStrictEqual(readLines, [2, 3, 4]);
		assert.deepStrictEqual(updated, new Text(source.join("\n"), 1, 1, background).render(width));
		assert.deepStrictEqual(first, firstSnapshot);
		assert.strictEqual(text.render(width), updated);
	});

	it("handles truncation, blank lines, padding changes and switching to string input", () => {
		const text = new Text("", 1, 1);
		const initial = ["\t", "", "abc"];
		text.setLines(initial);
		assert.deepStrictEqual(text.render(3), new Text(initial.join("\n"), 1, 1).render(3));
		assert.deepStrictEqual(text.render(1), new Text(initial.join("\n"), 1, 1).render(1));

		const blank = ["\t", ""];
		text.setLines(blank, 2);
		assert.deepStrictEqual(text.render(5), []);
		const appended = [...blank, "字"];
		text.setLines(appended, 2);
		text.setPaddingX(0);
		assert.deepStrictEqual(text.render(5), new Text(appended.join("\n"), 0, 1).render(5));

		text.setText("first\r\nsecond");
		assert.deepStrictEqual(text.render(5), new Text("first\r\nsecond", 0, 1).render(5));
		text.setLines(["replacement"]);
		assert.deepStrictEqual(text.render(5), new Text("replacement", 0, 1).render(5));
	});
});
