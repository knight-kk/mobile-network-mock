"""mitmproxy addon: ask the Node control plane what to do with each request.

The plane speaks the same decisions as the web `browser.route` handler:
fulfill, continue, or abort. Fallback stays on the Node side, so this addon
only ever sees the decision that won.
"""

from __future__ import annotations

import asyncio
import base64
import json
import urllib.error
import urllib.request

from mitmproxy import ctx, http

# A stuck handler must not pin the device forever. The test's own timeout
# still fails the attempt; this only frees the intercepted connection.
_TIMEOUT_SECONDS = 60
_BODY_LIMIT = 8 * 1024 * 1024


class E2EAndroidMock:
    def load(self, loader) -> None:
        loader.add_option(
            name="control_url",
            typespec=str,
            default="http://127.0.0.1:1",
            help="Base URL of the e2e Android mock control plane",
        )

    async def request(self, flow: http.HTTPFlow) -> None:
        payload = {
            # Stable per flow, so the Node side can pair an intercepted request
            # with the response the proxy later observes.
            "flow_id": str(flow.id),
            "url": flow.request.url,
            "method": flow.request.method,
            "headers": _headers(flow.request.headers),
            "body": _encode(flow.request.content),
        }
        try:
            decision = await asyncio.to_thread(_post, ctx.options.control_url + "/intercept", payload)
        except Exception as error:
            ctx.log.error(f"e2e android mock control plane failed: {error}")
            flow.kill()
            return
        _apply(flow, decision)

    async def response(self, flow: http.HTTPFlow) -> None:
        if flow.metadata.get("e2e_fulfilled") or flow.response is None:
            return
        payload = {
            "flow_id": str(flow.id),
            "url": flow.request.url,
            "status": flow.response.status_code,
            "headers": _headers(flow.response.headers),
            "body": _encode(flow.response.content) or "",
        }
        try:
            await asyncio.to_thread(_post, ctx.options.control_url + "/response", payload)
        except Exception as error:
            ctx.log.warn(f"e2e android mock could not record a response: {error}")

    async def tls_failed_client(self, data) -> None:
        """The device refused our certificate. Reported so tests can guide the user."""
        conn = getattr(data, "conn", None)
        host = getattr(conn, "sni", None)
        if not host:
            address = getattr(conn, "address", None) or [None]
            host = address[0]
        payload = {"host": host or "unknown"}
        try:
            await asyncio.to_thread(_post, ctx.options.control_url + "/tls-failed", payload)
        except Exception as error:
            # Diagnostics only; a lost report must not break the proxy.
            ctx.log.debug(f"e2e android mock could not report a TLS failure: {error}")


def _apply(flow: http.HTTPFlow, decision: dict) -> None:
    action = decision.get("action")
    if action == "continue":
        if "url" in decision:
            flow.request.url = decision["url"]
        if "method" in decision:
            flow.request.method = decision["method"]
        if "headers" in decision:
            flow.request.headers.clear()
            for name, value in decision["headers"].items():
                flow.request.headers[name] = value
        if "body" in decision:
            flow.request.content = base64.b64decode(decision["body"])
        return
    if action == "abort":
        flow.kill()
        return
    if action != "fulfill":
        ctx.log.error(f"e2e android mock ignored an unknown decision: {action!r}")
        flow.kill()
        return
    raw = base64.b64decode(decision.get("body") or "")
    headers = {str(name): str(value) for name, value in (decision.get("headers") or {}).items()}
    flow.response = http.Response.make(int(decision.get("status") or 200), raw, headers)
    flow.metadata["e2e_fulfilled"] = True


def _headers(headers) -> dict:
    merged: dict[str, str] = {}
    for name, value in headers.items(multi=True):
        key = name.lower()
        merged[key] = value if key not in merged else merged[key] + ", " + value
    return merged


def _encode(content: bytes | None) -> str | None:
    if not content:
        return None
    if len(content) > _BODY_LIMIT:
        return None
    return base64.b64encode(content).decode("ascii")


def _post(url: str, payload: dict) -> dict:
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=_TIMEOUT_SECONDS) as response:
            if response.status == 204:
                return {}
            raw = response.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")
        raise RuntimeError(f"control plane returned {error.code}: {detail}") from error
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise RuntimeError("control plane returned a non-object decision")
    return parsed


addons = [E2EAndroidMock()]
