#!/usr/bin/env bash
# Builds the Lean models in verification/lean and fails if any proof is left
# open. `lake build` only warns on `sorry`, so a build can succeed with an
# unproved theorem; this script turns that into a failure two ways:
#   1. the sources must not mention `sorry`, `admit`, `axiom` or
#      `native_decide` (the README promises none of them);
#   2. the build log must not contain "declaration uses `sorry`" (this also
#      catches a `sorry` produced by a macro or tactic the grep cannot see).
set -euo pipefail

cd "$(dirname "$0")/../verification/lean"

status=0

if matches=$(grep -rnwE 'sorry|admit|axiom|native_decide' --include='*.lean' StrataSync.lean StrataSync); then
  echo "::error::Lean sources contain sorry/admit/axiom/native_decide:"
  echo "$matches"
  status=1
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT

if ! lake build 2>&1 | tee "$log"; then
  echo "::error::lake build failed"
  exit 1
fi

# Lean has quoted the word both as 'sorry' and as `sorry`.
if grep -nE "declaration uses ['\`]sorry['\`]" "$log"; then
  echo "::error::lake build reported a declaration that uses 'sorry'"
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "Lean proofs build with no sorry."
fi
exit "$status"
