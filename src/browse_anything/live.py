"""Live view: show a DSH session's current tab to its user as it changes, and pass the user's input to it.

The DSH plugin gives the server a Unix socket path (BROWSE_ANYTHING_LIVE_SOCKET) in a directory only this user can
enter, and relays the socket to the Web GUI over DSH's own authenticated API. Each connection sends one JSON line,
then:

- `{"op": "watch", "session": S}` streams JSON lines: `state` (the session's tabs, which one is current, whether a
  tool is acting on it, any open dialog) whenever it changes, and `frame` (a JPEG of the current tab, from Chrome's
  screencast) whenever the page repaints.
- `{"op": "input", "session": S, "events": [...]}` applies the user's mouse, keyboard and navigation events to the
  session's current tab, in order, and answers one line: `{"ok": true}` or `{"ok": false, "error": ...}`.

The screencast is compositor output, not something the page can observe, so watching does not make the browser any
easier to detect. User input goes through `Input.dispatch*Event`, as the agent's own input does: trusted events.
"""

import asyncio
import contextlib
import json
import os
import sys
import time

from . import keys
from .cdp import ProtocolError
from .session import CALLER, Session, Tab, ToolError

STATE_INTERVAL = 0.25  # Seconds between checks of a watched session's tabs.
TITLE_INTERVAL = 1.0  # Seconds between Target.getTargets polls when tab URLs have not changed.
MAX_FPS = 12  # Frames sent to one watcher per second at most; the latest frame wins.
FRAME_QUALITY = 70
FRAME_MAX = 1600  # Longest side of a frame, in pixels.
BUTTONS = {"left": 1, "right": 2, "middle": 4}
MOUSE_TYPES = {"down": "mousePressed", "up": "mouseReleased", "move": "mouseMoved"}
NAVIGATING = {"navigate", "back", "forward", "reload"}


class Cast:
    """One tab's screencast, shared by everyone watching the tab."""

    def __init__(self, tab: Tab):
        self.tab = tab
        self.watchers: set[asyncio.Event] = set()
        self.frame: dict | None = None
        self.seq = 0
        self.remove = None
        self.last_ack = 0.0
        self.ack_handle: asyncio.TimerHandle | None = None

    async def start(self):
        self.remove = self.tab.cdp.on(self.on_event)
        await self.tab.send("Page.startScreencast", format="jpeg", quality=FRAME_QUALITY, maxWidth=FRAME_MAX,
                            maxHeight=FRAME_MAX, everyNthFrame=1)

    def _send_ack(self, session_id: int):
        self.ack_handle = None
        if self.tab.closed or not self.tab.cdp.alive:
            return
        self.last_ack = time.monotonic()
        with contextlib.suppress(ConnectionError):
            self.tab.cdp.post("Page.screencastFrameAck", self.tab.id, sessionId=session_id) \
                .add_done_callback(lambda f: f.cancelled() or f.exception())

    def on_event(self, method: str, params: dict, session: str | None):
        if method != "Page.screencastFrame" or session != self.tab.id:
            return
        meta = params.get("metadata", {})
        self.frame = {"type": "frame", "data": params["data"], "width": meta.get("deviceWidth"),
                      "height": meta.get("deviceHeight")}
        self.seq += 1
        for wake in self.watchers:
            wake.set()
        # Chrome sends the next frame only once this one is acknowledged. Delaying the ack caps Chrome's own JPEG
        # encoding rate to MAX_FPS instead of encoding 60fps in SwiftShader and throwing most frames away.
        if self.ack_handle:
            self.ack_handle.cancel()
        delay = self.last_ack + 1 / MAX_FPS - time.monotonic()
        if delay <= 0:
            self._send_ack(params["sessionId"])
        else:
            self.ack_handle = asyncio.get_running_loop().call_later(delay, self._send_ack, params["sessionId"])

    async def stop(self):
        if self.ack_handle:
            self.ack_handle.cancel()
            self.ack_handle = None
        if self.remove:
            self.remove()
        if not self.tab.closed:
            with contextlib.suppress(ProtocolError, ConnectionError, TimeoutError):
                await self.tab.send("Page.stopScreencast", timeout=5)


def mouse_params(event: dict) -> dict:
    """`Input.dispatchMouseEvent` parameters for a user's mouse event."""
    kind = MOUSE_TYPES.get(event.get("type"))
    if kind is None:
        raise ValueError(f"unknown mouse event type {event.get('type')!r}")
    button = event.get("button", "none")
    if button not in (*BUTTONS, "none"):
        button = "none"
    return {"type": kind, "x": float(event["x"]), "y": float(event["y"]), "button": button,
            "buttons": int(event.get("buttons", 0)), "clickCount": int(event.get("clickCount", 0 if kind == "mouseMoved" else 1)),
            "modifiers": int(event.get("modifiers", 0))}


def key_params(event: dict, platform: str = sys.platform) -> dict:
    """`Input.dispatchKeyEvent` parameters for a user's key event, as a DOM `KeyboardEvent` describes it."""
    modifiers = int(event.get("modifiers", 0))
    key = str(event.get("key", ""))
    # A Mac user's Cmd shortcuts are Ctrl ones in a Chrome on Linux or Windows.
    if platform != "darwin" and modifiers == keys.MODIFIERS["Meta"] and len(key) == 1:
        modifiers = keys.MODIFIERS["Control"]
    text = event.get("text") or None
    if event.get("type") == "up":
        kind = "keyUp"
        text = None
    else:
        kind = "keyDown" if text else "rawKeyDown"
    known = keys.KEYS.get(key)
    keycode = int(event.get("keyCode") or (known.keycode if known else 0))
    params = {"type": kind, "key": key, "code": str(event.get("code") or (known.code if known else "")),
              "windowsVirtualKeyCode": keycode, "nativeVirtualKeyCode": keycode, "modifiers": modifiers,
              "location": int(event.get("location", 0))}
    if text:
        params |= {"text": text, "unmodifiedText": text}
    if (kind != "keyUp" and platform == "darwin" and modifiers & keys.MODIFIERS["Meta"]
            and key.lower() in keys.MAC_COMMANDS):
        params["commands"] = [keys.MAC_COMMANDS[key.lower()]]
    return params


class LiveServer:
    def __init__(self, session: Session):
        self.session = session
        self.casts: dict[str, Cast] = {}  # Tab target -> its screencast, while anyone watches the tab.
        self.server: asyncio.AbstractServer | None = None
        self.tasks: set[asyncio.Task] = set()
        self.titles: dict[str, str] = {}
        self.titles_at = 0.0
        self.titles_key: tuple = ()

    async def start(self, path: str):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        self.server = await asyncio.start_unix_server(self.connection, path=path, limit=1 << 24)
        os.chmod(path, 0o600)

    def close(self):
        if self.server:
            self.server.close()

    # Connections.

    async def connection(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            request = json.loads(await reader.readline() or b"{}")
            caller = str(request.get("session") or "")
            if request.get("op") == "watch":
                await self.watch(caller, reader, writer)
            elif request.get("op") == "input":
                try:
                    await self.input(caller, request.get("events") or [])
                    reply = {"ok": True}
                except (ToolError, ProtocolError, ValueError, KeyError, TypeError, TimeoutError) as error:
                    reply = {"ok": False, "error": str(error) or type(error).__name__}
                writer.write(json.dumps(reply).encode() + b"\n")
                await writer.drain()
        except (ConnectionError, json.JSONDecodeError, asyncio.IncompleteReadError):
            pass
        finally:
            with contextlib.suppress(Exception):
                writer.close()

    def current(self, caller: str) -> Tab | None:
        cdp = self.session.cdp
        tab = self.session.currents.get(caller)
        return tab if tab and not tab.closed and cdp and cdp.alive else None

    async def acquire(self, tab: Tab, wake: asyncio.Event) -> Cast | None:
        tab.watched += 1
        try:
            await tab.wake()
            cast = self.casts.get(tab.target)
            if cast is None:
                cast = self.casts[tab.target] = Cast(tab)
                try:
                    await asyncio.wait_for(tab.ready.wait(), 15)
                    await cast.start()
                except (ProtocolError, ConnectionError, TimeoutError):
                    self.casts.pop(tab.target, None)
                    await cast.stop()
                    tab.watched = max(0, tab.watched - 1)
                    return None
            cast.watchers.add(wake)
            return cast
        except BaseException:
            tab.watched = max(0, tab.watched - 1)
            raise

    async def release(self, cast: Cast, wake: asyncio.Event):
        if wake in cast.watchers:
            cast.watchers.discard(wake)
            cast.tab.watched = max(0, cast.tab.watched - 1)
        if not cast.watchers and self.casts.get(cast.tab.target) is cast:
            del self.casts[cast.tab.target]
            await cast.stop()

    async def watch(self, caller: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        wake = asyncio.Event()
        eof = asyncio.ensure_future(reader.read())  # The relay closing its end is the only message from here on.
        eof.add_done_callback(lambda _: wake.set())
        tab: Tab | None = None
        cast: Cast | None = None
        sent_seq, sent_at, last_state = -1, 0.0, None
        try:
            while not eof.done():
                current = self.current(caller)
                if current is not tab or (current and cast and cast.tab.closed):
                    if cast:
                        await self.release(cast, wake)
                    tab, cast, sent_seq = current, None, -1
                    if tab:
                        cast = await self.acquire(tab, wake)
                state = await self.state(caller, tab)
                if state != last_state:
                    writer.write(json.dumps(state).encode() + b"\n")
                    last_state = state
                timeout = STATE_INTERVAL
                if cast and cast.frame and cast.seq != sent_seq:
                    wait = sent_at + 1 / MAX_FPS - time.monotonic()
                    if wait <= 0:
                        writer.write(json.dumps(cast.frame).encode() + b"\n")
                        sent_seq, sent_at = cast.seq, time.monotonic()
                    else:
                        timeout = min(timeout, wait)
                await writer.drain()
                wake.clear()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(wake.wait(), timeout)
        finally:
            eof.cancel()
            if cast:
                await self.release(cast, wake)

    async def state(self, caller: str, tab: Tab | None) -> dict:
        tabs = self.session.tabs_of(caller) if self.session.cdp and self.session.cdp.alive else []
        if tabs:
            key = tuple((t.target, t.url) for t in self.session.all_tabs)
            now = time.monotonic()
            if key != self.titles_key or now - self.titles_at >= TITLE_INTERVAL:
                with contextlib.suppress(ProtocolError, ConnectionError, TimeoutError):
                    self.titles = {info["targetId"]: info.get("title", "")
                                   for info in (await self.session.cdp.send("Target.getTargets", timeout=5))["targetInfos"]}
                    self.titles_at = now
                    self.titles_key = key
        dialog = tab.dialog if tab else None
        return {
            "type": "state",
            "tabs": [{"title": self.titles.get(t.target, ""), "url": t.url} for t in tabs],
            "current": tabs.index(tab) if tab in tabs else -1,
            "busy": bool(tab and tab.lock.locked()),
            "loading": bool(tab and tab.loading),
            "dialog": {"type": dialog.get("type"), "message": dialog.get("message", ""),
                       "defaultPrompt": dialog.get("defaultPrompt", "")} if dialog else None,
        }

    # Input.

    async def input(self, caller: str, events: list[dict]):
        for event in events:
            if not isinstance(event, dict):
                raise ValueError("an input event must be an object")
            kind = event.get("kind")
            tab = self.current(caller)
            if kind == "navigate" and tab is None:  # The user starts browsing before the agent has.
                CALLER.set(caller)
                tab = await self.session.new_tab()
            if tab is None:
                raise ToolError("This session has no open tab")
            await tab.wake()
            self.session.touch(tab)  # Someone is working in it: not idle.
            if kind == "mouse":
                params = mouse_params(event)
                await tab.send("Input.dispatchMouseEvent", **params)
                tab.mouse = (params["x"], params["y"])  # The agent's next human-like move starts here.
            elif kind == "wheel":
                await tab.send("Input.dispatchMouseEvent", type="mouseWheel", x=float(event["x"]), y=float(event["y"]),
                               deltaX=float(event.get("deltaX", 0)), deltaY=float(event.get("deltaY", 0)),
                               modifiers=int(event.get("modifiers", 0)))
            elif kind == "key":
                await tab.send("Input.dispatchKeyEvent", **key_params(event))
            elif kind == "text":
                if text := str(event.get("text", "")):
                    await tab.send("Input.insertText", text=text)
            elif kind in NAVIGATING:
                self.spawn(self.navigate(tab, kind, str(event.get("url", ""))))
            elif kind == "select":
                tabs = self.session.tabs_of(caller)
                index = int(event.get("index", -1))
                if not 0 <= index < len(tabs):
                    raise ValueError(f"no tab {index}")
                self.session.currents[caller] = tabs[index]
                await tabs[index].wake()
                with contextlib.suppress(ProtocolError):
                    await tabs[index].send("Page.bringToFront")
            elif kind == "dialog":
                await tab.handle_dialog(bool(event.get("accept")), event.get("promptText"))
            else:
                raise ValueError(f"unknown input event {kind!r}")

    def spawn(self, coroutine):
        """Run a navigation without holding up the input that asked for it; it may wait out a challenge."""
        task = asyncio.ensure_future(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    @staticmethod
    async def navigate(tab: Tab, kind: str, url: str):
        with contextlib.suppress(ToolError, ProtocolError, ConnectionError, TimeoutError):
            if kind == "navigate":
                await tab.navigate(url)
            elif kind == "reload":
                await tab.send("Page.reload")
                await tab.settle_navigation(lazy=False)
            else:
                history = await tab.send("Page.getNavigationHistory")
                index = history["currentIndex"] + (-1 if kind == "back" else 1)
                if 0 <= index < len(history["entries"]):
                    await tab.send("Page.navigateToHistoryEntry", entryId=history["entries"][index]["id"])
                    await tab.settle_navigation(lazy=False)
