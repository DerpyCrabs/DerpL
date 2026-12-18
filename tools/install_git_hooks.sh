#!/bin/sh
# Enable the tracked git hooks (.githooks/) for this clone.
# There is no CI; these hooks are the pre-commit/pre-push gate.
set -eu

cd "$(dirname "$0")/.."

chmod +x .githooks/pre-commit .githooks/pre-push
git config core.hooksPath .githooks

echo "git hooks enabled: core.hooksPath=.githooks"
echo "  pre-commit: staged derp check + Z3 verification + default suite"
echo "  pre-push:   bin/derp test --tag sdk (full release gate: python3 tests/matrix.py)"
