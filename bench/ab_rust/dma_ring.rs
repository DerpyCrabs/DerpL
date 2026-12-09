#![cfg_attr(not(test), no_std)]

#[cfg(test)]
extern crate core;

use core::mem::{align_of, size_of};
use core::sync::atomic::{AtomicU64, Ordering};

pub const PAGE_SIZE: u64 = 4096;
pub const PAGE_MASK: u64 = PAGE_SIZE - 1;
pub const MAX_TRANSFER_LEN: u32 = 4096;

/// Distinct 4 KiB-aligned DMA physical address newtype.
#[repr(transparent)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct DmaAddr(u64);

impl DmaAddr {
    /// Creates a new `DmaAddr` if `raw` is 4 KiB aligned.
    #[inline]
    pub const fn new(raw: u64) -> Option<Self> {
        if (raw & PAGE_MASK) == 0 {
            Some(Self(raw))
        } else {
            None
        }
    }

    /// Creates a `DmaAddr` from a raw physical address without checking alignment.
    #[inline]
    pub const fn from_raw(raw: u64) -> Self {
        Self(raw)
    }

    #[inline]
    pub const fn raw(self) -> u64 {
        self.0
    }

    #[inline]
    pub const fn is_aligned(self) -> bool {
        (self.0 & PAGE_MASK) == 0
    }
}

/// Hardware DMA descriptor (16 bytes, 8-byte aligned, C layout).
///
/// `ctrl` bitfield layout:
/// - `bits 0..16`:  `len` (u16, 1..=65535)
/// - `bit 16`:      `ready` (bool)
/// - `bit 17`:      `irq_on_done` (bool)
/// - `bit 18`:      `write_dir` (bool)
/// - `bits 24..40`: `tag` (u16)
/// - `bits 56..64`: `status` (u8)
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct DmaDesc {
    pub addr: DmaAddr,
    pub ctrl: u64,
}

const _: () = assert!(size_of::<DmaDesc>() == 16);
const _: () = assert!(align_of::<DmaDesc>() == 8);
const _: () = assert!(size_of::<DmaAddr>() == 8);
const _: () = assert!(align_of::<DmaAddr>() == 8);

impl DmaDesc {
    const LEN_SHIFT: u32 = 0;
    const LEN_MASK: u64 = 0xFFFF << Self::LEN_SHIFT;

    const READY_BIT: u64 = 1u64 << 16;
    const IRQ_ON_DONE_BIT: u64 = 1u64 << 17;
    const WRITE_DIR_BIT: u64 = 1u64 << 18;

    const TAG_SHIFT: u32 = 24;
    const TAG_MASK: u64 = 0xFFFF << Self::TAG_SHIFT;

    const STATUS_SHIFT: u32 = 56;
    const STATUS_MASK: u64 = 0xFF << Self::STATUS_SHIFT;

    #[inline]
    pub const fn empty() -> Self {
        Self {
            addr: DmaAddr::from_raw(0),
            ctrl: 0,
        }
    }

    #[inline]
    pub const fn new(
        addr: DmaAddr,
        len: u16,
        ready: bool,
        irq_on_done: bool,
        write_dir: bool,
        tag: u16,
        status: u8,
    ) -> Self {
        let mut ctrl = (len as u64) << Self::LEN_SHIFT;
        if ready {
            ctrl |= Self::READY_BIT;
        }
        if irq_on_done {
            ctrl |= Self::IRQ_ON_DONE_BIT;
        }
        if write_dir {
            ctrl |= Self::WRITE_DIR_BIT;
        }
        ctrl |= (tag as u64) << Self::TAG_SHIFT;
        ctrl |= (status as u64) << Self::STATUS_SHIFT;
        Self { addr, ctrl }
    }

    #[inline]
    pub const fn len(&self) -> u16 {
        ((self.ctrl & Self::LEN_MASK) >> Self::LEN_SHIFT) as u16
    }

    #[inline]
    pub fn set_len(&mut self, len: u16) {
        self.ctrl = (self.ctrl & !Self::LEN_MASK) | ((len as u64) << Self::LEN_SHIFT);
    }

    #[inline]
    pub const fn ready(&self) -> bool {
        (self.ctrl & Self::READY_BIT) != 0
    }

    #[inline]
    pub fn set_ready(&mut self, ready: bool) {
        if ready {
            self.ctrl |= Self::READY_BIT;
        } else {
            self.ctrl &= !Self::READY_BIT;
        }
    }

    #[inline]
    pub const fn irq_on_done(&self) -> bool {
        (self.ctrl & Self::IRQ_ON_DONE_BIT) != 0
    }

    #[inline]
    pub fn set_irq_on_done(&mut self, irq_on_done: bool) {
        if irq_on_done {
            self.ctrl |= Self::IRQ_ON_DONE_BIT;
        } else {
            self.ctrl &= !Self::IRQ_ON_DONE_BIT;
        }
    }

    #[inline]
    pub const fn write_dir(&self) -> bool {
        (self.ctrl & Self::WRITE_DIR_BIT) != 0
    }

    #[inline]
    pub fn set_write_dir(&mut self, write_dir: bool) {
        if write_dir {
            self.ctrl |= Self::WRITE_DIR_BIT;
        } else {
            self.ctrl &= !Self::WRITE_DIR_BIT;
        }
    }

    #[inline]
    pub const fn tag(&self) -> u16 {
        ((self.ctrl & Self::TAG_MASK) >> Self::TAG_SHIFT) as u16
    }

    #[inline]
    pub fn set_tag(&mut self, tag: u16) {
        self.ctrl = (self.ctrl & !Self::TAG_MASK) | ((tag as u64) << Self::TAG_SHIFT);
    }

    #[inline]
    pub const fn status(&self) -> u8 {
        ((self.ctrl & Self::STATUS_MASK) >> Self::STATUS_SHIFT) as u8
    }

    #[inline]
    pub fn set_status(&mut self, status: u8) {
        self.ctrl = (self.ctrl & !Self::STATUS_MASK) | ((status as u64) << Self::STATUS_SHIFT);
    }
}

/// Owned physical buffer token representing an allocated 4 KiB slot.
/// Intentionally NOT `Copy` or `Clone` to prevent duplicating ownership.
#[derive(Debug, PartialEq, Eq)]
pub struct DmaBuf {
    pub addr: DmaAddr,
    pub slot: u16,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum PoolErr {
    Exhausted,
    InvalidSlot,
    DoubleFree,
}

/// Fixed-capacity DMA buffer pool backed by a 64-bit free bitmap.
pub struct BufPool<const N: usize> {
    base_addr: DmaAddr,
    free_bitmap: u64,
    total_allocs: AtomicU64,
}

impl<const N: usize> BufPool<N> {
    pub fn new(base_addr: DmaAddr) -> Self {
        const { assert!(N > 0 && N <= 64, "BufPool capacity must be in 1..=64") };
        let initial_bitmap = if N == 64 { u64::MAX } else { (1u64 << N) - 1 };
        Self {
            base_addr,
            free_bitmap: initial_bitmap,
            total_allocs: AtomicU64::new(0),
        }
    }

    /// O(1) slot allocation using `trailing_zeros`.
    #[inline]
    pub fn alloc(&mut self) -> Result<DmaBuf, PoolErr> {
        if self.free_bitmap == 0 {
            return Err(PoolErr::Exhausted);
        }
        let slot = self.free_bitmap.trailing_zeros() as usize;
        self.free_bitmap &= !(1u64 << slot);
        self.total_allocs.fetch_add(1, Ordering::Relaxed);
        let addr = DmaAddr::from_raw(self.base_addr.raw().wrapping_add((slot as u64) * PAGE_SIZE));
        Ok(DmaBuf {
            addr,
            slot: slot as u16,
        })
    }

    /// Returns a `DmaBuf` to the pool, rejecting out-of-range, mismatched, or double-freed slots.
    #[inline]
    pub fn free(&mut self, buf: DmaBuf) -> Result<(), PoolErr> {
        let slot = buf.slot as usize;
        if slot >= N {
            return Err(PoolErr::InvalidSlot);
        }
        let expected_addr = self.base_addr.raw().wrapping_add((slot as u64) * PAGE_SIZE);
        if buf.addr.raw() != expected_addr {
            return Err(PoolErr::InvalidSlot);
        }
        let bit = 1u64 << slot;
        if (self.free_bitmap & bit) != 0 {
            return Err(PoolErr::DoubleFree);
        }
        self.free_bitmap |= bit;
        Ok(())
    }

    #[inline]
    pub fn free_count(&self) -> usize {
        self.free_bitmap.count_ones() as usize
    }

    #[inline]
    pub fn used_count(&self) -> usize {
        N - self.free_count()
    }

    #[inline]
    pub fn total_allocs(&self) -> u64 {
        self.total_allocs.load(Ordering::Relaxed)
    }

    #[inline]
    pub const fn capacity(&self) -> usize {
        N
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum RingErr {
    Pool(PoolErr),
    InvalidLen,
    RingFull,
    UnalignedAddr,
    UnknownTag,
}

struct InFlight {
    tag: u16,
    buf: DmaBuf,
}

/// Hardware DMA descriptor ring tracking up to `N` concurrent in-flight transfers.
pub struct DmaRing<const N: usize> {
    descs: [DmaDesc; N],
    in_flight: [Option<InFlight>; N],
    in_flight_count: usize,
    next_slot: usize,
    next_tag: u16,
}

impl<const N: usize> DmaRing<N> {
    pub fn new() -> Self {
        const { assert!(N > 0, "DmaRing capacity must be > 0") };
        Self {
            descs: [DmaDesc::empty(); N],
            in_flight: [const { None }; N],
            in_flight_count: 0,
            next_slot: 0,
            next_tag: 1,
        }
    }

    #[inline]
    pub fn in_flight_count(&self) -> usize {
        self.in_flight_count
    }

    #[inline]
    pub const fn capacity(&self) -> usize {
        N
    }

    #[inline]
    pub fn descriptors(&self) -> &[DmaDesc; N] {
        &self.descs
    }

    fn tag_in_use(&self, tag: u16) -> bool {
        for entry in &self.in_flight {
            if let Some(flight) = entry {
                if flight.tag == tag {
                    return true;
                }
            }
        }
        false
    }

    fn alloc_tag(&mut self) -> u16 {
        loop {
            let tag = self.next_tag;
            self.next_tag = self.next_tag.wrapping_add(1);
            if !self.tag_in_use(tag) {
                return tag;
            }
        }
    }

    fn find_free_slot(&self) -> Option<usize> {
        if self.in_flight_count >= N {
            return None;
        }
        for offset in 0..N {
            let idx = (self.next_slot + offset) % N;
            if self.in_flight[idx].is_none() {
                return Some(idx);
            }
        }
        None
    }
}

/// Submits a DMA transfer: allocates a buffer from `pool`, validates alignment,
/// length (`1..=4096`), and ring capacity, then writes the formatted `DmaDesc`.
///
/// Guarantees that any error after `pool.alloc()` returns the `DmaBuf` to `pool`
/// with zero leaked slots.
pub fn submit_transfer<const RN: usize, const PN: usize>(
    pool: &mut BufPool<PN>,
    ring: &mut DmaRing<RN>,
    addr_check: bool,
    len: u32,
    write_dir: bool,
    irq_on_done: bool,
) -> Result<u16, RingErr> {
    let buf = pool.alloc().map_err(RingErr::Pool)?;

    if addr_check && !buf.addr.is_aligned() {
        let _ = pool.free(buf);
        return Err(RingErr::UnalignedAddr);
    }

    if len == 0 || len > MAX_TRANSFER_LEN {
        let _ = pool.free(buf);
        return Err(RingErr::InvalidLen);
    }

    let slot = match ring.find_free_slot() {
        Some(idx) => idx,
        None => {
            let _ = pool.free(buf);
            return Err(RingErr::RingFull);
        }
    };

    let tag = ring.alloc_tag();
    let desc = DmaDesc::new(buf.addr, len as u16, true, irq_on_done, write_dir, tag, 0);
    ring.descs[slot] = desc;
    ring.in_flight[slot] = Some(InFlight { tag, buf });
    ring.in_flight_count += 1;
    ring.next_slot = (slot + 1) % RN;

    Ok(tag)
}

/// Completes an in-flight transfer identified by `tag`, records `hw_status` on the
/// descriptor, clears its `ready` flag, and frees the buffer slot back to `pool`.
pub fn complete_transfer<const RN: usize, const PN: usize>(
    ring: &mut DmaRing<RN>,
    pool: &mut BufPool<PN>,
    tag: u16,
    hw_status: u8,
) -> Result<u8, RingErr> {
    let mut found_idx = None;
    for (idx, entry) in ring.in_flight.iter().enumerate() {
        if let Some(flight) = entry {
            if flight.tag == tag {
                found_idx = Some(idx);
                break;
            }
        }
    }

    let idx = found_idx.ok_or(RingErr::UnknownTag)?;
    let flight = ring.in_flight[idx].take().ok_or(RingErr::UnknownTag)?;
    ring.in_flight_count -= 1;

    ring.descs[idx].set_ready(false);
    ring.descs[idx].set_status(hw_status);

    pool.free(flight.buf).map_err(RingErr::Pool)?;
    Ok(hw_status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_desc_layout_and_bitfield_roundtrip() {
        assert_eq!(size_of::<DmaDesc>(), 16);
        assert_eq!(align_of::<DmaDesc>(), 8);

        let addr = DmaAddr::new(0x0000_0001_2345_6000).expect("4 KiB aligned");
        let desc = DmaDesc::new(addr, 4096, true, true, true, 0xABCD, 0xEF);

        assert_eq!(desc.addr, addr);
        assert_eq!(desc.len(), 4096);
        assert!(desc.ready());
        assert!(desc.irq_on_done());
        assert!(desc.write_dir());
        assert_eq!(desc.tag(), 0xABCD);
        assert_eq!(desc.status(), 0xEF);

        // Verify exact bit positions in ctrl
        let expected_ctrl: u64 = (4096u64)
            | (1u64 << 16)
            | (1u64 << 17)
            | (1u64 << 18)
            | (0xABCDu64 << 24)
            | (0xEFu64 << 56);
        assert_eq!(desc.ctrl, expected_ctrl);

        // Test extreme values (all 1s in len, tag, status) and individual setters without clobbering
        let mut d = DmaDesc::new(addr, 0xFFFF, false, true, false, 0xFFFF, 0xFF);
        assert_eq!(d.len(), 0xFFFF);
        assert!(!d.ready());
        assert!(d.irq_on_done());
        assert!(!d.write_dir());
        assert_eq!(d.tag(), 0xFFFF);
        assert_eq!(d.status(), 0xFF);

        d.set_len(1);
        assert_eq!(d.len(), 1);
        assert_eq!(d.tag(), 0xFFFF);
        assert_eq!(d.status(), 0xFF);
        assert!(d.irq_on_done());

        d.set_ready(true);
        d.set_irq_on_done(false);
        d.set_write_dir(true);
        d.set_tag(0x1357);
        d.set_status(0x81);
        assert_eq!(d.len(), 1);
        assert!(d.ready());
        assert!(!d.irq_on_done());
        assert!(d.write_dir());
        assert_eq!(d.tag(), 0x1357);
        assert_eq!(d.status(), 0x81);

        // Top bit (bit 63) of status specifically
        d.set_status(0x80);
        assert_eq!(d.status(), 0x80);
        assert_eq!(d.ctrl >> 56, 0x80);
    }

    #[test]
    fn test_pool_exhaustion_reuse_and_atomic_counter() {
        let base = DmaAddr::new(0x1000_0000).unwrap();
        let mut pool = BufPool::<16>::new(base);
        assert_eq!(pool.free_count(), 16);
        assert_eq!(pool.used_count(), 0);
        assert_eq!(pool.total_allocs(), 0);

        let mut bufs = Vec::with_capacity(16);
        for i in 0..16u16 {
            let b = pool.alloc().expect("should allocate");
            assert_eq!(b.slot, i);
            assert_eq!(b.addr.raw(), base.raw() + (i as u64) * PAGE_SIZE);
            bufs.push(b);
        }
        assert_eq!(pool.free_count(), 0);
        assert_eq!(pool.total_allocs(), 16);
        assert_eq!(pool.alloc(), Err(PoolErr::Exhausted));
        assert_eq!(pool.total_allocs(), 16);

        // Free slots 7 and 3; next alloc must pick slot 3 (lowest set bit via trailing_zeros)
        let b7 = bufs.remove(7);
        let b3 = bufs.remove(3);
        pool.free(b7).unwrap();
        pool.free(b3).unwrap();
        assert_eq!(pool.free_count(), 2);

        let reused1 = pool.alloc().unwrap();
        assert_eq!(reused1.slot, 3);
        let reused2 = pool.alloc().unwrap();
        assert_eq!(reused2.slot, 7);
        assert_eq!(pool.total_allocs(), 18);
        assert_eq!(pool.alloc(), Err(PoolErr::Exhausted));

        // Reject invalid slot and double-free
        assert_eq!(
            pool.free(DmaBuf {
                addr: base,
                slot: 16
            }),
            Err(PoolErr::InvalidSlot)
        );
        assert_eq!(
            pool.free(DmaBuf {
                addr: DmaAddr::from_raw(base.raw() + 999),
                slot: 3
            }),
            Err(PoolErr::InvalidSlot)
        );

        pool.free(reused1).unwrap();
        assert_eq!(
            pool.free(DmaBuf {
                addr: DmaAddr::from_raw(base.raw() + 3 * PAGE_SIZE),
                slot: 3
            }),
            Err(PoolErr::DoubleFree)
        );

        // Free all remaining
        pool.free(reused2).unwrap();
        for b in bufs {
            pool.free(b).unwrap();
        }
        assert_eq!(pool.free_count(), 16);
        assert_eq!(pool.used_count(), 0);
    }

    #[test]
    fn test_error_rollback_zero_leaks() {
        let base = DmaAddr::new(0x2000_0000).unwrap();
        let mut pool = BufPool::<16>::new(base);
        let mut ring = DmaRing::<4>::new();

        // Invalid lengths: 0 and > 4096
        assert_eq!(
            submit_transfer(&mut pool, &mut ring, true, 0, false, true),
            Err(RingErr::InvalidLen)
        );
        assert_eq!(pool.free_count(), 16);
        assert_eq!(ring.in_flight_count(), 0);

        assert_eq!(
            submit_transfer(&mut pool, &mut ring, true, 4097, true, false),
            Err(RingErr::InvalidLen)
        );
        assert_eq!(pool.free_count(), 16);
        assert_eq!(ring.in_flight_count(), 0);

        // Fill ring completely (4 entries out of 16 pool slots)
        let mut tags = [0u16; 4];
        for i in 0..4 {
            tags[i] = submit_transfer(&mut pool, &mut ring, true, 512, false, true).unwrap();
        }
        assert_eq!(pool.free_count(), 12);
        assert_eq!(ring.in_flight_count(), 4);

        // Next submit must fail with RingFull AND not leak the allocated pool slot
        for _ in 0..10 {
            assert_eq!(
                submit_transfer(&mut pool, &mut ring, true, 128, true, true),
                Err(RingErr::RingFull)
            );
            assert_eq!(pool.free_count(), 12);
            assert_eq!(ring.in_flight_count(), 4);
        }

        // Clean up the 4 valid transfers
        for tag in tags {
            assert_eq!(complete_transfer(&mut ring, &mut pool, tag, 0), Ok(0));
        }
        assert_eq!(pool.free_count(), 16);

        // Unaligned base address with addr_check = true must roll back with zero leaks
        let mut unaligned_pool = BufPool::<8>::new(DmaAddr::from_raw(0x2000_0001));
        assert_eq!(
            submit_transfer(&mut unaligned_pool, &mut ring, true, 64, false, false),
            Err(RingErr::UnalignedAddr)
        );
        assert_eq!(unaligned_pool.free_count(), 8);
        assert_eq!(ring.in_flight_count(), 0);
    }

    #[test]
    fn test_out_of_order_submit_complete_and_duplicate_rejection() {
        let base = DmaAddr::new(0x3000_0000).unwrap();
        let mut pool = BufPool::<16>::new(base);
        let mut ring = DmaRing::<8>::new();

        let t0 = submit_transfer(&mut pool, &mut ring, true, 100, false, true).unwrap();
        let t1 = submit_transfer(&mut pool, &mut ring, true, 200, true, false).unwrap();
        let t2 = submit_transfer(&mut pool, &mut ring, true, 300, false, false).unwrap();
        let t3 = submit_transfer(&mut pool, &mut ring, true, 400, true, true).unwrap();
        let t4 = submit_transfer(&mut pool, &mut ring, true, 4096, true, true).unwrap();

        assert_eq!(pool.free_count(), 11);
        assert_eq!(ring.in_flight_count(), 5);

        // Complete out of order: t3, t0, t4, t1, t2
        assert_eq!(complete_transfer(&mut ring, &mut pool, t3, 0x01), Ok(0x01));
        assert_eq!(complete_transfer(&mut ring, &mut pool, t0, 0x02), Ok(0x02));
        // Duplicate complete on t3 and t0 must fail
        assert_eq!(
            complete_transfer(&mut ring, &mut pool, t3, 0xFF),
            Err(RingErr::UnknownTag)
        );
        assert_eq!(
            complete_transfer(&mut ring, &mut pool, t0, 0xFF),
            Err(RingErr::UnknownTag)
        );

        // Submit another while some are still in flight
        let t5 = submit_transfer(&mut pool, &mut ring, true, 64, false, true).unwrap();
        assert_eq!(ring.in_flight_count(), 4);
        assert_eq!(pool.free_count(), 12);

        assert_eq!(complete_transfer(&mut ring, &mut pool, t4, 0x80), Ok(0x80));
        assert_eq!(complete_transfer(&mut ring, &mut pool, t1, 0x00), Ok(0x00));
        assert_eq!(complete_transfer(&mut ring, &mut pool, t5, 0x55), Ok(0x55));
        assert_eq!(complete_transfer(&mut ring, &mut pool, t2, 0xFE), Ok(0xFE));

        // Duplicate complete and bogus tag
        assert_eq!(
            complete_transfer(&mut ring, &mut pool, t2, 0x00),
            Err(RingErr::UnknownTag)
        );
        assert_eq!(
            complete_transfer(&mut ring, &mut pool, 9999, 0x00),
            Err(RingErr::UnknownTag)
        );

        assert_eq!(ring.in_flight_count(), 0);
        assert_eq!(pool.free_count(), 16);
    }

    #[test]
    fn test_stress_100k_cycles() {
        let base = DmaAddr::new(0x4000_0000).unwrap();
        let mut pool = BufPool::<16>::new(base);
        let mut ring = DmaRing::<16>::new();

        const CYCLES: usize = 100_000;
        let mut in_flight_tags = [0u16; 4];

        // 25,000 batches of 4 out-of-order submits/completes = 100,000 cycles
        for batch in 0..(CYCLES / 4) {
            for k in 0..4 {
                let len = (((batch * 4 + k) % 4096) + 1) as u32;
                let write_dir = (k & 1) != 0;
                let irq = (k & 2) != 0;
                in_flight_tags[k] =
                    submit_transfer(&mut pool, &mut ring, true, len, write_dir, irq).unwrap();
            }
            // Complete in scrambled order: 2, 0, 3, 1
            for &k in &[2usize, 0, 3, 1] {
                let status = ((batch + k) & 0xFF) as u8;
                assert_eq!(
                    complete_transfer(&mut ring, &mut pool, in_flight_tags[k], status),
                    Ok(status)
                );
            }
        }

        assert_eq!(ring.in_flight_count(), 0);
        assert_eq!(pool.free_count(), 16);
        assert_eq!(pool.used_count(), 0);
        assert_eq!(pool.total_allocs(), CYCLES as u64);
    }
}
