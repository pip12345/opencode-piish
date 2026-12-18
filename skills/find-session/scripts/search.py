"""Search the contents of OpenCode sessions.

Searches what was said in every top-level session (all projects): user
messages, assistant replies, and compaction summaries. Tool output is skipped.
A session matches when every term appears somewhere in it (case-insensitive).

usage: python3 -I search.py TERM [TERM ...] [--limit N] [--archived] [--context N]

Talks to the running OpenCode service through `opencode api`, read-only.
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime


def api(path: str) -> dict:
    result = subprocess.run(["opencode", "api", "get", path], capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"opencode api get {path} failed: {result.stderr.strip()[:300]}")
    return json.loads(result.stdout)


def list_sessions(archived: bool) -> list[dict]:
    query = "parentID=null&limit=100" + ("" if archived else "&archived=false")
    url = f"/api/session?{query}"
    sessions: list[dict] = []
    for _ in range(100):
        page = api(url)
        sessions += page["data"]
        cursor = (page.get("cursor") or {}).get("next")
        if not cursor or not page["data"]:
            break
        url = "/api/session?cursor=" + urllib.parse.quote(cursor)
    return sessions


def texts(session: dict) -> list[tuple[str, str]]:
    """(role, text) for everything worth searching in a session."""
    messages = api(f"/api/experimental/session/{session['id']}/export")["data"]["messages"]
    out: list[tuple[str, str]] = []
    for m in messages:
        # A fork starts with copies of its source's history, which keep their
        # original timestamps. Only search what the session added itself.
        if m.get("time", {}).get("created", 0) < session["time"]["created"]:
            continue
        if m["type"] == "user" and m.get("text"):
            out.append(("you", m["text"]))
        elif m["type"] == "assistant":
            for part in m.get("content") or []:
                if part.get("type") == "text" and part.get("text"):
                    out.append(("assistant", part["text"]))
        elif m["type"] == "compaction" and m.get("summary"):
            out.append(("summary", m["summary"]))
    return out


def snippet(text: str, start: int, end: int, context: int) -> str:
    left = max(0, start - context)
    right = min(len(text), end + context)
    body = re.sub(r"\s+", " ", text[left:right]).strip()
    return ("…" if left > 0 else "") + body + ("…" if right < len(text) else "")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("terms", nargs="+")
    parser.add_argument("--limit", type=int, default=15, help="max sessions to show (default 15)")
    parser.add_argument("--archived", action="store_true", help="include archived sessions")
    parser.add_argument("--context", type=int, default=70, help="characters around each hit (default 70)")
    args = parser.parse_args()
    terms = [t.lower() for t in args.terms]

    sessions = list_sessions(args.archived)

    def scan(session: dict):
        try:
            entries = texts(session)
        except Exception as error:  # one broken session shouldn't stop the search
            return session, None, str(error)
        joined = "\n".join(text.lower() for _, text in entries)
        if not all(term in joined for term in terms):
            return session, None, None
        hits = []
        for role, text in entries:
            lower = text.lower()
            for term in terms:
                i = lower.find(term)
                if i != -1:
                    hits.append((role, snippet(text, i, i + len(term), args.context)))
                    break
        return session, hits, None

    with ThreadPoolExecutor(6) as pool:
        results = list(pool.map(scan, sessions))

    matched = [(s, h) for s, h, _ in results if h]
    errors = [(s, e) for s, _, e in results if e]
    matched.sort(key=lambda r: -r[0]["time"]["updated"])

    print(f"{len(matched)} of {len(sessions)} sessions match {' + '.join(repr(t) for t in args.terms)}")
    for session, hits in matched[: args.limit]:
        when = datetime.fromtimestamp(session["time"]["updated"] / 1000).strftime("%Y-%m-%d %H:%M")
        fork = "  (fork)" if session.get("fork") else ""
        print(f"\n{session.get('title') or 'Untitled'}{fork}")
        print(f"  id: {session['id']}  updated: {when}  dir: {session['location']['directory']}")
        print(f"  {len(hits)} matching message(s)")
        for role, text in hits[:3]:
            print(f"  [{role}] {text}")
    if len(matched) > args.limit:
        print(f"\n… {len(matched) - args.limit} more. Use --limit or more specific terms.")
    for session, error in errors:
        print(f"\nskipped {session['id']} ({session.get('title')}): {error}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
