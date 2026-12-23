import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface EventRecord {
  tenant: string;
  user: string;
  status: number;
  bytes: number;
  ms: number;
  tags: string[];
  path: string;
}

class TenantStats {
  count: number;
  errors: number;
  bytes: number;
  maxMs: number;

  constructor(errors: number, bytes: number, ms: number) {
    this.count = 1;
    this.errors = errors;
    this.bytes = bytes;
    this.maxMs = ms;
  }
}

class Session {
  tenant: string;
  path: string;
  ms: number;
  bytes: number;

  constructor(tenant: string, path: string, ms: number, bytes: number) {
    this.tenant = tenant;
    this.path = path;
    this.ms = ms;
    this.bytes = bytes;
  }
}

function listJsonFilesSorted(dir: string): string[] {
  const names = readdirSync(dir);
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return names;
}

function parseEventsArray(raw: string): EventRecord[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Expected JSON array");
  }
  return parsed as EventRecord[];
}

function accumulateReport(events: EventRecord[], map: Map<string, TenantStats>): void {
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const tenant = String(ev.tenant);
    const err = Number(ev.status) >= 500 ? 1 : 0;
    const bytes = Number(ev.bytes);
    const ms = Number(ev.ms);
    const existing = map.get(tenant);
    if (existing !== undefined) {
      existing.count += 1;
      existing.errors += err;
      existing.bytes += bytes;
      if (ms > existing.maxMs) {
        existing.maxMs = ms;
      }
    } else {
      map.set(tenant, new TenantStats(err, bytes, ms));
    }
  }
}

function formatReportTsv(map: Map<string, TenantStats>): string {
  let out = "";
  map.forEach((stats, tenant) => {
    out += `${tenant}\t${stats.count}\t${stats.errors}\t${stats.bytes}\t${stats.maxMs}\n`;
  });
  return out;
}

function runReport(dir: string, outPath: string): void {
  const files = listJsonFilesSorted(dir);
  const map = new Map<string, TenantStats>();
  for (let i = 0; i < files.length; i++) {
    const raw = readFileSync(join(dir, files[i]!), "utf8");
    const events = parseEventsArray(raw);
    accumulateReport(events, map);
  }
  writeFileSync(outPath, formatReportTsv(map));
}

function runSessions(dir: string, outPath: string): void {
  const files = listJsonFilesSorted(dir);
  const map = new Map<string, Session>();
  for (let i = 0; i < files.length; i++) {
    const raw = readFileSync(join(dir, files[i]!), "utf8");
    const events = parseEventsArray(raw);
    for (let j = 0; j < events.length; j++) {
      const ev = events[j]!;
      const user = String(ev.user);
      if (Number(ev.status) === 403) {
        map.delete(user);
      } else {
        const tenant = String(ev.tenant);
        const path = String(ev.path);
        const ms = Number(ev.ms);
        const bytes = Number(ev.bytes);
        const existing = map.get(user);
        if (existing !== undefined) {
          existing.tenant = tenant;
          existing.path = path;
          existing.ms = ms;
          existing.bytes = bytes;
        } else {
          map.set(user, new Session(tenant, path, ms, bytes));
        }
      }
    }
  }

  let out = "";
  map.forEach((s, user) => {
    out += `${user}\t${s.tenant}\t${s.path}\t${s.ms}\t${s.bytes}\n`;
  });
  writeFileSync(outPath, out);
}

function runServe(portStr: string): void {
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.exit(1);
  }

  Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    routes: {
      "/report": {
        async POST(req: Request): Promise<Response> {
          let parsed: unknown;
          try {
            parsed = JSON.parse(await req.text());
          } catch {
            return new Response("Bad Request\n", { status: 400 });
          }
          if (!Array.isArray(parsed)) {
            return new Response("Bad Request\n", { status: 400 });
          }
          const map = new Map<string, TenantStats>();
          accumulateReport(parsed as EventRecord[], map);
          return new Response(formatReportTsv(map));
        },
      },
    },
    fetch(): Response {
      return new Response("Not Found\n", { status: 404 });
    },
  });
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    process.exit(1);
  }
  const mode = args[0];
  if (mode === "report") {
    if (args.length !== 3) {
      process.exit(1);
    }
    runReport(args[1]!, args[2]!);
  } else if (mode === "sessions") {
    if (args.length !== 3) {
      process.exit(1);
    }
    runSessions(args[1]!, args[2]!);
  } else if (mode === "serve") {
    if (args.length !== 2) {
      process.exit(1);
    }
    runServe(args[1]!);
  } else {
    process.exit(1);
  }
}

try {
  main();
} catch {
  process.exit(1);
}
