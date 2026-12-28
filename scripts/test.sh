#!/usr/bin/env bash
# Self-test: validate the skills, then exercise install.sh and log.sh in a
# throwaway HOME. Never touches the real home directory.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL="$REPO/scripts/install.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-skills-test.XXXXXX")"

export HOME="$WORK/home"
export XDG_STATE_HOME="$WORK/state"
mkdir -p "$HOME"

source_snapshot() {
	python3 - "$1" <<'PY'
import hashlib, json, os, stat, sys
root = sys.argv[1]
records = []
def walk(path, rel):
    st = os.lstat(path)
    mode = oct(stat.S_IMODE(st.st_mode))
    if stat.S_ISLNK(st.st_mode):
        link_record = [rel, "link", mode, os.readlink(path)]
        try:
            target_stat = os.stat(path)
        except OSError:
            target_stat = None
        if target_stat is not None and stat.S_ISREG(target_stat.st_mode):
            target_hash = hashlib.sha256()
            with open(path, "rb") as fh:
                for chunk in iter(lambda: fh.read(65536), b""):
                    target_hash.update(chunk)
            link_record += [
                "referent-file",
                oct(stat.S_IMODE(target_stat.st_mode)),
                target_stat.st_size,
                target_hash.hexdigest(),
            ]
        elif target_stat is not None and stat.S_ISDIR(target_stat.st_mode):
            link_record += ["referent-dir", oct(stat.S_IMODE(target_stat.st_mode))]
        else:
            link_record.append("referent-missing")
        records.append(link_record)
    elif stat.S_ISDIR(st.st_mode):
        records.append([rel, "dir", mode])
        for name in sorted(os.listdir(path)):
            walk(os.path.join(path, name), os.path.join(rel, name))
    elif stat.S_ISREG(st.st_mode):
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        records.append([rel, "file", mode, st.st_size, h.hexdigest()])
    else:
        records.append([rel, "other", mode, stat.S_IFMT(st.st_mode)])
walk(root, ".")
records.sort(key=lambda r: r[0])
print(json.dumps(records))
PY
}
source_drift_report() {
	python3 - "$1" "$2" <<'PY'
import json, sys
with open(sys.argv[1]) as fh:
    before = {r[0]: r for r in json.load(fh)}
with open(sys.argv[2]) as fh:
    after = {r[0]: r for r in json.load(fh)}
issues = []
for path in sorted(set(before) | set(after)):
    if path not in after:
        issues.append("removed: %s" % path)
    elif path not in before:
        issues.append("added: %s" % path)
    elif before[path] != after[path]:
        issues.append("changed: %s (%r -> %r)" % (path, before[path][1:], after[path][1:]))
if issues:
    print("\n".join(issues))
    sys.exit(1)
PY
}
# Before writing a fixture path, reject symlinked ancestors and materialize a
# symlinked final file as an independent regular file in the copied tree.
fixture_prepare_file() {
	python3 - "$1" "$2" <<'PY'
import os, stat, sys, tempfile

root = os.path.abspath(sys.argv[1])
rel = sys.argv[2]
parts = [part for part in rel.split("/") if part not in ("", ".")]
if not parts or any(part == ".." for part in parts):
    sys.stderr.write("error: invalid fixture path %r\n" % rel)
    sys.exit(1)
cur = root
for part in parts[:-1]:
    cur = os.path.join(cur, part)
    try:
        st = os.lstat(cur)
    except FileNotFoundError:
        os.mkdir(cur, 0o755)
        continue
    if stat.S_ISLNK(st.st_mode):
        sys.stderr.write("error: fixture ancestor %s is a symlink; refusing to write\n" % cur)
        sys.exit(1)
    if not stat.S_ISDIR(st.st_mode):
        sys.stderr.write("error: fixture ancestor %s is not a directory\n" % cur)
        sys.exit(1)
final = os.path.join(cur, parts[-1])
if os.path.lexists(final):
    st = os.lstat(final)
    if stat.S_ISLNK(st.st_mode):
        try:
            with open(final, "rb") as fh:
                data = fh.read()
            mode = stat.S_IMODE(os.stat(final).st_mode)
        except OSError as exc:
            sys.stderr.write("error: cannot materialize fixture symlink %s: %s\n" % (final, exc))
            sys.exit(1)
        fd, tmp = tempfile.mkstemp(prefix=".fixture-", dir=cur)
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            os.chmod(tmp, mode)
            os.replace(tmp, final)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    elif not stat.S_ISREG(st.st_mode):
        sys.stderr.write("error: fixture path %s is not a regular file\n" % final)
        sys.exit(1)
PY
}

source_skills_before="$WORK/source-skills.before.json"
source_skills_after="$WORK/source-skills.after.json"
cleanup() {
	local rc=$? report="" report_rc=0
	set +e
	trap - EXIT INT TERM HUP
	if ! source_snapshot "$REPO/skills" >"$source_skills_after"; then
		printf 'FAIL: could not snapshot source skills on exit\n' >&2
		rc=1
	elif report="$(source_drift_report "$source_skills_before" "$source_skills_after")"; then
		:
	else
		report_rc=$?
		printf 'FAIL: source skills changed during tests (pre-existing dirt is kept, not restored):\n%s\n' "$report" >&2
		rc=1
	fi
	[ "$report_rc" -eq 0 ] || rc=1
	rm -rf "$WORK"
	exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
source_snapshot "$REPO/skills" >"$source_skills_before" || {
	printf 'FAIL: could not snapshot source skills on entry\n' >&2
	exit 1
}
passed=0
fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}
ok() {
	passed=$((passed + 1))
	printf 'ok %d - %s\n' "$passed" "$*"
}
quiet() { "$@" >/dev/null 2>&1; }
mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %OLp "$1"; }
COPY_MARKER=".agent-skills-install"

skill_count="$(find "$REPO/skills" -mindepth 2 -maxdepth 2 -name SKILL.md | wc -l | tr -d ' ')"
dest="$HOME/.agents/skills"

# --- source integrity helper --------------------------------------------------
integrity_fixture="$WORK/source-integrity-fixture"
mkdir -p "$integrity_fixture/skill" "$integrity_fixture/removed"
printf 'original-bytes\n' >"$integrity_fixture/skill/SKILL.md"
chmod 644 "$integrity_fixture/skill/SKILL.md"
ln -s SKILL.md "$integrity_fixture/skill/link"
source_snapshot "$integrity_fixture" >"$WORK/fixture.before.json"
source_snapshot "$integrity_fixture" >"$WORK/fixture.same.json"
source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.same.json" ||
	fail "unchanged fixture reported source drift"
printf 'changed-bytes\n' >"$integrity_fixture/skill/SKILL.md"
source_snapshot "$integrity_fixture" >"$WORK/fixture.bytes.json"
if report="$(source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.bytes.json" 2>&1)"; then
	fail "source byte change was not reported"
fi
grep -qF 'changed: ./skill/SKILL.md' <<<"$report" || fail "source byte change was not identified"
printf 'original-bytes\n' >"$integrity_fixture/skill/SKILL.md"
chmod 755 "$integrity_fixture/skill/SKILL.md"
source_snapshot "$integrity_fixture" >"$WORK/fixture.mode.json"
if source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.mode.json" >/dev/null 2>&1; then
	fail "source mode change was not reported"
fi
chmod 644 "$integrity_fixture/skill/SKILL.md"
ln -sfn other-target "$integrity_fixture/skill/link"
source_snapshot "$integrity_fixture" >"$WORK/fixture.link.json"
if source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.link.json" >/dev/null 2>&1; then
	fail "source link target change was not reported"
fi
ln -sfn SKILL.md "$integrity_fixture/skill/link"
mkdir -p "$integrity_fixture/extra"
source_snapshot "$integrity_fixture" >"$WORK/fixture.added.json"
if source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.added.json" >/dev/null 2>&1; then
	fail "source path addition was not reported"
fi
rmdir "$integrity_fixture/removed"
source_snapshot "$integrity_fixture" >"$WORK/fixture.removed.json"
if source_drift_report "$WORK/fixture.before.json" "$WORK/fixture.removed.json" >/dev/null 2>&1; then
	fail "source path removal was not reported"
fi
rm -rf "$integrity_fixture" "$WORK/fixture.removed.json"
ok "source snapshot detects byte, mode, link-target and path drift without restoring fixture edits"

# --- fixture isolation --------------------------------------------------------
fixture_iso="$WORK/fixture-isolation"
outside_iso="$WORK/fixture-outside"
mkdir -p "$fixture_iso/dir" "$outside_iso"
printf 'outside-original\n' >"$outside_iso/SKILL.md"
chmod 600 "$outside_iso/SKILL.md"
ln -s "$outside_iso/SKILL.md" "$fixture_iso/dir/SKILL.md"
fixture_prepare_file "$fixture_iso" "dir/SKILL.md"
printf 'fixture-changed\n' >"$fixture_iso/dir/SKILL.md"
[ ! -L "$fixture_iso/dir/SKILL.md" ] && [ -f "$fixture_iso/dir/SKILL.md" ] ||
	fail "fixture symlink was not materialized as an independent regular file"
[ "$(cat "$fixture_iso/dir/SKILL.md")" = "fixture-changed" ] ||
	fail "fixture write did not update the materialized copy"
[ "$(cat "$outside_iso/SKILL.md")" = "outside-original" ] &&
	[ "$(mode_of "$outside_iso/SKILL.md")" = "600" ] ||
	fail "fixture write followed a symlink into an outside file"
ln -s "$outside_iso" "$fixture_iso/linkdir"
if quiet fixture_prepare_file "$fixture_iso" "linkdir/SKILL.md"; then
	fail "fixture accepted a symlinked ancestor directory"
fi
[ "$(cat "$outside_iso/SKILL.md")" = "outside-original" ] ||
	fail "rejected fixture ancestor wrote into an outside directory"
ok "writable fixtures materialize symlink files and reject symlink ancestor directories"

# --- validator --------------------------------------------------------------
python3 "$REPO/scripts/validate.py" >/dev/null || fail "validate.py reports problems"
ok "validate.py passes on the repository"

copy="$WORK/repo-copy"
mkdir -p "$copy"
(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "skills/tdd/SKILL.md"
printf -- '---\nname: tdd\ndescription: "x"\nargument-hint: "y"\n---\nbody\n' >"$copy/skills/tdd/SKILL.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted a broken skill"
printf '%s' "$errors" | grep -q "'argument-hint' is not portable" || fail "validate.py missed the non-portable key"
printf '%s' "$errors" | grep -q "needs 'Use when:' triggers" || fail "validate.py missed the missing triggers"
ok "validate.py rejects non-portable frontmatter and missing triggers"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "skills/tdd/SKILL.md"
# shellcheck disable=SC2016 # the backticks are literal Markdown
printf '\nLoad the `implement` skill.\n' >>"$copy/skills/tdd/SKILL.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted loading a user-invoked skill"
printf '%s' "$errors" | grep -q "loads user-invoked skill 'implement'" || fail "validate.py missed the user-invoked load"
ok "validate.py rejects a model-invoked skill loading a user-invoked one"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "skills/tdd/SKILL.md"
# shellcheck disable=SC2016 # the backticks are literal Markdown
printf '\nThen run `handoff`.\n' >>"$copy/skills/tdd/SKILL.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted a bare user-invoked name"
printf '%s' "$errors" | grep -q "refers to user-invoked skill as \`handoff\`" || fail "validate.py missed the bare name"
ok "validate.py rejects other wording that points a model-invoked skill at a user-invoked one"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" ".worktrees/stale-worker/NOTES.md"
printf '# Stale worker checkout\n\nSee [the moved doc](no-such-file.md).\n' >"$copy/.worktrees/stale-worker/NOTES.md"
quiet python3 "$copy/scripts/validate.py" || fail "validate.py tripped on a stale .worktrees checkout"
fixture_prepare_file "$copy" "AGENTS.md"
printf '\n[also gone](docs/no-such-doc.md)\n' >>"$copy/AGENTS.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted a broken link in a tracked doc"
printf '%s' "$errors" | grep -q "broken link 'docs/no-such-doc.md'" || fail "validate.py missed a broken link in a tracked doc"
ok "validate.py gates tracked docs and skips .worktrees/"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "instructions/AGENTS.md"
# shellcheck disable=SC2016 # the backticks are literal Markdown
printf '\n- Trigger: `native-web-search` (note: see docs).\n- Multi: `deleted-a`, (`deleted-b`); `/deleted-bullet-cmd`.\n' >>"$copy/instructions/AGENTS.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted deleted skill bullets in instructions/AGENTS.md"
printf '%s' "$errors" | grep -q "references unknown skill \`native-web-search\`" || fail "validate.py missed deleted skill bullet with second colon"
printf '%s' "$errors" | grep -q "references unknown skill \`deleted-a\`" || fail "validate.py missed deleted skill bullet with trailing comma"
printf '%s' "$errors" | grep -q "references unknown skill \`deleted-b\`" || fail "validate.py missed multiple deleted skill on bullet"
printf '%s' "$errors" | grep -q "references unknown skill \`/deleted-bullet-cmd\`" || fail "validate.py missed deleted slash skill on bullet"
ok "validate.py rejects deleted or unknown skill bullets in instructions/AGENTS.md"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "instructions/AGENTS.md"
# shellcheck disable=SC2016 # the backticks are literal Markdown
printf '\nAlso see `/deleted-cmd` anywhere in the section.\n' >>"$copy/instructions/AGENTS.md"
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted a deleted slash skill in instructions/AGENTS.md"
printf '%s' "$errors" | grep -q "references unknown skill \`/deleted-cmd\`" || fail "validate.py missed the deleted slash skill"
ok "validate.py rejects deleted or unknown slash skills anywhere in Coding skills"

(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$copy" && tar -xf -)
fixture_prepare_file "$copy" "instructions/AGENTS.md"
python3 - "$copy/instructions/AGENTS.md" <<'PY'
import sys
p = sys.argv[1]
with open(p, encoding="utf-8") as fh:
    text = fh.read()
text = text.split("## Coding skills", 1)[0] + "## Coding skills\n\n"
with open(p, "w", encoding="utf-8") as fh:
    fh.write(text)
PY
errors="$(python3 "$copy/scripts/validate.py" 2>&1)" && fail "validate.py accepted an empty Coding skills section"
printf '%s' "$errors" | grep -q "missing or empty '## Coding skills' section" || fail "validate.py missed empty Coding skills section"
ok "validate.py rejects missing or empty Coding skills section in instructions/AGENTS.md"

# --- default install ---------------------------------------------------------
quiet "$INSTALL" || fail "default install failed"
[ "$(find "$dest" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" = "$skill_count" ] ||
	fail "expected $skill_count symlinks in $dest"
for link in "$dest"/*; do
	[ -f "$link/SKILL.md" ] || fail "$link does not resolve to a skill"
done
ok "default install links every skill into ~/.agents/skills"

out="$("$INSTALL")"
printf '%s\n' "$out" | grep -q 'linked' && fail "re-running install relinked skills"
ok "re-running install is a no-op"

# --- collisions --------------------------------------------------------------
rm "$dest/tdd"
mkdir "$dest/tdd"
printf 'mine\n' >"$dest/tdd/SKILL.md"
quiet "$INSTALL" && fail "install overwrote a foreign directory without --force"
[ "$(cat "$dest/tdd/SKILL.md")" = "mine" ] || fail "foreign directory was modified"
ok "install refuses to replace a foreign entry and exits non-zero"

quiet "$INSTALL" --force || fail "install --force failed"
[ -L "$dest/tdd" ] || fail "--force did not link tdd"
backup="$(find "$XDG_STATE_HOME/agent-skills/backups" -path '*/tdd/SKILL.md' | head -n 1)"
[ -n "$backup" ] && [ "$(cat "$backup")" = "mine" ] || fail "--force did not back up the foreign entry"
ok "install --force backs up the foreign entry before replacing it"

# --- selection, dry run, guards -------------------------------------------------
quiet "$INSTALL" --target "$WORK/picked" --skills tdd,handoff || fail "--skills install failed"
[ "$(find "$WORK/picked" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" = "2" ] || fail "--skills installed the wrong set"
ok "--skills installs only the named skills"

quiet "$INSTALL" --target "$WORK/my dir" --skills tdd || fail "--target with space failed"
[ -L "$WORK/my dir/tdd" ] && [ -f "$WORK/my dir/tdd/SKILL.md" ] || fail "tdd not installed into path with space"
[ ! -e "$WORK/my" ] || fail "install split --target path with space into stray directory"
ok "--target handles paths with spaces"

quiet "$INSTALL" --skills nope && fail "--skills accepted an unknown skill"
ok "--skills rejects unknown skill names"

quiet "$INSTALL" --target "$WORK/dry" --dry-run --instructions "$WORK/dry.md" || fail "--dry-run failed"
[ ! -e "$WORK/dry" ] && [ ! -e "$WORK/dry.md" ] || fail "--dry-run changed the filesystem"
ok "--dry-run changes nothing"

repo_probe="$WORK/repo-probe"
mkdir -p "$repo_probe"
(cd "$REPO" && tar --exclude=.git --exclude=.worktrees -cf - .) | (cd "$repo_probe" && tar -xf -)
quiet "$repo_probe/scripts/install.sh" --target "$repo_probe/skills" && fail "install into the repository was allowed"
ln -s "$repo_probe" "$WORK/repo-link"
quiet "$repo_probe/scripts/install.sh" --target "$WORK/repo-link/nested" && fail "install through a symlink into the repository was allowed"
[ ! -e "$repo_probe/nested" ] || fail "install wrote into the repository"
ok "install refuses destinations that resolve inside the repository"

# --- copy mode ---------------------------------------------------------------
quiet "$INSTALL" --copy --target "$WORK/copies" || fail "--copy install failed"
[ -d "$WORK/copies/tdd" ] && [ ! -L "$WORK/copies/tdd" ] || fail "--copy did not copy"
[ -x "$WORK/copies/show-me-your-work/scripts/log.sh" ] || fail "--copy lost the executable bit"
fixture_prepare_file "$WORK/copies" "tdd/stale.txt"
printf 'stale\n' >"$WORK/copies/tdd/stale.txt"
quiet "$INSTALL" --copy --target "$WORK/copies" || fail "--copy refresh failed"
[ ! -e "$WORK/copies/tdd/stale.txt" ] || fail "--copy refresh kept stale files"
ok "--copy installs real directories and refreshes them on re-run"

mkdir "$WORK/copies/someone-elses"
quiet "$INSTALL" --uninstall --target "$WORK/copies" || fail "--uninstall of copies failed"
[ "$(ls "$WORK/copies")" = "someone-elses" ] || fail "--uninstall left copies or removed a foreign entry"
ok "--uninstall removes copies and leaves foreign entries"

# --- instructions block ------------------------------------------------------
agents_md="$WORK/codex/AGENTS.md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$agents_md" || fail "--instructions on a new file failed"
grep -qxF '<!-- agent-skills:begin -->' "$agents_md" || fail "block not written to a new file"
ok "--instructions creates the file and writes the block"

printf '# Mine\n\nKeep this.\n' >"$agents_md"
cp "$agents_md" "$WORK/original.md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$agents_md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$agents_md"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$agents_md")" = "1" ] || fail "block duplicated on re-run"
head -n 3 "$agents_md" | cmp -s - "$WORK/original.md" || fail "existing content was not preserved"
grep -qF 'prove-it-works' "$agents_md" || fail "snippet content missing"
grep -qF '## Coding skills' "$agents_md" || fail "coding skills heading missing"
! grep -qF '## Explaining permission requests' "$agents_md" || fail "retired permission explanation snippet still present"
grep -qF "Skill files: \`$WORK/t1/<name>/SKILL.md\`" "$agents_md" || fail "skill location line missing"
ok "--instructions is idempotent and preserves existing content"

quiet "$INSTALL" --uninstall --target "$WORK/t1" --instructions "$agents_md" || fail "--uninstall --instructions failed"
cmp -s "$agents_md" "$WORK/original.md" || fail "uninstall did not restore the original file"
ok "--uninstall --instructions restores the original file"

printf 'shared\n' >"$WORK/real.md"
ln -s "$WORK/real.md" "$WORK/linked.md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$WORK/linked.md"
if [ ! -L "$WORK/linked.md" ] || ! grep -qF 'agent-skills:end' "$WORK/real.md"; then
	fail "symlinked instruction file was replaced"
fi
ok "--instructions writes through a symlinked instruction file"

printf '<!-- agent-skills:begin -->\n' >"$WORK/broken.md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$WORK/broken.md" && fail "unbalanced markers were accepted"
ok "--instructions refuses unbalanced markers"

printf 'a\n<!-- agent-skills:end -->\nmine\n<!-- agent-skills:begin -->\nmore mine\n' >"$WORK/reversed.md"
cp "$WORK/reversed.md" "$WORK/reversed.orig"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$WORK/reversed.md" && fail "reversed markers were accepted"
quiet "$INSTALL" --uninstall --instructions "$WORK/reversed.md" && fail "reversed markers were accepted on uninstall"
cmp -s "$WORK/reversed.md" "$WORK/reversed.orig" || fail "a file with reversed markers was modified"
ok "--instructions refuses misordered markers and leaves the file untouched"

crlf="$WORK/crlf.md"
printf '# Mine\r\n' >"$crlf"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$crlf"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$crlf"
[ "$(grep -c 'agent-skills:begin' "$crlf")" = "1" ] || fail "CRLF file got a duplicated block"
[ "$(grep -c $'\r$' "$crlf")" = "$(wc -l <"$crlf" | tr -d ' ')" ] || fail "CRLF file got mixed line endings"
quiet "$INSTALL" --uninstall --instructions "$crlf"
[ "$(cat "$crlf")" = $'# Mine\r' ] || fail "uninstall did not restore the CRLF file"
ok "--instructions handles CRLF files without duplicating the block"

quiet "$INSTALL" || fail "reinstall before instructions-only uninstall failed"
printf 'x\n' >"$WORK/only.md"
quiet "$INSTALL" --target "$WORK/t1" --instructions "$WORK/only.md"
quiet "$INSTALL" --uninstall --instructions "$WORK/only.md" || fail "instructions-only uninstall failed"
[ "$(find "$dest" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" = "$skill_count" ] ||
	fail "instructions-only uninstall removed skills"
ok "--uninstall with only --instructions leaves installed skills alone"

# --- --instructions-only -----------------------------------------------------
pi_home="$WORK/pi-home"
mkdir -p "$pi_home"
quiet env HOME="$pi_home" "$INSTALL" --instructions-only "$WORK/pi-agents.md" --dry-run ||
	fail "--instructions-only --dry-run failed"
[ ! -e "$WORK/pi-agents.md" ] && [ ! -e "$pi_home/.agents" ] ||
	fail "--instructions-only --dry-run modified the filesystem"

printf '# Pi\n' >"$WORK/pi-agents.md"
quiet env HOME="$pi_home" "$INSTALL" --instructions-only "$WORK/pi-agents.md" ||
	fail "--instructions-only install failed"
grep -qxF '<!-- agent-skills:begin -->' "$WORK/pi-agents.md" ||
	fail "--instructions-only did not write managed block"
! grep -qF 'Skill files:' "$WORK/pi-agents.md" ||
	fail "--instructions-only should not write Skill files: line"
[ ! -e "$pi_home/.agents/skills" ] ||
	fail "--instructions-only created ~/.agents/skills"

quiet env HOME="$pi_home" "$INSTALL" --uninstall --instructions-only "$WORK/pi-agents.md" ||
	fail "--uninstall --instructions-only failed"
[ "$(cat "$WORK/pi-agents.md")" = "# Pi" ] ||
	fail "--uninstall --instructions-only did not remove managed block cleanly"
[ ! -e "$pi_home/.agents/skills" ] ||
	fail "--uninstall --instructions-only created ~/.agents/skills"
ok "--instructions-only writes and uninstalls the block without creating ~/.agents/skills"

ln -s "$REPO/skills/renamed-away" "$dest/renamed-away"
quiet "$INSTALL" || fail "install with a stale link failed"
[ ! -L "$dest/renamed-away" ] || fail "stale link to a removed skill was kept"
ok "install prunes links to skills that no longer exist"

ln -s "$WORK/nowhere" "$WORK/dangling-dest"
quiet "$INSTALL" --target "$WORK/dangling-dest" && fail "a dangling destination symlink was accepted"
[ ! -e "$WORK/nowhere" ] || fail "install followed a dangling destination"
ok "install refuses a dangling destination symlink"

# --- uninstall ---------------------------------------------------------------
mkdir "$dest/other-skill"
quiet "$INSTALL" --uninstall || fail "--uninstall failed"
[ "$(ls "$dest")" = "other-skill" ] || fail "--uninstall left links or removed a foreign entry"
ok "--uninstall removes only this repository's links"

# --- atomic skill and instruction replace ---------------------------------------
quiet "$INSTALL" --copy --target "$WORK/atomic-copies" --skills tdd || fail "atomic copy baseline failed"
fixture_prepare_file "$WORK/atomic-copies" "tdd/SKILL.md"
printf 'kept-bytes\n' >"$WORK/atomic-copies/tdd/SKILL.md"
real_cp="$(command -v cp)"
real_mv="$(command -v mv)"
mkdir -p "$WORK/bin"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
if [ "\$1" = "-R" ]; then
  echo "injected cp failure" >&2
  exit 1
fi
exec "$real_cp" "\$@"
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$WORK/atomic-copies" --skills tdd; then
  fail "copy refresh with failing cp exited 0"
fi
[ -f "$WORK/atomic-copies/tdd/SKILL.md" ] || fail "failed cp removed the skill path"
[ "$(cat "$WORK/atomic-copies/tdd/SKILL.md")" = "kept-bytes" ] || fail "failed cp changed SKILL.md bytes"
ok "failed cp leaves the previous skill bytes in place"

mkdir -p "$WORK/force-copy-fail/tdd"
printf 'foreign-kept\n' >"$WORK/force-copy-fail/tdd/SKILL.md"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --force --target "$WORK/force-copy-fail" --skills tdd; then
  fail "--copy --force with failing cp exited 0"
fi
[ -d "$WORK/force-copy-fail/tdd" ] || fail "--copy --force with failing cp removed the foreign skill directory"
[ "$(cat "$WORK/force-copy-fail/tdd/SKILL.md")" = "foreign-kept" ] || fail "--copy --force with failing cp changed the foreign bytes"
ok "--copy --force with failing cp leaves the foreign entry in place"

quiet "$INSTALL" --copy --target "$WORK/mixed" --skills tdd,handoff || fail "mixed copy baseline failed"
printf 'stale-tdd\n' >"$WORK/mixed/tdd/stale.txt"
fixture_prepare_file "$WORK/mixed" "handoff/SKILL.md"
printf 'keep-handoff\n' >"$WORK/mixed/handoff/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
for arg in "\$@"; do
  case "\$arg" in
    */handoff|*/handoff/|*/handoff/.) echo "injected handoff cp failure" >&2; exit 1 ;;
  esac
done
exec "$real_cp" "\$@"
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$WORK/mixed" --skills tdd,handoff; then
  fail "later copy failure exited 0"
fi
[ ! -e "$WORK/mixed/tdd/stale.txt" ] || fail "earlier swapped skill was rolled back or not refreshed"
[ -f "$WORK/mixed/handoff/SKILL.md" ] || fail "later failed cp removed the skill path"
[ "$(cat "$WORK/mixed/handoff/SKILL.md")" = "keep-handoff" ] || fail "later failed cp changed SKILL.md bytes"
ok "a later copy failure does not roll back an earlier swapped skill"

quiet "$INSTALL" --target "$WORK/atomic-links" --skills tdd || fail "link baseline failed"
ln -sfn "$REPO/skills/handoff" "$WORK/atomic-links/tdd"
before_link="$(readlink "$WORK/atomic-links/tdd")"
if AGENT_SKILLS_FAILPOINT=before-swap "$INSTALL" --target "$WORK/atomic-links" --skills tdd; then
  fail "before-swap failpoint exited 0"
fi
[ -L "$WORK/atomic-links/tdd" ] || fail "before-swap removed the existing symlink"
[ "$(readlink "$WORK/atomic-links/tdd")" = "$before_link" ] || fail "before-swap replaced the existing symlink"
find "$WORK/atomic-links" -name '.agent-skills-*' | grep -q . || fail "before-swap did not leave a stage"
ok "before-swap failpoint leaves the existing symlink in place"

quiet "$INSTALL" --target "$WORK/unchanged-link" --skills tdd || fail "unchanged link baseline failed"
out="$(AGENT_SKILLS_FAILPOINT=before-swap "$INSTALL" --target "$WORK/unchanged-link" --skills tdd)"
printf '%s\n' "$out" | grep -q 'unchanged' || fail "correct link re-run did not print unchanged"
printf '%s\n' "$out" | grep -q 'linked' && fail "correct link re-run replaced the link"
ok "correct link re-run stays unchanged"

printf 'keep-instructions\n' >"$WORK/atomic-agents.md"
chmod 640 "$WORK/atomic-agents.md"
before_bytes="$(cat "$WORK/atomic-agents.md")"
before_mode="$(stat -c %a "$WORK/atomic-agents.md" 2>/dev/null || stat -f %OLp "$WORK/atomic-agents.md")"
if AGENT_SKILLS_FAILPOINT=instructions-replace "$INSTALL" --instructions-only "$WORK/atomic-agents.md"; then
  fail "instructions-replace failpoint exited 0"
fi
[ "$(cat "$WORK/atomic-agents.md")" = "$before_bytes" ] || fail "instructions-replace changed instruction bytes"
[ "$(stat -c %a "$WORK/atomic-agents.md" 2>/dev/null || stat -f %OLp "$WORK/atomic-agents.md")" = "$before_mode" ] ||
  fail "instructions-replace changed instruction mode"
find "$WORK" -name '.agent-skills-instructions.*' | grep -q . || fail "instructions-replace did not leave a stage"
ok "instructions-replace failpoint leaves previous instruction bytes and mode"

printf 'shared-mode\n' >"$WORK/real-mode.md"
chmod 640 "$WORK/real-mode.md"
ln -s "$WORK/real-mode.md" "$WORK/linked-mode.md"
quiet "$INSTALL" --instructions-only "$WORK/linked-mode.md" || fail "symlink instruction update failed"
[ -L "$WORK/linked-mode.md" ] || fail "instruction update replaced the symlink"
grep -qF 'agent-skills:end' "$WORK/real-mode.md" || fail "instruction update did not write through the symlink"
[ "$(stat -c %a "$WORK/real-mode.md" 2>/dev/null || stat -f %OLp "$WORK/real-mode.md")" = "640" ] ||
  fail "instruction replace did not preserve mode"
ok "instructions write through a symlink and preserve mode"

if AGENT_SKILLS_FAILPOINT=before-swap "$INSTALL" --target "$WORK/dry-failpoint" --dry-run --skills tdd; then
  :
else
  fail "dry-run with before-swap failpoint exited non-zero"
fi
[ ! -e "$WORK/dry-failpoint" ] || fail "dry-run failpoint created a skill stage or destination"
if AGENT_SKILLS_FAILPOINT=instructions-replace "$INSTALL" --instructions-only "$WORK/dry-failpoint.md" --dry-run; then
  :
else
  fail "dry-run with instructions-replace failpoint exited non-zero"
fi
[ ! -e "$WORK/dry-failpoint.md" ] || fail "dry-run failpoint created an instruction file"
ok "dry-run writes nothing, including under a failpoint"

if AGENT_SKILLS_FAILPOINT=nope "$INSTALL" --target "$WORK/bad-failpoint" --skills tdd; then
  fail "unknown failpoint was accepted"
fi
[ ! -e "$WORK/bad-failpoint" ] || fail "unknown failpoint wrote a destination"
ok "unknown AGENT_SKILLS_FAILPOINT is an error and writes nothing"

if "$INSTALL" --help | grep -q AGENT_SKILLS_FAILPOINT; then
  fail "failpoint is documented in help"
fi
ok "AGENT_SKILLS_FAILPOINT is not in help text"

quiet "$INSTALL" --copy --target "$WORK/swap-fail" --skills tdd || fail "swap-fail baseline failed"
fixture_prepare_file "$WORK/swap-fail" "tdd/SKILL.md"
printf 'restore-me\n' >"$WORK/swap-fail/tdd/SKILL.md"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""
dest=""
for arg in "\$@"; do
  case "\$arg" in
    -*) ;;
    *) src="\$dest"; dest="\$arg" ;;
  esac
done
case "\$src" in
  */.agent-skills-stage.*|*/.agent-skills-link.*)
    case "\$dest" in
      */.agent-skills-*) ;;
      *) echo "injected mv failure" >&2; exit 1 ;;
    esac
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$WORK/swap-fail" --skills tdd; then
  fail "failed swap exited 0"
fi
[ -d "$WORK/swap-fail/tdd" ] || fail "failed swap did not restore the skill directory"
[ "$(cat "$WORK/swap-fail/tdd/SKILL.md")" = "restore-me" ] || fail "failed swap did not restore previous bytes"
ok "failed swap restores the previous skill name"

# --- missing instruction publication ------------------------------------------
missing_dir="$WORK/missing-instructions"
mkdir -p "$missing_dir"
missing_direct="$missing_dir/AGENTS.md"
if env AGENT_SKILLS_FAILPOINT=instructions-replace "$INSTALL" --instructions-only "$missing_direct"; then
	fail "instructions-replace failpoint on a missing target exited 0"
fi
[ ! -e "$missing_direct" ] && [ ! -L "$missing_direct" ] ||
	fail "failed first publication left a live instruction target"
missing_referent_dir="$missing_dir/referent-dir"
mkdir -p "$missing_referent_dir"
missing_referent="$missing_referent_dir/AGENTS.md"
missing_link="$missing_dir/link.md"
ln -s "$missing_referent" "$missing_link"
if env AGENT_SKILLS_FAILPOINT=instructions-replace "$INSTALL" --instructions-only "$missing_link"; then
	fail "instructions-replace failpoint through a dangling symlink exited 0"
fi
[ -L "$missing_link" ] || fail "failed first publication removed the instruction symlink"
[ "$(readlink "$missing_link")" = "$missing_referent" ] ||
	fail "failed first publication changed the instruction symlink"
[ ! -e "$missing_referent" ] || fail "failed first publication left the symlink referent behind"
ok "instructions-replace leaves missing targets absent and dangling symlinks intact"
(umask 022; quiet "$INSTALL" --instructions-only "$missing_direct") ||
	fail "retrying missing instruction target after failure failed"
[ -f "$missing_direct" ] || fail "retry did not create the direct instruction target"
[ "$(mode_of "$missing_direct")" = "644" ] || fail "new instruction target did not use umask mode 0644"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$missing_direct")" = "1" ] &&
	[ "$(grep -cxF '<!-- agent-skills:end -->' "$missing_direct")" = "1" ] ||
	fail "new instruction target did not get one complete block"
(umask 022; quiet "$INSTALL" --instructions-only "$missing_direct") ||
	fail "second install on direct instruction target failed"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$missing_direct")" = "1" ] ||
	fail "second install duplicated the direct instruction block"
(umask 022; quiet "$INSTALL" --instructions-only "$missing_link") ||
	fail "retrying symlinked missing instruction target failed"
[ -L "$missing_link" ] || fail "retry replaced the instruction symlink"
[ "$(readlink "$missing_link")" = "$missing_referent" ] || fail "retry changed the instruction symlink"
[ -f "$missing_referent" ] || fail "retry did not create the symlink referent"
[ "$(mode_of "$missing_referent")" = "644" ] || fail "new symlink referent did not use umask mode 0644"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$missing_referent")" = "1" ] &&
	[ "$(grep -cxF '<!-- agent-skills:end -->' "$missing_referent")" = "1" ] ||
	fail "new symlink referent did not get one complete block"
(umask 022; quiet "$INSTALL" --instructions-only "$missing_link") ||
	fail "second install through symlinked instruction target failed"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$missing_referent")" = "1" ] ||
	fail "second install duplicated the symlink referent block"
ok "missing instructions publish with umask 0644 and stay idempotent"
missing_uninstall="$missing_dir/uninstall-missing.md"
quiet "$INSTALL" --uninstall --instructions-only "$missing_uninstall" ||
	fail "uninstall of missing direct instruction target failed"
[ ! -e "$missing_uninstall" ] && [ ! -L "$missing_uninstall" ] ||
	fail "missing instruction uninstall created a target"
uninstall_link_referent="$missing_referent_dir/uninstall-target.md"
uninstall_link="$missing_dir/uninstall-link.md"
ln -s "$uninstall_link_referent" "$uninstall_link"
quiet "$INSTALL" --uninstall --instructions-only "$uninstall_link" ||
	fail "uninstall of dangling instruction symlink failed"
[ -L "$uninstall_link" ] || fail "missing instruction uninstall removed the symlink"
[ ! -e "$uninstall_link_referent" ] || fail "missing instruction uninstall created the referent"
ok "missing instruction uninstall is a no-op without creating targets"
dry_dir="$missing_dir/dry-run"
mkdir -p "$dry_dir"
quiet "$INSTALL" --instructions-only "$dry_dir/AGENTS.md" --dry-run ||
	fail "dry-run for a missing instruction target failed"
[ -z "$(ls -A "$dry_dir")" ] ||
	fail "dry-run created a stage or target for missing instructions"
ok "dry-run for missing instructions creates neither stage nor target"

# --- physical instruction paths ------------------------------------------------
paths="$WORK/physical-paths"
mkdir -p "$paths/a" "$paths/b/subdir"
ln -s ../b/subdir "$paths/a/link"
ln -s link/../AGENTS.md "$paths/a/instructions"
printf 'decoy a\n' >"$paths/a/AGENTS.md"
printf 'intended b\n\nkeep b\n' >"$paths/b/AGENTS.md"
chmod 600 "$paths/a/AGENTS.md"
chmod 640 "$paths/b/AGENTS.md"
decoy_bytes="$(cat "$paths/a/AGENTS.md")"
decoy_mode="$(mode_of "$paths/a/AGENTS.md")"
cp -p "$paths/b/AGENTS.md" "$paths/b/original.md"
original_link="$(readlink "$paths/a/link")"
original_instructions="$(readlink "$paths/a/instructions")"
quiet "$INSTALL" --instructions-only "$paths/a/instructions" ||
	fail "install through physical instruction symlink failed"
[ -L "$paths/a/link" ] && [ "$(readlink "$paths/a/link")" = "$original_link" ] ||
	fail "install changed the intermediate symlink"
[ -L "$paths/a/instructions" ] && [ "$(readlink "$paths/a/instructions")" = "$original_instructions" ] ||
	fail "install changed the instruction symlink"
[ "$(cat "$paths/a/AGENTS.md")" = "$decoy_bytes" ] &&
	[ "$(mode_of "$paths/a/AGENTS.md")" = "$decoy_mode" ] ||
	fail "install modified the logically resolved decoy AGENTS.md"
[ "$(mode_of "$paths/b/AGENTS.md")" = "640" ] ||
	fail "install through physical symlink did not preserve target mode"
grep -qxF 'intended b' "$paths/b/AGENTS.md" &&
	grep -qxF 'keep b' "$paths/b/AGENTS.md" &&
	grep -qxF '<!-- agent-skills:begin -->' "$paths/b/AGENTS.md" ||
	fail "install through physical symlink did not update only the intended target"
ok "physical instruction path updates only the intended target and preserves modes"
quiet "$INSTALL" --instructions-only "$paths/a/instructions" ||
	fail "reinstall through physical instruction symlink failed"
[ "$(grep -cxF '<!-- agent-skills:begin -->' "$paths/b/AGENTS.md")" = "1" ] ||
	fail "reinstall through physical symlink duplicated the block"
[ "$(cat "$paths/a/AGENTS.md")" = "$decoy_bytes" ] &&
	[ "$(mode_of "$paths/a/AGENTS.md")" = "$decoy_mode" ] ||
	fail "reinstall through physical symlink changed the decoy"
quiet "$INSTALL" --uninstall --instructions-only "$paths/a/instructions" ||
	fail "uninstall through physical instruction symlink failed"
cmp -s "$paths/b/AGENTS.md" "$paths/b/original.md" ||
	fail "uninstall through physical symlink did not restore the intended target"
[ "$(mode_of "$paths/b/AGENTS.md")" = "640" ] ||
	fail "uninstall through physical symlink changed the intended mode"
[ -L "$paths/a/link" ] && [ -L "$paths/a/instructions" ] ||
	fail "uninstall removed a symlink in the chain"
[ "$(cat "$paths/a/AGENTS.md")" = "$decoy_bytes" ] &&
	[ "$(mode_of "$paths/a/AGENTS.md")" = "$decoy_mode" ] ||
	fail "uninstall through physical symlink changed the decoy"
ok "physical instruction symlink reinstall and uninstall touch only the intended target"
rm "$paths/b/AGENTS.md"
quiet "$INSTALL" --instructions-only "$paths/a/instructions" ||
	fail "install through physical symlink with absent referent failed"
[ -f "$paths/b/AGENTS.md" ] || fail "install with absent referent did not create it under b"
[ -L "$paths/a/instructions" ] || fail "absent referent install removed the instruction symlink"
[ "$(cat "$paths/a/AGENTS.md")" = "$decoy_bytes" ] &&
	[ "$(mode_of "$paths/a/AGENTS.md")" = "$decoy_mode" ] ||
	fail "install with absent referent changed the decoy"
grep -qxF '<!-- agent-skills:begin -->' "$paths/b/AGENTS.md" ||
	fail "new target under b did not receive the block"
ok "install through physical symlink creates an absent final referent under b"
loop_dir="$paths/loop"
mkdir -p "$loop_dir"
printf 'untouched\n' >"$loop_dir/AGENTS.md"
cp -p "$loop_dir/AGENTS.md" "$loop_dir/original.md"
ln -s loop-b.md "$loop_dir/loop-a.md"
ln -s loop-a.md "$loop_dir/loop-b.md"
if quiet "$INSTALL" --instructions-only "$loop_dir/loop-a.md"; then
	fail "symlink loop was accepted"
fi
[ -L "$loop_dir/loop-a.md" ] && [ -L "$loop_dir/loop-b.md" ] ||
	fail "symlink loop handling replaced a link"
cmp -s "$loop_dir/AGENTS.md" "$loop_dir/original.md" ||
	fail "symlink loop handling changed a file"
unresolved_dir="$loop_dir/unresolved"
mkdir -p "$unresolved_dir"
printf 'untouched too\n' >"$unresolved_dir/AGENTS.md"
ln -s missing-dir/AGENTS.md "$unresolved_dir/link.md"
if quiet "$INSTALL" --instructions-only "$unresolved_dir/link.md"; then
	fail "unresolvable instruction symlink was accepted"
fi
[ -L "$unresolved_dir/link.md" ] ||
	fail "unresolvable instruction symlink handling removed the link"
[ ! -e "$unresolved_dir/missing-dir" ] ||
	fail "unresolvable instruction symlink created its missing directory"
[ "$(cat "$unresolved_dir/AGENTS.md")" = "untouched too" ] ||
	fail "unresolvable instruction symlink changed the decoy"
ok "instruction symlink loops and unresolvable chains fail without replacing files"

# --- invalid instruction ancestors --------------------------------------------
# Existing ancestors must be validated physically before any missing-target
# shortcut. These fixtures live under the suite's throwaway HOME.
printf 'keep unrelated\n' >"$HOME/unrelated.txt"
ln -s b "$HOME/a"
ln -s a "$HOME/b"
loop_snapshot="$(find "$HOME" -mindepth 1 | LC_ALL=C sort)"
for ancestor_mode in dry-run uninstall both install; do
	case "$ancestor_mode" in
		dry-run) ancestor_args=(--instructions-only "$HOME/a/AGENTS.md" --dry-run) ;;
		uninstall) ancestor_args=(--instructions-only "$HOME/a/AGENTS.md" --uninstall) ;;
		both) ancestor_args=(--instructions-only "$HOME/a/AGENTS.md" --uninstall --dry-run) ;;
		install) ancestor_args=(--instructions-only "$HOME/a/AGENTS.md") ;;
	esac
	if out="$("$INSTALL" "${ancestor_args[@]}" 2>&1)"; then
		fail "intermediate symlink loop was accepted in $ancestor_mode mode"
	fi
	[ -n "$out" ] || fail "intermediate symlink loop in $ancestor_mode mode gave no diagnostic"
done
[ "$(find "$HOME" -mindepth 1 | LC_ALL=C sort)" = "$loop_snapshot" ] ||
	fail "intermediate symlink loop failure changed the filesystem"
[ -L "$HOME/a" ] && [ "$(readlink "$HOME/a")" = "b" ] &&
	[ -L "$HOME/b" ] && [ "$(readlink "$HOME/b")" = "a" ] ||
	fail "intermediate symlink loop failure changed a link"
ok "intermediate symlink loops fail with diagnostics in every mode without writes"

rm -f "$HOME/a" "$HOME/b"
printf 'regular intermediate\n' >"$HOME/regular"
regular_snapshot="$(find "$HOME" -mindepth 1 | LC_ALL=C sort)"
for ancestor_mode in dry-run uninstall both install; do
	case "$ancestor_mode" in
		dry-run) ancestor_args=(--instructions-only "$HOME/regular/AGENTS.md" --dry-run) ;;
		uninstall) ancestor_args=(--instructions-only "$HOME/regular/AGENTS.md" --uninstall) ;;
		both) ancestor_args=(--instructions-only "$HOME/regular/AGENTS.md" --uninstall --dry-run) ;;
		install) ancestor_args=(--instructions-only "$HOME/regular/AGENTS.md") ;;
	esac
	if out="$("$INSTALL" "${ancestor_args[@]}" 2>&1)"; then
		fail "regular-file intermediate was accepted in $ancestor_mode mode"
	fi
	[ -n "$out" ] || fail "regular-file intermediate in $ancestor_mode mode gave no diagnostic"
done
[ "$(find "$HOME" -mindepth 1 | LC_ALL=C sort)" = "$regular_snapshot" ] ||
	fail "regular-file intermediate failure changed the filesystem"
[ -f "$HOME/regular" ] && [ "$(cat "$HOME/regular")" = "regular intermediate" ] ||
	fail "regular-file intermediate failure changed the regular file"
ok "regular-file instruction ancestors fail with diagnostics in every mode without writes"
rm -f "$HOME/regular" "$HOME/unrelated.txt"

# Genuinely missing parents and leaves remain valid missing-target no-ops in
# dry-run and uninstall, while a real install still creates the intended file.
missing_parent_dir="$HOME/missing-ancestor"
missing_parent="$missing_parent_dir/AGENTS.md"
if ! out="$("$INSTALL" --instructions-only "$missing_parent" --dry-run 2>&1)"; then
	fail "dry-run failed for a genuinely missing parent: $out"
fi
[ ! -e "$missing_parent_dir" ] && [ ! -L "$missing_parent_dir" ] ||
	fail "dry-run created a genuinely missing parent"
quiet "$INSTALL" --instructions-only "$missing_parent" --uninstall ||
	fail "uninstall failed for a genuinely missing parent"
[ ! -e "$missing_parent_dir" ] && [ ! -L "$missing_parent_dir" ] ||
	fail "uninstall created a genuinely missing parent"
missing_leaf_dir="$HOME/missing-leaf"
mkdir -p "$missing_leaf_dir"
missing_leaf="$missing_leaf_dir/AGENTS.md"
quiet "$INSTALL" --instructions-only "$missing_leaf" --dry-run ||
	fail "dry-run failed for a genuinely missing leaf"
quiet "$INSTALL" --instructions-only "$missing_leaf" --uninstall ||
	fail "uninstall failed for a genuinely missing leaf"
[ -z "$(ls -A "$missing_leaf_dir")" ] ||
	fail "dry-run or uninstall wrote for a genuinely missing leaf"
quiet "$INSTALL" --instructions-only "$missing_parent" ||
	fail "normal install failed for a genuinely missing parent"
[ -f "$missing_parent" ] &&
	grep -qxF '<!-- agent-skills:begin -->' "$missing_parent" &&
	grep -qxF '<!-- agent-skills:end -->' "$missing_parent" ||
	fail "normal install did not create the intended file for a missing parent"
ok "missing instruction parents and leaves stay no-ops in dry-run and uninstall and install normally"

# Components and paths beyond the filesystem limits must fail as invalid
# traversal, not be mistaken for missing targets by test -e/-L.
limit_dir="$HOME/path-limits"
mkdir -p "$limit_dir"
printf 'keep limit fixture\n' >"$limit_dir/keep.txt"
long_component="$(printf 'n%.0s' {1..256})"
for limit_kind in intermediate final missing-final; do
	case "$limit_kind" in
		intermediate) limit_path="$limit_dir/$long_component/AGENTS.md" ;;
		final) limit_path="$limit_dir/$long_component" ;;
		missing-final) limit_path="$limit_dir/missing/$long_component" ;;
	esac
	limit_snapshot="$(find "$limit_dir" -mindepth 1 | LC_ALL=C sort)"
	for limit_mode in dry-run uninstall both install; do
		case "$limit_mode" in
			dry-run) limit_args=(--instructions-only "$limit_path" --dry-run) ;;
			uninstall) limit_args=(--instructions-only "$limit_path" --uninstall) ;;
			both) limit_args=(--instructions-only "$limit_path" --uninstall --dry-run) ;;
			install) limit_args=(--instructions-only "$limit_path") ;;
		esac
		if out="$("$INSTALL" "${limit_args[@]}" 2>&1)"; then
			fail "$limit_kind overlong instruction path was accepted in $limit_mode mode"
		fi
		[ -n "$out" ] || fail "$limit_kind overlong instruction path in $limit_mode mode gave no diagnostic"
	done
	[ "$(find "$limit_dir" -mindepth 1 | LC_ALL=C sort)" = "$limit_snapshot" ] ||
		fail "$limit_kind overlong instruction path failure changed the filesystem"
done
limit_path_max="$(LC_ALL=C getconf PATH_MAX "$limit_dir" 2>/dev/null || true)"
case "$limit_path_max" in
	'' | *[!0-9]*) limit_path_max=4096 ;;
esac
limit_segment="$(printf 'p%.0s' {1..32})"
limit_long_path="$limit_dir/missing"
while [ "${#limit_long_path}" -lt "$limit_path_max" ]; do
	limit_long_path="$limit_long_path/$limit_segment"
done
limit_long_path="$limit_long_path/AGENTS.md"
limit_snapshot="$(find "$limit_dir" -mindepth 1 | LC_ALL=C sort)"
for limit_mode in dry-run uninstall; do
	if out="$("$INSTALL" --instructions-only "$limit_long_path" "--$limit_mode" 2>&1)"; then
		fail "overlong instruction path was accepted in $limit_mode mode"
	fi
	[ -n "$out" ] || fail "overlong instruction path in $limit_mode mode gave no diagnostic"
done
[ "$(find "$limit_dir" -mindepth 1 | LC_ALL=C sort)" = "$limit_snapshot" ] ||
	fail "overlong instruction path failure changed the filesystem"
rm -rf "$limit_dir"
ok "overlong instruction components and paths fail with diagnostics in every mode without writes"

# Trailing slash in a link target requires a directory; it is not decorative.
trailing_paths="$paths/trailing"
mkdir -p "$trailing_paths/regular" "$trailing_paths/absent"
printf 'keep regular\n' >"$trailing_paths/regular/AGENTS.md"
chmod 640 "$trailing_paths/regular/AGENTS.md"
cp -p "$trailing_paths/regular/AGENTS.md" "$trailing_paths/regular/original.md"
ln -s AGENTS.md/ "$trailing_paths/regular/instructions"
if quiet "$INSTALL" --instructions-only "$trailing_paths/regular/instructions"; then
	fail "instruction symlink target with a trailing slash to a regular file was accepted"
fi
[ -L "$trailing_paths/regular/instructions" ] &&
	[ "$(readlink "$trailing_paths/regular/instructions")" = "AGENTS.md/" ] ||
	fail "trailing slash rejection changed the instruction symlink"
cmp -s "$trailing_paths/regular/AGENTS.md" "$trailing_paths/regular/original.md" ||
	fail "trailing slash rejection changed the regular instruction target"
ln -s AGENTS.md/ "$trailing_paths/absent/instructions"
if quiet "$INSTALL" --instructions-only "$trailing_paths/absent/instructions"; then
	fail "instruction symlink target with a trailing slash to a missing path was accepted"
fi
[ -L "$trailing_paths/absent/instructions" ] &&
	[ "$(readlink "$trailing_paths/absent/instructions")" = "AGENTS.md/" ] ||
	fail "trailing slash rejection changed the dangling instruction symlink"
[ ! -e "$trailing_paths/absent/AGENTS.md" ] && [ ! -L "$trailing_paths/absent/AGENTS.md" ] ||
	fail "trailing slash rejection created the absent instruction target"
ok "instruction symlink targets with a trailing slash fail without replacing files"

# Newline-bearing input paths and symlink contents are refused before replacement.
newline_paths="$paths/newline"
mkdir -p "$newline_paths/direct" "$newline_paths/link" "$newline_paths/embedded" \
	"$newline_paths/intermediate/a" "$newline_paths/intermediate/b/subdir" \
	"$newline_paths/component" "$newline_paths/component/"$'\n'"dir"
newline_direct_decoy="$newline_paths/direct/AGENTS.md"
newline_direct_target="$newline_paths/direct/"$'AGENTS.md\n'
printf 'decoy direct\n' >"$newline_direct_decoy"
printf 'newline direct target\n' >"$newline_direct_target"
chmod 600 "$newline_direct_decoy"
chmod 640 "$newline_direct_target"
cp -p "$newline_direct_decoy" "$newline_paths/direct/decoy.orig"
cp -p "$newline_direct_target" "$newline_paths/direct/target.orig"
if quiet "$INSTALL" --instructions-only "$newline_direct_target"; then
	fail "direct instruction path with a trailing newline was accepted"
fi
if quiet "$INSTALL" --uninstall --instructions-only "$newline_direct_target"; then
	fail "uninstall of direct instruction path with a trailing newline was accepted"
fi
cmp -s "$newline_direct_decoy" "$newline_paths/direct/decoy.orig" &&
	[ "$(mode_of "$newline_direct_decoy")" = "600" ] ||
	fail "direct newline refusal changed the decoy"
cmp -s "$newline_direct_target" "$newline_paths/direct/target.orig" &&
	[ "$(mode_of "$newline_direct_target")" = "640" ] ||
	fail "direct newline refusal changed the newline target"
newline_component_decoy="$newline_paths/component/AGENTS.md"
newline_component_target="$newline_paths/component/"$'\n'"dir/AGENTS.md"
printf 'component decoy\n' >"$newline_component_decoy"
printf 'component target\n' >"$newline_component_target"
cp -p "$newline_component_decoy" "$newline_paths/component/decoy.orig"
cp -p "$newline_component_target" "$newline_paths/component/target.orig"
if quiet "$INSTALL" --instructions-only "$newline_component_target"; then
	fail "instruction path with a newline in an intermediate component was accepted"
fi
cmp -s "$newline_component_decoy" "$newline_paths/component/decoy.orig" &&
	cmp -s "$newline_component_target" "$newline_paths/component/target.orig" ||
	fail "intermediate newline path refusal changed a file"
newline_decoy="$newline_paths/link/AGENTS.md"
newline_link="$newline_paths/link/instructions"
printf 'decoy link\n' >"$newline_decoy"
chmod 600 "$newline_decoy"
cp -p "$newline_decoy" "$newline_paths/link/decoy.orig"
ln -s $'AGENTS.md\n' "$newline_link"
if quiet "$INSTALL" --instructions-only "$newline_link"; then
	fail "instruction symlink target with a trailing newline was accepted"
fi
if quiet "$INSTALL" --uninstall --instructions-only "$newline_link"; then
	fail "uninstall of instruction symlink target with a trailing newline was accepted"
fi
[ -L "$newline_link" ] || fail "trailing newline symlink refusal removed the symlink"
[ "$(readlink "$newline_link"; printf x)" = $'AGENTS.md\n\nx' ] ||
	fail "trailing newline symlink refusal changed the symlink target"
cmp -s "$newline_decoy" "$newline_paths/link/decoy.orig" &&
	[ "$(mode_of "$newline_decoy")" = "600" ] ||
	fail "trailing newline symlink refusal changed the decoy"
newline_embedded_target="$newline_paths/embedded/"$'AGENTS\n.md'
newline_embedded_link="$newline_paths/embedded/instructions"
printf 'embedded target\n' >"$newline_embedded_target"
chmod 640 "$newline_embedded_target"
cp -p "$newline_embedded_target" "$newline_paths/embedded/original.md"
ln -s $'AGENTS\n.md' "$newline_embedded_link"
if quiet "$INSTALL" --instructions-only "$newline_embedded_link"; then
	fail "instruction symlink target containing a newline was accepted"
fi
[ -L "$newline_embedded_link" ] || fail "embedded newline symlink refusal removed the link"
cmp -s "$newline_embedded_target" "$newline_paths/embedded/original.md" &&
	[ "$(mode_of "$newline_embedded_target")" = "640" ] ||
	fail "embedded newline symlink refusal changed the target"
newline_intermediate="$newline_paths/intermediate"
printf 'decoy intermediate a\n' >"$newline_intermediate/a/AGENTS.md"
printf 'intended intermediate b\n' >"$newline_intermediate/b/AGENTS.md"
chmod 600 "$newline_intermediate/a/AGENTS.md"
chmod 640 "$newline_intermediate/b/AGENTS.md"
cp -p "$newline_intermediate/a/AGENTS.md" "$newline_intermediate/a-original.md"
cp -p "$newline_intermediate/b/AGENTS.md" "$newline_intermediate/b-original.md"
ln -s $'../b/subdir\n' "$newline_intermediate/a/link"
ln -s link/../AGENTS.md "$newline_intermediate/a/instructions"
if quiet "$INSTALL" --instructions-only "$newline_intermediate/a/instructions"; then
	fail "instruction symlink chain with a newline in an intermediate target was accepted"
fi
[ -L "$newline_intermediate/a/link" ] &&
	[ "$(readlink "$newline_intermediate/a/link"; printf x)" = $'../b/subdir\n\nx' ] ||
	fail "intermediate newline symlink refusal changed the intermediate link"
[ -L "$newline_intermediate/a/instructions" ] &&
	[ "$(readlink "$newline_intermediate/a/instructions"; printf x)" = $'link/../AGENTS.md\nx' ] ||
	fail "intermediate newline symlink refusal changed the instruction link"
cmp -s "$newline_intermediate/a/AGENTS.md" "$newline_intermediate/a-original.md" &&
	[ "$(mode_of "$newline_intermediate/a/AGENTS.md")" = "600" ] ||
	fail "intermediate newline symlink refusal changed the decoy"
cmp -s "$newline_intermediate/b/AGENTS.md" "$newline_intermediate/b-original.md" &&
	[ "$(mode_of "$newline_intermediate/b/AGENTS.md")" = "640" ] ||
	fail "intermediate newline symlink refusal changed the intended target"
ok "newline-bearing instruction paths and symlink targets are refused without replacement"

if [ "$(id -u)" -eq 0 ]; then
	ok "unsearchable instruction traversal check skipped as root"
else
	unsearchable="$paths/unsearchable"
	mkdir -p "$unsearchable/denied"
	printf 'keep target\n' >"$unsearchable/AGENTS.md"
	chmod 640 "$unsearchable/AGENTS.md"
	cp -p "$unsearchable/AGENTS.md" "$unsearchable/original.md"
	ln -s denied/../AGENTS.md "$unsearchable/instructions"
	chmod 000 "$unsearchable/denied"
	if quiet "$INSTALL" --instructions-only "$unsearchable/instructions"; then
		chmod 700 "$unsearchable/denied"
		fail "instruction symlink traversal through an unsearchable directory was accepted"
	fi
	if quiet "$INSTALL" --instructions-only "$unsearchable/denied/../AGENTS.md"; then
		chmod 700 "$unsearchable/denied"
		fail "direct instruction path through an unsearchable directory was accepted"
	fi
	for traversal_flag in --dry-run --uninstall; do
		if out="$("$INSTALL" --instructions-only "$unsearchable/denied/../AGENTS.md" "$traversal_flag" 2>&1)"; then
			chmod 700 "$unsearchable/denied"
			fail "unsearchable instruction traversal was accepted with $traversal_flag"
		fi
		[ -n "$out" ] || {
			chmod 700 "$unsearchable/denied"
			fail "unsearchable instruction traversal with $traversal_flag gave no diagnostic"
		}
	done
	chmod 700 "$unsearchable/denied"
	[ -L "$unsearchable/instructions" ] &&
		[ "$(readlink "$unsearchable/instructions")" = "denied/../AGENTS.md" ] ||
		fail "unsearchable traversal rejection changed the instruction symlink"
	cmp -s "$unsearchable/AGENTS.md" "$unsearchable/original.md" ||
		fail "unsearchable traversal rejection changed the intended target"
	ok "instruction paths fail through unsearchable directories without replacement"
fi

# --- exact destination and private copy stage --------------------------------
real_cp="$(command -v cp)"
real_mv="$(command -v mv)"

# R2: a directory appearing just before copy publication must not swallow the stage.
exact_copy="$WORK/exact-copy"
quiet "$INSTALL" --copy --target "$exact_copy" --skills tdd || fail "exact copy baseline failed"
fixture_prepare_file "$exact_copy" "tdd/SKILL.md"
printf 'previous-bytes\n' >"$exact_copy/tdd/SKILL.md"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  */.agent-skills-stage.*)
    case "\$dest" in
      */tdd)
        mkdir "\$dest" && printf 'unexpected-entry\n' >"\$dest/sentinel"
        ;;
    esac
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
out="$(PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$exact_copy" --skills tdd 2>&1)" &&
	fail "publication into an unexpected directory exited 0"
[ -d "$exact_copy/tdd" ] || fail "unexpected publication directory was not preserved"
[ "$(cat "$exact_copy/tdd/sentinel" 2>/dev/null)" = "unexpected-entry" ] ||
	fail "unexpected publication entry was modified"
find "$exact_copy/tdd" -mindepth 1 -maxdepth 1 ! -name sentinel | grep -q . &&
	fail "publication left a nested stage inside the unexpected directory"
recovery="$(printf '%s\n' "$out" | sed -n 's/.*retained at \(.*\)$/\1/p' | head -n 1)"
[ -n "$recovery" ] && [ "$(cat "$recovery/SKILL.md" 2>/dev/null)" = "previous-bytes" ] ||
	fail "previous copy was not retained at a reported recovery path"
ok "copy publication rejects an unexpected directory and reports the previous copy"

# R2: a directory appearing during rollback must not swallow the previous copy.
exact_rollback="$WORK/exact-rollback"
quiet "$INSTALL" --copy --target "$exact_rollback" --skills tdd || fail "rollback baseline failed"
fixture_prepare_file "$exact_rollback" "tdd/SKILL.md"
printf 'rollback-previous\n' >"$exact_rollback/tdd/SKILL.md"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  */.agent-skills-stage.*) echo "injected publish failure" >&2; exit 1 ;;
  */.agent-skills-aside.*|*/.agent-skills-aside.*/previous)
    mkdir "\$dest" && printf 'rollback-unexpected\n' >"\$dest/sentinel"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
out="$(PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$exact_rollback" --skills tdd 2>&1)" &&
	fail "rollback into an unexpected directory exited 0"
[ "$(cat "$exact_rollback/tdd/sentinel" 2>/dev/null)" = "rollback-unexpected" ] ||
	fail "rollback modified the unexpected directory"
find "$exact_rollback/tdd" -mindepth 1 -maxdepth 1 ! -name sentinel | grep -q . &&
	fail "rollback left a nested aside directory"
recovery="$(printf '%s\n' "$out" | sed -n 's/.*retained at \(.*\)$/\1/p' | head -n 1)"
[ -n "$recovery" ] && [ "$(cat "$recovery/SKILL.md" 2>/dev/null)" = "rollback-previous" ] ||
	fail "rollback did not retain the previous copy at a reported recovery path"
ok "rollback rejects an unexpected directory and reports the previous copy"

# R2: exact-target semantics also apply to links and instructions.
exact_link="$WORK/exact-link"
quiet "$INSTALL" --target "$exact_link" --skills tdd || fail "link baseline failed"
ln -sfn "$REPO/skills/handoff" "$exact_link/tdd"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  */.agent-skills-link.*)
    mkdir "\$dest" && printf 'link-unexpected\n' >"\$dest/sentinel"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
out="$(PATH="$WORK/bin:$PATH" "$INSTALL" --target "$exact_link" --skills tdd 2>&1)" &&
	fail "link publication into an unexpected directory exited 0"
[ "$(cat "$exact_link/tdd/sentinel" 2>/dev/null)" = "link-unexpected" ] ||
	fail "link publication modified the unexpected directory"
find "$exact_link/tdd" -mindepth 1 -maxdepth 1 ! -name sentinel | grep -q . &&
	fail "link publication left a nested stage"
recovery="$(printf '%s\n' "$out" | sed -n 's/.*retained at \(.*\)$/\1/p' | head -n 1)"
[ -n "$recovery" ] && [ -L "$recovery" ] && [ "$(readlink "$recovery")" = "$REPO/skills/handoff" ] ||
	fail "link publication did not retain the previous link at a reported recovery path"
ok "link publication rejects an unexpected directory and reports the previous link"

exact_md="$WORK/exact-instructions.md"
printf 'instruction-previous\n' >"$exact_md"
chmod 640 "$exact_md"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  */.agent-skills-instructions.*)
    if [ -e "\$dest" ] && [ ! -d "\$dest" ]; then mv "\$dest" "\$dest.concurrent"; fi
    mkdir "\$dest" && printf 'instruction-unexpected\n' >"\$dest/sentinel"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
out="$(PATH="$WORK/bin:$PATH" "$INSTALL" --instructions-only "$exact_md" 2>&1)" &&
	fail "instruction publication into an unexpected directory exited 0"
[ "$(cat "$exact_md/sentinel" 2>/dev/null)" = "instruction-unexpected" ] ||
	fail "instruction publication modified the unexpected directory"
find "$exact_md" -mindepth 1 -maxdepth 1 ! -name sentinel | grep -q . &&
	fail "instruction publication left a nested stage"
recovery="$(printf '%s\n' "$out" | sed -n 's/.*retained at \(.*\)$/\1/p' | head -n 1)"
[ -n "$recovery" ] && [ "$(cat "$recovery" 2>/dev/null)" = "instruction-previous" ] &&
	[ "$(mode_of "$recovery")" = "640" ] ||
	fail "instruction publication did not retain the previous file and mode at a reported recovery path"
ok "instruction publication rejects an unexpected directory and reports the previous file"

# R2: a concurrent destination replacement before the aside operation must not be deleted.
exact_before_aside="$WORK/exact-before-aside"
quiet "$INSTALL" --copy --target "$exact_before_aside" --skills tdd ||
	fail "before-aside baseline failed"
fixture_prepare_file "$exact_before_aside" "tdd/SKILL.md"
printf 'before-aside-previous\n' >"$exact_before_aside/tdd/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
"$real_cp" "\$@" || exit 1
case "\$*" in
  *skills/tdd/.*)
    rm -rf "$exact_before_aside/tdd"
    mkdir "$exact_before_aside/tdd"
    printf 'foreign-before-aside\n' >"$exact_before_aside/tdd/sentinel"
    ;;
esac
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$exact_before_aside" --skills tdd >/dev/null 2>&1; then
	fail "a destination replaced before the aside operation exited 0"
fi
[ -d "$exact_before_aside/tdd" ] &&
	[ "$(cat "$exact_before_aside/tdd/sentinel" 2>/dev/null)" = "foreign-before-aside" ] ||
	fail "the unexpected destination replacement was modified or deleted"
[ -z "$(find "$exact_before_aside" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "destination replacement left temporary stages behind"
ok "a destination replacement before the aside operation is left intact and fails"

# R2: a destination appearing where none existed before staging must not be deleted.
exact_before_aside_absent="$WORK/exact-before-aside-absent"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
"$real_cp" "\$@" || exit 1
case "\$*" in
  *skills/tdd/.*)
    mkdir -p "$exact_before_aside_absent/tdd"
    printf 'appeared-before-aside\n' >"$exact_before_aside_absent/tdd/sentinel"
    ;;
esac
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$exact_before_aside_absent" --skills tdd >/dev/null 2>&1; then
	fail "a destination appearing before the aside operation exited 0"
fi
[ -d "$exact_before_aside_absent/tdd" ] &&
	[ "$(cat "$exact_before_aside_absent/tdd/sentinel" 2>/dev/null)" = "appeared-before-aside" ] ||
	fail "the destination entry that appeared before the aside operation was modified or deleted"
[ -z "$(find "$exact_before_aside_absent" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "appearing destination left temporary stages behind"
ok "a destination appearing before the aside operation is left intact and fails"

# R2: replacing the destination inside the aside move restores it intact and fails.
exact_displaced="$WORK/exact-displaced"
quiet "$INSTALL" --copy --target "$exact_displaced" --skills tdd ||
	fail "displaced baseline failed"
fixture_prepare_file "$exact_displaced" "tdd/SKILL.md"
printf 'displaced-previous\n' >"$exact_displaced/tdd/SKILL.md"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  "$exact_displaced/tdd")
    rm -rf "\$src"
    mkdir "\$src"
    printf 'displaced-unexpected\n' >"\$src/sentinel"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$exact_displaced" --skills tdd >/dev/null 2>&1; then
	fail "a destination replaced during the aside move exited 0"
fi
[ -d "$exact_displaced/tdd" ] &&
	[ "$(cat "$exact_displaced/tdd/sentinel" 2>/dev/null)" = "displaced-unexpected" ] ||
	fail "the entry displaced during the aside move was deleted instead of restored"
[ -z "$(find "$exact_displaced" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "displaced destination replacement left temporary stages behind"
ok "a destination replaced during the aside move is restored intact and fails"

# R2: instruction destination identity is checked before the aside move too.
exact_md_replaced="$WORK/exact-instructions-replaced"
mkdir -p "$exact_md_replaced"
exact_md_replaced_file="$exact_md_replaced/AGENTS.md"
printf 'instruction-before-replace\n' >"$exact_md_replaced_file"
chmod 640 "$exact_md_replaced_file"
cat >"$WORK/bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  "$exact_md_replaced_file")
    rm -f "\$src"
    mkdir "\$src"
    printf 'instruction-replaced-unexpected\n' >"\$src/sentinel"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$WORK/bin/mv"
if PATH="$WORK/bin:$PATH" "$INSTALL" --instructions-only "$exact_md_replaced_file" >/dev/null 2>&1; then
	fail "an instruction destination replaced during the aside move exited 0"
fi
[ -d "$exact_md_replaced_file" ] &&
	[ "$(cat "$exact_md_replaced_file/sentinel" 2>/dev/null)" = "instruction-replaced-unexpected" ] ||
	fail "the replaced instruction destination was modified or deleted"
[ -z "$(find "$exact_md_replaced" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "instruction destination replacement left temporary stages behind"
ok "an instruction destination replaced during the aside move is restored intact and fails"

# R3: an instruction staging path replaced by a symlink must not be written or published.
instr_sub_dir="$WORK/instructions-stage-substitution"
mkdir -p "$instr_sub_dir"
instr_sub_target="$instr_sub_dir/AGENTS.md"
printf 'instruction-previous-bytes\n' >"$instr_sub_target"
chmod 640 "$instr_sub_target"
instr_sub_outside="$WORK/outside-instructions-target.md"
printf 'outside-instruction-bytes\n' >"$instr_sub_outside"
chmod 644 "$instr_sub_outside"
real_awk="$(command -v awk)"
instr_awk_bin="$WORK/instr-awk-bin"
mkdir -p "$instr_awk_bin"
cat >"$instr_awk_bin/awk" <<EOF
#!/bin/sh
for stage in "$instr_sub_dir"/.agent-skills-instructions.*; do
  [ -e "\$stage" ] || [ -L "\$stage" ] || continue
  rm -f "\$stage"
  ln -s "$instr_sub_outside" "\$stage"
done
exec "$real_awk" "\$@"
EOF
chmod +x "$instr_awk_bin/awk"
if PATH="$instr_awk_bin:$PATH" "$INSTALL" --instructions-only "$instr_sub_target" >/dev/null 2>&1; then
	fail "substituted instruction staging published successfully"
fi
[ ! -L "$instr_sub_target" ] && [ -f "$instr_sub_target" ] ||
	fail "substituted instruction staging replaced the live instruction file"
[ "$(cat "$instr_sub_target")" = "instruction-previous-bytes" ] &&
	[ "$(mode_of "$instr_sub_target")" = "640" ] ||
	fail "substituted instruction staging changed the live instruction bytes or mode"
[ "$(cat "$instr_sub_outside")" = "outside-instruction-bytes" ] &&
	[ "$(mode_of "$instr_sub_outside")" = "644" ] ||
	fail "substituted instruction staging wrote through the symlink to an external file"
ok "substituted instruction staging is refused without outside writes or replacing the live file"

# Remove the publication faults and verify normal refresh still succeeds.
quiet "$INSTALL" --copy --target "$WORK/exact-refresh" --skills tdd,show-me-your-work ||
	fail "normal exact-target baseline failed"
printf 'stale\n' >"$WORK/exact-refresh/tdd/stale.txt"
quiet "$INSTALL" --copy --target "$WORK/exact-refresh" --skills tdd,show-me-your-work ||
	fail "normal exact-target refresh failed"
[ ! -e "$WORK/exact-refresh/tdd/stale.txt" ] || fail "normal refresh kept stale files"
[ -x "$WORK/exact-refresh/show-me-your-work/scripts/log.sh" ] ||
	fail "normal refresh lost executable bits"
printf '# Clean\n' >"$WORK/exact-clean.md"
chmod 640 "$WORK/exact-clean.md"
quiet "$INSTALL" --instructions-only "$WORK/exact-clean.md" || fail "normal instruction refresh failed"
grep -qxF '<!-- agent-skills:begin -->' "$WORK/exact-clean.md" && [ "$(mode_of "$WORK/exact-clean.md")" = "640" ] ||
	fail "normal instruction refresh changed content or mode"
ok "normal copy, link and instruction refresh succeeds with mode and executable bits"

# R3: the former release/recreate staging window must not write outside or publish a link.
outside="$WORK/outside-stage"
mkdir -p "$outside"
printf 'outside-sentinel\n' >"$outside/sentinel.txt"
private_copy="$WORK/private-copy"
quiet "$INSTALL" --copy --target "$private_copy" --skills tdd,show-me-your-work ||
	fail "private-stage baseline failed"
fixture_prepare_file "$private_copy" "tdd/SKILL.md"
printf 'live-private\n' >"$private_copy/tdd/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) dest="\$arg" ;; esac
done
stage="\${dest%/.}"
if [ -n "\$stage" ] && [ "\$stage" != "." ] && [ ! -e "\$stage" ] && [ ! -L "\$stage" ]; then
  ln -s "$outside" "\$stage"
fi
exec "$real_cp" "\$@"
EOF
chmod +x "$WORK/bin/cp"
quiet env PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$private_copy" --skills tdd,show-me-your-work ||
	fail "private staging refresh failed"
[ "$(cat "$outside/sentinel.txt")" = "outside-sentinel" ] || fail "outside sentinel was modified"
[ -z "$(find "$outside" -mindepth 1 ! -name sentinel.txt -print -quit 2>/dev/null)" ] ||
	fail "copy wrote into an external destination through the staging window"
[ ! -e "$outside/$COPY_MARKER" ] && [ ! -L "$outside/$COPY_MARKER" ] ||
	fail "copy marker was written outside the stage"
[ "$(cat "$private_copy/tdd/SKILL.md")" != "live-private" ] &&
	cmp -s "$private_copy/tdd/SKILL.md" "$REPO/skills/tdd/SKILL.md" ||
	fail "private staging refresh did not update the live skill"
[ -x "$private_copy/show-me-your-work/scripts/log.sh" ] ||
	fail "private staging refresh lost executable bits"
[ -z "$(find "$private_copy" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "successful private staging left temporary stages behind"
ok "copy staging keeps private ownership through copy, marker creation and executable publication"

# R3: substituting the staging path while cp runs must not write outside or touch the live copy.
private_take="$WORK/private-copy-takeover"
quiet "$INSTALL" --copy --target "$private_take" --skills tdd || fail "takeover baseline failed"
fixture_prepare_file "$private_take" "tdd/SKILL.md"
printf 'live-takeover\n' >"$private_take/tdd/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
stage="\$(pwd -P)"
case "\$stage" in
  */.agent-skills-stage.*)
    mv "\$stage" "\$stage.moved"
    ln -s "$outside" "\$stage"
    ;;
esac
exec "$real_cp" "\$@"
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$private_take" --skills tdd >/dev/null 2>&1; then
	fail "staging path substitution during cp exited 0"
fi
[ "$(cat "$outside/sentinel.txt")" = "outside-sentinel" ] || fail "staging substitution modified the outside sentinel"
[ -z "$(find "$outside" -mindepth 1 ! -name sentinel.txt -print -quit 2>/dev/null)" ] ||
	fail "staging substitution modified an external destination"
[ ! -e "$outside/$COPY_MARKER" ] && [ ! -L "$outside/$COPY_MARKER" ] ||
	fail "staging substitution wrote a marker outside"
[ "$(cat "$private_take/tdd/SKILL.md")" = "live-takeover" ] ||
	fail "staging substitution discarded the live installation"
[ -z "$(find "$private_take" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "staging substitution left temporary stages behind"
ok "copy staging rejects a substituted stage without modifying outside or the live copy"

# R3: a copy failure after the former release/recreate window keeps external and live state intact.
private_fail="$WORK/private-copy-fail"
quiet "$INSTALL" --copy --target "$private_fail" --skills tdd || fail "private-fail baseline failed"
fixture_prepare_file "$private_fail" "tdd/SKILL.md"
printf 'live-failure\n' >"$private_fail/tdd/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) dest="\$arg" ;; esac
done
stage="\${dest%/.}"
if [ -n "\$stage" ] && [ "\$stage" != "." ] && [ ! -e "\$stage" ] && [ ! -L "\$stage" ]; then
  ln -s "$outside" "\$stage"
fi
if ! "$real_cp" "\$@" >/dev/null 2>&1; then exit 1; fi
echo "injected copy failure" >&2
exit 1
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$private_fail" --skills tdd >/dev/null 2>&1; then
	fail "staging copy failure exited 0"
fi
[ "$(cat "$outside/sentinel.txt")" = "outside-sentinel" ] || fail "failed copy modified the outside sentinel"
[ -z "$(find "$outside" -mindepth 1 ! -name sentinel.txt -print -quit 2>/dev/null)" ] ||
	fail "failed copy modified an external destination"
[ ! -e "$outside/$COPY_MARKER" ] && [ ! -L "$outside/$COPY_MARKER" ] ||
	fail "failed copy wrote an external marker"
[ "$(cat "$private_fail/tdd/SKILL.md")" = "live-failure" ] ||
	fail "failed copy discarded the live installation"
ok "failed copy staging leaves external files and the live installation intact"

# R3: replacing the private stage between copy and marker must be detected.
private_mark="$WORK/private-copy-marker"
quiet "$INSTALL" --copy --target "$private_mark" --skills tdd || fail "private-marker baseline failed"
fixture_prepare_file "$private_mark" "tdd/SKILL.md"
printf 'live-marker\n' >"$private_mark/tdd/SKILL.md"
cat >"$WORK/bin/cp" <<EOF
#!/bin/sh
"$real_cp" "\$@" || exit 1
stage="\$(pwd -P)"
case "\$stage" in
  */.agent-skills-stage.*)
    mv "\$stage" "\$stage.moved"
    ln -s "$outside" "\$stage"
    ;;
esac
exit 0
EOF
chmod +x "$WORK/bin/cp"
if PATH="$WORK/bin:$PATH" "$INSTALL" --copy --target "$private_mark" --skills tdd >/dev/null 2>&1; then
	fail "stage substitution before marker exited 0"
fi
[ "$(cat "$outside/sentinel.txt")" = "outside-sentinel" ] || fail "stage substitution modified the outside sentinel"
[ ! -e "$outside/$COPY_MARKER" ] && [ ! -L "$outside/$COPY_MARKER" ] ||
	fail "stage substitution wrote a marker outside"
[ -z "$(find "$outside" -mindepth 1 ! -name sentinel.txt -print -quit 2>/dev/null)" ] ||
	fail "stage substitution modified an external destination"
[ "$(cat "$private_mark/tdd/SKILL.md")" = "live-marker" ] ||
	fail "stage substitution discarded the live installation"
[ -z "$(find "$private_mark" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "stage substitution left temporary stages behind"
ok "stage substitution before marker is rejected without external writes"

# R3: link staging must not precreate and release a temporary pathname.
private_link="$WORK/private-link"
link_bin="$WORK/link-bin"
mkdir -p "$link_bin"
real_mktemp="$(command -v mktemp)"
cat >"$link_bin/mktemp" <<EOF
#!/bin/sh
case "\$1" in
  */.agent-skills-link.*)
    echo "link staging reused a released mktemp pathname" >&2
    exit 99
    ;;
esac
exec "$real_mktemp" "\$@"
EOF
chmod +x "$link_bin/mktemp"
if ! out="$(PATH="$link_bin:$PATH" "$INSTALL" --target "$private_link" --skills tdd 2>&1)"; then
	printf '%s\n' "$out" >&2
	fail "link staging failed with a private new pathname"
fi
[ -L "$private_link/tdd" ] && [ "$(readlink "$private_link/tdd")" = "$REPO/skills/tdd" ] ||
	fail "link staging did not publish the repository symlink"
[ -z "$(find "$private_link" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "link staging left temporary entries behind"
ok "link staging creates a new private symlink without reusing a mktemp pathname"

# R3: a substituted staging link is quarantined instead of published.
link_swap="$WORK/link-swap-substitution"
quiet "$INSTALL" --target "$link_swap" --skills tdd || fail "link-swap baseline failed"
ln -sfn "$REPO/skills/handoff" "$link_swap/tdd"
link_swap_bin="$WORK/link-swap-bin"
mkdir -p "$link_swap_bin"
cat >"$link_swap_bin/mv" <<EOF
#!/bin/sh
src=""; dest=""
for arg in "\$@"; do
  case "\$arg" in -*) ;; *) src="\$dest"; dest="\$arg" ;; esac
done
case "\$src" in
  */.agent-skills-link.*)
    rm -f "\$src"
    ln -s "$outside" "\$src"
    ;;
esac
exec "$real_mv" "\$@"
EOF
chmod +x "$link_swap_bin/mv"
if out="$(PATH="$link_swap_bin:$PATH" "$INSTALL" --target "$link_swap" --skills tdd 2>&1)"; then
	fail "substituted link staging published successfully"
fi
[ -L "$link_swap/tdd" ] && [ "$(readlink "$link_swap/tdd")" = "$REPO/skills/handoff" ] ||
	fail "substituted link staging did not restore the previous link"
[ "$(cat "$outside/sentinel.txt")" = "outside-sentinel" ] || fail "substituted link staging modified outside sentinel"
quarantine="$(printf '%s\n' "$out" | sed -n 's/.*unexpected entry retained at \(.*\)$/\1/p' | head -n 1)"
[ -n "$quarantine" ] && [ -L "$quarantine" ] && [ "$(readlink "$quarantine")" = "$outside" ] ||
	fail "substituted link was not retained at a reported quarantine path"
ok "substituted link staging is rejected and quarantined without replacing the live link"

# R4: instruction destination replaced after validation must not become the accepted object.
instr_race_dir="$WORK/instructions-validation-race"
mkdir -p "$instr_race_dir"
instr_race_target="$instr_race_dir/AGENTS.md"
printf '# Mine\nkeep this\n' >"$instr_race_target"
chmod 640 "$instr_race_target"
instr_race_flag="$WORK/instructions-validation-race.flag"
instr_race_bin="$WORK/instructions-validation-race-bin"
mkdir -p "$instr_race_bin"
cat >"$instr_race_bin/awk" <<EOF
#!/bin/sh
"$real_awk" "\$@"
rc=\$?
if [ ! -e "$instr_race_flag" ] && [ -f "$instr_race_target" ]; then
  : >"$instr_race_flag"
  rm -f "$instr_race_target"
  printf '<!-- agent-skills:begin -->\nunvalidated-after-check\n' >"$instr_race_target"
  chmod 640 "$instr_race_target"
fi
exit \$rc
EOF
chmod +x "$instr_race_bin/awk"
if PATH="$instr_race_bin:$PATH" "$INSTALL" --instructions-only "$instr_race_target" >/dev/null 2>&1; then
	fail "instruction destination replaced after marker validation was accepted"
fi
[ ! -L "$instr_race_target" ] && [ -f "$instr_race_target" ] ||
	fail "instruction destination replacement after validation was not preserved"
[ "$(cat "$instr_race_target")" = $'<!-- agent-skills:begin -->\nunvalidated-after-check' ] ||
	fail "instruction destination replaced after validation was processed or overwritten"
[ -z "$(find "$instr_race_dir" -maxdepth 1 -name '.agent-skills-instructions.*' -print -quit)" ] ||
	fail "instruction validation race left a staging file behind"
ok "instruction destination replacement after validation is refused without publishing unvalidated content"

# R4: instruction destination replaced by a symlink after validation is refused.
instr_symlink_dir="$WORK/instructions-symlink-race"
mkdir -p "$instr_symlink_dir"
instr_symlink_target="$instr_symlink_dir/AGENTS.md"
instr_symlink_outside="$WORK/instructions-symlink-outside.md"
printf '# Mine\nkeep symlink target\n' >"$instr_symlink_target"
chmod 640 "$instr_symlink_target"
printf 'outside-unchanged\n' >"$instr_symlink_outside"
chmod 644 "$instr_symlink_outside"
instr_symlink_flag="$WORK/instructions-symlink-race.flag"
instr_symlink_bin="$WORK/instructions-symlink-race-bin"
mkdir -p "$instr_symlink_bin"
cat >"$instr_symlink_bin/awk" <<EOF
#!/bin/sh
"$real_awk" "\$@"
rc=\$?
if [ ! -e "$instr_symlink_flag" ] && [ -f "$instr_symlink_target" ]; then
  : >"$instr_symlink_flag"
  rm -f "$instr_symlink_target"
  ln -s "$instr_symlink_outside" "$instr_symlink_target"
fi
exit \$rc
EOF
chmod +x "$instr_symlink_bin/awk"
if PATH="$instr_symlink_bin:$PATH" "$INSTALL" --instructions-only "$instr_symlink_target" >/dev/null 2>&1; then
	fail "instruction destination replaced by a symlink after validation was accepted"
fi
[ -L "$instr_symlink_target" ] && [ "$(readlink "$instr_symlink_target")" = "$instr_symlink_outside" ] ||
	fail "instruction destination symlink replacement was removed or replaced"
[ "$(cat "$instr_symlink_outside")" = 'outside-unchanged' ] &&
	[ "$(mode_of "$instr_symlink_outside")" = "644" ] ||
	fail "instruction destination symlink replacement modified the outside target"
[ -z "$(find "$instr_symlink_dir" -maxdepth 1 -name '.agent-skills-instructions.*' -print -quit)" ] ||
	fail "instruction symlink replacement left a staging file behind"
ok "instruction destination replaced by a symlink after validation is refused safely"

# R4: copy staging takes ownership identity from creation, not from mktemp recapture.
stage_initial_copy="$WORK/private-stage-initial-copy"
stage_initial_copy_bin="$WORK/private-stage-initial-copy-bin"
mkdir -p "$stage_initial_copy" "$stage_initial_copy_bin"
real_mktemp="$(command -v mktemp)"
cat >"$stage_initial_copy_bin/mktemp" <<EOF
#!/bin/sh
if [ "\$#" -ge 2 ] && [ "\$1" = "-d" ]; then
  case "\$2" in
    */.agent-skills-stage.*)
      d="\$("$real_mktemp" "\$@")" || exit \$?
      mv "\$d" "\$d.created" || exit 1
      mkdir "\$d" || exit 1
      printf 'substituted-copy-stage\n' >"\$d/sentinel" || exit 1
      printf '%s\n' "\$d"
      exit 0
      ;;
  esac
fi
exec "$real_mktemp" "\$@"
EOF
chmod +x "$stage_initial_copy_bin/mktemp"
quiet env PATH="$stage_initial_copy_bin:$PATH" "$INSTALL" --copy --target "$stage_initial_copy" --skills tdd ||
	fail "copy install failed with a substituted mktemp stage"
[ -f "$stage_initial_copy/tdd/SKILL.md" ] || fail "copy install did not publish the skill"
[ ! -e "$stage_initial_copy/tdd/sentinel" ] ||
	fail "copy stage replacement content was published as the skill"
[ -z "$(find "$stage_initial_copy" -maxdepth 1 -name '.agent-skills-*' -print -quit)" ] ||
	fail "copy stage replacement left staging entries behind"
ok "copy staging ownership starts at creation rather than mktemp pathname recapture"

# R4: instruction staging takes ownership identity from creation, not mktemp recapture.
stage_initial_instr_dir="$WORK/private-stage-initial-instructions"
stage_initial_instr_target="$stage_initial_instr_dir/AGENTS.md"
stage_initial_outside="$WORK/private-stage-initial-outside.md"
stage_initial_instr_bin="$WORK/private-stage-initial-instructions-bin"
mkdir -p "$stage_initial_instr_dir" "$stage_initial_instr_bin"
printf '# Mine\n' >"$stage_initial_instr_target"
chmod 640 "$stage_initial_instr_target"
printf 'outside-stage-secret\n' >"$stage_initial_outside"
chmod 644 "$stage_initial_outside"
cat >"$stage_initial_instr_bin/mktemp" <<EOF
#!/bin/sh
if [ "\$#" -ge 1 ]; then
  case "\$1" in
    */.agent-skills-instructions.*)
      f="\$("$real_mktemp" "\$@")" || exit \$?
      rm -f "\$f" || exit 1
      ln "$stage_initial_outside" "\$f" || exit 1
      printf '%s\n' "\$f"
      exit 0
      ;;
  esac
fi
exec "$real_mktemp" "\$@"
EOF
chmod +x "$stage_initial_instr_bin/mktemp"
quiet env PATH="$stage_initial_instr_bin:$PATH" "$INSTALL" --instructions-only "$stage_initial_instr_target" ||
	fail "instruction install failed with a substituted mktemp stage"
[ "$(cat "$stage_initial_outside")" = 'outside-stage-secret' ] &&
	[ "$(mode_of "$stage_initial_outside")" = "644" ] ||
	fail "instruction stage replacement through a hardlink wrote to the outside file"
[ "$(cat "$stage_initial_instr_target")" ] &&
	grep -qxF '<!-- agent-skills:begin -->' "$stage_initial_instr_target" &&
	grep -qxF '<!-- agent-skills:end -->' "$stage_initial_instr_target" ||
	fail "instruction install did not publish the managed block"
[ ! "$stage_initial_instr_target" -ef "$stage_initial_outside" ] ||
	fail "published instruction is hardlinked to the substituted staging file"
[ -z "$(find "$stage_initial_instr_dir" -maxdepth 1 -name '.agent-skills-instructions.*' -print -quit)" ] ||
	fail "instruction stage replacement left staging files behind"
ok "instruction staging ownership starts at creation rather than mktemp pathname recapture"

# --- show-me-your-work log helper ----------------------------------------------
log="$WORK/log/decisions.tsv"
"$REPO/skills/show-me-your-work/scripts/log.sh" "$log" build "=SUM(A1)" "tab	inside" "commit abc" "tests green"
[ "$(head -n 1 "$log")" = "$(cat "$REPO/skills/show-me-your-work/assets/decision-log-template.tsv")" ] ||
	fail "log header does not match the template"
row="$(sed -n 2p "$log")"
[ "$(printf '%s' "$row" | awk -F '\t' '{print NF}')" = "6" ] || fail "log row does not have 6 cells"
printf '%s' "$row" | cut -f 3 | grep -qxF "'=SUM(A1)" || fail "formula cell not neutralised"
ok "log.sh writes a header and a sanitised 6-cell row"

printf '\nall %d tests passed\n' "$passed"
