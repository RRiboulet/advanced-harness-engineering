// Adapted from @nbafrank/pi-webfetch 0.1.1 (src/core.ts and src/extension.ts).
// Copyright (c) 2026 Francesco Vallania, MIT — see licenses/pi-webfetch.LICENSE.
import dns from "node:dns";
import net from "node:net";
import { StringEnum } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, defineTool, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { c1References, namedReferences } from "../lib/html-entities.ts";
import { hasAdaptiveToolDiscovery, isAdaptiveContextOptIn } from "./orchestrator/events.ts";

type SearchItem = { title: string; url: string; content: string };
const MAX_LINK_CHARS = 2_048;
const MAX_TITLE_CHARS = 256;
const MAX_SEARCH_CONTENT_CHARS = 2_048;
const SEARCH_MARKER = "…[truncated]";

function boundedSearchText(text: string, limit: number) {
	return text.length > limit ? prefix(text, limit - SEARCH_MARKER.length) + SEARCH_MARKER : text;
}

function httpDestination(value: string, base?: URL | string): URL | null {
	try {
		const url = base === undefined ? URL.parse(value) : URL.parse(value, base);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > MAX_LINK_CHARS) return null;
		return url;
	} catch {
		return null;
	}
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);
const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local"];
const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

function parseIPv4(address: string): number | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const octet = Number(part);
		if (octet > 255) return null;
		value = value * 256 + octet;
	}
	return value;
}

function isBlockedIPv4(address: string): boolean {
	const value = parseIPv4(address);
	if (value === null) return true;
	return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => {
		const start = parseIPv4(base);
		return start !== null && value >= start && value < start + 2 ** (32 - prefix);
	});
}

function parseIPv6(address: string): number[] | null {
	let value = address.toLowerCase();
	const zone = value.indexOf("%");
	if (zone >= 0) value = value.slice(0, zone);
	const lastColon = value.lastIndexOf(":");
	if (lastColon >= 0 && value.slice(lastColon + 1).includes(".")) {
		const embedded = parseIPv4(value.slice(lastColon + 1));
		if (embedded === null) return null;
		value = `${value.slice(0, lastColon + 1)}${((embedded >>> 16) & 0xffff).toString(16)}:${(embedded & 0xffff).toString(16)}`;
	}
	const halves = value.split("::");
	if (halves.length > 2) return null;
	const parseGroups = (part: string): number[] | null => {
		if (part === "") return [];
		const groups: number[] = [];
		for (const item of part.split(":")) {
			if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
			groups.push(parseInt(item, 16));
		}
		return groups;
	};
	if (halves.length === 1) {
		const groups = parseGroups(halves[0]);
		return groups && groups.length === 8 ? groups : null;
	}
	const head = parseGroups(halves[0]);
	const tail = parseGroups(halves[1]);
	if (!head || !tail) return null;
	const missing = 8 - head.length - tail.length;
	if (missing < 1) return null;
	return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function ipv4FromLastGroups(groups: number[]): string {
	const value = ((groups[6] << 16) | groups[7]) >>> 0;
	return `${value >>> 24}.${(value >>> 16) & 255}.${(value >>> 8) & 255}.${value & 255}`;
}

function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;
	const zeroPrefix = (count: number) => groups.slice(0, count).every((group) => group === 0);
	// Unspecified, loopback, and deprecated IPv4-compatible addresses.
	if (zeroPrefix(6)) return true;
	// IPv4-mapped addresses.
	if (zeroPrefix(5) && groups[5] === 0xffff) return isBlockedIPv4(ipv4FromLastGroups(groups));
	// Local-use NAT64 /48 (RFC 8215) is always denied; the well-known /96 is not.
	if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true;
	// NAT64 embedded IPv4.
	if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
		return isBlockedIPv4(ipv4FromLastGroups(groups));
	}
	const first = groups[0];
	if ((first & 0xfe00) === 0xfc00) return true; // Unique local
	if ((first & 0xffc0) === 0xfe80) return true; // Link-local
	if ((first & 0xffc0) === 0xfec0) return true; // Site-local
	if ((first & 0xff00) === 0xff00) return true; // Multicast
	return false;
}

function isBlockedAddress(address: string): boolean {
	const family = net.isIP(address);
	if (family === 4) return isBlockedIPv4(address);
	if (family === 6) return isBlockedIPv6(address);
	return true;
}

function isBlockedHostname(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	return BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

class DestinationError extends Error {}
class TerminalDestinationError extends DestinationError {}

type Deadline = {
	signal: AbortSignal;
	check: () => AbortSignal;
	dispose: () => void;
};

function cancelUnreadBody(body: Response["body"]) {
	try { void body?.cancel().catch(() => {}); } catch {}
}

async function assertAllowedDestination(url: URL, budget: Deadline): Promise<void> {
	budget.check();
	const hostname = url.hostname;
	const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	if (net.isIP(bare)) {
		if (isBlockedAddress(bare)) throw new DestinationError("Destination address is not allowed.");
		return;
	}
	if (isBlockedHostname(bare)) throw new DestinationError("Destination hostname is not allowed.");
	let lookup: Promise<Array<{ address: string }>>;
	budget.check();
	try {
		lookup = dns.promises.lookup(bare, { all: true, verbatim: true });
	} catch {
		throw new DestinationError("Destination hostname could not be resolved.");
	}
	// Attach handlers before racing so a late completion or failure stays consumed.
	const result = await raceWithSignal(lookup.then(
		(addresses) => ({ ok: true as const, addresses }),
		() => ({ ok: false as const }),
	), budget);
	budget.check();
	if (!result.ok) throw new DestinationError("Destination hostname could not be resolved.");
	const { addresses } = result;
	if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
		throw new DestinationError("Destination address is not allowed.");
	}
	// Residual: fetch may resolve DNS again when connecting, so a rebinding race
	// after this successful public lookup is not pinned here.
}

async function fetchFollowRedirects(start: URL, budget: Deadline): Promise<{ response: Response; url: URL }> {
	const signal = budget.signal;
	let current = start;
	let redirects = 0;
	while (true) {
		budget.check();
		const response = await raceWithSignal(
			fetch(current, { signal, redirect: "manual" }),
			budget,
			(late) => cancelUnreadBody(late.body),
		);
		try {
			budget.check();
		} catch (error) {
			cancelUnreadBody(response.body);
			throw error;
		}
		if (!REDIRECT_STATUSES.has(response.status)) return { response, url: current };
		cancelUnreadBody(response.body);
		if (redirects >= MAX_REDIRECTS) throw new Error("Too many redirects.");
		const location = response.headers.get("location");
		if (!location) throw new Error("Redirect response is missing a Location header.");
		const next = httpDestination(location, current);
		if (!next) throw new Error("Invalid redirect destination.");
		await assertAllowedDestination(next, budget);
		budget.check();
		current = next;
		redirects++;
	}
}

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

function timeoutError() {
	return new DOMException("The web_fetch deadline expired.", "TimeoutError");
}

function createDeadlineBudget(signal: AbortSignal | undefined, timeoutMs: number): Deadline {
	const controller = new AbortController();
	const deadlineAt = performance.now() + timeoutMs;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onCallerAbort: (() => void) | undefined;
	let disposed = false;
	const clearTimer = () => {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	};
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		clearTimer();
		if (signal && onCallerAbort) {
			signal.removeEventListener("abort", onCallerAbort);
			onCallerAbort = undefined;
		}
	};
	const expire = () => {
		if (disposed || controller.signal.aborted) return;
		clearTimer();
		controller.abort(timeoutError());
	};
	const check = () => {
		if (!disposed && !controller.signal.aborted && performance.now() >= deadlineAt) expire();
		controller.signal.throwIfAborted();
		return controller.signal;
	};
	if (signal?.aborted) {
		controller.abort(signal.reason);
	} else {
		if (signal) {
			onCallerAbort = () => {
				clearTimer();
				if (controller.signal.aborted) return;
				controller.abort(performance.now() >= deadlineAt ? timeoutError() : signal.reason);
			};
			signal.addEventListener("abort", onCallerAbort, { once: true });
		}
		timer = setTimeout(() => {
			timer = undefined;
			expire();
		}, timeoutMs);
	}
	return { signal: controller.signal, check, dispose };
}

function raceWithSignal<T>(promise: Promise<T>, budget: Deadline, onLateResolve?: (value: T) => void): Promise<T> {
	const signal = budget.signal;
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(signal.reason);
		};
		promise.then(
			(value) => {
				if (settled) {
					try { onLateResolve?.(value); } catch {}
					return;
				}
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				try {
					budget.check();
				} catch (deadlineError) {
					reject(deadlineError);
					return;
				}
				reject(error);
			},
		);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
}

function isAbortLike(error: unknown): boolean {
	return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")
		|| error instanceof Error && error.name === "AbortError";
}

function checkHttpStatus(response: Response, provider: string) {
	if (response.ok) return;
	// Start cleanup before fallback, but never wait for it or mask the status.
	cancelUnreadBody(response.body);
	throw new Error(`${provider} HTTP ${response.status}`);
}

const MAX_BRAVE_BYTES = 1024 * 1024;

function invalidBraveResponse() {
	return new Error("Invalid Brave Search response");
}

async function readBrave(body: Response["body"], signal: AbortSignal): Promise<string> {
	if (!body) throw invalidBraveResponse();
	let reader: ReadableStreamDefaultReader<Uint8Array>;
	try {
		reader = body.getReader();
	} catch {
		throw invalidBraveResponse();
	}
	const decoder = new TextDecoder();
	let bytes = 0;
	let raw = "";
	let cancelStarted = false;
	const cancel = () => {
		if (cancelStarted) return;
		cancelStarted = true;
		try { void reader.cancel().catch(() => {}); } catch {}
	};
	signal.addEventListener("abort", cancel);
	try {
		signal.throwIfAborted();
		while (true) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			// At exactly the limit, one more read distinguishes EOF from excess data.
			if (done) return raw + decoder.decode();
			if (bytes + value.byteLength > MAX_BRAVE_BYTES) throw invalidBraveResponse();
			raw += decoder.decode(value, { stream: true });
			bytes += value.byteLength;
		}
	} catch (error) {
		const aborted = signal.aborted;
		cancel();
		if (aborted) throw signal.reason;
		throw invalidBraveResponse();
	} finally {
		signal.removeEventListener("abort", cancel);
		try { reader.releaseLock(); } catch {}
	}
}

async function searchBrave(query: string, max: number, signal?: AbortSignal): Promise<SearchItem[]> {
	if (!query.trim()) throw new Error("A non-empty search query is required.");
	const key = process.env.BRAVE_API_KEY?.trim();
	if (!key || /\s/.test(key)) throw new Error("Set BRAVE_API_KEY to use web_search.");
	const params = new URLSearchParams({ q: query, count: String(max), safesearch: "moderate", text_decorations: "false" });
	const attemptSignal = requestSignal(signal, positiveInt(process.env.WEBSEARCH_TIMEOUT_MS ?? process.env.SEARCH_TIMEOUT_MS, 15_000));
	const response = await fetch(`https://api.search.brave.com/res/v1/web/search?${params}`, {
		headers: { Accept: "application/json", "X-Subscription-Token": key },
		redirect: "error", // Never forward the subscription token to a redirect target.
		signal: attemptSignal,
	});
	checkHttpStatus(response, "Brave Search");
	const raw = await readBrave(response.body, attemptSignal);
	let data;
	try {
		// JSON.parse errors can include the raw response in their message.
		data = JSON.parse(raw);
	} catch {
		attemptSignal.throwIfAborted();
		throw invalidBraveResponse();
	}
	attemptSignal.throwIfAborted();
	const results = data?.web?.results;
	if (data?.type === "ErrorResponse" || data?.error != null || !Array.isArray(results)) {
		throw new Error("Invalid Brave Search response");
	}
	const items: SearchItem[] = [];
	for (const result of results) {
		if (typeof result?.url !== "string") continue;
		const url = httpDestination(result.url);
		if (!url) continue;
		const title = String(result.title ?? "").trim() || url.hostname;
		const content = String(result.description ?? result.snippet ?? "").trim();
		items.push({
			title: boundedSearchText(title, MAX_TITLE_CHARS),
			url: url.href,
			content: boundedSearchText(content, MAX_SEARCH_CONTENT_CHARS),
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
			const snippet = content.length > 400 ? prefix(content, 400) + SEARCH_MARKER : content;
			return `${i + 1}. ${title}\n   ${url}${snippet ? `\n   ${snippet}` : ""}`;
		});
		return toolResult(`${items.length} result(s) for "${query}":\n\n${lines.join("\n\n")}`, items);
	},
});

type FetchResult = { title: string; content: string; links: string[] };

async function readPage(body: Response["body"], budget: Deadline) {
	const signal = budget.signal;
	try {
		budget.check();
	} catch (error) {
		cancelUnreadBody(body);
		throw error;
	}
	if (!body) return { raw: "", truncated: false };
	const reader = body.getReader();
	// Cancellation settles pending reads even if the source's cleanup never resolves.
	let cancelStarted = false;
	const cancel = () => {
		if (cancelStarted) return;
		cancelStarted = true;
		try { void reader.cancel().catch(() => {}); } catch {}
	};
	const decoder = new TextDecoder();
	let remaining = 256 * 1024;
	let raw = "";
	signal.addEventListener("abort", cancel);
	try {
		budget.check();
		while (true) {
			// At exactly the limit, look for EOF before marking a preview as cut.
			const { done, value } = await reader.read();
			budget.check();
			if (done) return { raw: raw + decoder.decode(), truncated: false };
			raw += decoder.decode(value.subarray(0, remaining), { stream: true });
			if (value.byteLength > remaining) {
				cancel();
				// Don't flush a partial UTF-8 character at the cutoff.
				return { raw, truncated: true };
			}
			remaining -= value.byteLength;
		}
	} catch (error) {
		budget.check();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		try { reader.releaseLock(); } catch {}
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
	return httpDestination(decodeHref(href), base);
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

type MarkdownToken = {
	start: number;
	end: number;
	labelStart: number;
	labelEnd: number;
	url: string | null;
	outputStart: number;
	outputEnd: number;
};

type MarkdownChunk = {
	start: number;
	end: number;
	outputStart: number;
	text: string;
	token: MarkdownToken | null;
	label: boolean;
};

type MarkdownScan = { text: string; chunks: MarkdownChunk[]; tokens: MarkdownToken[]; code: Uint8Array };
type MarkdownIndex = {
	escaped: Uint8Array;
	code: Uint8Array;
	labelEnds: Int32Array;
	parenEnds: Int32Array;
	parenDepth: Int32Array;
	nextWhitespace: Int32Array;
	nextNonWhitespace: Int32Array;
	nextAngleStop: Int32Array;
	nextDoubleQuote: Int32Array;
	nextSingleQuote: Int32Array;
};

// Index delimiters in disjoint linear passes. In particular, no malformed
// bracket, backtick run, or destination can make the parser rescan a suffix.
function markdownIndex(content: string): MarkdownIndex {
	const length = content.length;
	const escaped = new Uint8Array(length + 1);
	let slashes = 0;
	for (let i = 0; i < length; i++) {
		escaped[i] = slashes % 2;
		slashes = content[i] === "\\" ? slashes + 1 : 0;
	}

	// Single newlines can occur in code spans, but not across Markdown blocks.
	const blockAt = new Int32Array(length + 1);
	const lineEnding = /\r\n|\r|\n/g;
	let block = 0;
	for (let start = 0; start < length;) {
		lineEnding.lastIndex = start;
		const match = lineEnding.exec(content);
		const lineEnd = match ? match.index : length;
		const end = match ? lineEnding.lastIndex : length;
		const line = content.slice(start, lineEnd);
		const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		const isolated = /^(?: {4}|\t| {0,3}#{1,6}(?:[ \t]|$))/.test(line)
			|| Boolean(fence && (fence[1][0] === "~" || !fence[2].includes("`")));
		if (isolated) block++;
		blockAt.fill(block, start, end);
		if (isolated || /^[ \t]*$/.test(line)) block++;
		start = end;
	}
	blockAt[length] = block;

	// Once a span opens, backslashes are literal and cannot escape its closing run.
	const runs: Array<{ start: number; end: number }> = [];
	const runAt = new Map<number, number>();
	for (let i = 0; i < length;) {
		if (content[i] === "`") {
			let end = i + 1;
			while (end < length && content[end] === "`") end++;
			runAt.set(i, runs.length);
			runs.push({ start: i, end });
			i = end;
		} else i++;
	}
	const nextSameRun = new Int32Array(runs.length);
	nextSameRun.fill(-1);
	const nextByLength = new Map<number, number>();
	block = -1;
	for (let i = runs.length - 1; i >= 0; i--) {
		const runBlock = blockAt[runs[i].start];
		if (runBlock !== block) {
			nextByLength.clear();
			block = runBlock;
		}
		const runLength = runs[i].end - runs[i].start;
		nextSameRun[i] = nextByLength.get(runLength) ?? -1;
		nextByLength.set(runLength, i);
	}

	const nextWhitespace = new Int32Array(length + 1);
	const nextNonWhitespace = new Int32Array(length + 1);
	const nextAngleStop = new Int32Array(length + 1);
	const nextDoubleQuote = new Int32Array(length + 1);
	const nextSingleQuote = new Int32Array(length + 1);
	nextWhitespace.fill(-1);
	nextAngleStop.fill(-1);
	nextDoubleQuote.fill(-1);
	nextSingleQuote.fill(-1);
	let whitespace = -1;
	let nonWhitespace = length;
	let angleStop = -1;
	let doubleQuote = -1;
	let singleQuote = -1;
	nextNonWhitespace[length] = length;
	for (let i = length - 1; i >= 0; i--) {
		const char = content[i];
		if (!escaped[i] && /\s/.test(char)) whitespace = i;
		if (!/\s/.test(char)) nonWhitespace = i;
		if (!escaped[i] && (char === ">" || char === "\n" || char === "\r")) angleStop = i;
		if (!escaped[i] && char === '"') doubleQuote = i;
		if (!escaped[i] && char === "'") singleQuote = i;
		nextWhitespace[i] = whitespace;
		nextNonWhitespace[i] = nonWhitespace;
		nextAngleStop[i] = angleStop;
		nextDoubleQuote[i] = doubleQuote;
		nextSingleQuote[i] = singleQuote;
	}

	const parenEnds = new Int32Array(length + 1);
	parenEnds.fill(-1);
	const parenDepth = new Int32Array(length + 1);
	const parens: number[] = [];
	let depth = 0;
	for (let i = 0; i < length; i++) {
		parenDepth[i] = depth;
		if (escaped[i]) continue;
		if (content[i] === "(") {
			parens.push(i);
			depth++;
		} else if (content[i] === ")" && parens.length) {
			parenEnds[parens.pop()!] = i;
			depth--;
		}
	}
	parenDepth[length] = depth;

	const code = new Uint8Array(length + 1);
	const labelEnds = new Int32Array(length + 1);
	labelEnds.fill(-1);
	const brackets: number[] = [];
	const fenceStart = / {0,3}(`{3,}|~{3,})[^\r\n]*(?:\r\n|\r|\n|$)/y;
	let i = 0;
	while (i < length) {
		if (i === 0 || content[i - 1] === "\n" || content[i - 1] === "\r") {
			fenceStart.lastIndex = i;
			const fence = fenceStart.exec(content);
			const infoStart = fence ? fence[0].indexOf(fence[1]) + fence[1].length : 0;
			if (fence && (fence[1][0] === "~" || !fence[0].slice(infoStart).includes("`"))) {
				const marker = fence[1];
				const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[\\t ]*(?:\\r\\n|\\r|\\n|$)`, "gm");
				close.lastIndex = i + fence[0].length;
				const match = close.exec(content);
				const end = match ? close.lastIndex : length;
				code.fill(1, i, end);
				i = end;
				continue;
			}
			if (content.startsWith("    ", i) || content[i] === "\t") {
				lineEnding.lastIndex = i;
				const newline = lineEnding.exec(content);
				const end = newline ? lineEnding.lastIndex : length;
				code.fill(1, i, end);
				i = end;
				continue;
			}
		}
		if (content[i] === "`" && !escaped[i]) {
			const run = runAt.get(i);
			if (run !== undefined) {
				const close = nextSameRun[run];
				const end = close < 0 ? runs[run].end : runs[close].end;
				if (close >= 0) code.fill(1, i, end);
				i = end;
				continue;
			}
		}
		if (!escaped[i]) {
			if (content[i] === "[") brackets.push(i);
			if (content[i] === "]" && brackets.length) labelEnds[brackets.pop()!] = i;
		}
		i++;
	}
	return { escaped, code, labelEnds, parenEnds, parenDepth, nextWhitespace, nextNonWhitespace,
		nextAngleStop, nextDoubleQuote, nextSingleQuote };
}

// Parse only an actual inline label/destination pair. Bare parenthesized URLs,
// reference-style links, images, and autolinks never reach destination validation.
function markdownDestination(content: string, open: number, index: MarkdownIndex): { end: number; destination: string } | null {
	let i = index.nextNonWhitespace[open + 1];
	if (i >= content.length) return null;
	const start = content[i] === "<" ? i + 1 : i;
	let end: number;
	if (content[i] === "<") {
		i++;
		const stop = index.nextAngleStop[i];
		if (stop < 0 || content[stop] !== ">") return null;
		end = stop;
		i = stop + 1;
	} else {
		const close = index.parenEnds[open];
		const whitespace = index.nextWhitespace[i];
		if (whitespace < 0 || (close >= 0 && close < whitespace)) {
			if (close < 0) return null;
			return { end: close + 1, destination: content.slice(start, close) };
		}
		if (index.parenDepth[whitespace] !== index.parenDepth[open] + 1) return null;
		end = whitespace;
		i = whitespace;
	}

	i = index.nextNonWhitespace[i];
	if (i >= content.length) return null;
	if (content[i] === ")") return { end: i + 1, destination: content.slice(start, end) };
	// An optional Markdown title is not part of the destination.
	if (content[i] === '"' || content[i] === "'") {
		const quote = content[i] === '"' ? index.nextDoubleQuote : index.nextSingleQuote;
		const close = quote[i + 1];
		if (close < 0) return null;
		i = index.nextNonWhitespace[close + 1];
	} else if (content[i] === "(") {
		const close = index.parenEnds[i];
		if (close < 0) return null;
		i = index.nextNonWhitespace[close + 1];
	} else return null;
	return content[i] === ")" ? { end: i + 1, destination: content.slice(start, end) } : null;
}

function normalizeMarkdownDestination(value: string) {
	return value.replace(/\\(.)/gs, (match, char: string) => {
		const code = char.charCodeAt(0);
		const punctuation = (code >= 0x21 && code <= 0x2f) || (code >= 0x3a && code <= 0x40)
			|| (code >= 0x5b && code <= 0x60) || (code >= 0x7b && code <= 0x7e);
		return punctuation ? char : match;
	});
}

function scanMarkdown(content: string): MarkdownScan {
	const index = markdownIndex(content);
	const tokens: MarkdownToken[] = [];
	const chunks: MarkdownChunk[] = [];
	let cursor = 0;
	let outputLength = 0;
	const append = (start: number, end: number, text: string, token: MarkdownToken | null = null, label = false) => {
		if (start === end && !token) return;
		chunks.push({ start, end, outputStart: outputLength, text, token, label });
		if (token) {
			token.outputStart = outputLength;
			token.outputEnd = outputLength + text.length;
		}
		outputLength += text.length;
	};

	let i = 0;
	while (i < content.length) {
		if (index.code[i] || index.escaped[i]) { i++; continue; }
		if (content[i] === "[") {
			const labelEnd = index.labelEnds[i];
			if (labelEnd >= 0 && content[labelEnd + 1] === "(") {
				const parsed = markdownDestination(content, labelEnd + 1, index);
				if (parsed) {
					// Images are explicitly outside this tool's Markdown link scope.
					if (i > 0 && content[i - 1] === "!" && !index.escaped[i - 1]) {
						i = parsed.end;
						continue;
					}
					const label = content.slice(i + 1, labelEnd);
					const destination = decodeHref(normalizeMarkdownDestination(parsed.destination));
					const url = httpDestination(destination)?.href ?? null;
					const token: MarkdownToken = { start: i, end: parsed.end, labelStart: i + 1,
						labelEnd, url, outputStart: 0, outputEnd: 0 };
					append(cursor, i, content.slice(cursor, i));
					append(i, parsed.end, url ? content.slice(i, parsed.end) : label, token, !url);
					tokens.push(token);
					cursor = parsed.end;
					i = parsed.end;
					continue;
				}
			}
		}
		i++;
	}
	append(cursor, content.length, content.slice(cursor));
	return { text: chunks.map(chunk => chunk.text).join(""), chunks, tokens, code: index.code };
}

function markdownOutputOffset(scan: MarkdownScan, offset: number) {
	for (const chunk of scan.chunks) {
		if (offset < chunk.start) return chunk.outputStart;
		if (offset > chunk.end) continue;
		if (!chunk.token || !chunk.label) return chunk.outputStart + offset - chunk.start;
		if (offset <= chunk.token.labelStart) return chunk.outputStart;
		if (offset <= chunk.token.labelEnd) return chunk.outputStart + offset - chunk.token.labelStart;
		return chunk.outputStart + chunk.text.length;
	}
	return scan.text.length;
}

function markdownTitle(scan: MarkdownScan, content: string, start: number, end: number, all: boolean) {
	const parts: string[] = [];
	for (const chunk of scan.chunks) {
		if (chunk.end <= start) continue;
		if (chunk.start >= end) break;
		const from = Math.max(start, chunk.start);
		const to = Math.min(end, chunk.end);
		if (chunk.token && (all || chunk.label)) {
			const labelStart = Math.max(from, chunk.token.labelStart);
			const labelEnd = Math.min(to, chunk.token.labelEnd);
			if (labelStart < labelEnd) parts.push(content.slice(labelStart, labelEnd));
		} else if (from < to) parts.push(content.slice(from, to));
	}
	return parts.join("").trim();
}

function visibleMarkdownLinks(tokens: MarkdownToken[], visible: (token: MarkdownToken) => boolean) {
	const links: string[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const url = token.url;
		if (!url || !visible(token) || seen.has(url)) continue;
		seen.add(url);
		links.push(url);
		if (links.length === 20) break;
	}
	return links;
}

function markdownPage(raw: string, limit: number) {
	// Validate and classify the source once. Rewriting and clipping only render
	// these tokens, so labels and truncated code can never become new link sources.
	const scan = scanMarkdown(raw);
	const headingPattern = /^#[ \t](.+)(?:\r\n|\r|\n)?/gm;
	let heading = headingPattern.exec(raw);
	while (heading && scan.code[heading.index]) heading = headingPattern.exec(raw);
	if (!heading) {
		return { title: "", body: scan.text,
			links: visibleMarkdownLinks(scan.tokens, token => token.outputEnd <= limit) };
	}
	const titleStart = heading.index + 2;
	const titleEnd = titleStart + heading[1].length;
	const headingStart = markdownOutputOffset(scan, heading.index);
	const headingEnd = markdownOutputOffset(scan, heading.index + heading[0].length);
	const renderedTitleStart = markdownOutputOffset(scan, titleStart);
	const renderedTitleEnd = markdownOutputOffset(scan, titleEnd);
	// Keep ordinary Markdown intact unless repeating the heading would crowd out the body.
	if (renderedTitleEnd - renderedTitleStart <= MAX_TITLE_CHARS && headingEnd - headingStart < limit) {
		return { title: markdownTitle(scan, raw, titleStart, titleEnd, false), body: scan.text,
			links: visibleMarkdownLinks(scan.tokens, token => token.outputEnd <= limit) };
	}

	const headingLength = headingEnd - headingStart;
	const body = scan.text.slice(0, headingStart) + scan.text.slice(headingEnd);
	const includeHeading = headingStart < limit;
	const links = visibleMarkdownLinks(scan.tokens, token => {
		if (token.outputStart >= headingStart && token.outputEnd <= headingEnd) return includeHeading;
		if (token.outputEnd <= headingStart) return token.outputEnd <= limit;
		if (token.outputStart >= headingEnd) {
			return token.outputStart - headingLength >= 0 && token.outputEnd - headingLength <= limit;
		}
		return false;
	});
	return { title: markdownTitle(scan, raw, titleStart, titleEnd, true), body, links };
}

function formatPage({ title, content, links }: FetchResult) {
	const list = links.length ? `\n\nLinked pages:\n- ${links.join("\n- ")}` : "";
	return `# ${title}\n\n${content}${list}`;
}

async function fetchPage(target: URL, reader: boolean, budget: Deadline): Promise<FetchResult> {
	budget.check();
	try {
		await assertAllowedDestination(target, budget);
	} catch (error) {
		if (error instanceof DestinationError) throw new TerminalDestinationError(error.message);
		throw error;
	}
	budget.check();
	const initial = reader ? new URL(`https://r.jina.ai/${target}`) : target;
	const { response, url: responseUrl } = await fetchFollowRedirects(initial, budget);
	try {
		budget.check();
	} catch (error) {
		cancelUnreadBody(response.body);
		throw error;
	}
	checkHttpStatus(response, reader ? "Jina Reader" : "Direct fetch");
	const { raw, truncated } = await readPage(response.body, budget);
	budget.check();
	const html = !reader && (/html/i.test(response.headers.get("content-type") ?? "") || /<html[\s>]/i.test(raw));
	const limit = Math.min(12_000, positiveInt(process.env.WEB_FETCH_MAX_CHARS, 12_000));
	const parsed = html ? htmlPage(raw) : markdownPage(raw, limit);
	const { title, body } = parsed;
	const marker = "\n…[truncated]";
	const content = truncated || body.length > limit ? prefix(body, limit) + marker : body;
	const links = "anchors" in parsed ? htmlLinks(parsed, response.url || responseUrl) : parsed.links;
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
	description: "Preview the first 256 KiB of an HTTP(S) page (up to 12,000 characters and 20 links). Invalid FETCH_PROVIDER blocks requests. FETCH_PROVIDER=direct always skips Jina. Otherwise an explicit provider overrides the default without fallback. With no provider, jina uses Jina Reader only; auto (default) tries Jina, then direct once on failure unless cancelled. One shared timeout budget covers DNS, redirects, headers, body reads and fallback (WEB_FETCH_TIMEOUT_MS or FETCH_TIMEOUT_MS, default 30,000 ms).",
	promptSnippet: "Fetch a URL as readable text or Markdown.",
	parameters: Type.Object({
		url: Type.String({ description: "Absolute HTTP(S) URL to read." }),
		provider: Type.Optional(StringEnum(["jina", "direct"])),
	}),
	async execute(_id, params, signal) {
		const target = httpDestination(params.url);
		if (!target) throw new Error("Expected an absolute HTTP(S) URL without credentials.");
		const configured = process.env.FETCH_PROVIDER?.trim().toLowerCase() || "auto";
		if (!["auto", "jina", "direct"].includes(configured)) {
			throw new Error("FETCH_PROVIDER must be auto, jina or direct.");
		}
		const provider = configured === "direct" ? "direct" : params.provider ?? configured;
		const timeout = positiveInt(process.env.WEB_FETCH_TIMEOUT_MS ?? process.env.FETCH_TIMEOUT_MS, 30_000);
		if (signal?.aborted) throw signal.reason;
		const budget = createDeadlineBudget(signal, timeout);
		let page: FetchResult;
		try {
			try {
				budget.check();
				page = await fetchPage(target, provider !== "direct", budget);
			} catch (error) {
				if (error === budget.signal.reason || budget.signal.aborted && isAbortLike(error)) {
					throw budget.signal.reason;
				}
				// Initial target rejections are terminal and never retried; redirect
				// destination failures remain eligible for the prior auto route.
				if (error instanceof TerminalDestinationError) throw error;
				// A provider failure that already won before cleanup-triggered abort
				// stays the terminal error and never starts a fallback.
				if (provider !== "auto" || budget.signal.aborted) throw error;
				budget.check();
				page = await fetchPage(target, false, budget);
			}
			budget.check();
			return toolResult(formatPage(page), page);
		} finally {
			budget.dispose();
		}
	},
});

const WEB_SEARCH_DESCRIPTION_COMPACT =
	"Brave web search (titles/URLs/snippets ≤400 chars); needs BRAVE_API_KEY.";
const WEB_FETCH_DESCRIPTION_COMPACT =
	"Read an HTTP(S) page (256 KiB, ≤12k chars, 20 links). Invalid FETCH_PROVIDER blocks; explicit provider has no fallback; auto tries Jina then direct once; 30s shared timeout.";

export default function webSearchExtension(pi: ExtensionAPI) {
	// Pi rejects duplicate registrations at load time. A separately installed
	// pi-webfetch has already claimed its tool names by session_start.
	pi.on("session_start", () => {
		const existing = new Set(pi.getAllTools().map((tool) => tool.name));
		const adaptive = isAdaptiveContextOptIn();
		const exposure = hasAdaptiveToolDiscovery(pi) ? "codemode" as const : undefined;
		const searchTool = {
			...webSearch,
			...(adaptive ? { description: WEB_SEARCH_DESCRIPTION_COMPACT } : {}),
			...(exposure ? { exposure } : {}),
		};
		const fetchTool = {
			...webFetch,
			...(adaptive ? { description: WEB_FETCH_DESCRIPTION_COMPACT } : {}),
			...(exposure ? { exposure } : {}),
		};
		if (!existing.has(webSearch.name)) pi.registerTool(searchTool);
		if (!existing.has(webFetch.name)) pi.registerTool(fetchTool);
	});
}
