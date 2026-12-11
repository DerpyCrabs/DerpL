#!/usr/bin/env bash
# One-command fuzz campaign for local and remote hosts.
#
# Runs the 6-engine campaign on every host in --hosts (or $DERP_FUZZ_HOSTS).
# A host named `local`, `localhost`, `this` or `.` runs in this checkout; any
# other name is reached over ssh. Sources are synced, the self-hosted compiler
# is rebuilt (two-stage), packages reinstalled, and bin/derp-fuzz built and
# smoke-tested. Launch is detached by default; use --wait to block until the
# reports are ready. Rebuilds are skipped when the workspace's
# .spark-build-rev matches the local git revision, so repeat launches are fast.
#
# Usage:
#   tools/fuzz/campaign.sh --hosts "local spark-1 spark-2 spark-3"
#   tools/fuzz/campaign.sh --local --hours 2
#   DERP_FUZZ_HOSTS="spark-1 spark-2 spark-3" tools/fuzz/campaign.sh
#   tools/fuzz/campaign.sh --hosts "box-a box-b" --hours 2 --jobs 16
#   tools/fuzz/campaign.sh --collect target/fuzz-campaign-1h-20261211 --hosts "spark-1 spark-2 spark-3"
#
# Options:
#   --hours H        Campaign duration in hours (default: 1)
#   --jobs N         Worker count per host (default: 18)
#   --hosts "..."    Space-separated hosts (default: $DERP_FUZZ_HOSTS or spark-1 spark-2 spark-3)
#   --local          Run only on this checkout (equivalent to --hosts local)
#   --remote-dir D   Workspace on ssh hosts, relative to $HOME or absolute (default: derplang-fuzz)
#   --seed-base S    Starting seed (default: 100000)
#   --report-dir D   Report directory (default: target/fuzz-campaign-Hh-<ts>)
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
    echo "campaign: $*" >&2
    exit 1
}

is_local() {
    case "$1" in
        local|localhost|this|.) return 0 ;;
        *) return 1 ;;
    esac
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --hours)        HOURS="$2"; shift 2 ;;
        --jobs)         JOBS="$2"; shift 2 ;;
        --hosts)        read -r -a HOSTS <<< "$2"; shift 2 ;;
        --local)        HOSTS=(local); shift ;;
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
    local h need_rsync=0
    for h in "${HOSTS[@]}"; do
        if is_local "$h"; then
            if [[ $BUILD -eq 1 ]]; then
                [[ -x "$ROOT/bin/derp" ]] || die "local bin/derp missing; build it first"
            else
                [[ -x "$ROOT/bin/derp-fuzz" ]] || die "local bin/derp-fuzz missing; build it first"
            fi
        else
            need_rsync=1
            ssh -n -o BatchMode=yes -o ConnectTimeout=8 "$h" true \
                || die "ssh $h failed (check ~/.ssh/config and keys)"
        fi
    done
    if [[ $need_rsync -eq 1 ]]; then
        command -v rsync >/dev/null 2>&1 || die "rsync is not installed locally"
    fi
}

sync_sources() {
    local h d stamp
    stamp=$(date +%Y%m%d-%H%M%S)
    for h in "${HOSTS[@]}"; do
        if is_local "$h"; then
            echo "[sync] $h: local checkout, skipped"
            continue
        fi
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
    local h=$1 script
    echo "[build] $h"
    script=$(mktemp)
    cat > "$script" <<'REMOTE'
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
    if is_local "$h"; then
        ( cd "$ROOT" && REV="$REV" FORCE="$FORCE_BUILD" bash "$script" )
    else
        ssh -n -o BatchMode=yes "$h" \
            "$REMOTE_CD && REV='$REV' FORCE='$FORCE_BUILD' bash -s" < "$script"
    fi
    rm -f "$script"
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
    if is_local "$h"; then
        out=$( cd "$ROOT" && bin/derp-fuzz --inproc 2000 2>&1 ) \
            || die "in-process smoke test failed on $h"
    else
        out=$(ssh -n -o BatchMode=yes "$h" \
            "$REMOTE_CD && bin/derp-fuzz --inproc 2000 2>&1") \
            || die "in-process smoke test failed on $h"
    fi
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
    if is_local "$h"; then
        if pgrep -x derp-fuzz >/dev/null; then
            echo "[launch] $h: campaign already running, skipping"
            return 0
        fi
        echo "[launch] $h (jobs=$jobs)"
        # setsid -f forks into a new session; redirecting the whole command's
        # stdio lets the launcher return immediately.
        ( cd "$ROOT" && mkdir -p "$RUN_DIR" && \
          setsid -f bin/derp-fuzz --hours "$HOURS" --jobs "$jobs" \
              --seed-base "$SEED_BASE" \
              --fail-dir "$RUN_DIR/failures-$h" \
              --report "$RUN_DIR/$h.json" \
              > "$RUN_DIR/$h.log" 2>&1 < /dev/null )
        return 0
    fi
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
            if is_local "$h"; then
                [[ -f "$ROOT/$RUN_DIR/$h.json" ]] || missing=1
            elif ! ssh -n -o BatchMode=yes "$h" \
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
        if is_local "$h"; then
            continue
        fi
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
        if grep -q '"batch_failures"' "$RUN_DIR/$h.json"; then
            if grep -qE '"batch_failures"[[:space:]]*:[[:space:]]*[1-9]' "$RUN_DIR/$h.json" \
                || grep -qE '"batch_failures"[[:space:]]*:[[:space:]]*\[[^]]' "$RUN_DIR/$h.json"; then
                echo "!! $h reported batch failures" >&2
                rc=1
            fi
        fi
        if grep -q '"total_crashes_and_escapes"' "$RUN_DIR/$h.json"; then
            if ! grep -qE '"total_crashes_and_escapes"[[:space:]]*:[[:space:]]*0([^0-9]|$)' "$RUN_DIR/$h.json"; then
                echo "!! $h reported crashes/escapes" >&2
                rc=1
            fi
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
        echo "Reports: $RUN_DIR (local: $ROOT/$RUN_DIR; ssh: $REMOTE_BASE/$RUN_DIR)"
        echo "Collect later: tools/fuzz/campaign.sh --collect $RUN_DIR --hosts \"${HOSTS[*]}\""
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
