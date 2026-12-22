"""Check that pi-compaction works with the installed OpenCode.

Run this after updating OpenCode. It starts a separate OpenCode with its own
home folder, this repo's convo-tree and pi-compaction, and a fake model that
records every request. Then it compacts in each way, and checks who wrote the
summary and what the model was sent.
Nothing touches your sessions, your config or a real model.

  python3 -m venv .venv && .venv/bin/pip install pyte
  .venv/bin/python scripts/check-pi-compaction.py [--keep]

--keep leaves the temporary folder in place, to look at the logs.
Exit code 0 means every check passed.
"""
import argparse
import importlib.util
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("shared", pathlib.Path(__file__).resolve().parent / "check-compaction.py")
shared = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shared)
outline, text_of, tui_test = shared.outline, shared.text_of, shared.tui_test

OURS, OPENCODES = "THE-SUMMARY", "OPENCODE-SUMMARY"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--keep", action="store_true", help="keep the temporary folder")
    args = parser.parse_args()

    home = pathlib.Path(tempfile.mkdtemp(prefix="pi-compaction-check-"))
    model = shared.FakeModel()
    opencode = tui = None
    try:
        opencode = shared.OpenCode(home, model.server_address[1], ("convo-tree", "pi-compaction"))
        print(f"OpenCode {opencode.run('--version').strip().removeprefix('opencode ')}")

        def new_chat(*texts: str, model_id: str = "fake") -> str:
            data = {
                "title": "check",
                "location": {"directory": str(opencode.project)},
                "model": {"providerID": "fake", "id": model_id},
            }
            chat = opencode.api("post", "/api/session", data)["id"]
            for text in texts:
                opencode.say(chat, text)
            return chat

        def compactions(chat: str) -> list[dict]:
            done = [m for m in opencode.messages(chat) if m["type"] == "compaction"]
            return [m for m in done if m["status"] in ("completed", "failed")]

        def next_compaction(chat: str, start) -> tuple[str, list[list[dict]]]:
            """Has `start` compact the chat. Returns the summary, and what the model was asked meanwhile."""
            before, first = len(compactions(chat)), len(model.requests)
            start()
            end = time.time() + 40
            while time.time() < end:
                tui.pump(0.3)
                done = compactions(chat)
                if len(done) > before:
                    return done[-1].get("summary", ""), model.requests[first:]
            raise RuntimeError("nothing was compacted")

        def compact(chat: str):
            return next_compaction(chat, lambda: opencode.api("post", f"/api/session/{chat}/compact", {}))

        def handoff(chat: str, instructions: str):
            return next_compaction(chat, lambda: tui.press(f"/handoff {instructions}", "@enter"))

        def open_chat(chat: str) -> None:
            nonlocal tui
            if tui:
                tui.close()
            tui = checks.tui = tui_test.Tui(chat, opencode.env, str(opencode.project))
            tui.settle()

        checks = tui_test.Checks(None)

        chat = new_chat("msg-aaa", "msg-bbb", "msg-ccc")
        open_chat(chat)
        summary, asked = compact(chat)
        checks.check("/compact gets our summary", summary == OURS)
        checks.check("with one request", len(asked) == 1)
        checks.check("that has the whole conversation", outline(asked[0]) == ["aaa", "bbb", "ccc"])
        opencode.say(chat, "msg-ddd")
        request = model.last_chat()
        checks.check("then the model gets the summary", outline(request) == ["SUMMARY", "ddd"])
        checks.check("with the recent part next to it", "msg-ccc" in text_of(request[0]))

        summary, asked = handoff(chat, "keep the letters")
        checks.check("/handoff gets our summary", summary == OURS)
        checks.check("with the instructions", len(asked) == 1 and "keep the letters" in text_of(asked[0][-1]))
        opencode.say(chat, "msg-eee")
        summary, asked = compact(chat)
        checks.check("the next /compact doesn't get them", summary == OURS and "keep the letters" not in str(asked))

        chat = new_chat("msg-aaa", "msg-bbb", "msg-ccc")
        sent = {m["text"]: m["time"]["created"] for m in opencode.messages(chat) if m["type"] == "user"}
        until = max(m["time"]["created"] for m in opencode.messages(chat) if m["time"]["created"] < sent["msg-ccc"])
        saved = {"id": "compaction_1", "created": until, "after": sent["msg-bbb"], "until": until, "summary": OURS}
        opencode.api("patch", f"/api/session/{chat}", {"metadata": {shared.SAVED: [saved]}})
        open_chat(chat)
        summary, asked = compact(chat)
        checks.check("/compact builds on a ◇ made in /tree", summary == OURS and outline(asked[0]) == ["SUMMARY", "ccc"])

        chat = new_chat("msg-aaa", "msg-bbb and-fail", "msg-ccc")
        open_chat(chat)
        summary, _ = compact(chat)
        checks.check("if our summary fails, OpenCode writes one", OPENCODES in summary)
        checks.check("and the user is told why", tui.wait_for(r"failed: Provider request failed with HTTP 400", 5))

        chat = new_chat()
        open_chat(chat)
        tui.press("/handoff keep the letters", "@enter")
        checks.check("with nothing to compact, /handoff says so", tui.wait_for(r"Nothing to compact", 10))
        opencode.say(chat, "msg-aaa")
        _, asked = compact(chat)
        checks.check("and its instructions are gone", "keep the letters" not in str(asked))

        chat = new_chat("msg-aaa", "msg-bbb", model_id="small")
        open_chat(chat)
        summary, asked = next_compaction(chat, lambda: opencode.say(chat, "msg-ccc use-a-tool nearly-full"))
        checks.check("automatic compaction during a task gets our summary", summary == OURS)
        checks.check("that covers the task so far", outline(asked[1]) == ["aaa", "bbb", "ccc", "tool-result"])
        checks.check("and the task goes on with it", len(asked) == 3 and outline(asked[2]) == ["SUMMARY"])

        chat = new_chat("msg-aaa", "msg-bbb " + "filler " * 7000, "msg-ccc", model_id="small")
        time.sleep(2)
        open_chat(chat)
        summary, asked = handoff(chat, "keep the letters")
        checks.check("a summary prepared in the background is ours too", summary == OURS and not asked)
        checks.check("/handoff says it came too late", tui.wait_for(r"instructions weren't used", 5))
        opencode.say(chat, "msg-ddd")
        _, asked = compact(chat)
        checks.check("and doesn't keep them for later", asked and "keep the letters" not in str(asked))

        chat = new_chat("msg-aaa", "msg-bbb", "msg-ccc")
        open_chat(chat)
        tui_test.open_view(checks, "/tree")
        tui.wait_for(r"● ", 10)
        tui.press(*"msg-bbb")
        tui.wait_for(r"1 match", 5)
        tui.press("C")
        tui.wait_for(r"Compact up to ", 10)
        tui.press("@enter")
        tui.wait_for(r"Compacted", 20)
        checks.check("C in /tree uses the detailed prompt", "another LLM will use" in text_of(model.last_summary()[-1]))
        opencode.say(chat, "msg-ddd")
        checks.check("and still covers only its part", outline(model.last_chat()) == ["SUMMARY", "ccc", "ddd"])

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
