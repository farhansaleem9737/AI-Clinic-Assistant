"""Requests answered straight from the database, without the model (D137).

"Show my upcoming appointments" is a lookup of the user's own records: the
existing tool already composes the factual answer and the card from the
database (D103), so asking Gemini first only adds cost, latency and a point of
failure. Such a request runs that same tool, with the same permission and
ownership checks, and the answer is saved like any other.

Only whole, unambiguous requests match: the entire message must be one of the
forms below (politeness and punctuation allowed). Anything else ("which of my
appointments is with a cardiologist?", "cancel my next appointment", another
language) goes to the model as before. Nothing here proposes, books, cancels
or reschedules anything.
"""

import re
from dataclasses import dataclass, field

_POLITE = r"(?:(?:hi|hello|hey)[,!.]?\s+)?(?:(?:please|pls|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?"
_SHOW = r"(?:show|list|view|see|display|get|give|tell)(?:\s+me)?"
_END = r"(?:\s+please)?\s*[?.!]*"

# Words before "appointments" -> get_my_appointments scope.
_SCOPES = {
    "upcoming": "upcoming", "next": "upcoming", "future": "upcoming", "coming": "upcoming", "scheduled": "upcoming",
    "past": "past", "previous": "past", "old": "past", "earlier": "past",
    "completed": "visited",
    "cancelled": "cancelled", "canceled": "cancelled",
    "all": "all", "all of": "all",
}
_SCOPE_WORDS = "|".join(sorted((re.escape(w) for w in _SCOPES), key=len, reverse=True))

_APPOINTMENTS = re.compile(
    rf"^{_POLITE}(?:(?:{_SHOW}\s+(?:all\s+)?)|(?:what\s+are\s+)|(?:i\s+want\s+to\s+see\s+))?"
    rf"my\s+(?:(?P<scope>{_SCOPE_WORDS})\s+)?(?:appointments?|bookings?|visits?){_END}$",
    re.IGNORECASE,
)
_DOCUMENTS = re.compile(
    rf"^{_POLITE}(?:{_SHOW}\s+(?:all\s+)?|what\s+are\s+)?my\s+(?:uploaded\s+)?"
    rf"(?:medical\s+)?(?:reports?|documents?|records?|files?|lab\s+results?|test\s+results?){_END}$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class DirectRequest:
    tool: str
    arguments: dict = field(default_factory=dict)


def match(text: str) -> DirectRequest | None:
    """The tool call this whole message unambiguously asks for, or None."""
    said = " ".join((text or "").split())
    if not said or len(said) > 80:
        return None
    if m := _APPOINTMENTS.match(said):
        scope = _SCOPES[(m.group("scope") or "all").lower()]
        if said.lower().rstrip("?.! ").endswith("visits") and scope == "all":
            scope = "visited"  # "show my visits": appointments that took place
        return DirectRequest("get_my_appointments", {"scope": scope})
    if _DOCUMENTS.match(said):
        return DirectRequest("list_medical_documents", {})
    return None


def lead(card: dict | None) -> str:
    """The answer for a tool that returns only a card (the documents list)."""
    items = (card or {}).get("items") or []
    if (card or {}).get("kind") == "medical_documents":
        if not items:
            return "You have no medical documents uploaded yet."
        return f"You have {len(items)} medical document{'s' if len(items) != 1 else ''}:"
    return "Here is what I found:" if items else "I found nothing matching that."
