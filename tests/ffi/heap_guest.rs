// The Linux-target Rust reference still uses NoHeap. Only the Derp client
// reaches these wrappers, which intercept the provider ABI at link time.
use core::sync::atomic::{AtomicUsize, Ordering::Relaxed};

#[repr(align(4096))]
struct Storage([u8; 512 * 1024]);
static mut ARENA: Storage = Storage([0; 512 * 1024]);
static CALLS: AtomicUsize = AtomicUsize::new(0);
static FAIL_AT: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" {
    fn aluminos_heap_install(storage: *mut u8, len: usize) -> bool;
    fn aluminos_heap_used() -> usize;
    fn heap_trial() -> u32;
    fn __real_realloc(p: *mut u8, bytes: usize) -> *mut u8;
    fn __real_aligned_alloc(align: usize, bytes: usize) -> *mut u8;
    fn free(p: *mut u8);
}

fn inject() -> bool {
    CALLS.fetch_add(1, Relaxed) + 1 == FAIL_AT.load(Relaxed)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __wrap_realloc(p: *mut u8, bytes: usize) -> *mut u8 {
    if bytes != 0 && inject() {
        return core::ptr::null_mut();
    }
    unsafe { __real_realloc(p, bytes) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __wrap_aligned_alloc(align: usize, bytes: usize) -> *mut u8 {
    if inject() {
        return core::ptr::null_mut();
    }
    unsafe { __real_aligned_alloc(align, bytes) }
}

pub fn check() {
    // All tests run on the boot CPU. ARENA remains mapped until shutdown.
    unsafe {
        let start = (&raw mut ARENA.0).cast::<u8>();
        let len = core::mem::size_of::<Storage>();
        assert!(!aluminos_heap_install(start.add(1), len - 1));
        assert!(!aluminos_heap_install(start, 4096));
        assert!(aluminos_heap_install(start, len));
        assert!(!aluminos_heap_install(start, len));
        assert_eq!(aluminos_heap_used(), 0);
        let p = __real_realloc(core::ptr::null_mut(), 131072);
        assert!(!p.is_null());
        p.write(123);
        let mark = aluminos_heap_used();
        assert!(mark >= 131072);
        assert!(__real_realloc(p, 131072).is_null());
        assert_eq!(aluminos_heap_used(), mark);
        assert_eq!(p.read(), 123);
        free(p);
        assert_eq!(aluminos_heap_used(), 0);
        assert!(__real_aligned_alloc(3, 12).is_null());
        assert!(__real_aligned_alloc(64, 15).is_null());
        assert_eq!(heap_trial(), 0);
        assert_eq!(aluminos_heap_used(), 0);
        let count = CALLS.load(Relaxed);
        assert_eq!(count, 13);
        let mut stages = 0u32;
        for i in 1..=count {
            FAIL_AT.store(i, Relaxed);
            CALLS.store(0, Relaxed);
            let stage = heap_trial();
            assert!((1..=7).contains(&stage));
            stages |= 1 << stage;
            assert_eq!(CALLS.load(Relaxed), i);
            assert_eq!(aluminos_heap_used(), 0);
        }
        assert_eq!(stages, 0xfe);
        FAIL_AT.store(0, Relaxed);
        assert_eq!(heap_trial(), 0);
        assert_eq!(aluminos_heap_used(), 0);
    }
}
