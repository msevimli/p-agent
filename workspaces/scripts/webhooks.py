#!/usr/bin/env python3
"""
webhooks.py — p-agent inbound webhook handler (script action type).

Runs inside the webhook sandbox (services/webhookManager.runWebhookScript):
  * the FULL incoming request body arrives as JSON on STDIN (primary channel)
  * request details ride in env: WEBHOOK_EVENT, WEBHOOK_SLUG /
    WEBHOOK_WEBHOOK_ID, WEBHOOK_RUNNER, WEBHOOK_PAYLOAD (same JSON, capped)

p-agent captures stdout/stderr into the delivery record: the FIRST stdout
line becomes the record's `summary` (dashboard list), the rest the expandable
`detail` (clipped at ~1200 chars) — so keep total output compact.

Exit codes: 0 = handled, 1 = unprocessable input / handler crash (shows as an
error record in the webhooks view).
"""
import json
import os
import sys
from datetime import datetime, timezone
from traceback import format_exc


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_payload():
    """The request body arrives as JSON on stdin (may be empty or malformed)."""
    raw = sys.stdin.read()
    if not raw.strip():
        return None, "empty payload (no JSON on stdin)"
    try:
        return json.loads(raw), None
    except json.JSONDecodeError as e:
        return None, f"invalid JSON: {e}"


def request_details():
    """Everything the sandbox tells us about the incoming request."""
    return {
        "event": os.environ.get("WEBHOOK_EVENT") or "inbound",
        "slug": os.environ.get("WEBHOOK_SLUG") or os.environ.get("WEBHOOK_WEBHOOK_ID") or "",
        "runner": os.environ.get("WEBHOOK_RUNNER") or "",
        "payload_env_chars": len(os.environ.get("WEBHOOK_PAYLOAD") or ""),
        "received_at": now_iso(),
    }


def preview(value, limit=160):
    """Compact one-line preview of a payload value (clips long strings)."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        v = value.replace("\n", "\\n")
        return v if len(v) <= limit else v[: limit - 3] + "..."
    if isinstance(value, (list, dict)):
        s = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return s if len(s) <= limit else s[: limit - 3] + "..."
    return str(value)


def summarize(payload):
    """Pull the usual sender/topic fields out of common webhook payloads."""
    if not isinstance(payload, dict):
        return {"shape": type(payload).__name__, "value": preview(payload)}
    out = {}
    for key in ("action", "ref", "before", "after"):
        if payload.get(key) is not None:
            out[key] = str(payload[key])
    repo = payload.get("repository") or payload.get("project")
    if isinstance(repo, dict):
        out["repository"] = repo.get("full_name") or repo.get("name") or repo.get("path_with_namespace")
    sender = payload.get("sender") or payload.get("user") or payload.get("actor")
    if isinstance(sender, dict):
        out["sender"] = sender.get("login") or sender.get("username") or sender.get("name")
    hook = payload.get("hook") or payload.get("object_attributes")
    if isinstance(hook, dict):
        out["hook"] = hook.get("hook_name") or hook.get("type") or hook.get("action")
    commits = payload.get("commits")
    if isinstance(commits, list) and commits:
        out["commits"] = len(commits)
    return out


def print_request(details, payload):
    """First stdout line = delivery summary; the rest = detail."""
    print(f"[webhooks] {details['event']} @ {details['received_at']}")
    print(f"  webhook : {details['slug'] or '(unnamed)'}  runner: {details['runner'] or 'auto'}")
    if isinstance(payload, dict) and payload:
        keys = list(payload)
        print(f"  payload : {len(keys)} key(s): {', '.join(keys[:12])}" + (" …" if len(keys) > 12 else ""))
    else:
        print(f"  payload : {preview(payload)}")


# ---- event handlers (add your business logic per event here) ---------------
def handle_default(payload, details):
    summary = summarize(payload)
    line = ", ".join(f"{k}={v}" for k, v in summary.items())
    print(f"  details : {line or 'no recognizable fields'}")

def handle_push(payload, details):
    commits = payload.get("commits") if isinstance(payload, dict) else None
    count = len(commits) if isinstance(commits, list) else 0
    ref = (payload.get("ref") if isinstance(payload, dict) else None) or "?"
    print(f"  push    : {ref} — {count} commit(s)")
    for c in (commits or [])[:4]:
        if not isinstance(c, dict):
            continue
        msg = ((c.get("message") or "").splitlines() or ["?"])[0]
        print(f"    - {(c.get('id') or '?')[:8]} {msg[:80]}")

def handle_ping(payload, details):
    zen = payload.get("zen") if isinstance(payload, dict) else None
    print(f"  ping    : webhook is alive" + (f" — {zen}" if zen else ""))


HANDLERS = {
    "push": handle_push,
    "github.push": handle_push,
    "gitlab.push": handle_push,
    "ping": handle_ping,
}


def main():
    payload, err = read_payload()
    details = request_details()
    print_request(details, payload if payload is not None else {})
    if err:
        print(f"  error   : {err}")
        print(f"  -> refusing to handle (exit 1)")
        return 1
    event = details["event"].lower()
    handler = HANDLERS.get(event) or HANDLERS.get(event.split(".")[-1]) or handle_default
    try:
        handler(payload, details)
    except Exception:
        print("  handler crashed:\n" + format_exc())
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())