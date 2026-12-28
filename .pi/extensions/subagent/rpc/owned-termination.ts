import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

export interface ProcessIdentity {
	pgrp: number;
	/** Linux /proc starttime. Absent when the platform cannot provide one. */
	starttime?: number;
}

export interface OwnedProcessIdentity {
	pid: number;
	pgrp: number;
	starttime?: number;
}

export interface ProcessHost {
	readIdentity(pid: number): ProcessIdentity | undefined;
	listGroupMembers(pgid: number): number[];
	signal(pid: number, signal: NodeJS.Signals): void;
}

export interface OwnedSkippedProcess {
	pid: number;
	reason: "identity-changed";
}

export interface OwnedSignalResult {
	signaled: number[];
	skipped: OwnedSkippedProcess[];
	incomplete: boolean;
	reasons: string[];
}

export interface OwnedIncompleteResult {
	skipped: OwnedSkippedProcess[];
	incomplete: boolean;
	reasons: string[];
}

export interface OwnedProcessTracker {
	captureOwnedGroup(options?: { allowAfterLeaderExit?: boolean }): OwnedProcessIdentity[];
	signalOwned(
		signal: NodeJS.Signals,
		options?: { includeLeader?: boolean; rescan?: boolean },
	): OwnedSignalResult;
	/** Publish any ownership losses recorded by live-set checks or captures. */
	collectIncompleteOwnership(): OwnedIncompleteResult;
	hasLiveOwned(): boolean;
	/** Verified owned processes that are still alive; unverifiable identities are excluded. */
	listLiveOwnedPids(): number[];
}

function parseProcIdentity(stat: string): { pgrp: number; starttime: number } | undefined {
	const end = stat.lastIndexOf(")");
	if (end < 0) return undefined;
	const fields = stat.slice(end + 2).trim().split(/\s+/);
	const pgrp = Number(fields[2]);
	const starttime = Number(fields[19]);
	if (!Number.isInteger(pgrp) || pgrp <= 0) return undefined;
	if (!Number.isInteger(starttime) || starttime < 0) return undefined;
	return { pgrp, starttime };
}

/** pgrp of a live process, plus start time so a reused pid is not treated as ours. */
export function readProcessIdentity(pid: number): ProcessIdentity | undefined {
	if (!Number.isInteger(pid) || pid <= 1 || process.platform === "win32") return undefined;
	if (process.platform === "linux") {
		try {
			return parseProcIdentity(readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch {
			return undefined;
		}
	}
	try {
		// Non-Linux platforms must provide a start time (`lstart` is available on
		// macOS and BSD). Without one, ownership cannot be verified and callers
		// must fail closed instead of trusting process-group membership alone.
		const out = execFileSync("ps", ["-o", "pid=,pgid=,lstart=", "-p", String(pid)], {
			encoding: "utf8",
			timeout: 2_000,
			env: { ...process.env, LC_ALL: "C", LANG: "C" },
		});
		const match = out.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
		if (!match) return undefined;
		const found = Number(match[1]);
		const pgrp = Number(match[2]);
		const starttime = Date.parse(match[3]!);
		if (found !== pid || !Number.isInteger(pgrp) || pgrp <= 0) return undefined;
		if (!Number.isFinite(starttime)) return undefined;
		return { pgrp, starttime };
	} catch {
		return undefined;
	}
}

/** Members of pgid. A pid outside this group is unrelated and must not be signaled. */
export function listProcessGroupMembers(pgid: number): number[] {
	if (!Number.isInteger(pgid) || pgid <= 1 || process.platform === "win32") return [];
	if (process.platform === "linux") {
		let entries: string[];
		try {
			entries = readdirSync("/proc");
		} catch {
			return [];
		}
		const members: number[] = [];
		for (const entry of entries) {
			if (!/^[1-9]\d*$/.test(entry)) continue;
			const pid = Number(entry);
			if (pid === pgid || pid === process.pid || pid <= 1) continue;
			const ident = readProcessIdentity(pid);
			if (ident?.pgrp === pgid) members.push(pid);
		}
		return members;
	}
	try {
		const out = execFileSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8", timeout: 2_000 });
		const members: number[] = [];
		for (const line of out.split("\n")) {
			const parts = line.trim().split(/\s+/);
			if (parts.length < 2) continue;
			const pid = Number(parts[0]);
			const group = Number(parts[1]);
			if (pid > 1 && pid !== pgid && pid !== process.pid && group === pgid) members.push(pid);
		}
		return members;
	} catch {
		return [];
	}
}

export const defaultProcessHost: ProcessHost = {
	readIdentity: readProcessIdentity,
	listGroupMembers: listProcessGroupMembers,
	signal(pid, signal) {
		process.kill(pid, signal);
	},
};

function identityMatches(expected: OwnedProcessIdentity, current: ProcessIdentity): boolean {
	if (current.pgrp !== expected.pgrp) return false;
	// A numeric process group alone is not ownership: require matching start
	// times on both sides. Missing platform identity fails closed.
	if (expected.starttime === undefined || current.starttime === undefined) return false;
	return current.starttime === expected.starttime;
}

function makeOwnedIdentity(pid: number, pgrp: number, identity: ProcessIdentity): OwnedProcessIdentity {
	return {
		pid,
		pgrp,
		...(identity.starttime !== undefined ? { starttime: identity.starttime } : {}),
	};
}

export function createOwnedProcessTracker(leaderPid: number, host: ProcessHost = defaultProcessHost): OwnedProcessTracker {
	const owned = new Map<number, OwnedProcessIdentity>();
	// Per-process ownership failures. A failed leader identity never suppresses
	// cleanup of descendants that were already verified; each identity is
	// checked and signaled independently.
	let leaderLostReason: string | undefined;
	const incompleteOwners = new Map<number, string>();

	const initial = host.readIdentity(leaderPid);
	// Keep the original leader identity even after the leader exits: a later
	// process that reuses the pid/pgid must not inherit ownership of the group.
	const leaderIdentity =
		initial && initial.pgrp === leaderPid && initial.starttime !== undefined
			? makeOwnedIdentity(leaderPid, leaderPid, initial)
			: undefined;
	if (leaderIdentity) {
		owned.set(leaderPid, leaderIdentity);
	} else if (initial && initial.pgrp === leaderPid) {
		leaderLostReason = `process ${leaderPid} start time is unavailable; ownership cannot be verified`;
	} else if (initial) {
		leaderLostReason = `process ${leaderPid} is in process group ${initial.pgrp}, not the detached group ${leaderPid}; ownership cannot be established`;
	} else {
		leaderLostReason = `process ${leaderPid} identity could not be established; ownership cannot be verified`;
	}

	const captureOwnedGroup = (options?: { allowAfterLeaderExit?: boolean }): OwnedProcessIdentity[] => {
		const currentLeader = host.readIdentity(leaderPid);
		if (currentLeader) {
			if (
				!leaderIdentity ||
				currentLeader.pgrp !== leaderPid ||
				!identityMatches(leaderIdentity, currentLeader)
			) {
				leaderLostReason =
					`process ${leaderPid} identity changed; ownership of process group ${leaderPid} cannot be established`;
				// The pid now belongs to someone else. Skip only that replacement;
				// keep previously verified descendants for independent cleanup.
				owned.delete(leaderPid);
			}
		} else if (leaderIdentity && ownerIdentityPresent(owned.get(leaderPid), leaderIdentity)) {
			// Leader exited; its identity is retained so a later pid reuse is not ours.
			owned.delete(leaderPid);
		}
		const mayScan = currentLeader
			? Boolean(leaderIdentity && !leaderLostReason && identityMatches(leaderIdentity, currentLeader))
			: Boolean(options?.allowAfterLeaderExit && leaderIdentity && !leaderLostReason);
		if (mayScan) {
			for (const pid of host.listGroupMembers(leaderPid)) {
				if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === leaderPid) continue;
				const current = host.readIdentity(pid);
				if (!current || current.pgrp !== leaderPid) continue;
				const existing = owned.get(pid);
				if (existing) {
					if (!identityMatches(existing, current)) {
						owned.delete(pid);
						incompleteOwners.set(
							pid,
							`process ${pid} identity changed; ownership cannot be established`,
						);
					}
					continue;
				}
				if (current.starttime === undefined) {
					incompleteOwners.set(
						pid,
						`process ${pid} start time is unavailable; ownership cannot be verified`,
					);
					continue;
				}
				incompleteOwners.delete(pid);
				owned.set(pid, makeOwnedIdentity(pid, leaderPid, current));
			}
		}
		return [...owned.values()];
	};

	const collectIncomplete = (skipped: OwnedSkippedProcess[], reasons: string[]): void => {
		if (leaderLostReason) {
			skipped.push({ pid: leaderPid, reason: "identity-changed" });
			reasons.push(leaderLostReason);
		}
		for (const [pid, reason] of [...incompleteOwners.entries()].sort((a, b) => a[0] - b[0])) {
			if (!host.readIdentity(pid)) {
				incompleteOwners.delete(pid);
				continue;
			}
			skipped.push({ pid, reason: "identity-changed" });
			reasons.push(reason);
		}
	};

	const signalOwned = (
		signal: NodeJS.Signals,
		options?: { includeLeader?: boolean; rescan?: boolean },
	): OwnedSignalResult => {
		const includeLeader = options?.includeLeader ?? true;
		if (options?.rescan !== false) captureOwnedGroup({ allowAfterLeaderExit: false });
		const signaled: number[] = [];
		const skipped: OwnedSkippedProcess[] = [];
		const reasons: string[] = [];
		collectIncomplete(skipped, reasons);
		const entries = [...owned.values()].sort((a, b) => a.pid - b.pid);
		for (const identity of entries) {
			if (!includeLeader && identity.pid === leaderPid) continue;
			const current = host.readIdentity(identity.pid);
			if (!current) {
				owned.delete(identity.pid);
				continue;
			}
			if (!identityMatches(identity, current)) {
				owned.delete(identity.pid);
				if (identity.pid === leaderPid) {
					leaderLostReason = `process ${leaderPid} identity changed; ownership cannot be established`;
				} else {
					incompleteOwners.set(
						identity.pid,
						`process ${identity.pid} identity changed; ownership cannot be established`,
					);
				}
				skipped.push({ pid: identity.pid, reason: "identity-changed" });
				reasons.push(`process ${identity.pid} identity changed; ownership cannot be established`);
				continue;
			}
			try {
				host.signal(identity.pid, signal);
				signaled.push(identity.pid);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ESRCH") {
					owned.delete(identity.pid);
					continue;
				}
				reasons.push(
					`failed to signal process ${identity.pid} (${code ?? "error"}): ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		const incomplete = skipped.length > 0 || reasons.length > 0;
		return { signaled, skipped, incomplete, reasons };
	};

	const listLiveOwnedPids = (): number[] => {
		const live: number[] = [];
		for (const identity of [...owned.values()].sort((a, b) => a.pid - b.pid)) {
			const current = host.readIdentity(identity.pid);
			if (!current) {
				owned.delete(identity.pid);
				continue;
			}
			if (!identityMatches(identity, current)) {
				owned.delete(identity.pid);
				if (identity.pid === leaderPid) {
					leaderLostReason = `process ${leaderPid} identity changed; ownership cannot be established`;
				} else {
					incompleteOwners.set(
						identity.pid,
						`process ${identity.pid} identity changed; ownership cannot be established`,
					);
				}
				continue;
			}
			live.push(identity.pid);
		}
		return live;
	};

	const collectIncompleteOwnership = (): OwnedIncompleteResult => {
		const skipped: OwnedSkippedProcess[] = [];
		const reasons: string[] = [];
		collectIncomplete(skipped, reasons);
		return { skipped, incomplete: skipped.length > 0 || reasons.length > 0, reasons };
	};

	const hasLiveOwned = (): boolean => {
		// Unverifiable identities keep the grace timer armed so cleanup still
		// reports incomplete ownership instead of treating the loss as a clean exit.
		return listLiveOwnedPids().length > 0 || leaderLostReason !== undefined || incompleteOwners.size > 0;
	};

	return { captureOwnedGroup, signalOwned, collectIncompleteOwnership, hasLiveOwned, listLiveOwnedPids };
}

function ownerIdentityPresent(
	current: OwnedProcessIdentity | undefined,
	expected: OwnedProcessIdentity,
): boolean {
	return current !== undefined && identityMatches(expected, current);
}
