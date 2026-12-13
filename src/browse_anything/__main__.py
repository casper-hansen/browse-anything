import argparse
import asyncio
import contextlib
import os
import signal

import anyio
from .markdown import to_markdown
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from mcp_types import CallToolResult, ListToolsResult

from .browser import Browser
from .live import LiveServer
from .session import Config, Session
from .tools import Tools

# Told to the model when the user can see and use the browser (BROWSE_ANYTHING_LIVE_SOCKET set by the DSH plugin).
LIVE_INSTRUCTIONS = (
    "The user can watch this browser live in the \"Agent browser\" panel of DeepSeek Harness's right sidebar, and can "
    "click and type in it. When a page needs something only the user should provide, such as signing in, a password, a "
    "one-time code, or a CAPTCHA you cannot solve, do not ask for the secret: ask the user (for example with "
    "ask_user_question) to complete that step in the Agent browser panel, wait for their answer, then continue with "
    "browser_snapshot. The panel shows this session's current tab."
)


def config_from_env() -> Config:
    width, _, height = os.environ.get("BROWSE_ANYTHING_VIEWPORT", "1280x720").partition("x")
    console = os.environ.get("BROWSE_ANYTHING_CONSOLE", "auto")
    return Config(profile=os.environ.get("BROWSE_ANYTHING_PROFILE", ""),
                  output_dir=os.environ.get("BROWSE_ANYTHING_OUTPUT_DIR", ""),
                  console=console if console in ("auto", "stealth", "full") else "auto",
                  width=int(width or 1280), height=int(height or 720),
                  tab_idle_minutes=float(os.environ.get("BROWSE_ANYTHING_TAB_IDLE_MINUTES", "30")),
                  tab_freeze_minutes=float(os.environ.get("BROWSE_ANYTHING_TAB_FREEZE_MINUTES", "2")),
                  browser_idle_minutes=float(os.environ.get("BROWSE_ANYTHING_BROWSER_IDLE_MINUTES", "5")))


def reap_interval(config: Config) -> float:
    limits = [m * 60 for m in (config.tab_freeze_minutes, config.tab_idle_minutes, config.browser_idle_minutes) if m > 0]
    return max(0.2, min(30.0, min(limits) / 2)) if limits else 60.0


def serve(config: Config):
    session = Session(config)
    browser = Browser(session)
    tools = Tools(session, browser)

    # MCP clients stop a stdio server by closing stdin, then SIGTERM, then SIGKILL. On SIGTERM, close Chrome and remove
    # its profile, then exit at once: a normal exit would wait on the thread blocked reading stdin.
    def stop(*_):
        session.close()
        os._exit(0)

    signal.signal(signal.SIGTERM, stop)

    async def list_tools(ctx, params) -> ListToolsResult:
        return ListToolsResult(tools=tools.definitions())

    async def call_tool(ctx, params) -> CallToolResult:
        content, error = await tools.call(params.name, params.arguments or {})
        return CallToolResult(content=content, is_error=error)

    live_socket = os.environ.get("BROWSE_ANYTHING_LIVE_SOCKET", "")
    server = Server("browse-anything", instructions=LIVE_INSTRUCTIONS if live_socket else None,
                    on_list_tools=list_tools, on_call_tool=call_tool)
    live = LiveServer(session)

    async def reap():
        interval = reap_interval(config)
        while True:
            await asyncio.sleep(interval)
            try:
                tools.record_expired(await session.expire_idle())
                await session.freeze_idle()
                await session.stop_if_idle()
            except Exception:
                pass

    async def main():
        if live_socket:
            await live.start(live_socket)
        reaper = asyncio.create_task(reap())
        try:
            async with stdio_server() as (read, write):
                await server.run(read, write, server.create_initialization_options())
        finally:
            reaper.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reaper
            live.close()

    try:
        anyio.run(main)
    finally:
        session.close()


async def fetch(url: str, html: bool, render: bool | None):
    browser = Browser(Session(config_from_env()))
    try:
        page = await browser.get(url, render)
        print(page.html if html else to_markdown(page.html))
    finally:
        browser.session.close()


def main():
    parser = argparse.ArgumentParser(prog="browse-anything", description="Print a page, or run as an MCP server without a URL.")
    parser.add_argument("url", nargs="?")
    parser.add_argument("--html", action="store_true", help="print raw HTML instead of markdown")
    parser.add_argument("--render", action=argparse.BooleanOptionalAction, default=None,
                        help="always (--render) or never (--no-render) render in Chrome; by default only when the page needs it")
    args = parser.parse_args()
    if args.url:
        asyncio.run(fetch(args.url, args.html, args.render))
    else:
        serve(config_from_env())


if __name__ == "__main__":
    main()
