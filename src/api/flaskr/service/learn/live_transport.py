"""Transport-independent admission results and prompt history."""

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class LiveHistoryTurn:
    """One spoken or classroom message scoped to this provider."""

    role: str
    text: str


@dataclass(frozen=True)
class LiveConnection:
    """One-use connection details sent only to the admitting browser."""

    expires_at: datetime
    details: dict[str, object]


class LiveSetupError(RuntimeError):
    """Provider setup failed. Preserve the reservation on ambiguous delivery."""

    def __init__(self, *, undisclosed: bool = False) -> None:
        """Record whether the provider definitely declined this start."""
        super().__init__("live_setup_failed")
        self.undisclosed = undisclosed
