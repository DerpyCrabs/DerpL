// From the repository root, run bun bench/persistent_queue/run.ts.
// Compare the queue API against direct prepared statements with bun:sqlite.
import { Database } from "bun:sqlite"
import { cpus } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import { $ } from "bun"

const jobs = 2048
const source = await Bun.file("libs/persistence/persistence.derp").text()
const literals = [...source.matchAll(/^(?!\s*Dialect\.Postgres\b)[^"\n]*"([^"\n]+)"/gm)].map(m => m[1])
function sql(prefix: string) {
  const match = literals.filter(s => s.startsWith(prefix) && !s.includes("DO UPDATE"))
  if (match.length !== 1) throw new Error("Cannot identify SQL for " + prefix)
  return match[0]
}

function reference(path: string) {
  const db = new Database(path)
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL")
  db.exec(sql("CREATE TABLE IF NOT EXISTS derp_jobs(seq INTEGER"))
  db.exec(sql("CREATE INDEX IF NOT EXISTS derp_jobs_ready"))
  db.exec(sql("CREATE INDEX IF NOT EXISTS derp_jobs_exhausted"))
  db.exec(sql("CREATE INDEX IF NOT EXISTS derp_jobs_retention"))
  const insert = db.prepare(sql("INSERT INTO derp_jobs"))
  const expire = db.prepare(sql("UPDATE derp_jobs SET state=3,lease=NULL,visible_ms="))
  const claim = db.prepare(sql("UPDATE derp_jobs SET state=1, attempts=attempts+1, lease=hex"))
  const ack = db.prepare(sql("UPDATE derp_jobs SET visible_ms=$1,lease=NULL,state=2"))
  const samples: number[][] = []
  for (let i = 0; i < 7; i++) {
    for (const limit of [1, 32]) {
      const start = Bun.nanoseconds()
      db.exec("BEGIN IMMEDIATE")
      for (let n = 0; n < jobs; n++) {
        const payload = JSON.stringify({ document_id: n })
        if (insert.run("index", String(n), payload, 0, 3).changes !== 1) throw new Error("insert")
      }
      db.exec("COMMIT")
      const published = Bun.nanoseconds()
      let sum = 0
      for (let n = 0; n < jobs / limit; n++) {
        db.exec("BEGIN IMMEDIATE")
        expire.run({ $1: "index", $2: 1 })
        const rows = claim.all(10001, "index", 1, limit) as {seq: number, lease: string, payload: string}[]
        db.exec("COMMIT")
        if (rows.length !== limit) throw new Error("claim")
        for (const row of rows) {
          sum += JSON.parse(row.payload).document_id
          if (ack.run(2, row.seq, row.lease).changes !== 1) throw new Error("ack")
        }
      }
      const end = Bun.nanoseconds()
      if (sum !== jobs * (jobs - 1) / 2 || db.run("DELETE FROM derp_jobs WHERE state=2").changes !== jobs)
        throw new Error("wrong jobs")
      samples.push([limit, published - start, end - published])
    }
  }
  console.log("Bun SQLite", db.query("SELECT sqlite_version() AS version").get())
  db.close()
  return samples
}

function report(label: string, samples: number[][]) {
  for (const limit of [1, 32]) {
    const rows = samples.filter(row => row[0] === limit).slice(2)
    if (rows.length !== 5) throw new Error("incomplete samples")
    const median = (col: number) => rows.map(row => row[col]).sort((a,b) => a-b)[2]
    console.log(label, { limit, publishMs: median(1) / 1e6, consumeMs: median(2) / 1e6,
      consumedPerSecond: Math.round(jobs * 1e9 / median(2)) })
  }
}

await $`bin/derp build --release bench/persistent_queue/derp.toml -o target/data-queue-bench`
const dir = mkdtempSync("target/bench-queue-")
try {
  console.log({ cpu: cpus()[0].model, bun: Bun.version, jobs, derp: (await $`bin/derp --version`.text()).trim(),
    systemSqlite: (await $`pkg-config --modversion sqlite3`.text()).trim() })
  const output = await $`target/data-queue-bench ${dir}/derp.sqlite`.text()
  report("DerpL", output.trim().split("\n").map(line => line.split(" ").map(Number)))
  report("bun:sqlite", reference(dir + "/bun.sqlite"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
