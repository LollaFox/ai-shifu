"""Reject tests that provide their own container query."""

from __future__ import annotations

import re

from ._support import TestCase, Violation, line_number

FIXTURE_RULES = {
    "bad/injected-container.spec.ts": "injected-container-css",
    "good/injected-container.spec.ts": "",
}


CONTAINER_RULE_RE = re.compile(r"@container\s*\(")


def scan(path: str, text: str, _cases: list[TestCase]) -> list[Violation]:
    """Check for test-authored container queries."""
    container = CONTAINER_RULE_RE.search(text)
    if container is None:
        return []
    message = (
        "This test injects its own @container rule, so it can pass when "
        "production CSS omits the rule. Load the page and read the production "
        "stylesheet instead of authoring the container query in the test."
    )
    return [
        Violation(
            path,
            line_number(text, container.start()),
            "injected-container-css",
            message,
        )
    ]
