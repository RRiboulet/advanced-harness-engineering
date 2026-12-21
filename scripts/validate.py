#!/usr/bin/env python3
"""Check that every skill follows the repository's portability conventions.

Standard library only. Exits non-zero and lists every problem found.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SKILLS = REPO / "skills"
PACKAGE_JSON = REPO / "package.json"
CHANGELOG = REPO / "CHANGELOG.md"
SNIPPET = REPO / "instructions" / "AGENTS.md"
README = REPO / "README.md"

ALLOWED_KEYS = {"name", "description", "disable-model-invocation", "license"}
NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
LOAD_RE = re.compile(r"[Ll]oad the `([^`]+)` skill")
SLASH_RE = re.compile(r"`/([a-z0-9-]+)`")
BARE_RE = re.compile(r"`([a-z0-9-]+)`")
BULLET_RHS_SKILL_RE = re.compile(r"`(/?)([a-z0-9-]+)`(?=\W|$)")
LINK_RE = re.compile(r"\]\(([^)\s]+)\)")
MAX_BODY_LINES = 500
MAX_DESCRIPTION = 1024

# Harness-specific tools, paths, or upstream-only skills that would not exist elsewhere.
BANNED = [
    (re.compile(r"\b(Skill|Task|Agent) tool\b"), "harness-specific tool name"),
    (
        re.compile(r"AskUserQuestion|TodoWrite|ExitPlanMode"),
        "harness-specific tool name",
    ),
    (
        re.compile(r"CLAUDE\.md|\.claude/|\.cursor/|agent-transcripts"),
        "harness-specific path",
    ),
    (
        re.compile(
            r"setup-matt-pocock-skills|poteto-mode|\bunslop\b|(?<!delegation-)playbook"
        ),
        "upstream-only reference",
    ),
]


class Skill:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.name = path.name
        self.meta: dict[str, object] = {}
        self.body = ""


def parse_scalar(raw: str) -> object:
    raw = raw.strip()
    if raw in ("true", "false"):
        return raw == "true"
    if len(raw) >= 2 and raw[0] == raw[-1] == '"':
        return raw[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1].replace("''", "'")
    return raw


def parse_frontmatter(
    text: str, where: str, errors: list[str]
) -> tuple[dict[str, object], str]:
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        errors.append(f"{where}: missing YAML frontmatter")
        return {}, text
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
    except StopIteration:
        errors.append(f"{where}: unterminated YAML frontmatter")
        return {}, text
    meta: dict[str, object] = {}
    for line in lines[1:end]:
        if not line.strip():
            continue
        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if not match or match.group(2).strip() in ("", "|", ">", "|-", ">-"):
            errors.append(
                f"{where}: frontmatter must use single-line 'key: value' entries: {line!r}"
            )
            continue
        key, value = match.group(1), match.group(2)
        if key in meta:
            errors.append(f"{where}: duplicate frontmatter key {key!r}")
        meta[key] = parse_scalar(value)
    return meta, "\n".join(lines[end + 1 :])


def load_skills(errors: list[str]) -> dict[str, Skill]:
    skills: dict[str, Skill] = {}
    for path in sorted(p for p in SKILLS.iterdir() if p.is_dir()):
        skill_md = path / "SKILL.md"
        if not skill_md.is_file():
            errors.append(f"skills/{path.name}: missing SKILL.md")
            continue
        skill = Skill(path)
        skill.meta, skill.body = parse_frontmatter(
            skill_md.read_text(encoding="utf-8"), f"skills/{path.name}/SKILL.md", errors
        )
        skills[skill.name] = skill
    return skills


def user_invoked(skill: Skill) -> bool:
    return skill.meta.get("disable-model-invocation") is True


def check_frontmatter(skill: Skill, errors: list[str]) -> None:
    where = f"skills/{skill.name}/SKILL.md"
    meta = skill.meta
    for key in sorted(set(meta) - ALLOWED_KEYS):
        errors.append(
            f"{where}: frontmatter key {key!r} is not portable (allowed: {sorted(ALLOWED_KEYS)})"
        )
    name = meta.get("name")
    if name != skill.name:
        errors.append(f"{where}: name {name!r} must match folder {skill.name!r}")
    if not NAME_RE.match(skill.name) or len(skill.name) > 64:
        errors.append(
            f"{where}: folder name must be 1-64 lowercase letters, digits, single hyphens"
        )
    description = meta.get("description")
    if not isinstance(description, str) or not description.strip():
        errors.append(f"{where}: description is required")
        return
    if len(description) > MAX_DESCRIPTION:
        errors.append(
            f"{where}: description is {len(description)} chars (max {MAX_DESCRIPTION})"
        )
    if "<" in description or ">" in description:
        errors.append(f"{where}: description must not contain angle brackets")
    if (
        "disable-model-invocation" in meta
        and meta["disable-model-invocation"] is not True
    ):
        errors.append(f"{where}: set disable-model-invocation to true or omit it")
    if "license" in meta:
        lic = meta["license"]
        if not isinstance(lic, str) or not lic.strip():
            errors.append(f"{where}: license must be a non-empty string when present")
    has_triggers = "Use when" in description
    if user_invoked(skill) and has_triggers:
        errors.append(
            f"{where}: user-invoked description is human-facing; drop the 'Use when' triggers"
        )
    if not user_invoked(skill) and not has_triggers:
        errors.append(f"{where}: model-invoked description needs 'Use when:' triggers")
    body_lines = skill.body.count("\n") + 1
    if body_lines > MAX_BODY_LINES:
        errors.append(
            f"{where}: body has {body_lines} lines (max {MAX_BODY_LINES}); move detail to references/"
        )


def check_references(skill: Skill, skills: dict[str, Skill], errors: list[str]) -> None:
    for md in sorted(skill.path.rglob("*.md")):
        where = md.relative_to(REPO).as_posix()
        text = md.read_text(encoding="utf-8")
        for target in LOAD_RE.findall(text):
            if target not in skills:
                errors.append(f"{where}: loads unknown skill {target!r}")
            elif user_invoked(skills[target]):
                errors.append(
                    f"{where}: loads user-invoked skill {target!r}; tell the user to run /{target} instead"
                )
            elif target == skill.name:
                errors.append(f"{where}: loads itself")
        if not user_invoked(skill):
            for target in BARE_RE.findall(text):
                if target in skills and user_invoked(skills[target]):
                    errors.append(
                        f"{where}: refers to user-invoked skill as `{target}`; write `/{target}` and tell the user to run it"
                    )
        for target in SLASH_RE.findall(text):
            if target in skills and not user_invoked(skills[target]):
                errors.append(
                    f"{where}: /{target} is model-invoked; write 'load the `{target}` skill'"
                )
        for pattern, label in BANNED:
            for match in pattern.finditer(text):
                errors.append(f"{where}: {label}: {match.group(0)!r}")


def check_scripts(skill: Skill, errors: list[str]) -> None:
    scripts = skill.path / "scripts"
    if not scripts.is_dir():
        return
    for path in sorted(scripts.iterdir()):
        if path.suffix == ".sh" and not os.access(path, os.X_OK):
            errors.append(f"{path.relative_to(REPO).as_posix()}: not executable")


def check_links(errors: list[str]) -> None:
    for md in sorted(REPO.rglob("*.md")):
        # Skip repository data, live agent checkouts, and installed packages.
        # Their Markdown is not this repository's documentation: stale
        # worktrees carry links that moved on another branch, and upstream
        # packages commonly ship READMEs for files excluded from their npm
        # artifacts. Real node_modules directories (CI and the devcontainer
        # dependency volume), unlike host dependency symlinks, must not make
        # the repository-wide link gate red.
        if ".git" in md.parts or ".worktrees" in md.parts or "node_modules" in md.parts:
            continue
        text = md.read_text(encoding="utf-8")
        text = re.sub(r"```.*?```", "", text, flags=re.DOTALL)
        for target in LINK_RE.findall(text):
            if re.match(r"^[a-z]+:", target) or target.startswith("#"):
                continue
            path = target.split("#", 1)[0]
            if path and not (md.parent / path).exists():
                errors.append(
                    f"{md.relative_to(REPO).as_posix()}: broken link {target!r}"
                )


def extract_coding_skills_section(text: str) -> str:
    match = re.search(
        r"^## Coding skills\b.*?\n(.*?)(?=^## |\Z)",
        text,
        flags=re.MULTILINE | re.DOTALL,
    )
    return match.group(1) if match else ""


def check_coverage(skills: dict[str, Skill], errors: list[str]) -> None:
    for doc in (SNIPPET, README):
        if not doc.is_file():
            errors.append(f"{doc.relative_to(REPO).as_posix()}: missing")
            continue
        text = doc.read_text(encoding="utf-8")
        if doc == SNIPPET:
            for target in BARE_RE.findall(text):
                if target in skills and user_invoked(skills[target]):
                    errors.append(
                        f"instructions/AGENTS.md: write user-invoked `{target}` as `/{target}`"
                    )
            coding_skills = extract_coding_skills_section(text)
            if not coding_skills.strip():
                errors.append(
                    "instructions/AGENTS.md: missing or empty '## Coding skills' section"
                )
            else:
                reported: set[str] = set()
                for line in coding_skills.splitlines():
                    if not re.match(r"^\s*-\s+", line) or ":" not in line:
                        continue
                    _, rhs = line.split(":", 1)
                    for match in BULLET_RHS_SKILL_RE.finditer(rhs):
                        slash, target = match.group(1), match.group(2)
                        if slash and target == "name":
                            continue
                        if target not in skills:
                            token = f"/{target}" if slash else target
                            if token not in reported:
                                reported.add(token)
                                errors.append(
                                    f"instructions/AGENTS.md: references unknown skill `{token}`"
                                )
                for target in SLASH_RE.findall(coding_skills):
                    if target == "name":
                        continue
                    if target not in skills:
                        token = f"/{target}"
                        if token not in reported:
                            reported.add(token)
                            errors.append(
                                f"instructions/AGENTS.md: references unknown skill `{token}`"
                            )
        for name, skill in skills.items():
            token = f"`/{name}`" if user_invoked(skill) else f"`{name}`"
            if token not in text:
                errors.append(
                    f"{doc.relative_to(REPO).as_posix()}: does not mention {token}"
                )


def check_package_manifest(skills: dict[str, Skill], errors: list[str]) -> None:
    where = "package.json"
    if not PACKAGE_JSON.is_file():
        errors.append(f"{where}: missing")
        return
    try:
        data = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        errors.append(f"{where}: invalid JSON ({exc})")
        return
    if not isinstance(data, dict):
        errors.append(f"{where}: must be a JSON object")
        return
    pi = data.get("pi")
    if not isinstance(pi, dict):
        errors.append(f"{where}: 'pi' object is required")
        return

    listed_skills: set[str] = set()
    for field in ("skills", "extensions"):
        entries = pi.get(field)
        if not isinstance(entries, list):
            errors.append(f"{where}: pi.{field} must be a list")
            continue
        for entry in entries:
            if not isinstance(entry, str) or not entry.strip():
                errors.append(f"{where}: pi.{field} contains an invalid path {entry!r}")
                continue
            if not (REPO / entry).exists():
                errors.append(f"{where}: pi.{field} path {entry!r} does not exist")
            elif field == "skills":
                listed_skills.add(Path(entry).as_posix().rstrip("/"))

    for skill_dir in sorted(p for p in SKILLS.iterdir() if p.is_dir()):
        rel = f"skills/{skill_dir.name}"
        if rel not in listed_skills:
            errors.append(f"{where}: skill directory {rel!r} is missing from pi.skills")

    if CHANGELOG.is_file():
        top_release: str | None = None
        for line in CHANGELOG.read_text(encoding="utf-8").splitlines():
            if not line.startswith("## ") or line.startswith("###"):
                continue
            heading = line[3:].strip()
            if heading.lower() == "unreleased":
                continue
            match = re.match(r"^\[?v?(\d+\.\d+\.\d+)\]?(?:\s|$|—|-)", heading)
            if match:
                top_release = match.group(1)
                break
        if top_release is not None:
            pkg_version = data.get("version")
            if not isinstance(pkg_version, str) or pkg_version != top_release:
                errors.append(
                    f"{where}: version {pkg_version!r} does not match top CHANGELOG.md release {top_release!r}"
                )


def main() -> int:
    errors: list[str] = []
    skills = load_skills(errors)
    for skill in skills.values():
        check_frontmatter(skill, errors)
        check_references(skill, skills, errors)
        check_scripts(skill, errors)
    check_package_manifest(skills, errors)
    check_links(errors)
    check_coverage(skills, errors)
    if errors:
        print("\n".join(errors), file=sys.stderr)
        print(f"\n{len(errors)} problem(s) found", file=sys.stderr)
        return 1
    user = sum(user_invoked(s) for s in skills.values())
    print(
        f"ok: {len(skills)} skills ({len(skills) - user} model-invoked, {user} user-invoked)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
