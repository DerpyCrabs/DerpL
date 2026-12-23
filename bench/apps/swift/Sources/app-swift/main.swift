import Events
import FoundationEssentials
import Glibc
import NIOCore
import NIOHTTP1
import NIOPosix

final class ReportHTTPHandler: ChannelInboundHandler {
    typealias InboundIn = HTTPServerRequestPart
    typealias OutboundOut = HTTPServerResponsePart

    private let decoder = JSONDecoder()
    private var requestHead: HTTPRequestHead?
    private var bodyBuffer: ByteBuffer!

    func handlerAdded(context: ChannelHandlerContext) {
        bodyBuffer = context.channel.allocator.buffer(capacity: 4096)
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let part = unwrapInboundIn(data)
        switch part {
        case .head(let head):
            requestHead = head
            bodyBuffer.clear()
        case .body(var chunk):
            bodyBuffer.writeBuffer(&chunk)
        case .end:
            guard let head = requestHead else {
                return
            }
            requestHead = nil
            handleRequest(context: context, head: head)
            bodyBuffer.clear()
        }
    }

    private func handleRequest(context: ChannelHandlerContext, head: HTTPRequestHead) {
        let keepAlive = head.isKeepAlive

        guard head.method == .POST && head.uri == "/report" else {
            let status: HTTPResponseStatus = (head.uri == "/report") ? .methodNotAllowed : .notFound
            sendResponse(context: context, version: head.version, status: status, body: nil, keepAlive: keepAlive)
            return
        }

        let readable = bodyBuffer.readableBytes
        if readable == 0 {
            sendResponse(context: context, version: head.version, status: .badRequest, body: nil, keepAlive: keepAlive)
            return
        }

        let events: [ReportEvent]
        do {
            events = try bodyBuffer.withUnsafeReadableBytes { rawBuf -> [ReportEvent] in
                guard let base = rawBuf.baseAddress else {
                    throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Empty body"))
                }
                let data = Data(
                    bytesNoCopy: UnsafeMutableRawPointer(mutating: base),
                    count: rawBuf.count,
                    deallocator: .none
                )
                return try decoder.decode([ReportEvent].self, from: data)
            }
        } catch {
            sendResponse(context: context, version: head.version, status: .badRequest, body: nil, keepAlive: keepAlive)
            return
        }

        let tsv = renderReport(events)
        var outBuf = context.channel.allocator.buffer(capacity: tsv.utf8.count)
        outBuf.writeString(tsv)
        sendResponse(context: context, version: head.version, status: .ok, body: outBuf, keepAlive: keepAlive)
    }

    private func sendResponse(
        context: ChannelHandlerContext,
        version: HTTPVersion,
        status: HTTPResponseStatus,
        body: ByteBuffer?,
        keepAlive: Bool
    ) {
        var headers = HTTPHeaders()
        headers.add(name: "Content-Length", value: String(body?.readableBytes ?? 0))
        headers.add(name: "Connection", value: keepAlive ? "keep-alive" : "close")

        let head = HTTPResponseHead(version: version, status: status, headers: headers)
        context.write(wrapOutboundOut(.head(head)), promise: nil)
        if let body = body, body.readableBytes > 0 {
            context.write(wrapOutboundOut(.body(.byteBuffer(body))), promise: nil)
        }
        if keepAlive {
            context.writeAndFlush(wrapOutboundOut(.end(nil)), promise: nil)
        } else {
            context.writeAndFlush(wrapOutboundOut(.end(nil))).whenComplete { _ in
                context.close(promise: nil)
            }
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        context.close(promise: nil)
    }
}

func runServe(port: Int) throws {
    let group = MultiThreadedEventLoopGroup(numberOfThreads: 2)
    defer {
        try? group.syncShutdownGracefully()
    }

    let bootstrap = ServerBootstrap(group: group)
        .serverChannelOption(.backlog, value: 256)
        .serverChannelOption(.socketOption(.so_reuseaddr), value: 1)
        .childChannelInitializer { channel in
            channel.pipeline.configureHTTPServerPipeline(withErrorHandling: true).flatMap {
                channel.pipeline.addHandler(ReportHTTPHandler())
            }
        }
        .childChannelOption(.socketOption(.so_reuseaddr), value: 1)
        .childChannelOption(.socket(SocketOptionLevel(IPPROTO_TCP), TCP_NODELAY), value: 1)
        .childChannelOption(.maxMessagesPerRead, value: 16)
        .childChannelOption(.recvAllocator, value: AdaptiveRecvByteBufferAllocator())

    let channel = try bootstrap.bind(host: "127.0.0.1", port: port).wait()
    try channel.closeFuture.wait()
}

let args = CommandLine.arguments
do {
    guard args.count >= 2 else {
        exit(1)
    }
    switch args[1] {
    case "report":
        guard args.count == 4 else { exit(1) }
        try runReport(dir: args[2], outPath: args[3])
    case "sessions":
        guard args.count == 4 else { exit(1) }
        try runSessions(dir: args[2], outPath: args[3])
    case "serve":
        guard args.count == 3, let port = Int(args[2]), port > 0 && port <= 65535 else {
            exit(1)
        }
        try runServe(port: port)
    default:
        exit(1)
    }
} catch {
    exit(1)
}
