#!/usr/bin/env bash
# Builds the Lean models in verification/lean and fails if any proof is left
# open or rests on a non-standard axiom. `lake build` only warns on `sorry`,
# so a build can succeed with an unproved theorem; this script turns that
# into a failure two ways:
#   1. the build log must not contain "declaration uses `sorry`";
#   2. CheckAxioms.lean collects the axioms behind every declaration in the
#      StrataSync modules (what `#print axioms` reports) and fails on any
#      axiom other than propext, Classical.choice and Quot.sound. That
#      catches `sorry`/`admit` (sorryAx), a declared `axiom`, and
#      `native_decide` (its auxiliary axiom), including ones produced by a
#      macro or tactic, and ignores the words when they only appear in
#      comments.
set -euo pipefail

cd "$(dirname "$0")/../verification/lean"

status=0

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

if ! lake env lean CheckAxioms.lean; then
  echo "::error::a StrataSync declaration depends on a non-standard axiom (sorryAx, a declared axiom, or native_decide)"
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "Lean proofs build with no sorry and only standard axioms."
fi
exit "$status"
