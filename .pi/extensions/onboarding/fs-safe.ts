/**
 * Safe, synchronous JSON file helpers for onboarding.
 *
 * Onboarding writes user configuration, so every read and write:
 *  - refuses a symbolic-link target or a symlinked directory component under
 *    the configured root,
 *  - refuses unreadable, malformed, or non-object JSON,
 *  - checks the expected previous bytes before replacing a file (stale writes),
 *  - writes through a same-directory temporary file with fsync + rename.
 */

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";

export class OnboardingConfigError extends Error {
	code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "OnboardingConfigError";
		this.code = code;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface RawSnapshot {
	exists: boolean;
	raw: string | null;
	mode: number | null;
}

export interface JsonObjectSnapshot extends RawSnapshot {
	value: Record<string, unknown>;
}

function safeResolve(root: string, file: string): { root: string; file: string; relative: string } {
	const resolvedRoot = path.resolve(root);
	const resolvedFile = path.resolve(file);
	const relative = path.relative(resolvedRoot, resolvedFile);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new OnboardingConfigError(
			"invalid-path",
			`Refusing to access ${resolvedFile}: it is outside the expected root ${resolvedRoot}`,
		);
	}
	return { root: resolvedRoot, file: resolvedFile, relative };
}

/**
 * Refuse symlinks and non-files at the target and at every existing component
 * between the configured root and the target. Missing components are fine;
 * mkdir later creates them.
 */
export function assertSafeTargetPath(file: string, root: string): void {
	const { root: resolvedRoot, file: resolvedFile, relative } = safeResolve(root, file);
	const segments = relative.split(path.sep);
	let current = resolvedRoot;
	for (let index = 0; index < segments.length; index += 1) {
		current = path.join(current, segments[index]!);
		let stat;
		try {
			stat = lstatSync(current);
		} catch (error) {
			const code = isRecord(error) ? error.code : undefined;
			if (code === "ENOENT") break;
			throw new OnboardingConfigError(
				"unreadable",
				`Cannot inspect ${current}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stat.isSymbolicLink()) {
			throw new OnboardingConfigError("symlink", `Refusing symbolic link in onboarding config path: ${current}`);
		}
		const isLast = index === segments.length - 1;
		if (isLast) {
			if (!stat.isFile()) {
				throw new OnboardingConfigError("invalid-path", `Refusing non-file onboarding config path: ${resolvedFile}`);
			}
		} else if (!stat.isDirectory()) {
			throw new OnboardingConfigError("invalid-path", `Refusing non-directory path component: ${current}`);
		}
	}
}

/**
 * Refuse symlinks and non-directories at a directory path and at every existing
 * component between the configured root and that directory. Missing components
 * are fine; mkdir later creates them.
 */
export function assertSafeDirectoryPath(directory: string, root: string): void {
	const resolvedDirectory = path.resolve(directory);
	const resolvedRoot = path.resolve(root);
	const relative = path.relative(resolvedRoot, resolvedDirectory);
	if (!relative) {
		try {
			const stat = lstatSync(resolvedDirectory);
			if (stat.isSymbolicLink()) {
				throw new OnboardingConfigError(
					"symlink",
					`Refusing symbolic link in onboarding directory path: ${resolvedDirectory}`,
				);
			}
			if (!stat.isDirectory()) {
				throw new OnboardingConfigError(
					"invalid-path",
					`Refusing non-directory onboarding path: ${resolvedDirectory}`,
				);
			}
		} catch (error) {
			if (error instanceof OnboardingConfigError) throw error;
			const code = isRecord(error) ? error.code : undefined;
			if (code !== "ENOENT") {
				throw new OnboardingConfigError(
					"unreadable",
					`Cannot inspect ${resolvedDirectory}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return;
	}
	assertSafeTargetPath(
		path.join(resolvedDirectory, ".onboarding-directory-placeholder"),
		resolvedRoot,
	);
}

export function readRawSnapshot(file: string, root: string): RawSnapshot {
	assertSafeTargetPath(file, root);
	if (!existsSync(file)) return { exists: false, raw: null, mode: null };
	try {
		const stat = lstatSync(file);
		if (stat.isSymbolicLink()) {
			throw new OnboardingConfigError("symlink", `Refusing symbolic link onboarding config path: ${file}`);
		}
		if (!stat.isFile()) {
			throw new OnboardingConfigError("invalid-path", `Refusing non-file onboarding config path: ${file}`);
		}
		return {
			exists: true,
			raw: readFileSync(file, "utf8"),
			mode: stat.mode & 0o777,
		};
	} catch (error) {
		if (error instanceof OnboardingConfigError) throw error;
		throw new OnboardingConfigError(
			"unreadable",
			`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function readJsonObjectSnapshot(file: string, root: string): JsonObjectSnapshot {
	const snapshot = readRawSnapshot(file, root);
	if (!snapshot.exists) return { ...snapshot, value: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(snapshot.raw ?? "");
	} catch {
		// Never propagate the parser message: JSON.parse includes excerpts of the
		// invalid input, which can contain secrets. Use a fixed category instead.
		throw new OnboardingConfigError("invalid-json", `Invalid JSON in ${file}`);
	}
	if (!isRecord(parsed)) {
		throw new OnboardingConfigError("invalid-config", `${file} must contain a JSON object`);
	}
	return { ...snapshot, value: parsed };
}

export function serializeJson(value: unknown): string {
	const serialized = JSON.stringify(value, null, 2);
	if (typeof serialized !== "string") {
		throw new OnboardingConfigError("invalid-config", "Cannot serialize configuration value as JSON");
	}
	return `${serialized}\n`;
}

function snapshotsEqual(a: RawSnapshot, b: RawSnapshot): boolean {
	return (
		a.exists === b.exists &&
		(a.raw ?? null) === (b.raw ?? null) &&
		(a.mode ?? null) === (b.mode ?? null)
	);
}

function ensureParentDirectory(file: string, root: string): void {
	const directory = path.dirname(file);
	assertSafeTargetPath(path.join(directory, ".onboarding-placeholder"), root);
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
	} catch (error) {
		throw new OnboardingConfigError(
			"write-failed",
			`Cannot create config directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	assertSafeTargetPath(file, root);
}

/**
 * Atomic same-directory temporary + fsync + rename. When `expectedRaw` is given,
 * the target is re-read immediately before replacement and a change aborts the
 * write as stale. Returns the new file mode.
 */
export function atomicWriteRaw(
	file: string,
	content: string,
	options: {
		root: string;
		expectedRaw?: RawSnapshot;
		mode?: number;
	},
): number {
	const root = path.resolve(options.root);
	const target = path.resolve(file);
	assertSafeTargetPath(target, root);
	const before = readRawSnapshot(target, root);
	if (options.expectedRaw && !snapshotsEqual(before, options.expectedRaw)) {
		throw new OnboardingConfigError(
			"stale",
			`Refusing to overwrite stale config ${target}: it changed since the preview was prepared`,
		);
	}
	ensureParentDirectory(target, root);
	const directory = path.dirname(target);
	const temporary = path.join(
		directory,
		`.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
	);
	const mode = options.mode ?? before.mode ?? 0o600;
	let fd: number | undefined;
	try {
		fd = openSync(temporary, "wx", 0o600);
		writeSync(fd, content, null, "utf8");
		fchmodSync(fd, mode);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (options.expectedRaw) {
			const current = readRawSnapshot(target, root);
			if (!snapshotsEqual(current, options.expectedRaw)) {
				throw new OnboardingConfigError(
					"stale",
					`Refusing to overwrite stale config ${target}: it changed while the write was prepared`,
				);
			}
		}
		assertSafeTargetPath(target, root);
		renameSync(temporary, target);
		return mode;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
		try {
			if (existsSync(temporary)) unlinkSync(temporary);
		} catch {
			// ignore
		}
		if (error instanceof OnboardingConfigError) throw error;
		throw new OnboardingConfigError(
			"write-failed",
			`Cannot write ${target}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function atomicWriteJson(
	file: string,
	value: unknown,
	options: {
		root: string;
		expectedRaw?: RawSnapshot;
		mode?: number;
	},
): number {
	return atomicWriteRaw(file, serializeJson(value), options);
}

export function createBackup(
	sourceFile: string,
	root: string,
	backupDir: string,
	index: number,
	expectedRaw?: RawSnapshot,
	backupRoot?: string,
): string {
	const snapshot = readRawSnapshot(sourceFile, root);
	if (!snapshot.exists || snapshot.raw === null) {
		throw new OnboardingConfigError("invalid-path", `Cannot back up missing file ${sourceFile}`);
	}
	if (expectedRaw && !snapshotsEqual(snapshot, expectedRaw)) {
		throw new OnboardingConfigError(
			"stale",
			`Refusing to back up stale config ${sourceFile}: it changed since the preview was prepared`,
		);
	}
	const directory = path.resolve(backupDir);
	const containmentRoot = path.resolve(backupRoot ?? path.dirname(directory));
	assertSafeDirectoryPath(directory, containmentRoot);
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		assertSafeDirectoryPath(directory, containmentRoot);
		chmodSync(directory, 0o700);
	} catch (error) {
		if (error instanceof OnboardingConfigError) throw error;
		throw new OnboardingConfigError(
			"backup-failed",
			`Cannot create backup directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const backupPath = path.join(directory, `${index}-${path.basename(sourceFile)}`);
	assertSafeTargetPath(backupPath, containmentRoot);
	let fd: number | undefined;
	let created = false;
	try {
		fd = openSync(backupPath, "wx", 0o600);
		created = true;
		writeSync(fd, snapshot.raw, null, "utf8");
		fchmodSync(fd, 0o600);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		return backupPath;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
		if (created) {
			try {
				unlinkSync(backupPath);
			} catch {
				// ignore
			}
		}
		throw new OnboardingConfigError(
			"backup-failed",
			`Cannot write backup ${backupPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function fileExistsRegular(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

export function fileSize(file: string): number | null {
	try {
		const stat = lstatSync(file);
		if (!stat.isFile()) return null;
		return stat.size;
	} catch {
		return null;
	}
}

export function removeFileIfExists(file: string, root: string): void {
	try {
		assertSafeTargetPath(file, root);
		if (!existsSync(file)) return;
		lstatSync(file);
		unlinkSync(file);
	} catch {
		// Best-effort rollback helper.
	}
}

/** Remove a file only while it still contains the exact bytes we wrote. */
export function removeFileIfUnchanged(file: string, root: string, expected: RawSnapshot): boolean {
	try {
		const current = readRawSnapshot(file, root);
		if (!snapshotsEqual(current, expected)) return false;
		assertSafeTargetPath(file, root);
		unlinkSync(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * Restore original bytes from a private backup using the same safe atomic
 * replacement and stale check as a normal write.
 */
export function restoreBackup(
	backupPath: string,
	targetFile: string,
	options: { root: string; expectedRaw?: RawSnapshot; mode?: number },
): number {
	let stat;
	try {
		stat = lstatSync(backupPath);
	} catch (error) {
		throw new OnboardingConfigError(
			"unreadable",
			`Cannot read backup ${backupPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new OnboardingConfigError("invalid-path", `Refusing non-file backup ${backupPath}`);
	}
	const raw = readFileSync(backupPath, "utf8");
	return atomicWriteRaw(targetFile, raw, {
		root: options.root,
		...(options.expectedRaw ? { expectedRaw: options.expectedRaw } : {}),
		...(options.mode !== undefined ? { mode: options.mode } : {}),
	});
}

export function sanitizeTimestamp(date: Date): string {
	return date.toISOString().replace(/[:.]/g, "-");
}
