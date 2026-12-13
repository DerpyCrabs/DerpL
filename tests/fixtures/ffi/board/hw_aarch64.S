.arch armv8-a
.section .text, "ax"

/* ============================================================================
 * 1. EL1 Exception Vector Table (VBAR_EL1, 2048-byte aligned, 16 x 128B slots)
 * ============================================================================
 * TrapFrame layout (288 bytes, 16-byte aligned):
 *   +0..+232 : x0..x29
 *   +240     : x30 (LR)
 *   +248     : sp_el0
 *   +256     : elr_el1
 *   +264     : spsr_el1
 *   +272     : esr_el1
 *   +280     : far_el1
 * ============================================================================ */

.macro A64_SAVE_TRAPFRAME
    sub     sp, sp, #288
    stp     x0,  x1,  [sp, #0]
    stp     x2,  x3,  [sp, #16]
    stp     x4,  x5,  [sp, #32]
    stp     x6,  x7,  [sp, #48]
    stp     x8,  x9,  [sp, #64]
    stp     x10, x11, [sp, #80]
    stp     x12, x13, [sp, #96]
    stp     x14, x15, [sp, #112]
    stp     x16, x17, [sp, #128]
    stp     x18, x19, [sp, #144]
    stp     x20, x21, [sp, #160]
    stp     x22, x23, [sp, #176]
    stp     x24, x25, [sp, #192]
    stp     x26, x27, [sp, #208]
    stp     x28, x29, [sp, #224]
    mrs     x10, sp_el0
    stp     x30, x10, [sp, #240]
    mrs     x11, elr_el1
    mrs     x12, spsr_el1
    stp     x11, x12, [sp, #256]
    mrs     x13, esr_el1
    mrs     x14, far_el1
    stp     x13, x14, [sp, #272]
.endm

.macro A64_RESTORE_TRAPFRAME
    ldp     x11, x12, [sp, #256]
    msr     elr_el1, x11
    msr     spsr_el1, x12
    ldp     x30, x10, [sp, #240]
    msr     sp_el0, x10
    ldp     x28, x29, [sp, #224]
    ldp     x26, x27, [sp, #208]
    ldp     x24, x25, [sp, #192]
    ldp     x22, x23, [sp, #176]
    ldp     x20, x21, [sp, #160]
    ldp     x18, x19, [sp, #144]
    ldp     x16, x17, [sp, #128]
    ldp     x14, x15, [sp, #112]
    ldp     x12, x13, [sp, #96]
    ldp     x10, x11, [sp, #80]
    ldp     x8,  x9,  [sp, #64]
    ldp     x6,  x7,  [sp, #48]
    ldp     x4,  x5,  [sp, #32]
    ldp     x2,  x3,  [sp, #16]
    ldp     x0,  x1,  [sp, #0]
    add     sp, sp, #288
    eret
.endm

.macro A64_VEC_ENTRY target, slot
    .balign 128
    A64_SAVE_TRAPFRAME
    mov     x0, sp
    mov     x1, #\slot
    bl      \target
    b       .La64_trap_return
.endm

.balign 2048
.global aluminos_a64_vectors
.type aluminos_a64_vectors, %object
aluminos_a64_vectors:
    /* Group 0: Current EL with SP0 (slots 0..3) */
    A64_VEC_ENTRY aluminos_a64_sync_handler,   0
    A64_VEC_ENTRY aluminos_a64_irq_handler,    1
    A64_VEC_ENTRY aluminos_a64_irq_handler,    2
    A64_VEC_ENTRY aluminos_a64_serror_handler, 3

    /* Group 1: Current EL with SPx (slots 4..7) */
    A64_VEC_ENTRY aluminos_a64_sync_handler,   4
    A64_VEC_ENTRY aluminos_a64_irq_handler,    5
    A64_VEC_ENTRY aluminos_a64_irq_handler,    6
    A64_VEC_ENTRY aluminos_a64_serror_handler, 7

    /* Group 2: Lower EL using AArch64 (slots 8..11) */
    A64_VEC_ENTRY aluminos_a64_sync_handler,   8
    A64_VEC_ENTRY aluminos_a64_irq_handler,    9
    A64_VEC_ENTRY aluminos_a64_irq_handler,    10
    A64_VEC_ENTRY aluminos_a64_serror_handler, 11

    /* Group 3: Lower EL using AArch32 (slots 12..15) */
    A64_VEC_ENTRY aluminos_a64_sync_handler,   12
    A64_VEC_ENTRY aluminos_a64_irq_handler,    13
    A64_VEC_ENTRY aluminos_a64_irq_handler,    14
    A64_VEC_ENTRY aluminos_a64_serror_handler, 15
    .balign 128
.size aluminos_a64_vectors, .-aluminos_a64_vectors

.type .La64_trap_return, %function
.La64_trap_return:
    A64_RESTORE_TRAPFRAME

/* Default weak trap handlers so standalone objects link cleanly if overridden */
.weak aluminos_a64_sync_handler
.type aluminos_a64_sync_handler, %function
aluminos_a64_sync_handler:
    msr     daifset, #15
.La64_default_sync_halt:
    wfi
    b       .La64_default_sync_halt
.size aluminos_a64_sync_handler, .-aluminos_a64_sync_handler

.weak aluminos_a64_irq_handler
.type aluminos_a64_irq_handler, %function
aluminos_a64_irq_handler:
    ret
.size aluminos_a64_irq_handler, .-aluminos_a64_irq_handler

.weak aluminos_a64_serror_handler
.type aluminos_a64_serror_handler, %function
aluminos_a64_serror_handler:
    msr     daifset, #15
.La64_default_serror_halt:
    wfi
    b       .La64_default_serror_halt
.size aluminos_a64_serror_handler, .-aluminos_a64_serror_handler

/* void aluminos_a64_install_vectors(void) */
.global aluminos_a64_install_vectors
.type aluminos_a64_install_vectors, %function
aluminos_a64_install_vectors:
    adrp    x0, aluminos_a64_vectors
    add     x0, x0, :lo12:aluminos_a64_vectors
    msr     vbar_el1, x0
    isb
    ret
.size aluminos_a64_install_vectors, .-aluminos_a64_install_vectors

/* u64 a64_vectors_addr(void) */
.global a64_vectors_addr
.type a64_vectors_addr, %function
a64_vectors_addr:
    adrp    x0, aluminos_a64_vectors
    add     x0, x0, :lo12:aluminos_a64_vectors
    ret
.size a64_vectors_addr, .-a64_vectors_addr

.global a64_read_vbar_el1
.type a64_read_vbar_el1, %function
a64_read_vbar_el1:
    mrs     x0, vbar_el1
    ret
.size a64_read_vbar_el1, .-a64_read_vbar_el1

.global a64_dsb_sy
.type a64_dsb_sy, %function
a64_dsb_sy:
    dsb     sy
    ret
.size a64_dsb_sy, .-a64_dsb_sy

.global a64_isb
.type a64_isb, %function
a64_isb:
    isb
    ret
.size a64_isb, .-a64_isb

.global a64_irq_disable
.type a64_irq_disable, %function
a64_irq_disable:
    msr     daifset, #2
    isb
    ret
.size a64_irq_disable, .-a64_irq_disable

.global a64_irq_enable
.type a64_irq_enable, %function
a64_irq_enable:
    msr     daifclr, #2
    isb
    ret
.size a64_irq_enable, .-a64_irq_enable

.global a64_wfi
.type a64_wfi, %function
a64_wfi:
    dsb     sy
    wfi
    ret
.size a64_wfi, .-a64_wfi

.global a64_read_mpidr
.type a64_read_mpidr, %function
a64_read_mpidr:
    mrs     x0, mpidr_el1
    ret
.size a64_read_mpidr, .-a64_read_mpidr

.global a64_read_cntpct
.type a64_read_cntpct, %function
a64_read_cntpct:
    isb
    mrs     x0, cntpct_el0
    ret
.size a64_read_cntpct, .-a64_read_cntpct

.global a64_read_cntfrq
.type a64_read_cntfrq, %function
a64_read_cntfrq:
    mrs     x0, cntfrq_el0
    ret
.size a64_read_cntfrq, .-a64_read_cntfrq

.global a64_write_cntp_ctl
.type a64_write_cntp_ctl, %function
a64_write_cntp_ctl:
    msr     cntp_ctl_el0, x0
    isb
    ret
.size a64_write_cntp_ctl, .-a64_write_cntp_ctl

.global a64_mmio_read32
.type a64_mmio_read32, %function
a64_mmio_read32:
    ldr     w0, [x0]
    dmb     oshld
    ret
.size a64_mmio_read32, .-a64_mmio_read32

.global a64_mmio_write32
.type a64_mmio_write32, %function
a64_mmio_write32:
    dmb     oshst
    str     w1, [x0]
    dsb     oshst
    ret
.size a64_mmio_write32, .-a64_mmio_write32

.global a64_icc_iar1_el1_read
.type a64_icc_iar1_el1_read, %function
a64_icc_iar1_el1_read:
    mrs     x0, S3_0_C12_C12_0      /* icc_iar1_el1 */
    isb
    ret
.size a64_icc_iar1_el1_read, .-a64_icc_iar1_el1_read

.global a64_icc_eoir1_el1_write
.type a64_icc_eoir1_el1_write, %function
a64_icc_eoir1_el1_write:
    dsb     sy
    msr     S3_0_C12_C12_1, x0      /* icc_eoir1_el1 */
    isb
    ret
.size a64_icc_eoir1_el1_write, .-a64_icc_eoir1_el1_write

.global a64_icc_pmr_el1_write
.type a64_icc_pmr_el1_write, %function
a64_icc_pmr_el1_write:
    msr     S3_0_C4_C6_0, x0        /* icc_pmr_el1 */
    isb
    ret
.size a64_icc_pmr_el1_write, .-a64_icc_pmr_el1_write

.global a64_icc_igrpen1_el1_write
.type a64_icc_igrpen1_el1_write, %function
a64_icc_igrpen1_el1_write:
    msr     S3_0_C12_C12_7, x0      /* icc_igrpen1_el1 */
    isb
    ret
.size a64_icc_igrpen1_el1_write, .-a64_icc_igrpen1_el1_write

.global a64_icc_sre_el1_read
.type a64_icc_sre_el1_read, %function
a64_icc_sre_el1_read:
    mrs     x0, S3_0_C12_C12_5      /* icc_sre_el1 */
    ret
.size a64_icc_sre_el1_read, .-a64_icc_sre_el1_read

.global a64_icc_sre_el1_write
.type a64_icc_sre_el1_write, %function
a64_icc_sre_el1_write:
    msr     S3_0_C12_C12_5, x0      /* icc_sre_el1 */
    isb
    ret
.size a64_icc_sre_el1_write, .-a64_icc_sre_el1_write

.global a64_icc_ctlr_el1_read
.type a64_icc_ctlr_el1_read, %function
a64_icc_ctlr_el1_read:
    mrs     x0, S3_0_C12_C12_4      /* icc_ctlr_el1 */
    ret
.size a64_icc_ctlr_el1_read, .-a64_icc_ctlr_el1_read

.global a64_icc_ctlr_el1_write
.type a64_icc_ctlr_el1_write, %function
a64_icc_ctlr_el1_write:
    msr     S3_0_C12_C12_4, x0      /* icc_ctlr_el1 */
    isb
    ret
.size a64_icc_ctlr_el1_write, .-a64_icc_ctlr_el1_write

.global a64_icc_bpr1_el1_write
.type a64_icc_bpr1_el1_write, %function
a64_icc_bpr1_el1_write:
    msr     S3_0_C12_C12_3, x0      /* icc_bpr1_el1 */
    isb
    ret
.size a64_icc_bpr1_el1_write, .-a64_icc_bpr1_el1_write
