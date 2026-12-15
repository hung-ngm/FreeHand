"""Scripted stand-ins for the Anthropic Messages API and an OpenAI-compatible Chat Completions service."""
from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fakes import SERVER_POLL_INTERVAL, send_json


def _sse(handler, events, content_type="text/event-stream"):
    handler.send_response(200)
    handler.send_header("Content-Type", content_type)
    handler.end_headers()
    for name, payload in events:
        line = f"event: {name}\n" if name else ""
        handler.wfile.write(f"{line}data: {payload if isinstance(payload, str) else json.dumps(payload)}\n\n".encode())
    handler.wfile.flush()


class _Server:
    def __init__(self, respond):
        self.requests: list[dict] = []
        self.raw_bodies: list[bytes] = []
        self.headers: list[dict] = []
        self.paths: list[str] = []
        srv = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                srv.raw_bodies.append(raw)
                body = json.loads(raw)
                srv.requests.append(body)
                srv.headers.append({k.lower(): v for k, v in self.headers.items()})
                srv.paths.append(self.path)
                respond(self, len(srv.requests) - 1, body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": SERVER_POLL_INTERVAL},
                         daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def thinking(text, signature):
    return {"type": "thinking", "thinking": text, "signature": signature}


def text(t):
    return {"type": "text", "text": t}


def tool_use(name, n, **inp):
    return {"type": "tool_use", "id": f"toolu_{name}_{n}", "name": name, "input": inp}


class FakeAnthropic(_Server):
    """Each script entry is a list of content blocks, (blocks, stop_reason[, stop_details]), ("error", status, payload),
    ("cut", blocks) for a stream that ends cleanly but early (no signatures, no message_delta or message_stop, as a
    dropped upstream behind a proxy looks), or a callable taking the request body and returning one of those. Streams the Messages API events the SDK accumulates."""

    def __init__(self, script, usage=None):
        self.script = list(script)
        self.usage = usage or {"input_tokens": 100, "cache_creation_input_tokens": 50, "cache_read_input_tokens": 850}

        def respond(handler, k, body):
            entry = self.script[k] if k < len(self.script) else [text("script exhausted")]
            if callable(entry):
                entry = entry(body)
            if isinstance(entry, tuple) and entry and entry[0] == "error":
                send_json(handler, entry[1], entry[2])
                return
            if isinstance(entry, tuple) and entry and entry[0] == "cut":
                _sse(handler, [e for e in self.events(entry[1], "end_turn", body.get("model"))
                               if e[0] not in ("message_delta", "message_stop")
                               and (e[1].get("delta") or {}).get("type") != "signature_delta"])
                return
            blocks, stop, details = (tuple(entry) + (None,))[:3] if isinstance(entry, tuple) else (entry, None, None)
            stop = stop or ("tool_use" if any(b["type"] == "tool_use" for b in blocks) else "end_turn")
            _sse(handler, self.events(blocks, stop, body.get("model"), details))

        super().__init__(respond)

    def events(self, blocks, stop, model, details=None):
        yield "message_start", {"type": "message_start", "message": {
            "id": "msg_1", "type": "message", "role": "assistant", "model": model, "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {**self.usage, "output_tokens": 1}}}
        for i, b in enumerate(blocks):
            if b["type"] == "text":
                yield "content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}
                yield "content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": b["text"]}}
            elif b["type"] == "thinking":
                yield "content_block_start", {"type": "content_block_start", "index": i,
                                              "content_block": {"type": "thinking", "thinking": "", "signature": ""}}
                yield "content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "thinking_delta", "thinking": b["thinking"]}}
                yield "content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "signature_delta", "signature": b["signature"]}}
            elif b["type"] == "tool_use":
                yield "content_block_start", {"type": "content_block_start", "index": i,
                                              "content_block": {"type": "tool_use", "id": b["id"], "name": b["name"], "input": {}}}
                raw = json.dumps(b["input"])
                for piece in (raw[: len(raw) // 2], raw[len(raw) // 2:]):
                    yield "content_block_delta", {"type": "content_block_delta", "index": i,
                                                  "delta": {"type": "input_json_delta", "partial_json": piece}}
            yield "content_block_stop", {"type": "content_block_stop", "index": i}
        yield "message_delta", {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None,
                                                                   **({"stop_details": details} if details else {})},
                                "usage": {"output_tokens": 40}}
        yield "message_stop", {"type": "message_stop"}


KEEPALIVE_INTERVAL_S = 0.02
KEEPALIVE_GIVES_UP_S = 8


def _keepalives(handler, head, beat):
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    end = time.monotonic() + KEEPALIVE_GIVES_UP_S
    try:
        handler.wfile.write(head.encode())
        while time.monotonic() < end:
            handler.wfile.write(beat.encode())
            handler.wfile.flush()
            time.sleep(KEEPALIVE_INTERVAL_S)
        error = {"error": {"message": "the client waited out the keep-alives", "code": "keepalives_ended"}}
        handler.wfile.write(f"data: {json.dumps(error)}\n\n".encode())
        handler.wfile.flush()
    except OSError:
        pass


class FakeChat(_Server):
    """Each script entry is a dict {"content": str, "tool_calls": [(name, args[, extra])], "reasoning": str,
    "reasoning_details": list}, ("error", status, payload[, headers]), ("json", entry), ("raw", status, content_type,
    text) for a body sent as it is, ("drop",) to close the connection without an answer, ("keepalives", head, beat)
    for a stream that sends only keep-alives after its head, or a callable taking the request body."""

    def __init__(self, script, usage=None):
        self.script = list(script)

        def respond(handler, k, body):
            entry = self.script[k] if k < len(self.script) else {"content": "script exhausted"}
            if callable(entry):
                entry = entry(body)
            if isinstance(entry, tuple) and entry and entry[0] == "error":
                send_json(handler, entry[1], entry[2], entry[3] if len(entry) > 3 else None)
                return
            if isinstance(entry, tuple) and entry and entry[0] == "drop":
                handler.close_connection = True
                return
            if isinstance(entry, tuple) and entry and entry[0] == "keepalives":
                _keepalives(handler, entry[1], entry[2])
                return
            if isinstance(entry, tuple) and entry and entry[0] == "raw":
                data = entry[3].encode()
                handler.send_response(entry[1])
                handler.send_header("Content-Type", entry[2])
                handler.send_header("Content-Length", str(len(data)))
                handler.end_headers()
                handler.wfile.write(data)
                return
            u = dict(usage) if usage is not None else {
                "prompt_tokens": 1000 + k, "completion_tokens": 30,
                "prompt_tokens_details": {"cached_tokens": 800}, "completion_tokens_details": {"reasoning_tokens": 5},
            }
            if isinstance(entry, tuple) and entry[0] == "json":
                e = entry[1]
                msg = {"role": "assistant", "content": e.get("content")}
                if e.get("tool_calls"):
                    msg["tool_calls"] = [{"id": f"call_{k}_{n}", "type": "function",
                                          "function": {"name": t[0], "arguments": json.dumps(t[1])},
                                          **(t[2] if len(t) > 2 else {})}
                                         for n, t in enumerate(e["tool_calls"])]
                send_json(handler, 200, {"model": body["model"], "usage": u, "choices": [
                    {"index": 0, "message": msg, "finish_reason": "tool_calls" if e.get("tool_calls") else "stop"}]})
                return
            chunks = []
            if entry.get("reasoning"):
                chunks.append({"choices": [{"index": 0, "delta": {"reasoning_content": entry["reasoning"]}}]})
            if entry.get("reasoning_details"):
                chunks.append({"choices": [{"index": 0, "delta": {"reasoning_details": entry["reasoning_details"]}}]})
            if entry.get("content"):
                chunks.append({"choices": [{"index": 0, "delta": {"role": "assistant", "content": entry["content"]}}]})
            for n, t in enumerate(entry.get("tool_calls") or []):
                name, args = t[0], t[1]
                extra = t[2] if len(t) > 2 else {}
                raw = json.dumps(args)
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [
                    {"index": n, "id": f"call_{k}_{n}", "type": "function",
                     "function": {"name": name, "arguments": raw[:5]}, **extra}]}}]})
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [
                    {"index": n, "function": {"arguments": raw[5:]}}]}}]})
            chunks.append({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if entry.get("tool_calls") else "stop"}]})
            chunks.append({"choices": [], "usage": u, "model": body["model"]})
            _sse(handler, [(None, c) for c in chunks] + [(None, "[DONE]")])

        super().__init__(respond)
