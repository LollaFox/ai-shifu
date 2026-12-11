"""Reject same-row checks that can accept stacked controls."""

from __future__ import annotations

import re

from ._support import TestCase, Violation, line_number

FIXTURE_RULES = {
    "bad/same-line.spec.ts": "same-line-overlap",
    "good/same-line.spec.ts": "",
}


OVERLAP_RE = re.compile(
    r"Math\.min\([^)\n]*bottom[^)\n]*\)\s*-\s*Math\.max\([^)\n]*top[^)\n]*\)",
    re.DOTALL,
)


SAME_LINE_RE = re.compile(r"\bsameLine\b")

HELPER_PROOF = "src/web/src/test-support/layout-alignment-assertions.test.ts"


def scan(path: str, text: str, _cases: list[TestCase]) -> list[Violation]:
    """Check for group overlap and local same-line assertions."""
    token = SAME_LINE_RE.search(text) or OVERLAP_RE.search(text)
    if path == HELPER_PROOF or token is None:
        return []
    message = (
        "This test reimplements a same-line check. Overlap between a group "
        "and a button still passes when one control is stacked above another. "
        "Call expectSameHorizontalLine from "
        "src/web/src/test-support/layout-alignment-assertions.ts and compare each "
        "control's vertical position."
    )
    return [
        Violation(path, line_number(text, token.start()), "same-line-overlap", message)
    ]
