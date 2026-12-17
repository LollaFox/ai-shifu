"""OpenAI Live WebRTC authorization. No provider secrets persist in session state."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

import requests

from .live_follow_up_config import GPT_LIVE_MODEL_ID
from .live_transport import LiveConnection, LiveSetupError

if TYPE_CHECKING:
    from datetime import datetime

    from .live_transport import LiveHistoryTurn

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
                and not url.query
                and not url.fragment
                and not any(c.isspace() or c == "\\" for c in self.base)
            )
        except ValueError:
            return False

    def connect(
        self,
        *,
        voice: str,
        instruction: str,
        history: tuple[LiveHistoryTurn, ...],
        issued_at: datetime,
    ) -> LiveConnection:
        """Exchange the SDP once. Only a definite rejection releases risk capacity."""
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
        try:
            response = requests.post(
                self.base.rstrip("/") + "/live/sessions",
                headers={"Authorization": f"Bearer {self.api_key}"},
                json={
                    "session": session,
                    "transport": {"type": "webrtc", "sdp": self.offer},
                },
                allow_redirects=False,
                timeout=(3, 10),
            )
            if response.status_code != 201:
                raise LiveSetupError(
                    undisclosed=response.status_code in {400, 401, 403, 404, 422, 429}
                )
            data = response.json()
        except (requests.RequestException, ValueError):
            raise LiveSetupError from None
        transport = data.get("transport") if isinstance(data, dict) else None
        if (
            not isinstance(transport, dict)
            or transport.get("type") != "webrtc"
            or not _valid_sdp(transport.get("sdp"))
        ):
            raise LiveSetupError
        return LiveConnection(
            issued_at + timedelta(minutes=15), {"webrtc_answer": transport["sdp"]}
        )
