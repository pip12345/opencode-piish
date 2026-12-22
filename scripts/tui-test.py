"""Smoke-test the convo-tree views in a real OpenCode TUI.

Starts `opencode -s SESSION` in a pseudo-terminal, renders its output with
pyte (a terminal emulator library), presses keys, and checks what is on
screen. Install the plugins first (scripts/install.sh) and keep the OpenCode
service running.

  python3 -m venv .venv && .venv/bin/pip install pyte
  .venv/bin/python scripts/tui-test.py SESSION_ID [--switch TEXT]

The default checks only look and search, so any session works:
  /tree    opens with the current-position marker, filters as you type,
           reports no match, and Esc clears the search and then leaves.
  /resume  opens, reports no match, and Esc clears the search and then leaves.

--switch TEXT also moves: it searches /tree for TEXT, presses Enter (picking
"No summary" if asked), and checks that the conversation shows TEXT. That
really switches branches in the session's tab, so use a test conversation.

--drive runs your own steps instead and prints the screen at each `@screen`:
  .venv/bin/python scripts/tui-test.py SESSION_ID --drive "/tree" @enter @wait=3 @screen
Steps are text to type, or @enter @esc @up @down @left @right @bs @tab,
@shift+left, @shift+right, @ctrl+X, @wait=SECONDS and @screen.

Exit code 0 means every check passed. A failed check prints the screen.
"""
import argparse
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

try:
    import pyte
except ImportError:
    sys.exit("pyte is missing: python3 -m venv .venv && .venv/bin/pip install pyte, then run with .venv/bin/python")

ROWS, COLS = 40, 160
KEYS = {
    "@enter": b"\r",
    "@esc": b"\x1b",
    "@up": b"\x1b[A",
    "@down": b"\x1b[B",
    "@right": b"\x1b[C",
    "@left": b"\x1b[D",
    "@bs": b"\x7f",
    "@tab": b"\t",
    "@shift+left": b"\x1b[1;2D",
    "@shift+right": b"\x1b[1;2C",
}


class Tui:
    def __init__(self, session_id: str, env: dict[str, str] | None = None, cwd: str | None = None):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            if cwd:
                os.chdir(cwd)
            env = {**(os.environ if env is None else env), "TERM": "xterm-256color"}
            os.execvpe("opencode", ["opencode", "-s", session_id], env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)

    def pump(self, seconds: float) -> None:
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([self.fd], [], [], 0.05)
            if not ready:
                continue
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                return
            # Answer the terminal queries the TUI waits on at startup.
            if b"\x1b[6n" in data:
                os.write(self.fd, b"\x1b[1;1R")
            if b"\x1b[c" in data or b"\x1b[0c" in data:
                os.write(self.fd, b"\x1b[?62;22c")
            self.stream.feed(data)

    def text(self) -> str:
        return "\n".join(line.rstrip() for line in self.screen.display)

    def lines(self) -> list[str]:
        return [line.rstrip() for line in self.screen.display]

    def press(self, *steps: str) -> None:
        for step in steps:
            if step.startswith("@ctrl+") and len(step) == 7:
                os.write(self.fd, bytes([ord(step[-1].lower()) & 0x1F]))
            else:
                os.write(self.fd, KEYS.get(step, step.encode()))
            self.pump(0.15)

    def wait_for(self, pattern: str, timeout: float = 10) -> re.Match | None:
        end = time.time() + timeout
        while time.time() < end:
            found = re.search(pattern, self.text(), re.M)
            if found:
                return found
            self.pump(0.2)
        return None

    def wait_gone(self, pattern: str, timeout: float = 5) -> bool:
        end = time.time() + timeout
        while time.time() < end:
            if not re.search(pattern, self.text(), re.M):
                return True
            self.pump(0.2)
        return False

    def settle(self, quiet: float = 1.0, timeout: float = 30) -> None:
        """Waits until the screen stops changing, for startup."""
        end = time.time() + timeout
        last, since = None, time.time()
        while time.time() < end:
            self.pump(0.2)
            now = self.text()
            if now != last:
                last, since = now, time.time()
            elif now.strip() and time.time() - since >= quiet:
                return

    def close(self) -> None:
        try:
            os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        self.pump(0.5)


class Checks:
    def __init__(self, tui: Tui):
        self.tui = tui
        self.failed = 0

    def check(self, name: str, ok: object) -> bool:
        print(f"{'ok  ' if ok else 'FAIL'} {name}")
        if not ok:
            self.failed += 1
            print("---- screen ----")
            print("\n".join(f"{n:2}|{line}" for n, line in enumerate(self.tui.lines()) if line.strip()))
            print("----------------")
        return bool(ok)


# convo-tree's commands as the slash popup lists them. OpenCode has built-in
# commands that also match (/worktrees for "/tree", its own /resume), so Enter
# waits until convo-tree's entry is there. Plugins load after the first
# render, and one that fails to load never adds its entry.
COMMANDS = {"/tree": "Conversation tree", "/resume": "Resume a conversation"}


def open_view(t: Checks, command: str) -> bool:
    t.tui.press(command)
    listed = t.tui.wait_for(rf"{re.escape(command)}\s+{COMMANDS[command]}", 20)
    if not t.check(f"convo-tree's {command} is in the slash menu (if not, see the OpenCode log)", listed):
        t.tui.press("@esc", *["@bs"] * len(command))
        return False
    t.tui.press("@enter")
    return True


def search_word(row: str) -> str | None:
    """A distinctive word from a row of the tree, to search for."""
    words = re.findall(r"[A-Za-z]{4,}", row)
    return max(words, key=len) if words else None


def check_tree(t: Checks) -> None:
    tui = t.tui
    if not open_view(t, "/tree"):
        return
    if not t.check("/tree opens", tui.wait_for(r"^\s+Tree  ", 15)):
        return
    # The title can be on screen before the rows and hints are.
    t.check("/tree hint line offers type-to-search", tui.wait_for(r"type search", 5))
    t.check("/tree marks where you are with ●", tui.wait_for(r"● ", 5))
    here = next((line for line in tui.lines() if "● " in line), None)

    tui.press(*"zqxjzqxj")
    t.check("/tree reports no match", tui.wait_for(r'No messages match "zqxjzqxj"', 5))
    tui.press(*["@bs"] * 8)
    t.check("Backspace empties the search", tui.wait_gone(r"search: ", 5))

    word = search_word(here.split("● ", 1)[1]) if here else None
    if word:
        tui.press(*word.lower())
        found = tui.wait_for(r"search: \S+\s+(\d+) match", 5)
        t.check(f'/tree finds "{word.lower()}"', found and int(found.group(1)) >= 1)
        tui.press("@esc")
        t.check("Esc clears the search", tui.wait_gone(r"search: ", 5))
    tui.press("@esc")
    t.check("Esc leaves /tree", tui.wait_gone(r"^\s+Tree  ", 5))


def check_resume(t: Checks) -> None:
    tui = t.tui
    if not open_view(t, "/resume"):
        return
    if not t.check("/resume opens", tui.wait_for(r"^\s+Resume", 15)):
        return
    t.check("/resume lists a project", tui.wait_for(r"^\s+[▾▸] ", 5))
    tui.press(*"zqxjzqxj")
    t.check("/resume reports no match", tui.wait_for(r'No conversations match "zqxjzqxj"', 5))
    tui.press("@esc")
    t.check("Esc clears the search", tui.wait_gone(r"search: ", 5))
    tui.press("@esc")
    t.check("Esc leaves /resume", tui.wait_gone(r"^\s+Resume", 5))


def check_switch(t: Checks, text: str) -> None:
    tui = t.tui
    if not open_view(t, "/tree"):
        return
    if not t.check("/tree opens", tui.wait_for(r"^\s+Tree  ", 15)):
        return
    tui.press(*text.lower())
    found = tui.wait_for(r"search: .+?\s+(\d+) match", 5)
    if not t.check(f'/tree finds "{text}"', found and int(found.group(1)) >= 1):
        return
    tui.press("@enter")
    if tui.wait_for(r"Leaving behind:", 3):
        tui.press("@enter")  # "No summary" is the first choice.
    t.check("/tree closes after Enter", tui.wait_gone(r"^\s+Tree  ", 10))
    t.check(f'the conversation shows "{text}"', tui.wait_for(re.escape(text), 10))


def drive(tui: Tui, steps: list[str]) -> None:
    for step in steps:
        if step.startswith("@wait="):
            tui.pump(float(step[6:]))
        elif step == "@screen":
            tui.pump(0.3)
            print("=====")
            print("\n".join(f"{n:2}|{line}" for n, line in enumerate(tui.lines()) if line.strip()))
        else:
            tui.press(step)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("session_id")
    parser.add_argument("--switch", metavar="TEXT", help="also switch to the row matching TEXT in /tree")
    parser.add_argument("--drive", nargs=argparse.REMAINDER, metavar="STEP", help="run these steps instead")
    args = parser.parse_args()

    tui = Tui(args.session_id)
    try:
        tui.settle()
        if args.drive is not None:
            drive(tui, args.drive)
            return 0
        checks = Checks(tui)
        check_tree(checks)
        check_resume(checks)
        if args.switch:
            check_switch(checks, args.switch)
        print(f"\n{'all checks passed' if not checks.failed else f'{checks.failed} check(s) failed'}")
        return 1 if checks.failed else 0
    finally:
        tui.close()


if __name__ == "__main__":
    sys.exit(main())
