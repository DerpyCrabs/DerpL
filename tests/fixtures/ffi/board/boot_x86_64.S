/* Bare-metal x86_64 PVH 32->64-bit long mode bootstrap + I/O ports + QEMU poweroff + freestanding mem*
 * Zero Rust, Zero C, 100% bare-metal x86_64 (boots directly with qemu-system-x86_64 -kernel).
 */

/* PVH ELF Note: XEN_ELFNOTE_PHYS32_ENTRY (type = 18, name = "Xen") */
.section .note.Xen, "a", @note
.align 4
    .long 4                  /* namesz: strlen("Xen") + 1 */
    .long 4                  /* descsz: 32-bit physical entry address */
    .long 18                 /* type: XEN_ELFNOTE_PHYS32_ENTRY */
    .asciz "Xen"
.align 4
    .long _start32

.section .text.boot, "ax"
.code32
.global _start32
.type _start32, @function
_start32:
    cli
    cld

    /* Set up temporary 32-bit stack */
    movl $__stack_top, %esp

    /* Build identity-mapped 4-level page tables for 0..4 GiB using 2 MiB huge pages.
     * Tables live in .boot_tables (outside .bss) so later BSS zeroing never touches them.
     */
    /* Zero 6 pages (24 KiB): pml4, pdpt, pd0, pd1, pd2, pd3 */
    movl $pml4_table, %edi
    xorl %eax, %eax
    movl $(6 * 1024), %ecx
    rep stosl

    /* PML4[0] -> pdpt_table | PRESENT | WRITABLE */
    movl $pdpt_table, %eax
    orl  $0x03, %eax
    movl %eax, pml4_table

    /* PDPT[0..3] -> pd0..pd3 | PRESENT | WRITABLE */
    movl $pd0_table, %eax
    orl  $0x03, %eax
    movl %eax, pdpt_table + 0

    movl $pd1_table, %eax
    orl  $0x03, %eax
    movl %eax, pdpt_table + 8

    movl $pd2_table, %eax
    orl  $0x03, %eax
    movl %eax, pdpt_table + 16

    movl $pd3_table, %eax
    orl  $0x03, %eax
    movl %eax, pdpt_table + 24

    /* Fill 4 * 512 = 2048 2 MiB huge-page PDEs covering 0x0000_0000 .. 0xFFFF_FFFF */
    movl $pd0_table, %edi
    xorl %eax, %eax          /* low 32 bits of physical address */
    xorl %edx, %edx          /* high 32 bits of physical address */
    movl $2048, %ecx
.Lmap_pd:
    movl %eax, %ebx
    orl  $0x83, %ebx         /* PRESENT | WRITABLE | PS (2 MiB) */
    movl %ebx, (%edi)
    movl %edx, 4(%edi)
    addl $0x200000, %eax     /* +2 MiB */
    adcl $0, %edx
    addl $8, %edi
    decl %ecx
    jnz  .Lmap_pd

    /* Load CR3 with PML4 */
    movl $pml4_table, %eax
    movl %eax, %cr3

    /* Enable PAE (bit 5) + OSFXSR (bit 9) + OSXMMEXCPT (bit 10) in CR4 */
    movl %cr4, %eax
    orl  $(1 << 5) | (1 << 9) | (1 << 10), %eax
    movl %eax, %cr4

    /* Enable Long Mode (LME = bit 8) in IA32_EFER (MSR 0xC0000080) */
    movl $0xC0000080, %ecx
    rdmsr
    orl  $(1 << 8), %eax
    wrmsr

    /* Enable Paging (PG = bit 31), Protected Mode (PE = bit 0), Monitor Coprocessor (MP = bit 1),
     * and clear EM (bit 2) for SSE */
    movl %cr0, %eax
    andl $~(1 << 2), %eax
    orl  $(1 << 31) | (1 << 0) | (1 << 1), %eax
    movl %eax, %cr0

    /* Load 64-bit GDT and far jump into 64-bit long mode */
    lgdt gdt64_ptr
    ljmp $0x08, $_start64

.code64
.global _start
.type _start, @function
_start:
_start64:
    movw $0x10, %ax
    movw %ax, %ds
    movw %ax, %es
    movw %ax, %ss
    movw %ax, %fs
    movw %ax, %gs

    /* Set 16-byte aligned 4 MiB kernel stack */
    leaq __stack_top(%rip), %rsp
    andq $-16, %rsp

    /* Zero [__bss_start, __bss_end) */
    leaq __bss_start(%rip), %rdi
    leaq __bss_end(%rip), %rcx
    subq %rdi, %rcx
    xorl %eax, %eax
    rep stosb

    /* Call pure DerpL x86_64 kernel entry */
    call aluminos_derp_x64_kernel_main

    /* Cleanly power off QEMU */
    jmp x86_qemu_poweroff

/* =========================================================================
 * x86_64 Port I/O & QEMU Poweroff Helpers
 * ========================================================================= */
.section .text, "ax"

/* void x86_outb(u16 port, u8 val) */
.global x86_outb
.type x86_outb, @function
x86_outb:
    movl %edi, %edx
    movl %esi, %eax
    outb %al, %dx
    ret

/* u8 x86_inb(u16 port) */
.global x86_inb
.type x86_inb, @function
x86_inb:
    movl %edi, %edx
    xorl %eax, %eax
    inb  %dx, %al
    ret

/* void x86_outw(u16 port, u16 val) */
.global x86_outw
.type x86_outw, @function
x86_outw:
    movl %edi, %edx
    movl %esi, %eax
    outw %ax, %dx
    ret

/* void x86_outl(u16 port, u32 val) */
.global x86_outl
.type x86_outl, @function
x86_outl:
    movl %edi, %edx
    movl %esi, %eax
    outl %eax, %dx
    ret

/* u32 x86_inl(u16 port) */
.global x86_inl
.type x86_inl, @function
x86_inl:
    movl %edi, %edx
    inl  %dx, %eax
    ret

/* void x86_qemu_poweroff(void) */
.global x86_qemu_poweroff
.type x86_qemu_poweroff, @function
x86_qemu_poweroff:
    /* QEMU q35/pc PIIX4/ICH9 ACPI S5 shutdown port 0x604 */
    movw $0x0604, %dx
    movw $0x2000, %ax
    outw %ax, %dx
    /* Fallback: Bochs/QEMU legacy port 0xB004 */
    movw $0xB004, %dx
    movw $0x2000, %ax
    outw %ax, %dx
    /* Fallback: QEMU isa-debug-exit on 0xF4 and 0x501 */
    movw $0x00F4, %dx
    movb $0x00, %al
    outb %al, %dx
    movw $0x0501, %dx
    movb $0x00, %al
    outb %al, %dx
.Lhalt:
    cli
    hlt
    jmp  .Lhalt

/* =========================================================================
 * Freestanding memcpy / memset / memmove / memcmp (System V AMD64 ABI)
 * ========================================================================= */

/* void *memcpy(void *dst, const void *src, size_t n) */
.global memcpy
.type memcpy, @function
memcpy:
    movq %rdi, %rax
    movq %rdx, %rcx
    cld
    rep movsb
    ret

/* void *memset(void *dst, int c, size_t n) */
.global memset
.type memset, @function
memset:
    movq %rdi, %r8
    movl %esi, %eax
    movq %rdx, %rcx
    cld
    rep stosb
    movq %r8, %rax
    ret

/* void *memmove(void *dst, const void *src, size_t n) */
.global memmove
.type memmove, @function
memmove:
    movq %rdi, %rax
    testq %rdx, %rdx
    jz   .Lmemmove_done
    cmpq %rsi, %rdi
    je   .Lmemmove_done
    jb   .Lmemmove_fwd
    /* dst > src: copy backwards */
    leaq -1(%rdi,%rdx), %rdi
    leaq -1(%rsi,%rdx), %rsi
    movq %rdx, %rcx
    std
    rep movsb
    cld
    ret
.Lmemmove_fwd:
    movq %rdx, %rcx
    cld
    rep movsb
.Lmemmove_done:
    ret

/* int memcmp(const void *a, const void *b, size_t n) */
.global memcmp
.type memcmp, @function
memcmp:
    xorl %eax, %eax
    testq %rdx, %rdx
    jz   .Lmemcmp_done
.Lmemcmp_loop:
    movzbl (%rdi), %ecx
    movzbl (%rsi), %r8d
    subl %r8d, %ecx
    jnz  .Lmemcmp_diff
    incq %rdi
    incq %rsi
    decq %rdx
    jnz  .Lmemcmp_loop
.Lmemcmp_done:
    ret
.Lmemcmp_diff:
    movl %ecx, %eax
    ret

/* =========================================================================
 * 64-bit GDT & Static Boot Page Tables (outside .bss)
 * ========================================================================= */
.section .rodata, "a"
.align 8
gdt64:
    .quad 0x0000000000000000 /* 0x00: null */
    .quad 0x00AF9A000000FFFF /* 0x08: 64-bit kernel code (L=1, P=1, DPL=0, RX) */
    .quad 0x00CF92000000FFFF /* 0x10: 64-bit kernel data (P=1, DPL=0, RW) */
gdt64_end:

gdt64_ptr:
    .word gdt64_end - gdt64 - 1
    .quad gdt64

.section .boot_tables, "aw", @nobits
.align 4096
pml4_table: .space 4096
pdpt_table: .space 4096
pd0_table:  .space 4096
pd1_table:  .space 4096
pd2_table:  .space 4096
pd3_table:  .space 4096
