#!/usr/bin/env bash
# Records a real Crashpad run on this example: builds a throwaway Git repository with the
# baseline commit and the change, runs the CLI, and saves its Markdown report.
# Needs PostgreSQL (CRASHPAD_DATABASE_URL or postgres://localhost:5432/postgres).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp -R "$here/baseline/." "$work/"
cd "$work"
git init -q -b main
git -c user.name=example -c user.email=example@example.test add -A
git -c user.name=example -c user.email=example@example.test commit -q -m "baseline"
git switch -q -c change
cp -R "$here/change/." "$work/"
git -c user.name=example -c user.email=example@example.test add -A
git -c user.name=example -c user.email=example@example.test commit -q -m "rename full_name, narrow total_cents"
set +e
node "$root/bin/crashpad.js" check --base main --head change --report-dir "$work/report" > "$work/stdout.txt" 2> "$work/stderr.txt"
code=$?
set -e
{
  echo "<!-- Recorded by examples/rename-column/record.sh with crashpad $(node "$root/bin/crashpad.js" --version 2>/dev/null) at commit $(git -C "$root" rev-parse --short HEAD); exit code $code. -->"
  cat "$work/report/crashpad-report.md"
} > "$here/recorded-report.md"
cp "$work/report/crashpad-report.json" "$here/recorded-report.json"
echo "exit code: $code"
