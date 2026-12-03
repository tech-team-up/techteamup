"""Voice model transport.

Claude through the owner's Claude login (subscription), or through an Anthropic API key when the
install has no login (get_token then returns {"api_key": ...}); Codex through a ChatGPT login as the
fallback. No OpenAI API key is ever read. Both providers produce the existing call event format. Fall back only before any
text or tool block has started, so a partial reply/action is never replayed.
Credentials are read afresh, but refresh ownership stays with the login tooling.
"""
import asyncio
import base64
import json
import os
from pathlib import Path

import httpx

CODEX_MODEL = os.environ.get("VOICE_CODEX_MODEL", "gpt-6.1-sol")
CODEX_CREDS = os.path.expanduser(os.environ.get("CODEX_AUTH_FILE", "~/.codex/auth.json"))
CODEX_URL = "https://chatgpt.com/backend-api/codex/responses"
CLAUDE_URL = "https://api.anthropic.com/v1/messages"
LOGIN_PREAMBLE = "You are Claude Code, Anthropic's official CLI for Claude."


class ModelUnavailable(RuntimeError):
    pass


async def events(response):
    """SSE frames, including multiline data. A closed stream is not success."""
    data = []
    async for line in response.aiter_lines():
        if not line:
            if data:
                raw = "\n".join(data)
                data = []
                if raw != "[DONE]":
                    yield json.loads(raw)
        elif line.startswith("data:"):
            data.append(line[5:].lstrip())
    if data and "\n".join(data) != "[DONE]":
        yield json.loads("\n".join(data))


def codex_headers():
    # Never use OPENAI_API_KEY, nor refresh/copy an unrelated app credential.
    auth = json.loads(Path(CODEX_CREDS).read_text()).get("tokens") or {}
    token = auth.get("access_token")
    if not token:
        raise ModelUnavailable("Codex subscription login is unavailable")
    headers = {"authorization": f"Bearer {token}", "content-type": "application/json",
               "originator": "techteamup", "User-Agent": "TechTeamUp/1.0"}
    payload = {}
    try:
        middle = token.split(".")[1]
        payload = json.loads(base64.urlsafe_b64decode(middle + "=" * (-len(middle) % 4))).get("https://api.openai.com/auth", {})
    except (ValueError, IndexError):
        pass
    account = auth.get("account_id") or payload.get("chatgpt_account_id")
    if account:
        headers["ChatGPT-Account-ID"] = account
    region = payload.get("chatgpt_data_residency") or payload.get("chatgpt_compute_residency")
    if region:
        headers["x-openai-internal-codex-residency"] = region
    return headers


def codex_body(body):
    items = []
    for message in body["messages"]:
        role = message["role"]
        for block in message["content"]:
            kind = block.get("type")
            if kind == "text" and block.get("text"):
                items.append({"role": role, "content": [{"type": "output_text" if role == "assistant" else "input_text", "text": block["text"]}]})
            elif kind == "tool_use":
                items.append({"type": "function_call", "call_id": block["id"], "name": block["name"], "arguments": json.dumps(block.get("input", {}))})
            elif kind == "tool_result":
                content = block.get("content", "")
                items.append({"type": "function_call_output", "call_id": block["tool_use_id"], "output": content if isinstance(content, str) else json.dumps(content)})
    # Claude's OAuth identity preamble is vendor-specific, not a user instruction.
    instructions = "\n\n".join(b["text"] for b in body["system"] if b.get("type") == "text" and b["text"] != LOGIN_PREAMBLE)
    return {"model": CODEX_MODEL, "instructions": instructions, "input": items,
            "tools": [{"type": "function", "name": t["name"], "description": t["description"], "parameters": t["input_schema"], "strict": False} for t in body.get("tools", [])],
            "tool_choice": "none" if (body.get("tool_choice") or {}).get("type") == "none" else "auto", "parallel_tool_calls": False, "store": False, "stream": True,
            "reasoning": {"effort": "low"}}


async def claude_stream(http, body, get_token):
    for attempt in range(2):
        try:
            token = get_token(force=bool(attempt))
        except (OSError, KeyError, ValueError) as e:
            raise ModelUnavailable("Claude subscription login is unavailable") from e
        send = body
        if isinstance(token, dict):
            # An Anthropic API key (ANTHROPIC_API_KEY), for an install with no Claude login: the
            # login's identity line is left out, as it only applies to the subscription.
            headers = {"x-api-key": token["api_key"], "anthropic-version": "2023-06-01", "content-type": "application/json"}
            send = {**body, "system": [b for b in body["system"] if b.get("text") != LOGIN_PREAMBLE]}
        else:
            headers = {"authorization": f"Bearer {token}", "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json"}
        async with http.stream("POST", CLAUDE_URL, json=send, headers=headers, timeout=httpx.Timeout(30, read=30)) as response:
            if response.status_code == 401 and not attempt:
                await response.aread()
                continue
            if response.status_code != 200:
                await response.aread()
                raise ModelUnavailable(f"Claude HTTP {response.status_code}")
            done = False
            async for event in events(response):
                if event.get("type") == "error":
                    raise ModelUnavailable("Claude stream error")
                if event.get("type") == "message_start":
                    event = {**event, "provider": "anthropic", "model": body["model"]}
                if event.get("type") == "message_stop":
                    done = True
                yield event
            if not done:
                raise ModelUnavailable("Claude stream ended before completion")
            return


async def refresh_codex():
    """Ask the installed Codex login owner to refresh; never implement/store grants here.

    account/read(refreshToken=true) is the installed app-server's managed-auth
    protocol. It does not start a thread, run a tool or request model inference.
    """
    process = None
    try:
        async with asyncio.timeout(30):
            env = {**os.environ, "CODEX_HOME": str(Path(CODEX_CREDS).resolve().parent)}
            process = await asyncio.create_subprocess_exec(
                "codex", "app-server", "--stdio", env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL)

            async def request(number, method, params):
                process.stdin.write((json.dumps({"id": number, "method": method, "params": params}) + "\n").encode())
                await process.stdin.drain()
                while True:
                    line = await process.stdout.readline()
                    if not line:
                        raise ModelUnavailable("Codex login owner stopped before refreshing")
                    result = json.loads(line)
                    if result.get("id") == number:
                        if result.get("error"):
                            raise ModelUnavailable("Codex login owner could not refresh the subscription")
                        return result.get("result") or {}

            await request(1, "initialize", {"clientInfo": {"name": "techteamup_voice", "version": "1.0"}})
            process.stdin.write(b'{"method":"initialized"}\n')
            await process.stdin.drain()
            result = await request(2, "account/read", {"refreshToken": True})
            if not result.get("account"):
                raise ModelUnavailable("Codex subscription sign-in is required")
    except (OSError, ValueError, TimeoutError) as error:
        raise ModelUnavailable("Codex subscription renewal is unavailable") from error
    finally:
        if process and process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=3)
            except TimeoutError:
                process.kill()
                await process.wait()


async def codex_stream(http, body):
    # A rejected access token is renewed by Codex's own managed login, once.
    for attempt in range(2):
        try:
            headers = codex_headers()
        except (OSError, KeyError, ValueError) as e:
            raise ModelUnavailable("Codex subscription login is unavailable") from e
        async with http.stream("POST", CODEX_URL, json=codex_body(body), headers=headers, timeout=httpx.Timeout(30, read=30)) as response:
            if response.status_code == 401 and not attempt:
                await response.aread()
                await refresh_codex()
                continue
            if response.status_code != 200:
                await response.aread()
                raise ModelUnavailable(f"Codex HTTP {response.status_code}")
            yield {"type": "message_start", "message": {"usage": {}}, "provider": "openai-codex", "model": CODEX_MODEL}
            done = False
            async for event in events(response):
                kind = event.get("type")
                if kind in ("error", "response.failed", "response.incomplete"):
                    raise ModelUnavailable(f"Codex {kind}")
                if kind == "response.output_text.delta":
                    yield {"type": "content_block_delta", "delta": {"type": "text_delta", "text": event["delta"]}}
                elif kind == "response.output_item.done" and event.get("item", {}).get("type") == "function_call":
                    item = event["item"]
                    # Emit only a complete function call, never half its arguments.
                    args = item.get("arguments") or "{}"
                    json.loads(args)
                    yield {"type": "content_block_start", "content_block": {"type": "tool_use", "id": item["call_id"], "name": item["name"]}}
                    yield {"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": args}}
                elif kind == "response.completed":
                    result = event.get("response") or {}
                    if result.get("status", "completed") != "completed":
                        raise ModelUnavailable("Codex did not complete the reply")
                    usage = result.get("usage") or {}
                    cached = (usage.get("input_tokens_details") or {}).get("cached_tokens") or 0
                    yield {"type": "message_delta", "usage": {"input_tokens": max(0, (usage.get("input_tokens") or 0) - cached), "cache_read_input_tokens": cached, "output_tokens": usage.get("output_tokens") or 0}}
                    done = True
            if not done:
                raise ModelUnavailable("Codex stream ended before completion")
            yield {"type": "message_stop"}
            return


async def stream_reply(http, body, get_token, log=print):
    started = False
    try:
        async for event in claude_stream(http, body, get_token):
            if event.get("type") in ("content_block_start", "content_block_delta"):
                started = True
            yield event
        return
    except (ModelUnavailable, httpx.TransportError) as error:
        if started:
            raise
        log(f"voice fallback: {error}; using {CODEX_MODEL} via openai-codex")
    # Cancellation propagates: a caller talking over the voice never starts fallback.
    async for event in codex_stream(http, body):
        yield event
