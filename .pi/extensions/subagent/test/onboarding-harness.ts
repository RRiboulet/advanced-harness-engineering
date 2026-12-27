/**
 * Test harness for the onboarding extension. Wraps the shared fake host with
 * scripted native prompts, model registry fixtures, and a keyboard driver for
 * the custom TUI dashboard.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { matchesKey } from "@earendil-works/pi-tui";

import { createFakeHost, type FakeHost, type FakeHostOptions } from "./fake-pi.ts";

export interface TempWorkspace {
	root: string;
	agentDir: string;
	cwd: string;
	cleanup: () => void;
}

export function createTempWorkspace(): TempWorkspace {
	const root = mkdtempSync(path.join(tmpdir(), "onboarding-test-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return {
		root,
		agentDir,
		cwd,
		cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
	};
}

export function writeJson(file: string, value: unknown): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJson<T = Record<string, unknown>>(file: string): T {
	return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function model(provider: string, id: string, name?: string, reasoning = true): Record<string, unknown> {
	return { provider, id, name: name ?? id, reasoning };
}

export interface OnboardingHostOptions extends FakeHostOptions {
	selectAnswers?: (string | undefined)[];
	confirmAnswers?: boolean[];
	inputAnswers?: (string | undefined)[];
}

export interface OnboardingHost {
	host: FakeHost;
	selectAnswers: (string | undefined)[];
	confirmAnswers: boolean[];
	inputAnswers: (string | undefined)[];
	selectCalls: { title: string; options: string[] }[];
	confirmCalls: { title: string; message: string }[];
	inputCalls: { title: string; placeholder?: string }[];
	customCalls: number;
	queueCustom: (handler: (factory: any, options?: unknown) => Promise<any>) => void;
	/** Drive the next custom UI component with key presses and return its done() result. */
	queueKeyDriver: (keys: string[], onRender?: (lines: string[]) => void) => void;
}

export function createOnboardingHost(options: OnboardingHostOptions = {}): OnboardingHost {
	const host = createFakeHost({
		hasUI: true,
		mode: "tui",
		...options,
	});
	const selectAnswers = [...(options.selectAnswers ?? [])];
	const confirmAnswers = [...(options.confirmAnswers ?? [])];
	const inputAnswers = [...(options.inputAnswers ?? [])];
	const selectCalls: { title: string; options: string[] }[] = [];
	const confirmCalls: { title: string; message: string }[] = [];
	const inputCalls: { title: string; placeholder?: string }[] = [];
	const customQueue: ((factory: any, options?: unknown) => Promise<any>)[] = [];
	let customCalls = 0;

	const ctx = host.ctx as unknown as {
		ui: {
			select: (title: string, opts: string[]) => Promise<string | undefined>;
			confirm: (title: string, message: string) => Promise<boolean>;
			input: (title: string, placeholder?: string) => Promise<string | undefined>;
			custom: (factory: any, options?: unknown) => Promise<any>;
		};
	};
	ctx.ui.select = async (title, opts) => {
		selectCalls.push({ title, options: [...opts] });
		return selectAnswers.shift();
	};
	ctx.ui.confirm = async (title, message) => {
		confirmCalls.push({ title, message });
		return confirmAnswers.shift() ?? false;
	};
	ctx.ui.input = async (title, placeholder) => {
		inputCalls.push({ title, placeholder });
		return inputAnswers.shift();
	};
	ctx.ui.custom = async (factory, customOptions) => {
		customCalls += 1;
		const handler = customQueue.shift();
		if (handler) return await handler(factory, customOptions);
		return undefined;
	};

	return {
		host,
		selectAnswers,
		confirmAnswers,
		inputAnswers,
		selectCalls,
		confirmCalls,
		inputCalls,
		get customCalls() {
			return customCalls;
		},
		queueCustom: (handler) => {
			customQueue.push(handler);
		},
		queueKeyDriver: (keys, onRender) => {
			customQueue.push(async (factory) => {
				const tui = { requestRender: () => undefined };
				const theme = {
					fg: (_color: string, text: string) => text,
					bold: (text: string) => text,
				};
				const keybindings = {
					matches: (data: string, id: string) => {
						if (id === "tui.select.confirm") return matchesKey(data, "enter");
						if (id === "tui.select.up") return matchesKey(data, "up");
						if (id === "tui.select.down") return matchesKey(data, "down");
						if (id === "tui.select.cancel") return matchesKey(data, "escape");
						return false;
					},
				};
				return await new Promise<any>((resolve) => {
					let resolved = false;
					const finish = (result: any) => {
						resolved = true;
						resolve(result);
					};
					const component = factory(tui, theme, keybindings, finish);
					const apply = (component: any) => {
						for (const key of keys) {
							if (resolved) break;
							component.handleInput(key);
							if (onRender) onRender(component.render(80));
						}
						if (!resolved) finish(undefined);
					};
					if (component && typeof component.then === "function") component.then(apply);
					else apply(component);
				});
			});
		},
	};
}

export function key(label: "up" | "down" | "enter" | "escape" | "left" | "right"): string {
	switch (label) {
		case "up":
			return "\u001b[A";
		case "down":
			return "\u001b[B";
		case "enter":
			return "\r";
		case "escape":
			return "\u001b";
		case "left":
			return "\u001b[D";
		case "right":
			return "\u001b[C";
	}
}
