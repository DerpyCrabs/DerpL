import Events
import NIOPosix
import Vapor

func serve(_ port: Int, on group: MultiThreadedEventLoopGroup) async throws {
    // The benchmark CLI has already consumed the port argument.
    let env = Environment(name: "production", arguments: [CommandLine.arguments[0], "serve"])
    let app = try await Application.make(env, .shared(group))
    app.logger.logLevel = .error
    app.http.server.configuration.hostname = "127.0.0.1"
    app.http.server.configuration.port = port
    app.routes.defaultMaxBodySize = "64kb"
    app.post("report") { req -> Response in
        do {
            let events = try req.content.decode([ReportEvent].self)
            return Response(status: .ok, body: .init(string: renderReport(events)))
        } catch {
            return Response(status: .badRequest)
        }
    }
    do {
        try await app.execute()
    } catch {
        try? await app.asyncShutdown()
        throw error
    }
    try await app.asyncShutdown()
}

let args = CommandLine.arguments
do {
    switch (args.count, args.dropFirst().first) {
    case (4, "report"):
        try runReport(dir: args[2], outPath: args[3])
    case (4, "sessions"):
        try runSessions(dir: args[2], outPath: args[3])
    case (3, "serve"):
        guard let port = Int(args[2]), (1...65535).contains(port) else { exit(1) }
        let group = MultiThreadedEventLoopGroup(numberOfThreads: 2)
        do {
            try await serve(port, on: group)
        } catch {
            try? await group.shutdownGracefully()
            throw error
        }
        try await group.shutdownGracefully()
    default:
        exit(1)
    }
} catch {
    print(error)
    exit(1)
}
