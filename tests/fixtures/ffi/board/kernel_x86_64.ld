/* Bare-metal x86_64 PVH ELF64 linker script for QEMU q35/pc (-kernel) */
ENTRY(_start32)

PHDRS
{
    text PT_LOAD FLAGS(5); /* R | X */
    data PT_LOAD FLAGS(6); /* R | W */
    note PT_NOTE FLAGS(4); /* R */
}

SECTIONS
{
    /* Standard x86_64 physical load address at 1 MiB */
    . = 0x00100000;

    .text.boot : ALIGN(4096) {
        KEEP(*(.text.boot))
    } :text

    .text : ALIGN(4096) {
        *(.text .text.*)
    } :text

    .rodata : ALIGN(4096) {
        *(.rodata .rodata.*)
    } :text

    .note.Xen : ALIGN(4) {
        KEEP(*(.note.Xen))
    } :text :note

    .data : ALIGN(4096) {
        *(.data .data.*)
    } :data

    .boot_tables (NOLOAD) : ALIGN(4096) {
        *(.boot_tables)
    } :data

    .bss (NOLOAD) : ALIGN(16) {
        __bss_start = .;
        *(.bss .bss.*)
        *(COMMON)
        . = ALIGN(16);
        __bss_end = .;
    } :data

    .stack (NOLOAD) : ALIGN(16) {
        __stack_bottom = .;
        . += 0x400000; /* 4 MiB kernel stack */
        . = ALIGN(16);
        __stack_top = .;
    } :data

    /DISCARD/ : {
        *(.comment)
        *(.eh_frame*)
    }
}
