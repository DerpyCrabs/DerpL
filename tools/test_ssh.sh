# Executed over SSH. Stdin carries the selected suite's generated C and
# stdout is reserved for a ustar archive, including on test failure.
set -eu
umask 077
work=$(mktemp -d /tmp/derp-ssh.XXXXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cd "$work"
export HOME="$work" TMPDIR="$work" DERP_TEST_TMP="$work" DERP_TEST_ARTIFACTS="$work/artifacts"
mkdir artifacts
timeout -k 2 20 cat > suite.c
uname -sm > platform
test "$(cat platform)" = "Linux aarch64" || { cat platform >&2; exit 1; }
timeout -k 2 60 clang -std=c2x -fwrapv -fno-strict-aliasing suite.c -o suite -lm -pthread
status=0
timeout -k 2 40 ./suite --json > report.jsonl 2> stderr || status=$?
tar --format=ustar -cf - platform report.jsonl stderr artifacts
exit "$status"
