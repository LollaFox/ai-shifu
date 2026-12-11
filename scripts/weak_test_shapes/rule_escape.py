"""Require evidence the surface is open before Escape after a focus move."""

from __future__ import annotations

import re

from ._support import TestCase, Violation, line_number

FIXTURE_RULES = {
    "bad/escape-focus.test.tsx": "escape-after-focus-move",
    "good/escape-focus.test.tsx": "",
}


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


def scan(path: str, _text: str, cases: list[TestCase]) -> list[Violation]:
    """Check the test callbacks in this file."""
    return [violation for case in cases for violation in escape_violations(path, case)]
