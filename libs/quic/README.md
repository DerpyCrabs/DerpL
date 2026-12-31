# QUIC and WebTransport

The Linux LP64 package links libngtcp2.so.16, libngtcp2_crypto_gnutls.so.8,
libgnutls.so.30 and libnghttp3.so.9. The transport uses the V1 layouts of
the versioned ngtcp2 APIs. The HTTP/3 layer uses nghttp3 for QPACK decoding.

## Connection contract

`quic.Client.connect` takes a resolved SocketAddr, an ASCII reference name,
one ALPN identifier, an optional extra CA file (empty for system roots),
an absolute monotonic deadline, a Cancellation and two incoming stream hints
(`Option[u16]`, unidirectional first, then bidirectional). The caller must enforce
its network policy on that exact endpoint before connecting. The client uses
`UdpSocket.connect_peer` to select the local route and restrict received
packets to that peer. The socket operation alone does not establish trust.
TLS 1.3 chain verification, matching subjectAltName and ALPN are mandatory.
DNS names use SNI. IP literals require a matching IP SAN. Early data,
migration, proxy tunnelling and connection sharing are disabled or unsupported.

The owner drives I/O and retransmission timers synchronously. A read waits
for a batch and replaces the caller's byte buffer and range descriptors.
Ranges with no stream ID carry DATAGRAM payloads. A reset reports the wire
error code. Native send buffers are released after acknowledgement or
stream shutdown. Dispose the client on failure and at the end of use. Do not block a
browser event loop on this API.

Drain `Client.take_send_progress()` to `None` after operations that drive I/O,
including idle reads and failed writes, and before disposal. Each snapshot
has a stream ID, absolute stream bytes sent once and the contiguous prefix
acknowledged by the peer. Both counts include framing. Updates may coalesce.
`finalized` marks the last retained snapshot for a retired stream. A local
FIN can still be followed by acknowledgements. Reset releases storage
without crediting unacknowledged bytes.

## Session contract

`quic.webtransport.Session.connect` takes the approved peer and host,
serialized path with query, serialized initiating origin, additional CRLF-delimited
lowercase request fields (empty for none), CA file, deadline, cancellation
and the same two incoming stream hints as `Client.connect`. It creates a
dedicated [draft-07 session](https://www.ietf.org/archive/id/draft-ietf-webtrans-http3-07.html#section-3).
The caller owns URL parsing, origin policy and serialization. Only a
successful extended CONNECT returns a session. A non-2xx final status yields
`QuicError.Rejected` without following redirects.

`response_headers` borrows the final response fields as CRLF-delimited lines
without pseudo-headers. The caller must filter fields before exposing them.
On a receive deadline `Client.read` and `Session.next` return `QuicError.Idle`.
`Session.next_with_close_deadline` takes a separate absolute deadline for
the FIN reply and stream cleanup when polling with a short receive deadline.
The session can then send, close or read again. Cancellation remains terminal.

`can_open_stream(bidi)` reports current peer stream credit without reserving an ID.
`open` returns the QUIC stream ID. Pass it to `write` for subsequent chunks.
`send_datagram` sends one unreliable message. `next` replaces its output
buffer with a stream chunk, a datagram or the peer's UTF-8 close reason.
Stream chunks carry the stream ID and FIN. Reset reports the optional mapped
WebTransport application code. Draining is advisory. Local `close` sends a
close capsule and FIN, then aborts remaining data streams. A successful send
does not guarantee peer receipt. The Closed and Failed states are terminal.
Dispose the session in either state to release its connection.

Drain `Session.take_send_progress()` as for the client. It reports absolute
`written`, `sent` and `acknowledged` payload bytes by stream ID. Successful
writes count in full and interrupted writes count the submitted prefix.
HTTP/3 stream headers, control traffic, DATAGRAMs and FIN contribute no
payload bytes. A reply on a peer-initiated bidirectional stream starts at
offset zero. An ACK alone does not end a blocking read, so use a bounded
read deadline to observe progress during quiet periods.

Each incoming stream limit starts at 16 with `None`. A hint raises that
initial limit to at least the requested count, with three additional
unidirectional slots for HTTP/3 control and QPACK. The session stores
prefixes as streams arrive. Initial receive credit is 64 KiB per stream
and 1 MiB total. The connection retains up to 4096 stream writes and
1 MiB of outgoing stream bytes including framing. HTTP/3 uses a zero-capacity
dynamic table. `Session.max_datagram_size()` reports the application payload
limit after QUIC framing and the HTTP/3 stream ID, capped at 1099 bytes.
It returns `None` if even an empty application datagram cannot fit.

## Verification

Run from the DerpL root with the usual external build and temporary directories.

```sh
bin/derp test libs/quic
bin/derp test tests/pass/datagram.derp
bin/derp build libs/quic/interop.derp -o "$TMPDIR/interop"
"$TMPDIR/interop" "$WPT_ROOT/tools/certs/cacert.pem"
```

The last command needs the upstream WPT WebTransportH3Server on loopback UDP
11000, serving the WPT root with its web-platform.test certificate. Use an
isolated network namespace and a system store without the WPT CA. The test
adds that CA per connection and also checks rejection without it. This is a
native interoperability test, separate from a browser wptrunner result.
