use contracts::{Counters, Event, dl_callback_unit, notify_event, read_counter};
use std::sync::atomic::{AtomicU64, Ordering};

static OBSERVED: AtomicU64 = AtomicU64::new(0);

unsafe extern "C" fn observe(event: *const Event) -> dl_callback_unit {
    // notify_event lends the event for this call.
    OBSERVED.store(unsafe { (*event).value }, Ordering::Relaxed);
    dl_callback_unit { value: 0 }
}

fn main() {
    let bank = Counters {
        tag: 1,
        flags: 2,
        data: [0; 12],
        _dl_pad_3: [0; 4],
        count: AtomicU64::new(42),
    };
    assert_eq!(read_counter(&bank), 42);
    bank.count.store(u64::MAX, Ordering::Release);
    // The callback uses the generated signature and remains valid throughout.
    unsafe { notify_event(Some(observe), read_counter(&bank)) };
    assert_eq!(OBSERVED.load(Ordering::Relaxed), u64::MAX);
    println!("PASS: Rust callback and atomic aggregate layout");
}
