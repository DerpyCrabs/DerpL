#![no_std]
#![no_main]

use mem_gen_ffi as dl;

// The Rust harness itself must not allocate; only the DerpL heap client uses
// the freestanding provider via heap_guest.
struct NoHeap;
unsafe impl core::alloc::GlobalAlloc for NoHeap {
    unsafe fn alloc(&self, _: core::alloc::Layout) -> *mut u8 { panic!("unexpected allocation") }
    unsafe fn dealloc(&self, _: *mut u8, _: core::alloc::Layout) { panic!("unexpected deallocation") }
}
#[global_allocator]
static ALLOC: NoHeap = NoHeap;

mod heap_guest;

#[cfg(target_arch = "aarch64")]
unsafe extern "C" {
    fn psci_system_off() -> !;
}

#[cfg(target_arch = "aarch64")]
#[unsafe(no_mangle)]
pub extern "C" fn aluminos_aarch64_irq_dispatch() {
    // IRQs stay masked throughout the ABI test.
    report(b"FAIL unexpected IRQ\n");
    unsafe { psci_system_off() }
}

#[cfg(target_arch = "x86_64")]
unsafe extern "C" {
    fn x86_qemu_poweroff() -> !;
}

fn report(message: &[u8]) {
    for &byte in message {
        // QEMU debug console, configured by the test harness.
        #[cfg(target_arch = "aarch64")]
        unsafe { core::ptr::write_volatile(0x0900_0000 as *mut u32, byte.into()) }
        #[cfg(target_arch = "x86_64")]
        unsafe { core::arch::asm!("out 0xe9, al", in("al") byte, options(nostack, preserves_flags)) }
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_trap(message: *const u8, len: usize) -> ! {
    // All generated trap sites pass static literals.
    report(unsafe { core::slice::from_raw_parts(message, len) });
    panic!("DerpL trap")
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    report(b"PANIC\n");
    #[cfg(target_arch = "aarch64")]
    unsafe { psci_system_off() }
    #[cfg(target_arch = "x86_64")]
    unsafe { x86_qemu_poweroff() }
}

fn equivalent(base: u64, length: u64) -> bool {
    let end = base.checked_add(length)
        .filter(|_| length != 0 && (base | length) % 4096 == 0);
    match (end, dl::mem_range_new(base, length)) {
        (None, Err(_)) => true,
        (Some(end), Ok(range)) => {
            (range.start, range.end) == (base, end)
                && dl::mem_range_page_count(range) == length / 4096
                && dl::mem_range_contains(range, base)
                && dl::mem_range_contains(range, end - 1)
                && !dl::mem_range_contains(range, end)
        }
        _ => false,
    }
}

#[cfg_attr(target_arch = "aarch64", unsafe(export_name = "aluminos_derp_kernel_main"))]
#[cfg_attr(target_arch = "x86_64", unsafe(export_name = "aluminos_derp_x64_kernel_main"))]
pub extern "C" fn run_comparison() {
    for base in [0, 1, 4096, 0x100000, u64::MAX - 4095] {
        for length in [0, 1, 4095, 4096, 8192, u64::MAX - 4095] {
            if !equivalent(base, length) {
                report(b"FAIL\n");
                return;
            }
        }
    }
    report(b"PASS memory ABI 30 cases\n");
    heap_guest::check();
    report(b"PASS heap ABI 13 allocation failures and recovery\n");
}

// Linux's prebuilt alloc archive retains a reference even with panic=abort.
// There is no unwinding in either guest.
#[unsafe(no_mangle)]
pub extern "C" fn rust_eh_personality() -> ! { panic!("unexpected unwind") }
