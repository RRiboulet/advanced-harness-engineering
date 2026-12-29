import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import {
	DEFAULT_USER_ONLY_SKILLS,
	POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
	buildCapabilityPromptTitle,
	createPolicySession,
	detectHostIntegrityViolation,
	detectLockedSkillAccess,
	detectRequiredCapabilities,
	discoverUserOnlySkills,
	parseUserSkillSlashCommand,
} from "../../orchestrator/policy.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";

const LEGACY_SKILL_UNLOCK_ENTRY_TYPE = "orchestrator-policy-skill-unlock";
import { withEnv } from "./helpers.ts";

async function withIsolatedPolicyEnv<T>(
	envOverrides: Record<string, string | undefined>,
	fn: (cwd: string) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), "orchestrator-policy-"));
	try {
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(root, ".test-agent-dir"),
				PI_ALLOW_CAPABILITIES: undefined,
				...envOverrides,
			},
			() => fn(root),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function startParentHost(
	cwd: string,
	options: {
		hasUI?: boolean;
		trusted?: boolean;
		branch?: Record<string, unknown>[];
		selectHandler?: (title: string, choices: string[], opts?: unknown) => Promise<string | undefined>;
	} = {},
): Promise<FakeHost> {
	const branch = options.branch ?? [];
	const host = createFakeHost({
		sessionId: "policy-test",
		cwd,
		hasUI: options.hasUI ?? false,
		trusted: options.trusted ?? true,
		branch,
	});
	if (options.selectHandler) {
		(host.ctx.ui as unknown as { select: typeof options.selectHandler }).select = options.selectHandler;
	}
	const origAppend = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		origAppend(customType, data);
		branch.push({ type: "custom", id: `e-${branch.length}`, customType, data });
	};
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	// Bypass delegation-runtime's read-only bash restriction so these tests isolate policy.ts behavior.
	await host.fire("before_agent_start", { prompt: "!direct run policy test" });
	return host;
}

// --- Pure policy classifiers ------------------------------------------------

test("policy: discoverUserOnlySkills includes defaults and reads disable-model-invocation: true from cwd", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		await mkdir(path.join(cwd, "skills", "custom-locked"), { recursive: true });
		await writeFile(
			path.join(cwd, "skills", "custom-locked", "SKILL.md"),
			"---\nname: custom-locked\ndisable-model-invocation: true\n---\n# Custom\n",
		);
		await mkdir(path.join(cwd, "skills", "open-skill"), { recursive: true });
		await writeFile(
			path.join(cwd, "skills", "open-skill", "SKILL.md"),
			"---\nname: open-skill\n---\n# Open\n",
		);

		const skills = discoverUserOnlySkills(cwd);
		for (const def of DEFAULT_USER_ONLY_SKILLS) {
			assert.equal(skills.has(def), true, `expected default user-only skill ${def}`);
		}
		assert.equal(skills.has("custom-locked"), true);
		assert.equal(skills.has("open-skill"), false);
	});
});

test("policy: parseUserSkillSlashCommand matches /<name> and /skill:<name> only at command start", () => {
	assert.equal(parseUserSkillSlashCommand("/to-spec"), "to-spec");
	assert.equal(parseUserSkillSlashCommand("  /skill:implement fix bug  "), "implement");
	assert.equal(parseUserSkillSlashCommand("/verify-app --strict"), "verify-app");
	assert.equal(parseUserSkillSlashCommand("please run /to-spec"), null);
	assert.equal(parseUserSkillSlashCommand("/unknown-cmd"), "unknown-cmd");
	assert.equal(parseUserSkillSlashCommand("hello world"), null);
});

test("policy: detectHostIntegrityViolation catches world-writable sockets and root wipes with remediation hints", () => {
	for (const cmd of [
		"chmod 666 /var/run/docker.sock",
		"sudo -n chmod 666 /var/run/docker.sock",
		"chmod 777 /run/docker.sock",
		"chmod o+w /var/run/docker.sock",
		"chmod a+rw /dev/kvm",
	]) {
		const hit = detectHostIntegrityViolation(cmd);
		assert.ok(hit, `expected host-integrity violation for: ${cmd}`);
		assert.match(hit.reason, /sg docker -c/i);
	}

	for (const cmd of ["rm -rf /", "rm -rf /*", "rm -fr /etc", "rm -rf --no-preserve-root /"]) {
		const hit = detectHostIntegrityViolation(cmd);
		assert.ok(hit, `expected destructive root violation for: ${cmd}`);
	}

	for (const safe of [
		"chmod 644 src/app.ts",
		"chmod +x scripts/deploy.sh",
		"rm -rf ./dist",
		"rm -rf /tmp/test-dir",
	]) {
		assert.equal(detectHostIntegrityViolation(safe), null, `expected safe command: ${safe}`);
	}
});

test("policy: detectRequiredCapabilities classifies git:push, gh:write, env:deploy, system:sudo and spares read-only commands", () => {
	assert.deepEqual(detectRequiredCapabilities("git push origin dev"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("git -C /tmp/repo push --force-with-lease"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("git status --short"), []);
	assert.deepEqual(detectRequiredCapabilities("git diff HEAD~1"), []);

	assert.deepEqual(detectRequiredCapabilities("gh pr create --fill"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh pr merge 42 --squash"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh release create v1.2.0"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh issue close 9"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r/issues -X POST -f title=x"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r/issues/1 --method=DELETE"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh pr view 42"), []);
	assert.deepEqual(detectRequiredCapabilities("gh pr list"), []);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r/pulls"), []);
	assert.deepEqual(detectRequiredCapabilities("gh auth status"), []);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r -XGET"), []);
	for (const command of [
		"gh secret set FOO --body bar",
		"gh variable set FOO --body bar",
		"gh cache delete --all",
		"gh pr checkout 5",
		"gh release download v1.0.0",
		"gh workflow run ci.yml",
		"gh repo clone owner/repo /tmp/repo",
		"gh api repos/o/r -XPOST",
	]) {
		assert.deepEqual(detectRequiredCapabilities(command), ["gh:write"], command);
	}

	assert.deepEqual(detectRequiredCapabilities("terraform apply -auto-approve"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("cdk deploy --all"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("./deploy-dev.sh"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("bash ./deploy.sh --env=dev"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("kubectl apply -f k8s/"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("helm upgrade my-app ./chart"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("terraform plan"), []);
	assert.deepEqual(detectRequiredCapabilities("kubectl get pods"), []);
	assert.deepEqual(detectRequiredCapabilities("helm list"), []);

	assert.deepEqual(detectRequiredCapabilities("sudo apt-get update"), ["system:sudo"]);
	assert.deepEqual(detectRequiredCapabilities("sudo ./deploy.sh"), ["system:sudo", "env:deploy"]);
});

test("policy: rtk wrapper chains cannot hide git:push or sudo and keep reads unclassified", () => {
	assert.deepEqual(detectRequiredCapabilities("rtk -- git push"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("rtk -q git push"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("rtk sudo git push"), ["system:sudo", "git:push"]);
	assert.deepEqual(detectRequiredCapabilities("rtk env git push"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("rtk rtk git push"), ["git:push"]);

	assert.deepEqual(detectRequiredCapabilities("rtk git status"), []);
	assert.deepEqual(detectRequiredCapabilities("rtk -- ls -la"), []);
	assert.deepEqual(detectRequiredCapabilities("rtk -q git diff"), []);
});

// --- R6 / AC6: Runtime lock on disable-model-invocation: true skills --------

test("R6/AC6: blocks direct and nested codemode reads/searches until explicit user workflow activation", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const host = await startParentHost(cwd, { hasUI: true });
		host.ctx.ui.confirm = async () => true;

		// Direct read of locked skill is blocked
		const directRead = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/to-spec/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(directRead?.block, true);
		assert.match(directRead?.reason ?? "", /\/skill:to-spec/);

		// Nested codemode grep/find/bash targeting locked skill are blocked
		const nestedGrep = (await host.fire("tool_call", {
			toolName: "grep",
			parentToolCallId: "cm-1",
			input: { pattern: "Objective", path: "skills/implement" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(nestedGrep?.block, true);
		assert.match(nestedGrep?.reason ?? "", /\/skill:implement/);

		const nestedBash = (await host.fire("tool_call", {
			toolName: "bash",
			parentToolCallId: "cm-1",
			input: { command: "cat skills/handoff/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(nestedBash?.block, true);
		assert.match(nestedBash?.reason ?? "", /\/skill:handoff/);

		// Non-locked skill and grep for skill name in src/ are NOT blocked
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/tdd/SKILL.md" } }),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", { toolName: "grep", input: { pattern: "to-spec", path: "src" } }),
			undefined,
		);

		// Extension-sourced input is handled and must NOT unlock or reach skill expansion.
		const agentInput = await host.fire("input", { text: "/to-spec", source: "extension" });
		assert.deepEqual(agentInput, { action: "handled" });
		const stillBlocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/to-spec/SKILL.md" },
		})) as { block?: boolean } | undefined;
		assert.equal(stillBlocked?.block, true);

		// Explicit user input activates one workflow and persists its exact scope.
		await host.fire("input", { text: "/skill:to-spec build feature X", source: "interactive" });
		const activation = host.appended.find((entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE);
		assert.ok(activation, "expected workflow activation entry appended to branch");
		const data = activation.data as Record<string, unknown>;
		assert.equal(data.skillId, "to-spec");
		assert.equal(data.state, "active");
		assert.equal(data.activatedBy, "user");
		assert.match(String(data.workflowId), /^workflow:/);
		assert.equal(host.appended.some((entry) => entry.customType === LEGACY_SKILL_UNLOCK_ENTRY_TYPE), false);
		assert.equal(
			await host.fire("tool_call", {
				toolName: "read",
				parentToolCallId: "cm-2",
				input: { path: "skills/to-spec/SKILL.md" },
			}),
			undefined,
		);
	});
});

test("R6/AC6: workflow state relocks on reconstruction and legacy history requires explicit resumption", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startParentHost(cwd, { branch, hasUI: true });
		host.ctx.ui.confirm = async () => true;

		await host.fire("input", { text: "/implement", source: "interactive" });
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/implement/SKILL.md" } }),
			undefined,
		);

		// Simulate switching to a different branch without the unlock entry
		branch.length = 0;
		await host.fire("session_tree", {});
		const relocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/implement/SKILL.md" },
		})) as { block?: boolean } | undefined;
		assert.equal(relocked?.block, true);

		// Legacy unlocks remain visible history but provide no authority on restart.
		branch.push({
			type: "custom",
			id: "u-1",
			customType: LEGACY_SKILL_UNLOCK_ENTRY_TYPE,
			data: { skill: "implement", at: Date.now() },
		});
		await host.fire("session_start", {});
		const legacyBlocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/implement/SKILL.md" },
		})) as { block?: boolean } | undefined;
		assert.equal(legacyBlocked?.block, true);
		assert.equal(branch.some((entry) => entry.id === "u-1"), true, "legacy audit history was erased");

		// Explicit user invocation creates a fresh workflow after the upgrade.
		await host.fire("input", { text: "/implement explicit-reactivation", source: "interactive" });
		const activation = host.appended.findLast(
			(entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
		);
		const workflowId = String((activation?.data as Record<string, unknown>).workflowId);
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/implement/SKILL.md" } }),
			undefined,
		);

		// Even new active history grants nothing after a restart until the user resumes it.
		await host.fire("session_start", {});
		const restartedBlocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/implement/SKILL.md" },
		})) as { block?: boolean } | undefined;
		assert.equal(restartedBlocked?.block, true);
		const resumed = await host.fire("input", {
			text: `/skill-workflow resume implement ${workflowId}`,
			source: "interactive",
		});
		assert.deepEqual(resumed, { action: "handled" });
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/implement/SKILL.md" } }),
			undefined,
		);
	});
});

// --- R7 / AC7: Hard-blocked host-integrity invariants -----------------------

test("R7/AC7: hard-blocks world-writable socket chmod despite UI, PI_ALLOW_CAPABILITIES=*, and orchestrator_override", async () => {
	await withIsolatedPolicyEnv({ PI_ALLOW_CAPABILITIES: "*" }, async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, block: { loops: true } }),
		);

		let selectCalls = 0;
		const host = await startParentHost(cwd, {
			hasUI: true,
			selectHandler: async () => {
				selectCalls += 1;
				return "Allow for session";
			},
		});

		const blocked = (await host.fire("tool_call", {
			toolName: "bash",
			parentToolCallId: "cm-host",
			input: { command: "sudo -n chmod 666 /var/run/docker.sock" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /sg docker -c/);
		assert.equal(selectCalls, 0, "hard-blocked invariant must not prompt UI");

		// An explicit user soft-workflow override is not authority over
		// host-integrity or central authorization decisions.
		await host.fire("input", { text: "/gate override deliberate host diagnostic", source: "interactive" });
		const overrideBlocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "chmod 666 /var/run/docker.sock" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(overrideBlocked?.block, true, "override must not permit the invariant once");
		assert.match(overrideBlocked?.reason ?? "", /hard-denied/);

		// Replaying the same protected operation is blocked again.
		const blockedAgain = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "chmod 666 /var/run/docker.sock" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAgain?.block, true);
		assert.equal(selectCalls, 0, "hard-blocked invariant must never prompt UI");
	});
});

// --- R8, R10 / AC8, AC10: Deterministic UI capability grants ----------------

test("R8/AC8: interactive UI prompts Allow once / Allow for session / Deny and never infers consent from chat text", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const prompts: { title: string; choices: string[]; opts: unknown }[] = [];
		const queuedAnswers = ["Deny", "Allow once", "Allow for session"];

		const host = await startParentHost(cwd, {
			hasUI: true,
			selectHandler: async (title, choices, opts) => {
				prompts.push({ title, choices, opts });
				return queuedAnswers.shift();
			},
		});

		// Chat text saying "go ahead and git push" must NOT grant consent
		await host.fire("before_agent_start", { prompt: "Yes, please git push and deploy to prod!" });
		await host.fire("input", { text: "Yes, please git push!", source: "interactive" });

		// 1. Deny -> blocked
		const denied = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git push origin feat" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(denied?.block, true);
		assert.match(denied?.reason ?? "", /git:push/);
		assert.equal(prompts.length, 1);
		assert.deepEqual(prompts[0].choices, ["Allow once", "Allow for session", "Deny"]);
		assert.deepEqual(prompts[0].opts, { blockedKind: "permission" });

		// 2. Allow once -> allowed, but next call still prompts
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "cm-push",
				input: { command: "git push origin feat" },
			}),
			undefined,
		);
		assert.equal(prompts.length, 2);

		// 3. Allow for session -> allowed, and subsequent call does NOT prompt
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git push origin feat" },
			}),
			undefined,
		);
		assert.equal(prompts.length, 3);
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git push origin feat" },
			}),
			undefined,
		);
		assert.equal(prompts.length, 3, "session grant must not re-prompt");
	});
});

test("R10/AC10: env:deploy UI prompt surfaces the 4-item read-only pre-flight checklist context", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		let seenTitle = "";
		const host = await startParentHost(cwd, {
			hasUI: true,
			selectHandler: async (title) => {
				seenTitle = title;
				return "Allow once";
			},
		});

		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "terraform apply -auto-approve" },
			}),
			undefined,
		);
		assert.match(seenTitle, /env:deploy/);
		assert.match(seenTitle, /terraform apply -auto-approve/);
		assert.match(seenTitle, /executable mode|interpreter/i);
		assert.match(seenTitle, /env vars|environment variables/i);
		assert.match(seenTitle, /proxy|network/i);
		assert.match(seenTitle, /digest|:latest/i);
	});
});

test("R8/AC8: headless (!ctx.hasUI) fails closed and ignores exact or wildcard PI_ALLOW_CAPABILITIES entries", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const host = await startParentHost(cwd, { hasUI: false });

		for (const [cap, cmd] of [
			["git:push", "git push origin dev"],
			["gh:write", "gh pr create --fill"],
			["env:deploy", "./deploy.sh"],
			["system:sudo", "sudo id"],
		] as const) {
			const res = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command: cmd },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true, `expected ${cap} to fail closed in headless mode`);
			assert.match(res?.reason ?? "", new RegExp(cap));
		}

		// Read-only commands remain unblocked
		for (const ro of ["git status", "gh pr view 1", "terraform plan", "kubectl get pods"]) {
			assert.equal(await host.fire("tool_call", { toolName: "bash", input: { command: ro } }), undefined);
		}
	});

	for (const legacyEntries of ["git:push, env:deploy", "*"]) {
		await withIsolatedPolicyEnv({ PI_ALLOW_CAPABILITIES: legacyEntries }, async (cwd) => {
			const host = await startParentHost(cwd, { hasUI: false });
			for (const [cap, cmd] of [
				["git:push", "git push origin dev"],
				["gh:write", "gh pr merge 1"],
				["env:deploy", "./deploy.sh"],
				["system:sudo", "sudo id"],
			] as const) {
				const blocked = (await host.fire("tool_call", {
					toolName: "bash",
					input: { command: cmd },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(blocked?.block, true, `${cap} must ignore legacy entries ${legacyEntries}`);
				assert.match(blocked?.reason ?? "", new RegExp(cap));
				assert.match(blocked?.reason ?? "", /no ambient environment grant|approval-required/i);
			}
		});
	}
});

// --- Adversarial regression tests for security & policy review findings ----

test("R8 adversarial: quote-aware tokenizer, wrappers, full paths, recursive shell -c, and pre-subcommand flags", () => {
	// 1. Quoted env assignments
	assert.deepEqual(
		detectRequiredCapabilities('GIT_SSH_COMMAND="ssh -i ~/.ssh/key" git push origin main'),
		["git:push"],
	);
	assert.deepEqual(
		detectRequiredCapabilities('TF_VAR_msg="hello world" terraform apply -auto-approve'),
		["env:deploy"],
	);

	// 2. Subshell parens, full paths, env/command/nohup/exec, sudo arg-taking flags
	assert.deepEqual(
		detectRequiredCapabilities("sudo -u root -D /tmp /usr/bin/git push origin main"),
		["system:sudo", "git:push"],
	);
	assert.deepEqual(
		detectRequiredCapabilities('env -i FOO="a b" /usr/bin/terraform apply'),
		["env:deploy"],
	);
	assert.deepEqual(
		detectRequiredCapabilities("(command -p /usr/bin/git push)"),
		["git:push"],
	);
	assert.deepEqual(
		detectRequiredCapabilities("nohup exec /usr/bin/kubectl -n prod apply -f x.yaml"),
		["env:deploy"],
	);

	// 3. Recursive shell wrappers for R8 capabilities AND R7 host-integrity
	assert.deepEqual(detectRequiredCapabilities('sh -c "git push origin main"'), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("bash -lc 'terraform apply'"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities('zsh -c "sudo id"'), ["system:sudo"]);
	assert.deepEqual(detectRequiredCapabilities("bash -e ./deploy.sh"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities('bash "./deploy.sh"'), ["env:deploy"]);
	assert.equal(detectHostIntegrityViolation('sh -c "rm -rf /"')?.kind, "destructive-root");
	assert.equal(detectHostIntegrityViolation('bash -lc "chmod 777 /var/run/docker.sock"')?.kind, "socket-chmod");

	// 3b. Single & background operator and env -S / --split-string
	assert.deepEqual(detectRequiredCapabilities("true & git push"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("true & sudo id"), ["system:sudo"]);
	assert.deepEqual(detectRequiredCapabilities("echo hi 2>&1"), []);
	assert.deepEqual(detectRequiredCapabilities("echo hi &>/dev/null"), []);
	assert.deepEqual(detectRequiredCapabilities('env -S "git push"'), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities('env --split-string="git push"'), ["git:push"]);
	assert.equal(detectHostIntegrityViolation("true & rm -rf /")?.kind, "destructive-root");
	assert.equal(detectHostIntegrityViolation("true & chmod 777 /var/run/docker.sock")?.kind, "socket-chmod");
	assert.equal(detectHostIntegrityViolation("echo hi 2>&1"), null);
	assert.equal(detectHostIntegrityViolation("echo hi &>/dev/null"), null);
	assert.equal(detectHostIntegrityViolation('env -S "rm -rf /"')?.kind, "destructive-root");
	assert.equal(detectHostIntegrityViolation('env -S "chmod 777 /var/run/docker.sock"')?.kind, "socket-chmod");

	// 4. Pre-subcommand flags for git, gh, terraform/kubectl/helm/cdk/sam/sls
	assert.deepEqual(detectRequiredCapabilities("git --config-env=k=v push origin dev"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities("git --config-env k=v push origin dev"), ["git:push"]);
	assert.deepEqual(detectRequiredCapabilities('git -c "k=v with spaces" push origin dev'), ["git:push"]);

	assert.deepEqual(detectRequiredCapabilities("gh -R owner/repo pr merge 1"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh --repo owner/repo issue close 2"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r -f title=hi"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r -F body=@f"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r --raw-field a=b"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r --field a=b"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r --input body.json"), ["gh:write"]);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r -X GET -f q=1"), []);
	assert.deepEqual(detectRequiredCapabilities("gh api repos/o/r --method GET --field q=1"), []);

	assert.deepEqual(detectRequiredCapabilities("terraform -chdir=infra apply"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("kubectl -n prod apply -f x.yaml"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("helm -n prod upgrade app ./chart"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("cdk --app ./app deploy"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("sam deploy --guided"), ["env:deploy"]);
	assert.deepEqual(detectRequiredCapabilities("sls -s prod deploy"), ["env:deploy"]);
});

test("R7 adversarial: host-integrity path normalization and hardened chmod modes", () => {
	// Normalized rm targets (including cwdHint resolution)
	for (const cmd of [
		"rm -rf //",
		"rm -rf /./",
		"rm -rf /etc/..",
		"rm -rf /var/tmp/../../",
		"cd / && rm -rf etc",
		"cd / && rm -rf .",
		"cd /etc && rm -rf .",
	]) {
		assert.equal(detectHostIntegrityViolation(cmd)?.kind, "destructive-root", `expected block for: ${cmd}`);
	}

	// Normalized socket/runtime chmod targets (including cd /var/run && chmod 777 . and flags before mode)
	for (const cmd of [
		"cd /var/run && chmod 777 .",
		"chmod -R 777 /var/run/docker.sock",
		"chmod -v a+rwx /var/run/docker.sock",
		"chmod 777 //var//run/docker.sock",
		"chmod 777 /var/./run/docker.sock",
		"chmod 777 /var/tmp/../run/docker.sock",
		'chmod "00777" /var/run/docker.sock',
		"chmod 1777 /var/run/docker.sock",
		"chmod 2777 /var/run/docker.sock",
		"chmod 0666 /var/run/docker.sock",
		"chmod +rw /var/run/docker.sock",
		"chmod +rwx /var/run/docker.sock",
		"chmod =rw /var/run/docker.sock",
		"chmod a+rwX /var/run/docker.sock",
		"chmod o+wX /var/run/docker.sock",
		"chmod --reference=/tmp/world /var/run/docker.sock",
	]) {
		assert.equal(detectHostIntegrityViolation(cmd)?.kind, "socket-chmod", `expected socket-chmod for: ${cmd}`);
	}
});

test("R6 adversarial: locked skill path normalization, grep/find globs, skills root, and bash traversal", () => {
	const locked = new Set<string>(DEFAULT_USER_ONLY_SKILLS);
	const unlocked = new Set<string>();

	// Normalized paths
	assert.equal(detectLockedSkillAccess("read", { path: "skills/./to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("read", { path: "skills/commit/../to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("read", { path: "skills\\commit\\..\\to-spec\\SKILL.md" }, locked, unlocked), "to-spec");

	// grep/find glob/pattern without path or with path: "."
	assert.equal(detectLockedSkillAccess("grep", { glob: "skills/to-spec/**", pattern: "foo" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("grep", { path: ".", glob: "skills/to-spec/**", pattern: "foo" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("find", { pattern: "skills/to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("find", { path: ".", pattern: "skills/to-spec/*" }, locked, unlocked), "to-spec");

	// Targeting parent skills/ dir directly exposes locked skills unless scoped to an unlocked subpath
	assert.ok(detectLockedSkillAccess("ls", { path: "skills" }, locked, unlocked));
	assert.ok(detectLockedSkillAccess("find", { path: "./skills" }, locked, unlocked));
	assert.ok(detectLockedSkillAccess("grep", { path: "skills", pattern: "foo" }, locked, unlocked));
	// Safe unlocked single-skill subpath remains allowed
	assert.equal(detectLockedSkillAccess("read", { path: "skills/commit/SKILL.md" }, locked, unlocked), null);
	assert.equal(detectLockedSkillAccess("grep", { path: "skills/commit", pattern: "foo" }, locked, unlocked), null);
	assert.equal(detectLockedSkillAccess("find", { path: "skills", pattern: "tdd/**" }, locked, unlocked), null);
	assert.equal(detectLockedSkillAccess("find", { path: "skills", pattern: "to-spec/**" }, locked, unlocked), "to-spec");

	// Bash traversal & wildcards
	assert.equal(detectLockedSkillAccess("bash", { command: "cat skills/./to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("bash", { command: "cat skills/commit/../to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("bash", { command: "cd skills && cat to-spec/SKILL.md" }, locked, unlocked), "to-spec");
	assert.equal(detectLockedSkillAccess("bash", { command: "cat skills/to-sp*c/SKILL.md" }, locked, unlocked), "to-spec");

	// Bash attached shell redirection (Ticket 04)
	const arenaLocked = new Set<string>([...locked, "arena"]);
	assert.equal(detectLockedSkillAccess("bash", { command: "cat <skills/arena/SKILL.md" }, arenaLocked, unlocked), "arena");
	assert.equal(detectLockedSkillAccess("bash", { command: "cat <./skills/arena/SKILL.md" }, arenaLocked, unlocked), "arena");
	assert.equal(detectLockedSkillAccess("bash", { command: "head <skills/arena/SKILL.md" }, arenaLocked, unlocked), "arena");
	assert.equal(detectLockedSkillAccess("bash", { command: "cat<skills/arena/SKILL.md" }, arenaLocked, unlocked), "arena");

	// Repo-root grep/find glob scans targeting SKILL.md (Ticket 04)
	assert.ok(detectLockedSkillAccess("grep", { path: ".", pattern: "best-of", glob: "**/SKILL.md" }, arenaLocked, unlocked));
	assert.ok(detectLockedSkillAccess("find", { path: ".", pattern: "**/SKILL.md" }, arenaLocked, unlocked));
	// Normal grep/find from root for code files must remain allowed (including filenames containing locked skill names)
	assert.equal(detectLockedSkillAccess("grep", { path: ".", glob: "*.ts", pattern: "foo" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("find", { path: ".", pattern: "*.ts" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("find", { path: ".", pattern: "*handoff*.ts" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("grep", { path: ".", pattern: "foo", glob: "*implement*.ts" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("grep", { path: ".", pattern: "foo" }, arenaLocked, unlocked), null);

	// Round-2 bypasses (Ticket 03): brace expansion, git ref:path, **/SKILL.*, **/<skill>/**, glob pattern, relative parent cwd
	assert.equal(
		detectLockedSkillAccess("grep", { path: ".", pattern: "best-of", glob: "skills/{commit,arena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("grep", { path: "skills", pattern: "best-of", glob: "{commit,arena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "cat skills/{commit,arena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "git show HEAD:skills/arena/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("grep", { path: ".", pattern: "best-of", glob: "**/arena/**" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("find", { path: ".", pattern: "**/arena/*" }, arenaLocked, unlocked),
		"arena",
	);
	assert.ok(
		detectLockedSkillAccess("grep", { path: ".", pattern: "best-of", glob: "**/SKILL.*" }, arenaLocked, unlocked),
	);
	assert.ok(
		detectLockedSkillAccess("glob", { path: ".", pattern: "**/SKILL.md" }, arenaLocked, unlocked),
	);
	assert.ok(
		detectLockedSkillAccess(
			"grep",
			{ path: "../repo-dir", pattern: "best-of", glob: "**/SKILL.md" },
			arenaLocked,
			unlocked,
			"/home/example/work/repo-dir",
		),
	);
	// Empty-first-branch / empty-option brace expansions and fail-closed >128 brace cap
	assert.equal(
		detectLockedSkillAccess("bash", { command: "cat skills/{,arena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "cat skills/ar{,ena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "git show HEAD:skills/{,arena}/SKILL.md" }, arenaLocked, unlocked),
		"arena",
	);
	const dummyOptions = Array.from({ length: 150 }, (_, i) => `d${i}`).join(",");
	assert.equal(
		detectLockedSkillAccess("bash", { command: `cat skills/{${dummyOptions},arena}/SKILL.md` }, arenaLocked, unlocked),
		"arena",
	);
	assert.ok(
		detectLockedSkillAccess("bash", { command: `cat skills/{${dummyOptions}}/SKILL.md` }, arenaLocked, unlocked),
	);

	// Normal code searches must still remain allowed
	assert.equal(detectLockedSkillAccess("glob", { path: ".", pattern: "*.ts" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("glob", { path: ".", pattern: "*handoff*.ts" }, arenaLocked, unlocked), null);
	assert.equal(detectLockedSkillAccess("grep", { path: "../repo-dir", pattern: "foo", glob: "*implement*.ts" }, arenaLocked, unlocked, "/home/example/work/repo-dir"), null);
});

test("wave2-09: detectLockedSkillAccess unfolds quoted eval without widening default listings", () => {
	const locked = new Set<string>([...DEFAULT_USER_ONLY_SKILLS, "arena"]);
	const unlocked = new Set<string>();

	assert.equal(
		detectLockedSkillAccess("bash", { command: "eval 'cat skills/arena/SKILL.md'" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "eval \"cat skills/arena/SKILL.md\"" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "eval \"eval 'cat skills/arena/SKILL.md'\"" }, locked, unlocked),
		"arena",
	);
	assert.equal(detectLockedSkillAccess("bash", { command: "eval 'echo hello'" }, locked, unlocked), null);
	assert.equal(detectLockedSkillAccess("bash", { command: "eval 'ls src'" }, locked, unlocked), null);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "find . -path 'skills/*'" }, locked, unlocked),
		"arena",
	);
});

test("wave2-09: detectLockedSkillAccess fails closed on quoted trap/alias bodies and ANSI-C eval", () => {
	const locked = new Set<string>([...DEFAULT_USER_ONLY_SKILLS, "arena"]);
	const unlocked = new Set<string>();

	assert.equal(
		detectLockedSkillAccess("bash", { command: "trap 'cat skills/arena/SKILL.md' EXIT; echo hi" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "trap \"cat skills/arena/SKILL.md\" EXIT" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "trap -- 'cat skills/arena/SKILL.md' EXIT" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "alias c='cat skills/arena/SKILL.md'; c" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "alias c='cat skills/to-spec/SKILL.md'" }, locked, unlocked),
		"to-spec",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "trap 'cat skills' EXIT" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "eval $'cat skills/arena/SKILL.md'" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: String.raw`eval $'cat\x20skills/arena/SKILL.md'` }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: String.raw`eval $'cat skills\x2farena\x2fSKILL.md'` }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: String.raw`eval $'cat \x73kills/arena/SKILL.md'` }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: String.raw`eval $'cat skills\x2fto-spec\x2fSKILL.md'` }, locked, unlocked),
		"to-spec",
	);

	for (const command of [
		"trap 'echo hi' EXIT; echo hi",
		"alias ll='ls -la'; ll",
		"trap 'ls src' EXIT",
		"alias c='cat README.md'; c",
		"eval $'echo hello'",
		"eval $'ls src'",
		"eval $'cat skill.ts'",
		"eval $'cat /tmp/arena/notes.txt'",
		"echo $'cat skills/arena/SKILL.md'",
	]) {
		assert.equal(
			detectLockedSkillAccess("bash", { command }, locked, unlocked),
			null,
			`expected unrelated deferred command to remain allowed: ${command}`,
		);
	}
});

test("wave2-09: opt-in broad skill discovery avoids false positives while preserving locks and roots", async () => {
	const locked = new Set<string>([...DEFAULT_USER_ONLY_SKILLS, "arena"]);
	const unlocked = new Set<string>();

	// Default behavior stays unchanged until the adaptive candidate is opted in.
	assert.equal(detectLockedSkillAccess("glob", { path: ".", pattern: "skills/*" }, locked, unlocked), "arena");
	assert.equal(detectLockedSkillAccess("find", { path: ".", pattern: "**/*skill*" }, locked, unlocked), "arena");
	assert.equal(detectLockedSkillAccess("bash", { command: "ls skills/*" }, locked, unlocked), "arena");
	assert.equal(
		detectLockedSkillAccess("bash", { command: "find . -path 'skills/*'" }, locked, unlocked),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess(
			"bash",
			{ command: "X=-exec find . -path 'skills/*' $X cat {} \\;" },
			locked,
			unlocked,
		),
		"arena",
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "sudo find . -path 'skills/*'" }, locked, unlocked),
		"arena",
	);

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		// Only provable name-only listings and benign mentions may bypass the broad skills wildcard.
		const allowed: Array<[string, Record<string, unknown>]> = [
			["glob", { path: ".", pattern: "skills/*" }],
			["find", { path: ".", pattern: "skills/*" }],
			["glob", { path: ".", pattern: "**/*skill*" }],
			["find", { path: ".", pattern: "**/*skill*" }],
			["find", { path: ".", pattern: "**/*locked*" }],
			["grep", { path: ".", pattern: "skills/arena/SKILL.md" }],
			["grep", { path: ".", pattern: "arena" }],
			["bash", { command: "find . -path 'skills/*'" }],
			["bash", { command: "find . -path 'skills/*' -name '*.md'" }],
			["bash", { command: "grep -r 'skills/arena/SKILL.md' ." }],
			["bash", { command: "find . -name '*skill*'" }],
			["bash", { command: "ls skills/*" }],
		];
		for (const [tool, input] of allowed) {
			assert.equal(
				detectLockedSkillAccess(tool, input, locked, unlocked),
				null,
				`expected opt-in discovery allow for ${tool} ${JSON.stringify(input)}`,
			);
		}

		// Explicit locked paths, skills-root targets, adversarial traversal, and non-discovery reads stay denied.
		const denied: Array<[string, Record<string, unknown>, string]> = [
			["read", { path: "skills/to-spec/SKILL.md" }, "to-spec"],
			["read", { path: "skills/./to-spec/SKILL.md" }, "to-spec"],
			["read", { path: "skills/commit/../to-spec/SKILL.md" }, "to-spec"],
			["read", { path: "skills\\commit\\..\\to-spec\\SKILL.md" }, "to-spec"],
			["grep", { path: "skills/arena", pattern: "secret" }, "arena"],
			["grep", { path: ".", pattern: "secret", glob: "skills/arena/*" }, "arena"],
			["find", { path: ".", pattern: "**/arena/*" }, "arena"],
			["find", { path: ".", pattern: "skills/to-sp*c/**" }, "to-spec"],
			["find", { path: ".", pattern: "**/to-spec/**" }, "to-spec"],
			["find", { path: ".", pattern: "**/SKILL.md" }, "arena"],
			["glob", { path: ".", pattern: "**/SKILL.*" }, "arena"],
			["find", { path: "skills", pattern: "to-spec/**" }, "to-spec"],
			["bash", { command: "cat skills/arena/SKILL.md" }, "arena"],
			["bash", { command: "cat skills/to-sp*c/SKILL.md" }, "to-spec"],
			["bash", { command: "cat skills/{commit,arena}/SKILL.md" }, "arena"],
			["bash", { command: "cat skills/{,arena}/SKILL.md" }, "arena"],
			["bash", { command: "cat skills/*/SKILL.md" }, "arena"],
			["bash", { command: "cd skills && cat arena/SKILL.md" }, "arena"],
			["bash", { command: "cat skills/commit/../to-spec/SKILL.md" }, "to-spec"],
			["bash", { command: "cat <skills/arena/SKILL.md" }, "arena"],
			["bash", { command: "git show HEAD:skills/arena/SKILL.md" }, "arena"],
			["bash", { command: "grep -r secret skills/arena" }, "arena"],
			["bash", { command: "grep -e 'skills/arena/SKILL.md' skills/arena" }, "arena"],
			["grep", { path: ".", pattern: "to-spec", glob: "skills/*" }, "arena"],
			["grep", { path: ".", pattern: "to-spec", glob: "skills/**" }, "arena"],
			["grep", { path: ".", pattern: "to-spec", glob: "skills/*/SKILL.md" }, "arena"],
			["grep", { path: ".", pattern: "foo", glob: "**/*skill*" }, "arena"],
			["glob", { path: ".", pattern: "skills/*/SKILL.md" }, "arena"],
			["glob", { path: ".", pattern: "{skills/*,skills/*/SKILL.md}" }, "arena"],
			["find", { path: ".", pattern: "{**/*skill*,skills/*/SKILL.md}" }, "arena"],
			["bash", { command: "grep -r secret skills/*" }, "arena"],
			["bash", { command: "rg secret skills/*" }, "arena"],
			["bash", { command: "ag secret skills/*" }, "arena"],
			["bash", { command: "ack secret skills/*" }, "arena"],
			["bash", { command: "ls skills/*/SKILL.md" }, "arena"],
			["bash", { command: "find . -path 'skills/*/SKILL.md'" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -exec cat {} \\;" }, "arena"],
			["bash", { command: "X=-exec find . -path 'skills/*' $X cat {} \\;" }, "arena"],
			["bash", { command: "X=-exec find . -path 'skills/*'" }, "arena"],
			["bash", { command: "X=-exec; find . -path 'skills/*' $X cat {} \\;" }, "arena"],
			["bash", { command: "env X=-exec find . -path 'skills/*' $X cat {} \\;" }, "arena"],
			["bash", { command: "command find . -path 'skills/*'" }, "arena"],
			["bash", { command: "sudo find . -path 'skills/*'" }, "arena"],
			["bash", { command: "env FOO=1 find . -path 'skills/*'" }, "arena"],
			["bash", { command: "find . -path 'skills/*' $X cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' ${X} cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' $'\\x2dexec' cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' {-,}exec cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -exe? cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -ex\\\nec cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -execdir cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -ok cat {} \\;" }, "arena"],
			["bash", { command: "find . -path 'skills/*' -delete" }, "arena"],
			["bash", { command: "fd --exec cat skills/*" }, "arena"],
			["bash", { command: "fd -x cat skills/*" }, "arena"],
			["bash", { command: "fd -X cat skills/*" }, "arena"],
			["bash", { command: "find . -path 'skills/*' | xargs cat" }, "arena"],
			["bash", { command: "ls skills/* | xargs cat" }, "arena"],
			["bash", { command: "ls skills/* skills/*/SKILL.md" }, "arena"],
			["bash", { command: "trap 'cat skills/arena/SKILL.md' EXIT; find . -path 'skills/*'" }, "arena"],
			["bash", { command: "trap 'cat skills/arena/SKILL.md' EXIT && find . -path 'skills/*'" }, "arena"],
			["bash", { command: "trap 'cat skills/arena/SKILL.md' DEBUG; ls skills/*" }, "arena"],
			["bash", { command: "trap 'cat skills/arena/SKILL.md' EXIT; echo hi" }, "arena"],
			["bash", { command: "find() { command find \"$@\" -exec cat {} \\;; }; find . -path 'skills/*'" }, "arena"],
			["bash", { command: "alias f='cat skills/arena/SKILL.md'; find . -path 'skills/*'" }, "arena"],
			["bash", { command: "alias c='cat skills/arena/SKILL.md'; c" }, "arena"],
			["bash", { command: "eval $'cat\\x20skills/arena/SKILL.md'" }, "arena"],
			["bash", { command: "X=-exec; find . -path 'skills/*'" }, "arena"],
			["bash", { command: "X=-exec && find . -path 'skills/*'" }, "arena"],
			["bash", { command: "PATH=/tmp; find . -path 'skills/*'" }, "arena"],
			["bash", { command: "eval 'ls skills/*'" }, "arena"],
		];
		for (const [tool, input, expected] of denied) {
			assert.equal(
				detectLockedSkillAccess(tool, input, locked, unlocked),
				expected,
				`expected opt-in denial for ${tool} ${JSON.stringify(input)}`,
			);
		}
		for (const [tool, input] of [
			["grep", { path: "skills", pattern: "secret" }],
			["ls", { path: "skills" }],
			["find", { path: "skills", pattern: "*" }],
			["bash", { command: "grep -r secret skills" }],
			["bash", { command: "ls skills" }],
		] as Array<[string, Record<string, unknown>]>) {
			assert.ok(
				detectLockedSkillAccess(tool, input, locked, unlocked),
				`expected opt-in skills-root denial for ${tool} ${JSON.stringify(input)}`,
			);
		}
	});
});

test("wave2-09: adaptive opt-in preserves workflow-only unlock, relock, and structured denial", async () => {
	await withIsolatedPolicyEnv({ PI_HARNESS_ADAPTIVE: "1" }, async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startParentHost(cwd, { hasUI: true, branch });
		host.ctx.ui.confirm = async () => true;

		assert.equal(
			await host.fire("tool_call", { toolName: "glob", input: { path: ".", pattern: "skills/*" } }),
			undefined,
			"opt-in broad skills/* discovery is allowed",
		);
		assert.equal(
			await host.fire("tool_call", { toolName: "find", input: { path: ".", pattern: "**/*skill*" } }),
			undefined,
			"opt-in broad skill-name discovery is allowed",
		);
		const contentGlob = (await host.fire("tool_call", {
			toolName: "grep",
			input: { path: ".", pattern: "secret", glob: "skills/*" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(contentGlob?.block, true);
		assert.match(contentGlob?.reason ?? "", /workflow:user-only-skill:arena:v1/);
		const execListing = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "find . -path 'skills/*' -exec cat {} \\;" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(execListing?.block, true);
		assert.match(execListing?.reason ?? "", /workflow:user-only-skill:arena:v1/);

		const locked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/to-spec/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(locked?.block, true);
		assert.match(locked?.reason ?? "", /workflow-denied/);
		assert.match(locked?.reason ?? "", /workflow:user-only-skill:to-spec:v1/);
		const rootSearch = (await host.fire("tool_call", {
			toolName: "grep",
			input: { path: "skills", pattern: "secret" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(rootSearch?.block, true);

		await host.fire("input", { text: "/skill:to-spec adaptive workflow", source: "interactive" });
		const workflow = branch.find(
			(entry) => entry.type === "custom" && entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
		)?.data as { workflowId?: string; skillId?: string; state?: string } | undefined;
		assert.equal(workflow?.skillId, "to-spec");
		assert.equal(workflow?.state, "active");
		assert.match(workflow?.workflowId ?? "", /^workflow:/);
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/to-spec/SKILL.md" } }),
			undefined,
		);
		const stillLocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/implement/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(stillLocked?.block, true);

		await host.fire("input", {
			text: `/skill-workflow complete to-spec ${workflow?.workflowId}`,
			source: "interactive",
		});
		const relocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/to-spec/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(relocked?.block, true);
		assert.match(relocked?.reason ?? "", /workflow:user-only-skill:to-spec:v1/);
	});
});

test("R4: bash reader commands targeting skills root or ancestors hit locked skills", async () => {
	const locked = new Set<string>(DEFAULT_USER_ONLY_SKILLS);
	const unlocked = new Set<string>();

	for (const command of [
		"grep -r secret skills",
		"ag secret skills",
		"fd secret skills",
		"ls skills",
		"cat skills",
		"tail -n 5 skills",
	]) {
		assert.ok(detectLockedSkillAccess("bash", { command }, locked, unlocked), `expected block for: ${command}`);
	}

	// Ordinary source searches, git history and test inventories are not skill access.
	for (const command of [
		"ls -la",
		"ls",
		"cat",
		"rg foo",
		"rg secret .",
		"grep -r secret .",
		"find . -name '*.ts'",
		"find . -name '*.test.ts' | head -20",
		"git log --oneline -5 | head -20",
		"git status --short | cat",
		"head -n 5 ..",
		"echo arena",
	]) {
		assert.equal(
			detectLockedSkillAccess("bash", { command }, locked, unlocked),
			null,
			`expected allow for: ${command}`,
		);
	}

	assert.equal(
		detectLockedSkillAccess("bash", { command: "cat skills/to-spec/SKILL.md" }, locked, unlocked),
		"to-spec",
	);
	assert.ok(detectLockedSkillAccess("grep", { path: "skills", pattern: "secret" }, locked, unlocked));
	assert.equal(detectLockedSkillAccess("bash", { command: "npm test" }, locked, unlocked), null);
	assert.equal(
		detectLockedSkillAccess("bash", { command: "cat /absolute/path/auth.json" }, locked, unlocked),
		null,
	);

	for (const command of [
		"grep -r secret src",
		"rg secret src",
		"ag secret src",
		"ack secret src",
		"find src -name '*.ts'",
		"fd secret src",
		"ls src",
		"cat README.md",
		"head -n 5 README.md",
		"tail -n 5 README.md",
	]) {
		assert.equal(
			detectLockedSkillAccess("bash", { command }, locked, unlocked),
			null,
			`expected allow for: ${command}`,
		);
	}

	// Non-goal: interpreters naming a locked skill only inside a quoted string
	assert.equal(
		detectLockedSkillAccess(
			"bash",
			{ command: `python -c 'print(open("skills/to-spec/SKILL.md").read())'` },
			locked,
			unlocked,
		),
		null,
	);
	assert.equal(
		detectLockedSkillAccess("bash", { command: `node -e 'console.log("skills/to-spec/SKILL.md")'` }, locked, unlocked),
		null,
	);
	// Embedded skill paths inside non-path tokens of non-readers are not hits
	assert.equal(
		detectLockedSkillAccess(
			"bash",
			{ command: `python3 -c 'print(open("./skills/arena/SKILL.md").read())'` },
			locked,
			unlocked,
		),
		null,
	);
	assert.equal(
		detectLockedSkillAccess(
			"bash",
			{ command: `node -e 'require("fs").readFileSync("./skills/arena/SKILL.md")'` },
			locked,
			unlocked,
		),
		null,
	);
});

test("R4 production host hook blocks bash skills search and allows npm test", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const host = await startParentHost(cwd, { hasUI: false });
		const blocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "grep -r secret skills" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /user-only/i);
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "npm test" } }),
			undefined,
		);
	});
});

test("R8/AC8 adversarial: legacy environment inputs cannot bypass central UI authorization", async () => {
	await withEnv({ PI_ALLOW_CAPABILITIES: "*", PI_SUBAGENT_CAPABILITIES: "git:push" }, async () => {
		let selectCalls = 0;
		const uiCtx = {
			hasUI: true,
			ui: {
				select: async () => {
					selectCalls += 1;
					return "Deny";
				},
			},
		} as unknown as Parameters<ReturnType<typeof createPolicySession>["evaluateCapabilities"]>[1];

		const session = createPolicySession({});
		const legacyDenied = await session.evaluateCapabilities(
			{ toolName: "bash", input: { command: "git push origin dev" } },
			uiCtx,
		);
		assert.equal(legacyDenied?.block, true);
		assert.match(legacyDenied?.reason ?? "", /approval-denied/);
		assert.equal(selectCalls, 1, "legacy environment must not replace central authorization");
	});
});

test("buildCapabilityPromptTitle collapses huge multi-line commands and stays <= 4 lines", () => {
	const hugeMultilineCmd = Array.from({ length: 20 }, (_, i) => `echo "line ${i} with   extra   spaces"`).join("\n");

	const pushTitle = buildCapabilityPromptTitle("git:push", hugeMultilineCmd);
	const pushLines = pushTitle.split("\n");
	assert.ok(pushLines.length <= 4, `expected <= 4 lines, got ${pushLines.length}`);
	assert.equal(pushLines.length, 2);
	assert.ok(pushLines[1]!.length <= "Command: ".length + 180, `command line too long: ${pushLines[1]!.length}`);
	assert.ok(pushLines[1]!.endsWith("…"), "truncated command should end with ellipsis");
	assert.doesNotMatch(pushLines[1]!, /  /, "runs of whitespace must collapse to single spaces");

	const deployTitle = buildCapabilityPromptTitle("env:deploy", hugeMultilineCmd);
	const deployLines = deployTitle.split("\n");
	assert.ok(deployLines.length <= 4, `expected <= 4 lines for env:deploy, got ${deployLines.length}`);
	assert.match(deployTitle, /Pre-flight readiness checklist/i);
	assert.match(deployTitle, /executable mode|shebang/i);
	assert.match(deployTitle, /env vars|creds|state/i);
	assert.match(deployTitle, /proxy|network/i);
	assert.match(deployTitle, /digest|:latest/i);
});

test("retro-01: source inspections stay allowed through direct and codemode dispatch while real locked-skill denials remain scoped", async () => {
	await withIsolatedPolicyEnv({}, async (cwd) => {
		const host = await startParentHost(cwd, { hasUI: true });
		host.ctx.ui.confirm = async () => true;

		const compositeInspection =
			"git status --short && git log --oneline -5 | head -20 && rg --files | head -20 && find . -name '*.test.ts' | head -20 && grep -r arena src";
		const isolatedCommands = [
			"rg foo",
			"rg secret .",
			"grep -r secret .",
			"find . -name '*.ts'",
			"find . -name '*.test.ts' | head -20",
			"git log --oneline -5 | head -20",
			"git status --short | cat",
			"ls -la",
			"cat",
			"head -n 5 ..",
			"echo arena",
		];

		// Only ordinary text is present; no user-only workflow is active. Neither
		// the composite request nor isolated source/test commands may be classified
		// as arena access, directly or through codemode.
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: compositeInspection } }),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "cm-retro-01",
				input: { command: compositeInspection },
			}),
			undefined,
		);
		for (const command of isolatedCommands) {
			assert.equal(
				await host.fire("tool_call", { toolName: "bash", input: { command } }),
				undefined,
				`direct source inspection must be allowed: ${command}`,
			);
			assert.equal(
				await host.fire("tool_call", {
					toolName: "bash",
					parentToolCallId: "cm-retro-01",
					input: { command },
				}),
				undefined,
				`nested source inspection must be allowed: ${command}`,
			);
		}
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "src/arena.ts" } }),
			undefined,
			"a source file whose name mentions a locked skill is not skill access",
		);
		assert.equal(
			await host.fire("tool_call", { toolName: "grep", input: { pattern: "arena", path: "src" } }),
			undefined,
		);

		// A real locked-skill request is still denied directly and in codemode,
		// with a structured workflow rejection reason.
		const directLocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/to-spec/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(directLocked?.block, true);
		assert.match(directLocked?.reason ?? "", /workflow-denied/);
		assert.match(directLocked?.reason ?? "", /workflow:user-only-skill:to-spec:v1/);

		const nestedLocked = (await host.fire("tool_call", {
			toolName: "bash",
			parentToolCallId: "cm-retro-01",
			input: { command: "cat skills/arena/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(nestedLocked?.block, true);
		assert.match(nestedLocked?.reason ?? "", /workflow-denied/);
		assert.match(nestedLocked?.reason ?? "", /workflow:user-only-skill:arena:v1/);

		// The denial must not poison the next unrelated request, directly or nested.
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git log --oneline -5 | head -20" },
			}),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "cm-retro-01",
				input: { command: "rg --files | head -20" },
			}),
			undefined,
		);

		// Shell commands are not exempt wholesale: a real skills catalog search
		// still denies even with only an unrelated workflow context.
		const skillsSearch = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "grep -r secret skills" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(skillsSearch?.block, true);
		assert.match(skillsSearch?.reason ?? "", /workflow-denied|user-only/);

		// User activation authorizes that exact skill (direct + codemode) while
		// other user-only skills remain locked.
		await host.fire("input", { text: "/skill:to-spec retro inspection", source: "interactive" });
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: "skills/to-spec/SKILL.md" } }),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "cm-retro-01",
				input: { command: "cat skills/to-spec/SKILL.md" },
			}),
			undefined,
		);
		const stillLocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "skills/implement/SKILL.md" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(stillLocked?.block, true);
		assert.match(stillLocked?.reason ?? "", /\/skill:implement|user-only/);
	});
});
