#!/usr/bin/env python3
"""Reject a second copy of operator datetime coercion.

``coerce_operator_datetime()`` in
``flaskr/service/shifu/admin_operations/shared.py`` is the only
implementation. Course-admin modules import that helper. The operator-admin
split left a private copy named ``_coerce_operator_datetime`` in
``courses_shared.py``. The later UTC conversion fix had to patch both copies.
"""

from __future__ import annotations

import ast
import sys
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_ROOT = REPO_ROOT / "src" / "api" / "flaskr"
HELPER_PATH = "src/api/flaskr/service/shifu/admin_operations/shared.py"
HELPER_FUNCTION = "coerce_operator_datetime"
COPY_NAMES = frozenset({HELPER_FUNCTION, "_coerce_operator_datetime"})
COPY_MARKER = "Failed to parse operator datetime value"
MESSAGE = (
    "operator datetime coercion belongs in coerce_operator_datetime() "
    "in flaskr.service.shifu.admin_operations.shared. "
    "Import that helper instead of copying it."
)


@dataclass(frozen=True)
class Violation:
    """One copied operator datetime helper."""

    path: str
    line: int
    message: str

    def format(self) -> str:
        """Return the path, line, and fix in one line."""
        return f"{self.path}:{self.line}: {self.message}"


def _span(node: ast.AST) -> tuple[int, int]:
    return (node.lineno, node.end_lineno or node.lineno)


def _contains_marker(node: ast.AST) -> bool:
    return any(
        isinstance(child, ast.Constant)
        and isinstance(child.value, str)
        and COPY_MARKER in child.value
        for child in ast.walk(node)
    )


def find_violations(source: str, path: str) -> list[Violation]:
    """Return copied operator datetime helpers in ``source``.

    ``path`` is the repo-relative POSIX path. The body of
    ``coerce_operator_datetime`` in ``admin_operations/shared.py`` is the
    only allowed implementation. A nested function inside that helper is
    still a violation. A call, import, comment, or docstring that mentions
    the helper is not a definition and is ignored.
    """
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return [
            Violation(
                path,
                exc.lineno or 1,
                f"cannot parse file: {exc.msg}",
            )
        ]

    in_helper_file = Path(path).as_posix() == HELPER_PATH
    violations: list[Violation] = []
    allowed_canonical = False
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        is_canonical = (
            in_helper_file
            and node.name == HELPER_FUNCTION
            and node.col_offset == 0
            and not allowed_canonical
        )
        if is_canonical:
            allowed_canonical = True
            continue
        if node.name in COPY_NAMES or _contains_marker(node):
            violations.append(Violation(path, node.lineno, MESSAGE))
    return sorted(violations, key=lambda item: item.line)


def scan_backend(root: Path = BACKEND_ROOT) -> list[Violation]:
    """Scan production backend Python for copied operator datetime helpers."""
    violations: list[Violation] = []
    for path in sorted(root.rglob("*.py")):
        relative = path.relative_to(REPO_ROOT).as_posix()
        source = path.read_text(encoding="utf-8")
        violations.extend(find_violations(source, relative))
    return violations


def main() -> int:
    """Fail when operator datetime coercion is copied."""
    violations = scan_backend()
    if not violations:
        print("Operator datetime coerce check passed.")
        return 0
    print(
        "Copied operator datetime coercion. "
        "Import coerce_operator_datetime() from "
        "flaskr.service.shifu.admin_operations.shared:"
    )
    for violation in violations:
        print(f" - {violation.format()}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
