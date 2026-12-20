// Adapted from @nbafrank/pi-webfetch 0.1.1 (src/core.ts and src/extension.ts).
// Copyright (c) 2026 Francesco Vallania, MIT — see licenses/pi-webfetch.LICENSE.
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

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
	const results = data?.web?.results ?? [];
	if (!Array.isArray(results)) throw new Error("Invalid Brave Search response");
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

function textOf(html: string): string {
	return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]*>/g, " ")
		.replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
		.replace(/\s+/g, " ").trim();
}

async function fetchPage(target: URL, reader: boolean, signal: AbortSignal): Promise<FetchResult> {
	const response = await fetch(reader ? `https://r.jina.ai/${target}` : target, { signal });
	checkHttpStatus(response, reader ? "Jina Reader" : "Direct fetch");
	const raw = await response.text();
	const html = !reader && (/html/i.test(response.headers.get("content-type") ?? "") || /<html[\s>]/i.test(raw));
	const title = html ? textOf(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] ?? "")
		: /^#\s+(.+)$/m.exec(raw)?.[1]?.trim();
	const limit = Math.min(12_000, positiveInt(process.env.WEB_FETCH_MAX_CHARS, 12_000));
	const body = html ? textOf(raw) : raw;
	const content = body.length > limit ? `${body.slice(0, limit)}\n…[truncated]` : body;
	const links = new Set<string>();
	const matches = html ? raw.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi) : content.matchAll(/\((https?:\/\/[^)\s]+)\)/g);
	for (const match of matches) {
		const url = URL.parse(match[1].replace(/&amp;/g, "&"), reader ? target : response.url || target);
		if (url && ["http:", "https:"].includes(url.protocol)) links.add(url.href);
		if (links.size === 20) break;
	}
	return { title: title || target.hostname, content, links: [...links] };
}

const webFetch = defineTool({
	name: "web_fetch",
	label: "Web fetch",
	description: "Read an HTTP(S) page (12,000 characters and 20 links). Invalid FETCH_PROVIDER blocks requests. FETCH_PROVIDER=direct always skips Jina. Otherwise an explicit provider overrides the default without fallback. With no provider, jina uses Jina Reader only; auto (default) tries Jina, then direct once on failure unless cancelled.",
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
		const links = page.links.length ? `\n\nLinked pages:\n- ${page.links.join("\n- ")}` : "";
		return toolResult(`# ${page.title}\n\n${page.content}${links}`, page);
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
