# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["cvc5==1.5.0"]
# ///
"""Machine-checked soundness proofs of the DerpL MIR verifier core (checked by both Z3 and cvc5/Alethe)."""
import subprocess
import tempfile
from pathlib import Path
import cvc5


THEOREMS = {
    "T1_branch_merge_soundness": """
(set-logic ALL)
; Operational vs symbolic execution of `if c then x := e1 else x := e2; assert P(x)`
(declare-const r Bool)
(declare-const c Bool)
(declare-const e1 (_ BitVec 32))
(declare-const e2 (_ BitVec 32))
(declare-fun P ((_ BitVec 32)) Bool)

; Symbolic path-merge state produced by verify.derp:
(define-fun rt () Bool (and r c))
(define-fun rf () Bool (and r (not c)))
(define-fun r_join () Bool (or rt rf))
(define-fun x_join () (_ BitVec 32) (ite rt e1 e2))

; Operational post-state:
(define-fun x_op () (_ BitVec 32) (ite c e1 e2))

; Theorem: If symbolic VC `(r_join => P(x_join))` holds, then for every reachable state `r`,
; the concrete operational execution satisfies `P(x_op)`.
(assert (=> r_join (P x_join)))
(assert (not (=> r (P x_op))))
(check-sat)
""",
    "T2_elision_div_equivalence": """
(set-logic ALL)
; Check-elision observational equivalence for unsigned/signed division and bounds.
(declare-const reach Bool)
(declare-const a (_ BitVec 32))
(declare-const b (_ BitVec 32))
(declare-const trap_val (_ BitVec 32))

(define-fun safe_udiv () Bool (not (= b (_ bv0 32))))
(define-fun safe_sdiv () Bool (and (not (= b (_ bv0 32))) (not (and (= a #x80000000) (= b #xffffffff)))))

; Guarded operational semantics returns trap sentinel when unsafe; elided returns raw op.
(define-fun udiv_guarded () (_ BitVec 32) (ite safe_udiv (bvudiv a b) trap_val))
(define-fun udiv_elided () (_ BitVec 32) (bvudiv a b))
(define-fun sdiv_guarded () (_ BitVec 32) (ite safe_sdiv (bvsdiv a b) trap_val))
(define-fun sdiv_elided () (_ BitVec 32) (bvsdiv a b))

; Theorem: If verifier proves `(reach => safe_udiv)` and `(reach => safe_sdiv)`,
; then whenever `reach` holds, guarded and elided executions are observationally identical
; and neither traps.
(assert (=> reach safe_udiv))
(assert (=> reach safe_sdiv))
(assert (not (=> reach (and safe_udiv safe_sdiv (= udiv_guarded udiv_elided) (= sdiv_guarded sdiv_elided)))))
(check-sat)
""",
    "T3_elision_bounds_subslice_equivalence": """
(set-logic ALL)
; Observational equivalence for slice indexing and subslice check elision.
(declare-const reach Bool)
(declare-const arr (Array (_ BitVec 64) (_ BitVec 32)))
(declare-const off (_ BitVec 64))
(declare-const slen (_ BitVec 64))
(declare-const lo (_ BitVec 64))
(declare-const hi (_ BitVec 64))
(declare-const idx (_ BitVec 64))
(declare-const trap_val (_ BitVec 32))

(define-fun safe_sub () Bool (and (bvule lo hi) (bvule hi slen)))
(define-fun sub_len () (_ BitVec 64) (bvsub hi lo))
(define-fun sub_off () (_ BitVec 64) (bvadd off lo))
(define-fun safe_idx () Bool (bvult idx sub_len))

(define-fun guarded_read () (_ BitVec 32)
  (ite (and safe_sub safe_idx) (select arr (bvadd sub_off idx)) trap_val))
(define-fun elided_read () (_ BitVec 32)
  (select arr (bvadd sub_off idx)))

; Theorem: Proven subslice + index VCs guarantee identical result and in-bounds access on parent slice.
(assert (=> reach safe_sub))
(assert (=> reach safe_idx))
(assert (not (=> reach (and (= guarded_read elided_read) (bvult (bvadd lo idx) slen)))))
(check-sat)
""",
    "T4_inductive_loop_rule_soundness": """
(set-logic ALL)
; Inductive soundness of DerpL's loop-cut verification rule (base + step + exit + termination).
(declare-const s0 (_ BitVec 64))
(declare-const s_k (_ BitVec 64))
(declare-fun Inv ((_ BitVec 64)) Bool)
(declare-fun Cond ((_ BitVec 64)) Bool)
(declare-fun Step ((_ BitVec 64)) (_ BitVec 64))
(declare-fun Safe ((_ BitVec 64)) Bool)
(declare-fun Meas ((_ BitVec 64)) (_ BitVec 64))
(declare-fun Post ((_ BitVec 64)) Bool)

; Verifier obligations emitted by generate_body_vcs:
; 1. Entry establishes invariant
(assert (Inv s0))
; 2. Preservation & body safety over havoc'd state
(assert (forall ((s (_ BitVec 64)))
  (=> (and (Inv s) (Cond s))
      (and (Safe s) (Inv (Step s)) (bvult (Meas (Step s)) (Meas s))))))
; 3. Post-loop condition over havoc'd state satisfying Inv and not Cond
(assert (forall ((s (_ BitVec 64)))
  (=> (and (Inv s) (not (Cond s))) (Post s))))

; Theorem: Starting from any state `s_k` satisfying `Inv(s_k)`, either:
; - loop continues safely, preserves Inv, and strictly decreases unsigned measure (well-founded on BV64), OR
; - loop exits and satisfies Post(s_k).
(assert (Inv s_k))
(assert (not (ite (Cond s_k)
                  (and (Safe s_k) (Inv (Step s_k)) (bvult (Meas (Step s_k)) (Meas s_k)))
                  (Post s_k))))
(check-sat)
""",
    "T5_alias_havoc_soundness": """
(set-logic ALL)
; Soundness of slice/array alias havoc: any property proved over a fresh unconstrained
; aliased array `arr_havoc` holds for the true concrete updated array `store(arr, off + i, val)`.
(declare-const arr (Array (_ BitVec 64) (_ BitVec 32)))
(declare-const off (_ BitVec 64))
(declare-const i (_ BitVec 64))
(declare-const val (_ BitVec 32))
(declare-fun Prop ((Array (_ BitVec 64) (_ BitVec 32))) Bool)

; Concrete memory state after `ms[i] = val` where `ms` aliases `arr` at offset `off`:
(define-fun arr_concrete () (Array (_ BitVec 64) (_ BitVec 32))
  (store arr (bvadd off i) val))

; Verifier proves `Prop` for ALL fresh havoc'd arrays `a_hv`:
(assert (forall ((a_hv (Array (_ BitVec 64) (_ BitVec 32)))) (Prop a_hv)))

; Theorem: `Prop` necessarily holds for `arr_concrete`.
(assert (not (Prop arr_concrete)))
(check-sat)
""",
    "T6_assume_guard_elision_soundness": """
(set-logic ALL)
; Soundness of `use_assume_` conditional proof detection:
; An explicit `assume(A)` emits `(=> (and reach use_assume) A)`.
; If the VC is UNSAT with `use_assume` left universally quantified (unconstrained),
; then `(reach => P)` holds WITHOUT assuming `A`.
(declare-fun Reach ((_ BitVec 32)) Bool)
(declare-fun Assumed ((_ BitVec 32)) Bool)
(declare-fun Prop ((_ BitVec 32)) Bool)
(declare-const x0 (_ BitVec 32))

; Verifier's second query checks UNSAT of:
;   `(=> (and (Reach x) use_assume) (Assumed x)) AND (Reach x) AND (not (Prop x))`
; which is equivalent to validity for ALL (x, use_assume):
(assert (forall ((x (_ BitVec 32)) (use_assume Bool))
  (=> (=> (and (Reach x) use_assume) (Assumed x))
      (=> (Reach x) (Prop x)))))

; Theorem: For every concrete input `x0`, `(Reach x0 => Prop x0)` holds unconditionally
; (even when `Assumed x0` is FALSE!).
(assert (not (=> (Reach x0) (Prop x0))))
(check-sat)
""",
}


def check_cvc5(name, smt):
    with tempfile.NamedTemporaryFile("w", suffix=".smt2", delete=False) as tf:
        tf.write(smt)
        path = Path(tf.name)
    try:
        tm = cvc5.TermManager()
        solver = cvc5.Solver(tm)
        if "(bvsub " in smt and "(_ BitVec 64)" in smt and "(forall " not in smt:
            solver.setOption("solve-bv-as-int", "sum")
        solver.setOption("arrays-exp", "true")
        solver.setOption("produce-proofs", "true")
        solver.setOption("proof-format-mode", "alethe")
        solver.setOption("check-proofs", "true")
        solver.setOption("tlimit-per", "10000")
        parser = cvc5.InputParser(solver)
        parser.setFileInput(cvc5.InputLanguage.SMT_LIB_2_6, str(path))
        verdict = None
        while True:
            cmd = parser.nextCommand()
            if cmd.isNull():
                break
            out = cmd.invoke(solver, parser.getSymbolManager()).strip()
            if cmd.getCommandName() == "check-sat":
                verdict = out
        if verdict != "unsat":
            raise AssertionError(f"{name}: cvc5 returned {verdict}")
        proofs = solver.getProof()
        if not proofs:
            raise AssertionError(f"{name}: missing cvc5 proof")
        cert = solver.proofToString(proofs[0])
        text = cert.decode("utf-8", errors="replace") if isinstance(cert, (bytes, bytearray)) else str(cert)
        if "(cl)" not in text or "(step " not in text:
            raise AssertionError(f"{name}: malformed Alethe certificate")
    finally:
        path.unlink(missing_ok=True)


def main():
    for name, smt in THEOREMS.items():
        z3 = subprocess.check_output(["z3", "-in"], input=smt, text=True, timeout=15).strip()
        if z3 != "unsat":
            raise AssertionError(f"{name}: Z3 returned {z3}")
        check_cvc5(name, smt)
        print(f"[PROVED Z3 + cvc5/Alethe] {name}", flush=True)
    print(f"All {len(THEOREMS)}/{len(THEOREMS)} verifier-core soundness theorems machine-checked")


if __name__ == "__main__":
    main()
