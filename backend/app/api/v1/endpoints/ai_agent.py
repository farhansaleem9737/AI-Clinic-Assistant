"""Clinic AI Assistant (D96): status, conversations, messages, documents and
confirming proposed actions. Every route needs a signed-in user and only ever
touches that user's own conversations and documents."""

import asyncio
import json
import logging
import time
import uuid

from fastapi import APIRouter, Depends, File, Form, Response, UploadFile, status
from fastapi.responses import StreamingResponse
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import error_handlers
from app.api.deps.auth import get_current_principal, require_permission
from app.core.config import settings
from app.core.exceptions import BusinessRuleError, DomainError, PermissionDeniedError, RateLimitedError
from app.core.logging import request_id_var
from app.core.permissions import Perm, Principal
from app.core.storage import Storage, get_optional_storage, get_storage
from app.db.session import get_db
from app.models.ai import AiConversation, AiDocument, AiMessage
from app.schemas.ai import (
    ActionDecision,
    AiDocumentRead,
    AiMessageRead,
    AiStatus,
    AiUsageRead,
    ConversationDetail,
    ConversationRead,
    SendMessage,
    SendResultRead,
)
from app.services.ai import agent_service, capacity, tools as agent_tools, usage_service
from app.services.ai.document_processor import EXTENSIONS
from app.services.ai.provider import AiUnavailableError, Provider, get_provider

router = APIRouter(prefix="/ai", tags=["ai assistant"])
logger = logging.getLogger(__name__)


def _message(m: AiMessage) -> AiMessageRead:
    return AiMessageRead(
        id=m.id, role=m.role, content=m.content, document_ids=m.document_ids or [], action=m.action,
        results=m.results or [], created_at=m.created_at,
    )


def _conversation(c: AiConversation) -> ConversationRead:
    return ConversationRead(id=c.id, title=c.title, created_at=c.created_at, updated_at=c.updated_at)


def _document(d: AiDocument) -> AiDocumentRead:
    return AiDocumentRead(
        id=d.id, filename=d.filename, content_type=d.content_type, size_bytes=d.size_bytes, status=d.status,
        page_count=d.page_count, conversation_id=d.conversation_id, created_at=d.created_at,
    )


# Tool -> capability the UI offers a suggestion for (only when this user has the tool).
CAPABILITIES = (
    ("search_doctors", "find_doctors"),
    ("get_clinic_help", "clinic_help"),
    ("get_dashboard_figures", "dashboard_figures"),
    ("get_my_appointments", "my_appointments"),
    ("propose_booking", "book_appointment"),
    ("list_appointments", "appointments_overview"),
    ("find_patient", "find_patient"),
    ("propose_booking_for_patient", "book_for_patient"),
    ("list_medical_documents", "medical_documents"),
)


@router.get("/status", response_model=AiStatus)
async def assistant_status(principal: Principal = Depends(get_current_principal)):
    """What the assistant offers this user right now (the UI shows only these)."""
    tools = agent_tools.available_tools(principal) if settings.ai_configured else {}
    capabilities = [capability for tool, capability in CAPABILITIES if tool in tools]
    if settings.ai_documents_enabled:
        capabilities.append("documents")
    return AiStatus(
        configured=settings.ai_configured,
        provider=settings.ai_provider.value,
        model=settings.ai_model_name if settings.ai_configured else None,
        roles=sorted(principal.roles),
        documents_enabled=settings.ai_documents_enabled,
        max_files=settings.ai_max_files_per_message,
        max_file_bytes=settings.ai_max_file_bytes,
        accepted_types=sorted(set(EXTENSIONS.values())),
        capabilities=capabilities,
    )


@router.get("/diagnostics")
async def ai_diagnostics(
    smoke: bool = False,
    principal: Principal = Depends(require_permission(Perm.settings_manage)),
):
    """Administrators only (D137): can this server reach its AI model right now? Asks
    the provider about the configured model with the server's key (no prompt, no
    tokens); `smoke=true` also sends one tiny synthetic prompt (a few tokens, no
    patient data). Answers with the same codes and categories as a failed request,
    never the key or the provider's text."""
    from app.core.config import AiProvider, PASTED_AI_VALUES

    report: dict = {
        "configured": settings.ai_configured, "provider": settings.ai_provider.value, "model": settings.ai_model_name,
        "key_present": settings.ai_key is not None, "cleaned_pasted_values": bool(PASTED_AI_VALUES),
        "model_found": None, "generation_ok": None, "ok": False, "code": None, "category": None, "provider_status": None,
    }
    if not settings.ai_configured:
        report.update(code="AI_NOT_CONFIGURED", category="not_configured")
        return report
    if settings.ai_provider is not AiProvider.gemini:
        report.update(code="UNSUPPORTED", category="only checked for Gemini")
        return report
    from app.services.ai.gemini_provider import GeminiProvider, check_model
    from app.services.ai.provider import Turn

    key = settings.ai_key.get_secret_value()
    try:
        info = await check_model(settings.ai_model_name, key)
        report["model_found"] = "generateContent" in (info.get("supported_actions") or ["generateContent"])
        if smoke:
            reply = await GeminiProvider(model=settings.ai_model_name, api_key=key).complete(
                system="Reply with the single word OK.", turns=[Turn(role="user", text="Say OK.")], tools=[]
            )
            report["generation_ok"] = bool(reply.text)
        report["ok"] = bool(report["model_found"]) and report["generation_ok"] is not False
    except AiUnavailableError as exc:
        report.update(code=exc.code, category=exc.category, provider_status=exc.provider_status)
    logger.info("ai_diagnostics", extra={k: report[k] for k in ("ok", "code", "category", "provider_status", "model_found")})
    return report


@router.get("/usage/me", response_model=AiUsageRead)
async def my_usage(db: AsyncSession = Depends(get_db), principal: Principal = Depends(get_current_principal)):
    """How many assistant messages this user has sent today, against the limits."""
    s = await usage_service.summary(db, principal)
    return AiUsageRead(**s.__dict__)


@router.get("/conversations", response_model=list[ConversationRead])
async def list_conversations(db: AsyncSession = Depends(get_db), principal: Principal = Depends(get_current_principal)):
    return [_conversation(c) for c in await agent_service.list_conversations(db, principal)]


@router.get("/conversations/{conversation_id}", response_model=ConversationDetail)
async def get_conversation(
    conversation_id: uuid.UUID, db: AsyncSession = Depends(get_db), principal: Principal = Depends(get_current_principal)
):
    conversation, messages = await agent_service.get_messages(db, principal, conversation_id)
    return ConversationDetail(**_conversation(conversation).model_dump(), messages=[_message(m) for m in messages])


@router.delete("/conversations/{conversation_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_conversation(
    conversation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
    storage: Storage | None = Depends(get_optional_storage),
):
    await agent_service.delete_conversation(db, storage, principal, conversation_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/messages", response_model=SendResultRead)
async def send_message(
    body: SendMessage,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
    provider: Provider = Depends(get_provider),
    storage: Storage | None = Depends(get_optional_storage),
):
    """Sends the message (with any uploaded documents) and returns the
    assistant's answer. 503 AI_NOT_CONFIGURED when no provider is set up,
    503 AI_BUSY when this server is already answering its limit (D130)."""
    started = time.perf_counter()
    logger.info("ai_request_started", extra={"stream": False, "documents": len(body.document_ids)})
    try:
        with capacity.slot():
            result = await agent_service.send_message(
                db, principal, provider, storage, conversation_id=body.conversation_id, text=body.text, document_ids=body.document_ids
            )
    except Exception as exc:
        _log_failure(getattr(exc, "code", "AI_FAILED"), exc, started, body.conversation_id)
        raise
    _log_completed(started, result)
    return _result(result)


def _result(result: agent_service.SendResult) -> SendResultRead:
    return SendResultRead(
        conversation=_conversation(result.conversation),
        user_message=_message(result.user_message),
        assistant_message=_message(result.assistant_message),
    )


def _http_status(exc: BaseException) -> int:
    return error_handlers._status_for(exc) if isinstance(exc, DomainError) else 500


def _category(exc: BaseException) -> str:
    """D137: what kind of failure, for logs and the client (never the provider's text)."""
    if isinstance(exc, AiUnavailableError):
        return exc.category
    if isinstance(exc, RateLimitedError):
        return "usage_limit"
    if isinstance(exc, DBAPIError):
        return "database"
    if isinstance(exc, DomainError):
        return "request_rejected"
    return "server_error"


def _retryable(exc: BaseException) -> bool:
    if isinstance(exc, AiUnavailableError):
        return exc.retryable
    if isinstance(exc, DBAPIError):
        return bool(exc.connection_invalidated)  # a dropped connection; a fresh one will work
    return False


def _log_failure(code: str, exc: BaseException, started: float, conversation_id) -> None:
    """One line per failed assistant request (D132, D137): where it stopped and why, by code
    and category, with the provider's HTTP status when there was one. Never content."""
    stage = agent_service.progress.get() or {}
    logger.warning(
        "ai_request_failed",
        extra={
            "code": code, "category": _category(exc), "error": type(exc).__name__,
            "http_status": _http_status(exc), "provider_status": getattr(exc, "provider_status", None),
            "retryable": _retryable(exc), "stage": stage.get("stage", "before start"),
            "model_steps": stage.get("model_steps", 0), "tools": stage.get("tools", []),
            "conversation_id": str(conversation_id) if conversation_id else None,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        },
    )


def _log_completed(started: float, result: "agent_service.SendResult") -> None:
    stage = agent_service.progress.get() or {}
    logger.info(
        "ai_request_completed",
        extra={
            "model_steps": stage.get("model_steps", 0), "tools": stage.get("tools", []),
            "direct": str(stage.get("stage", "")).startswith("direct") or not stage.get("model_steps"),
            "conversation_id": str(result.conversation.id),
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        },
    )


def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


# D137: while the agent is still working (a slow model step, a tool, a retry pause), an
# SSE comment every few seconds keeps proxies (Vercel, Render) from closing the
# connection as idle. Comments carry no data and the browser's parser ignores them.
# Sent only while the request's own task is running: a finished or failed task ends
# the stream, so a keepalive can never hide a stuck request.
KEEPALIVE_SECONDS = 15
KEEPALIVE = ": keepalive\n\n"


@router.post("/messages/stream")
async def stream_message(
    body: SendMessage,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
    provider: Provider = Depends(get_provider),
    storage: Storage | None = Depends(get_optional_storage),
):
    """Like POST /messages, as Server-Sent Events: `delta` events carry answer
    text as it is generated, then one `done` event with the saved messages, or
    one `error` event. Nothing is saved for a request that fails or is stopped."""
    queue: asyncio.Queue = asyncio.Queue()

    async def on_text(chunk: str) -> None:
        await queue.put(("delta", {"text": chunk}))

    started = time.perf_counter()

    async def fail(code: str, message: str, exc: BaseException) -> None:
        # Tell the browser first: a broken database connection must not also lose the error event.
        # D137: with the HTTP status the same failure gets outside a stream, its category and
        # whether trying again can help, so the browser does not have to guess.
        await queue.put(("error", {
            "code": code, "message": message, "request_id": request_id_var.get(),
            "status": _http_status(exc), "category": _category(exc), "retryable": _retryable(exc),
        }))
        _log_failure(code, exc, started, body.conversation_id)
        try:
            await db.rollback()
        except Exception:
            logger.warning("ai_stream_rollback_failed")

    logger.info("ai_request_started", extra={"stream": True, "documents": len(body.document_ids)})

    async def run() -> None:
        try:
            # Taken here, in the task doing the work, so Stop or a dropped connection always returns it.
            with capacity.slot():
                result = await agent_service.send_message(
                    db, principal, provider, storage,
                    conversation_id=body.conversation_id, text=body.text, document_ids=body.document_ids, on_text=on_text,
                )
            _log_completed(started, result)
            await queue.put(("done", _result(result).model_dump(mode="json")))
        except DomainError as exc:
            await fail(exc.code, exc.message, exc)
        except Exception as exc:
            # The traceback goes to the server log only; the browser gets the code and the reference.
            logger.exception("ai_stream_failed")
            code = "DATABASE_UNAVAILABLE" if isinstance(exc, DBAPIError) and exc.connection_invalidated else "AI_FAILED"
            await fail(code, "The assistant could not answer. Please try again.", exc)
        finally:
            await queue.put(None)

    async def events():
        task = asyncio.create_task(run())
        try:
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), KEEPALIVE_SECONDS)
                except TimeoutError:
                    if task.done():
                        break  # cannot happen (run() always ends with None), but never wait forever
                    yield KEEPALIVE
                    continue
                if item is None:
                    break
                yield _sse(*item)
        finally:
            # The browser went away (Stop): stop the agent; its work is not committed.
            if not task.done():
                task.cancel()

    return StreamingResponse(
        events(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
    )


@router.post("/conversations/{conversation_id}/messages/{message_id}/decision", response_model=AiMessageRead)
async def decide_action(
    conversation_id: uuid.UUID,
    message_id: uuid.UUID,
    body: ActionDecision,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
):
    """Confirm or cancel the action the assistant proposed (e.g. a booking)."""
    return _message(await agent_service.confirm_action(db, principal, conversation_id, message_id, confirm=body.confirm))


@router.get("/documents", response_model=list[AiDocumentRead])
async def list_documents(db: AsyncSession = Depends(get_db), principal: Principal = Depends(get_current_principal)):
    return [_document(d) for d in await agent_service.list_documents(db, principal)]


@router.post("/documents", response_model=list[AiDocumentRead], status_code=status.HTTP_201_CREATED)
async def upload_documents(
    files: list[UploadFile] = File(...),
    conversation_id: uuid.UUID | None = Form(None),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
    storage: Storage = Depends(get_storage),
):
    """PDF, PNG, JPG, WEBP, DOCX or TXT; limits from AI_MAX_FILES_PER_MESSAGE
    and AI_MAX_FILE_BYTES. Stored privately; returns metadata only. Off unless
    AI_ENABLE_MEDICAL_DOCUMENT_UPLOAD and AI_PHI_ALLOWED are both set (D100)."""
    if not settings.ai_documents_enabled:
        raise PermissionDeniedError(
            "Document upload to the assistant is switched off on this server.", code="AI_DOCUMENTS_DISABLED"
        )
    if len(files) > settings.ai_max_files_per_message:
        raise BusinessRuleError(f"Attach at most {settings.ai_max_files_per_message} files at a time", code="TOO_MANY_FILES")
    # Read at most one byte over the limit, so a huge upload is refused without loading it all.
    payload = [(upload.filename, await upload.read(settings.ai_max_file_bytes + 1)) for upload in files]
    documents = await agent_service.upload_documents(db, storage, principal, payload, conversation_id)
    return [_document(d) for d in documents]


@router.delete("/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_document(
    document_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(get_current_principal),
    storage: Storage | None = Depends(get_optional_storage),
):
    await agent_service.delete_document(db, storage, principal, document_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
