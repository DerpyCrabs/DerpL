#!/usr/bin/env bash
set -eu
blood=${BLOOD:-$(command -v blood || echo ../../../target/blood/blood)}
"$blood" pkg fetch
"$blood" build --release -o "$1"
