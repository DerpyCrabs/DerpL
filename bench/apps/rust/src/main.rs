use std::borrow::Cow;
use std::collections::HashMap;
use std::env;
use std::error::Error;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process;

use axum::Router;
use axum::body::Bytes;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::post;
use serde::Deserialize;
use tokio::net::TcpListener;

#[derive(Deserialize)]
struct ReportEvent<'a> {
    #[serde(borrow)]
    tenant: Cow<'a, str>,
    status: u64,
    bytes: u64,
    ms: u64,
}

#[derive(Deserialize)]
struct SessionEvent<'a> {
    #[serde(borrow)]
    tenant: Cow<'a, str>,
    #[serde(borrow)]
    user: Cow<'a, str>,
    status: u64,
    bytes: u64,
    ms: u64,
    #[serde(borrow)]
    path: Cow<'a, str>,
}

struct TenantAgg {
    count: u64,
    errors: u64,
    bytes: u64,
    max_ms: u64,
}

struct Session {
    tenant: String,
    path: String,
    ms: u64,
    bytes: u64,
}

fn list_sorted_files(dir: &Path) -> Result<Vec<PathBuf>, Box<dyn Error>> {
    let mut entries: Vec<(std::ffi::OsString, PathBuf)> = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        entries.push((entry.file_name(), entry.path()));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries.into_iter().map(|(_, p)| p).collect())
}

fn run_report(dir: &Path, out_path: &Path) -> Result<(), Box<dyn Error>> {
    let files = list_sorted_files(dir)?;
    let mut map: HashMap<String, TenantAgg> = HashMap::new();
    let mut buf = Vec::new();

    for path in files {
        buf.clear();
        File::open(&path)?.read_to_end(&mut buf)?;
        let events: Vec<ReportEvent<'_>> = serde_json::from_slice(&buf)?;
        for ev in events {
            if let Some(agg) = map.get_mut(ev.tenant.as_ref()) {
                agg.count += 1;
                if ev.status >= 500 {
                    agg.errors += 1;
                }
                agg.bytes += ev.bytes;
                if ev.ms > agg.max_ms {
                    agg.max_ms = ev.ms;
                }
            } else {
                map.insert(
                    ev.tenant.into_owned(),
                    TenantAgg {
                        count: 1,
                        errors: u64::from(ev.status >= 500),
                        bytes: ev.bytes,
                        max_ms: ev.ms,
                    },
                );
            }
        }
    }

    let mut out = BufWriter::new(File::create(out_path)?);
    for (tenant, agg) in map {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}",
            tenant, agg.count, agg.errors, agg.bytes, agg.max_ms
        )?;
    }
    out.flush()?;
    Ok(())
}

fn run_sessions(dir: &Path, out_path: &Path) -> Result<(), Box<dyn Error>> {
    let files = list_sorted_files(dir)?;
    let mut sessions: HashMap<String, Session> = HashMap::new();
    let mut buf = Vec::new();

    for path in files {
        buf.clear();
        File::open(&path)?.read_to_end(&mut buf)?;
        let events: Vec<SessionEvent<'_>> = serde_json::from_slice(&buf)?;
        for ev in events {
            if ev.status == 403 {
                sessions.remove(ev.user.as_ref());
            } else if let Some(existing) = sessions.get_mut(ev.user.as_ref()) {
                existing.tenant.clear();
                existing.tenant.push_str(&ev.tenant);
                existing.path.clear();
                existing.path.push_str(&ev.path);
                existing.ms = ev.ms;
                existing.bytes = ev.bytes;
            } else {
                sessions.insert(
                    ev.user.into_owned(),
                    Session {
                        tenant: ev.tenant.into_owned(),
                        path: ev.path.into_owned(),
                        ms: ev.ms,
                        bytes: ev.bytes,
                    },
                );
            }
        }
    }

    let mut out = BufWriter::new(File::create(out_path)?);
    for (user, s) in sessions {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}",
            user, s.tenant, s.path, s.ms, s.bytes
        )?;
    }
    out.flush()?;
    Ok(())
}

async fn handle_report(body: Bytes) -> impl IntoResponse {
    let events: Vec<ReportEvent<'_>> = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, Vec::new()),
    };

    let mut map: HashMap<Cow<'_, str>, TenantAgg> = HashMap::new();
    for ev in events {
        if let Some(agg) = map.get_mut(ev.tenant.as_ref()) {
            agg.count += 1;
            if ev.status >= 500 {
                agg.errors += 1;
            }
            agg.bytes += ev.bytes;
            if ev.ms > agg.max_ms {
                agg.max_ms = ev.ms;
            }
        } else {
            map.insert(
                ev.tenant,
                TenantAgg {
                    count: 1,
                    errors: u64::from(ev.status >= 500),
                    bytes: ev.bytes,
                    max_ms: ev.ms,
                },
            );
        }
    }

    let mut out = Vec::with_capacity(map.len() * 48);
    for (tenant, agg) in map {
        let _ = writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}",
            tenant, agg.count, agg.errors, agg.bytes, agg.max_ms
        );
    }
    (StatusCode::OK, out)
}

async fn run_serve(port: u16) -> Result<(), Box<dyn Error>> {
    let app = Router::new().route("/report", post(handle_report));
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn run() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().collect();
    match args.as_slice() {
        [_, mode, dir, out] if mode == "report" => run_report(Path::new(dir), Path::new(out)),
        [_, mode, dir, out] if mode == "sessions" => run_sessions(Path::new(dir), Path::new(out)),
        [_, mode, port_str] if mode == "serve" => {
            let port: u16 = port_str.parse()?;
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?;
            rt.block_on(run_serve(port))
        }
        _ => Err("usage: app-rust <report DIR OUT | sessions DIR OUT | serve PORT>".into()),
    }
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err}");
        process::exit(1);
    }
}
