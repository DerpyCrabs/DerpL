#![no_std]
#![no_main]

#[cfg(ports)]
use aluminos_memory::{PhysAddr, PhysRange};
use mem_gen_ffi as dl;

// The reference pool links alloc for optional growth. This guest exercises
// fixed capacity. Any attempted allocation must fail the test.
struct NoHeap;
unsafe impl core::alloc::GlobalAlloc for NoHeap {
    unsafe fn alloc(&self, _: core::alloc::Layout) -> *mut u8 { panic!("unexpected allocation") }
    unsafe fn dealloc(&self, _: *mut u8, _: core::alloc::Layout) { panic!("unexpected deallocation") }
}
#[global_allocator]
static ALLOC: NoHeap = NoHeap;
#[cfg(ports)]
#[allow(dead_code)]
mod firmware;
#[cfg(ports)]
mod heap_guest;

#[cfg(ports)]
unsafe extern "C" {
    fn parse_image(p: *const u8, len: usize) -> u64;
    fn lease_cycle(pages: u64, align: u64, prefix: u64) -> u64;
}

#[cfg(ports)]
#[inline(never)]
fn compare_image(data: &[u8]) -> bool {
    use firmware::{Error, Firmware};
    let expected = match Firmware::parse(data) {
        Ok(fw) => (u64::from(fw.version) << 32) | (u64::from(fw.build) << 16)
            | ((fw.loader.len() as u64) << 8) | u64::from(fw.loader[0]),
        Err(Error::Header) => 1,
        Err(Error::Truncated) => 2,
        Err(Error::Section) => 3,
        Err(Error::Loader) => 4,
        Err(Error::DmaRange) => 5,
    };
    unsafe { parse_image(data.as_ptr(), data.len()) == expected }
}

#[cfg(ports)]
fn firmware_cases() -> bool {
    let mut image = [0u8; 116];
    image[4..8].copy_from_slice(&0x0a4c5749u32.to_le_bytes());
    image[72] = 51;
    image[76] = 7;
    image[88..100].copy_from_slice(&[52,0,0,0, 1,0,0,0, 42,0,0,0]);
    image[100..].copy_from_slice(&[19,0,0,0, 8,0,0,0, 0,0,0,0, 1,2,3,4]);
    for n in 0..=image.len() {
        if !compare_image(&image[..n]) { return false; }
    }
    image[100] = 52;
    if !compare_image(&image) { return false; }
    image[4] = 0;
    compare_image(&image)
}

#[cfg(ports)]
#[inline(never)]
fn lease_cases() -> bool {
    use aluminos_memory::frames::NumericFramePool;
    let Ok(ram) = PhysRange::new(PhysAddr::new(0x101000), 65536) else { return false };
    let Ok(pool) = NumericFramePool::<16>::new(&[ram], &[]) else { return false };
    for pages in [0, 1, 4, 6, 16, 17] {
        for align in [0, 1, 2, 3, 8] {
            for prefix in [0, 1, 2, 4, 16] {
                let expected = match pool.allocate(pages, align) {
                    Err(_) => 1,
                    Ok(mut lease) => {
                        let start = lease.range().start().get();
                        let suffix = lease.split_off(prefix).map_or(0, |l| l.range().page_count());
                        (start << 16) | (lease.range().page_count() << 8) | suffix
                    }
                };
                if pool.memory_budget() != (65536, 65536) ||
                    unsafe { lease_cycle(pages, align, prefix) } != expected { return false; }
            }
        }
    }
    true
}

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

#[cfg(ports)]
#[inline(never)]
fn equivalent(base: u64, length: u64) -> bool {
    match (PhysRange::new(PhysAddr::new(base), length), dl::mem_range_new(base, length)) {
        (Ok(a), Ok(b)) => {
            a.start().get() == b.start
                && a.end().get() == b.end
                && a.page_count() == dl::mem_range_page_count(b)
                && [base, b.end - 1, b.end].iter().all(|&x|
                    a.contains(PhysAddr::new(x)) == dl::mem_range_contains(b, x))
        }
        (Err(_), Err(_)) => true,
        _ => false,
    }
}

#[cfg(not(ports))]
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
    #[cfg(ports)]
    {
        if !firmware_cases() { report(b"FAIL firmware\n"); return; }
        if !lease_cases() { report(b"FAIL leases\n"); return; }
        report(b"PASS firmware 119 cases, leases 150 cases\n");
        heap_guest::check();
        report(b"PASS heap ABI 13 allocation failures and recovery\n");
    }
}

// Linux's prebuilt alloc archive retains a reference even with panic=abort.
// There is no unwinding in either guest.
#[unsafe(no_mangle)]
pub extern "C" fn rust_eh_personality() -> ! { panic!("unexpected unwind") }
