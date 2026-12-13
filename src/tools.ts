import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_DEPTH = 40;
const MAX_POWER_BASE = 1_000_000;
const MAX_POWER_EXPONENT = 64;

/** A small arithmetic parser; expressions are never evaluated as JavaScript. */
class ArithmeticParser {
	private position = 0;

	constructor(private readonly input: string) {}

	parse(): number {
		const value = this.parseAdditive(0);
		this.skipWhitespace();
		if (this.position !== this.input.length) this.fail("unexpected input");
		if (!Number.isFinite(value)) this.fail("result is not finite");
		return value;
	}

	private parseAdditive(depth: number): number {
		let value = this.parseMultiplicative(depth);
		while (true) {
			this.skipWhitespace();
			const operator = this.consume("+") ? "+" : this.consume("-") ? "-" : undefined;
			if (!operator) return value;
			const right = this.parseMultiplicative(depth);
			value = operator === "+" ? value + right : value - right;
		}
	}

	private parseMultiplicative(depth: number): number {
		let value = this.parseUnary(depth);
		while (true) {
			this.skipWhitespace();
			// Exponentiation belongs to parsePower(), not the multiplicative level.
			if (this.input.startsWith("**", this.position)) return value;
			const selected = this.consume("//") ? "//"
				: this.consume("*") ? "*"
				: this.consume("/") ? "/"
				: this.consume("%") ? "%"
				: undefined;
			if (!selected) return value;
			const right = this.parseUnary(depth);
			if ((selected === "/" || selected === "//" || selected === "%") && right === 0) this.fail("division by zero");
			if (selected === "*") value *= right;
			else if (selected === "/") value /= right;
			else if (selected === "//") value = Math.floor(value / right);
			else value = floorModulo(value, right);
		}
	}

	private parseUnary(depth: number): number {
		this.skipWhitespace();
		if (this.consume("+")) return this.parseUnary(depth + 1);
		if (this.consume("-")) return -this.parseUnary(depth + 1);
		return this.parsePower(depth);
	}

	private parsePower(depth: number): number {
		const base = this.parsePrimary(depth);
		this.skipWhitespace();
		if (!this.consume("**")) return base;
		const exponent = this.parseUnary(depth + 1);
		if (Math.abs(base) > MAX_POWER_BASE || Math.abs(exponent) > MAX_POWER_EXPONENT) this.fail("power operation is too large");
		return base ** exponent;
	}

	private parsePrimary(depth: number): number {
		this.checkDepth(depth);
		this.skipWhitespace();
		if (this.consume("(")) {
			const value = this.parseAdditive(depth + 1);
			this.skipWhitespace();
			if (!this.consume(")")) this.fail("missing closing parenthesis");
			return value;
		}
		const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.input.slice(this.position));
		if (!match) this.fail("expected a number or parenthesized expression");
		this.position += match[0].length;
		return Number(match[0]);
	}

	private skipWhitespace(): void {
		while (/\s/.test(this.input[this.position] ?? "")) this.position += 1;
	}

	private consume(token: string): boolean {
		if (!this.input.startsWith(token, this.position)) return false;
		this.position += token.length;
		return true;
	}

	private checkDepth(depth: number): void {
		if (depth > MAX_DEPTH) this.fail("expression is nested too deeply");
	}

	private fail(reason: string): never {
		throw new Error(`Invalid arithmetic expression at position ${this.position + 1}: ${reason}`);
	}
}

function floorModulo(left: number, right: number): number {
	return ((left % right) + right) % right;
}

export function calculate(expression: string): string {
	if (!expression.trim()) throw new Error("Expression cannot be empty");
	const value = new ArithmeticParser(expression).parse();
	if (!Number.isFinite(value)) throw new Error("Arithmetic result is not finite");
	return `${expression} = ${value}`;
}

export function getLocalTime(now = new Date()): string {
	const pad = (value: number): string => String(value).padStart(2, "0");
	const offsetMinutes = -now.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? "+" : "-";
	const absoluteOffset = Math.abs(offsetMinutes);
	const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
		`T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
	const offset = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;
	const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(now);
	return `${local}${offset} (${weekday})`;
}

function textResult(text: string): { content: [{ type: "text"; text: string }]; details: Record<string, never> } {
	return { content: [{ type: "text", text }], details: {} };
}

/** Core utility tools exposed through Pi's custom-tool API. */
export function createCoreTools(): ToolDefinition[] {
	return [
		defineTool({
			name: "get_time",
			label: "Get time",
			description: "Get the current local time in ISO 8601 format, including timezone and weekday.",
			promptSnippet: "get the current local time",
			parameters: Type.Object({}, { additionalProperties: false }),
			execute: async () => textResult(getLocalTime()),
		}),
		defineTool({
			name: "calculate",
			label: "Calculate",
			description: "Calculate arithmetic containing only numbers, parentheses, and + - * / // % ** operators.",
			promptSnippet: "evaluate arithmetic expressions safely",
			promptGuidelines: ["Use calculate for arithmetic instead of mental arithmetic when precision matters."],
			parameters: Type.Object({
				expression: Type.String({ description: "Arithmetic expression, for example 1 + 2 * 3" }),
			}, { additionalProperties: false }),
			execute: async (_toolCallId, params) => textResult(calculate(params.expression)),
		}),
	];
}
