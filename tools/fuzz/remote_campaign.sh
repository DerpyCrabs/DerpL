#!/usr/bin/env bash
# One-command remote fuzz campaign for any fleet of ssh hosts.
#
# Syncs the local DerpLang sources to every host, rebuilds the self-hosted
# compiler (two-stage, to avoid bootstrap ordering issues), reinstalls the
# system-library packages, builds bin/derp-fuzz, smoke-tests it, and launches
# the 6-engine campaign. Launch is detached by default; use --wait to block
# until the reports are ready. Rebuilds are skipped when the remote
# .spark-build-rev matches the local git revision, so repeat launches are fast.
#
# Usage:
#   tools/fuzz/remote_campaign.sh --hosts "spark-1 spark-2 spark-3"
#   DERP_FUZZ_HOSTS="spark-1 spark-2 spark-3" tools/fuzz/remote_campaign.sh
#   tools/fuzz/remote_campaign.sh --hosts "box-a box-b" --hours 2 --jobs 16
#   tools/fuzz/remote_campaign.sh --collect target/fuzz-campaign-1h-20261211 --hosts "spark-1 spark-2 spark-3"
#
# Options:
#   --hours H        Campaign duration in hours (default: 1)
#   --jobs N         Worker count per host (default: 18)
#   --hosts "..."    Space-separated ssh hosts (default: $DERP_FUZZ_HOSTS or spark-1 spark-2 spark-3)
#   --remote-dir D   Workspace on each host, relative to $HOME or absolute (default: derplang-fuzz)
#   --seed-base S    Starting seed (default: 100000)
#   --report-dir D   Remote report directory (default: target/fuzz-campaign-Hh-<ts>)
#   --wait           Wait for reports instead of returning after launch
#   --rebuild        Force a compiler/package/fuzzer rebuild
#   --no-sync        Skip rsync
#   --no-build       Skip compiler/package/fuzzer rebuild
#   --no-smoke       Skip the 2k-case in-process smoke test
#   --collect D      Fetch and summarize reports from a previous run
#   -h, --help       Show this help
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

HOURS=1
HOSTS=(${DERP_FUZZ_HOSTS:-spark-1 spark-2 spark-3})
JOBS=18
REMOTE_DIR=derplang-fuzz
SEED_BASE=100000
DETACH=1
SYNC=1
BUILD=1
SMOKE=1
FORCE_BUILD=0
RUN_DIR=""
COLLECT_DIR=""
COLLECT_ONLY=0

usage() {
    sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
    echo "remote_campaign: $*" >&2
    exit 1
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --hours)        HOURS="$2"; shift 2 ;;
        --jobs)         JOBS="$2"; shift 2 ;;
        --hosts)        read -r -a HOSTS <<< "$2"; shift 2 ;;
        --remote-dir)   REMOTE_DIR="$2"; shift 2 ;;
        --seed-base)    SEED_BASE="$2"; shift 2 ;;
        --report-dir)   RUN_DIR="$2"; shift 2 ;;
        --collect)      COLLECT_DIR="$2"; shift 2 ;;
        --detach)       DETACH=1; shift ;;
        --wait)         DETACH=0; shift ;;
        --rebuild)      FORCE_BUILD=1; shift ;;
        --no-sync)      SYNC=0; shift ;;
        --no-build)     BUILD=0; shift ;;
        --no-smoke)     SMOKE=0; shift ;;
        -h|--help)      usage; exit 0 ;;
        *)              die "unknown argument: $1 (try --help)" ;;
    esac
done

if [[ -n "$COLLECT_DIR" ]]; then
    RUN_DIR="$COLLECT_DIR"
    COLLECT_ONLY=1
elif [[ -z "$RUN_DIR" ]]; then
    RUN_DIR="target/fuzz-campaign-${HOURS}h-$(date +%Y%m%d-%H%M%S)"
fi

if [[ "$REMOTE_DIR" == /* ]]; then
    REMOTE_CD="cd '$REMOTE_DIR'"
    REMOTE_BASE="$REMOTE_DIR"
else
    REMOTE_CD="cd ~/'$REMOTE_DIR'"
    REMOTE_BASE="$REMOTE_DIR"
fi

REV=$(git rev-parse HEAD 2>/dev/null || echo unknown)
if ! git diff --quiet 2>/dev/null || ! git diff --cached --quiet 2>/dev/null; then
    REV="${REV}-dirty"
fi

preflight() {
    command -v rsync >/dev/null 2>&1 || die "rsync is not installed locally"
    local h
    for h in "${HOSTS[@]}"; do
        ssh -n -o BatchMode=yes -o ConnectTimeout=8 "$h" true \
            || die "ssh $h failed (check ~/.ssh/config and keys)"
    done
}

sync_sources() {
    local h d stamp
    stamp=$(date +%Y%m%d-%H%M%S)
    for h in "${HOSTS[@]}"; do
        echo "[sync] $h"
        ssh -n -o BatchMode=yes "$h" \
            "$REMOTE_CD && tar czf ~/derplang-fuzz-src-backup-$stamp.tgz bootstrap std libs tools tests SPEC.md README.md ARCHITECTURE.md" \
            2>/dev/null || true
        for d in bootstrap std libs tools tests; do
            rsync -az --delete --exclude target --exclude bin "$d/" "$h:$REMOTE_BASE/$d/"
        done
        rsync -az SPEC.md README.md ARCHITECTURE.md "$h:$REMOTE_BASE/"
    done
}

build_host() {
    local h=$1
    echo "[build] $h"
    ssh -n -o BatchMode=yes "$h" "$REMOTE_CD && REV='$REV' FORCE='$FORCE_BUILD' bash -s" <<'REMOTE'
set -e
if [ "$FORCE" != "1" ] && [ "$(cat .spark-build-rev 2>/dev/null || true)" = "$REV" ] \
    && [ -x bin/derp ] && [ -x bin/derp-fuzz ]; then
    echo "up to date ($REV)"
    exit 0
fi
# Two-stage bootstrap: the installed compiler may predate a codegen fix, so
# build a stage-1 compiler first and let it build the final one.
bin/derp build --release bootstrap/main.derp -o /tmp/derp-stage1
/tmp/derp-stage1 build --release bootstrap/main.derp -o bin/derp
# The fuzz manifest uses installed packages. libs/http_client declares a
# path dependency on tls; installed packages cannot resolve that path, so
# install a temp copy with the registry dependency instead.
tmp=$(mktemp -d)
cp -a libs/http_client/. "$tmp/"
sed -i -E 's|^tls[[:space:]]*=.*|tls = "0.1.0"|' "$tmp/derp.toml"
bin/derp pkg install libs/tls
bin/derp pkg install "$tmp"
bin/derp pkg install libs/sqlite
bin/derp pkg install libs/compress
rm -rf "$tmp"
bin/derp build --release tools/fuzz/derp.toml -o bin/derp-fuzz
echo "$REV" > .spark-build-rev
REMOTE
}

build_all() {
    local h
    for h in "${HOSTS[@]}"; do
        build_host "$h"
    done
}

smoke_host() {
    local h=$1 out
    echo "[smoke] $h"
    out=$(ssh -n -o BatchMode=yes "$h" \
        "$REMOTE_CD && bin/derp-fuzz --inproc 2000 2>&1") \
        || die "in-process smoke test failed on $h"
    printf '%s\n' "$out" | tail -1
}

smoke_all() {
    local h
    for h in "${HOSTS[@]}"; do
        smoke_host "$h"
    done
}

launch_host() {
    local h=$1 jobs=$2
    if ssh -n -o BatchMode=yes "$h" 'pgrep -x derp-fuzz >/dev/null'; then
        echo "[launch] $h: campaign already running, skipping"
        return 0
    fi
    echo "[launch] $h (jobs=$jobs)"
    # setsid -f forks into a new session; redirecting the whole command's
    # stdio lets ssh close immediately instead of waiting for the campaign.
    ssh -n -o BatchMode=yes "$h" \
        "$REMOTE_CD && mkdir -p '$RUN_DIR' && \
         setsid -f bin/derp-fuzz --hours $HOURS --jobs $jobs \
             --seed-base $SEED_BASE \
             --fail-dir '$RUN_DIR/failures-$h' \
             --report '$RUN_DIR/$h.json' \
             > '$RUN_DIR/$h.log' 2>&1 < /dev/null"
}

wait_for_reports() {
    local deadline=$(( $(date +%s) + HOURS * 3600 + 1200 ))
    local h missing
    while :; do
        missing=0
        for h in "${HOSTS[@]}"; do
            if ! ssh -n -o BatchMode=yes "$h" \
                "test -f $REMOTE_BASE/$RUN_DIR/$h.json" 2>/dev/null; then
                missing=1
            fi
        done
        [[ $missing -eq 0 ]] && break
        if (( $(date +%s) >= deadline )); then
            echo "[wait] timeout; collecting whatever exists"
            break
        fi
        sleep 30
    done
}

collect_reports() {
    local h
    mkdir -p "$RUN_DIR"
    for h in "${HOSTS[@]}"; do
        rsync -az "$h:$REMOTE_BASE/$RUN_DIR/$h.json" "$RUN_DIR/" 2>/dev/null || true
        rsync -az "$h:$REMOTE_BASE/$RUN_DIR/$h.log" "$RUN_DIR/" 2>/dev/null || true
    done
}

summarize() {
    local h f rc=0
    for h in "${HOSTS[@]}"; do
        if [[ ! -f "$RUN_DIR/$h.json" ]]; then
            echo "!! missing report for $h" >&2
            rc=1
            continue
        fi
        echo "== $h"
        cat "$RUN_DIR/$h.json"
        echo
        if ! grep -q '"total_crashes_and_escapes": 0' "$RUN_DIR/$h.json"; then
            echo "!! $h reported crashes/escapes" >&2
            rc=1
        fi
        if ! grep -q '"batch_failures": \[\]' "$RUN_DIR/$h.json"; then
            echo "!! $h reported batch failures" >&2
            rc=1
        fi
    done
    return "$rc"
}

preflight

if [[ $COLLECT_ONLY -eq 0 ]]; then
    if [[ $SYNC -eq 1 ]]; then
        sync_sources
    fi
    if [[ $BUILD -eq 1 ]]; then
        build_all
    fi
    if [[ $SMOKE -eq 1 ]]; then
        smoke_all
    fi
    for h in "${HOSTS[@]}"; do
        launch_host "$h" "$JOBS"
    done
    if [[ $DETACH -eq 1 ]]; then
        echo
        echo "Campaign launched on: ${HOSTS[*]}"
        echo "Reports: $REMOTE_BASE/$RUN_DIR/{<host>.json,<host>.log}"
        echo "Collect later: tools/fuzz/remote_campaign.sh --collect $RUN_DIR --hosts \"${HOSTS[*]}\""
        exit 0
    fi
    wait_for_reports
fi

collect_reports
if summarize; then
    exit 0
else
    exit 1
fi
