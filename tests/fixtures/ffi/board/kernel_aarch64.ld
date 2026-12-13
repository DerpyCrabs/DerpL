/* Bare-metal aarch64 linker script for QEMU `virt` machine (-machine virt) */
ENTRY(_start)

SECTIONS
{
    /* Standard aarch64 QEMU -kernel ELF load address in RAM (0x40000000..) */
    . = 0x40080000;

    .text.boot : ALIGN(4096) {
        KEEP(*(.text.boot))
    }

    .text : ALIGN(4096) {
        *(.text .text.*)
    }

    .rodata : ALIGN(4096) {
        *(.rodata .rodata.*)
    }

    .data : ALIGN(4096) {
        *(.data .data.*)
    }

    .bss (NOLOAD) : ALIGN(16) {
        __bss_start = .;
        *(.bss .bss.*)
        *(COMMON)
        . = ALIGN(16);
        __bss_end = .;
    }

    .dma (NOLOAD) : ALIGN(4096) {
        __dma_start = .;
        . += 0x200000; /* 2 MiB 4 KiB-aligned DMA pool (IRQ state, NVMe rings/bufs, VirtIO ring + 640x480x4 FB) */
        . = ALIGN(4096);
        __dma_end = .;
    }

    .stack (NOLOAD) : ALIGN(16) {
        __stack_bottom = .;
        . += 0x400000; /* 4 MiB kernel stack */
        . = ALIGN(16);
        __stack_top = .;
    }

    /DISCARD/ : {
        *(.comment)
        *(.note.*)
        *(.eh_frame*)
    }
}
