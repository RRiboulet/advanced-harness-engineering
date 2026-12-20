import assert from "node:assert/strict";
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
				// Bound the test and keep the event loop alive for AbortSignal.timeout.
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
