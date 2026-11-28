#!/usr/bin/env python3
"""The model front door inside the container: ANTHROPIC_BASE_URL points here.

Routes on the model name in the request. `opencode-go` goes to the OpenCode Go translator (deepseek_proxy.py, unchanged, on
TRANSLATOR_PORT). Every other model goes through the SSH tunnel to the local Anthropic forwarder, so no Claude credential is
on the VM. Bytes are relayed as they arrive, so streaming and error bodies reach Claude Code exactly as sent.
Standard library only; loopback only; never logs a body or a token.
"""
import json
import os
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("CGCP_PROXY_PORT", "18099"))
TRANSLATOR = "http://127.0.0.1:" + os.environ.get("TRANSLATOR_PORT", "18098")
FORWARD = os.environ.get("ANTHROPIC_FORWARD", "http://127.0.0.1:18097")
FORWARD_TOKEN_FILE = os.environ.get("FORWARD_TOKEN_FILE", "/run/secrets/forward_token")
ALIASES = {"haiku": "claude-haiku-5-5", "sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}
PASS_HEADERS = ("anthropic-version", "anthropic-beta", "accept", "content-type")


def is_opencode(model):
    return str(model or "").startswith("opencode")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def fail(self, code, kind, message):
        raw = json.dumps({"type": "error", "error": {"type": kind, "message": message}}).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def relay(self, url, data, headers, method):
        try:
            upstream = urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=headers), timeout=3600)
        except urllib.error.HTTPError as e:
            upstream = e
        except OSError as e:
            return self.fail(502, "api_error", f"the model route is unavailable: {e}")
        self.send_response(upstream.status if hasattr(upstream, "status") else upstream.code)
        self.send_header("content-type", upstream.headers.get("content-type", "application/json"))
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        while True:
            chunk = upstream.read1(65536) if hasattr(upstream, "read1") else upstream.read(65536)
            if not chunk:
                break
            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")

    def route(self, method):
        length = int(self.headers.get("content-length") or 0)
        data = self.rfile.read(length) if length else None
        model = None
        if data:
            try:
                req = json.loads(data)
                model = req.get("model")
            except ValueError:
                return self.fail(400, "invalid_request_error", "the body is not JSON")
        headers = {k: self.headers[k] for k in PASS_HEADERS if self.headers.get(k)}
        if is_opencode(model):
            return self.relay(TRANSLATOR + self.path, data, headers, method)
        if model in ALIASES:
            req["model"] = ALIASES[model]
            data = json.dumps(req).encode()
        try:
            with open(FORWARD_TOKEN_FILE) as f:
                headers["x-cs-forward-token"] = f.read().strip()
        except OSError:
            return self.fail(502, "api_error", "the forward token is not mounted in the container")
        return self.relay(FORWARD + self.path, data, headers, method)

    def do_POST(self):
        self.route("POST")

    def do_GET(self):
        self.route("GET")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
