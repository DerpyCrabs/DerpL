# `http_client`

HTTP/1.1, HTTP/2, WebSocket, multipart, decompression, retry, and RFC 6265bis cookie storage.

`HttpPool` negotiates `h2` and `http/1.1` over verified TLS using
[ALPN](https://www.rfc-editor.org/rfc/rfc9113#section-3.2). The native
HTTP/2 transport uses `libnghttp2.so.14` for HPACK, framing and flow
control, with one active request per connection. For HTTPS GET requests
without a body, read through the end of the stream and call
`HttpPool.recycle` to allow a subsequent request to use the same session.
The pool discards sessions with an incomplete response, pending writes
or a GOAWAY frame. `StreamingResponse.is_http2()` identifies the transport.
The reason phrase is empty and the reader
requires END_STREAM for completion. Reading chunks can allocate.
When switching from `try_chunk()` to `read_chunk()`, the reader sends
pending flow control updates before waiting for more response data.
Set `Request.require_http2` to reject a non-h2 connection before sending
any origin request bytes, for instance for a non-replayable browser upload.
Cleartext HTTP, arbitrary protocol upgrades and local queues use HTTP/1.1.
`StreamClient` and `MultiDriver` use libcurl multi.

With `Request.browser_headers`, native HTTP/1.1 requests advertise
[persistent connections](https://www.rfc-editor.org/rfc/rfc9112#section-9.3)
using `Connection: keep-alive`. The transport owns this header. Callers
cannot override it. Upgrades use `Connection: Upgrade` and the HTTP/2
encoder omits connection-specific fields.

For native HTTP and upgrades, `Request.accept_peer` checks the connected IP
before TLS or HTTP. It requires a fresh direct TCP connection and applies in
addition to `expected_ip`. Proxies, local queues and the curl-backed
`StreamClient` reject this option.

In browser mode, HTTP/1 responses can carry the same decimal Content-Length
in a comma-separated list or in repeated fields. After trimming spaces and
tabs the digits must match exactly. The decoder preserves the original
headers and enforces the single length. Use `std.protocol.http1.browser_content_length`
on a combined value. See [Fetch length extraction](https://fetch.spec.whatwg.org/#concept-header-extract-content-length)
and [HTTP/1.1 message body length](https://www.rfc-editor.org/rfc/rfc9112#section-6.3).

## Native WebSocket client

`HttpPool.open_websocket` takes a GET request with a `ws://` or `wss://` URL.
On HTTP/2 it waits for ENABLE_CONNECT_PROTOCOL and sends
[extended CONNECT](https://www.rfc-editor.org/rfc/rfc8441#section-5).
If the initial SETTINGS omit support, the client opens a fresh HTTP/1.1
connection before sending the handshake.
Set `Request.websocket_protocols` to distinct HTTP tokens in preference order
(for example `"chat, chat.v2"`). The default empty string omits the offer.
The [WHATWG opening handshake](https://websockets.spec.whatwg.org/#opening-handshake)
requires exactly one case-sensitive match when protocols were offered.
The client rejects unsolicited selections and all extensions. With
`use_env_proxy`, WS uses an absolute HTTP target and WSS uses CONNECT before TLS.

`protocol()` borrows the selection or an empty string. `headers()` borrows the
handshake fields in `StreamingResponse.headers()` format, including separate Set-Cookie
rows. The message limit applies across fragments. Ping and Pong can interrupt
a fragmented message. The client allocates receive storage as bytes arrive.

For an [empty Close](https://www.rfc-editor.org/rfc/rfc6455#section-5.5.1),
call `send_close(0u16, "", stop, deadline)`. On `WebSocketMessage.Close(code)`,
`payload()` borrows only the UTF-8 reason. An absent status is reported as
1005, which cannot be sent on the wire.

## CookieJar & Public Suffix List

- [cookie.derp](cookie.derp) implements `CookieJar`, `Cookie`, `CookieContext`, `SameSite`, and `parse_cookie_date` per [RFC 6265bis](https://httpwg.org/http-extensions/draft-ietf-httpbis-rfc6265bis.html):
  - `CookieJar.store_from(inout self, field: Slice[u8], context: CookieContext) -> Result[bool, HttpClientErr] can(Alloc)`
  - `CookieJar.visit_stored(now, remove)` visits live records across domains for privileged store management. Return true to delete the current record. Never use this for request or document access.
  - `CookieJar.cookies_for(self, context: CookieContext) -> Result[StrBuf, HttpClientErr] can(Alloc)`
  - Enforces host-only vs `Domain` matching, default-path, `Max-Age`/`Expires` (400-day cap), `Secure`, `HttpOnly`, `SameSite` (`Strict`/`Lax`/`None`, default `Lax`), cookie prefixes (`__Secure-`, `__Host-`, `__Http-`, `__Host-Http-`), path/creation-order sorting, and per-domain/global eviction limits.
- [public_suffix.derp](public_suffix.derp) implements zero-allocation `public_suffix`, `is_public_suffix`, `registrable_domain`, `is_ip_literal`, and `same_site_hosts` over [public_suffix_data.derp](public_suffix_data.derp).
- Regenerate `public_suffix_data.derp` offline from a downloaded `public_suffix_list.dat` (pinned SHA-256 verified):
  ```sh
  python3 tools/public_suffix.py /path/to/public_suffix_list.dat
  ```
