#!/usr/bin/env bash
# CI helper: runs a command; on failure, publishes its most relevant output
# lines as GitHub annotations (readable without opening the job log).
set -o pipefail
"$@" 2>&1 | tee ci-output.txt
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ]; then
  lines=$(grep -E "✖|⨯|Error|error|ÉCHEC|expected|actual|failed" ci-output.txt | tail -n 10)
  [ -z "$lines" ] && lines=$(tail -n 10 ci-output.txt)
  printf '%s\n' "$lines" | while IFS= read -r line; do echo "::error::${line}"; done
fi
exit "$status"
