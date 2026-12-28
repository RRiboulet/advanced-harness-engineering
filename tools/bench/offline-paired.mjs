#!/usr/bin/env node
// Offline paired first-request measurement for vanilla Pi vs the repository harness.
//
// This is a preserved, reproducible replacement for the exploratory localhost
// recording stub described in
// docs/strategy/assessments/2026-12-28-everyday-engineering.md. It makes NO live
// model calls and NO external network connections:
//
//   - the repository fixture is a clean `git archive <ref>` export under a
//     disposable directory, identical (same path string/length) for both arms;
//   - each arm/run gets isolated HOME, XDG dirs, --agent-dir and --session-dir;
//   - the only provider is a 127.0.0.1 OpenAI-completions stub with a literal
//     dummy API key and PI_OFFLINE=1;
//   - the prompt is fixed ("Reply with only OK.") and the vanilla arm disables
//     extensions, skills and MCP while the harness arm loads the repository's
//     .pi/skills/extensions/AGENTS.md;
//   - only the first request is recorded, to measure fixed prompt/instruction
//     overhead (request/system-prompt/tool/context sizes plus chars/4 estimate).
//
// Arms: vanilla Pi, current harness default (warn guidance), and -- with
// --candidate -- the opt-in adaptive candidate (PI_HARNESS_ADAPTIVE=1 delivered
// only to the candidate arm; vanilla and current-warn stay unmodified).
//
// Usage:
//   node tools/bench/offline-paired.mjs \
//     --ref HEAD --runs 2 [--candidate] --work-dir /tmp/pi-baseline-offline-run \
//     --out tools/bench/results/offline/paired-first-request.json
//
// --work-dir must not already exist; it is created, used and removed by this
// script. Passing the same --work-dir and --ref reproduces the same fixture path
// (and therefore the same request bytes/hashes) on the same Pi version.
// Without --out the JSON result is printed to stdout.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PROMPT = "Reply with only OK.";
const PROVIDER = "local-offline";
const MODEL_ID = "offline-model";
const API_KEY = "offline-placeholder";
const MINIMAL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DEFAULT_TIMEOUT_MS = 60_000;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function selectedArms(candidate = false) {
  return candidate ? ["vanilla", "current-warn", "candidate"] : ["vanilla", "current-warn"];
}

export function armConfig(arm) {
  if (arm === "vanilla") {
    return { guidance: "none", flags: ["--no-extensions", "--no-skills", "--no-mcp"], env: {} };
  }
  if (arm === "candidate") {
    return { guidance: "adaptive", flags: [], env: { PI_HARNESS_ADAPTIVE: "1" } };
  }
  return { guidance: "warn", flags: [], env: {} };
}

export function parseArgs(argv) {
  const args = {
    ref: "HEAD",
    runs: 2,
    workDir: null,
    out: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    candidate: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--ref":
        args.ref = next();
        break;
      case "--runs": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1 || value > 10) {
          throw new Error("--runs must be an integer from 1 to 10");
        }
        args.runs = value;
        break;
      }
      case "--work-dir":
        args.workDir = path.resolve(next());
        break;
      case "--out":
        args.out = path.resolve(next());
        break;
      case "--timeout":
        args.timeoutMs = Number(next());
        if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
          throw new Error("--timeout must be a positive number of milliseconds");
        }
        break;
      case "--candidate":
        args.candidate = true;
        break;
      case "--help":
      case "-h":
        console.log(
          "usage: node tools/bench/offline-paired.mjs [--ref <rev>] [--runs <n>] [--work-dir <nonexistent-dir>] [--out <file.json>] [--timeout <ms>] [--candidate]",
        );
        process.exit(0);
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (args.ref.trim().startsWith("-")) throw new Error("--ref must not start with '-'");
  return args;
}

function readHostLoad() {
  let procLoadavg = null;
  try {
    procLoadavg = fs.readFileSync("/proc/loadavg", "utf8").trim();
  } catch {
    procLoadavg = null;
  }
  const [one, five, fifteen] = os.loadavg();
  return {
    cpuCount: os.cpus().length,
    loadavg1: round(one),
    loadavg5: round(five),
    loadavg15: round(fifteen),
    procLoadavg,
  };
}

function resolveCommit(ref) {
  const res = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "--verify", `${ref}^{commit}`], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`cannot resolve --ref ${ref}: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function exportFixture(commit, fixtureDir) {
  const started = performance.now();
  const archive = spawnSync("git", ["-C", REPO_ROOT, "archive", "--format=tar", commit], {
    maxBuffer: 512 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive ${commit} failed: ${archive.stderr?.toString("utf8").trim() || archive.status}`);
  }
  fs.mkdirSync(fixtureDir, { recursive: true });
  const untar = spawnSync("tar", ["-x", "-C", fixtureDir], {
    input: archive.stdout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (untar.status !== 0) {
    throw new Error(`tar extraction failed: ${untar.stderr?.toString("utf8").trim() || untar.status}`);
  }
  return {
    durationMs: round(performance.now() - started, 1),
    archiveBytes: archive.stdout.length,
    archiveSha256: sha256(archive.stdout),
    ...hashTree(fixtureDir),
  };
}

function hashTree(root) {
  const entries = [];
  const walk = (dir, prefix) => {
    const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isSymbolicLink()) {
        entries.push([rel, `symlink:${fs.readlinkSync(full)}`]);
      } else if (stat.isFile()) {
        const buf = fs.readFileSync(full);
        entries.push([rel, `${buf.length}:${sha256(buf)}`]);
      }
    }
  };
  walk(root, "");
  const digest = crypto.createHash("sha256");
  for (const [rel, value] of entries) digest.update(`${rel}\0${value}\0`);
  return { fileCount: entries.length, treeSha256: digest.digest("hex") };
}

function startStub() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const text = raw.toString("utf8");
      let body = null;
      let parseError = null;
      try {
        body = JSON.parse(text);
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
      const record = {
        receivedAtPerf: performance.now(),
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"] ?? null,
        bodyBytes: raw.length,
        bodyChars: text.length,
        body,
        parseError,
        respondedWithSse: false,
      };
      requests.push(record);

      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: { message: "offline stub only serves /v1/chat/completions" } }));
        return;
      }
      if (!body || parseError) {
        res.writeHead(400, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: { message: `invalid JSON request: ${parseError}` } }));
        return;
      }

      const id = `chatcmpl-offline-${requests.length}`;
      const created = Math.floor(Date.now() / 1000);
      const model = typeof body.model === "string" ? body.model : MODEL_ID;
      const sse = [
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "OK" },
              finish_reason: null,
            },
          ],
        })}`,
        "",
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      record.respondedWithSse = true;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "close",
      });
      res.end(sse);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        port: address.port,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function writeAgentConfig(agentDir, port) {
  fs.mkdirSync(agentDir, { recursive: true });
  writeJson(path.join(agentDir, "models.json"), {
    providers: {
      [PROVIDER]: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        apiKey: API_KEY,
        models: [
          {
            id: MODEL_ID,
            name: "Offline Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  });
  writeJson(path.join(agentDir, "settings.json"), {});
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : (part?.text ?? "")))
      .join("");
  }
  return "";
}

function sectionSizes(systemText) {
  const tags = ["tools", "rules", "docs", "project_context", "skills", "model", "cwd", "codemode"];
  const sections = {};
  for (const tag of tags) {
    const match = systemText.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`));
    if (match) {
      sections[tag] = { chars: match[0].length, bytes: Buffer.byteLength(match[0]) };
    }
  }
  return sections;
}

function analyzeRequest(request, fixtureDir) {
  const body = request.body;
  if (!body || typeof body !== "object") {
    return {
      method: request.method,
      url: request.url,
      contentType: request.contentType,
      requestBodyBytes: request.bodyBytes,
      parseError: request.parseError,
      parseable: false,
    };
  }
  const bodyJson = JSON.stringify(body);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const messageSummary = messages.map((message) => {
    const text = contentText(message.content);
    return {
      role: message.role,
      contentType: Array.isArray(message.content) ? "array" : typeof message.content,
      textChars: text.length,
      textBytes: Buffer.byteLength(text),
      approxTokensCharsOver4: Math.ceil(text.length / 4),
      sha256: sha256(text),
      preview: text.slice(0, 120),
    };
  });
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const toolsJson = JSON.stringify(tools);
  const systemText = messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => contentText(message.content))
    .join("");
  const userTexts = messages
    .filter((message) => message.role === "user")
    .map((message) => contentText(message.content));
  const injected = userTexts.filter((text) => text.startsWith("<context-delta "));
  const promptMessages = userTexts.filter((text) => !text.startsWith("<context-delta "));
  const agentMdPath = path.join(fixtureDir, "AGENTS.md");
  const agentMd = fs.existsSync(agentMdPath) ? fs.readFileSync(agentMdPath, "utf8") : "";
  const toolDetails = tools.map((tool) => {
    const json = JSON.stringify(tool);
    return {
      name: tool?.function?.name ?? tool?.name ?? "unknown",
      jsonChars: json.length,
      jsonBytes: Buffer.byteLength(json),
      approxTokensCharsOver4: Math.ceil(json.length / 4),
      descriptionChars: tool?.function?.description?.length ?? 0,
      parametersChars: JSON.stringify(tool?.function?.parameters ?? {}).length,
    };
  });
  const userChars = userTexts.reduce((sum, text) => sum + text.length, 0);
  const systemChars = systemText.length;
  const toolsChars = toolsJson.length;
  return {
    method: request.method,
    url: request.url,
    contentType: request.contentType,
    parseable: true,
    requestBodyBytes: request.bodyBytes,
    requestBodyChars: request.bodyChars,
    requestBodyJsonChars: bodyJson.length,
    requestBodySha256: sha256(bodyJson),
    approxTokensCharsOver4: Math.ceil(bodyJson.length / 4),
    approxTokensBasis: "ceil(request body JSON chars / 4); heuristic, not a tokenizer count",
    messageCount: messages.length,
    messages: messageSummary,
    systemPromptChars: systemChars,
    systemPromptBytes: Buffer.byteLength(systemText),
    systemPromptApproxTokensCharsOver4: Math.ceil(systemChars / 4),
    systemPromptSha256: sha256(systemText),
    systemSections: sectionSizes(systemText),
    userMessagesTextChars: userChars,
    userMessagesTextBytes: Buffer.byteLength(userTexts.join("")),
    injectedContextDeltaMessages: injected.length,
    injectedContextDeltaChars: injected.reduce((sum, text) => sum + text.length, 0),
    injectedContextDeltaBytes: Buffer.byteLength(injected.join("")),
    promptMessagesCount: promptMessages.length,
    promptMessagesChars: promptMessages.reduce((sum, text) => sum + text.length, 0),
    promptMessagesSha256: sha256(promptMessages.join("")),
    injectedContextDeltaSha256: injected.length ? sha256(injected.join("")) : null,
    toolsCount: tools.length,
    toolNames: toolDetails.map((tool) => tool.name),
    toolsJsonChars: toolsChars,
    toolsJsonBytes: Buffer.byteLength(toolsJson),
    toolsApproxTokensCharsOver4: Math.ceil(toolsChars / 4),
    toolsJsonSha256: sha256(toolsJson),
    toolDetails,
    agentMdBytes: Buffer.byteLength(agentMd),
    agentMdIncludedVerbatimInSystemPrompt: systemText.includes(agentMd),
    model: body.model,
    stream: body.stream,
    breakdownApproxTokensCharsOver4:
      Math.ceil(systemChars / 4) + Math.ceil(userChars / 4) + Math.ceil(toolsChars / 4),
  };
}

export function buildArmEnv({ homeDir, agentDir, arm = "harness", candidate = false }) {
  const env = {
    PATH: MINIMAL_PATH,
    HOME: homeDir,
    USER: "bench",
    LOGNAME: "bench",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    TMPDIR: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  };
  // Candidate compaction is opt-in and candidate/harness-only: never leak it to vanilla.
  if (arm === "candidate" || (candidate && arm !== "vanilla")) env.PI_HARNESS_ADAPTIVE = "1";
  return env;
}

function runArm({ arm, runIndex, fixtureDir, workRoot, port, requests, timeoutMs, piBinary, candidate = false }) {
  const config = armConfig(arm);
  const candidateArm = arm === "candidate" || (candidate && arm !== "vanilla");
  const runRoot = path.join(workRoot, "runs", `${arm}-${runIndex + 1}`);
  const homeDir = path.join(runRoot, "home");
  const agentDir = path.join(runRoot, "agent");
  const sessionDir = path.join(runRoot, "sessions");

  const setupStarted = performance.now();
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  writeAgentConfig(agentDir, port);
  const setupMs = round(performance.now() - setupStarted, 1);

  const args = [
    "--mode",
    "json",
    "--offline",
    "--approve",
    "--no-session",
    "--agent-dir",
    agentDir,
    "--session-dir",
    sessionDir,
    "--provider",
    PROVIDER,
    "--model",
    MODEL_ID,
    "--thinking",
    "off",
    ...config.flags,
    PROMPT,
  ];
  const displayArgs = [
    "--mode",
    "json",
    "--offline",
    "--approve",
    "--no-session",
    "--agent-dir",
    "<agent-dir>",
    "--session-dir",
    "<session-dir>",
    "--provider",
    PROVIDER,
    "--model",
    MODEL_ID,
    "--thinking",
    "off",
    ...config.flags,
    PROMPT,
  ];

  const env = buildArmEnv({
    homeDir,
    agentDir,
    arm: candidateArm ? "candidate" : arm,
    candidate: candidateArm,
  });
  const loadBefore = readHostLoad();
  const before = requests.length;
  const started = performance.now();

  return new Promise((resolve) => {
    const child = spawn(piBinary, args, {
      cwd: fixtureDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      spawnError = error instanceof Error ? error.message : String(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const ended = performance.now();
      const armRequests = requests.slice(before);
      const firstRequest = armRequests[0];
      const requestSlices = armRequests.map((request) => ({
        method: request.method,
        url: request.url,
        contentType: request.contentType,
        bodyBytes: request.bodyBytes,
        bodyChars: request.bodyChars,
        respondedWithSse: request.respondedWithSse,
        parseError: request.parseError,
        ...analyzeRequest(request, fixtureDir),
      }));
      const analysis = firstRequest ? requestSlices[0] : null;
      const stderr = Buffer.concat(err).toString("utf8");
      const runFailures = [];
      if (spawnError) runFailures.push(`spawn error: ${spawnError}`);
      if (timedOut) runFailures.push(`timed out after ${timeoutMs} ms`);
      if (code !== 0) runFailures.push(`exit code ${code}${signal ? ` signal ${signal}` : ""}`);
      if (armRequests.length !== 1) {
        runFailures.push(`expected exactly 1 stub request, received ${armRequests.length}`);
      }
      if (firstRequest && firstRequest.url !== "/v1/chat/completions") {
        runFailures.push(`unexpected request URL ${firstRequest.url}`);
      }
      if (firstRequest && !firstRequest.respondedWithSse) {
        runFailures.push(`stub did not respond with SSE: ${firstRequest.parseError ?? "unknown"}`);
      }
      if (analysis && analysis.parseable === false) {
        runFailures.push(`request body was not parseable JSON: ${analysis.parseError ?? "unknown"}`);
      }
      resolve({
        arm,
        run: runIndex + 1,
        guidance: config.guidance,
        config: { ...config.env },
        runnerFlags: [...config.flags],
        candidate: candidateArm,
        adaptiveCandidateEnv: candidateArm ? { PI_HARNESS_ADAPTIVE: "1" } : {},
        isolatedRelativeDir: `runs/${arm}-${runIndex + 1}`,
        args: displayArgs,
        setupMs,
        launchToFirstRequestMs: firstRequest ? round(firstRequest.receivedAtPerf - started, 1) : null,
        totalWallMs: round(ended - started, 1),
        exitCode: code,
        signal,
        timedOut,
        spawnError,
        stdoutBytes: Buffer.concat(out).length,
        stderr: stderr ? stderr.slice(0, 4000) : "",
        requestCount: armRequests.length,
        loadBefore,
        loadAfter: readHostLoad(),
        analysis,
        failures: runFailures,
      });
    });
  });
}

function summarizeArm(arm, runs) {
  const first = runs[0]?.analysis ?? null;
  if (!first) return { runCount: runs.length, analysis: null };
  return {
    runCount: runs.length,
    metrics: {
      requestBodyBytes: first.requestBodyBytes,
      requestBodyJsonChars: first.requestBodyJsonChars,
      requestBodySha256: first.requestBodySha256,
      systemPromptChars: first.systemPromptChars,
      systemPromptBytes: first.systemPromptBytes,
      systemPromptSha256: first.systemPromptSha256,
      toolsCount: first.toolsCount,
      toolsJsonBytes: first.toolsJsonBytes,
      toolsJsonChars: first.toolsJsonChars,
      toolsJsonSha256: first.toolsJsonSha256,
      userMessagesTextChars: first.userMessagesTextChars,
      injectedContextDeltaMessages: first.injectedContextDeltaMessages,
      injectedContextDeltaChars: first.injectedContextDeltaChars,
      approxTokensCharsOver4: first.approxTokensCharsOver4,
      breakdownApproxTokensCharsOver4: first.breakdownApproxTokensCharsOver4,
    },
    toolNames: first.toolNames,
    timing: {
      fixtureIndependentSetupMs: runs.map((run) => run.setupMs),
      launchToFirstRequestMs: runs.map((run) => run.launchToFirstRequestMs),
      totalWallMs: runs.map((run) => run.totalWallMs),
    },
  };
}

function checkRepeatStability(arm, runs) {
  // requestBodySha256 is intentionally not required to be stable: the harness
  // injects a fresh <context-delta delta-id="..."> each session while its size
  // and the system prompt/tool definitions remain identical.
  const fields = [
    ["requestBodyBytes", (run) => run.analysis?.requestBodyBytes],
    ["requestBodyJsonChars", (run) => run.analysis?.requestBodyJsonChars],
    ["systemPromptChars", (run) => run.analysis?.systemPromptChars],
    ["systemPromptBytes", (run) => run.analysis?.systemPromptBytes],
    ["systemPromptSha256", (run) => run.analysis?.systemPromptSha256],
    ["toolsCount", (run) => run.analysis?.toolsCount],
    ["toolsJsonBytes", (run) => run.analysis?.toolsJsonBytes],
    ["toolsJsonSha256", (run) => run.analysis?.toolsJsonSha256],
    ["injectedContextDeltaChars", (run) => run.analysis?.injectedContextDeltaChars],
    ["promptMessagesSha256", (run) => run.analysis?.promptMessagesSha256],
  ];
  const mismatches = [];
  const baseline = runs[0];
  for (const [field, getter] of fields) {
    const expected = baseline ? getter(baseline) : undefined;
    for (let i = 1; i < runs.length; i++) {
      const actual = getter(runs[i]);
      if (actual !== expected) {
        mismatches.push({
          field,
          run: i + 1,
          expected,
          actual,
        });
      }
    }
  }
  return {
    arm,
    runs: runs.length,
    stable: mismatches.length === 0,
    checkedFields: fields.map(([field]) => field),
    informationalRequestBodySha256: runs.map((run) => run.analysis?.requestBodySha256 ?? null),
    mismatches,
  };
}

function delta(vanilla, harness) {
  const base = vanilla?.metrics ?? {};
  const changed = harness?.metrics ?? {};
  const numericFields = [
    "requestBodyBytes",
    "requestBodyJsonChars",
    "systemPromptChars",
    "systemPromptBytes",
    "toolsCount",
    "toolsJsonBytes",
    "toolsJsonChars",
    "userMessagesTextChars",
    "injectedContextDeltaMessages",
    "injectedContextDeltaChars",
    "approxTokensCharsOver4",
    "breakdownApproxTokensCharsOver4",
  ];
  const out = {};
  for (const field of numericFields) {
    const a = base[field];
    const b = changed[field];
    if (typeof a === "number" && typeof b === "number") {
      out[field] = {
        vanilla: a,
        harness: b,
        delta: b - a,
        ratio: a === 0 ? null : round(b / a),
      };
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const commit = resolveCommit(args.ref);
  const piBinary = process.env.PI_BIN || "pi";

  let workRoot;
  if (args.workDir) {
    if (fs.existsSync(args.workDir)) {
      throw new Error(`--work-dir already exists (refusing to reuse or delete it): ${args.workDir}`);
    }
    workRoot = args.workDir;
    fs.mkdirSync(workRoot, { recursive: true });
  } else {
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bench-offline-"));
  }
  const fixtureDir = path.join(workRoot, "fixture");
  const metaHome = path.join(workRoot, "meta-home");
  fs.mkdirSync(metaHome, { recursive: true });

  let stub = null;
  try {
    const versionEnv = { PATH: MINIMAL_PATH, HOME: metaHome, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
    const versionRun = spawnSync(piBinary, ["--version"], { encoding: "utf8", env: versionEnv });
    const gitVersion = spawnSync("git", ["--version"], { encoding: "utf8", env: versionEnv }).stdout.trim();
    const hostBefore = readHostLoad();
    const fixtureExport = exportFixture(commit, fixtureDir);
    const fixtureTreeBefore = hashTree(fixtureDir);

    stub = await startStub();
    const armNames = selectedArms(args.candidate);
    const arms = {};
    const allFailures = [];
    for (const arm of armNames) {
      const runs = [];
      for (let runIndex = 0; runIndex < args.runs; runIndex++) {
        const fixtureBefore = hashTree(fixtureDir);
        const result = await runArm({
          arm,
          runIndex,
          fixtureDir,
          workRoot,
          port: stub.port,
          requests: stub.requests,
          timeoutMs: args.timeoutMs,
          piBinary,
          candidate: arm === "candidate",
        });
        const fixtureAfter = hashTree(fixtureDir);
        if (fixtureBefore.treeSha256 !== fixtureAfter.treeSha256) {
          result.failures.push("fixture contents changed during run");
          result.fixtureClean = false;
        } else {
          result.fixtureClean = true;
        }
        if (result.fixtureClean && fixtureAfter.treeSha256 !== fixtureTreeBefore.treeSha256) {
          result.failures.push("fixture differs from clean git archive export");
        }
        runs.push(result);
        for (const failure of result.failures) {
          allFailures.push(`${arm} run ${runIndex + 1}: ${failure}`);
        }
      }
      arms[arm] = { runs };
    }

    const fixtureTreeAfter = hashTree(fixtureDir);
    if (fixtureTreeAfter.treeSha256 !== fixtureTreeBefore.treeSha256) {
      allFailures.push("fixture tree changed across arms");
    }

    for (const arm of armNames) {
      const stability = checkRepeatStability(arm, arms[arm].runs);
      arms[arm].stability = stability;
      if (!stability.stable) {
        allFailures.push(`${arm} repeat stability failed: ${JSON.stringify(stability.mismatches)}`);
      }
      arms[arm].summary = summarizeArm(arm, arms[arm].runs);
      arms[arm].guidance = armConfig(arm).guidance;
      arms[arm].config = { ...armConfig(arm).env };
      arms[arm].runnerFlags = [...armConfig(arm).flags];
    }
    // Backwards-compatible harness alias for the current default warn arm.
    if (arms["current-warn"]) arms.harness = arms["current-warn"];
    const currentWarn = arms["current-warn"].summary;
    const vanillaSummary = arms.vanilla.summary;
    const candidateSummary = arms.candidate?.summary ?? null;
    const comparison = {
      vanilla: vanillaSummary,
      "current-warn": currentWarn,
      harness: currentWarn,
      ...(candidateSummary ? { candidate: candidateSummary } : {}),
      delta: delta(vanillaSummary, currentWarn),
      deltas: {
        "current-warn-vs-vanilla": delta(vanillaSummary, currentWarn),
        ...(candidateSummary
          ? {
              "candidate-vs-vanilla": delta(vanillaSummary, candidateSummary),
              "candidate-vs-current-warn": delta(currentWarn, candidateSummary),
            }
          : {}),
      },
    };
    const repeatStability = {};
    for (const arm of armNames) repeatStability[arm] = arms[arm].stability;
    if (arms["current-warn"]) repeatStability.harness = arms["current-warn"].stability;

    const result = {
      schema: "pi-bench-offline-paired/1",
      metadata: {
        tool: "tools/bench/offline-paired.mjs",
        startedAt,
        finishedAt: new Date().toISOString(),
        repoRoot: REPO_ROOT,
        ref: args.ref,
        commit,
        prompt: PROMPT,
        promptChars: PROMPT.length,
        promptSha256: sha256(PROMPT),
        provider: PROVIDER,
        model: MODEL_ID,
        versions: {
          pi: (versionRun.stdout || "").trim() || (versionRun.stderr || "").trim(),
          node: process.version,
          git: gitVersion,
          os: `${os.type()} ${os.release()} ${os.arch()}`,
        },
        host: {
          before: hostBefore,
          after: readHostLoad(),
        },
        workDir: workRoot,
        fixturePath: fixtureDir,
        invocation: process.argv.slice(1),
        isolation: {
          fixtureSource: `git archive ${commit} | tar -x -C ${fixtureDir}`,
          bindAddress: "127.0.0.1",
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          providerApi: "openai-completions",
          apiKey: "literal dummy key \"offline-placeholder\" (not a real credential)",
          isolatedPerArmRun: true,
          agentDir: "<run-root>/agent with models.json and settings.json only",
          sessionDir: "<run-root>/sessions with --no-session",
          home: "<run-root>/home with isolated HOME/XDG directories",
          envKeys: Object.keys(buildArmEnv({ homeDir: "<home>", agentDir: "<agent>" })).sort(),
          piOffline: "1",
          opts: "--mode json --offline --approve --no-session --thinking off",
          prompt: PROMPT,
          vanillaExtraFlags: ["--no-extensions", "--no-skills", "--no-mcp"],
          harnessExtraFlags: [],
          arms: armNames,
          armConfigs: Object.fromEntries(armNames.map((arm) => [arm, armConfig(arm)])),
          candidate: armNames.includes("candidate"),
          candidateEnv: armNames.includes("candidate") ? { PI_HARNESS_ADAPTIVE: "1" } : {},
          candidateScope: armNames.includes("candidate")
            ? "candidate arm only; vanilla and current-warn arms remain unmodified (minimal isolated env, host env is not inherited)"
            : "none (candidate arm not requested; pass --candidate for the three-arm run)",
        },
        fixtureExport: {
          ...fixtureExport,
          cleanVerifiedTreeSha256: fixtureTreeAfter.treeSha256,
          fixtureClean: fixtureTreeAfter.treeSha256 === fixtureTreeBefore.treeSha256,
        },
      },
      arms,
      comparison,
      repeatStability,
      failures: allFailures,
      limitations: [
        "Token estimates use ceil(chars / 4); they are heuristics, not tokenizer counts or real model usage.",
        "The localhost openai-completions request shape may differ from real providers; model/provider strings, cwd and fixture path length are baked into request bytes.",
        "Only the initial request is measured: no tool-result turns, task acceptance, wall time, or cost per change.",
        "Setup timing fields are separated into fixture export, per-run directory/config setup (setupMs), Pi launch-to-first-request (launchToFirstRequestMs), and total wall time (totalWallMs). Timing is wall-clock under recorded concurrent host load and is not a fixed overhead guarantee; request sizes and hashes are the deterministic comparison.",
        "The harness arm runs with isolated default config: no host packages/settings, no MCP/Jira credentials, no orchestration config, and rtk disabled unless present in PATH.",
        "The harness injects a fresh <context-delta delta-id=...> per session, so requestBodySha256 varies between harness runs while request size, system prompt hash, tool JSON hash and prompt message hash stay identical; repeatStability checks the deterministic fields only.",
        "This is a fixed-prompt baseline observation only; representative task acceptance and live model runs are pending wave1-09 explicit live spend authorization. No efficiency or acceptance claim is made from this artifact.",
      ],
    };

    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (args.out) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, json);
      console.log(
        `wrote ${args.out} (vanilla ${result.comparison.vanilla.metrics?.requestBodyBytes ?? "n/a"} B, harness ${result.comparison.harness.metrics?.requestBodyBytes ?? "n/a"} B, failures ${allFailures.length})`,
      );
      if (allFailures.length > 0) {
        for (const failure of allFailures) console.error(`FAIL: ${failure}`);
      }
    } else {
      process.stdout.write(json);
      if (allFailures.length > 0) {
        for (const failure of allFailures) console.error(`FAIL: ${failure}`);
      }
    }
    if (allFailures.length > 0) process.exitCode = 1;
  } finally {
    if (stub) await stub.close();
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exitCode = 1;
  });
}
