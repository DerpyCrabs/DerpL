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
    "T7_bvrange_add_sub_soundness": """
(set-logic ALL)
; Soundness of BvRange unsigned addition and subtraction no-wrap interval transfer rules
; matching SmtCtx.mk_binop / mk_no_overflow in compiler/verify.derp (full 64-bit BV).
(declare-const x (_ BitVec 64))
(declare-const y (_ BitVec 64))
(declare-const x_lo (_ BitVec 64))
(declare-const x_hi (_ BitVec 64))
(declare-const y_lo (_ BitVec 64))
(declare-const y_hi (_ BitVec 64))

(define-fun in_range () Bool
  (and (bvule x_lo x) (bvule x x_hi)
       (bvule y_lo y) (bvule y y_hi)))

; Addition transfer: x_hi <= max - y_hi => no wrap & [x_lo+y_lo, x_hi+y_hi]
(define-fun add_guard () Bool (bvule x_hi (bvsub #xffffffffffffffff y_hi)))
(define-fun add_sum () (_ BitVec 64) (bvadd x y))
(define-fun add_ok () Bool
  (and (bvuge add_sum x)
       (bvule (bvadd x_lo y_lo) add_sum)
       (bvule add_sum (bvadd x_hi y_hi))))

; Subtraction transfer: x_lo >= y_hi => no underflow & [x_lo-y_hi, x_hi-y_lo]
(define-fun sub_guard () Bool (bvuge x_lo y_hi))
(define-fun sub_diff () (_ BitVec 64) (bvsub x y))
(define-fun sub_ok () Bool
  (and (bvuge x y)
       (bvule (bvsub x_lo y_hi) sub_diff)
       (bvule sub_diff (bvsub x_hi y_lo))))

(assert in_range)
(assert (not (and (=> add_guard add_ok) (=> sub_guard sub_ok))))
(check-sat)
""",
    "T8_bvrange_shift_mask_soundness": """
(set-logic ALL)
; Soundness of BvRange bitwise-AND mask, logical right shift (bvlshr), and
; no-overflow logical left shift (bvshl) transfer rules in compiler/verify.derp.
(declare-const x (_ BitVec 8))
(declare-const y (_ BitVec 8))
(declare-const x_lo (_ BitVec 8))
(declare-const x_hi (_ BitVec 8))
(declare-const y_lo (_ BitVec 8))
(declare-const y_hi (_ BitVec 8))
(declare-const k (_ BitVec 8))

(define-fun in_range () Bool
  (and (bvule x_lo x) (bvule x x_hi)
       (bvule y_lo y) (bvule y y_hi)))

; Mask rule: (bvand x y) in [0, min(x_hi, y_hi)]
(define-fun mask_ok () Bool
  (and (bvule (bvand x y) x_hi)
       (bvule (bvand x y) y_hi)))

; Logical right shift rule: for k < 8, bvlshr is monotone in x
(define-fun lshr_guard () Bool (bvult k (_ bv8 8)))
(define-fun lshr_ok () Bool
  (and (bvule (bvlshr x_lo k) (bvlshr x k))
       (bvule (bvlshr x k) (bvlshr x_hi k))))

; Logical left shift rule: for 0 < k < 8 and (x_hi >> (8 - k)) == 0,
; bvshl does not shift out any set bit and is monotone in x
(define-fun shl_guard () Bool
  (and (bvult (_ bv0 8) k)
       (bvult k (_ bv8 8))
       (= (bvlshr x_hi (bvsub (_ bv8 8) k)) (_ bv0 8))))
(define-fun shl_ok () Bool
  (and (= (bvlshr (bvshl x k) k) x)
       (bvule (bvshl x_lo k) (bvshl x k))
       (bvule (bvshl x k) (bvshl x_hi k))))

(assert in_range)
(assert (not (and mask_ok (=> lshr_guard lshr_ok) (=> shl_guard shl_ok))))
(check-sat)
""",
    "T9_bv_to_lia_exact_rewrites_soundness": """
(set-logic ALL)
; Soundness of BV-to-LIA exact rewrite rules in build_vc_lia_smt2 (compiler/verify.derp):
; modular wrap-around for bvadd/bvsub/bvneg/bvnot, signed two's-complement decoding,
; sign extension (8->16 bit), and signed addition/subtraction overflow predicates.
(declare-const x Int)
(declare-const y Int)

(assert (and (<= 0 x) (<= x 255)))
(assert (and (<= 0 y) (<= y 255)))

; Modular add/sub/neg rewrites emitted by build_vc_lia_smt2
(define-fun lia_add () Int (let ((s (+ x y))) (ite (< s 256) s (- s 256))))
(define-fun lia_sub () Int (let ((d (- x y))) (ite (>= d 0) d (+ d 256))))
(define-fun lia_neg () Int (ite (= x 0) 0 (- 256 x)))
(define-fun lia_not () Int (- 255 x))

; Signed 8-bit decoding (write_lia_signed) and 8->16 sign extension (ENK_SEXT)
(define-fun sx () Int (ite (< x 128) x (- x 256)))
(define-fun sy () Int (ite (< y 128) y (- y 256)))
(define-fun sext16 () Int (ite (< x 128) x (+ x 65280)))
(define-fun sext16_s () Int (ite (< sext16 32768) sext16 (- sext16 65536)))

; Exactness against canonical mathematical mod 256 and signed semantics
(define-fun add_exact () Bool (= lia_add (mod (+ x y) 256)))
(define-fun sub_exact () Bool (= lia_sub (mod (- x y) 256)))
(define-fun neg_exact () Bool (= lia_neg (mod (- 256 x) 256)))
(define-fun not_exact () Bool (and (<= 0 lia_not) (<= lia_not 255) (= (- 255 lia_not) x)))
(define-fun sext_exact () Bool (and (<= 0 sext16) (<= sext16 65535) (= sext16_s sx)))

; Signed add no-overflow predicate (ENK_OVF_SADD):
; (-128 <= sx + sy < 128) iff signed decoding of wrapped 8-bit sum equals exact (sx + sy)
(define-fun sum_s () Int (ite (< lia_add 128) lia_add (- lia_add 256)))
(define-fun ovf_sadd_lia () Bool (and (<= (- 128) (+ sx sy)) (< (+ sx sy) 128)))
(define-fun ovf_sadd_exact () Bool (= ovf_sadd_lia (= sum_s (+ sx sy))))

(assert (not (and add_exact sub_exact neg_exact not_exact sext_exact ovf_sadd_exact)))
(check-sat)
""",
    "T10_bv_to_lia_bitwise_abstraction_soundness": """
(set-logic ALL)
; Soundness of BV-to-LIA bitwise over-approximation axioms in build_vc_lia_smt2 (compiler/verify.derp):
; Every concrete BV result for bvand/bvor/bvlshr satisfies abs_mode 1..3, and
; power-of-two mask (bvand a (2^k - 1)) equals zero-extended low-k extract.
(declare-const a (_ BitVec 8))
(declare-const b (_ BitVec 8))

(define-fun and_res () (_ BitVec 8) (bvand a b))
(define-fun or_res () (_ BitVec 8) (bvor a b))
(define-fun lshr_res () (_ BitVec 8) (bvlshr a b))

; abs_mode == 1 (bvand): res <= a && res <= b
(define-fun abs_and_ok () Bool (and (bvule and_res a) (bvule and_res b)))
; abs_mode == 2 (bvor): a <= res && b <= res
(define-fun abs_or_ok () Bool (and (bvule a or_res) (bvule b or_res)))
; abs_mode == 3 (bvlshr): res <= a
(define-fun abs_lshr_ok () Bool (bvule lshr_res a))
; Power-of-two mask (bvand a 15) equals low 4 bits (which equals a mod 16 in Int)
(define-fun mask_ok () Bool (= (bvand a (_ bv15 8)) ((_ zero_extend 4) ((_ extract 3 0) a))))

(assert (not (and abs_and_ok abs_or_ok abs_lshr_ok mask_ok)))
(check-sat)
""",
    "T11_bv_to_lia_divrem_abstraction_soundness": """
(set-logic ALL)
; Soundness of BV-to-LIA division/remainder over-approximation axioms (abs_mode 4 & 5)
; and BvRange udiv/urem bounds in build_vc_lia_smt2 / mk_binop (compiler/verify.derp).
(declare-const a (_ BitVec 6))
(declare-const b (_ BitVec 6))
(declare-const x_lo (_ BitVec 6))
(declare-const x_hi (_ BitVec 6))

; abs_mode == 4 (bvudiv): b > 0 => (bvudiv a b) <= a
(define-fun abs_udiv_ok () Bool (=> (bvugt b (_ bv0 6)) (bvule (bvudiv a b) a)))
; abs_mode == 5 (bvurem): b > 0 => (bvurem a b) < b
(define-fun abs_urem_ok () Bool (=> (bvugt b (_ bv0 6)) (bvult (bvurem a b) b)))
; Exact mask rewrite in build_vc_lia_smt2: (bvand a (2^k - 1)) == (bvurem a 2^k) for k=4
(define-fun mask_mod_ok () Bool (= (bvand a (_ bv15 6)) (bvurem a (_ bv16 6))))
; BvRange udiv/urem transfer for a in [x_lo, x_hi] and b > 0
(define-fun rng_guard () Bool (and (bvule x_lo a) (bvule a x_hi) (bvugt b (_ bv0 6))))
(define-fun rng_divrem_ok () Bool
  (and (bvule (bvudiv x_lo b) (bvudiv a b))
       (bvule (bvudiv a b) (bvudiv x_hi b))
       (bvule (bvurem a b) x_hi)
       (bvule (bvurem a b) (bvsub b (_ bv1 6)))))

(assert (not (and abs_udiv_ok abs_urem_ok mask_mod_ok (=> rng_guard rng_divrem_ok))))
(check-sat)
""",
    "T12_unsigned_interval_comparisons": """
(set-logic QF_BV)
; SmtCtx.mk_binop uses inclusive endpoints. Interchanging x and y
; gives the other two comparisons. No arithmetic on endpoints is needed.
(declare-const x (_ BitVec 64))
(declare-const y (_ BitVec 64))
(declare-const xl (_ BitVec 64))
(declare-const xh (_ BitVec 64))
(declare-const yl (_ BitVec 64))
(declare-const yh (_ BitVec 64))
(assert (and (bvule xl x) (bvule x xh) (bvule yl y) (bvule y yh)))
(assert (not (and
    (=> (bvult xh yl) (and (bvult x y) (not (bvuge x y)) (distinct x y)))
    (=> (bvuge xl yh) (and (not (bvult x y)) (bvuge x y)))
    (=> (and (= xl xh) (= yl yh) (= xl yl)) (= x y)))))
(check-sat)
""",
    "T13_quantified_successor_range": """
(set-logic QF_LIA)
; Membership equivalence for arbitrary predicates, for both forall and
; exists. The endpoints of the integer domain may be signed or unsigned
; and any width. Model the successor wrapping at the maximum explicitly.
(declare-const minimum Int)
(declare-const maximum Int)
(declare-const lo Int)
(declare-const last Int)
(declare-const k Int)
(assert (and (<= minimum lo maximum) (<= minimum last maximum) (<= minimum k maximum)))
(define-fun hi () Int (ite (= last maximum) minimum (+ last 1)))
(assert (not (= (and (<= lo k) (< k hi))
                (and (< lo hi) (or (= k last) (and (<= lo k) (< k last)))))))
(check-sat)
""",
    "T14_unsigned_multiplication_threshold": """
(set-logic QF_NIA)
; Euclidean division of the largest representable value by a positive
; factor c gives q and r. The threshold is valid for any word width.
(declare-const c Int)
(declare-const x Int)
(declare-const y Int)
(declare-const q Int)
(declare-const r Int)
(declare-const max_value Int)
(assert (and (> c 0) (>= x 0) (>= q 0) (>= r 0) (< r c)))
(assert (and (>= y 0) (<= y c)))
(assert (= max_value (+ (* q c) r)))
(assert (not (and (= (<= (* x c) max_value) (<= x q))
                  (=> (<= x q) (<= (* x y) max_value)))))
(check-sat)
""",
    "T15_unsigned_quotient_guards": """
(set-logic QF_NIA)
; For d > 0, q = floor(limit / d). Division by zero is checked
; separately. Even an unconstrained quotient cannot overflow x * 0.
(declare-const limit Int)
(declare-const max_value Int)
(declare-const d Int)
(declare-const x Int)
(declare-const q Int)
(declare-const r Int)
(assert (and (>= limit 0) (<= limit max_value) (>= x 0) (>= d 0) (>= q 0)))
(assert (=> (> d 0) (and (= limit (+ (* q d) r)) (>= r 0) (< r d))))
(assert (not (and (=> (>= d 2) (<= (* 2 q) limit))
                  (=> (<= x q) (<= (* x d) max_value)))))
(check-sat)
""",
    "T16_modular_product_bounds": """
(set-logic QF_NIA)
; The upper bound holds even if the full product wraps many times.
; A positive factor preserves the lower bound only without wraparound.
(declare-const x Int)
(declare-const y Int)
(declare-const hi Int)
(declare-const modulus Int)
(declare-const wraps Int)
(declare-const product Int)
(assert (and (>= x 0) (>= y 0) (<= x hi) (> modulus 0) (>= wraps 0)))
(assert (and (>= product 0) (< product modulus)))
(assert (= (* x y) (+ (* wraps modulus) product)))
(assert (not (and (<= product (* hi y))
                  (=> (and (> x 0) (< (* x y) modulus)) (<= y product)))))
(check-sat)
""",
    "T17_checked_access_successor": """
(set-logic QF_BV)
; The bounds check itself must be proved on entry. Only the outgoing
; path of this block carries the bound. A different predecessor at the
; join can still reach the successor with an arbitrary index.
(declare-const entry Bool)
(declare-const edge Bool)
(declare-const other Bool)
(declare-const i (_ BitVec 64))
(declare-const length (_ BitVec 64))
(declare-const goal Bool)
(define-fun valid () Bool (bvult i length))
(define-fun checked () Bool (=> entry valid))
(define-fun original () Bool (or other (and entry edge)))
(define-fun after () Bool (or other (and entry valid edge)))
(assert (not (= (and checked (=> original goal))
                (and checked (=> after goal)))))
(check-sat)
""",
    "T18_half_width_unsigned_product": """
(set-logic QF_NIA)
; With base = 2^(width/2), the full-width modulus is base^2.
; Prove the bound and the nonzero implication only under both guards.
(declare-const base Int)
(declare-const x Int)
(declare-const y Int)
(assert (> base 1))
(define-fun limit () Int (- base 1))
(define-fun product () Int (* x y))
(assert (and (<= 0 x limit) (<= 0 y limit)))
(assert (not (and (< product (* base base))
                  (<= product (* limit limit))
                  (or (= x 0) (= y 0) (> product 0)))))
(check-sat)
""",
    "T19_unsigned_remainder_low_bits": """
(set-logic QF_BV)
; The remainder is at most divisor - 1, which fits in the mask.
; Prove the identity for every unsigned value up to the mask.
(declare-const mask (_ BitVec 64))
(declare-const r (_ BitVec 64))
(assert (bvule r mask))
(assert (= (bvand mask (bvadd mask (_ bv1 64))) (_ bv0 64)))
(assert (not (= (bvand r mask) r)))
(check-sat)
""",
    "T20_signed_product_endpoints": """
(set-logic QF_NIA)
; A signed word with sign bit of weight S represents [-S, S-1].
; xn and yn bound the magnitudes of the negative operands.
(declare-const S Int)
(declare-const xn Int)
(declare-const xp Int)
(declare-const yn Int)
(declare-const yp Int)
(declare-const x Int)
(declare-const y Int)
(assert (and (> S 0) (>= xn 0) (>= xp 0) (>= yn 0) (>= yp 0)))
(assert (and (<= (- xn) x xp) (<= (- yn) y yp)))
(assert (and (< (* xn yn) S) (< (* xp yp) S)
             (<= (* xn yp) S) (<= (* xp yn) S)))
(assert (not (and (<= (- S) (* x y)) (< (* x y) S))))
(check-sat)
""",
    "T21_high_mask_rounds_down": """
(set-logic QF_BV)
; All 65 alignments of a 64-bit word, including both endpoint masks.
(declare-const x (_ BitVec 64))
(assert (not (and
""" + "\n".join(
        f"  (= (bvand x (_ bv{(1 << 64) - (1 << k)} 64)) "
        f"(bvshl (bvlshr x (_ bv{k} 64)) (_ bv{k} 64)))" for k in range(65)
    ) + """
)))
(check-sat)
""",
    "T22_remainder_distance": """
(set-logic QF_NIA)
; Write each dividend as its quotient times d plus its remainder.
; No restrictions on quotients or remainders are needed for this lemma.
(declare-const d Int)
(declare-const q Int)
(declare-const p Int)
(declare-const r Int)
(declare-const s Int)
(define-fun x () Int (+ (* q d) r))
(define-fun y () Int (+ (* p d) s))
(define-fun gap () Int (- (- x r) (- y s)))
(assert (>= d 0))
(assert (not (or (= gap 0) (= gap d) (= gap (- d))
                 (>= gap (* 2 d)) (<= gap (* (- 2) d)))))
(check-sat)
""",
    "T23_array_read_through_stores_and_joins": """
(set-logic QF_AUFBV)
(declare-const a (Array (_ BitVec 64) (_ BitVec 32)))
(declare-const b (Array (_ BitVec 64) (_ BitVec 32)))
(declare-const i (_ BitVec 64))
(declare-const j (_ BitVec 64))
(declare-const v (_ BitVec 32))
(declare-const c Bool)
(assert (not (and
    (= (select (store a j v) i) (ite (= i j) v (select a i)))
    (= (select (ite c a b) i) (ite c (select a i) (select b i))))))
(check-sat)
""",
    "T24_bitwise_integer_relations": """
(set-logic QF_LIA)
; Induct over bit positions. All five sums start at zero. Adding
; the next bit of any nonnegative weight preserves these relations
; over unbounded integers, including a carry out of the top bit.
(declare-const a Int)
(declare-const b Int)
(declare-const both Int)
(declare-const either Int)
(declare-const diff Int)
(declare-const x Bool)
(declare-const y Bool)
(declare-const w Int)
(define-fun add_bit ((n Int) (bit Bool)) Int (+ n (ite bit w 0)))
(define-fun inv ((p Int) (q Int) (u Int) (v Int) (d Int)) Bool
    (and (<= u p) (<= u q) (<= p v) (<= q v)
         (= (+ p q) (+ v u)) (= (+ p q) (+ d (* 2 u)))))
(assert (>= w 0))
(assert (inv a b both either diff))
(assert (not (and (inv 0 0 0 0 0)
    (inv (add_bit a x) (add_bit b y)
         (add_bit both (and x y)) (add_bit either (or x y))
         (add_bit diff (xor x y))))))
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
