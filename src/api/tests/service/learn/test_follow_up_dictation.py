"""Exercise follow-up dictation separately from a live conversation."""

import io
import wave
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from flask.testing import FlaskClient
from flaskr.common import config, shifu_context
from flaskr.common.cache_provider import InMemoryCacheProvider
from flaskr.service.common.models import AppError
from flaskr.service.learn import follow_up_dictation as audio
from flaskr.service.learn import live_follow_up_routes as routes
from flaskr.service.shifu.consts import ASK_MODE_DISABLE
from werkzeug.test import TestResponse as HTTPResponse

from tests.service.learn.test_live_follow_up_routes import _route_app

URL = "/api/learn/shifu/course/follow-up/lesson/transcription"
PCM = b"\x00\x10" * 16000


RouteSetup = tuple[FlaskClient, Mock, Mock]


@pytest.fixture
def setup(monkeypatch: pytest.MonkeyPatch) -> RouteSetup:
    app = _route_app(monkeypatch, enabled=False)
    monkeypatch.setattr(shifu_context, "_get_shifu_creator_bid_cached", lambda *_: None)
    monkeypatch.setattr(routes, "is_follow_up_dictation_enabled", lambda: True)
    access = Mock()
    monkeypatch.setattr(routes, "_require_course_access", access)
    source = SimpleNamespace(
        progress_record_bid="record",
        source=SimpleNamespace(preview_mode=False),
        structure=None,
    )
    monkeypatch.setattr(routes, "resolve_lesson_source", Mock(return_value=source))
    monkeypatch.setattr(routes, "_load_anchor", Mock(return_value=source))
    monkeypatch.setattr(
        routes, "get_follow_up_info_v2", Mock(return_value=SimpleNamespace(ask_mode=1))
    )
    monkeypatch.setattr(audio, "get_redis_client", lambda: None)
    monkeypatch.setattr(audio, "cache", Mock(incr=Mock(return_value=1)))
    monkeypatch.setattr(
        audio,
        "get_litellm_params_and_model",
        Mock(return_value=({}, "gpt-transcribe", "openai")),
    )
    send = Mock(return_value=SimpleNamespace(text="  A question?  "))
    monkeypatch.setattr(audio.litellm, "transcription", send)
    return app.test_client(), access, send


def upload(
    client: FlaskClient,
    pcm: bytes = PCM,
    mime: str = "audio/pcm",
    origin: str = "http://localhost",
    **fields: object,
) -> HTTPResponse:
    data = {
        "anchor_element_bid": "block",
        "file": (io.BytesIO(pcm), "input.pcm", mime),
        **fields,
    }
    return client.post(URL, data=data, headers={"Origin": origin})


def test_transcription_is_private_and_independent_of_voice_chat(
    setup: RouteSetup,
) -> None:
    client, access, send = setup
    response = upload(client)
    assert response.headers["Cache-Control"] == "no-store"
    assert response.get_json()["data"] == {"text": "A question?"}
    assert access.call_args.kwargs == {
        "shifu_bid": "course",
        "outline_bid": "lesson",
        "user_bid": "user-1",
        "preview_mode": False,
    }
    audio.get_litellm_params_and_model.assert_called_once_with("openai/gpt-transcribe")
    send.assert_called_once()
    args = send.call_args.kwargs
    assert args["model"] == "gpt-transcribe"
    assert args["max_retries"] == 0
    name, data, mime = args["file"]
    assert name == "question.wav"
    assert mime == "audio/wav"
    with wave.open(io.BytesIO(data)) as wav:
        assert wav.getparams()[:4] == (1, 2, 16000, 16000)
        assert wav.readframes(16000) == PCM


@pytest.mark.parametrize(
    "case",
    [
        "disabled",
        "anonymous",
        "course",
        "stale",
        "blocked",
        "rate",
        "site",
        "missing",
        "empty",
        "invalid",
        "short",
        "silent",
        "mime",
        "duplicate",
        "origin",
        "preview",
    ],
)
def test_no_paid_request_on_rejection(
    setup: RouteSetup, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    client, access, send = setup
    if case == "disabled":
        monkeypatch.setattr(routes, "is_follow_up_dictation_enabled", lambda: False)
    if case == "anonymous":
        monkeypatch.setattr(routes, "_request_user_bid", lambda: "")
    if case == "course":
        access.side_effect = lambda *_args, **_kwargs: routes.raise_param_error(
            "shifu_bid"
        )
    if case == "stale":
        routes._load_anchor.return_value = SimpleNamespace(progress_record_bid="old")
    if case == "blocked":
        routes.get_follow_up_info_v2.return_value.ask_mode = ASK_MODE_DISABLE
    if case == "rate":
        audio.cache.incr.return_value = 31
    if case == "site":
        audio.cache.incr.side_effect = [1, 601]
    overrides = {
        "missing": {"file": None},
        "empty": {"pcm": b""},
        "invalid": {"pcm": PCM + b"x"},
        "short": {"pcm": b"xx"},
        "silent": {"pcm": bytes(32000)},
        "mime": {"mime": "text/plain"},
        "duplicate": {
            "file": [
                (io.BytesIO(PCM), "a.pcm", "audio/pcm"),
                (io.BytesIO(PCM), "b.pcm", "audio/pcm"),
            ]
        },
        "origin": {"origin": "https://elsewhere.invalid"},
        "preview": {"preview_mode": "maybe"},
    }
    with pytest.raises(AppError) as exc:
        upload(client, **overrides.get(case, {}))
    if case in {"rate", "site"}:
        assert exc.value.code == 4024
    send.assert_not_called()


def test_gateway_preserves_origin_port_and_rejects_another_port(
    setup: RouteSetup,
) -> None:
    client, _, send = setup
    origin = "http://localhost:8080"

    def submit(request_origin: str) -> HTTPResponse:
        return client.post(
            URL,
            base_url=origin,
            headers={"Origin": request_origin, "X-Forwarded-Proto": "http"},
            data={
                "anchor_element_bid": "block",
                "file": (io.BytesIO(PCM), "input.pcm", "audio/pcm"),
            },
        )

    assert submit(origin).get_json()["data"]["text"] == "A question?"
    with pytest.raises(AppError):
        submit("http://localhost:8081")
    send.assert_called_once()


def test_paid_attempts_count_provider_errors_and_reset_on_the_hour(
    setup: RouteSetup, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _, send = setup
    clock = Mock(return_value=3599)
    monkeypatch.setattr(audio, "time", SimpleNamespace(time=clock))
    # Use the same counter semantics as a single-process installation.
    counter = InMemoryCacheProvider()
    monkeypatch.setattr(audio, "cache", counter)
    monkeypatch.setattr(audio, "get_redis_key_prefix", lambda _: "")
    counter.set("dictation:0:user:user-1", 29)
    counter.set("dictation:0:site", 599)
    send.side_effect = TimeoutError()
    with pytest.raises(AppError):
        upload(client)
    send.side_effect = None
    with pytest.raises(AppError):
        upload(client)
    send.assert_called_once()
    assert int(counter.get("dictation:0:site")) == 600
    clock.return_value = 3600
    assert upload(client).get_json()["data"]["text"] == "A question?"
    assert send.call_count == 2


def test_configured_redis_error_blocks_the_provider(
    setup: RouteSetup, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _, send = setup
    monkeypatch.setattr(audio, "get_redis_client", object)
    broken = Mock()
    broken.incr.side_effect = audio.RedisError()
    monkeypatch.setattr(audio, "redis_cache", broken)
    with pytest.raises(AppError):
        upload(client)
    send.assert_not_called()
    audio.cache.incr.assert_not_called()


def test_duration_and_request_limits(setup: RouteSetup) -> None:
    client, _, send = setup
    assert upload(client, PCM * 120).get_json()["data"]["text"] == "A question?"
    with pytest.raises(AppError):
        upload(client, PCM * 120 + b"xx")
    assert upload(client, PCM * 123).status_code == 413
    send.assert_called_once()


@pytest.mark.parametrize("result", ["", " ", None, TimeoutError("sensitive detail")])
def test_transcription_failures_are_sanitized(
    setup: RouteSetup, result: object, caplog: pytest.LogCaptureFixture
) -> None:
    client, _, send = setup
    if isinstance(result, Exception):
        send.side_effect = result
    else:
        send.return_value.text = result
    with pytest.raises(AppError) as exc:
        upload(client, preview_mode="true")
    assert "sensitive detail" not in str(exc.value) + caplog.text
    send.assert_called_once()


def test_deployment_switch_requires_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    values = {}
    monkeypatch.setattr(
        config, "get_config", lambda key, default=None: values.get(key, default)
    )
    assert not config.is_follow_up_dictation_enabled()
    values["FOLLOW_UP_DICTATION_ENABLED"] = True
    assert not config.is_follow_up_dictation_enabled()
    values["OPENAI_API_KEY"] = "test"
    assert config.is_follow_up_dictation_enabled()
    values["FOLLOW_UP_DICTATION_ENABLED"] = "false"
    assert not config.is_follow_up_dictation_enabled()
