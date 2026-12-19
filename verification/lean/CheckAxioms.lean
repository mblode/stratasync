import Lean
import StrataSync

/-!
Axiom audit, run by `scripts/check-lean-proofs.sh` after `lake build`:

    lake env lean CheckAxioms.lean

It walks every declaration that a `StrataSync.*` module defines (theorems,
definitions and their auxiliary lemmas, so nothing has to be listed by hand)
and collects the axioms each one depends on, the same set `#print axioms`
reports. It fails if any of them is outside the three standard axioms below.
That catches `sorry` (it elaborates to `sorryAx`), an `axiom` declared in the
models and used by a proof, and `native_decide` (an auxiliary axiom), even
when a macro or tactic hides them from a text search.

This file is not part of the `StrataSync` library, so `lake build` never
builds it.
-/

open Lean Elab Command

/-- The axioms a proof may use: the ones core Lean's own library relies on. -/
def allowedAxioms : List Lean.Name := [``propext, ``Classical.choice, ``Quot.sound]

#eval show CommandElabM Unit from do
  let env ← getEnv
  let isModelModule (n : Lean.Name) : Bool := (`StrataSync).isPrefixOf n
  let mut checked := 0
  let mut bad : Array (Lean.Name × Array Lean.Name) := #[]
  for (name, info) in env.constants.toList do
    let some modIdx := env.getModuleIdxFor? name | continue
    let some modName := env.header.moduleNames[modIdx.toNat]? | continue
    unless isModelModule modName do continue
    checked := checked + 1
    -- An `axiom` declared in the models is itself a violation, used or not.
    if info matches .axiomInfo _ then
      bad := bad.push (name, #[name])
      continue
    let axioms ← liftCoreM <| collectAxioms name
    let extra := axioms.filter (fun a => !allowedAxioms.contains a)
    unless extra.isEmpty do
      bad := bad.push (name, extra)
  if checked == 0 then
    throwError "axiom check found no StrataSync declarations; is the import right?"
  unless bad.isEmpty do
    let lines := bad.toList.map fun (n, axs) => s!"  {n}: {axs.toList}"
    throwError m!"{bad.size} declaration(s) depend on axioms other than {allowedAxioms}:\n{String.intercalate "\n" lines}"
  logInfo m!"Axiom check passed: {checked} StrataSync declarations use only {allowedAxioms}."
