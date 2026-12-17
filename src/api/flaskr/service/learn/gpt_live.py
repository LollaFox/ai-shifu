"""OpenAI Live WebRTC authorization. No provider secrets persist in session state."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from threading import BoundedSemaphore, Thread
from time import monotonic
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

import requests

from .live_follow_up_config import GPT_LIVE_MODEL_ID, LIVE_FOLLOW_UP_SESSION_SECONDS
from .live_transport import LiveConnection, LiveSetupError

if TYPE_CHECKING:
    from datetime import datetime

    from .live_transport import LiveHistoryTurn

# Bound wall-clock setup inside the 15-second admission window. A stalled
# upstream request keeps its worker slot even after the route stops waiting.
_REQUEST_TIMEOUT_SECONDS = 10.0
_REQUEST_SLOTS = BoundedSemaphore(6)
_SERVER_EVENTS = (
    "session.started",
    "session.closed",
    "error",
    "session.input_transcript.delta",
    "session.output_transcript.delta",
)


def _valid_sdp(value: object) -> bool:
    return (
        isinstance(value, str)
        and value.startswith(("v=0\r\n", "v=0\n"))
        and len(value) <= 48 * 1024
    )


@dataclass(frozen=True)
class GptLive:
    """Authorize one offer without sending a credential to the browser."""

    api_key: str = field(repr=False)
    base: str
    offer: str = field(repr=False)

    def validate(self) -> bool:
        """Reject unsafe endpoints and malformed offers before reserving capacity."""
        try:
            url = urlsplit(self.base)
            return bool(
                self.api_key
                and _valid_sdp(self.offer)
                and url.scheme == "https"
                and url.hostname
                and url.username is None
                and url.port != 0
                and "?" not in self.base
                and "#" not in self.base
                and not any(c.isspace() or c == "\\" for c in self.base)
            )
        except ValueError:
            return False

    def _exchange(self, session: dict[str, object]) -> object:
        """Bound the whole exchange, including a response that trickles in forever."""
        slots = _REQUEST_SLOTS
        if not slots.acquire(blocking=False):
            raise LiveSetupError(undisclosed=True)
        deadline = monotonic() + _REQUEST_TIMEOUT_SECONDS
        data: object = None
        failure: LiveSetupError | None = None

        def provision() -> None:
            nonlocal data, failure
            try:
                if monotonic() >= deadline:
                    failure = LiveSetupError(undisclosed=True, error_type=TimeoutError)
                    return
                response = requests.post(
                    self.base.rstrip("/") + "/live/sessions",
                    headers={"Authorization": f"Bearer {self.api_key}"},
                    json={
                        "session": session,
                        "transport": {"type": "webrtc", "sdp": self.offer},
                    },
                    allow_redirects=False,
                    timeout=(3, _REQUEST_TIMEOUT_SECONDS),
                )
                status = response.status_code
                if status != 201:
                    failure = LiveSetupError(
                        undisclosed=status in {400, 401, 403, 404, 422, 429},
                        status_code=status,
                    )
                else:
                    data = response.json()
            except Exception as exc:
                # Never propagate provider bodies, SDP or credentials from the worker.
                failure = LiveSetupError(error_type=type(exc))
            finally:
                slots.release()

        try:
            worker = Thread(target=provision, name="gpt-live-exchange", daemon=True)
            worker.start()
        except Exception as exc:
            slots.release()
            raise LiveSetupError(undisclosed=True, error_type=type(exc)) from None
        worker.join(timeout=max(0, deadline - monotonic()))
        if not worker.is_alive():
            if failure is not None:
                raise failure
            if monotonic() < deadline:
                return data
        # A late private answer cannot complete admission or change the lease.
        raise LiveSetupError(error_type=TimeoutError)

    def connect(
        self,
        *,
        voice: str,
        instruction: str,
        history: tuple[LiveHistoryTurn, ...],
        issued_at: datetime,
    ) -> LiveConnection:
        """Exchange the SDP once and retain the reservation on uncertain delivery."""
        session = {
            "model": GPT_LIVE_MODEL_ID,
            "instructions": instruction,
            "audio": {"output": {"voice": voice}},
            "input": [
                {
                    "type": "message",
                    "role": turn.role,
                    "content": [
                        {
                            "type": "output_text"
                            if turn.role == "assistant"
                            else "input_text",
                            "text": turn.text,
                        }
                    ],
                }
                for turn in history
            ],
            "store": False,
            "client": {
                "data_channel": {
                    "allowed_client_events": ["session.close"],
                    "allowed_server_events": [
                        {"type": event} for event in _SERVER_EVENTS
                    ],
                }
            },
        }
        data = self._exchange(session)
        transport = data.get("transport") if isinstance(data, dict) else None
        if (
            not isinstance(transport, dict)
            or transport.get("type") != "webrtc"
            or not _valid_sdp(transport.get("sdp"))
        ):
            raise LiveSetupError(status_code=201, error_type=ValueError)
        return LiveConnection(
            issued_at + timedelta(seconds=LIVE_FOLLOW_UP_SESSION_SECONDS),
            {"webrtc_answer": transport["sdp"]},
        )
