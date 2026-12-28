#!/usr/bin/env bash
# Install the skills in this repository into a skill directory and/or add the
# routing snippet to a pi AGENTS.md instruction file.
# Run with --help for usage. Works with bash 3.2+ (macOS) and GNU or BSD tools.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SKILLS_SRC="$REPO/skills"
SNIPPET="$REPO/instructions/AGENTS.md"
COPY_MARKER=".agent-skills-install"
BEGIN_MARK="<!-- agent-skills:begin -->"
END_MARK="<!-- agent-skills:end -->"
# Marker comparison ignores surrounding whitespace and a CR, so CRLF files are recognised.
AWK_NORM='function norm(s) { sub(/\r$/, "", s); gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
'

usage() {
	cat <<EOF
Install advanced-harness-engineering skills and routing instructions for pi.
Preferred pi installation: pi install <repo-or-path>

Usage: scripts/install.sh [destinations] [options]

Destinations (combine freely; default: --user):
  --user                  ~/.agents/skills
  --project DIR           DIR/.agents/skills (one repository, shared with its team)
  --target DIR            any skills directory

Options:
  --skills a,b,c          install only these skills (default: all)
  --copy                  copy instead of symlink (for setups without symlinks; re-run to update)
  --force                 replace entries this repo did not install (they are backed up first)
  --instructions FILE     add or refresh the routing snippet in FILE (e.g. ~/.pi/agent/AGENTS.md);
                          repeatable; with --uninstall, remove it
  --instructions-only FILE
                          like --instructions FILE, without defaulting to ~/.agents/skills
  --uninstall             remove only what this repo installed (with only --instructions,
                          just remove the snippet; add a destination to remove skills too)
  --dry-run               print what would happen, change nothing
  -h, --help              show this help

Symlinks point into $REPO, so 'git pull' updates them in place.
EOF
}

die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}
warn() { printf 'warning: %s\n' "$*" >&2; }
say() { printf '%s\n' "$*"; }
run() {
	if [ "$dry" -eq 1 ]; then
		printf '[dry-run] %s\n' "$*"
	else
		"$@"
	fi
}

absolute() {
	case "$1" in
		/*) printf '%s\n' "$1" ;;
		*) printf '%s/%s\n' "$PWD" "$1" ;;
	esac
}

# Physical path of $1, resolving symlinks in the deepest existing ancestor.
physical() {
	local p="$1" rest=""
	while [ ! -d "$p" ]; do
		rest="/$(basename "$p")$rest"
		p="$(dirname "$p")"
	done
	printf '%s%s\n' "$(cd "$p" && pwd -P)" "$rest"
}

dests=()
instructions=()
instructions_only=0
selected=""
mode="link"
force=0
dry=0
uninstall=0

while [ "$#" -gt 0 ]; do
	case "$1" in
		--user) dests+=("$HOME/.agents/skills") ;;
		--project | --target | --skills | --instructions | --instructions-only)
			[ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
			case "$1" in
				--project | --target | --instructions | --instructions-only)
					case "$2" in
						*$'\n'*) die "$1 path contains a newline; refusing" ;;
					esac
					;;
			esac
			case "$1" in
				--project) dests+=("$(absolute "$2")/.agents/skills") ;;
				--target) dests+=("$(absolute "$2")") ;;
				--skills) selected="$2" ;;
				--instructions) instructions+=("$(absolute "$2")") ;;
				--instructions-only)
					instructions+=("$(absolute "$2")")
					instructions_only=1
					;;
			esac
			shift
			;;
		--copy) mode="copy" ;;
		--force) force=1 ;;
		--dry-run) dry=1 ;;
		--uninstall) uninstall=1 ;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			usage >&2
			die "unknown option: $1"
			;;
	esac
	shift
done

# Test seam. Not a user flag: do not mention it in help.
case "${AGENT_SKILLS_FAILPOINT-}" in
	"" | before-swap | instructions-replace) ;;
	*) die "unknown AGENT_SKILLS_FAILPOINT: ${AGENT_SKILLS_FAILPOINT}" ;;
esac

# Default destination, except when "--instructions-only FILE" is used or "--uninstall --instructions FILE".
if [ "${#dests[@]}" -eq 0 ] && [ "$instructions_only" -eq 0 ] && { [ "$uninstall" -eq 0 ] || [ "${#instructions[@]}" -eq 0 ]; }; then
	dests=("$HOME/.agents/skills")
fi

all_skills=()
for dir in "$SKILLS_SRC"/*/; do
	name="${dir%/}"
	name="${name##*/}"
	if [ -f "$dir/SKILL.md" ]; then all_skills+=("$name"); fi
done
[ "${#all_skills[@]}" -gt 0 ] || die "no skills found in $SKILLS_SRC"

skills=()
if [ -n "$selected" ]; then
	IFS=',' read -r -a requested <<<"$selected"
	for name in ${requested[@]+"${requested[@]}"}; do
		[ -n "$name" ] || continue
		[ -f "$SKILLS_SRC/$name/SKILL.md" ] || die "unknown skill: $name (available: ${all_skills[*]})"
		skills+=("$name")
	done
	[ "${#skills[@]}" -gt 0 ] || die "--skills selected nothing"
else
	skills=("${all_skills[@]}")
fi

is_our_link() {
	[ -L "$1" ] || return 1
	case "$(readlink "$1")" in
		"$SKILLS_SRC"/*) return 0 ;;
		*) return 1 ;;
	esac
}

is_our_copy() {
	[ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/$COPY_MARKER" ] &&
		[ "$(cat "$1/$COPY_MARKER")" = "$REPO" ]
}

backup_root="${XDG_STATE_HOME:-$HOME/.local/state}/agent-skills/backups/$(date +%Y%m%d-%H%M%S)"

backup() {
	local target="$1" slot dest
	slot="$backup_root/$(printf '%s' "$(dirname "$target")" | tr '/' '_')"
	dest="$slot/$(basename "$target")"
	run mkdir -p "$slot"
	run rm -rf "$dest"
	# Copy, never move: the live target stays until the staged replacement swaps in.
	run cp -RP "$target" "$dest"
	say "  backed up $target -> $dest"
}

failures=0

# Count bytes the way the filesystem limits do, regardless of the caller locale.
path_byte_length() {
	local LC_ALL=C
	printf '%s\n' "${#1}"
}

# Filesystem limits for an existing parent directory. Fall back to common POSIX
# values when getconf cannot report them.
path_name_max() {
	local dir="$1" limit=""
	[ -n "$dir" ] || dir="/"
	limit="$(LC_ALL=C getconf NAME_MAX "$dir" 2>/dev/null)" || limit=""
	case "$limit" in
		'' | *[!0-9]*) limit=255 ;;
	esac
	printf '%s\n' "$limit"
}

path_max_limit() {
	local dir="$1" limit=""
	[ -n "$dir" ] || dir="/"
	limit="$(LC_ALL=C getconf PATH_MAX "$dir" 2>/dev/null)" || limit=""
	case "$limit" in
		'' | *[!0-9]*) limit=4096 ;;
	esac
	printf '%s\n' "$limit"
}

# Validate a missing component and the remaining suffix against the existing
# parent's limits before treating the path as genuinely absent. The OS reports
# ENAMETOOLONG for these, which test -e/-L would otherwise mistake for absence.
validate_missing_path() {
	local original="$1" parent="$2" path="$3" tail="$4" comp="" name_limit path_limit bytes
	name_limit="$(path_name_max "$parent")"
	path_limit="$(path_max_limit "$parent")"
	comp="${path##*/}"
	bytes="$(path_byte_length "$comp")"
	[ "$bytes" -le "$name_limit" ] ||
		die "instruction path component is too long (${bytes} bytes, maximum ${name_limit}) in $original"
	bytes="$(path_byte_length "$path")"
	[ "$bytes" -lt "$path_limit" ] ||
		die "instruction path is too long (${bytes} bytes, maximum $((path_limit - 1))) in $original"
	while [ -n "$tail" ]; do
		case "$tail" in
			*/*)
				comp="${tail%%/*}"
				tail="${tail#*/}"
				;;
			*)
				comp="$tail"
				tail=""
				;;
		esac
		[ -n "$comp" ] || continue
		case "$comp" in
			.) continue ;;
			..)
				case "$path" in
					*/*) path="${path%/*}" ;;
					*) path="" ;;
				esac
				continue
				;;
		esac
		bytes="$(path_byte_length "$comp")"
		[ "$bytes" -le "$name_limit" ] ||
			die "instruction path component is too long (${bytes} bytes, maximum ${name_limit}) in $original"
		if [ -n "$path" ]; then
			path="$path/$comp"
		else
			path="/$comp"
		fi
		bytes="$(path_byte_length "$path")"
		[ "$bytes" -lt "$path_limit" ] ||
			die "instruction path is too long (${bytes} bytes, maximum $((path_limit - 1))) in $original"
	done
}

# Follow a symlink chain (including directory symlinks) to the physical file it
# names. Relative targets resolve from their containing directory and '..' is
# applied physically, as the filesystem does. A dangling final symlink resolves
# to its absent referent; loops and unresolvable paths are errors. A genuinely
# absent component outside a symlink target returns 3 so callers can apply
# their missing-target policy without bypassing validation of existing ancestors.
resolve_real_file() {
	local original="$1" current="" todo="" comp="" candidate="" link="" guard=0 sep=0 target=""
	local strict=0 stack_count=0 need_dir=0 raw_dir="/" raw_limit=0 raw_bytes=0
	local -a stack_todo=() stack_strict=()
	case "$original" in
		*$'\n'*) die "instruction path contains a newline; refusing" ;;
	esac
	# The OS rejects an overlong pathname argument before normalization, so
	# callers must not later mistake its ENAMETOOLONG for a missing target.
	case "$original" in /*) raw_dir="/" ;; *) raw_dir="$PWD" ;; esac
	raw_limit="$(path_max_limit "$raw_dir")"
	raw_bytes="$(path_byte_length "$original")"
	[ "$raw_bytes" -lt "$raw_limit" ] ||
		die "instruction path is too long (${raw_bytes} bytes, maximum $((raw_limit - 1))) in $original"
	case "$original" in
		/*) todo="${original#/}" ;;
		*) todo="${PWD#/}/$original" ;;
	esac
	while :; do
		if [ -z "$todo" ]; then
			[ "$stack_count" -gt 0 ] || break
			stack_count=$((stack_count - 1))
			todo="${stack_todo[$stack_count]}"
			strict="${stack_strict[$stack_count]}"
			continue
		fi
		case "$todo" in
			*/*)
				comp="${todo%%/*}"
				todo="${todo#*/}"
				sep=1
				;;
			*)
				comp="$todo"
				todo=""
				sep=0
				;;
		esac
		[ -n "$comp" ] || continue
		if [ "$comp" = "." ]; then continue; fi
		if [ "$comp" = ".." ]; then
			case "$current" in
				*/*) current="${current%/*}" ;;
				*) current="" ;;
			esac
			continue
		fi
		candidate="$current/$comp"
		if [ -L "$candidate" ]; then
			guard=$((guard + 1))
			[ "$guard" -lt 40 ] || die "too many symlinks resolving $original"
			link="$(readlink "$candidate" && printf x)" || die "cannot read symlink $candidate"
			# Drop the sentinel, then readlink's single trailing delimiter newline,
			# so a newline that was part of the target itself is still visible.
			link="${link%x}"
			link="${link%$'\n'}"
			case "$link" in
				*$'\n'*) die "symlink target contains a newline; refusing to resolve $original" ;;
			esac
			[ -n "$link" ] || die "cannot resolve $original"
			if [ "$sep" -eq 1 ]; then
				if [ -n "$todo" ]; then
					stack_todo[$stack_count]="$todo"
					stack_strict[$stack_count]="$strict"
					stack_count=$((stack_count + 1))
				fi
				# A slash after the symlink requires its target to be a directory.
				case "$link" in
					*/) target="$link" ;;
					*) target="$link/" ;;
				esac
			else
				target="$link"
			fi
			case "$target" in
				/*)
					current=""
					todo="${target#/}"
					;;
				*)
					todo="$target"
					;;
			esac
			strict=1
			continue
		fi
		need_dir=0
		if [ "$sep" -eq 1 ] || [ "$stack_count" -gt 0 ]; then need_dir=1; fi
		if [ -e "$candidate" ]; then
			if [ "$need_dir" -eq 1 ]; then
				[ -d "$candidate" ] || die "cannot resolve $original"
				[ -x "$candidate" ] || die "cannot resolve $original"
			fi
		else
			validate_missing_path "$original" "$current" "$candidate" "$todo"
			if [ "$need_dir" -eq 1 ]; then
				if [ "$strict" -eq 1 ] || [ "$stack_count" -gt 0 ]; then
					die "cannot resolve $original"
				fi
				return 3
			fi
		fi
		current="$candidate"
	done
	[ -n "$current" ] || current="/"
	printf '%s\n' "$current"
}

file_mode() {
	stat -c %a "$1" 2>/dev/null || stat -f %OLp "$1"
}

new_file_mode() {
	local mask
	mask="$(umask)"
	printf '%03o\n' $((0666 & ~(8#$mask)))
}

fsync_file() {
	local target="$1"
	if command -v python3 >/dev/null 2>&1; then
		python3 -c 'import os,sys; fd=os.open(sys.argv[1], os.O_RDONLY); os.fsync(fd); os.close(fd)' "$target"
		return
	fi
	if command -v perl >/dev/null 2>&1; then
		perl -e 'open(my $fh, "+<", $ARGV[0]) or die $!; $fh->sync or die $!' "$target"
		return
	fi
	sync
}

# Write stdin into an already-created instruction stage through verified,
# non-symlink ownership. The mode is set on the open descriptor so a replaced
# pathname cannot redirect either the write or the chmod.
write_stage_nofollow() {
	local stage="$1" id="$2" mode="$3"
	if ! command -v python3 >/dev/null 2>&1; then
		printf 'error: python3 is required to stage instruction files safely\n' >&2
		return 1
	fi
	python3 -c '
import os, stat, sys
path, expected, mode = sys.argv[1], sys.argv[2], int(sys.argv[3], 8)
try:
    dev_s, ino_s = expected.split(":", 1)
    dev, ino = int(dev_s), int(ino_s)
except Exception:
    sys.exit(42)
flags = os.O_WRONLY
if hasattr(os, "O_NOFOLLOW"):
    flags |= os.O_NOFOLLOW
try:
    fd = os.open(path, flags)
except OSError:
    sys.exit(42)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_dev != dev or st.st_ino != ino:
        sys.exit(42)
    data = sys.stdin.buffer.read()
    os.ftruncate(fd, 0)
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            sys.exit(1)
        view = view[n:]
    os.fchmod(fd, mode)
    os.fsync(fd)
finally:
    os.close(fd)
try:
    st = os.lstat(path)
except OSError:
    sys.exit(42)
if not stat.S_ISREG(st.st_mode) or st.st_dev != dev or st.st_ino != ino:
    sys.exit(42)
' "$stage" "$id" "$mode"
}

path_identity() {
	stat -c '%d:%i' "$1" 2>/dev/null || stat -f '%d:%i' "$1"
}

# Identity for a live destination entry: inode plus the metadata preserved by
# an atomic rename. This detects an inode reused by a concurrent replacement
# without treating the ctime change from our own aside rename as a change.
path_identity_entry() {
	local out=""
	if out="$(stat -c '%d:%i:%f:%s:%y:%h' "$1" 2>/dev/null)"; then
		printf '%s\n' "$out"
		return 0
	fi
	if out="$(stat -f '%d:%i:%p:%z:%m:%l' "$1" 2>/dev/null)"; then
		printf '%s\n' "$out"
		return 0
	fi
	return 1
}

# Identity and permissions read from an already-open descriptor, not by
# resolving its pathname again.
fd_identity_entry() {
	local fd="$1" out=""
	if out="$(stat -L -c '%d:%i:%f:%s:%y:%h' "/dev/fd/$fd" 2>/dev/null)"; then
		printf '%s\n' "$out"
		return 0
	fi
	if out="$(stat -L -f '%d:%i:%p:%z:%m:%l' "/dev/fd/$fd" 2>/dev/null)"; then
		printf '%s\n' "$out"
		return 0
	fi
	return 1
}

fd_mode() {
	local fd="$1"
	stat -L -c %a "/dev/fd/$fd" 2>/dev/null || stat -L -f %OLp "/dev/fd/$fd" 2>/dev/null
}

seek_fd_start() {
	python3 -c 'import os,sys; os.lseek(int(sys.argv[1]), 0, os.SEEK_SET)' "$1"
}

# Create a private stage and return its path and the identity read from the
# descriptor opened as part of creation. The initial identity is never
# recaptured by statting a mktemp pathname.
create_private_stage() {
	local parent="$1" prefix="$2" kind="$3" helper="$REPO/scripts/install-fs.py"
	if ! command -v python3 >/dev/null 2>&1; then
		printf 'error: python3 is required to create private staging safely\n' >&2
		return 1
	fi
	if [ ! -f "$helper" ]; then
		printf 'error: missing staging helper: %s\n' "$helper" >&2
		return 1
	fi
	python3 "$helper" create "$kind" "$parent" "$prefix"
}

# Exact, no-clobber rename: never move a stage inside an existing directory
# and never replace an unexpected entry that appeared at the live name.
GNU_MV_EXACT=0
if mv -n -T --version >/dev/null 2>&1; then GNU_MV_EXACT=1; fi
move_exact_new() {
	local src="$1" dst="$2" src_id=""
	if [ -e "$dst" ] || [ -L "$dst" ]; then return 1; fi
	src_id="$(path_identity "$src")" || return 1
	if [ "$GNU_MV_EXACT" -eq 1 ]; then
		mv -n -T -- "$src" "$dst" || return 1
	elif command -v python3 >/dev/null 2>&1; then
		python3 - "$src" "$dst" <<'PY'
import ctypes, errno, os, sys

src, dst = [os.fsencode(a) for a in sys.argv[1:3]]
if os.path.lexists(dst):
    sys.stderr.write("destination exists: %s\n" % os.fsdecode(dst))
    sys.exit(1)

libc = None
try:
    libc = ctypes.CDLL(None, use_errno=True)
except Exception:
    pass

if libc is not None:
    fn = getattr(libc, "renameat2", None)
    if fn is not None:
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        if fn(-100, src, -100, dst, 1) == 0:  # AT_FDCWD, RENAME_NOREPLACE
            sys.exit(0)
        err = ctypes.get_errno()
        if err not in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP):
            sys.stderr.write("rename failed: %s\n" % os.strerror(err))
            sys.exit(1)
    fn = getattr(libc, "renamex_np", None)
    if fn is not None:
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        if fn(src, dst, 0x00000004) == 0:  # RENAME_EXCL (macOS)
            sys.exit(0)
        err = ctypes.get_errno()
        if err not in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP):
            sys.stderr.write("rename failed: %s\n" % os.strerror(err))
            sys.exit(1)

sys.stderr.write("exact no-clobber rename is unsupported on this platform\n")
sys.exit(1)
PY
		return $?
	else
		printf 'error: exact no-clobber rename is unsupported on this platform\n' >&2
		return 1
	fi
	if [ -e "$src" ] || [ -L "$src" ]; then return 1; fi
	if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then return 1; fi
	[ "$(path_identity "$dst" 2>/dev/null || true)" = "$src_id" ] || return 1
	return 0
}

stage_path_owned() {
	local stage="$1" id="$2"
	[ ! -L "$stage" ] && [ -d "$stage" ] &&
		[ "$(path_identity "$stage" 2>/dev/null || true)" = "$id" ]
}

verify_stage_owned() {
	local stage="$1" id="$2" kind="${3:-}"
	case "$kind" in
		link) [ -L "$stage" ] && [ "$(path_identity "$stage" 2>/dev/null || true)" = "$id" ] ;;
		copy) stage_path_owned "$stage" "$id" ;;
		file)
			[ -f "$stage" ] && [ ! -L "$stage" ] &&
				[ "$(path_identity "$stage" 2>/dev/null || true)" = "$id" ]
			;;
		*) [ "$(path_identity "$stage" 2>/dev/null || true)" = "$id" ] ;;
	esac
}

verify_stage_ready() {
	local stage="$1" id="$2" kind="${3:-}" expected_link="${4:-}"
	verify_stage_owned "$stage" "$id" "$kind" || return 1
	if [ "$kind" = "copy" ]; then
		[ -f "$stage/$COPY_MARKER" ] && [ ! -L "$stage/$COPY_MARKER" ] &&
			[ "$(cat "$stage/$COPY_MARKER" 2>/dev/null || true)" = "$REPO" ] || return 1
	elif [ "$kind" = "link" ] && [ -n "$expected_link" ]; then
		[ "$(readlink "$stage" 2>/dev/null || true)" = "$expected_link" ] || return 1
	fi
	return 0
}

cleanup_stage() {
	local stage="$1" id="${2:-}" kind="${3:-}"
	[ -n "$id" ] || return 0
	if verify_stage_owned "$stage" "$id" "$kind"; then
		rm -rf -- "$stage"
	elif [ -L "$stage" ] && [ "$kind" != "file" ]; then
		rm -f -- "$stage"
	fi
}

physical_cwd() {
	if [ -x /bin/pwd ]; then
		/bin/pwd -P
	else
		python3 -c 'import os; print(os.getcwd())'
	fi
}

remove_orphaned_stage() {
	local dest_dir="$1" expected="$2" actual="$3"
	[ -n "$actual" ] || return 0
	case "$actual" in
		"$dest_dir"/.agent-skills-stage.*) ;;
		*) return 0 ;;
	esac
	[ "$(path_identity "$actual" 2>/dev/null || true)" = "$expected" ] || return 0
	rm -rf -- "$actual"
}

# Replace target with a sibling stage. The live name is not removed until the stage is complete.
# A failed final rename restores the previous name. before-swap exits after the stage exists.
swap_into_place() {
	local stage="$1" target="$2" failpoint="${3:-before-swap}" stage_id="${4:-}" stage_kind="${5:-}" expected_link="${6:-}"
	local dest_present="${7:-}" dest_id="${8:-}"
	local aside_dir="" aside="" current_present=0 current_id=""
	if [ "${AGENT_SKILLS_FAILPOINT:-}" = "$failpoint" ]; then
		die "failpoint $failpoint"
	fi
	if [ -n "$stage_id" ] && ! verify_stage_ready "$stage" "$stage_id" "$stage_kind" "$expected_link"; then
		cleanup_stage "$stage" "$stage_id" "$stage_kind"
		die "staging path for publication was replaced"
	fi
	# Verify the live destination still matches the identity captured before
	# staging. Never displace a foreign entry that appeared or replaced it.
	if [ -e "$target" ] || [ -L "$target" ]; then
		current_present=1
		current_id="$(path_identity_entry "$target" 2>/dev/null || true)"
	fi
	if [ "$dest_present" = "1" ]; then
		if [ "$current_present" -ne 1 ] || [ -z "$dest_id" ] || [ "$current_id" != "$dest_id" ]; then
			cleanup_stage "$stage" "$stage_id" "$stage_kind"
			die "destination $target changed before publication; leaving the current entry intact"
		fi
	else
		if [ "$current_present" -ne 0 ]; then
			cleanup_stage "$stage" "$stage_id" "$stage_kind"
			die "unexpected entry appeared at $target before publication; leaving it intact"
		fi
	fi
	if [ "$current_present" -eq 1 ]; then
		aside_dir="$(mktemp -d "$(dirname "$target")/.agent-skills-aside.XXXXXX")" || {
			cleanup_stage "$stage" "$stage_id" "$stage_kind"
			die "could not stage aside for $target"
		}
		aside="$aside_dir/previous"
		if ! move_exact_new "$target" "$aside"; then
			if { [ -e "$aside" ] || [ -L "$aside" ]; } &&
				{ [ ! -e "$target" ] && [ ! -L "$target" ]; } &&
				move_exact_new "$aside" "$target"; then
				rmdir "$aside_dir" 2>/dev/null || true
				cleanup_stage "$stage" "$stage_id" "$stage_kind"
				die "destination $target changed during the aside move; unexpected entry preserved"
			fi
			if [ -e "$aside" ] || [ -L "$aside" ]; then
				cleanup_stage "$stage" "$stage_id" "$stage_kind"
				die "destination $target changed during the aside move; unexpected entry retained at $aside"
			fi
			rmdir "$aside_dir" 2>/dev/null || true
			cleanup_stage "$stage" "$stage_id" "$stage_kind"
			die "failed to move $target aside"
		fi
		if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" != "$dest_id" ]; then
			if { [ ! -e "$target" ] && [ ! -L "$target" ]; } && move_exact_new "$aside" "$target"; then
				rmdir "$aside_dir" 2>/dev/null || true
				cleanup_stage "$stage" "$stage_id" "$stage_kind"
				die "destination $target was replaced during the aside move; unexpected entry preserved"
			fi
			cleanup_stage "$stage" "$stage_id" "$stage_kind"
			die "destination $target was replaced during the aside move; unexpected entry retained at $aside"
		fi
	fi
	if [ -n "$stage_id" ] && ! verify_stage_ready "$stage" "$stage_id" "$stage_kind" "$expected_link"; then
		if [ -n "$aside" ]; then
			if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" = "$dest_id" ] &&
				move_exact_new "$aside" "$target"; then
				rmdir "$aside_dir" 2>/dev/null || true
				aside_dir=""
			else
				cleanup_stage "$stage" "$stage_id" "$stage_kind"
				die "failed to replace $target; previous installation retained at $aside"
			fi
		fi
		cleanup_stage "$stage" "$stage_id" "$stage_kind"
		die "staging path for publication was replaced"
	fi
	if ! move_exact_new "$stage" "$target"; then
		local stage_lost=0 quarantine_dir="" quarantine_path=""
		if [ -n "$stage_id" ] && ! verify_stage_owned "$stage" "$stage_id" "$stage_kind"; then
			stage_lost=1
		fi
		if [ "$stage_lost" -eq 1 ] && { [ -e "$target" ] || [ -L "$target" ]; }; then
			if [ -n "$aside_dir" ]; then
				quarantine_dir="$aside_dir"
				quarantine_path="$aside_dir/substituted"
			else
				quarantine_dir="$(mktemp -d "$(dirname "$target")/.agent-skills-unexpected.XXXXXX")" || quarantine_dir=""
				quarantine_path="$quarantine_dir/substituted"
			fi
			if [ -n "$quarantine_path" ] && move_exact_new "$target" "$quarantine_path"; then
				if [ -n "$aside" ]; then
					if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" = "$dest_id" ] &&
						move_exact_new "$aside" "$target"; then
						die "publication replaced $target; previous installation restored; unexpected entry retained at $quarantine_path"
					fi
					die "failed to replace $target; previous installation retained at $aside; unexpected entry retained at $quarantine_path"
				fi
				die "publication replaced $target; unexpected entry retained at $quarantine_path"
			fi
		fi
		if [ -n "$aside" ]; then
			if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" = "$dest_id" ] &&
				move_exact_new "$aside" "$target"; then
				rmdir "$aside_dir" 2>/dev/null || true
				aside_dir=""
			else
				cleanup_stage "$stage" "$stage_id" "$stage_kind"
				die "failed to replace $target; previous installation retained at $aside"
			fi
		fi
		cleanup_stage "$stage" "$stage_id" "$stage_kind"
		die "failed to replace $target"
	fi
	if [ -n "$stage_id" ] && ! verify_stage_ready "$target" "$stage_id" "$stage_kind" "$expected_link"; then
		local quarantine_dir="" quarantine_path=""
		if [ -n "$aside_dir" ]; then
			quarantine_dir="$aside_dir"
			quarantine_path="$aside_dir/substituted"
		else
			quarantine_dir="$(mktemp -d "$(dirname "$target")/.agent-skills-unexpected.XXXXXX")" || quarantine_dir=""
			quarantine_path="$quarantine_dir/substituted"
		fi
		if [ -n "$quarantine_path" ] && move_exact_new "$target" "$quarantine_path"; then
			if [ -n "$aside" ]; then
				if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" = "$dest_id" ] &&
					move_exact_new "$aside" "$target"; then
					die "publication replaced $target; previous installation restored; unexpected entry retained at $quarantine_path"
				fi
				die "failed to replace $target; previous installation retained at $aside; unexpected entry retained at $quarantine_path"
			fi
			die "publication replaced $target; unexpected entry retained at $quarantine_path"
		fi
		if [ -n "$aside" ]; then
			if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" = "$dest_id" ] &&
				move_exact_new "$aside" "$target"; then
				rmdir "$aside_dir" 2>/dev/null || true
				die "publication replaced $target; previous installation restored"
			fi
			die "publication replaced $target; previous installation retained at $aside"
		fi
		die "publication replaced $target"
	fi
	if [ -n "$aside_dir" ]; then
		if [ "$(path_identity_entry "$aside" 2>/dev/null || true)" != "$dest_id" ]; then
			die "published $target; displaced entry changed identity and is retained at $aside"
		fi
		rm -rf "$aside_dir"
	fi
}

install_skill() {
	local dest_dir="$1" name="$2"
	local target="$dest_dir/$name" src="$SKILLS_SRC/$name"
	local stage="" link_tmp="" dest_present=0 dest_id=""
	if [ "$mode" = "link" ] && is_our_link "$target" && [ "$(readlink "$target")" = "$src" ]; then
		say "  unchanged $name"
		return 0
	fi
	if [ -e "$target" ] || [ -L "$target" ]; then
		dest_present=1
		dest_id="$(path_identity_entry "$target")" || die "could not identify $target"
		if is_our_link "$target" || is_our_copy "$target"; then
			: # stage the replacement, then swap; do not remove the live target yet
		elif [ "$force" -eq 1 ]; then
			backup "$target"
		else
			warn "skipped $target: it exists and was not installed from this repo (use --force to back it up and replace it)"
			failures=$((failures + 1))
			return 0
		fi
	fi
	if [ "$dry" -eq 1 ]; then
		if [ "$mode" = "link" ]; then
			printf '[dry-run] ln -s %s %s\n' "$src" "$target"
			say "  linked $name"
		else
			printf '[dry-run] cp -R %s %s\n' "$src" "$target"
			printf '[dry-run] write %s\n' "$target/$COPY_MARKER"
			say "  copied $name"
		fi
		return 0
	fi
	if [ "$mode" = "link" ]; then
		local link_id="" attempt=0
		while [ "$attempt" -lt 32 ]; do
			link_tmp="$dest_dir/.agent-skills-link.$$.$RANDOM.$attempt"
			if ln -s "$src" "$link_tmp" 2>/dev/null; then
				break
			fi
			if [ -e "$link_tmp" ] || [ -L "$link_tmp" ]; then
				link_tmp=""
				attempt=$((attempt + 1))
				continue
			fi
			die "failed to link $name"
		done
		[ -n "$link_tmp" ] || die "could not stage link for $name"
		link_id="$(path_identity "$link_tmp")" || {
			[ -L "$link_tmp" ] && rm -f -- "$link_tmp"
			die "could not identify link stage for $name"
		}
		if ! verify_stage_ready "$link_tmp" "$link_id" link "$src" ||
			[ "$(readlink "$link_tmp" 2>/dev/null || true)" != "$src" ]; then
			cleanup_stage "$link_tmp" "$link_id" link
			die "staging path for $name was replaced"
		fi
		swap_into_place "$link_tmp" "$target" before-swap "$link_id" link "$src" "$dest_present" "$dest_id"
		say "  linked $name"
	else
		local stage_id="" stage_info="" copy_status=0
		stage_info="$(create_private_stage "$dest_dir" ".agent-skills-stage." dir)" || die "could not stage $name"
		stage="${stage_info%%$'\t'*}"
		stage_id="${stage_info#*$'\t'}"
		[ -n "$stage" ] && [ -n "$stage_id" ] && [ "$stage" != "$stage_info" ] || die "could not stage $name"
		if ! stage_path_owned "$stage" "$stage_id"; then
			cleanup_stage "$stage" "$stage_id" copy
			die "staging path for $name was replaced"
		fi
		# Pin the owned directory as the working directory for copy and marker.
		# Substituting the staging pathname then cannot redirect either write outside.
		(
			cd -P -- "$stage" 2>/dev/null || exit 42
			stage_path_owned "." "$stage_id" || exit 42
			if ! cp -R "$src/." .; then
				if ! stage_path_owned "$stage" "$stage_id"; then
					actual="$(physical_cwd 2>/dev/null || true)"
					cd / 2>/dev/null || true
					remove_orphaned_stage "$dest_dir" "$stage_id" "$actual"
					exit 42
				fi
				exit 1
			fi
			if ! stage_path_owned "." "$stage_id" || ! stage_path_owned "$stage" "$stage_id"; then
				actual="$(physical_cwd 2>/dev/null || true)"
				cd / 2>/dev/null || true
				remove_orphaned_stage "$dest_dir" "$stage_id" "$actual"
				exit 42
			fi
			rm -f -- "./$COPY_MARKER" || exit 1
			printf '%s\n' "$REPO" >"./$COPY_MARKER" || exit 1
			if ! stage_path_owned "." "$stage_id" || ! stage_path_owned "$stage" "$stage_id"; then
				actual="$(physical_cwd 2>/dev/null || true)"
				cd / 2>/dev/null || true
				remove_orphaned_stage "$dest_dir" "$stage_id" "$actual"
				exit 42
			fi
		) || copy_status=$?
		if [ "$copy_status" -ne 0 ]; then
			cleanup_stage "$stage" "$stage_id" copy
			if [ "$copy_status" -eq 42 ]; then
				die "staging path for $name was replaced"
			fi
			die "failed to copy $name"
		fi
		swap_into_place "$stage" "$target" before-swap "$stage_id" copy "" "$dest_present" "$dest_id"
		say "  copied $name"
	fi
}
uninstall_skill() {
	local target="$1/$2"
	if is_our_link "$target" || is_our_copy "$target"; then
		run rm -rf "$target"
		say "  removed $2"
	elif [ -e "$target" ] || [ -L "$target" ]; then
		say "  left $2 (not installed from this repo)"
	fi
}

is_known_skill() {
	local known
	for known in "${all_skills[@]}"; do
		[ "$known" = "$1" ] && return 0
	done
	return 1
}

# Remove links and copies this repo made for skills that no longer exist in it.
prune_stale() {
	local entry name
	for entry in "$1"/*; do
		[ -e "$entry" ] || [ -L "$entry" ] || continue
		name="${entry##*/}"
		is_known_skill "$name" && continue
		if is_our_link "$entry" || is_our_copy "$entry"; then
			run rm -rf "$entry"
			say "  removed stale $name"
		fi
	done
}

for dest in ${dests[@]+"${dests[@]}"}; do
	if [ -L "$dest" ] && [ ! -e "$dest" ]; then
		die "$dest is a dangling symlink; remove or fix it and re-run"
	fi
	case "$(physical "$dest")" in
		"$REPO" | "$REPO"/*) die "$dest resolves inside this repository; choose a directory outside $REPO" ;;
	esac
	if [ "$uninstall" -eq 1 ]; then
		say "Uninstalling from $dest"
		[ -d "$dest" ] || {
			say "  nothing to do"
			continue
		}
		for name in "${skills[@]}"; do uninstall_skill "$dest" "$name"; done
		prune_stale "$dest"
	else
		say "Installing to $dest ($mode)"
		[ -d "$dest" ] || run mkdir -p "$dest"
		for name in "${skills[@]}"; do install_skill "$dest" "$name"; done
		prune_stale "$dest"
	fi
done

instruction_marker_state() {
	awk -v b="$BEGIN_MARK" -v e="$END_MARK" "$AWK_NORM"'
		{ l = norm($0) }
		l == b { if (seen || open) bad = 1; open = 1; seen = 1; next }
		l == e { if (!open) bad = 1; open = 0 }
		END { print (bad || open) ? "bad" : (seen ? "one" : "none") }'
}

instruction_remove_block() {
	awk -v b="$BEGIN_MARK" -v e="$END_MARK" "$AWK_NORM"'
		{ l = norm($0) }
		l == b { skip = 1; next }
		skip && l == e { skip = 0; next }
		skip { next }
		{ lines[++n] = $0 }
		END {
			while (n > 0 && norm(lines[n]) == "") n--
			for (i = 1; i <= n; i++) print lines[i]
		}'
}

instruction_render_block() {
	# Match the file's line endings so a CRLF file stays CRLF.
	awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v snippet="$SNIPPET" -v loc="$skills_location" "$AWK_NORM"'
		NR == 1 && /\r$/ { eol = "\r" }
		function emit(   i) {
			print b eol
			for (i = 1; i <= m; i++) print block[i] eol
			if (loc != "") {
				print "" eol
				print "Skill files: `" loc "/<name>/SKILL.md`." eol
			}
			print e eol
		}
		BEGIN { while ((getline line < snippet) > 0) block[++m] = line }
		{ l = norm($0) }
		l == b { emit(); skip = 1; done = 1; next }
		skip && l == e { skip = 0; next }
		skip { next }
		{ print; last = l; n++ }
		END {
			if (!done) {
				if (n > 0 && last != "") print "" eol
				emit()
			}
		}'
}

instruction_fd_matches_path() {
	local fd="$1" real="$2" expected="$3" actual=""
	actual="$(fd_identity_entry "$fd" 2>/dev/null || true)"
	[ -n "$actual" ] && [ "$actual" = "$expected" ] || return 1
	[ ! -L "$real" ] && [ -f "$real" ] || return 1
	[ "$(path_identity_entry "$real" 2>/dev/null || true)" = "$expected" ]
}

# Rewrite FILE with the snippet block added or refreshed in place, or removed.
# Writes through any symlink and keeps the file's permissions. The destination
# is opened once before validation; validation, rendering and publication all
# use that verified object and its captured identity.
update_instructions() {
	local file="$1" state="none" real="" stage="" stage_id="" stage_info="" mode_bits="" resolve_rc=0 missing=0 write_status=0 dest_present=0 dest_id="" fd_open=0

	case "$file" in
		*$'\n'*) die "instruction path contains a newline; refusing" ;;
	esac
	# Validate existing ancestors physically before taking any missing-target
	# shortcut. Status 3 means a genuinely absent path component.
	if real="$(resolve_real_file "$file")"; then
		missing=0
	else
		resolve_rc=$?
		[ "$resolve_rc" -eq 3 ] || exit "$resolve_rc"
		missing=1
	fi
	if [ "$missing" -eq 1 ] || { [ ! -e "$file" ] && [ ! -L "$file" ]; }; then
		if [ "$uninstall" -eq 1 ]; then
			say "Instructions: $file does not exist, nothing to remove"
			return 0
		fi
		if [ "$dry" -eq 1 ]; then
			run mkdir -p "$(dirname "$file")"
			say "[dry-run] add or refresh the agent-skills block in $file"
			return 0
		fi
		mkdir -p -- "$(dirname "$file")" || die "cannot create parent directory for $file"
		real="$(resolve_real_file "$file")" || exit 1
	fi
	if [ "$uninstall" -eq 1 ] && [ ! -e "$real" ] && [ ! -L "$real" ]; then
		say "Instructions: $file does not exist, nothing to remove"
		return 0
	fi
	if [ -e "$real" ] && [ ! -f "$real" ]; then
		[ "$dry" -eq 1 ] || die "$file is not a regular file"
	fi
	if [ -f "$real" ]; then
		if ! exec 9<"$real"; then
			die "cannot open instruction file $file"
		fi
		fd_open=1
		dest_present=1
		dest_id="$(fd_identity_entry 9)" || {
			exec 9<&- 2>/dev/null || true
			die "cannot identify $real"
		}
		mode_bits="$(fd_mode 9)" || {
			exec 9<&- 2>/dev/null || true
			die "cannot read permissions of $real"
		}
		if ! instruction_fd_matches_path 9 "$real" "$dest_id"; then
			exec 9<&- 2>/dev/null || true
			die "$file changed while opening instructions; leaving the current entry intact"
		fi
		state="$(instruction_marker_state <&9)"
	else
		mode_bits="$(new_file_mode)"
	fi
	[ "$state" != "bad" ] || {
		[ "$fd_open" -eq 0 ] || exec 9<&- 2>/dev/null || true
		die "$file has misordered, unbalanced, or repeated agent-skills markers; fix them by hand"
	}
	if [ "$fd_open" -eq 1 ] && ! instruction_fd_matches_path 9 "$real" "$dest_id"; then
		exec 9<&- 2>/dev/null || true
		die "$file changed during validation; leaving the current entry intact"
	fi
	if [ "$dry" -eq 1 ]; then
		if [ "$uninstall" -eq 1 ]; then
			say "[dry-run] remove the agent-skills block from $file"
		else
			say "[dry-run] add or refresh the agent-skills block in $file"
		fi
		if [ "$fd_open" -eq 1 ]; then exec 9<&- 2>/dev/null || true; fi
		return 0
	fi
	stage_info="$(create_private_stage "$(dirname "$real")" ".agent-skills-instructions." file)" || die "could not stage instructions for $file"
	stage="${stage_info%%$'\t'*}"
	stage_id="${stage_info#*$'\t'}"
	[ -n "$stage" ] && [ -n "$stage_id" ] && [ "$stage" != "$stage_info" ] || die "could not stage instructions for $file"
	if ! verify_stage_owned "$stage" "$stage_id" file; then
		cleanup_stage "$stage" "$stage_id" file
		if [ "$fd_open" -eq 1 ]; then exec 9<&- 2>/dev/null || true; fi
		die "staging path for instructions was replaced"
	fi
	if [ "$fd_open" -eq 1 ]; then
		if ! seek_fd_start 9 || ! instruction_fd_matches_path 9 "$real" "$dest_id"; then
			cleanup_stage "$stage" "$stage_id" file
			exec 9<&- 2>/dev/null || true
			die "$file changed before rendering; leaving the current entry intact"
		fi
	fi
	write_status=0
	if [ "$uninstall" -eq 1 ]; then
		if [ "$fd_open" -eq 1 ]; then
			instruction_remove_block <&9 | write_stage_nofollow "$stage" "$stage_id" "$mode_bits" || write_status=$?
		else
			instruction_remove_block </dev/null | write_stage_nofollow "$stage" "$stage_id" "$mode_bits" || write_status=$?
		fi
		if [ "$write_status" -eq 0 ]; then
			say "Instructions: removed the agent-skills block from $file"
		fi
	else
		if [ "$fd_open" -eq 1 ]; then
			instruction_render_block <&9 | write_stage_nofollow "$stage" "$stage_id" "$mode_bits" || write_status=$?
		else
			instruction_render_block </dev/null | write_stage_nofollow "$stage" "$stage_id" "$mode_bits" || write_status=$?
		fi
		if [ "$write_status" -eq 0 ]; then
			say "Instructions: added or refreshed the agent-skills block in $file"
		fi
	fi
	if [ "$write_status" -ne 0 ]; then
		cleanup_stage "$stage" "$stage_id" file
		if [ "$fd_open" -eq 1 ]; then exec 9<&- 2>/dev/null || true; fi
		if [ "$write_status" -eq 42 ]; then
			die "staging path for instructions was replaced"
		fi
		die "could not stage instructions for $file"
	fi
	if [ "$fd_open" -eq 1 ] && ! instruction_fd_matches_path 9 "$real" "$dest_id"; then
		cleanup_stage "$stage" "$stage_id" file
		exec 9<&- 2>/dev/null || true
		die "$file changed before publication; leaving the current entry intact"
	fi
	if [ "${AGENT_SKILLS_FAILPOINT:-}" = "instructions-replace" ]; then
		die "failpoint instructions-replace"
	fi
	swap_into_place "$stage" "$real" "instructions-replace" "$stage_id" file "" "$dest_present" "$dest_id"
	if [ "$fd_open" -eq 1 ]; then exec 9<&- 2>/dev/null || true; fi
}

skills_location=""
if [ "${#instructions[@]}" -gt 0 ]; then
	[ "${#dests[@]}" -eq 0 ] || skills_location="${dests[0]}"
	if [ -z "$skills_location" ] && [ "$instructions_only" -eq 0 ]; then
		skills_location="$HOME/.agents/skills"
	fi
	case "$skills_location" in
		"$HOME"/*) skills_location="~${skills_location#"$HOME"}" ;;
	esac
	for file in "${instructions[@]}"; do update_instructions "$file"; done
fi

if [ "$failures" -gt 0 ]; then
	die "$failures skill(s) were skipped because of existing entries; see the warnings above"
fi
