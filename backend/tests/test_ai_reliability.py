"""Production reliability of the assistant (D137): direct answers that do not
need the model, provider failures told apart and retried only when that can
help, failed requests not charged to the daily allowance, request ids shared
with the browser, safe structured logs, the stream's keepalive, readiness."""

import asyncio
import json
import logging
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.api.v1.endpoints import ai_agent
from app.core.config import settings
from app.main import app
from app.models.ai import AiUsage
from app.services.ai import intents
from app.services.ai.provider import AiUnavailableError, Reply, get_provider
from tests.test_ai_agent import ScriptedProvider, text_reply

BASE = "/api/v1/ai"


class NoModel(ScriptedProvider):
    """A provider that must not be called (the request should not need the model)."""

    async def complete(self, **kwargs):
        raise AssertionError("the model was called")


@pytest.fixture
def provider(client):
    fake = ScriptedProvider()
    app.dependency_overrides[get_provider] = lambda: fake
    return fake


def parse_sse(body: str) -> list[tuple[str, dict]]:
    events = []
    for block in body.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in block.splitlines() if not line.startswith(":"))
        if "event" in lines:
            events.append((lines["event"], json.loads(lines["data"])))
    return events


# ---- which requests are answered directly ---------------------------------------------------


@pytest.mark.parametrize(
    ("text", "tool", "arguments"),
    [
        ("Show my upcoming appointments.", "get_my_appointments", {"scope": "upcoming"}),
        ("show my upcoming appointments", "get_my_appointments", {"scope": "upcoming"}),
        ("Show my past appointments", "get_my_appointments", {"scope": "past"}),
        ("Show my appointments", "get_my_appointments", {"scope": "all"}),
        ("my appointments", "get_my_appointments", {"scope": "all"}),
        ("What are my next appointments?", "get_my_appointments", {"scope": "upcoming"}),
        ("Please list my cancelled bookings", "get_my_appointments", {"scope": "cancelled"}),
        ("Can you show me my previous appointments please?", "get_my_appointments", {"scope": "past"}),
        ("Show my medical reports", "list_medical_documents", {}),
    ],
)
def test_clear_requests_for_ones_own_records_are_recognised(text, tool, arguments):
    assert intents.match(text) == intents.DirectRequest(tool, arguments)


@pytest.mark.parametrize(
    "text",
    [
        "Which of my appointments is with a cardiologist?",
        "Cancel my next appointment",
        "Book me with Emily Carter",
        "Find a dermatologist",
        "Summarize my latest medical report",
        "Show my appointments with Dr. Emily Carter next week",
        "Hello",
        "",
    ],
)
def test_anything_else_goes_to_the_model(text):
    assert intents.match(text) is None


async def test_upcoming_appointments_are_answered_without_the_model(client, clinic, db_session):
    app.dependency_overrides[get_provider] = lambda: NoModel()
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    booked = await client.post(
        "/api/v1/appointments/",
        json={"doctor_id": str(clinic.doctor_a.id), "starts_at": clinic.slot(3, "10:00").isoformat()},
        headers=alice,
    )
    assert booked.status_code == 201, booked.text
    before = (await client.get(f"{BASE}/usage/me", headers=alice)).json()

    response = await client.post(f"{BASE}/messages/stream", json={"text": "Show my upcoming appointments."}, headers=alice)
    kind, done = parse_sse(response.text)[-1]
    assert kind == "done", response.text
    answer = done["assistant_message"]
    assert "You have 1 upcoming appointment" in answer["content"] and "Doctor Alpha" in answer["content"]
    [card] = answer["results"]
    assert card["kind"] == "appointment_history" and len(card["items"]) == 1
    # No model call: nothing charged to the allowance, nothing recorded as AI usage.
    after = (await client.get(f"{BASE}/usage/me", headers=alice)).json()
    assert after["remaining_today"] == before["remaining_today"]
    assert (await db_session.scalars(select(AiUsage).where(AiUsage.user_id == clinic.patient_a.user_id))).all() == []


async def test_a_direct_answer_shows_only_the_callers_own_appointments(client, clinic):
    app.dependency_overrides[get_provider] = lambda: NoModel()
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)
    for headers, hhmm in ((alice, "10:00"), (bob, "11:00")):
        response = await client.post(
            "/api/v1/appointments/",
            json={"doctor_id": str(clinic.doctor_a.id), "starts_at": clinic.slot(3, hhmm).isoformat()},
            headers=headers,
        )
        assert response.status_code == 201
    answer = (await client.post(f"{BASE}/messages", json={"text": "show my appointments"}, headers=bob)).json()
    items = answer["assistant_message"]["results"][0]["items"]
    assert len(items) == 1 and items[0]["start"].startswith("11")


async def test_staff_and_failed_lookups_still_go_to_the_model(client, clinic, provider, monkeypatch):
    from app.services import appointment_service

    async def broken(*args, **kwargs):
        raise RuntimeError("database went away")

    monkeypatch.setattr(appointment_service, "list_appointments", broken)
    provider.replies = [text_reply("I couldn't load them just now.")]
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    sent = await client.post(f"{BASE}/messages", json={"text": "show my appointments"}, headers=alice)
    assert sent.status_code == 200 and len(provider.calls) == 1  # the failed direct lookup fell back


# ---- provider failures: retried when it can help, never charged to the allowance ----------------


async def test_an_overloaded_provider_is_retried_and_then_answers(client, clinic, provider, caplog):
    provider.replies = [AiUnavailableError("busy", code="AI_PROVIDER_BUSY", category="provider_overloaded", provider_status=503),
                        text_reply("Hello!")]
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    with caplog.at_level(logging.INFO):
        sent = await client.post(f"{BASE}/messages", json={"text": "hello"}, headers=alice)
    assert sent.status_code == 200 and sent.json()["assistant_message"]["content"] == "Hello!"
    [retry] = [r for r in caplog.records if r.getMessage() == "ai_provider_retry"]
    assert (retry.code, retry.category, retry.provider_status, retry.attempt) == ("AI_PROVIDER_BUSY", "provider_overloaded", 503, 1)


@pytest.mark.parametrize("code", ["AI_AUTH_FAILED", "AI_MODEL_UNAVAILABLE", "AI_QUOTA_EXHAUSTED", "AI_REQUEST_REJECTED", "AI_RATE_LIMITED"])
async def test_permanent_or_quota_failures_are_not_retried(client, clinic, provider, code):
    provider.replies = [AiUnavailableError("no", code=code), text_reply("never reached")]
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    response = await client.post(f"{BASE}/messages", json={"text": "hello"}, headers=alice)
    assert response.status_code == 503 and response.json()["error"]["code"] == code
    assert len(provider.calls) == 1


async def test_a_failed_request_does_not_use_up_the_daily_allowance(client, clinic, provider, db_session, monkeypatch):
    monkeypatch.setattr(settings, "ai_daily_request_limit", 2)
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    provider.replies = [AiUnavailableError("down")] * 3 + [AiUnavailableError("down")] * 3 + [text_reply("one"), text_reply("two")]
    for _ in range(2):
        assert (await client.post(f"{BASE}/messages", json={"text": "hello"}, headers=alice)).status_code == 503
    usage = (await client.get(f"{BASE}/usage/me", headers=alice)).json()
    assert usage["remaining_today"] == 2 and usage["requests_today"] == 0
    # The failures are still recorded (cost, per-minute limit).
    rows = (await db_session.scalars(select(AiUsage).where(AiUsage.user_id == clinic.patient_a.user_id))).all()
    assert [r.status for r in rows] == ["failed", "failed"] and all(r.error_code == "AI_UNAVAILABLE" for r in rows)
    # Two answered messages fit the limit of two; the third is refused.
    for text in ("a", "b"):
        assert (await client.post(f"{BASE}/messages", json={"text": text}, headers=alice)).status_code == 200
    third = await client.post(f"{BASE}/messages", json={"text": "c"}, headers=alice)
    assert third.status_code == 429 and third.json()["error"]["code"] == "AI_USER_DAILY_LIMIT"


# ---- correlation, structured logs, stream -------------------------------------------------------


async def test_the_browsers_request_id_names_the_request_and_its_failure(client, clinic, provider, caplog):
    provider.replies = [AiUnavailableError("down", code="AI_AUTH_FAILED", category="provider_auth_failed", provider_status=403)]
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    mine = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
    with caplog.at_level(logging.INFO):
        response = await client.post(
            f"{BASE}/messages/stream", json={"text": "a private question"}, headers={**alice, "X-Request-ID": mine}
        )
    assert response.headers["x-request-id"] == mine
    [(kind, error)] = parse_sse(response.text)
    assert kind == "error" and error["request_id"] == mine
    assert (error["code"], error["status"], error["category"], error["retryable"]) == ("AI_AUTH_FAILED", 503, "provider_auth_failed", False)
    [log] = [r for r in caplog.records if r.getMessage() == "ai_request_failed"]
    assert (log.code, log.category, log.provider_status, log.http_status, log.retryable) == (
        "AI_AUTH_FAILED", "provider_auth_failed", 403, 503, False)
    # Nothing private in any line written for this request.
    assert not any("a private question" in json.dumps(vars(r), default=str) for r in caplog.records)


async def test_a_malformed_request_id_is_replaced(client, clinic):
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    response = await client.get(f"{BASE}/usage/me", headers={**alice, "X-Request-ID": "bad id\nwith newline"})
    assert response.headers["x-request-id"] != "bad id\nwith newline" and len(response.headers["x-request-id"]) == 32


async def test_a_conversation_error_in_a_stream_keeps_its_real_status(client, clinic, provider):
    from uuid import uuid4

    alice = await clinic.headers_for(clinic.patient_a.user_id)
    response = await client.post(f"{BASE}/messages/stream", json={"text": "hi", "conversation_id": str(uuid4())}, headers=alice)
    [(kind, error)] = parse_sse(response.text)
    assert kind == "error" and error["status"] == 404 and error["retryable"] is False


async def test_a_slow_answer_gets_keepalives_and_then_its_answer(client, clinic, monkeypatch):
    monkeypatch.setattr(ai_agent, "KEEPALIVE_SECONDS", 0.05)

    class Slow(ScriptedProvider):
        async def complete(self, *, system, turns, tools, on_text=None):
            await asyncio.sleep(0.3)
            if on_text:
                await on_text("Done.")
            return Reply(text="Done.", tool_calls=[])

    app.dependency_overrides[get_provider] = lambda: Slow()
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    body = (await client.post(f"{BASE}/messages/stream", json={"text": "hello"}, headers=alice)).text
    assert body.startswith(": keepalive\n\n")
    assert parse_sse(body)[-1][0] == "done"


# ---- health ---------------------------------------------------------------------------------


async def test_liveness_and_readiness_are_separate(client):
    live = await client.get("/health")
    assert live.status_code == 200 and live.json()["status"] == "healthy"
    ready = await client.get("/health/ready")
    body = ready.json()
    assert set(body) == {"ready", "database", "schema", "ai_configured"}  # booleans and a state, nothing else
    assert body["database"] is True and ready.status_code == (200 if body["ready"] else 503)


async def test_readiness_reports_a_database_outage_without_failing_liveness(client, monkeypatch):
    from app import main

    class Down:
        def connect(self):
            raise ConnectionRefusedError("no database")

    monkeypatch.setattr(main, "engine", Down())
    ready = await client.get("/health/ready")
    assert ready.status_code == 503 and ready.json()["database"] is False
    assert (await client.get("/health")).status_code == 200


# ---- configuration pasted into a dashboard, and the admin's check ------------------------------


def test_ai_values_pasted_with_spaces_or_quotes_are_cleaned():
    from app.core.config import Settings

    cleaned = Settings(ai_provider="gemini", gemini_api_key=' "AIza-test"\n', gemini_model="gemini-3.5-flash-lite \r\n")
    assert cleaned.gemini_api_key.get_secret_value() == "AIza-test"
    assert cleaned.gemini_model == "gemini-3.5-flash-lite"
    assert Settings(gemini_api_key="   ").gemini_api_key is None


async def test_only_administrators_run_the_ai_check(client, clinic):
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    assert (await client.get(f"{BASE}/diagnostics", headers=alice)).status_code == 403


async def test_the_ai_check_reports_a_rejected_key_without_the_key(client, clinic, monkeypatch):
    from pydantic import SecretStr

    from app.core.config import AiProvider
    from app.services.ai import gemini_provider

    monkeypatch.setattr(settings, "ai_provider", AiProvider.gemini)
    monkeypatch.setattr(settings, "gemini_model", "gemini-3.5-flash-lite")
    monkeypatch.setattr(settings, "gemini_api_key", SecretStr("secret-key-value"))

    async def rejected(model, api_key, client=None):
        raise AiUnavailableError("no", code="AI_AUTH_FAILED", category="provider_auth_failed", provider_status=403)

    monkeypatch.setattr(gemini_provider, "check_model", rejected)
    admin = await clinic.headers_for(clinic.admin.id)
    response = await client.get(f"{BASE}/diagnostics", headers=admin)
    report = response.json()
    assert response.status_code == 200
    assert (report["ok"], report["code"], report["category"], report["provider_status"]) == (False, "AI_AUTH_FAILED", "provider_auth_failed", 403)
    assert report["key_present"] is True and "secret-key-value" not in response.text

    async def found(model, api_key, client=None):
        return {"supported_actions": ["generateContent"]}

    monkeypatch.setattr(gemini_provider, "check_model", found)
    assert (await client.get(f"{BASE}/diagnostics", headers=admin)).json()["ok"] is True
