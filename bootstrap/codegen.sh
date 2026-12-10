#!/usr/bin/env bash
# Internal argv is a sequence of manifest key/path pairs.
set -euo pipefail
exec </dev/null >&2
export LC_ALL=C
package=$1
[[ $2 == /* ]] && stdlib=$2 || stdlib=$PWD/$2
compiler=$3
rule=$4
shift 4
cd -P -- "$package"
root=$PWD
script= inputs=() outputs=()
declare -A paths=()
die() { echo "[derpc codegen] $*" >&2; exit 1; }
check_path() {
    local path=$1
    case "/$path/" in *//*|*/../*|*/./*) die "invalid package path $path" ;; esac
    while :; do
        [[ ! -L $path ]] || die "symlink in package path: $path"
        [[ $path == */* ]] || break
        path=${path%/*}
    done
}
while (( $# )); do
    (( $# >= 2 )) || die "malformed rule $rule"
    check_path "$2"
    [[ $2 != target/derp_codegen* ]] || die "reserved cache path $2"
    [[ ! -v 'paths[$2]' ]] || die "duplicate or overlapping path $2"
    paths["$2"]=1
    case "$1" in
        script) [[ -z $script ]] || die "duplicate script"; script=$2 ;;
        inputs) inputs+=("$2") ;;
        outputs) outputs+=("$2") ;;
        *) die "unknown key $1" ;;
    esac
    shift 2
done
for input in "${inputs[@]}"; do [[ -f $input ]] || die "missing input: $input"; done
[[ -f $script && ${#outputs[@]} -gt 0 ]] || die "rule requires script and outputs"
cache=target/derp_codegen
check_path "$cache"
[[ -d $cache ]] || mkdir -p -- "$cache"
exec {lock}<"$cache"
flock "$lock"
rule_digest() {
    local files=("$script" "${inputs[@]}")
    {
        printf '%s\0' codegen-v1 "$script" "${outputs[@]}"
        sha256sum -- "${files[@]/#/.\/}"
    } | sha256sum
}
digest=$(rule_digest)
stamp="$cache/$rule.sha256"
if [[ -f $stamp && $(<"$stamp") == "$digest" ]]; then
    hit=true
    for out in "${outputs[@]}"; do [[ -f $out ]] || hit=false; done
    if "$hit"; then echo '[derpc codegen] HIT'; exit 0; fi
fi
echo '[derpc codegen] MISS'
stage=$(mktemp -d "$cache/work.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/work" "$stage/build"
for input in "${inputs[@]}"; do
    mkdir -p -- "$stage/work/$(dirname -- "$input")"
    cp -- "$input" "$stage/work/$input"
done
mkdir -p -- "$stage/work/$(dirname -- "$script")"
cp -- "$script" "$stage/work/$script"
[[ $(cd "$stage/work" && rule_digest) == "$digest" ]] || die "input changed while staging"
for out in "${outputs[@]}"; do
    mkdir -p -- "$stage/work/$(dirname -- "$out")"
done
# Compile only the declared generator. Its runtime sees the staged inputs
# and a private writable working directory. No package manifest is mounted.
sandbox=(bwrap --die-with-parent --new-session --unshare-all --clearenv --setenv PATH /usr/bin
    --setenv LC_ALL C --setenv TZ UTC --setenv SOURCE_DATE_EPOCH 0
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib
    --symlink usr/lib64 /lib64 --tmpfs /tmp --dev /dev --proc /proc)
"${sandbox[@]}" --ro-bind "$compiler" /derpc --ro-bind "$stdlib" /std \
    --setenv DERP_STD_DIR /std --ro-bind "$stage/work" /source \
    --bind "$stage/build" /build --chdir /build /derpc build "/source/$script" -o /build/gen
"${sandbox[@]}" --ro-bind "$stage/build/gen" /generator --bind "$stage/work" /work --chdir /work /generator
for out in "${outputs[@]}"; do
    check_path "$out"
    [[ ! -d $out ]] || die "output is a directory: $out"
    [[ -f $stage/work/$out && $(realpath -- "$stage/work/$out") == "$root/$stage/work/$out" ]] || die "missing output $out"
done
[[ $(rule_digest) == "$digest" ]] || die "input changed during generation"
rm -f -- "$stamp"
for out in "${outputs[@]}"; do
    mkdir -p -- "$(dirname -- "$out")"
    mv -fT -- "$stage/work/$out" "$out"
done
printf '%s\n' "$digest" > "$stage/stamp"
mv -fT -- "$stage/stamp" "$stamp"
