import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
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

const env = process.env;
beforeEach(() => { process.env = { BRAVE_API_KEY: "test-token" }; });
afterEach(() => { process.env = env; });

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

test("web_search defaults to five, handles empty results and passes through cancellation", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({ web: { results: [] } }));
	const controller = new AbortController();
	const host = await start(controller.signal);
	const result = await host.callTool("web_search", { query: "hello", provider: "brave" });
	assert.deepEqual(result.details, []);
	assert.match(result.content[0].text!, /No web results/);
	const [input, init] = request.mock.calls[0].arguments;
	assert.equal(new URL(String(input)).searchParams.get("count"), "5");
	controller.abort();
	assert.equal(init?.signal?.aborted, true);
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

test("session_start leaves existing tools alone, including a standalone pi-webfetch install", async () => {
	const host = createFakeHost();
	host.pi.getAllTools = () => [{ name: "web_search" }, { name: "web_fetch" }] as ReturnType<typeof host.pi.getAllTools>;
	webSearchExtension(host.pi);
	await host.fire("session_start");
	assert.deepEqual(host.toolOrder, []);
});
