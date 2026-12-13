/* Bare-metal aarch64 entry + PSCI SYSTEM_OFF + freestanding memory primitives */
/* Zero Rust, Zero C, 100% bare-metal aarch64 */

.section .text.boot, "ax"
.global _start
.type _start, %function
_start:
    /* Ensure SP_EL1 and enable FP/SIMD at EL1 (CPACR_EL1.FPEN = 0b11) for ARMv8/v9 KVM */
    msr  spsel, #1
    mov  x0, #(3 << 20)
    msr  cpacr_el1, x0
    isb

    /* Set 16-byte aligned kernel stack */
    adrp x0, __stack_top
    add  x0, x0, :lo12:__stack_top
    mov  sp, x0

    /* Zero [__bss_start, __bss_end) */
    adrp x0, __bss_start
    add  x0, x0, :lo12:__bss_start
    adrp x1, __bss_end
    add  x1, x1, :lo12:__bss_end
.Lbss_loop:
    cmp  x0, x1
    b.hs .Lbss_done
    str  xzr, [x0], #8
    b    .Lbss_loop
.Lbss_done:

    /* Zero [__dma_start, __dma_end) */
    adrp x0, __dma_start
    add  x0, x0, :lo12:__dma_start
    adrp x1, __dma_end
    add  x1, x1, :lo12:__dma_end
.Ldma_loop:
    cmp  x0, x1
    b.hs .Ldma_done
    stp  xzr, xzr, [x0], #16
    b    .Ldma_loop
.Ldma_done:

    /* Call pure DerpL kernel entry */
    bl   aluminos_derp_kernel_main

    /* Cleanly power off QEMU virt via PSCI SYSTEM_OFF */
    b    psci_system_off

.section .text, "ax"
.global psci_system_off
.type psci_system_off, %function
psci_system_off:
    movz x0, #0x0008
    movk x0, #0x8400, lsl #16
    hvc  #0
.Lhalt:
    wfi
    b    .Lhalt

/* Freestanding memcpy(void *dst, const void *src, size_t n) -> void * */
.global memcpy
.type memcpy, %function
memcpy:
    mov  x3, x0
    cbz  x2, .Lmemcpy_done
.Lmemcpy_loop:
    ldrb w4, [x1], #1
    strb w4, [x3], #1
    subs x2, x2, #1
    b.ne .Lmemcpy_loop
.Lmemcpy_done:
    ret

/* Freestanding memset(void *dst, int c, size_t n) -> void * */
.global memset
.type memset, %function
memset:
    mov  x3, x0
    cbz  x2, .Lmemset_done
.Lmemset_loop:
    strb w1, [x3], #1
    subs x2, x2, #1
    b.ne .Lmemset_loop
.Lmemset_done:
    ret

/* Freestanding memmove(void *dst, const void *src, size_t n) -> void * */
.global memmove
.type memmove, %function
memmove:
    cbz  x2, .Lmemmove_done
    cmp  x0, x1
    b.eq .Lmemmove_done
    b.lo .Lmemmove_fwd
    /* dst > src: copy backwards */
    add  x3, x0, x2
    add  x4, x1, x2
.Lmemmove_bwd:
    ldrb w5, [x4, #-1]!
    strb w5, [x3, #-1]!
    subs x2, x2, #1
    b.ne .Lmemmove_bwd
    ret
.Lmemmove_fwd:
    mov  x3, x0
.Lmemmove_fwd_loop:
    ldrb w5, [x1], #1
    strb w5, [x3], #1
    subs x2, x2, #1
    b.ne .Lmemmove_fwd_loop
.Lmemmove_done:
    ret

/* Freestanding memcmp(const void *a, const void *b, size_t n) -> int */
.global memcmp
.type memcmp, %function
memcmp:
    cbz  x2, .Lmemcmp_eq
.Lmemcmp_loop:
    ldrb w3, [x0], #1
    ldrb w4, [x1], #1
    subs w5, w3, w4
    b.ne .Lmemcmp_ne
    subs x2, x2, #1
    b.ne .Lmemcmp_loop
.Lmemcmp_eq:
    mov  w0, #0
    ret
.Lmemcmp_ne:
    mov  w0, w5
    ret
.global aarch64_cntp_tval_write
.type aarch64_cntp_tval_write, %function
aarch64_cntp_tval_write:
    msr  cntp_tval_el0, x0
    isb
    ret

.global aarch64_dsb_sy
.type aarch64_dsb_sy, %function
aarch64_dsb_sy:
    dsb  sy
    ret

.global aarch64_dma_base
.type aarch64_dma_base, %function
aarch64_dma_base:
    adrp x0, __dma_start
    add  x0, x0, :lo12:__dma_start
    ret

.global aarch64_mmio_read_u32
.type aarch64_mmio_read_u32, %function
aarch64_mmio_read_u32:
    ldr  w0, [x0]
    dmb  ld
    ret

.global aarch64_mmio_write_u32
.type aarch64_mmio_write_u32, %function
aarch64_mmio_write_u32:
    dmb  st
    str  w1, [x0]
    ret
