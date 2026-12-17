"""Select and validate the course-owned Live transport before admission."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import TYPE_CHECKING

from flaskr.common import llm_routing
from flaskr.service.common.models import raise_param_error
from flaskr.util.datetime import to_utc_iso

from .gemini_live_token import (
    GEMINI_LIVE_CONSTRAINED_ENDPOINT,
    GEMINI_LIVE_TOKEN_CONNECT_SECONDS,
    GEMINI_LIVE_TOKEN_LIFETIME_SECONDS,
    GeminiLiveTokenError,
    GeminiLiveTokenTimeoutError,
    build_gemini_live_client_setup,
    build_gemini_live_history_message,
)
from .gpt_live import GptLive
from .live_follow_up_config import GEMINI_LIVE_MODEL_ID, GPT_LIVE_MODEL_ID
from .live_transport import LiveConnection, LiveSetupError

if TYPE_CHECKING:
    from collections.abc import Callable
    from datetime import datetime

    from .gemini_live_token import GeminiLiveEphemeralToken
    from .live_transport import LiveHistoryTurn


@dataclass(frozen=True)
class GeminiLive:
    """Mint constrained browser WebSocket access using the configured Google endpoint."""

    api_key: str = field(repr=False)
    base: str
    mint: Callable[..., GeminiLiveEphemeralToken]

    def connect(
        self,
        *,
        voice: str,
        instruction: str,
        history: tuple[LiveHistoryTurn, ...],
        issued_at: datetime,
    ) -> LiveConnection:
        """Limit the token and its connection window to the admitted lifetime."""
        setup = {
            "model": GEMINI_LIVE_MODEL_ID,
            "voice_name": voice,
            "include_initial_history": bool(history),
        }
        try:
            token = self.mint(
                api_key=self.api_key,
                api_base_url=self.base,
                system_instruction=instruction,
                current_time=issued_at,
                **setup,
            )
        except GeminiLiveTokenError as exc:
            raise LiveSetupError(
                undisclosed=not isinstance(exc, GeminiLiveTokenTimeoutError)
            ) from None
        if token.expires_at != issued_at + timedelta(
            seconds=GEMINI_LIVE_TOKEN_LIFETIME_SECONDS
        ) or token.new_session_expires_at != issued_at + timedelta(
            seconds=GEMINI_LIVE_TOKEN_CONNECT_SECONDS
        ):
            raise LiveSetupError(undisclosed=True)
        return LiveConnection(
            token.expires_at,
            {
                "ephemeral_token": token.token,
                "websocket_url": GEMINI_LIVE_CONSTRAINED_ENDPOINT,
                "setup": build_gemini_live_client_setup(**setup),
                "history": build_gemini_live_history_message(history),
                "new_session_expires_at": to_utc_iso(token.new_session_expires_at),
            },
        )


def resolve_live_transport(
    model: str, payload: dict[str, object], config: Callable, mint: Callable
) -> GptLive | GeminiLive:
    """Accept only the handshake matching this lesson's effective model."""
    if model == GPT_LIVE_MODEL_ID:
        provider = GptLive(
            str(config("OPENAI_API_KEY", "") or "").strip(),
            str(config("OPENAI_BASE_URL", "") or "").strip()
            or "https://api.openai.com/v1",
            payload.get("webrtc_offer"),
        )
        if provider.validate() and "initial_question" not in payload:
            return provider
    elif model == GEMINI_LIVE_MODEL_ID and "webrtc_offer" not in payload:
        key = next(
            (
                key
                for name in llm_routing.GEMINI_API_KEY_ENVS
                if (key := str(config(name, "") or "").strip())
            ),
            "",
        )
        if key:
            return GeminiLive(
                key,
                llm_routing.config_value(
                    "GEMINI_API_BASE", lambda name: config(name, "")
                ),
                mint,
            )
    return raise_param_error("live_follow_up")
