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

# Replace target with a sibling stage. The live name is not removed until the stage is complete.
# A failed final rename restores the previous name. before-swap exits after the stage exists.
swap_into_place() {
	local stage="$1" target="$2" aside=""
	if [ "${AGENT_SKILLS_FAILPOINT:-}" = "before-swap" ]; then
		die "failpoint before-swap"
	fi
	if [ -e "$target" ] || [ -L "$target" ]; then
		aside="$(mktemp -u "$(dirname "$target")/.agent-skills-aside.XXXXXX" 2>/dev/null)" ||
			aside="$(dirname "$target")/.agent-skills-aside.$$.$RANDOM"
		if ! mv "$target" "$aside"; then
			rm -rf "$stage"
			die "failed to move $target aside"
		fi
	fi
	if ! mv "$stage" "$target"; then
		if [ -n "$aside" ] && ! mv "$aside" "$target"; then
			die "failed to restore $target after a failed swap"
		fi
		rm -rf "$stage"
		die "failed to replace $target"
	fi
	if [ -n "$aside" ]; then
		rm -rf "$aside"
	fi
}

install_skill() {
	local dest_dir="$1" name="$2"
	local target="$dest_dir/$name" src="$SKILLS_SRC/$name"
	local stage="" link_tmp=""
	if [ "$mode" = "link" ] && is_our_link "$target" && [ "$(readlink "$target")" = "$src" ]; then
		say "  unchanged $name"
		return 0
	fi
	if [ -e "$target" ] || [ -L "$target" ]; then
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
		link_tmp="$(mktemp "$dest_dir/.agent-skills-link.XXXXXX")" || die "could not stage link for $name"
		rm -f "$link_tmp"
		if ! ln -s "$src" "$link_tmp"; then
			rm -f "$link_tmp"
			die "failed to link $name"
		fi
		swap_into_place "$link_tmp" "$target"
		say "  linked $name"
	else
		stage="$(mktemp -d "$dest_dir/.agent-skills-stage.XXXXXX")" || die "could not stage $name"
		rmdir "$stage"
		if ! cp -R "$src" "$stage"; then
			rm -rf "$stage"
			die "failed to copy $name"
		fi
		printf '%s\n' "$REPO" >"$stage/$COPY_MARKER"
		swap_into_place "$stage" "$target"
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

# Rewrite FILE with the snippet block added or refreshed in place, or removed.
# Writes through any symlink and keeps the file's permissions.
update_instructions() {
	local file="$1" state="none" real="" input="" stage mode_bits resolve_rc=0 missing=0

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
		input="$real"
		state="$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" "$AWK_NORM"'
			{ l = norm($0) }
			l == b { if (seen || open) bad = 1; open = 1; seen = 1; next }
			l == e { if (!open) bad = 1; open = 0 }
			END { print (bad || open) ? "bad" : (seen ? "one" : "none") }' "$real")"
	else
		input="/dev/null"
	fi
	[ "$state" != "bad" ] || die "$file has misordered, unbalanced, or repeated agent-skills markers; fix them by hand"
	if [ "$dry" -eq 1 ]; then
		if [ "$uninstall" -eq 1 ]; then
			say "[dry-run] remove the agent-skills block from $file"
		else
			say "[dry-run] add or refresh the agent-skills block in $file"
		fi
		return 0
	fi
	stage="$(mktemp "$(dirname "$real")/.agent-skills-instructions.XXXXXX")" || die "could not stage instructions for $file"
	if [ "$uninstall" -eq 1 ]; then
		awk -v b="$BEGIN_MARK" -v e="$END_MARK" "$AWK_NORM"'
			{ l = norm($0) }
			l == b { skip = 1; next }
			skip && l == e { skip = 0; next }
			skip { next }
			{ lines[++n] = $0 }
			END {
				while (n > 0 && norm(lines[n]) == "") n--
				for (i = 1; i <= n; i++) print lines[i]
			}' "$input" >"$stage"
		say "Instructions: removed the agent-skills block from $file"
	else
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
			}' "$input" >"$stage"
		say "Instructions: added or refreshed the agent-skills block in $file"
	fi
	if [ -f "$real" ]; then
		mode_bits="$(file_mode "$real")" || {
			rm -f "$stage"
			die "cannot read permissions of $real"
		}
	else
		mode_bits="$(new_file_mode)"
	fi
	chmod "$mode_bits" "$stage" || {
		rm -f "$stage"
		die "cannot set permissions on stage for $file"
	}
	fsync_file "$stage"
	if [ "${AGENT_SKILLS_FAILPOINT:-}" = "instructions-replace" ]; then
		die "failpoint instructions-replace"
	fi
	if ! mv -f "$stage" "$real"; then
		rm -f "$stage"
		die "failed to replace $file"
	fi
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
