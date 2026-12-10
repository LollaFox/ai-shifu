#!/usr/bin/env python3
"""Reject known weak frontend test shapes in the existing static-check gate.

This is a refinement of the current test automation. It does not add a product
check or a new CI system. The command fails when a test still passes while the
behavior it names is broken or missing.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_ROOT = ROOT / "scripts" / "testdata" / "weak_test_shapes"
TEST_ROOTS = (ROOT / "src" / "web" / "src", ROOT / "src" / "web" / "e2e")
HELPER_PROOF = "src/web/src/test-support/layout-assertions.test.ts"
TEST_NAME_RE = re.compile(r"(?:^|[^\w])(?:test|it)(?:\.(?:each|only|skip))?\s*\(")
MARGIN_NAME_RE = re.compile(r"^[A-Za-z_][\w.]*[Mm]argin\w*$")
EDGE_MEMBER_RE = re.compile(r"^(?P<box>[A-Za-z_]\w*!?)\.(?P<axis>[xy])$")
FAR_EDGE_RE = re.compile(
    r"^(?P<edge>(?P<box>[A-Za-z_]\w*!?)\.[xy])\+(?P=box)\.(?P<size>width|height)$"
)
EDGE_DIMENSIONS = {"x": "width", "y": "height"}
HORIZONTAL_MARGIN_RE = re.compile(
    r"^[A-Za-z_][\w.]*-[A-Za-z_][\w!]*\.x-[A-Za-z_][\w!]*\.width$"
)
VERTICAL_MARGIN_RE = re.compile(
    r"^[A-Za-z_][\w.]*-[A-Za-z_][\w!]*\.y-[A-Za-z_][\w!]*\.height$"
)
EXPECT_BOUND_RE = re.compile(
    r"expect\(\s*(?P<expr>[^()\n]+)\s*\)\s*\.\s*"
    r"(?P<matcher>toBe(?:Less|Greater)Than(?:OrEqual)?)\s*\("
)
OVERLAP_RE = re.compile(
    r"Math\.min\([^)\n]*bottom[^)\n]*\)\s*-\s*Math\.max\([^)\n]*top[^)\n]*\)",
    re.DOTALL,
)
SAME_LINE_RE = re.compile(r"\bsameLine\b")
CONTAINER_RULE_RE = re.compile(r"@container\s*\(")
SWIPE_RE = re.compile(r"\bswipe\b", re.IGNORECASE)
COMMENT_RE = re.compile(r"//.*?$|/\*.*?\*/", re.MULTILINE | re.DOTALL)
ESCAPE_RE = re.compile(
    r"key\s*:\s*['\"]Escape['\"]|\.press\(\s*['\"]Escape['\"]\s*\)|\{Escape\}"
)
FOCUS_RE = re.compile(r"\.focus\s*\(")
PRESENCE_RES = (
    re.compile(r"(?<!\.not\.)toBeVisible\s*\("),
    re.compile(r"(?<!\.not\.)toBeInTheDocument\s*\("),
    re.compile(r"getByRole\s*\(\s*['\"](?:dialog|alertdialog|listbox|menu)['\"]"),
    re.compile(r"toContainElement\s*\("),
    re.compile(r"aria-expanded['\"],\s*['\"]true['\"]"),
)
POINTER_DOWN_RE = re.compile(r"pointerdown\s*\(|['\"]pointerdown['\"]", re.IGNORECASE)
POINTER_MOVE_RE = re.compile(r"pointermove\s*\(|['\"]pointermove['\"]", re.IGNORECASE)
POINTER_UP_RE = re.compile(r"pointerup\s*\(|['\"]pointerup['\"]", re.IGNORECASE)
PERFORM_SWIPE_RE = re.compile(r"\bperformSwipe\s*\(")
FITS_ASSERT_RE = re.compile(r"\.fits\b")
FITS_VERTICAL_RE = re.compile(r"\bfitsVertically\b")
TOP_EDGE_RE = re.compile(r"\b(?:rect|bounds)\.top\b")
BOTTOM_EDGE_RE = re.compile(r"\b(?:rect|bounds)\.bottom\b")
MULTILINE_RE = re.compile(r"\.lines\b[\s\S]{0,80}?toBeGreaterThan\s*\(\s*1\s*\)")
INLINE_HORIZONTAL_FIT_RE = re.compile(
    r"rect\.left\b[\s\S]{0,160}?rect\.right\b|rect\.right\b[\s\S]{0,160}?rect\.left\b"
)

FIXTURE_RULES = {
    "bad/login-margin.spec.ts": "one-sided-margin",
    "bad/viewport-margin.spec.ts": "one-sided-margin",
    "bad/same-line.spec.ts": "same-line-overlap",
    "bad/injected-container.spec.ts": "injected-container-css",
    "bad/swipe.test.tsx": "swipe-without-pointer-sequence",
    "bad/escape-focus.test.tsx": "escape-after-focus-move",
    "bad/phone-note-fit.spec.ts": "horizontal-only-fit",
    "good/login-margin.spec.ts": "",
    "good/same-line.spec.ts": "",
    "good/injected-container.spec.ts": "",
    "good/swipe.test.tsx": "",
    "good/escape-focus.test.tsx": "",
    "good/phone-note-fit.spec.ts": "",
}


@dataclass(frozen=True)
class TestCase:
    """One test or it callback."""

    line: int
    header: str
    body: str
    body_line: int


@dataclass(frozen=True)
class Violation:
    """One weak-test shape found in a file."""

    path: str
    line: int
    rule_id: str
    message: str

    def format(self) -> str:
        """Return the CI line for this violation."""
        return f"{self.path}:{self.line}: {self.rule_id}: {self.message}"


def line_number(text: str, index: int) -> int:
    """Return the 1-based line containing index."""
    return text.count("\n", 0, index) + 1


def skip_string(text: str, index: int, quote: str) -> int:
    """Return the index after a quoted string or template that starts at index."""
    cursor = index + 1
    while cursor < len(text):
        if text[cursor] == "\\":
            cursor += 2
            continue
        if quote == "`" and text.startswith("${", cursor):
            cursor = match_brace(text, cursor + 1)
            continue
        if text[cursor] == quote:
            return cursor + 1
        cursor += 1
    return cursor


def skip_comment(text: str, index: int) -> int:
    """Return the index after a comment that starts at index."""
    if text.startswith("//", index):
        newline = text.find("\n", index)
        return len(text) if newline == -1 else newline
    end = text.find("*/", index + 2)
    return len(text) if end == -1 else end + 2


def match_brace(text: str, open_index: int) -> int:
    """Return the index after the closing brace for the brace at open_index."""
    depth = 0
    cursor = open_index
    while cursor < len(text):
        char = text[cursor]
        if char in "'\"`":
            cursor = skip_string(text, cursor, char)
            continue
        if char == "/" and text.startswith(("//", "/*"), cursor):
            cursor = skip_comment(text, cursor)
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return cursor + 1
        cursor += 1
    return len(text)


def callback_brace(text: str, paren_index: int) -> int | None:
    """Return the callback brace index for a test call whose paren is paren_index."""
    depth = 0
    cursor = paren_index
    while cursor < len(text):
        char = text[cursor]
        if char in "'\"`":
            cursor = skip_string(text, cursor, char)
            continue
        if char == "/" and text.startswith(("//", "/*"), cursor):
            cursor = skip_comment(text, cursor)
            continue
        if text.startswith("=>", cursor) and depth == 1:
            brace = cursor + 2
            while brace < len(text) and text[brace].isspace():
                brace += 1
            if brace < len(text) and text[brace] == "{":
                return brace
        if text.startswith("function", cursor) and depth == 1:
            brace = text.find("{", cursor)
            if brace != -1:
                return brace
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return None
        cursor += 1
    return None


def iter_tests(text: str) -> list[TestCase]:
    """Return each test callback in source order."""
    cases: list[TestCase] = []
    for match in TEST_NAME_RE.finditer(text):
        paren_index = match.end() - 1
        brace = callback_brace(text, paren_index)
        if brace is None:
            continue
        body_end = match_brace(text, brace)
        cases.append(
            TestCase(
                line=line_number(text, match.start()),
                header=text[match.start() : brace],
                body=text[brace:body_end],
                body_line=line_number(text, brace),
            )
        )
    return cases


def is_margin_expr(expr: str) -> bool:
    """Return whether expr is a margin or a box edge used as a margin."""
    compact = re.sub(r"\s+", "", expr)
    return any(
        pattern.fullmatch(compact)
        for pattern in (
            MARGIN_NAME_RE,
            EDGE_MEMBER_RE,
            HORIZONTAL_MARGIN_RE,
            VERTICAL_MARGIN_RE,
        )
    )


def margin_violations(path: str, case: TestCase) -> list[Violation]:
    """Return one-sided margin assertions in one test."""
    bounds: dict[str, set[str]] = {}
    lines: dict[str, int] = {}
    far_edges: set[str] = set()
    for match in EXPECT_BOUND_RE.finditer(case.body):
        expr = match.group("expr").split(",", 1)[0].strip()
        key = re.sub(r"\s+", "", expr)
        matcher = match.group("matcher")
        kind = "lower" if "Greater" in matcher else "upper"
        far_edge = FAR_EDGE_RE.fullmatch(key)
        if far_edge and kind == "upper":
            edge = far_edge.group("edge")
            if EDGE_DIMENSIONS[edge[-1]] == far_edge.group("size"):
                far_edges.add(edge)
        if not is_margin_expr(expr):
            continue
        edge = EDGE_MEMBER_RE.fullmatch(key)
        if edge and not matcher.endswith("OrEqual"):
            target = case.body[match.end() :].split(")", 1)[0].strip()
            peer_edge = EDGE_MEMBER_RE.fullmatch(target)
            if peer_edge and peer_edge.group("axis") == edge.group("axis"):
                continue
        bounds.setdefault(key, set()).add(kind)
        lines.setdefault(
            key, case.body_line + line_number(case.body, match.start()) - 1
        )
    violations: list[Violation] = []
    for key, kinds in bounds.items():
        if kinds == {"lower", "upper"} or (kinds == {"lower"} and key in far_edges):
            continue
        missing = "lower" if "lower" not in kinds else "upper"
        message = (
            "This margin check has only one bound, so overflow still passes. "
            f"Add the {missing} bound, or call expectMarginWithin(margin, min, max) "
            "or expectBoxInsideParent from src/web/src/test-support/layout-assertions.ts."
        )
        violations.append(Violation(path, lines[key], "one-sided-margin", message))
    return violations


def has_pointer_sequence(body: str) -> bool:
    """Return whether body swipes with down, move, and up in that order."""
    if PERFORM_SWIPE_RE.search(body):
        return True
    down = POINTER_DOWN_RE.search(body)
    move = POINTER_MOVE_RE.search(body)
    up = POINTER_UP_RE.search(body)
    if down is None or move is None or up is None:
        return False
    return down.start() < move.start() < up.start()


def claims_swipe(case: TestCase) -> bool:
    """Return whether the test title or a comment says it swipes."""
    if SWIPE_RE.search(case.header):
        return True
    return any(SWIPE_RE.search(comment) for comment in COMMENT_RE.findall(case.body))


def swipe_violations(path: str, case: TestCase) -> list[Violation]:
    """Return swipe tests that never press, move, and release."""
    if not claims_swipe(case) or has_pointer_sequence(case.body):
        return []
    message = (
        "This swipe test never fires pointerdown, pointermove, and pointerup. "
        "Hover or pointermove alone does not swipe. Call performSwipe from "
        "src/web/src/test-support/perform-swipe.ts."
    )
    return [Violation(path, case.line, "swipe-without-pointer-sequence", message)]


def has_presence(segment: str) -> bool:
    """Return whether segment asserts the surface is still open."""
    return any(pattern.search(segment) for pattern in PRESENCE_RES)


def escape_violations(path: str, case: TestCase) -> list[Violation]:
    """Return Escape presses that follow a focus move without a still-open check."""
    violations: list[Violation] = []
    cursor = 0
    for match in ESCAPE_RE.finditer(case.body):
        segment = case.body[cursor : match.start()]
        segment_start = cursor
        cursor = match.end()
        focus_matches = list(FOCUS_RE.finditer(segment))
        if not focus_matches:
            continue
        last_focus = focus_matches[-1].start()
        if has_presence(segment[last_focus:]):
            continue
        focus_index = segment_start + last_focus
        line = case.body_line + line_number(case.body, focus_index) - 1
        message = (
            "This test moves focus and then presses Escape without showing the "
            "surface is still open. Escape can pass because the focus move already "
            "dismissed it. Press Escape from the focus the product left in place, "
            "and assert the dialog or list is still visible after the last focus()."
        )
        violations.append(Violation(path, line, "escape-after-focus-move", message))
    return violations


def defines_vertical_fit(text: str) -> bool:
    """Return whether text checks a fragment's top and bottom, not only its sides."""
    if FITS_VERTICAL_RE.search(text):
        return True
    return bool(TOP_EDGE_RE.search(text) and BOTTOM_EDGE_RE.search(text))


def asserts_horizontal_fit(body: str) -> bool:
    """Return whether body asserts a left/right text fit."""
    return bool(FITS_ASSERT_RE.search(body) or INLINE_HORIZONTAL_FIT_RE.search(body))


def asserts_vertical_fit(body: str) -> bool:
    """Return whether body asserts the fragment stays inside the element's height."""
    if FITS_VERTICAL_RE.search(body):
        return True
    return bool(TOP_EDGE_RE.search(body) and BOTTOM_EDGE_RE.search(body))


def horizontal_only_fit_violations(
    path: str, case: TestCase, file_text: str
) -> list[Violation]:
    """Return a text-fit assertion that never checks the element's vertical bounds."""
    if not asserts_horizontal_fit(case.body) or asserts_vertical_fit(case.body):
        return []
    claims_wrapped_text = MULTILINE_RE.search(case.body) is not None
    if defines_vertical_fit(file_text) and not claims_wrapped_text:
        return []
    match = FITS_ASSERT_RE.search(case.body) or INLINE_HORIZONTAL_FIT_RE.search(
        case.body
    )
    if match is None:
        return []
    message = (
        "This fit check only compares horizontal edges, so a clipped note still "
        "passes while its extra lines stay in the DOM. Assert each fragment's top "
        "and bottom against the element's visible bounds (fitsVertically), "
        "separate from the page viewport."
    )
    line = case.body_line + line_number(case.body, match.start()) - 1
    return [Violation(path, line, "horizontal-only-fit", message)]


def file_violations(path: Path, text: str) -> list[Violation]:
    """Return file-level weak shapes that are not inside one assertion."""
    relative = path.relative_to(ROOT).as_posix()
    violations: list[Violation] = []
    token = SAME_LINE_RE.search(text) or OVERLAP_RE.search(text)
    if relative != HELPER_PROOF and token is not None:
        message = (
            "This test reimplements a same-line check. Overlap between a group "
            "and a button still passes when one control is stacked above another. "
            "Call expectSameHorizontalLine from "
            "src/web/src/test-support/layout-assertions.ts and compare each "
            "control's vertical position."
        )
        violations.append(
            Violation(
                relative,
                line_number(text, token.start()),
                "same-line-overlap",
                message,
            )
        )
    container = CONTAINER_RULE_RE.search(text)
    if container is not None:
        message = (
            "This test injects its own @container rule, so it can pass when "
            "production CSS omits the rule. Load the page and read the production "
            "stylesheet instead of authoring the container query in the test."
        )
        violations.append(
            Violation(
                relative,
                line_number(text, container.start()),
                "injected-container-css",
                message,
            )
        )
    return violations


def scan_text(path: Path, text: str) -> list[Violation]:
    """Return every weak-test shape in one source file."""
    relative = path.relative_to(ROOT).as_posix()
    violations = file_violations(path, text)
    for case in iter_tests(text):
        violations.extend(margin_violations(relative, case))
        violations.extend(swipe_violations(relative, case))
        violations.extend(escape_violations(relative, case))
        violations.extend(horizontal_only_fit_violations(relative, case, text))
    return violations


def scan_file(path: Path) -> list[Violation]:
    """Return every weak-test shape in path."""
    return scan_text(path, path.read_text(encoding="utf-8"))


def repository_files() -> list[Path]:
    """Return frontend test and e2e spec files."""
    files: list[Path] = []
    for root in TEST_ROOTS:
        for path in root.rglob("*"):
            if path.suffix not in {".ts", ".tsx"}:
                continue
            if ".test." in path.name or ".spec." in path.name:
                files.append(path)
    return sorted(files)


def prove_fixtures() -> list[str]:
    """Return failures when a past-mistake fixture does not fail or pass as required."""
    errors: list[str] = []
    for relative, expected in FIXTURE_RULES.items():
        path = FIXTURE_ROOT / relative
        if not path.is_file():
            errors.append(f"missing fixture {relative}")
            continue
        found = {violation.rule_id for violation in scan_file(path)}
        if expected and expected not in found:
            errors.append(
                f"{relative}: expected {expected} to fail, found {sorted(found) or 'nothing'}"
            )
        unexpected = sorted(rule for rule in found if rule != expected)
        if unexpected:
            errors.append(f"{relative}: unexpected rules {unexpected}")
        if not expected and found:
            errors.append(f"{relative}: correct shape was rejected: {sorted(found)}")
    return errors


def main() -> int:
    """Prove the fixtures, then scan the frontend tests."""
    errors = prove_fixtures()
    violations = [item for path in repository_files() for item in scan_file(path)]
    if errors or violations:
        print("Weak-test check failed.", file=sys.stderr)
        for error in errors:
            print(error, file=sys.stderr)
        for violation in violations:
            print(violation.format(), file=sys.stderr)
        return 1
    print(
        "OK: known weak-test shapes fail, the corrected shapes pass, "
        "and the frontend tests are clean."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
