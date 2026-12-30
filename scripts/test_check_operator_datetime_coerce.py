#!/usr/bin/env python3
"""Prove the operator datetime coerce check rejects the copied helper."""

from __future__ import annotations

import unittest
from pathlib import Path

import check_operator_datetime_coerce

REPO_ROOT = Path(__file__).resolve().parent.parent
HELPER_PATH = "src/api/flaskr/service/shifu/admin_operations/shared.py"
COPY_PATH = "src/api/flaskr/service/shifu/admin_operations/courses_shared.py"

# The operator-admin split copied this helper into courses_shared.py. The
# later UTC conversion fix had to patch both copies.
HISTORICAL_COURSES_SHARED_COPY = """
def _coerce_operator_datetime(value: object) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return to_naive_utc(value)
    if isinstance(value, str):
        normalized = value.strip()
        if not normalized:
            return None
        if normalized.endswith("Z"):
            normalized = f"{normalized[:-1]}+00:00"
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            current_app.logger.warning(
                "Failed to parse operator datetime value '%s'",
                value,
            )
            return None
        return to_naive_utc(parsed)
    current_app.logger.warning(
        "Unexpected operator datetime value type '%s'",
        type(value).__name__,
    )
    return None
"""

CANONICAL = """
def coerce_operator_datetime(value):
    if isinstance(value, str):
        current_app.logger.warning(
            "Failed to parse operator datetime value '%s'",
            value,
        )
    return value
"""

IMPORTED = """
from flaskr.service.shifu.admin_operations.shared import coerce_operator_datetime

def joined_at(value):
    # coerce_operator_datetime is not a definition in a comment.
    note = "coerce_operator_datetime"
    return coerce_operator_datetime(value), note
"""

RENAMED_COPY = """
def parse_course_user_joined_at(value):
    current_app.logger.warning(
        "Failed to parse operator datetime value '%s'",
        value,
    )
    return None
"""

NESTED_COPY = """
def coerce_operator_datetime(value):
    def _coerce_operator_datetime(item):
        current_app.logger.warning(
            "Failed to parse operator datetime value '%s'",
            item,
        )
        return None

    return _coerce_operator_datetime(value)
"""


class OperatorDatetimeCoerceCheckTest(unittest.TestCase):
    """The check fails on the copied helper and passes the shared one."""

    def test_historical_courses_shared_copy_fails(self) -> None:
        violations = check_operator_datetime_coerce.find_violations(
            HISTORICAL_COURSES_SHARED_COPY,
            COPY_PATH,
        )
        assert len(violations) == 1
        assert violations[0].line == 2
        assert "coerce_operator_datetime()" in violations[0].message

    def test_canonical_helper_passes(self) -> None:
        assert (
            check_operator_datetime_coerce.find_violations(CANONICAL, HELPER_PATH) == []
        )

    def test_import_and_call_pass(self) -> None:
        assert (
            check_operator_datetime_coerce.find_violations(
                IMPORTED,
                "src/api/flaskr/service/shifu/admin_operations/courses_users.py",
            )
            == []
        )

    def test_renamed_copy_with_the_same_warning_fails(self) -> None:
        violations = check_operator_datetime_coerce.find_violations(
            RENAMED_COPY,
            COPY_PATH,
        )
        assert len(violations) == 1
        assert "coerce_operator_datetime()" in violations[0].message

    def test_copy_nested_in_the_canonical_helper_fails(self) -> None:
        violations = check_operator_datetime_coerce.find_violations(
            NESTED_COPY,
            HELPER_PATH,
        )
        assert len(violations) == 1
        assert violations[0].line == 3

    def test_canonical_helper_copied_into_another_file_fails(self) -> None:
        violations = check_operator_datetime_coerce.find_violations(
            CANONICAL,
            COPY_PATH,
        )
        assert len(violations) == 1

    def test_production_tree_has_one_operator_datetime_coerce(self) -> None:
        assert check_operator_datetime_coerce.scan_backend() == []
        helper = (REPO_ROOT / HELPER_PATH).read_text(encoding="utf-8")
        copy_site = (REPO_ROOT / COPY_PATH).read_text(encoding="utf-8")
        assert check_operator_datetime_coerce.find_violations(helper, HELPER_PATH) == []
        assert (
            check_operator_datetime_coerce.find_violations(copy_site, COPY_PATH) == []
        )
        assert "def _coerce_operator_datetime" not in copy_site
        assert "def coerce_operator_datetime" in helper


if __name__ == "__main__":
    unittest.main()
