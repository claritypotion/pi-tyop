"""Run an isolated Pi TUI, exercising live hints and another extension's widget.

Requires python3, Pi on PATH, and pnpm install in the repo. pnpm run smoke uses the pinned Pi.
Uses a POSIX PTY (macOS/Linux). No model prompts are submitted.
Set PI_SPELL_VIM_EXTENSION for coexistence, or TYOP_SMOKE_EXTENSION to load
an installed package instead of this checkout.
"""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

ROOT = Path(__file__).resolve().parents[1]
DOWN = b"\x1b[B"
# CSI-u keeps Esc separate from a following slash command.
ESC = b"\x1b[27u"
FIX = b"\x1b[46;5u"  # ctrl+. as the Kitty keyboard protocol sends it
TERMINAL_STYLING = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
ROOT_ROWS = (
    b"Session spell checking",
    b"Global spell checking",
    b"Dictionaries",
    b"Suggestion key",
    b"Suggestion list",
)
DICTIONARY_ROWS = (b"US English (en-US)", b"British English (en-GB)")
ROW = re.compile(rb"(?m)^\r* *(?:" + "→ ".encode() + rb")?(\S[^\r\n]*?) {2,}(\S[^\r\n]*?) *\r*$")
GLOBAL_SAVED = b"Global defaults saved"
PACKAGED_CHECK = """
  const us = await loadDictionary('en-US');
  try {
    const gb = await loadDictionary('en-GB');
    try {
      assert.equal(us.correct('analyzed'), true);
      assert.equal(us.correct('analysed'), false);
      assert.equal(gb.correct('analysed'), true);
      assert.equal(gb.correct('analyzed'), false);
      assert.ok(us.suggest('colur').includes('color'));
      assert.ok(gb.suggest('colur').includes('colour'));
    } finally { gb.dispose(); }
  } finally { us.dispose(); }
"""
FIXTURE = """
export default async function (pi) {
  // PACKAGED_CHECK
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setWidget('smoke:neighbor', ['Neighbor widget']);
  });
  pi.registerCommand('smoke-draft', {
    description: 'Prefill a draft without typing',
    handler: (_args, ctx) => ctx.ui.setEditorText('Please chekc this.'),
  });
  pi.registerCommand('smoke-dialects', {
    description: 'Prefill valid US and British spellings',
    handler: (_args, ctx) => ctx.ui.setEditorText('Please check the color and colour.'),
  });
  pi.registerCommand('smoke-words', {
    description: 'Prefill words outside the bundled dictionaries',
    handler: (_args, ctx) => {
      pi.appendEntry('smoke:checkpoint', {});
      ctx.ui.setEditorText('Please qzsavedword qztempword.');
    },
  });
  pi.registerCommand('smoke-paste', {
    description: 'Paste a large collapsed draft',
    handler: (_args, ctx) => {
      ctx.ui.setEditorText('Please chekc this. ');
      ctx.ui.pasteToEditor('These are words. '.repeat(16000) + 'lasttyppo');
    },
  });
}
"""


def undercurled(word):
    return b"\x1b[4:3m\x1b[58:2::255:85:85m" + word + b"\x1b[59m\x1b[24m"


def configure_dialect(work, dialect):
    agent = work / "agent"
    agent.mkdir(exist_ok=True)
    (agent / "tyop.json").write_text(json.dumps({"enabled": True, "dictionaries": [dialect]}))


def run(work, dialect=None, *, vim_first=False, restored_draft=False, saved_defaults=False, ignored_configs=False):
    extension_path = os.environ.get("TYOP_SMOKE_EXTENSION")
    extension = Path(extension_path or ROOT / "src/extension.ts").resolve(strict=True)
    fixture = work / "neighbor.ts"
    source = FIXTURE
    if extension_path:
        loader = extension / "src/dictionary.ts" if extension.is_dir() else extension.with_name("dictionary.ts")
        source = (
            "import assert from 'node:assert/strict';\n"
            f"import {{ loadDictionary }} from {json.dumps(str(loader))};\n"
            + source.replace("  // PACKAGED_CHECK", PACKAGED_CHECK)
        )
    fixture.write_text(source.replace(
        "ctx.ui.setWidget('smoke:neighbor', ['Neighbor widget']);",
        "ctx.ui.setWidget('smoke:neighbor', ['Neighbor widget']);" + (
            "\n    ctx.ui.setEditorText('Keep this restored chekc draft.');" if restored_draft else ""
        ),
    ))
    if dialect:
        configure_dialect(work, dialect)
    global_defaults = work / "agent" / "tyop.json"
    project_defaults = work / ".pi" / "tyop.json"
    legacy_settings = work / "agent" / "settings.json"
    if ignored_configs:
        legacy_settings.parent.mkdir()
        legacy_settings.write_text('{"tyop": {"enabled": true, "dictionaries": ["en-US"]}}')
        project_defaults.parent.mkdir()
        project_defaults.write_text('{"enabled": true, "dictionaries": ["en-GB"]}')
    # Pi doesn't persist an empty conversation. Seed a completed history entry
    # so the test can inspect a real session log without making a model call.
    sessions = work / "sessions"
    sessions.mkdir()
    session = sessions / "fixture.jsonl"
    stamp = "2026-01-01T00:00:00.000Z"
    seed = [
        {"type": "session", "version": 3, "id": "00000000-0000-4000-8000-000000000001",
         "timestamp": stamp, "cwd": str(work)},
        {"type": "message", "id": "a0b1c2d3", "parentId": None, "timestamp": stamp,
         "message": {"role": "user", "content": "Offline smoke fixture", "timestamp": 1767225600000}},
    ]
    session.write_text("".join(json.dumps(entry) + "\n" for entry in seed))
    vim_path = os.environ.get("PI_SPELL_VIM_EXTENSION")
    vim = Path(vim_path).resolve(strict=True) if vim_path else None
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(work / "agent"), "TERM": "xterm-256color"}
        args = ["pi", "--offline", "--session-dir", str(sessions), "--session", str(session), "-ne"]
        if ignored_configs:
            args += ["--approve"]  # Project Tyop files must be ignored even in a trusted checkout.
        if vim and vim_first:
            args += ["-e", str(vim)]
        args += ["-e", str(extension)]
        if vim and not vim_first:
            args += ["-e", str(vim)]
        args += ["-e", str(fixture)]
        os.execvpe("pi", args, env)

    os.set_blocking(fd, False)
    pending_output = bytearray()

    def receive(timeout):
        if pending_output:
            output = bytes(pending_output)
            pending_output.clear()
            return output
        if not select.select([fd], [], [], timeout)[0]:
            return b""
        return os.read(fd, 65536)

    def expect(needle, already=b""):
        deadline = time.monotonic() + 10
        output = bytearray(already)
        if needle in output:
            return bytes(output)
        while time.monotonic() < deadline:
            output.extend(receive(max(0, deadline - time.monotonic())))
            if needle in output:
                return bytes(output)
        raise AssertionError(f"Expected {needle!r}; received {bytes(output[-3000:])!r}")

    def send(data):
        # A large paste can fill the PTY's input queue while Pi is waiting for
        # us to drain its output. Keep both directions moving and retain reads.
        deadline = time.monotonic() + 10
        while data:
            readable, writable, _ = select.select([fd], [fd], [], max(0, deadline - time.monotonic()))
            if readable:
                pending_output.extend(os.read(fd, 65536))
            if writable:
                try:
                    data = data[os.write(fd, data):]
                except BlockingIOError:
                    pass
            if data and time.monotonic() >= deadline:
                raise AssertionError(f"Timed out writing {len(data)} bytes to the PTY")

    def rendered_lines(data):
        # Pi repaints individual rows using cursor moves and clear-line escapes.
        return TERMINAL_STYLING.sub(b"", data.replace(b"\x1b[2K", b"\n"))

    def open_settings(*values):
        send(b"\x15/tyop\r")
        output = expect(b"to change", expect(b"Tyop settings"))  # Native settings-list hint.
        panel = rendered_lines(output[output.index(b"Tyop settings"):]).split(b"to change", 1)[0]
        rows = ROW.findall(panel)
        assert tuple(label for label, _ in rows) == ROOT_ROWS, panel
        assert b"Changes apply immediately" not in panel, panel
        if values:
            assert tuple(value for _, value in rows) == (*values, b"ctrl+.", b"top-border"), panel

    def open_dictionaries(*values):
        send(DOWN * 2 + b"\r")
        output = expect(b"to go back", expect(DICTIONARY_ROWS[0]))
        rows = ROW.findall(rendered_lines(output))
        assert all((label, value) in rows for label, value in zip(DICTIONARY_ROWS, values)), rows

    def back_to_settings():
        send(ESC)
        expect(ROOT_ROWS[0])

    def expect_row(label, value, output=b""):
        deadline = time.monotonic() + 10
        while (label, value) not in ROW.findall(rendered_lines(output)) and time.monotonic() < deadline:
            output += receive(max(0, deadline - time.monotonic()))
        assert (label, value) in ROW.findall(rendered_lines(output)), (label, value, output[-3000:])

    def save(keys, label, value, *, enabled, dictionaries, notification=None):
        send(keys)
        output = expect(notification) if notification else b""
        # Pi can coalesce consecutive notifications. Always wait for the row
        # change and verify the full contents of Tyop's settings file.
        expect_row(label, value, output)
        expected = {"enabled": enabled, "dictionaries": dictionaries, "suggestionKey": "ctrl+.", "suggestionPlace": "top-border"}
        deadline = time.monotonic() + 10
        actual = None
        while time.monotonic() < deadline:
            if global_defaults.exists():
                actual = json.loads(global_defaults.read_text())
                if actual == expected:
                    return
            time.sleep(0.02)
        raise AssertionError(f"Expected {global_defaults} to contain {expected!r}; got {actual!r}")

    def check_dictionary_changes():
        open_settings(b"on", b"on", b"US English")
        open_dictionaries(b"on", b"off")
        original = global_defaults.read_bytes()
        send(b" ")  # Try clearing the only selected dictionary (US).
        expect(b"Keep at least one dictionary selected.")
        assert global_defaults.read_bytes() == original, "cannot save an empty dictionary selection"
        # Pi may replace the save notice with the live checker notice. Assert
        # the save notice separately during the inactive dictionary edit below.
        save(DOWN + b"\r", DICTIONARY_ROWS[1], b"on", enabled=True, dictionaries=["en-US", "en-GB"],
             notification=b"Spell underlines on (US and British English)")
        back_to_settings()
        send(ESC)
        expect_both_dialects_active()

        open_settings(b"on", b"on", b"US and British English")
        open_dictionaries(b"on", b"on")
        save(b" ", DICTIONARY_ROWS[0], b"off", enabled=True, dictionaries=["en-GB"],
             notification=b"Spell underlines on (British English)")
        back_to_settings()
        send(ESC + b"/smoke-dialects\r")
        expect(undercurled(b"color") + b" and colour.")

        open_settings(b"on", b"on", b"British English")
        saved = global_defaults.read_bytes()
        send(b" ")  # Disable only the session.
        expect_row(ROOT_ROWS[0], b"off", expect(b"Spell underlines off"))
        assert global_defaults.read_bytes() == saved
        # While off, add US back. This must not turn the checker on yet.
        open_dictionaries(b"off", b"on")
        save(b" ", DICTIONARY_ROWS[0], b"on", enabled=True, dictionaries=["en-US", "en-GB"],
             notification=GLOBAL_SAVED)
        back_to_settings()
        send(ESC + b"/smoke-draft\r")
        expect(b"Please chekc this.")
        send(b"\x15/tyop on\r")
        expect(b"Spell underlines on (US and British English)")
        expect_both_dialects_active()

    def expect_both_dialects_active():
        send(b"/smoke-dialects\r")
        expect(b"Please check the color and colour.")
        send(b"\x15/smoke-draft\r")
        expect(undercurled(b"chekc"))

    def check_saved_defaults():
        open_settings(b"off", b"off", b"US and British English")
        assert not global_defaults.exists()
        # Another process saves a dictionary preference while this panel is open.
        settings_module = (ROOT / "src" / "settings-file.ts").as_uri()
        subprocess.run([
            "node", "--input-type=module", "--eval",
            f"import {{ updateSettingsFile }} from {json.dumps(settings_module)}; "
            'await updateSettingsFile(process.argv[1], { kind: "dictionary", id: "en-GB", enabled: false });',
            str(global_defaults),
        ], check=True, timeout=10)
        save(DOWN + b" ", ROOT_ROWS[1], b"on", enabled=True, dictionaries=["en-US"],
             notification=GLOBAL_SAVED)
        send(ESC + b"/smoke-draft\r")
        expect(b"Please chekc this.")  # Saving on must leave the current session off.
        send(b"\x15/reload\r")
        expect(b"Reloaded")
        send(b"/smoke-draft\r")
        expect(undercurled(b"chekc"))

        open_settings(b"on", b"on", b"US English")
        save(DOWN + b"\r", ROOT_ROWS[1], b"off", enabled=False, dictionaries=["en-US"])
        send(ESC + b"/smoke-draft\r")
        expect(undercurled(b"chekc"))  # Saving off must leave the current session on.
        send(b"\x15/new\r")
        expect(b"New session started")
        send(b"/smoke-draft\r")
        expect(b"Please chekc this.")
        assert not project_defaults.exists()

    try:
        initial = expect(b"Neighbor widget")
        if saved_defaults:
            check_saved_defaults()
            print("Pi TUI smoke passed: global enablement persists independently of the current session")
            return
        if ignored_configs:
            send(b"/smoke-draft\r")
            expect(b"Please chekc this.")
            open_settings(b"off", b"off", b"US and British English")
            assert not global_defaults.exists()
            send(ESC)
            print("Pi TUI smoke passed: legacy Pi and trusted project Tyop settings ignored")
            return
        if restored_draft:
            output = expect(b"Enable spell underlines before composing a draft", initial)
            output = expect(b"Keep this restored chekc draft.", output)
            assert undercurled(b"chekc") not in output, output
            print("Pi TUI smoke passed: startup declines an editor swap over a restored draft")
            return
        if dialect:
            if vim:
                expect(b"INSERT", initial)
            rejected, accepted = (b"colour", b"color") if dialect == "en-US" else (b"color", b"colour")
            send(b"/smoke-dialects\r")
            output = expect(undercurled(rejected))
            assert accepted in output and undercurled(accepted) not in output, output
            if dialect == "en-US":
                check_dictionary_changes()
                checks = "live dictionary changes, last dictionary protected, persisted selection on /reload"
                send(b"\x15/reload\r")
            else:
                send(b"\x15/tyop off\r")
                expect(b"Spell underlines off")
                configure_dialect(work, "en-US")
                checks = "changed dialect on /reload"
                send(b"/reload\r")

            def expect_reloaded_dialect():
                if dialect == "en-US":
                    expect_both_dialects_active()
                else:
                    send(b"/smoke-dialects\r")
                    expect(undercurled(b"colour"))

            expect(b"Reloaded")
            expect_reloaded_dialect()
            send(b"\x15/new\r")
            expect(b"New session started")
            expect_reloaded_dialect()
            print(f"Pi TUI smoke passed: {dialect} at startup, {checks}, auto-enable on /new")
            return
        if vim:
            send(b"Guard chekc \x1b[200~" + b"text " * 400 + b"\x1b[201~")
            expect(b"[paste #1")
            send(b"\x1b")
            expect(b"NORMAL")
            send(b"0:tyop on\r")
            expect(b"Enable spell underlines before composing a draft")
            send(b"ddi")  # still in Normal mode, using the original editor
            expect(b"INSERT")
        open_settings(b"off", b"off", b"US and British English")
        send(b" ")  # Enable without closing the panel or saving defaults.
        expect_row(ROOT_ROWS[0], b"on", expect(b"Spell underlines on (US and British English)"))
        assert not global_defaults.exists()
        send(ESC + b"/smoke-dialects\r")
        expect(b"Please check the color and colour.")
        send(b"\x15Please chekc")
        output = expect(b"Please chekc")
        assert undercurled(b"chekc") not in output, output
        if vim:
            send(b"\x1b")
            expect(b"\x1b[4:3m\x1b[58:2::255:85:85mchek")
            send(b"A")
            expect(b"Please chekc")
        send(b" ")
        expect(undercurled(b"chekc"))
        send(b"\x15/smoke-draft\r")
        expect(undercurled(b"chekc"))
        send(b"\x15Please fix this erorr.")  # ctrl+u: clear current line
        expect(undercurled(b"erorr"))
        # The fix key replaces the word at the cursor in place; repeats cycle back to the original.
        send(b"\x15Please chekc")
        expect(b"Please chekc")
        send(FIX)  # First the suggestions, in the editor's top border.
        expect(b"check  cheek")
        send(FIX)
        expect(b"Please check")
        send(FIX)
        expect(b"Please cheek")
        send(FIX)
        expect(b"Please chekc")
        send(b" " + FIX)  # Off the word: nothing to fix.
        expect(undercurled(b"chekc"))
        if vim:
            send(b"\x15Please chekc")
            expect(b"Please chekc")
            send(b"\x1b")
            expect(b"NORMAL")
            send(FIX)
            expect(b"check  cheek")
            send(FIX)
            expect(b"Please check")
            send(FIX)
            expect(b"Please cheek")
            send(b"x")  # The cursor is on the word's last letter, not after it.
            expect(b"Please chee")
            send(b"u")
            expect(b"Please cheek")
            send(b"u")  # Vim's undo takes back one fix at a time.
            expect(b"Please check")
            send(b"u")
            expect(b"Please \x1b[4:3m\x1b[58:2::255:85:85mchek")
            send(b"A")
            expect(b"INSERT")
        send(b"\x15/tyop off\r")
        expect(b"Spell underlines off")
        send(b"/smoke-draft\r")
        deadline = time.monotonic() + 1
        output = bytearray()
        while time.monotonic() < deadline:
            output.extend(receive(max(0, deadline - time.monotonic())))
        assert b"Please chekc this." in output, bytes(output)
        assert undercurled(b"chekc") not in output, bytes(output)
        send(b"\x15/tyop on\r")
        expect(b"Spell underlines on")
        send(b"/smoke-paste\r")
        expect(undercurled(b"chekc"))
        send(b"\x15/reload\r")
        expect(b"Reloaded")
        send(b"/smoke-draft\r")
        deadline = time.monotonic() + 1.25
        output = bytearray()
        while time.monotonic() < deadline:
            output.extend(receive(max(0, deadline - time.monotonic())))
        assert b"Please chekc this." in output, bytes(output)
        assert undercurled(b"chekc") not in output, bytes(output)
        word_file = work / "agent" / "pi-spell" / "words" / "en.txt"
        send(b"\x15/tyop add qztempword --session\r")
        expect(b"Added qztempword to your session word list")
        assert not word_file.exists()
        send(b"/tyop add qzsavedword\r")
        expect(b"Added qzsavedword to your personal word list")
        assert word_file.read_text() == "qzsavedword\n"
        send(b"/tyop on\r")
        expect(b"Spell underlines on")
        send(b"/smoke-words\r")
        expect(b"Please qzsavedword qztempword.")
        if vim:
            send(b"\x1b")
            expect(b"NORMAL")
            send(b"0:tyop remove qzsavedword\r")
            output = expect(b"Removed qzsavedword from your personal word list")
            expect(undercurled(b"qzsavedword"), output)
            send(b":tyop add qzsavedword\r")
            output = expect(b"Added qzsavedword to your personal word list")
            expect(b"lease qzsavedword qztempword.", output)
            send(b"A")
            expect(b"INSERT")
        send(b"\x15/tyop off\r")
        expect(b"Spell underlines off")
        send(b"/tyop on\r")
        expect(b"Spell underlines on")
        send(b"/smoke-words\r")
        expect(b"Please qzsavedword qztempword.")

        send(b"\x15/reload\r")
        expect(b"Reloaded")
        send(b"/tyop on\r")
        expect(b"Spell underlines on")
        send(b"/smoke-words\r")
        output = expect(undercurled(b"qztempword"))
        assert undercurled(b"qzsavedword") not in output, output

        send(b"\x15/tyop add qztempword --session\r")
        expect(b"Added qztempword to your session word list")
        send(b"/new\r")
        expect(b"New session started")
        send(b"/tyop on\r")
        expect(b"Spell underlines on")
        send(b"/smoke-words\r")
        output = expect(undercurled(b"qztempword"))
        assert undercurled(b"qzsavedword") not in output, output
        send(b"\x15/tyop remove qzsavedword\r")
        expect(b"Removed qzsavedword from your personal word list")
        assert word_file.read_text() == ""
        # A key picked in /tyop is saved, and takes over after /reload.
        send(b"\x15/tyop\r")
        expect(b"Suggestion key")
        send(DOWN * 3 + b" ")
        expect(b"Suggestion key saved. Run /reload to use it.")
        assert json.loads(global_defaults.read_text())["suggestionKey"] == "alt+."
        send(ESC)
        send(b"/reload\r")
        expect(b"Reloaded")
        send(b"/tyop on\r")
        expect(b"Spell underlines on")
        send(b"Please chekc")
        expect(b"Please chekc")
        send(b"\x1b.")  # alt+.
        expect(b"check  cheek")

        def list_at(place, start):
            # The next place in /tyop's cycle applies at once, without a reload. Returns the row that shows the list.
            # Each draft is new: retyping the last one would pick its fix up where it stopped.
            send(b"\x15/tyop\r")
            expect(b"Suggestion list")
            send(DOWN * 4 + b" ")
            deadline = time.monotonic() + 10
            while json.loads(global_defaults.read_text())["suggestionPlace"] != place:
                assert time.monotonic() < deadline, global_defaults.read_text()
                time.sleep(0.02)
            send(ESC)
            # The panel drops keys until its save settles, and closes only then: retype until the whole draft shows.
            draft = start + b" chekc"
            output = b""
            deadline = time.monotonic() + 10
            while draft not in output:
                assert time.monotonic() < deadline, output[-3000:]
                send(b"\x15" + draft)
                retry = time.monotonic() + 1
                while draft not in output and time.monotonic() < retry:
                    output += receive(max(0, retry - time.monotonic()))
            send(b"\x1b.")
            output = expect(b"check  cheek")
            if vim and place == "bottom-border":
                output = expect(b"INSERT", output)
            return next(line for line in rendered_lines(output).splitlines() if b"check  cheek" in line)

        border = "─".encode()
        row = list_at("bottom-border", b"Under")
        assert border in row, row
        if vim:
            assert b"INSERT" in row, row  # pi-vim's mode label keeps its end of the border.
        for place, start in (("row-above", b"Over"), ("row-below", b"Beneath")):
            row = list_at(place, start)
            assert border not in row, row  # A row of its own, not a border.
            send(b"\x1b.")
            expect(start + b" check")
        log = session.read_bytes()
        assert b"smoke:checkpoint" in log, "expected fixture entries written to the session"
        assert b"qztempword" not in log, log
        assert b"qzsavedword" not in log, log
        print("Pi TUI smoke passed: inline spell, US/GB spelling, reload, and personal word scopes")
    finally:
        # Pi treats SIGTERM as normal shutdown; closing the PTY also disconnects it.
        os.kill(pid, signal.SIGTERM)
        os.close(fd)
        os.waitpid(pid, 0)


if __name__ == "__main__":
    cases = [
        {}, {"dialect": "en-US"}, {"dialect": "en-GB", "restored_draft": True},
        {"saved_defaults": True}, {"ignored_configs": True},
    ]
    if os.environ.get("PI_SPELL_VIM_EXTENSION"):
        cases += [{"dialect": "en-GB", "vim_first": True}]
    for case in cases:
        with tempfile.TemporaryDirectory(prefix="tyop-smoke-") as path:
            run(Path(path), **case)
