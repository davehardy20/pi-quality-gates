import { micromark } from "micromark";
import { math, mathHtml } from "micromark-extension-math";
import { escape as escapeGlob, minimatch } from "minimatch";
import { describe, expect, it } from "vitest";

describe("patched dependency compatibility", () => {
	it("preserves project glob matching and literal punctuation", () => {
		expect(minimatch("src/widget.test.ts", "src/**/*.{ts,tsx}")).toBe(true);
		expect(minimatch("src/widget.py", "src/**/*.{ts,tsx}")).toBe(false);
		const literal = "src/[literal]*?.ts";
		expect(minimatch(literal, escapeGlob(literal))).toBe(true);
		expect(minimatch("src/other.ts", escapeGlob(literal))).toBe(false);
	});

	it("renders inline and block math through the existing micromark adapter", () => {
		const html = micromark("Inline $x^2$.\n\n$$\n\\frac{1}{2}\n$$\n", {
			extensions: [math()],
			htmlExtensions: [mathHtml()],
		});
		expect(html).toContain("math-inline");
		expect(html).toContain("math-display");
		expect(html).toContain("katex");
	});

	it("keeps untrusted math hyperlinks disabled", () => {
		const html = micromark("$\\href{javascript:alert(1)}{link}$", {
			extensions: [math()],
			htmlExtensions: [mathHtml()],
		});
		expect(html).not.toContain("<a ");
		expect(html).not.toContain('href="javascript:');
	});
});
