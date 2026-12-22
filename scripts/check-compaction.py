"""Check that C in /tree and /handoff work with the installed OpenCode.

Run this after updating OpenCode. It starts a separate OpenCode with its own
home folder, this repo's convo-tree and handoff, and a fake model that
records every request. Then it presses C in /tree, runs /handoff, and checks
what the model was sent.
Nothing touches your sessions, your config or a real model.

  python3 -m venv .venv && .venv/bin/pip install pyte
  .venv/bin/python scripts/check-compaction.py [--keep]

--keep leaves the temporary folder in place, to look at the logs.
Exit code 0 means every check passed.
"""
import argparse
import importlib.util
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Importing tui-test.py would leave a __pycache__ folder in scripts/.
sys.dont_write_bytecode = True
REPO = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("tui_test", REPO / "scripts" / "tui-test.py")
tui_test = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tui_test)

# Longer than what OpenCode's own compaction keeps of a tool result.
TOOL_OUTPUT_LINES = 400
SUMMARY_PROMPT = "Summarize this conversation up to here"
# How OpenCode's own prompt starts, for a first summary and for a later one.
OPENCODE_PROMPTS = ("You MUST summarize", "Update the existing checkpoint")


def text_of(message: dict) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "".join(part.get("text", "") for part in content or [])


class FakeModel(ThreadingHTTPServer):
    """Speaks just enough of the OpenAI chat API, and keeps every request."""

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests: list[list[dict]] = []
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def last_summary(self) -> list[dict]:
        """The last request for a summary."""
        return next(r for r in reversed(self.requests) if text_of(r[-1]).startswith(SUMMARY_PROMPT))

    def last_chat(self) -> list[dict]:
        """The last request that ends in one of the test's own messages, without the system prompt."""
        for messages in reversed(self.requests):
            users = [text_of(m) for m in messages if m["role"] == "user"]
            if users and users[-1].startswith("msg-"):
                return [m for m in messages if m["role"] != "system"]
        return []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def handle(self):
        try:
            super().handle()
        except ConnectionError:
            pass  # OpenCode hangs up when a summary is stopped.

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        messages = body["messages"]
        self.server.requests.append(messages)
        last = messages[-1]
        delta, finish = {"role": "assistant", "content": f"reply to {text_of(last)[:9]}"}, "stop"
        if last["role"] == "user" and text_of(last).startswith(SUMMARY_PROMPT):
            delta["content"] = "THE-SUMMARY"
            if "slowly" in text_of(last):
                time.sleep(6)
            if "and-fail" in text_of(last):
                self.send_error(400)
                return
        elif last["role"] == "user" and text_of(last).startswith(OPENCODE_PROMPTS):
            # OpenCode only accepts a summary with the headings it asks for.
            headings = dict.fromkeys(re.findall(r"^#{2,3} .+$", text_of(last), re.M))
            delta["content"] = "\n\n".join(f"{heading}\n- OPENCODE-SUMMARY" for heading in headings)
        elif last["role"] == "user" and "use-a-tool" in text_of(last):
            command = json.dumps({"command": f"seq {TOOL_OUTPUT_LINES}"})
            call = {"index": 0, "id": "call_1", "type": "function", "function": {"name": "shell", "arguments": command}}
            delta, finish = {"role": "assistant", "tool_calls": [call]}, "tool_calls"
        size = sum(len(json.dumps(m)) for m in messages) // 4
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for chunk in (
            {"choices": [{"index": 0, "delta": delta}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            {"choices": [], "usage": {"prompt_tokens": size, "completion_tokens": 5, "total_tokens": size + 5}},
        ):
            data = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "fake", **chunk}
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


class OpenCode:
    """A separate OpenCode service with its own home folder."""

    def __init__(self, home: pathlib.Path, model_port: int):
        self.home = home
        self.project = home / "project"
        self.project.mkdir()
        config = home / ".config" / "opencode"
        config.mkdir(parents=True)
        for name in ("compaction", "convo-tree", "handoff"):
            shutil.copytree(REPO / "plugins" / name, config / name)
        (config / "opencode.json").write_text(
            json.dumps(
                {
                    "$schema": "https://opencode.ai/config.json",
                    "plugins": ["./convo-tree", "./handoff"],
                    "model": "fake/fake",
                    "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
                    "providers": {
                        "fake": {
                            "name": "Fake",
                            "env": ["FAKE_KEY"],
                            "package": "@opencode/ai/providers/openai-compatible",
                            "settings": {"baseURL": f"http://127.0.0.1:{model_port}/v1"},
                            "models": {
                                "fake": {"name": "Fake", "limit": {"context": 200000, "output": 4000}},
                                # Fills up quickly, so OpenCode prepares a summary in the background.
                                "small": {"name": "Small", "limit": {"context": 40000, "output": 4000}},
                            },
                        }
                    },
                }
            )
        )
        dropped = ("OPENCODE", "XDG_")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(dropped)}
        self.env.update(HOME=str(home), FAKE_KEY="x")
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        self.run("service", "set", "port", str(port))
        self.run("service", "start")

    def run(self, *args: str) -> str:
        done = subprocess.run(
            ["opencode", *args], capture_output=True, text=True, env=self.env, cwd=self.project, timeout=90
        )
        if done.returncode != 0:
            raise RuntimeError(f"opencode {' '.join(args)[:200]} failed: {(done.stderr or done.stdout)[-600:]}")
        return done.stdout

    def api(self, method: str, path: str, data: dict | None = None):
        out = self.run("api", method, path, *(["--data", json.dumps(data)] if data is not None else []))
        return json.loads(out).get("data") if out.strip() else None

    def session(self, session_id: str) -> dict:
        return self.api("get", f"/api/session/{session_id}")

    def messages(self, session_id: str) -> list[dict]:
        return self.api("get", f"/api/session/{session_id}/message?order=asc&limit=200")

    def fork(self, session_id: str, before: str | None = None) -> str:
        return self.api("post", f"/api/session/{session_id}/fork", {"before": before} if before else {})["id"]

    def say(self, session_id: str, text: str) -> None:
        self.api("post", f"/api/session/{session_id}/prompt", {"text": text})
        self.wait_reply(session_id, text)

    def wait_reply(self, session_id: str, text: str) -> None:
        end = time.time() + 30
        while time.time() < end:
            stored = self.messages(session_id)
            at = next((i for i, m in enumerate(stored) if m.get("text") == text), None)
            if at is not None and any(m["type"] == "idle" for m in stored[at:]):
                return
            time.sleep(0.2)
        raise RuntimeError(f"no reply to {text}")


SAVED = "piish.convo-tree.compactions"


def outline(messages: list[dict]) -> list[str]:
    """Requests as short words, to compare and to print."""
    out = []
    for m in messages:
        text = text_of(m)
        if "THE-SUMMARY" in text:
            out.append("SUMMARY")
        elif m["role"] == "tool":
            whole = text.strip().endswith(str(TOOL_OUTPUT_LINES))
            out.append("tool-result" if whole else "SHORTENED-tool-result")
        elif m["role"] == "user" and text.startswith("msg-"):
            out.append(text.split()[0][4:])
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--keep", action="store_true", help="keep the temporary folder")
    args = parser.parse_args()

    home = pathlib.Path(tempfile.mkdtemp(prefix="convo-tree-check-"))
    model = FakeModel()
    opencode = tui = None
    try:
        opencode = OpenCode(home, model.server_address[1])
        print(f"OpenCode {opencode.run('--version').strip().removeprefix('opencode ')}")
        chat = opencode.api("post", "/api/session", {"title": "check", "location": {"directory": str(opencode.project)}})["id"]
        for text in ("msg-one", "msg-two", "msg-three", "msg-four", "msg-five use-a-tool", "msg-six"):
            opencode.say(chat, text)
        full = model.last_chat()

        tui = tui_test.Tui(chat, opencode.env, str(opencode.project))
        checks = tui_test.Checks(tui)

        def sent(name: str, expected: str) -> list[dict]:
            request = model.last_chat()
            got = " ".join(outline(request))
            if not checks.check(name, got == expected):
                print(f"  expected: {expected}\n  got:      {got}")
            return request

        def open_chat(session_id: str) -> None:
            nonlocal tui
            tui.close()
            tui = checks.tui = tui_test.Tui(session_id, opencode.env, str(opencode.project))
            tui.settle()

        def open_tree() -> None:
            tui_test.open_view(checks, "/tree")
            tui.wait_for(r"^\s+Tree  ", 15)
            tui.wait_for(r"● ", 5)

        def compact_at(message: str) -> None:
            open_tree()
            tui.press(*message)
            tui.wait_for(r"1 match", 5)
            tui.press("C")
            checks.check("C asks what the summary should keep", tui.wait_for(rf"Compact up to \"{message}\"", 10))
            tui.press("keep the numbers", "@enter")
            checks.check("C reports that it compacted", tui.wait_for(r"Compacted", 30))

        tui.settle()
        compact_at("msg-four")
        asked = model.last_summary()
        checks.check("the instructions reach the model", "keep the numbers" in text_of(asked[-1]))
        checks.check("the summary covers one to four, and nothing after", outline(asked) == ["one", "two", "three", "four"])
        tui.press("@esc")
        checks.check(
            "◇ sits between four and five, in one line",
            tui.wait_for(r"○ msg-four *\n *◇ compacted.*\n *○ msg-five", 10),
        )
        forks = [s for s in opencode.api("get", "/api/session?parentID=null&limit=100") if s.get("fork")]
        checks.check("no fork is left behind", not forks)

        opencode.say(chat, "msg-seven")
        request = sent("the model gets the summary, then five and six", "SUMMARY five tool-result six seven")
        five = next(i for i, m in enumerate(full) if text_of(m).startswith("msg-five"))
        checks.check("kept messages are exactly what they were", request[1 : 1 + len(full) - five] == full[five:])

        opencode.say(opencode.fork(chat), "msg-forked")
        sent("a branch made after ◇ keeps it", "SUMMARY five tool-result six seven forked")
        two = next(m["id"] for m in opencode.messages(chat) if m.get("text") == "msg-two")
        opencode.say(opencode.fork(chat, two), "msg-early")
        sent("a branch from before that point is unaffected", "one early")

        saved = opencode.session(chat)["metadata"]
        broken = {**saved, SAVED: [{**saved[SAVED][0], "until": 1}]}
        opencode.api("patch", f"/api/session/{chat}", {"metadata": broken})
        opencode.say(chat, "msg-eight")
        sent("if ◇ can't be applied, the full history goes out", "one two three four five tool-result six seven eight")
        checks.check("and there is a warning", tui.wait_for(r"Compaction not applied", 10))
        opencode.api("patch", f"/api/session/{chat}", {"metadata": saved})

        tui.press("@esc")
        tui.wait_gone(r"^\s+Tree  ", 5)
        open_tree()
        tui.press(*["@up"] * 12, *["@down"] * 4)
        checks.check("◇ can be selected", tui.wait_for(r"Ctrl\+D removes it", 5))
        tui.press("@ctrl+d")
        tui.wait_for(r"Remove this compaction\?", 5)
        tui.press("@enter")
        checks.check("Ctrl+D removes ◇", tui.wait_for(r"─○ msg-five", 10))
        opencode.say(chat, "msg-nine")
        sent("then the model gets everything again", "one two three four five tool-result six seven eight nine")

        old_branch = opencode.fork(chat)
        tui.press("@esc")
        tui.wait_gone(r"^\s+Tree  ", 5)
        compact_at("msg-four")
        tui.press("@esc")
        opencode.say(old_branch, "msg-old")
        sent("a branch made before ◇ has the full history", "one two three four five tool-result six seven eight nine old")

        opencode.api("post", f"/api/session/{chat}/compact", {})
        end = time.time() + 30
        while time.time() < end and not any(m["type"] == "compaction" for m in opencode.messages(chat)):
            time.sleep(0.2)
        time.sleep(1)
        asked = next(r for r in reversed(model.requests) if text_of(r[-1]).startswith(OPENCODE_PROMPTS))
        checks.check("OpenCode's own /compact builds on ◇", outline(asked)[:2] == ["SUMMARY", "five"])
        opencode.say(chat, "msg-ten")
        users = [text_of(m) for m in model.last_chat() if m["role"] == "user"]
        checks.check("and replaces it", "OPENCODE-SUMMARY" in users[0] and "THE-SUMMARY" not in "".join(users))

        # Moving around, in a second chat.
        chat = opencode.api("post", "/api/session", {"title": "moves", "location": {"directory": str(opencode.project)}})["id"]
        for text in ("msg-aaa", "msg-bbb", "msg-ccc"):
            opencode.say(chat, text)
        open_chat(chat)

        def compact_slowly(instructions: str = "slowly") -> None:
            open_tree()
            tui.press("C")
            tui.wait_for(r"Compact up to ", 10)
            tui.press(instructions, "@enter")

        def send(text: str) -> None:
            """Types a message in the chat, without waiting for the reply."""
            tui.press("@esc")
            tui.wait_gone(r"^\s+Tree  ", 5)
            tui.press(text, "@enter")

        compact_slowly()
        checks.check("◇ compacting… shows where ◇ will be", tui.wait_for(r"● msg-ccc *\n *◇ compacting…", 5))
        tui.press("C")
        checks.check("C says so when it is already running", tui.wait_for(r"already being compacted", 5))
        tui.press("@down")
        checks.check("the ◇ compacting… row can be selected", tui.wait_for(r"Ctrl\+D stops it", 5))
        tui.press("@ctrl+d")
        checks.check("Ctrl+D stops it", tui.wait_for(r"Stopped compacting", 3) and tui.wait_gone(r"◇", 3))

        send("msg-ddd")
        opencode.wait_reply(chat, "msg-ddd")
        sent("and the next message has the full history", "aaa bbb ccc ddd")

        compact_slowly()
        tui.wait_for(r"◇ compacting…", 5)
        send("msg-wait")
        checks.check("a message sent meanwhile shows in the chat", tui.wait_for(r"msg-wait", 3))
        tui.pump(2)
        checks.check("and waits", outline(model.last_chat())[-1] == "ddd")
        open_tree()
        checks.check("reopening /tree shows it is still running", tui.wait_for(r"◇ compacting…", 3))
        checks.check("and ◇ appears by itself", tui.wait_for(r"◇ compacted", 20))
        opencode.wait_reply(chat, "msg-wait")
        sent("the message that waited gets the summary", "SUMMARY wait")

        tui.press("@esc")
        tui.wait_gone(r"^\s+Tree  ", 5)
        compact_slowly("slowly and-fail")
        tui.wait_for(r"◇ compacting…", 5)
        send("msg-failed")
        checks.check("a failed summary is reported", tui.wait_for(r"Compacting failed", 20))
        opencode.wait_reply(chat, "msg-failed")
        sent("and the message that waited still goes out", "SUMMARY wait failed")

        compact_slowly()
        tui.wait_for(r"◇ compacting…", 5)
        tui.close()
        opencode.say(chat, "msg-closed")
        sent("closing the window doesn't stop it", "SUMMARY closed")

        # The rest starts from a new chat with one compaction at the end.
        chat = opencode.api("post", "/api/session", {"title": "moves", "location": {"directory": str(opencode.project)}})["id"]
        for text in ("msg-aaa", "msg-bbb", "msg-ccc"):
            opencode.say(chat, text)
        open_chat(chat)
        compact_at("msg-ccc")
        opencode.say(chat, "msg-ddd")
        sent("C on the last message compacts everything", "SUMMARY ddd")

        def go_up(rows: int) -> str:
            """Goes to the row that many above ●, and returns the branch that makes."""
            open_chat(chat)
            open_tree()
            tui.press(*["@up"] * rows, "@enter")
            if tui.wait_for(r"Leaving behind:", 5):
                tui.press("@enter")
            tui.wait_gone(r"^\s+Tree  ", 10)
            sessions = opencode.api("get", "/api/session?parentID=null&limit=100")
            return next(s["id"] for s in sessions if s.get("metadata", {}).get("piish.convo-tree.pending"))

        opencode.say(go_up(1), "msg-eee")
        sent("Enter on ◇ continues with the summary", "SUMMARY eee")
        branch = go_up(2)
        opencode.say(branch, "msg-fff")
        sent("Enter on the message above ◇ continues with the full history", "aaa bbb ccc fff")
        open_chat(branch)
        compact_at("msg-aaa")
        opencode.say(branch, "msg-ggg")
        sent("C on a shared message compacts the branch you're in", "SUMMARY bbb ccc fff ggg")
        opencode.say(chat, "msg-hhh")
        sent("and leaves the other branch alone", "SUMMARY ddd hhh")

        branch = go_up(4)
        compact_slowly()
        tui.wait_for(r"◇ compacting…", 5)
        tui.press("@esc", "/new", "@enter")
        tui.pump(10)
        opencode.say(branch, "msg-iii")
        sent("a new branch you leave while C is running stays, and gets its ◇", "SUMMARY iii")

        # Two branches that share all but their last messages. The tree draws the
        # first one's copies, and the window is in the second one.
        first = opencode.api("post", "/api/session", {"title": "first", "location": {"directory": str(opencode.project)}})["id"]
        for text in ("msg-aaa", "msg-bbb", "msg-ccc"):
            opencode.say(first, text)
        open_chat(first)
        compact_at("msg-bbb")
        second = opencode.fork(first)
        opencode.api("patch", f"/api/session/{second}", {"title": "second"})
        opencode.say(second, "msg-ddd")
        sent("two branches share a ◇", "SUMMARY ccc ddd")

        def both(name: str, first_gets: str, second_gets: str) -> None:
            for branch, text, expected in ((first, "msg-xxx", first_gets), (second, "msg-yyy", second_gets)):
                opencode.say(branch, text)
                sent(f"{name}: the {'first' if branch == first else 'second'} branch", expected)

        def select(row: str) -> None:
            open_chat(second)
            open_tree()
            tui.press(*["@up"] * 12)
            for _ in range(12):
                if tui.wait_for(row, 0.4):
                    return
                tui.press("@down")

        select(r"removes it · In \"second\"")
        tui.press("C")
        checks.check("C asks for a message when ◇ is selected", tui.wait_for(r"Select the last message", 5))
        tui.press(*"msg-bbb")
        tui.wait_for(r"1 match", 5)
        tui.press("C")
        tui.wait_for(r"Compact up to ", 10)
        tui.press("slowly", "@enter")
        tui.press("@esc")
        checks.check("doing a shared ◇ again shows ◇ compacting…", tui.wait_for(r"◇ compacted.*\n *◇ compacting…", 5))
        tui.press("@up", "@ctrl+d")
        checks.check("nothing can be removed meanwhile", tui.wait_for(r"\"second\" is still working", 5))
        tui.press("@down", "@down")
        tui.wait_for(r"Ctrl\+D stops it · In \"second\"", 5)
        tui.press("@ctrl+d")
        checks.check("and it can be stopped", tui.wait_for(r"Stopped compacting", 5))

        select(r"removes it · In \"second\"")
        tui.press("@ctrl+d")
        checks.check("removing a shared ◇ names your branch", tui.wait_for(r"Remove this compaction from \"second\"", 5))
        tui.press("@enter")
        tui.wait_gone(r"Remove this compaction", 5)
        tui.pump(1)
        both("after that", "SUMMARY ccc xxx", "aaa bbb ccc ddd yyy")

        open_chat(second)
        open_tree()
        tui.press(*"msg-aaa")
        tui.wait_for(r"1 match", 5)
        tui.press("@ctrl+d")
        checks.check("cutting a shared message names your branch", tui.wait_for(r"Cut \"second\" from \"msg-aaa\"", 5))
        checks.check("and counts its messages", tui.wait_for(r"Cut 5 messages", 2))
        tui.press("@enter")
        tui.wait_gone(r"Cut \"second\"", 5)
        tui.pump(1)
        both("after that", "SUMMARY ccc xxx xxx", "yyy")

        # /handoff, which has the same summary written through OpenCode's own compaction.
        def new_chat(model_id: str = "fake") -> str:
            data = {
                "title": "handoff",
                "location": {"directory": str(opencode.project)},
                "model": {"providerID": "fake", "id": model_id},
            }
            return opencode.api("post", "/api/session", data)["id"]

        def compactions(session_id: str) -> list[dict]:
            return [m for m in opencode.messages(session_id) if m["type"] == "compaction"]

        def marked(session_id: str) -> bool:
            return "piish.handoff.focus" in (opencode.session(session_id).get("metadata") or {})

        def handoff(session_id: str, instructions: str) -> dict:
            """Runs /handoff in a new window, and returns the compaction once it is over."""
            before = len(compactions(session_id))
            open_chat(session_id)
            tui.press(f"/handoff {instructions}", "@enter")
            end = time.time() + 40
            while time.time() < end:
                tui.pump(0.3)
                done = compactions(session_id)
                if len(done) > before and done[-1]["status"] in ("completed", "failed"):
                    return done[-1]
            raise RuntimeError("/handoff did nothing")

        chat = new_chat()
        for text in ("msg-aaa", "msg-bbb", "msg-ccc"):
            opencode.say(chat, text)
        start = len(model.requests)
        result = handoff(chat, "keep the letters")
        asked = model.requests[start:]
        checks.check("/handoff saves our summary", result.get("summary") == "THE-SUMMARY")
        checks.check("with one request, and without OpenCode's prompt", len(asked) == 1 and "keep the letters" in text_of(asked[0][-1]))
        checks.check("that has the whole conversation", outline(asked[0]) == ["aaa", "bbb", "ccc"])
        checks.check("the mark is gone", not marked(chat))
        opencode.say(chat, "msg-ddd")
        request = sent("then the model gets the summary", "SUMMARY ddd")
        checks.check("with the recent part next to it", "msg-ccc" in text_of(request[0]))

        result = handoff(chat, "and-fail")
        checks.check("if our summary fails, OpenCode writes one", "OPENCODE-SUMMARY" in result.get("summary", ""))
        checks.check("that gets the instructions", any("and-fail" in text_of(m) for m in model.requests[-1]))
        checks.check("and the user is told why", tui.wait_for(r"ours failed: .*400", 5))
        checks.check("and no mark is left", not marked(chat))

        opencode.say(chat, "msg-eee")
        before = len(compactions(chat))
        opencode.api("post", f"/api/session/{chat}/compact", {})
        end = time.time() + 30
        while time.time() < end and not any("summary" in m for m in compactions(chat)[before:]):
            time.sleep(0.2)
        checks.check("/compact still uses OpenCode's summary", "OPENCODE-SUMMARY" in compactions(chat)[-1].get("summary", ""))

        chat = new_chat()
        open_chat(chat)
        tui.press("/handoff keep the letters", "@enter")
        checks.check("with nothing to compact, /handoff says so", tui.wait_for(r"Nothing to compact", 10))
        tui.pump(1)
        checks.check("and leaves no mark either", not marked(chat))

        chat = new_chat("small")
        for text in ("msg-aaa", "msg-bbb " + "filler " * 7000, "msg-ccc"):
            opencode.say(chat, text)
        time.sleep(2)
        prepared = any(text_of(r[-1]).startswith(OPENCODE_PROMPTS) and "msg-bbb filler" in str(r) for r in model.requests)
        checks.check("OpenCode prepares a summary when the context fills up", prepared)
        result = handoff(chat, "keep the letters")
        checks.check("which /handoff can't replace", "OPENCODE-SUMMARY" in result.get("summary", ""))
        checks.check("so it says that", tui.wait_for(r"already prepared", 5))
        checks.check("and leaves no mark", not marked(chat))

        print(f"\n{'all checks passed' if not checks.failed else f'{checks.failed} check(s) failed'}")
        return 1 if checks.failed else 0
    finally:
        if tui:
            tui.close()
        if opencode:
            subprocess.run(["opencode", "service", "stop"], env=opencode.env, capture_output=True, timeout=30)
        model.shutdown()
        if args.keep:
            print(f"kept {home}")
        else:
            shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
