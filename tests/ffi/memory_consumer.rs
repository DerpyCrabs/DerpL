#![forbid(unsafe_code)]
use mem_gen_ffi as mem;

fn main() {
    assert_eq!(core::mem::size_of::<mem::PhysRange>(), 16);
    assert_eq!(core::mem::align_of::<mem::PhysRange>(), 8);
    assert_eq!(core::mem::offset_of!(mem::PhysRange, end), 8);
    assert!(mem::mem_phys_is_aligned(8192, 4096));
    assert!(!mem::mem_phys_is_page_aligned(4097));
    assert!(mem::mem_virt_is_canonical(0));
    assert!(mem::mem_virt_is_canonical_aarch64(0));
    let range = mem::mem_range_new(4096, 8192).unwrap();
    assert_eq!((range.start, range.end), (4096, 12288));
    assert_eq!(mem::mem_range_page_count(range), 2);
    assert!(mem::mem_range_contains(range, 12287));
    assert!(!mem::mem_range_contains(range, 12288));
    assert!(mem::mem_range_new(4097, 4096).is_err());
    let adjacent = mem::mem_range_new(12288, 4096).unwrap();
    assert!(!mem::mem_range_overlaps(range, adjacent));
    assert!(mem::mem_range_overlaps(range, range));
    assert_eq!(mem::mem_bitmap_words_required(65), 2);
    println!("PASS: memory ABI");
}
