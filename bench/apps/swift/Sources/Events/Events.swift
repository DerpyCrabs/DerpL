import FoundationEssentials

package struct ReportEvent: Decodable {
    let tenant: String
    let status: UInt64
    let bytes: UInt64
    let ms: UInt64
}

struct SessionEvent: Decodable {
    let tenant: String
    let user: String
    let status: UInt64
    let bytes: UInt64
    let ms: UInt64
    let path: String
}

struct TenantAgg {
    var count: UInt64 = 0
    var errors: UInt64 = 0
    var bytes: UInt64 = 0
    var maxMs: UInt64 = 0

    @inline(__always)
    mutating func add(status: UInt64, bytes: UInt64, ms: UInt64) {
        count &+= 1
        if status >= 500 {
            errors &+= 1
        }
        self.bytes &+= bytes
        if ms > maxMs {
            maxMs = ms
        }
    }
}

struct Session {
    let tenant: String
    let path: String
    let ms: UInt64
    let bytes: UInt64
}

func listSortedJSONFiles(in dir: String) throws -> [String] {
    var files = try FileManager.default.contentsOfDirectory(atPath: dir)
    files.sort { $0.utf8.lexicographicallyPrecedes($1.utf8) }
    return files
}

func joinPath(_ dir: String, _ name: String) -> String {
    if dir.hasSuffix("/") {
        return dir + name
    }
    return dir + "/" + name
}

func formatReportTSV(_ tenants: [String: TenantAgg]) -> String {
    var out = String()
    out.reserveCapacity(tenants.count * 48)
    for (tenant, agg) in tenants {
        out.append(tenant)
        out.append("\t")
        out.append(String(agg.count))
        out.append("\t")
        out.append(String(agg.errors))
        out.append("\t")
        out.append(String(agg.bytes))
        out.append("\t")
        out.append(String(agg.maxMs))
        out.append("\n")
    }
    return out
}

package func runReport(dir: String, outPath: String) throws {
    let files = try listSortedJSONFiles(in: dir)
    let decoder = JSONDecoder()
    var tenants: [String: TenantAgg] = [:]

    for name in files {
        let data = try Data(contentsOf: URL(fileURLWithPath: joinPath(dir, name)))
        let events = try decoder.decode([ReportEvent].self, from: data)
        for ev in events {
            tenants[ev.tenant, default: TenantAgg()].add(
                status: ev.status,
                bytes: ev.bytes,
                ms: ev.ms
            )
        }
    }

    let tsv = formatReportTSV(tenants)
    try Data(tsv.utf8).write(to: URL(fileURLWithPath: outPath))
}

package func runSessions(dir: String, outPath: String) throws {
    let files = try listSortedJSONFiles(in: dir)
    let decoder = JSONDecoder()
    var sessions: [String: Session] = [:]

    for name in files {
        let data = try Data(contentsOf: URL(fileURLWithPath: joinPath(dir, name)))
        let events = try decoder.decode([SessionEvent].self, from: data)
        for ev in events {
            if ev.status == 403 {
                sessions.removeValue(forKey: ev.user)
            } else {
                sessions[ev.user] = Session(
                    tenant: ev.tenant,
                    path: ev.path,
                    ms: ev.ms,
                    bytes: ev.bytes
                )
            }
        }
    }

    var out = String()
    out.reserveCapacity(sessions.count * 64)
    for (user, s) in sessions {
        out.append(user)
        out.append("\t")
        out.append(s.tenant)
        out.append("\t")
        out.append(s.path)
        out.append("\t")
        out.append(String(s.ms))
        out.append("\t")
        out.append(String(s.bytes))
        out.append("\n")
    }
    try Data(out.utf8).write(to: URL(fileURLWithPath: outPath))
}

package func renderReport(_ events: [ReportEvent]) -> String {
    var tenants: [String: TenantAgg] = [:]
    tenants.reserveCapacity(min(events.count, 64))
    for ev in events {
        tenants[ev.tenant, default: TenantAgg()].add(
            status: ev.status,
            bytes: ev.bytes,
            ms: ev.ms
        )
    }
    return formatReportTSV(tenants)
}
