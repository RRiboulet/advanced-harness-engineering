// Adapted from @nbafrank/pi-webfetch 0.1.1 (src/core.ts and src/extension.ts).
// Copyright (c) 2026 Francesco Vallania, MIT — see licenses/pi-webfetch.LICENSE.
import { StringEnum } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, defineTool, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { c1References, namedReferences } from "../lib/html-entities.ts";

type SearchItem = { title: string; url: string; content: string };

function toolResult<T>(output: string, details: T) {
	const { content, truncated } = truncateHead(output);
	return { content: [{ type: "text" as const, text: truncated ? `${content}\n…[truncated]` : content }], details };
}

function positiveInt(value: string | undefined, fallback: number): number {
	const n = Number(value);
	return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : fallback;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function checkHttpStatus(response: Response, provider: string) {
	if (response.ok) return;
	// Start cleanup before fallback, but never wait for it or mask the status.
	void response.body?.cancel().catch(() => {});
	throw new Error(`${provider} HTTP ${response.status}`);
}

async function searchBrave(query: string, max: number, signal?: AbortSignal): Promise<SearchItem[]> {
	if (!query.trim()) throw new Error("A non-empty search query is required.");
	const key = process.env.BRAVE_API_KEY?.trim();
	if (!key || /\s/.test(key)) throw new Error("Set BRAVE_API_KEY to use web_search.");
	const params = new URLSearchParams({ q: query, count: String(max), safesearch: "moderate", text_decorations: "false" });
	const response = await fetch(`https://api.search.brave.com/res/v1/web/search?${params}`, {
		headers: { Accept: "application/json", "X-Subscription-Token": key },
		redirect: "error", // Never forward the subscription token to a redirect target.
		signal: requestSignal(signal, positiveInt(process.env.WEBSEARCH_TIMEOUT_MS ?? process.env.SEARCH_TIMEOUT_MS, 15_000)),
	});
	checkHttpStatus(response, "Brave Search");
	// JSON.parse errors can include the raw response in their message.
	const data = await response.json().catch((error) => {
		if (error instanceof SyntaxError) throw new Error("Invalid Brave Search response");
		throw error;
	});
	const results = data?.web?.results;
	if (data?.type === "ErrorResponse" || data?.error != null || !Array.isArray(results)) {
		throw new Error("Invalid Brave Search response");
	}
	const items: SearchItem[] = [];
	for (const result of results) {
		if (typeof result?.url !== "string") continue;
		const url = URL.parse(result.url);
		if (!url || !["http:", "https:"].includes(url.protocol)) continue;
		items.push({
			title: String(result.title ?? "").trim() || url.hostname,
			url: result.url,
			content: String(result.description ?? result.snippet ?? "").trim(),
		});
		if (items.length === max) break;
	}
	return items;
}

const webSearch = defineTool({
	name: "web_search",
	label: "Web search",
	description: "Search with the Brave Search API for titles, URLs and snippets (400 characters each). Requires BRAVE_API_KEY.",
	promptSnippet: "Search the web with Brave for links and snippets.",
	promptGuidelines: ["Prefer web_search to discover URLs, then web_fetch to read a specific page."],
	parameters: Type.Object({
		query: Type.String({ minLength: 1, description: "The search query." }),
		max: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Max results to return (default 5)." })),
		provider: Type.Optional(StringEnum(["brave"])),
	}),
	async execute(_id, { query, max = 5 }, signal) {
		const items = await searchBrave(query, max, signal);
		if (!items.length) return toolResult(`No web results for: ${query}`, items);
		const lines = items.map(({ title, url, content }, i) => {
			const snippet = content.length > 400 ? `${content.slice(0, 400)}…[truncated]` : content;
			return `${i + 1}. ${title}\n   ${url}${snippet ? `\n   ${snippet}` : ""}`;
		});
		return toolResult(`${items.length} result(s) for "${query}":\n\n${lines.join("\n\n")}`, items);
	},
});

type FetchResult = { title: string; content: string; links: string[] };
const MAX_TITLE_CHARS = 256;
const MAX_LINK_CHARS = 2_048;

async function readPage(body: Response["body"], signal: AbortSignal) {
	if (!body) return { raw: "", truncated: false };
	const reader = body.getReader();
	// Cancellation settles pending reads even if the source's cleanup never resolves.
	const cancel = () => { void reader.cancel().catch(() => {}); };
	const decoder = new TextDecoder();
	let remaining = 256 * 1024;
	let raw = "";
	signal.addEventListener("abort", cancel);
	try {
		if (signal.aborted) cancel();
		while (true) {
			// At exactly the limit, look for EOF before marking a preview as cut.
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) return { raw: raw + decoder.decode(), truncated: false };
			raw += decoder.decode(value.subarray(0, remaining), { stream: true });
			if (value.byteLength > remaining) {
				cancel();
				// Don't flush a partial UTF-8 character at the cutoff.
				return { raw, truncated: true };
			}
			remaining -= value.byteLength;
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

function textOf(html: string): string {
	return html.replace(/<[^<>]*>/g, " ")
		.replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
		.replace(/\s+/g, " ").trim();
}

function prefix(text: string, limit: number): string {
	// Keep the existing JS length budget without leaving a dangling high surrogate.
	return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function markdownUrl(href: string) {
	return URL.parse(href.replace(/&amp;/g, "&"));
}

// Sticky matches consume each attribute once, including quoted '>' or markup.
// A tag cut short by the byte limit must not contribute a partial destination.
function readAttributes(raw: string, start: number) {
	const attribute = /[\t\n\f\r /]+|>|([^\t\n\f\r />][^\t\n\f\r />=]*)[\t\n\f\r ]*(=)?/y;
	const value = /[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^"'\t\n\f\r >][^\t\n\f\r >]*)|(?=>))/y;
	attribute.lastIndex = start;
	let href: string | undefined;
	let part;
	while ((part = attribute.exec(raw))) {
		if (part[0] === ">") return { href, end: attribute.lastIndex };
		if (!part[1]) continue;
		let text = "";
		if (part[2]) {
			value.lastIndex = attribute.lastIndex;
			const field = value.exec(raw);
			if (!field) break;
			text = field[1] ?? field[2] ?? field[3] ?? "";
			attribute.lastIndex = value.lastIndex;
		}
		if (part[1].toLowerCase() === "href") href ??= text;
	}
}

function htmlPage(raw: string) {
	const anchors: string[] = [];
	let base: string | undefined;
	const text: string[] = [];
	let title = "";
	// Consume comments and declarations as a whole; only real tags capture a name.
	const tag = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<[!?][^>]*>?|<(\/?)([a-z][^\t\n\f\r />]*)/gi;
	let templates = 0;
	let cursor = 0;
	while (cursor < raw.length) {
		tag.lastIndex = cursor;
		const match = tag.exec(raw);
		if (!templates) text.push(raw.slice(cursor, match?.index));
		if (!match) break;
		cursor = tag.lastIndex;
		if (!match[2]) continue;
		const attributes = readAttributes(raw, cursor);
		if (!attributes) break;
		cursor = attributes.end;
		const name = match[2].toLowerCase();
		if (name === "template") templates = Math.max(0, templates + (match[1] ? -1 : 1));
		if (match[1]) continue;
		if (name === "plaintext") {
			if (!templates) text.push(raw.slice(cursor));
			break;
		}
		// These elements contain text, not nested tags. The closing tag may be beyond the prefix.
		if (["script", "style", "title", "textarea", "iframe", "xmp", "noembed", "noframes"].includes(name)) {
			const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "ig");
			close.lastIndex = cursor;
			const end = close.exec(raw)?.index ?? raw.length;
			if (!templates && name === "title" && !title) title = textOf(raw.slice(cursor, end));
			if (!templates && name === "textarea") text.push(raw.slice(cursor, end));
			cursor = end;
			continue;
		}
		if (templates || attributes.href === undefined) continue;
		if (name === "base") base ??= attributes.href;
		if (name === "a") anchors.push(attributes.href);
	}
	return { title, body: textOf(text.join(" ")), anchors, base };
}

function decodeHref(href: string) {
	// In attributes, a legacy semicolonless name must not precede '=' or an ASCII alphanumeric.
	const reference = /&(?:#(?:x([\da-f]+)|(\d+));?|([a-z][a-z\d]*(?:;|(?![a-z\d=]))))/gi;
	return href.replace(reference, (match, hex, decimal, name) => {
		if (name) return Object.hasOwn(namedReferences, name) ? namedReferences[name] : match;
		const code = hex ? parseInt(hex, 16) : Number(decimal);
		if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
		if (code >= 0x80 && code <= 0x9f) return c1References[code - 0x80];
		return String.fromCodePoint(code);
	});
}

// Apply the same limit to bases: never reparse a page-sized URL for every anchor.
function htmlUrl(href: string, base: URL | string) {
	const url = URL.parse(decodeHref(href), base);
	if (!url || url.href.length > MAX_LINK_CHARS || url.username || url.password) return null;
	return ["http:", "https:"].includes(url.protocol) ? url : null;
}

function htmlLinks({ anchors, base }: ReturnType<typeof htmlPage>, responseUrl: URL | string) {
	const documentUrl = base === undefined ? responseUrl : htmlUrl(base, responseUrl) ?? responseUrl;
	const links = new Set<string>();
	for (const href of anchors) {
		const url = htmlUrl(href, documentUrl);
		if (url) links.add(url.href);
		if (links.size === 20) break;
	}
	return [...links];
}

function markdownLinks(content: string) {
	const links = new Set<string>();
	for (const match of content.matchAll(/\((https?:\/\/[^)\s]+)\)/g)) {
		const url = markdownUrl(match[1]);
		if (url && url.href.length <= MAX_LINK_CHARS) links.add(url.href);
		if (links.size === 20) break;
	}
	return [...links];
}

function markdownPage(raw: string, limit: number) {
	// Omit oversized Markdown destinations before they can crowd out the text or be clipped.
	const destination = /\((https?:\/\/[^)\s]+)\)?/g;
	const markdown = raw.replace(destination, (match, href) => {
		const url = markdownUrl(href);
		return url && url.href.length > MAX_LINK_CHARS ? "" : match;
	});
	const heading = /^#[ \t](.+)(?:\r?\n)?/m.exec(markdown);
	const title = heading?.[1].trim() ?? "";
	// Keep ordinary Markdown intact unless repeating the heading would crowd out the body.
	if (heading && (heading[1].length > MAX_TITLE_CHARS || heading[0].length >= limit)) {
		const body = markdown.slice(0, heading.index) + markdown.slice(heading.index + heading[0].length);
		// Scan the same preview in document order, including the complete omitted heading.
		const end = heading.index < limit ? limit + heading[0].length : limit;
		const links = markdownLinks(markdown.slice(0, end));
		return { title: title.replace(destination, ""), body, links };
	}
	return { title, body: markdown, links: markdownLinks(markdown.slice(0, limit)) };
}

function formatPage({ title, content, links }: FetchResult) {
	const list = links.length ? `\n\nLinked pages:\n- ${links.join("\n- ")}` : "";
	return `# ${title}\n\n${content}${list}`;
}

async function fetchPage(target: URL, reader: boolean, signal: AbortSignal): Promise<FetchResult> {
	const response = await fetch(reader ? `https://r.jina.ai/${target}` : target, { signal });
	checkHttpStatus(response, reader ? "Jina Reader" : "Direct fetch");
	const { raw, truncated } = await readPage(response.body, signal);
	const html = !reader && (/html/i.test(response.headers.get("content-type") ?? "") || /<html[\s>]/i.test(raw));
	const limit = Math.min(12_000, positiveInt(process.env.WEB_FETCH_MAX_CHARS, 12_000));
	const parsed = html ? htmlPage(raw) : markdownPage(raw, limit);
	const { title, body } = parsed;
	const marker = "\n…[truncated]";
	const content = truncated || body.length > limit ? prefix(body, limit) + marker : body;
	const links = "anchors" in parsed ? htmlLinks(parsed, response.url || target) : parsed.links;
	const page = { title: prefix(title || target.hostname, MAX_TITLE_CHARS), content, links };
	// Reserve space for every link rather than losing the last ones to truncateHead.
	if (Buffer.byteLength(formatPage(page)) > DEFAULT_MAX_BYTES) {
		const budget = DEFAULT_MAX_BYTES - Buffer.byteLength(formatPage({ ...page, content: marker }));
		page.content = new TextDecoder().decode(Buffer.from(content).subarray(0, budget), { stream: true }) + marker;
	}
	return page;
}

const webFetch = defineTool({
	name: "web_fetch",
	label: "Web fetch",
	description: "Preview the first 256 KiB of an HTTP(S) page (up to 12,000 characters and 20 links). Invalid FETCH_PROVIDER blocks requests. FETCH_PROVIDER=direct always skips Jina. Otherwise an explicit provider overrides the default without fallback. With no provider, jina uses Jina Reader only; auto (default) tries Jina, then direct once on failure unless cancelled.",
	promptSnippet: "Fetch a URL as readable text or Markdown.",
	parameters: Type.Object({
		url: Type.String({ description: "Absolute HTTP(S) URL to read." }),
		provider: Type.Optional(StringEnum(["jina", "direct"])),
	}),
	async execute(_id, params, signal) {
		const target = URL.parse(params.url);
		if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password) {
			throw new Error("Expected an absolute HTTP(S) URL without credentials.");
		}
		const configured = process.env.FETCH_PROVIDER?.trim().toLowerCase() || "auto";
		if (!["auto", "jina", "direct"].includes(configured)) {
			throw new Error("FETCH_PROVIDER must be auto, jina or direct.");
		}
		const provider = configured === "direct" ? "direct" : params.provider ?? configured;
		const timeout = positiveInt(process.env.WEB_FETCH_TIMEOUT_MS ?? process.env.FETCH_TIMEOUT_MS, 30_000);
		let page: FetchResult;
		try {
			page = await fetchPage(target, provider !== "direct", requestSignal(signal, timeout));
		} catch (error) {
			if (provider !== "auto" || signal?.aborted) throw error;
			page = await fetchPage(target, false, requestSignal(signal, timeout));
		}
		return toolResult(formatPage(page), page);
	},
});

export default function webSearchExtension(pi: ExtensionAPI) {
	// Pi rejects duplicate registrations at load time. A separately installed
	// pi-webfetch has already claimed its tool names by session_start.
	pi.on("session_start", () => {
		const existing = new Set(pi.getAllTools().map((tool) => tool.name));
		if (!existing.has(webSearch.name)) pi.registerTool(webSearch);
		if (!existing.has(webFetch.name)) pi.registerTool(webFetch);
	});
}
