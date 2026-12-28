import assert from "node:assert/strict";
import dns from "node:dns";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import webSearchExtension from "../../web-search.ts";
import { createFakeHost } from "./fake-pi.ts";

async function start(signal?: AbortSignal) {
	const host = createFakeHost({ signal });
	host.pi.getAllTools = () => [...host.tools.values()] as ReturnType<typeof host.pi.getAllTools>;
	webSearchExtension(host.pi);
	await host.fire("session_start");
	return host;
}

async function flushAsync(rounds = 4) {
	for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

function abortablePendingResponse(signal?: AbortSignal) {
	return new Promise<Response>((_resolve, reject) => {
		if (!signal) return;
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function enableDeadlineClock(t: TestContext) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	let monotonic = 0;
	t.mock.method(performance, "now", () => monotonic);
	t.after(() => t.mock.timers.reset());
	return {
		now: () => monotonic,
		// Advance monotonic time and the wall clock/timer queue together.
		advance(ms: number) {
			monotonic += ms;
			t.mock.timers.tick(ms);
		},
		// Advance both clocks without firing a delayed timer callback.
		advanceElapsed(ms: number) {
			monotonic += ms;
			t.mock.timers.setTime(Date.now() + ms);
		},
		// Move only the wall clock, leaving monotonic time and timers unchanged.
		adjustWallClock(ms: number) {
			t.mock.timers.setTime(Date.now() + ms);
		},
	};
}

const env = process.env;
const originalLookup = dns.promises.lookup;
beforeEach(() => {
	process.env = { BRAVE_API_KEY: "test-token" };
	dns.promises.lookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof dns.promises.lookup;
});
afterEach(() => {
	process.env = env;
	dns.promises.lookup = originalLookup;
});

test("web_search schema allows only Brave and one to twenty results", async () => {
	const host = await start();
	const parameters = host.tools.get("web_search")!.parameters;
	const validate = (max: number, provider = "brave") => validateToolArguments(
		{ parameters: parameters as never },
		{ type: "toolCall", id: "search", name: "web_search", arguments: { query: "hello", max, provider } },
	);
	assert.doesNotThrow(() => validate(20));
	assert.throws(() => validate(21));
	assert.throws(() => validate(0));
	assert.throws(() => validate(5, "duckduckgo"));
});

test("web_search sends the query and limit to Brave and returns numbered results", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		web: { results: [
			{ title: "One", url: "https://example.org/1", description: "A snippet" },
			{ title: "Two", url: "https://example.org/2" },
		] },
	}));
	const host = await start();
	const result = await host.callTool("web_search", { query: "C++ & π", max: 1 });
	assert.equal(request.mock.callCount(), 1);
	const [input, init] = request.mock.calls[0].arguments;
	const url = new URL(String(input));
	assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
	assert.equal(url.searchParams.get("q"), "C++ & π");
	assert.equal(url.searchParams.get("count"), "1");
	assert.ok(!url.href.includes("test-token"));
	assert.equal(new Headers(init?.headers).get("X-Subscription-Token"), "test-token");
	assert.equal(init?.redirect, "error");
	assert.deepEqual(result.details, [{ title: "One", url: "https://example.org/1", content: "A snippet" }]);
	assert.match(result.content[0].text!, /1\. One\n   https:\/\/example.org\/1\n   A snippet/);
});

test("web_search requires a non-blank key and query before doing any network I/O", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "  " }), /query/);
	process.env.BRAVE_API_KEY = "  ";
	await assert.rejects(host.callTool("web_search", { query: "hello" }), /BRAVE_API_KEY/);
	assert.equal(request.mock.callCount(), 0);
});

test("Brave errors never expose response bodies or fall back to another provider", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => new Response("test-token", { status: 429 }));
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "hello" }), { message: "Brave Search HTTP 429" });
	request.mock.mockImplementation(async () => new Response("test-token"));
	await assert.rejects(host.callTool("web_search", { query: "hello" }), { message: "Invalid Brave Search response" });
	assert.equal(request.mock.callCount(), 2);
});

const braveError = { detail: "private Brave diagnostic: test-token" };
const matchingWeb = { results: [{ url: "https://example.org/1" }] };
for (const [label, envelope] of [
	["null", null],
	["a primitive", "test-token"],
	["an array", []],
	["missing web", {}],
	["missing results", { web: {} }],
	["null results", { web: { results: null } }],
	["non-array results", { web: { results: {} } }],
	["an ErrorResponse", { type: "ErrorResponse", error: braveError }],
	["an ErrorResponse with matches", { type: "ErrorResponse", web: matchingWeb }],
	["an error object with matches", { error: braveError, web: matchingWeb }],
] as const) {
	test(`web_search rejects HTTP 200 with ${label} without disclosing the response`, async (t) => {
		const request = t.mock.method(globalThis, "fetch", async () => Response.json(envelope));
		const host = await start();
		await assert.rejects(host.callTool("web_search", { query: "hello" }), { message: "Invalid Brave Search response" });
		assert.equal(request.mock.callCount(), 1);
	});
}

test("web_search defaults to five, handles empty results and passes through cancellation", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({ web: { results: [] } }));
	const controller = new AbortController();
	const host = await start(controller.signal);
	const result = await host.callTool("web_search", { query: "hello", provider: "brave" });
	assert.deepEqual(result.details, []);
	assert.equal(result.content[0].text, "No web results for: hello");
	assert.equal(request.mock.callCount(), 1);
	const [input, init] = request.mock.calls[0].arguments;
	assert.equal(new URL(String(input)).searchParams.get("count"), "5");
	controller.abort();
	assert.equal(init?.signal?.aborted, true);
});

test("web_search reports no matches for a valid array without usable URLs", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		web: { results: [null, {}, { url: 42 }, { url: "not a URL" }, { url: "file:///private" }] },
	}));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello" });
	assert.equal(request.mock.callCount(), 1);
	assert.equal(result.content[0].text, "No web results for: hello");
	assert.deepEqual(result.details, []);
});

test("web_search counts only usable results toward max and clips only displayed snippets", async (t) => {
	const snippet = "x".repeat(400);
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		web: { results: [
			{ url: "invalid" },
			{ title: "Two", url: "https://example.org/2", description: `${snippet}extra` },
			{ url: "ftp://example.org/" },
			{ title: "One", url: "http://example.org/1" },
			{ title: "Three", url: "https://example.org/3" },
		] },
	}));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello", max: 2 });
	assert.equal(request.mock.callCount(), 1);
	assert.deepEqual(result.details, [
		{ title: "Two", url: "https://example.org/2", content: `${snippet}extra` },
		{ title: "One", url: "http://example.org/1", content: "" },
	]);
	assert.equal(result.content[0].text, `2 result(s) for "hello":\n\n1. Two\n   https://example.org/2\n   ${snippet}…[truncated]\n\n2. One\n   http://example.org/1`);
});

test("web_search caps retained fields and displayed snippets without splitting surrogate pairs", async (t) => {
	const marker = "…[truncated]";
	const unicodeTitle = `T${"🌍".repeat(130)}`;
	const unicodeContent = `x${"🌍".repeat(1100)}`;
	t.mock.method(globalThis, "fetch", async () => Response.json({ web: { results: [
		{ title: "T".repeat(300), url: "https://example.org/1", description: unicodeContent },
		{ title: unicodeTitle, url: "https://example.org/2", description: "short" },
	] } }));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello", max: 2 });
	const firstTitle = `${"T".repeat(244)}${marker}`;
	const firstContent = `x${"🌍".repeat(1017)}${marker}`;
	const secondTitle = `T${"🌍".repeat(121)}${marker}`;
	assert.deepEqual(result.details, [
		{ title: firstTitle, url: "https://example.org/1", content: firstContent },
		{ title: secondTitle, url: "https://example.org/2", content: "short" },
	]);
	assert.equal(firstTitle.length, 256);
	assert.equal(firstContent.length, 2047); // One UTF-16 slot cannot hold half a surrogate pair.
	assert.equal(secondTitle.length, 255);
	assert.equal(result.content[0].text, `2 result(s) for "hello":\n\n1. ${firstTitle}\n   https://example.org/1\n   x${"🌍".repeat(199)}${marker}\n\n2. ${secondTitle}\n   https://example.org/2\n   short`);
});

const braveBudget = 1024 * 1024;
const invalidBrave = { message: "Invalid Brave Search response" };

function paddedBraveBody(extra = 0) {
	const raw = Buffer.from(JSON.stringify({ web: { results: [
		{ title: "Bounded", url: "https://example.org/", description: "ok" },
	] } }));
	return Buffer.concat([raw, Buffer.alloc(braveBudget + extra - raw.length, 0x20)]);
}

function braveStream(chunks: Uint8Array[], trace: string[], onCancel?: () => void | Promise<void>) {
	let pulls = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			trace.push("pull");
			const chunk = chunks[pulls++];
			if (chunk) controller.enqueue(chunk);
			else controller.close();
		},
		cancel() {
			trace.push("cancel");
			return onCancel?.();
		},
	}, { highWaterMark: 0 });
}

function mockBraveParse(t: TestContext, trace: string[]) {
	const original = JSON.parse;
	return t.mock.method(JSON, "parse", (text: string) => {
		trace.push("parse");
		return original(text);
	});
}

test("web_search parses an exact 1 MiB Brave body after observing EOF", async (t) => {
	const trace: string[] = [];
	const body = braveStream([paddedBraveBody()], trace);
	t.mock.method(globalThis, "fetch", async () => new Response(body));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello" });
	assert.deepEqual(result.details, [{ title: "Bounded", url: "https://example.org/", content: "ok" }]);
	assert.equal(result.content[0].text, '1 result(s) for "hello":\n\n1. Bounded\n   https://example.org/\n   ok');
	assert.equal(trace.filter(entry => entry === "pull").length, 2); // Data plus the EOF check.
	assert.ok(!trace.includes("cancel"));
	assert.equal(body.locked, false);
});

test("web_search decodes split UTF-8 in a Brave stream before parsing", async (t) => {
	const raw = Buffer.from(JSON.stringify({ web: { results: [
		{ title: "Unicode", url: "https://example.org/", description: "A🌍B" },
	] } }));
	const split = raw.indexOf(Buffer.from("🌍")) + 2;
	const trace: string[] = [];
	const body = braveStream([raw.subarray(0, split), raw.subarray(split)], trace);
	t.mock.method(globalThis, "fetch", async () => new Response(body));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello" });
	assert.deepEqual(result.details, [{ title: "Unicode", url: "https://example.org/", content: "A🌍B" }]);
	assert.ok(result.content[0].text!.endsWith("A🌍B"));
	assert.ok(!trace.includes("cancel"));
	assert.equal(body.locked, false);
});

test("web_search cancels at limit-plus-one before any JSON parse", async (t) => {
	const bytes = paddedBraveBody(1);
	const trace: string[] = [];
	const body = braveStream([bytes.subarray(0, braveBudget), bytes.subarray(braveBudget)], trace);
	const parse = mockBraveParse(t, trace);
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", async (_input, init) => {
		requestSignal = init?.signal as AbortSignal;
		return new Response(body);
	});
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "hello" }), invalidBrave);
	assert.equal(parse.mock.callCount(), 0);
	assert.equal(trace.at(-1), "cancel");
	assert.ok(!trace.includes("parse"));
	assert.equal(body.locked, false);
	assert.deepEqual(getEventListeners(requestSignal!, "abort"), []);
});

for (const [cleanup, onCancel] of [
	["rejected", () => Promise.reject(new Error("private cleanup: test-token"))],
	["pending", () => new Promise<void>(() => {})],
] as const) {
	test(`web_search safely cancels an over-budget Brave chunk with ${cleanup} cleanup`, { timeout: 2000 }, async (t) => {
		const trace: string[] = [];
		const body = braveStream([paddedBraveBody(1)], trace, onCancel);
		const parse = mockBraveParse(t, trace);
		t.mock.method(globalThis, "fetch", async () => new Response(body));
		const host = await start();
		await assert.rejects(host.callTool("web_search", { query: "hello" }), invalidBrave);
		assert.equal(parse.mock.callCount(), 0);
		assert.equal(trace.at(-1), "cancel");
		assert.equal(body.locked, false);
	});
}

test("web_search rejects a missing Brave body without parsing", async (t) => {
	const trace: string[] = [];
	const parse = mockBraveParse(t, trace);
	t.mock.method(globalThis, "fetch", async () => new Response(null));
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "hello" }), invalidBrave);
	assert.equal(parse.mock.callCount(), 0);
});

test("web_search hides malformed Brave JSON and provider diagnostics", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response('{"web":test-token/private'));
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "hello" }), invalidBrave);
});

test("web_search turns a Brave stream read failure into only the safe error", async (t) => {
	const trace: string[] = [];
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			trace.push("pull");
			controller.error(new Error("private read failure: test-token"));
		},
		cancel() { trace.push("cancel"); },
	}, { highWaterMark: 0 });
	const parse = mockBraveParse(t, trace);
	t.mock.method(globalThis, "fetch", async () => new Response(body));
	const host = await start();
	await assert.rejects(host.callTool("web_search", { query: "hello" }), invalidBrave);
	assert.equal(parse.mock.callCount(), 0);
	assert.equal(body.locked, false);
});

for (const failure of ["abort", "timeout"] as const) {
	test(`web_search preserves Brave ${failure} without parsing or fallback`, { timeout: 2000 }, async (t) => {
		const caller = new AbortController();
		if (failure === "timeout") process.env.WEBSEARCH_TIMEOUT_MS = "20";
		const trace: string[] = [];
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				trace.push("pull");
				const timer = setTimeout(() => controller.error(new Error("late private read: test-token")), 1000);
				t.after(() => clearTimeout(timer));
				if (failure === "abort") queueMicrotask(() => caller.abort());
			},
			cancel() {
				trace.push("cancel");
				return new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		const parse = mockBraveParse(t, trace);
		const request = t.mock.method(globalThis, "fetch", async () => new Response(body));
		const host = await start(caller.signal);
		await assert.rejects(host.callTool("web_search", { query: "hello" }), { name: failure === "abort" ? "AbortError" : "TimeoutError" });
		assert.equal(request.mock.callCount(), 1);
		assert.equal(parse.mock.callCount(), 0);
		assert.ok(trace.includes("cancel"));
		assert.equal(body.locked, false);
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
	});
}

test("web_search rejects unsafe destinations before counting max and emits parsed URLs", async (t) => {
	const origin = "https://example.org/";
	const exact = origin + "x".repeat(2048 - origin.length);
	const tooLong = exact + "x";
	const valid = "HTTPS://EXAMPLE.ORG:443/valid";
	const rejected = [
		"https://user@example.org/",
		"https://:pass@example.org/",
		"https://user:pass@example.org/",
		"https://[",
		"file:///tmp/private",
		"javascript:alert(1)",
		"/relative",
		tooLong,
	];
	assert.equal(new URL(exact).href.length, 2048);
	assert.equal(new URL(tooLong).href.length, 2049);
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		web: { results: [
			...rejected.map(url => ({ title: "Rejected", url })),
			{ title: "Exact", url: exact },
			{ title: "Valid", url: valid },
			{ title: "Extra", url: "https://example.org/extra" },
		] },
	}));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello", max: 2 });
	assert.equal(request.mock.callCount(), 1);
	assert.deepEqual(result.details, [
		{ title: "Exact", url: exact, content: "" },
		{ title: "Valid", url: "https://example.org/valid", content: "" },
	]);
	const text = result.content[0].text!;
	for (const url of rejected) assert.ok(!text.includes(url), `leaked ${url}`);
	assert.ok(text.includes(exact));
	assert.ok(text.includes("https://example.org/valid"));
});

test("web_search treats an array containing only unsafe destinations as empty", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		web: { results: [
			{ url: "https://user:pass@example.org/" },
			{ url: "https://[" },
			{ url: "file:///tmp/private" },
			{ url: "https://example.org/" + "x".repeat(2048) },
		] },
	}));
	const host = await start();
	const result = await host.callTool("web_search", { query: "hello" });
	assert.equal(request.mock.callCount(), 1);
	assert.equal(result.content[0].text, "No web results for: hello");
	assert.deepEqual(result.details, []);
});

test("web_fetch stays keyless and falls back from Jina to the original URL without Brave headers", async (t) => {
	delete process.env.BRAVE_API_KEY;
	const request = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
	request.mock.mockImplementationOnce(async () => new Response(
		'<html><title>A &amp; B</title><p>Hello</p><a href="/next">Next</a></html>',
		{ headers: { "content-type": "text/html" } },
	), 1);
	const host = await start();
	const result = await host.callTool("web_fetch", { url: "https://example.org/a" });
	assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => String(url)), [
		"https://r.jina.ai/https://example.org/a", "https://example.org/a",
	]);
	for (const { arguments: [, init] } of request.mock.calls) {
		assert.ok(!new Headers(init?.headers).has("X-Subscription-Token"));
	}
	assert.match(result.content[0].text!, /# A & B[\s\S]*Hello[\s\S]*Linked pages:\n- https:\/\/example.org\/next/);
});

test("web_fetch direct never contacts Jina and rejects non-web URLs", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
	const host = await start();
	await assert.rejects(host.callTool("web_fetch", { url: "file:///etc/hosts" }), /http/i);
	await host.callTool("web_fetch", { url: "https://example.org/", provider: "direct" });
	assert.equal(request.mock.callCount(), 1);
	assert.equal(String(request.mock.calls[0].arguments[0]), "https://example.org/");
	assert.ok(!new Headers(request.mock.calls[0].arguments[1]?.headers).has("X-Subscription-Token"));
});

const target = "https://example.org/a";
const reader = "https://r.jina.ai/https://example.org/a";
for (const [setting, omitted, direct, jina] of [
	[undefined, [reader, target], [target], [reader]],
	["  ", [reader, target], [target], [reader]],
	[" AuTo ", [reader, target], [target], [reader]],
	[" JiNa ", [reader], [target], [reader]],
	["direct", [target], [target], [target]],
	[" DiReCt ", [target], [target], [target]],
] as const) {
	for (const [provider, route] of [[undefined, omitted], ["direct", direct], ["jina", jina]] as const) {
		test(`web_fetch routing: FETCH_PROVIDER=${JSON.stringify(setting)}, provider=${provider}`, async (t) => {
			if (setting !== undefined) process.env.FETCH_PROVIDER = setting;
			const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
			request.mock.mockImplementationOnce(async () => new Response("page body"));
			const host = await start();
			const params = provider ? { url: target, provider } : { url: target };
			function assertRoute(expected: readonly string[]) {
				assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), expected);
				for (const { arguments: [, init] } of request.mock.calls) {
					assert.ok(!new Headers(init?.headers).has("X-Subscription-Token"));
				}
			}

			await host.callTool("web_fetch", params);
			assertRoute([route[0]]);
			request.mock.resetCalls();
			await assert.rejects(host.callTool("web_fetch", params), {
				message: route.at(-1) === reader ? "Jina Reader HTTP 503" : "Direct fetch HTTP 503",
			});
			assertRoute(route);
		});
	}
}

for (const provider of [undefined, "direct", "jina"]) {
	test(`web_fetch rejects invalid FETCH_PROVIDER before I/O with provider=${provider}`, async (t) => {
		process.env.FETCH_PROVIDER = "dircet";
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const host = await start();
		const params = provider ? { url: target, provider } : { url: target };
		await assert.rejects(host.callTool("web_fetch", params), /FETCH_PROVIDER/);
		assert.equal(request.mock.callCount(), 0);
	});
}

const pageBudget = 256 * 1024;
for (const provider of ["direct", "auto"] as const) {
	test(`web_fetch stops a 512 KiB ${provider} page before EOF without waiting for cleanup`, { timeout: 2000 }, async (t) => {
		if (provider === "direct") process.env.WEB_FETCH_MAX_CHARS = "50000";
		let pulls = 0;
		let cancelled = false;
		const chunk = new Uint8Array(64 * 1024).fill(97);
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk);
				if (++pulls === 8) controller.close();
			},
			cancel() {
				cancelled = true;
				if (provider === "auto") return Promise.reject(new Error("cleanup failed"));
				return new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		const request = t.mock.method(globalThis, "fetch", async () => new Response(body));
		const host = await start();
		const params = provider === "auto" ? { url: target } : { url: target, provider };
		const result = await host.callTool("web_fetch", params);
		assert.equal(pulls, 5); // Four chunks plus one check for excess data.
		assert.ok(cancelled);
		assert.equal(body.locked, false);
		assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => String(url)), [provider === "auto" ? reader : target]);
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
		const content = `${"a".repeat(12_000)}\n…[truncated]`;
		assert.deepEqual(result.details, { title: "example.org", content, links: [] });
		assert.equal(result.content[0].text, `# example.org\n\n${content}`);
	});
}

for (const excess of [false, true]) {
	test(`web_fetch decodes split UTF-8 ${excess ? "up to a partial character" : "at exact EOF"} despite a wrong length`, async (t) => {
		const prefix = "<html>π";
		const padding = " ".repeat(pageBudget - Buffer.byteLength(prefix) - 2);
		const bytes = Buffer.from(prefix + padding + (excess ? "🌍tail" : "é"));
		const split = Buffer.byteLength(prefix) - 1;
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (++pulls === 3) return controller.close();
				controller.enqueue(pulls === 1 ? bytes.subarray(0, split) : bytes.subarray(split));
				if (pulls === 2 && !excess) controller.close();
			},
			cancel() { cancelled = true; },
		}, { highWaterMark: 0 });
		t.mock.method(globalThis, "fetch", async () => new Response(body, {
			headers: { "content-length": excess ? "1" : "999999" },
		}));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider: "direct" });
		const content = excess ? "π\n…[truncated]" : "π é";
		assert.deepEqual(result.details, { title: "example.org", content, links: [] });
		assert.equal(result.content[0].text, `# example.org\n\n${content}`);
		assert.equal(pulls, 2);
		assert.equal(cancelled, excess);
		assert.equal(body.locked, false);
	});
}

for (const failure of ["abort", "timeout", "read error"]) {
	test(`web_fetch releases the active reader on ${failure}`, async (t) => {
		const caller = new AbortController();
		if (failure === "timeout") process.env.WEB_FETCH_TIMEOUT_MS = "20";
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (failure === "read error") return controller.error(new Error("broken stream"));
				// Bound the test and keep the event loop alive for the shared deadline.
				const timer = setTimeout(() => controller.error(new Error("read stalled")), 1000);
				t.after(() => clearTimeout(timer));
				if (failure === "abort") queueMicrotask(() => caller.abort());
			},
			cancel() {
				cancelled = true;
				return new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		const request = t.mock.method(globalThis, "fetch", async (input) =>
			String(input) === reader ? new Response(body) : new Response("direct page"));
		const host = await start(caller.signal);
		const page = host.callTool("web_fetch", { url: target });
		if (failure === "abort") {
			await assert.rejects(page, { name: "AbortError" });
			assert.equal(request.mock.callCount(), 1);
		} else if (failure === "timeout") {
			await assert.rejects(page, { name: "TimeoutError" });
			assert.equal(request.mock.callCount(), 1);
		} else {
			assert.equal((await page).content[0].text, "# example.org\n\ndirect page");
			assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => String(url)), [reader, target]);
		}
		assert.equal(body.locked, false);
		assert.equal(cancelled, failure !== "read error");
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
	});
}

for (const provider of ["direct", "jina"]) {
	for (const length of [53_000, 101]) {
		test(`web_fetch reserves a small ${provider} body budget after a ${length}-character Markdown heading`, async (t) => {
			process.env.WEB_FETCH_MAX_CHARS = "100";
			const heading = "T".repeat(length);
			t.mock.method(globalThis, "fetch", async () => new Response(`# ${heading}\nUseful paragraph`));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			const title = heading.slice(0, 256);
			assert.deepEqual(result.details, { title, content: "Useful paragraph", links: [] });
			assert.equal(result.content[0].text, `# ${title}\n\nUseful paragraph`);
		});
	}

	test(`web_fetch keeps a readable ${provider} preview after a 53,000-character title`, async (t) => {
		const title = "T".repeat(53_000);
		const raw = provider === "direct" ? `<html><title>${title}</title><p>Useful paragraph</p>`
			: `# ${title}\nUseful paragraph`;
		t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { title: string; content: string };
		assert.equal(page.title.length, 256);
		assert.ok(result.content[0].text!.startsWith(`# ${page.title}\n\n`));
		assert.match(result.content[0].text!, /Useful paragraph/);
		assert.match(page.content, /Useful paragraph/);
		if (provider === "direct") assert.equal(page.content, "Useful paragraph");
	});
}

for (const provider of ["direct", "jina"] as const) {
	for (const [lineEnding, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]] as const) {
		for (const laterHeading of [true, false]) {
			test(`web_fetch preserves fenced ${provider} Markdown comments with ${lineEnding} endings${laterHeading ? " and selects a later heading" : " without inventing a heading"}`, async (t) => {
				const comment = `# ${"C".repeat(300)}`;
				const lines = ["```md", comment, "```", ...(laterHeading ? ["# Genuine heading"] : []), "Body"];
				const raw = lines.join(eol) + eol;
				const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
				const host = await start();
				const result = await host.callTool("web_fetch", { url: target, provider });
				assert.deepEqual(result.details, {
					title: laterHeading ? "Genuine heading" : "example.org",
					content: raw,
					links: [],
				});
				assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)),
					[provider === "jina" ? reader : target]);
			});
		}
	}
}

test("web_fetch respects a smaller text cap without splitting a surrogate pair", async (t) => {
	process.env.WEB_FETCH_MAX_CHARS = "6";
	t.mock.method(globalThis, "fetch", async () => new Response("Hello🌍!"));
	const host = await start();
	const result = await host.callTool("web_fetch", { url: target });
	assert.deepEqual(result.details, { title: "example.org", content: "Hello\n…[truncated]", links: [] });
	assert.equal(result.content[0].text, "# example.org\n\nHello\n…[truncated]");
});

for (const provider of ["direct", "jina"]) {
	test(`web_fetch skips oversized ${provider} destinations without using a link slot`, async (t) => {
		const atLimit = target.padEnd(2048, "x");
		const tooLong = target.padEnd(2049, "y");
		const links = [atLimit, ...Array.from({ length: 19 }, (_, i) => `${target}/${i}`)];
		const candidates = [tooLong, ...links, `${target}/extra`];
		const raw = provider === "direct"
			? "<html>Useful " + candidates.map(url => `<a href="${new URL(url).pathname}">Link</a>`).join(" ")
			: "Useful " + candidates.map(url => `[Link](${url})`).join(" ");
		const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { content: string; links: string[] };
		assert.deepEqual(page.links, links);
		assert.ok(!page.content.includes(tooLong));
		assert.ok(!result.content[0].text!.includes(tooLong));
		assert.ok(result.content[0].text!.endsWith(`Linked pages:\n- ${links.join("\n- ")}`));
		assert.equal(request.mock.callCount(), 1);
	});
}

const redirected = "https://final.example/topic/index.html";
async function checkHtmlLinks(t: TestContext, html: string, links: string[], url?: string) {
	const response = new Response(html, { headers: { "content-type": "text/html" } });
	if (url) Object.defineProperty(response, "url", { value: url });
	const request = t.mock.method(globalThis, "fetch", async () => response);
	const host = await start();
	const result = await host.callTool("web_fetch", { url: target, provider: "direct" });
	assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), [target]);
	const page = result.details as { title: string; links: string[]; content: string };
	assert.deepEqual(page.links, links);
	assert.equal(result.content[0].text, `# ${page.title}\n\n${page.content}\n\nLinked pages:\n- ${links.join("\n- ")}`);
	return page;
}

test("web_fetch resolves both reviewed anchors under the document base on the final origin", async (t) => {
	await checkHtmlLinks(t, '<base href="/docs/"><a href="intro">Intro</a><a href = "help">Help</a>',
		["https://final.example/docs/intro", "https://final.example/docs/help"], redirected);
});

for (const [label, bases, expected] of [
	["absent base", "", "https://final.example/topic/help"],
	["first relative href", "<base target=_top><BaSe title='x > y' HREF = sub/><base href=/other/>", "https://final.example/topic/sub/help"],
	["invalid first base", "<base href='https://['><base href=/other/>", "https://final.example/topic/help"],
	["unsafe first base", "<base href='file:///tmp/'><base href=/other/>", "https://final.example/topic/help"],
	["oversized first base", `<base href='/${"x".repeat(2048)}/'><base href=/other/>`, "https://final.example/topic/help"],
	["empty first base", "<base href=''><base href=/other/>", "https://final.example/topic/help"],
]) {
	test(`web_fetch uses the final URL and ${label} even for preceding anchors`, async (t) => {
		const page = await checkHtmlLinks(t, `<A title="1 > 0" HrEf\n=\t'help' href=ignored>Help</A>${bases}`, [expected], redirected);
		assert.equal(page.content, "Help");
	});
}

test("web_fetch only counts actual anchor hrefs, not lookalikes, duplicates or unusable destinations", async (t) => {
	const fake = '<base href="/fake/"><a href="trap">';
	const links = Array.from({ length: 20 }, (_, i) => `https://example.org/${i}`);
	await checkHtmlLinks(t, `<!-- ${fake} -->
		<script title=">">${fake}</SCRIPT><style>${fake}</style>
		<title>${fake}</title><textarea>${fake}</textarea><template>${fake}</template>
		<div title='${fake}'></div><a data-href="trap" title='href="trap"'>
		<a-link href="trap"><area href="trap"><a href=javascript:alert(1)><a href='mailto:x'>
		<a href="https://user:pass@example.org/"><a href="http://["><a href="${"x".repeat(2048)}">
		<a href=0><a href="/x/../0"><a data-href='trap' href=1>
		${links.slice(2).map(url => `<a href=${url}>`).join("")}<a href=extra>`, links);
});

test("web_fetch decodes HTML attribute references once before resolving and filtering URLs", async (t) => {
	await checkHtmlLinks(t, `<base href="&sol;d&#111;cs&#x2f;">
		<a href="javascript&colon;alert(1)"><a href="jav&#x09;ascript&#58;alert(1)">
		<a href="caf&eacute;?a=1&amp;b=2&#38;c=3&#X26;d=&amp;amp;e=5">
		<a href="https&colon;//other.example/&NotEqualTilde;&copy;&#128;&#x1F30D;">
		<a href="x&copy=1&unknown;#&#0;&#xD800;&#1114112;">`, [
		"https://example.org/docs/caf%C3%A9?a=1&b=2&c=3&d=&amp;e=5",
		"https://other.example/%E2%89%82%CC%B8%C2%A9%E2%82%AC%F0%9F%8C%8D",
		"https://example.org/docs/x&copy=1&unknown;#%EF%BF%BD%EF%BF%BD%EF%BF%BD",
	]);
});

test("web_fetch keeps all 20 HTML links visible alongside a large multibyte preview", async (t) => {
	const links = Array.from({ length: 20 }, (_, i) => `${target}/${i}/`.padEnd(2048, "x"));
	const page = await checkHtmlLinks(t, "文".repeat(12_000) + links.map(url => `<a href="${url}">`).join(""), links);
	assert.match(page.content, /^文+\n…\[truncated\]$/);
});

test("web_fetch keeps all 20 Markdown heading links visible alongside a large preview", async (t) => {
	const links = Array.from({ length: 20 }, (_, i) => `${target}/${i}/`.padEnd(2048, "x"));
	const heading = links.map(url => `[Link](${url})`).join(" ");
	t.mock.method(globalThis, "fetch", async () => new Response(`# ${heading}\n${"文".repeat(12_000)}`));
	const host = await start();
	const result = await host.callTool("web_fetch", { url: target, provider: "jina" });
	assert.deepEqual((result.details as { links: string[] }).links, links);
	assert.ok(result.content[0].text!.endsWith(`Linked pages:\n- ${links.join("\n- ")}`));
});

test("web_fetch extracts only complete anchors in the bounded HTML prefix", async (t) => {
	const raw = '<a href="before">Before</a>'.padEnd(pageBudget - 16, " ") + '<a href="broken" title="cut"><a href="after">';
	const page = await checkHtmlLinks(t, raw, ["https://example.org/before"]);
	assert.equal(page.content, "Before\n…[truncated]");
});

for (const provider of ["direct", "jina"]) {
	test(`web_fetch keeps complete ${provider} Markdown heading links before body links`, async (t) => {
		const paper = target.padEnd(302, "x");
		const second = `${target}/second`;
		const body = `Useful paragraph\n[Second](${second})`;
		t.mock.method(globalThis, "fetch", async () => new Response(`# [Full paper](${paper})\n${body}`));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { title: string; content: string; links: string[] };
		assert.deepEqual(page.links, [paper, second]);
		assert.match(page.title, /Full paper/);
		assert.doesNotMatch(page.title, /https:/);
		assert.equal(page.content, body);
		assert.equal(result.content[0].text, `# ${page.title}\n\n${body}\n\nLinked pages:\n- ${paper}\n- ${second}`);
	});

	test(`web_fetch preserves ${provider} Markdown links`, async (t) => {
		const raw = '[Link](https://other.example/?a=1&amp;b=2) <a href="ignored">';
		const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const url = "https://other.example/?a=1&b=2";
		assert.deepEqual(result.details, { title: "example.org", content: raw, links: [url] });
		assert.equal(result.content[0].text, `# example.org\n\n${raw}\n\nLinked pages:\n- ${url}`);
		assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), [provider === "jina" ? reader : target]);
	});
}

for (const provider of ["direct", "jina"] as const) {
	test(`web_fetch rejects unsafe ${provider} Markdown destinations but retains labels and ordinary text`, async (t) => {
		const origin = "https://example.org/";
		const exact = origin + "x".repeat(2048 - origin.length);
		const tooLong = exact + "x";
		const safe = "https://safe.example/ok";
		const angle = "https://angle.example/?a=1&amp;b=2";
		const headingDestination = "https://heading:secret@example.org/";
		const rejected: Array<[string, string]> = [
			["Username", "https://user@example.org/"],
			["Password", "https://:pass@example.org/"],
			["Both", "https://user:pass@example.org/"],
			["Malformed", "https://["],
			["File", "file:///tmp/private"],
			["Javascript", "javascript:alert(1)"],
			["Relative", "/relative"],
			["Too long", tooLong],
		];
		const ordinary = [
			"Prose (https://user:pass@prose.example/) and https://user:pass@bare.example/",
			"`[Code](https://user:pass@code.example/)`",
			"```md\n[Fenced](https://user:pass@fenced.example/)\n```",
			"![Image](https://user:pass@image.example/)",
			"[Reference][id]",
			"<https://user:pass@autolink.example/>",
		];
		const raw = `# [Heading](${headingDestination})\n${rejected.map(([label, url]) => `[${label}](${url})`).join("\n")}\n[Valid](${safe})\n[Exact](${exact})\n[Angle](<${angle}> \"Title\")\n${ordinary.join("\n")}`;
		const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { title: string; content: string; links: string[] };
		const text = result.content[0].text!;
		assert.equal(request.mock.callCount(), 1);
		assert.equal(String(request.mock.calls[0].arguments[0]), provider === "jina" ? reader : target);
		assert.equal(page.title, "Heading");
		assert.deepEqual(page.links, [safe, exact, "https://angle.example/?a=1&b=2"]);
		for (const [label, url] of rejected) {
			assert.ok(page.content.includes(label), `missing label ${label}`);
			assert.ok(!page.content.includes(url), `leaked ${url} in content`);
			assert.ok(!text.includes(url), `leaked ${url} in text`);
		}
		assert.ok(!page.content.includes(headingDestination));
		assert.ok(!text.includes(headingDestination));
		assert.ok(page.content.includes(`[Valid](${safe})`));
		assert.ok(page.content.includes(`[Exact](${exact})`));
		assert.ok(page.content.includes(`[Angle](<${angle}> \"Title\")`));
		for (const text of ordinary) assert.ok(page.content.includes(text), `changed ordinary text: ${text}`);
		assert.ok(text.endsWith(`Linked pages:\n- ${[safe, exact, "https://angle.example/?a=1&b=2"].join("\n- ")}`));
	});

	test(`web_fetch rejected ${provider} Markdown destinations do not consume link slots`, async (t) => {
		const links = Array.from({ length: 20 }, (_, i) => `https://example.org/${i}`);
		const credential = "https://user:pass@example.org/";
		const raw = `[Bad](${credential})\n${links.map(url => `[Link](${url})`).join("\n")}\n[Extra](https://example.org/extra)`;
		const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { content: string; links: string[] };
		assert.equal(request.mock.callCount(), 1);
		assert.deepEqual(page.links, links);
		assert.ok(page.content.includes("Bad"));
		assert.ok(!page.content.includes(credential));
		assert.ok(result.content[0].text!.endsWith(`Linked pages:\n- ${links.join("\n- ")}`));
	});
}

for (const provider of ["direct", "jina"] as const) {
	test(`web_fetch normalizes ${provider} Markdown punctuation escapes before URL validation`, async (t) => {
		const escapedCredential = String.raw`https://user\:pass@example.org/`;
		const escapedAt = String.raw`https://user:pass\@example.org/`;
		const escapedSafe = String.raw`https://safe.example/a\?b=1`;
		const raw = `[Bad](${escapedCredential})\n[Also bad](${escapedAt})\n[Good](${escapedSafe})`;
		const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { content: string; links: string[] };
		const text = result.content[0].text!;
		assert.equal(request.mock.callCount(), 1);
		assert.deepEqual(page.links, ["https://safe.example/a?b=1"]);
		assert.equal(page.content, `Bad\nAlso bad\n[Good](${escapedSafe})`);
		for (const rejected of [escapedCredential, escapedAt, "https://user:pass@example.org/"]) {
			assert.ok(!page.content.includes(rejected), `leaked ${rejected} in content`);
			assert.ok(!text.includes(rejected), `leaked ${rejected} in text`);
		}
	});

	test(`web_fetch never creates ${provider} links from a rewritten label`, async (t) => {
		const inner = "[Inner](https://inner.example/)";
		const credential = "https://user:pass@outer.example/";
		const after = "https://after.example/";
		const raw = `[ ${inner} ](${credential})\n[After](${after})`;
		t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		const page = result.details as { content: string; links: string[] };
		assert.deepEqual(page.links, [after]);
		assert.ok(page.content.includes(inner));
		assert.ok(!page.content.includes(credential));
		assert.ok(!result.content[0].text!.includes(credential));
	});

	test(`web_fetch distinguishes ${provider} multi-backtick spans from fences`, async (t) => {
		const raw = "```[Code](https://code.example/)```\n[After](https://after.example/)";
		t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		assert.deepEqual(result.details, { title: "example.org", content: raw, links: ["https://after.example/"] });
	});

	test(`web_fetch does not pair ${provider} code spans across paragraph blocks`, async (t) => {
		const credential = "https://user:pass@code.example/";
		const raw = "`Unclosed\n\n[Bad](" + credential + ")\n\n`";
		t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		assert.deepEqual(result.details, { title: "example.org", content: "`Unclosed\n\nBad\n\n`", links: [] });
		assert.ok(!result.content[0].text!.includes(credential));
	});

	for (const [lineEnding, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["lone CR", "\r"]] as const) {
		test(`web_fetch does not pair ${provider} code spans across ${lineEnding} heading or fence blocks`, async (t) => {
			const headingCredential = "https://user:pass@heading.example/";
			const fenceCredential = "https://user:pass@fence.example/";
			const raw = ["`Unclosed", "# Heading", `[Bad](${headingCredential})`, "`", "",
				"`Unclosed", "```md", "code", "```", `[Also bad](${fenceCredential})`, "`"].join(eol);
			t.mock.method(globalThis, "fetch", async () => new Response(raw));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			const content = ["`Unclosed", "# Heading", "Bad", "`", "",
				"`Unclosed", "```md", "code", "```", "Also bad", "`"].join(eol);
			assert.deepEqual(result.details, { title: "Heading", content, links: [] });
			assert.ok(!result.content[0].text!.includes(headingCredential));
			assert.ok(!result.content[0].text!.includes(fenceCredential));
		});
	}

	for (const [lineEnding, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["lone CR", "\r"]] as const) {
		test(`web_fetch preserves ${provider} indented code and parses following links with ${lineEnding} endings`, async (t) => {
			const code = "    [Code](https://user:pass@code.example/)";
			const badUrl = "https://user:pass@after-code.example/";
			const goodUrl = "https://good.example/";
			const afterUrl = "https://after.example/";
			const good = `[Good](${goodUrl} ${eol}"Title")`;
			const raw = ["# Heading", code, `[Bad](${badUrl})`, good, `[After](${afterUrl})`].join(eol);
			const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			const content = ["# Heading", code, "Bad", good, `[After](${afterUrl})`].join(eol);
			assert.deepEqual(result.details, { title: "Heading", content, links: [goodUrl, afterUrl] });
			const text = result.content[0].text!;
			assert.ok(text.includes(code), "changed the indented-code literal");
			assert.ok(!text.includes(badUrl), "leaked a rejected destination after indented code");
			assert.ok(text.endsWith(`Linked pages:\n- ${[goodUrl, afterUrl].join("\n- ")}`));
			assert.equal(request.mock.callCount(), 1);
		});

		test(`web_fetch strips ${provider} oversized Markdown heading trailers with ${lineEnding} endings`, async (t) => {
			process.env.WEB_FETCH_MAX_CHARS = "100";
			const heading = "T".repeat(101);
			t.mock.method(globalThis, "fetch", async () => new Response(`# ${heading}${eol}Useful paragraph`));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			assert.deepEqual(result.details, { title: heading, content: "Useful paragraph", links: [] });
			assert.equal(result.content[0].text, `# ${heading}\n\nUseful paragraph`);
		});
	}

	test(`web_fetch treats ${provider} backslashes literally inside code spans`, async (t) => {
		const raw = "`\\` `[Code](https://code.example/)`";
		t.mock.method(globalThis, "fetch", async () => new Response(raw));
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target, provider });
		assert.deepEqual(result.details, { title: "example.org", content: raw, links: [] });
	});

	for (const [kind, raw, preview] of [
		["code span", "`[Code](https://code.example/)`\n[After](https://after.example/)", "`[Code](https://code.example/)"],
		["fenced code", "```md\n[Code](https://code.example/)\n```\n[After](https://after.example/)", "```md\n[Code](https://code.example/)"],
	] as const) {
		test(`web_fetch preserves a clipped ${provider} Markdown ${kind}`, async (t) => {
			process.env.WEB_FETCH_MAX_CHARS = String(preview.length);
			t.mock.method(globalThis, "fetch", async () => new Response(raw));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			assert.deepEqual(result.details, { title: "example.org", content: `${preview}\n…[truncated]`, links: [] });
			assert.equal(result.content[0].text, `# example.org\n\n${preview}\n…[truncated]`);
		});
	}
}

const malformedPages = [
	["brackets", "[".repeat(pageBudget + 1)],
	["backticks", "`".repeat(pageBudget + 1)],
	["nested parentheses", "[x](".repeat(Math.ceil((pageBudget + 1) / 4)).slice(0, pageBudget + 1)],
	["malformed angle destinations", "[a](<".repeat(Math.ceil(pageBudget / 5)).slice(0, pageBudget - 2) + ">z"],
] as const;
for (const provider of ["direct", "jina"] as const) {
	for (const [kind, raw] of malformedPages) {
		test(`web_fetch bounds large ordinary malformed ${provider} Markdown with ${kind}`, { timeout: 10_000 }, async (t) => {
			const request = t.mock.method(globalThis, "fetch", async () => new Response(raw));
			const host = await start();
			const result = await host.callTool("web_fetch", { url: target, provider });
			const content = `${raw.slice(0, 12_000)}\n…[truncated]`;
			assert.deepEqual(result.details, { title: "example.org", content, links: [] });
			assert.equal(result.content[0].text, `# example.org\n\n${content}`);
			assert.equal(request.mock.callCount(), 1);
		});
	}
}

test("web_fetch rejects an overlong destination target before I/O", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
	const host = await start();
	const url = "https://example.org/" + "x".repeat(2048);
	await assert.rejects(host.callTool("web_fetch", { url, provider: "direct" }), /HTTP\(S\)/);
	assert.equal(request.mock.callCount(), 0);
});

function failedResponse(status: number, trace: string[], onCancel: (() => void | Promise<void>) | null) {
	if (!onCancel) return new Response(null, { status });
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			trace.push("read");
			controller.enqueue(new TextEncoder().encode("private error page: test-token"));
			controller.close();
		},
		cancel() {
			trace.push("cancel");
			return onCancel();
		},
	}, { highWaterMark: 0 }); // Only an actual read should pull the error page.
	return new Response(body, { status });
}

for (const [cleanup, onCancel] of [
	["successful cancellation", () => {}],
	["missing body", null],
	["rejected cancellation", async () => { throw new Error("private cleanup error: test-token"); }],
	["pending cancellation", () => new Promise<void>(() => {})],
] as const) {
	const cancellation = onCancel ? ["cancel"] : [];
	for (const [tool, params, origin, provider, status] of [
		["web_search", { query: "hello" }, "https://api.search.brave.com", "Brave Search", 429],
		["web_fetch", { url: target, provider: "jina" }, "https://r.jina.ai", "Jina Reader", 503],
		["web_fetch", { url: target, provider: "direct" }, "https://example.org", "Direct fetch", 404],
	] as const) {
		test(`${provider} reports only HTTP ${status} with ${cleanup}`, { timeout: 2000 }, async (t) => {
			const trace: string[] = [];
			t.mock.method(globalThis, "fetch", async (input) => {
				trace.push(new URL(String(input)).origin);
				return failedResponse(status, trace, onCancel);
			});
			const host = await start();
			await assert.rejects(host.callTool(tool, params), { message: `${provider} HTTP ${status}` });
			assert.deepEqual(trace, [origin, ...cancellation]);
		});
	}

	test(`web_fetch handles Jina HTTP 503 before fallback with ${cleanup}`, { timeout: 2000 }, async (t) => {
		const trace: string[] = [];
		t.mock.method(globalThis, "fetch", async (input) => {
			trace.push(String(input));
			return String(input) === reader ? failedResponse(503, trace, onCancel) : new Response("direct page");
		});
		const host = await start();
		const result = await host.callTool("web_fetch", { url: target });
		assert.deepEqual(trace, [reader, ...cancellation, target]);
		assert.equal(result.content[0].text, "# example.org\n\ndirect page");
		assert.deepEqual(result.details, { title: "example.org", content: "direct page", links: [] });
	});
}

test("web_fetch skips fallback if the caller aborts during Jina error cleanup", async (t) => {
	const controller = new AbortController();
	const trace: string[] = [];
	t.mock.method(globalThis, "fetch", async (input) => {
		trace.push(String(input));
		return failedResponse(503, trace, () => controller.abort());
	});
	const host = await start(controller.signal);
	await assert.rejects(host.callTool("web_fetch", { url: target }), { message: "Jina Reader HTTP 503" });
	assert.deepEqual(trace, [reader, "cancel"]);
});

test("web_fetch never falls back after caller cancellation", async (t) => {
	const controller = new AbortController();
	const request = t.mock.method(globalThis, "fetch", async () => {
		controller.abort();
		throw controller.signal.reason;
	});
	const host = await start(controller.signal);
	await assert.rejects(host.callTool("web_fetch", { url: target }), { name: "AbortError" });
	assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), [reader]);
	assert.equal(request.mock.calls[0].arguments[1]?.signal?.aborted, true);
});

for (const cleanup of ["pending", "rejected"] as const) {
	test(`web_fetch ignores ${cleanup} body cleanup at the shared deadline`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		t.after(() => process.off("unhandledRejection", onUnhandled));
		let cancelled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {});
			},
			cancel() {
				cancelled++;
				return cleanup === "rejected" ? Promise.reject(new Error("private cleanup")) : new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		const request = t.mock.method(globalThis, "fetch", async (input) =>
			String(input) === reader ? new Response(body) : new Response("direct page"));
		const host = await start();
		const call = host.callTool("web_fetch", { url: target });
		call.catch(() => {});
		let settledAt: number | undefined;
		const outcome = call.then(
			() => { settledAt = Date.now(); return { ok: true as const }; },
			(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
		);
		await flushAsync();
		clock.advance(100);
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, "TimeoutError");
		assert.equal(settledAt, 100);
		assert.equal(cancelled, 1);
		assert.equal(body.locked, false);
		assert.equal(request.mock.callCount(), 1);
		assert.deepEqual(unhandled, []);
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
	});
}

test("web_fetch shares one 100 ms budget across Jina failure and direct fallback", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	const attempts: Array<{ at: number; url: string; signal?: AbortSignal }> = [];
	let failJina!: (error: Error) => void;
	let rejectDirect!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		attempts.push({ at: Date.now(), url, signal: init?.signal ?? undefined });
		return new Promise<Response>((_resolve, reject) => {
			if (url.startsWith("https://r.jina.ai/")) failJina = reject;
			else rejectDirect = reject;
		});
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0].at, 0);
	clock.advance(70);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	assert.equal(attempts.length, 2);
	assert.equal(attempts[1].at, 70);
	assert.equal(attempts[1].url, target);
	clock.advance(29);
	await flushAsync();
	assert.equal(settledAt, undefined);
	assert.equal(attempts[1].signal?.aborted, false);
	clock.advance(1);
	await flushAsync();
	// A late second-provider error must not replace the expired budget.
	rejectDirect(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 100);
	assert.equal(Date.now(), 100);
	assert.equal(attempts[1].signal?.aborted, true);
	assert.equal(request.mock.callCount(), 2);
});

test("web_fetch does not retry a stalled first transport at the shared deadline", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) =>
		abortablePendingResponse(init?.signal ?? undefined));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advance(100);
	await flushAsync();
	const result = await outcome;
	assert.equal(request.mock.callCount(), 1);
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 100);
	assert.equal(Date.now(), 100);
});

test("web_fetch does not retry a stalled first body at the shared deadline", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>({
		pull() {
			return new Promise(() => {});
		},
		cancel() {
			cancelled++;
		},
	}, { highWaterMark: 0 });
	const request = t.mock.method(globalThis, "fetch", async (input) =>
		String(input) === reader ? new Response(body) : new Response("direct page"));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advance(100);
	await flushAsync();
	const result = await outcome;
	assert.equal(request.mock.callCount(), 1);
	assert.equal(cancelled, 1);
	assert.equal(body.locked, false);
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 100);
});

test("web_fetch retries early Jina failure with a timely bounded direct preview", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	process.env.WEB_FETCH_MAX_CHARS = "10";
	const clock = enableDeadlineClock(t);
	const attempts: Array<{ at: number; url: string }> = [];
	let failJina!: (error: Error) => void;
	t.mock.method(globalThis, "fetch", (input: string | URL) => {
		const url = String(input);
		attempts.push({ at: Date.now(), url });
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { failJina = reject; });
		}
		return Promise.resolve(new Response("0123456789abcdef"));
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	const outcome = call.then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error }),
	);
	await flushAsync();
	clock.advance(20);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, true);
	assert.deepEqual(attempts.map(({ at, url }) => ({ at, url })), [
		{ at: 0, url: reader },
		{ at: 20, url: target },
	]);
	assert.deepEqual(result.value.details, { title: "example.org", content: "0123456789\n…[truncated]", links: [] });
});

test("web_fetch surfaces the direct error after two early failures", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let failJina!: (error: Error) => void;
	let failDirect!: (error: Error) => void;
	t.mock.method(globalThis, "fetch", (input: string | URL) => {
		const url = String(input);
		return new Promise<Response>((_resolve, reject) => {
			if (url.startsWith("https://r.jina.ai/")) failJina = reject;
			else failDirect = reject;
		});
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advance(20);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	clock.advance(10);
	failDirect(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.message, "Direct fetch HTTP 404");
	assert.equal(settledAt, 30);
});

test("web_fetch abort before dispatch starts no DNS or fetch", { timeout: 2000 }, async (t) => {
	let lookups = 0;
	dns.promises.lookup = (async () => {
		lookups++;
		return [{ address: "93.184.216.34", family: 4 }];
	}) as unknown as typeof dns.promises.lookup;
	const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
	const controller = new AbortController();
	controller.abort();
	const host = await start(controller.signal);
	await assert.rejects(host.callTool("web_fetch", { url: target }), { name: "AbortError" });
	assert.equal(lookups, 0);
	assert.equal(request.mock.callCount(), 0);
	assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

test("web_fetch real-timer smoke keeps fallback inside one deadline", { timeout: 3000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "300";
	let directSignal: AbortSignal | undefined;
	let rejectJina!: (error: Error) => void;
	t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { rejectJina = reject; });
		}
		directSignal = init?.signal ?? undefined;
		return abortablePendingResponse(directSignal);
	});
	const host = await start();
	const started = Date.now();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	const outcome = call.then(
		() => ({ ok: true as const, elapsed: Date.now() - started }),
		(error) => ({ ok: false as const, error, elapsed: Date.now() - started }),
	);
	await new Promise((resolve) => setTimeout(resolve, 150));
	rejectJina(new Error("Jina Reader HTTP 503"));
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.ok(result.elapsed < 300 + 120, `expected one 300 ms budget within 120 ms tolerance, took ${result.elapsed} ms`);
	assert.equal(directSignal?.aborted, true);
});

for (const lateOutcome of ["resolve", "reject"] as const) {
	test(`web_fetch times out stalled initial DNS with late ${lateOutcome} ignored`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		t.after(() => process.off("unhandledRejection", onUnhandled));
		const lookup = deferred<Array<{ address: string; family: number }>>();
		let lookups = 0;
		dns.promises.lookup = (async () => {
			lookups++;
			if (lookups === 1) return lookup.promise;
			return [{ address: "93.184.216.34", family: 4 }];
		}) as unknown as typeof dns.promises.lookup;
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const controller = new AbortController();
		const host = await start(controller.signal);
		const call = host.callTool("web_fetch", { url: target });
		call.catch(() => {});
		let settledAt: number | undefined;
		let settleCount = 0;
		const outcome = call.then(
			() => { settledAt = Date.now(); settleCount++; return { ok: true as const }; },
			(error) => { settledAt = Date.now(); settleCount++; return { ok: false as const, error }; },
		);
		await flushAsync();
		assert.equal(lookups, 1);
		clock.advance(100);
		await flushAsync();
		clock.advance(50);
		if (lateOutcome === "resolve") lookup.resolve([{ address: "93.184.216.34", family: 4 }]);
		else lookup.reject(new Error("late lookup failure"));
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, "TimeoutError");
		assert.equal(settledAt, 100);
		assert.equal(settleCount, 1);
		assert.equal(lookups, 1);
		assert.equal(request.mock.callCount(), 0);
		assert.deepEqual(unhandled, []);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
	});
}

for (const cleanup of ["resolve", "reject", "pending"] as const) {
	test(`web_fetch times out stalled redirect DNS with ${cleanup} redirect-body cleanup`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		t.after(() => process.off("unhandledRejection", onUnhandled));
		const lookup = deferred<Array<{ address: string; family: number }>>();
		let lookups = 0;
		dns.promises.lookup = (async (hostname: string) => {
			lookups++;
			if (hostname === "redirect.example") return lookup.promise;
			return [{ address: "93.184.216.34", family: 4 }];
		}) as unknown as typeof dns.promises.lookup;
		let cancelled = 0;
		const redirectBody = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {});
			},
			cancel() {
				cancelled++;
				if (cleanup === "reject") return Promise.reject(new Error("private cleanup"));
				if (cleanup === "pending") return new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		const request = t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
			if (String(input) === "https://example.org/start") {
				return new Response(redirectBody, { status: 302, headers: { location: "https://redirect.example/final" } });
			}
			if (init?.signal?.aborted) throw init.signal.reason;
			return new Response("final");
		});
		const controller = new AbortController();
		const host = await start(controller.signal);
		const call = host.callTool("web_fetch", { url: "https://example.org/start", provider: "direct" });
		call.catch(() => {});
		let settledAt: number | undefined;
		const outcome = call.then(
			() => { settledAt = Date.now(); return { ok: true as const }; },
			(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
		);
		await flushAsync();
		assert.equal(lookups, 2);
		assert.equal(cancelled, 1);
		clock.advance(100);
		await flushAsync();
		clock.advance(50);
		lookup.resolve([{ address: "93.184.216.34", family: 4 }]);
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, "TimeoutError");
		assert.equal(settledAt, 100);
		assert.equal(lookups, 2);
		assert.equal(request.mock.callCount(), 1);
		assert.deepEqual(unhandled, []);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
	});
}

for (const lateOutcome of ["resolve", "reject"] as const) {
	test(`web_fetch cancels during initial DNS and ignores late ${lateOutcome}`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		t.after(() => process.off("unhandledRejection", onUnhandled));
		const lookup = deferred<Array<{ address: string; family: number }>>();
		let lookups = 0;
		dns.promises.lookup = (async () => {
			lookups++;
			return lookup.promise;
		}) as unknown as typeof dns.promises.lookup;
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const controller = new AbortController();
		const host = await start(controller.signal);
		const call = host.callTool("web_fetch", { url: target });
		call.catch(() => {});
		let settledAt: number | undefined;
		let settleCount = 0;
		const outcome = call.then(
			() => { settledAt = Date.now(); settleCount++; return { ok: true as const }; },
			(error) => { settledAt = Date.now(); settleCount++; return { ok: false as const, error }; },
		);
		await flushAsync();
		assert.equal(lookups, 1);
		clock.advance(20);
		controller.abort();
		await flushAsync();
		clock.advance(130);
		if (lateOutcome === "resolve") lookup.resolve([{ address: "93.184.216.34", family: 4 }]);
		else lookup.reject(new Error("late lookup failure"));
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, "AbortError");
		assert.equal(settledAt, 20);
		assert.equal(settleCount, 1);
		assert.equal(lookups, 1);
		assert.equal(request.mock.callCount(), 0);
		assert.deepEqual(unhandled, []);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
	});
}

test("web_fetch cancels during direct fallback streaming and releases the reader", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>({
		pull() {
			return new Promise(() => {});
		},
		cancel() {
			cancelled++;
			return new Promise<void>(() => {});
		},
	}, { highWaterMark: 0 });
	let failJina!: (error: Error) => void;
	let directSignal: AbortSignal | undefined;
	const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { failJina = reject; });
		}
		directSignal = init?.signal ?? undefined;
		return Promise.resolve(new Response(body));
	});
	const controller = new AbortController();
	const host = await start(controller.signal);
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advance(20);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	assert.equal(request.mock.callCount(), 2);
	clock.advance(30);
	controller.abort();
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "AbortError");
	assert.equal(settledAt, 50);
	assert.equal(request.mock.callCount(), 2);
	assert.equal(cancelled, 1);
	assert.equal(body.locked, false);
	assert.equal(directSignal?.aborted, true);
	assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
	assert.deepEqual(getEventListeners(directSignal!, "abort"), []);
});

for (const order of ["cancel-first", "timeout-first"] as const) {
	test(`web_fetch preserves first terminal reason: ${order}`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) =>
			abortablePendingResponse(init?.signal ?? undefined));
		const controller = new AbortController();
		const host = await start(controller.signal);
		const call = host.callTool("web_fetch", { url: target });
		call.catch(() => {});
		let settledAt: number | undefined;
		const outcome = call.then(
			() => { settledAt = Date.now(); return { ok: true as const }; },
			(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
		);
		await flushAsync();
		if (order === "cancel-first") {
			clock.advance(40);
			controller.abort();
			await flushAsync();
			clock.advance(60);
		} else {
			clock.advance(100);
			await flushAsync();
			controller.abort();
		}
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, order === "cancel-first" ? "AbortError" : "TimeoutError");
		assert.equal(settledAt, order === "cancel-first" ? 40 : 100);
		assert.equal(request.mock.callCount(), 1);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
	});
}

for (const trigger of ["timeout", "caller"] as const) {
	test(`web_fetch cancels a late transport response body once after ${trigger} abort`, { timeout: 2000 }, async (t) => {
		process.env.WEB_FETCH_TIMEOUT_MS = "100";
		const clock = enableDeadlineClock(t);
		let cancelled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {});
			},
			cancel() {
				cancelled++;
				return new Promise<void>(() => {});
			},
		}, { highWaterMark: 0 });
		let resolveLate!: (response: Response) => void;
		const request = t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => {
			resolveLate = resolve;
		}));
		const controller = new AbortController();
		const host = await start(controller.signal);
		const call = host.callTool("web_fetch", { url: target });
		call.catch(() => {});
		let settledAt: number | undefined;
		let settleCount = 0;
		const outcome = call.then(
			() => { settledAt = Date.now(); settleCount++; return { ok: true as const }; },
			(error) => { settledAt = Date.now(); settleCount++; return { ok: false as const, error }; },
		);
		await flushAsync();
		if (trigger === "timeout") {
			clock.advance(100);
		} else {
			clock.advance(20);
			controller.abort();
		}
		await flushAsync();
		resolveLate(new Response(body));
		await flushAsync();
		const result = await outcome;
		assert.equal(result.ok, false);
		assert.equal(result.error.name, trigger === "timeout" ? "TimeoutError" : "AbortError");
		assert.equal(settledAt, trigger === "timeout" ? 100 : 20);
		assert.equal(settleCount, 1);
		assert.equal(request.mock.callCount(), 1);
		assert.equal(cancelled, 1);
		assert.equal(body.locked, false);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
		assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
	});
}

test("web_fetch enforces an elapsed deadline before fallback when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	const attempts: string[] = [];
	let failJina!: (error: Error) => void;
	t.mock.method(globalThis, "fetch", (input: string | URL) => {
		const url = String(input);
		attempts.push(url);
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { failJina = reject; });
		}
		return Promise.resolve(new Response("direct page"));
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	assert.deepEqual(attempts, [reader]);
	// Advance both clocks past the budget without running the delayed timer callback.
	clock.advanceElapsed(150);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.deepEqual(attempts, [reader]);
	clock.advance(100);
	await flushAsync();
	assert.deepEqual(attempts, [reader]);
});

test("web_fetch enforces an elapsed deadline on a response when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let pulls = 0;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls++;
			controller.enqueue(new TextEncoder().encode("late page"));
			controller.close();
		},
		cancel() {
			cancelled++;
			return new Promise<void>(() => {});
		},
	}, { highWaterMark: 0 });
	let resolveLate!: (response: Response) => void;
	const request = t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => {
		resolveLate = resolve;
	}));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	const outcome = call.then(
		() => { settledAt = Date.now(); return { ok: true as const }; },
		(error) => { settledAt = Date.now(); return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advanceElapsed(150);
	resolveLate(new Response(body));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(request.mock.callCount(), 1);
	assert.equal(pulls, 0);
	assert.equal(cancelled, 1);
	assert.equal(body.locked, false);
	clock.advance(100);
	await flushAsync();
	assert.equal(request.mock.callCount(), 1);
	assert.equal(cancelled, 1);
});

test("web_fetch times out a direct transport rejection after the elapsed deadline when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let rejectTransport!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", () => new Promise<Response>((_resolve, reject) => {
		rejectTransport = reject;
	}));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target, provider: "direct" });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	assert.equal(request.mock.callCount(), 1);
	const transportSignal = request.mock.calls[0].arguments[1]!.signal!;
	clock.advanceElapsed(150);
	rejectTransport(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 1);
	assert.equal(transportSignal.aborted, true);
	assert.deepEqual(getEventListeners(transportSignal, "abort"), []);
	clock.advance(100);
	await flushAsync();
	assert.equal(settleCount, 1);
});

test("web_fetch times out a fallback transport rejection after the elapsed deadline when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	const attempts: string[] = [];
	let directSignal: AbortSignal | undefined;
	let failJina!: (error: Error) => void;
	let rejectDirect!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		attempts.push(url);
		return new Promise<Response>((_resolve, reject) => {
			if (url.startsWith("https://r.jina.ai/")) failJina = reject;
			else {
				directSignal = init?.signal ?? undefined;
				rejectDirect = reject;
			}
		});
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	assert.deepEqual(attempts, [reader]);
	clock.advance(20);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	assert.deepEqual(attempts, [reader, target]);
	clock.advanceElapsed(130);
	rejectDirect(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 2);
	assert.equal(directSignal?.aborted, true);
	assert.deepEqual(getEventListeners(directSignal!, "abort"), []);
	clock.advance(100);
	await flushAsync();
	assert.equal(settleCount, 1);
});

test("web_fetch times out a direct body read rejection after the elapsed deadline when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let streamController!: ReadableStreamDefaultController<Uint8Array>;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
		pull() {
			return new Promise(() => {});
		},
		cancel() {
			cancelled++;
		},
	}, { highWaterMark: 0 });
	const request = t.mock.method(globalThis, "fetch", async () => new Response(body));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target, provider: "direct" });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	assert.equal(body.locked, true);
	clock.advanceElapsed(150);
	streamController.error(new Error("Direct body read failed"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 1);
	assert.equal(body.locked, false);
	assert.ok(cancelled <= 1);
	assert.deepEqual(getEventListeners(request.mock.calls[0].arguments[1]!.signal!, "abort"), []);
});

test("web_fetch times out a fallback body read rejection after the elapsed deadline when the timer callback is delayed", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let streamController!: ReadableStreamDefaultController<Uint8Array>;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
		pull() {
			return new Promise(() => {});
		},
		cancel() {
			cancelled++;
		},
	}, { highWaterMark: 0 });
	let directSignal: AbortSignal | undefined;
	let failJina!: (error: Error) => void;
	const attempts: string[] = [];
	const request = t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		attempts.push(url);
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { failJina = reject; });
		}
		directSignal = init?.signal ?? undefined;
		return Promise.resolve(new Response(body));
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advance(20);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	assert.deepEqual(attempts, [reader, target]);
	assert.equal(body.locked, true);
	clock.advanceElapsed(130);
	streamController.error(new Error("Direct body read failed"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 2);
	assert.equal(body.locked, false);
	assert.ok(cancelled <= 1);
	assert.equal(directSignal?.aborted, true);
	assert.deepEqual(getEventListeners(directSignal!, "abort"), []);
});

test("web_fetch ignores a forward wall-clock adjustment before the monotonic deadline", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	const attempts: string[] = [];
	let failJina!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", (input: string | URL) => {
		const url = String(input);
		attempts.push(url);
		if (url.startsWith("https://r.jina.ai/")) {
			return new Promise<Response>((_resolve, reject) => { failJina = reject; });
		}
		return Promise.resolve(new Response("direct page"));
	});
	const host = await start();
	const call = host.callTool("web_fetch", { url: target });
	call.catch(() => {});
	const outcome = call.then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error }),
	);
	await flushAsync();
	assert.deepEqual(attempts, [reader]);
	clock.advance(20);
	clock.adjustWallClock(10_000);
	failJina(new Error("Jina Reader HTTP 503"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, true);
	assert.equal(result.value.content[0].text, "# example.org\n\ndirect page");
	assert.deepEqual(attempts, [reader, target]);
	assert.equal(clock.now(), 20);
	assert.equal(request.mock.callCount(), 2);
});

test("web_fetch uses monotonic elapsed time when the wall clock moves backward", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	clock.adjustWallClock(10_000);
	let rejectTransport!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", () => new Promise<Response>((_resolve, reject) => {
		rejectTransport = reject;
	}));
	const host = await start();
	const call = host.callTool("web_fetch", { url: target, provider: "direct" });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	clock.advanceElapsed(150);
	clock.adjustWallClock(-10_000);
	rejectTransport(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "TimeoutError");
	assert.equal(settledAt, 150);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 1);
});

test("web_fetch preserves an earlier caller abort when a transport rejection arrives after the elapsed deadline", { timeout: 2000 }, async (t) => {
	process.env.WEB_FETCH_TIMEOUT_MS = "100";
	const clock = enableDeadlineClock(t);
	let rejectTransport!: (error: Error) => void;
	const request = t.mock.method(globalThis, "fetch", () => new Promise<Response>((_resolve, reject) => {
		rejectTransport = reject;
	}));
	const controller = new AbortController();
	const host = await start(controller.signal);
	const call = host.callTool("web_fetch", { url: target, provider: "direct" });
	call.catch(() => {});
	let settledAt: number | undefined;
	let settleCount = 0;
	const outcome = call.then(
		() => { settledAt = clock.now(); settleCount++; return { ok: true as const }; },
		(error) => { settledAt = clock.now(); settleCount++; return { ok: false as const, error }; },
	);
	await flushAsync();
	const transportSignal = request.mock.calls[0].arguments[1]!.signal!;
	clock.advance(20);
	controller.abort();
	await flushAsync();
	clock.advanceElapsed(130);
	rejectTransport(new Error("Direct fetch HTTP 404"));
	await flushAsync();
	const result = await outcome;
	assert.equal(result.ok, false);
	assert.equal(result.error.name, "AbortError");
	assert.equal(settledAt, 20);
	assert.equal(settleCount, 1);
	assert.equal(request.mock.callCount(), 1);
	assert.equal(transportSignal.aborted, true);
	assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
	assert.deepEqual(getEventListeners(transportSignal, "abort"), []);
});

test("web_fetch does not retry terminal destination validation failures", { timeout: 2000 }, async (t) => {
	let lookups = 0;
	dns.promises.lookup = (async () => {
		lookups++;
		return [{ address: "10.0.0.1", family: 4 }];
	}) as unknown as typeof dns.promises.lookup;
	const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
	const host = await start();
	await assert.rejects(host.callTool("web_fetch", { url: "https://public.example/page" }), /not allowed/i);
	assert.equal(lookups, 1);
	assert.equal(request.mock.callCount(), 0);
});

for (const url of [
	"http://127.0.0.1/",
	"http://10.1.2.3/",
	"http://169.254.169.254/",
	"http://[::1]/",
	"http://[::ffff:127.0.0.1]/",
	"http://[64:ff9b::a00:1]/",
]) {
	for (const provider of [undefined, "direct", "jina"] as const) {
		test(`web_fetch rejects blocked literal destination ${url} with provider=${provider}`, async (t) => {
			const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
			const host = await start();
			const params = provider ? { url, provider } : { url };
			await assert.rejects(host.callTool("web_fetch", params), /not allowed/i);
			assert.equal(request.mock.callCount(), 0);
		});
	}
}

for (const url of [
	"http://[64:ff9b:1::a00:1]/",
	"http://[64:ff9b:1::7f00:1]/",
	"http://[64:ff9b:1::808:808]/",
]) {
	for (const provider of [undefined, "direct", "jina"] as const) {
		test(`web_fetch rejects local-use NAT64 literal destination ${url} with provider=${provider}`, async (t) => {
			const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
			const host = await start();
			const params = provider ? { url, provider } : { url };
			await assert.rejects(host.callTool("web_fetch", params), { message: "Destination address is not allowed." });
			assert.equal(request.mock.callCount(), 0);
		});
	}
}

for (const provider of [undefined, "direct", "jina"] as const) {
	test(`web_fetch still requests well-known NAT64 with a public embedded IPv4 with provider=${provider}`, async (t) => {
		const url = "http://[64:ff9b::808:808]/";
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const host = await start();
		const params = provider ? { url, provider } : { url };
		await host.callTool("web_fetch", params);
		assert.equal(request.mock.callCount(), 1);
		if (provider === "direct") assert.equal(String(request.mock.calls[0].arguments[0]), url);
	});
}

for (const url of [
	"http://localhost/",
	"http://localhost.localdomain/",
	"http://sub.localhost/",
	"http://service.local/",
	"http://metadata.google.internal/",
]) {
	test(`web_fetch rejects blocked hostname ${url} before any fetch`, async (t) => {
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const host = await start();
		await assert.rejects(host.callTool("web_fetch", { url }), /not allowed/i);
		assert.equal(request.mock.callCount(), 0);
	});
}

for (const provider of [undefined, "direct", "jina"] as const) {
	test(`web_fetch rejects a hostname resolving to a private address with provider=${provider}`, async (t) => {
		dns.promises.lookup = (async () => [{ address: "10.0.0.1", family: 4 }]) as unknown as typeof dns.promises.lookup;
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const host = await start();
		const params = provider ? { url: "https://public.example/page", provider } : { url: "https://public.example/page" };
		await assert.rejects(host.callTool("web_fetch", params), /not allowed/i);
		assert.equal(request.mock.callCount(), 0);
	});

	test(`web_fetch rejects a hostname whose lookup throws with provider=${provider}`, async (t) => {
		dns.promises.lookup = (async () => { throw new Error("lookup failed"); }) as unknown as typeof dns.promises.lookup;
		const request = t.mock.method(globalThis, "fetch", async () => new Response("page body"));
		const host = await start();
		const params = provider ? { url: "https://public.example/page", provider } : { url: "https://public.example/page" };
		await assert.rejects(host.callTool("web_fetch", params), /could not be resolved/i);
		assert.equal(request.mock.callCount(), 0);
	});
}

test("web_fetch refuses to follow a redirect to a blocked destination", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async (input) => {
		assert.equal(String(input), "https://example.org/start");
		return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/latest" } });
	});
	const host = await start();
	await assert.rejects(host.callTool("web_fetch", { url: "https://example.org/start", provider: "direct" }), /not allowed/i);
	assert.equal(request.mock.callCount(), 1);
	assert.equal(String(request.mock.calls[0].arguments[0]), "https://example.org/start");
	assert.equal(request.mock.calls[0].arguments[1]?.redirect, "manual");
});

test("web_fetch refuses to follow a redirect to a local-use NAT64 destination", async (t) => {
	const location = "http://[64:ff9b:1::a00:1]/";
	const request = t.mock.method(globalThis, "fetch", async (input) => {
		if (String(input) === "https://example.org/start") {
			return new Response(null, { status: 302, headers: { location } });
		}
		return new Response("page body");
	});
	const host = await start();
	await assert.rejects(host.callTool("web_fetch", { url: "https://example.org/start", provider: "direct" }),
		{ message: "Destination address is not allowed." });
	assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), ["https://example.org/start"]);
});

test("web_fetch follows a public redirect manually and returns the final body", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async (input) => {
		const url = String(input);
		if (url === "https://example.org/start") {
			return new Response(null, { status: 302, headers: { location: "/next" } });
		}
		assert.equal(url, "https://example.org/next");
		return new Response("final page");
	});
	const host = await start();
	const result = await host.callTool("web_fetch", { url: "https://example.org/start", provider: "direct" });
	assert.equal(result.content[0].text, "# example.org\n\nfinal page");
	assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), [
		"https://example.org/start",
		"https://example.org/next",
	]);
	for (const { arguments: [, init] } of request.mock.calls) {
		assert.equal(init?.redirect, "manual");
	}
});

test("web_fetch falls back to the safe original URL after a Jina redirect lookup failure", async (t) => {
	const lookups: string[] = [];
	dns.promises.lookup = (async (hostname: string) => {
		lookups.push(hostname);
		if (hostname === "redirect.example") throw new Error("redirect lookup failed");
		return [{ address: "93.184.216.34", family: 4 }];
	}) as unknown as typeof dns.promises.lookup;
	const request = t.mock.method(globalThis, "fetch", async (input) => {
		const url = String(input);
		if (url === reader) {
			return new Response(null, { status: 302, headers: { location: "https://redirect.example/final" } });
		}
		assert.equal(url, target);
		return new Response("direct page");
	});
	const host = await start();
	const result = await host.callTool("web_fetch", { url: target });
	assert.equal(result.content[0].text, "# example.org\n\ndirect page");
	assert.deepEqual(request.mock.calls.map(({ arguments: [input] }) => String(input)), [reader, target]);
	assert.deepEqual(lookups, ["example.org", "redirect.example", "example.org"]);
});

test("session_start leaves existing tools alone, including a standalone pi-webfetch install", async () => {
	const host = createFakeHost();
	host.pi.getAllTools = () => [{ name: "web_search" }, { name: "web_fetch" }] as ReturnType<typeof host.pi.getAllTools>;
	webSearchExtension(host.pi);
	await host.fire("session_start");
	assert.deepEqual(host.toolOrder, []);
});
