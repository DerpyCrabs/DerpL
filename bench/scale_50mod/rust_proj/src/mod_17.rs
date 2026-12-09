// Module 17: buddy_alloc (Rust)
// Subsystem descriptor ring, slot table, register policy, and checksum pipeline.

#![allow(dead_code)]

use crate::mod_00::{
    PhysAddr, VirtAddr, PteFlags, CtrlReg,
    DescHeader, FrameMeta, TableStats, KernelErr,
    mix64, fnv1a_step, crc_step, checksum_desc, checksum_frame,
    validate_paddr, validate_vaddr, encode_pte, build_ctrl_reg,
    ring_next, combine_stats,
};
use crate::mod_16::mod_16_handoff;
use crate::mod_08::mod_08_handoff;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Handle17(pub u64);

impl Handle17 {
    pub fn new(raw: u64) -> Handle17 {
        Handle17(raw)
    }

    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn tag(self) -> u16 {
        ((self.0 >> 16) & 0xFFFFu64) as u16
    }

    pub fn is_valid(self) -> bool {
        self.0 != 0u64
    }

    pub fn bump(self, delta: u64) -> Handle17 {
        Handle17(self.0.wrapping_add(delta))
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Reg17(u64);

impl Reg17 {
    pub fn zero() -> Self { Self(0) }
    pub fn from_raw(v: u64) -> Self { Self(v) }
    pub fn raw(self) -> u64 { self.0 }
    pub fn enabled(self) -> bool { (self.0 & 1u64) != 0 }
    pub fn set_enabled(&mut self, v: bool) { if v { self.0 |= 1u64; } else { self.0 &= !1u64; } }
    pub fn ready(self) -> bool { ((self.0 >> 1) & 1u64) != 0 }
    pub fn set_ready(&mut self, v: bool) { if v { self.0 |= 1u64 << 1; } else { self.0 &= !(1u64 << 1); } }
    pub fn irq_en(self) -> bool { ((self.0 >> 2) & 1u64) != 0 }
    pub fn set_irq_en(&mut self, v: bool) { if v { self.0 |= 1u64 << 2; } else { self.0 &= !(1u64 << 2); } }
    pub fn err_flag(self) -> bool { ((self.0 >> 3) & 1u64) != 0 }
    pub fn set_err_flag(&mut self, v: bool) { if v { self.0 |= 1u64 << 3; } else { self.0 &= !(1u64 << 3); } }
    pub fn mode(self) -> u64 { (self.0 >> 4) & 0xFu64 }
    pub fn set_mode(&mut self, v: u64) { self.0 = (self.0 & !(0xFu64 << 4)) | ((v & 0xFu64) << 4); }
    pub fn level(self) -> u64 { (self.0 >> 8) & 0xFFu64 }
    pub fn set_level(&mut self, v: u64) { self.0 = (self.0 & !(0xFFu64 << 8)) | ((v & 0xFFu64) << 8); }
    pub fn slot_id(self) -> u64 { (self.0 >> 16) & 0xFFFFu64 }
    pub fn set_slot_id(&mut self, v: u64) { self.0 = (self.0 & !(0xFFFFu64 << 16)) | ((v & 0xFFFFu64) << 16); }
    pub fn seq(self) -> u64 { (self.0 >> 32) & 0xFFFFu64 }
    pub fn set_seq(&mut self, v: u64) { self.0 = (self.0 & !(0xFFFFu64 << 32)) | ((v & 0xFFFFu64) << 32); }
    pub fn flags(self) -> u64 { (self.0 >> 48) & 0xFFFFu64 }
    pub fn set_flags(&mut self, v: u64) { self.0 = (self.0 & !(0xFFFFu64 << 48)) | ((v & 0xFFFFu64) << 48); }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct Entry17 {
    pub handle: Handle17,
    pub hdr: DescHeader,
    pub reg: Reg17,
    pub seq: u64,
    pub weight: u32,
    pub crc: u32,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct SlotDesc17 {
    pub frame: FrameMeta,
    pub reg: Reg17,
    pub owner_tag: u32,
    pub generation: u32,
    pub digest: u64,
}

pub struct Ring17 {
    pub items: [Entry17; 16],
    pub head: usize,
    pub tail: usize,
    pub count: usize,
    pub dropped: u32,
    pub seq: u64,
}

pub struct Table17 {
    pub slots: [SlotDesc17; 16],
    pub occupied: [bool; 16],
    pub count: u32,
    pub evictions: u32,
    pub version: u64,
    pub checksum: u64,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Err17 {
    RingFull,
    RingEmpty,
    SlotBusy(u16),
    SlotMissing(u16),
    InvalidReg,
    BadEntry,
    Core(KernelErr),
}

fn map_err_17(e: Err17) -> KernelErr {
    match e {
        Err17::RingFull => KernelErr::TableFull,
        Err17::RingEmpty => KernelErr::TableEmpty,
        Err17::SlotBusy(s) => KernelErr::BadTag(s),
        Err17::SlotMissing(s) => KernelErr::OutOfRange(s as u32),
        Err17::InvalidReg => KernelErr::InvalidState,
        Err17::BadEntry => KernelErr::BadChecksum,
        Err17::Core(ke) => ke,
    }
}

fn empty_entry_17() -> Entry17 {
    Entry17 {
        handle: Handle17::new(0u64),
        hdr: DescHeader {
            paddr: PhysAddr::new(0u64),
            vaddr: VirtAddr::new(0u64),
            ctrl: CtrlReg::zero(),
            len: 0u32,
            flags: 0u32,
        },
        reg: Reg17::zero(),
        seq: 0u64,
        weight: 0u32,
        crc: 0u32,
    }
}

fn empty_slot_17() -> SlotDesc17 {
    SlotDesc17 {
        frame: FrameMeta {
            paddr: PhysAddr::new(0u64),
            pte: PteFlags::zero(),
            refcount: 0u32,
            zone_id: 0u16,
            order: 0u16,
        },
        reg: Reg17::zero(),
        owner_tag: 0u32,
        generation: 0u32,
        digest: 0u64,
    }
}

fn ring_new_17() -> Ring17 {
    let z = empty_entry_17();
    Ring17 {
        items: [z; 16],
        head: 0usize,
        tail: 0usize,
        count: 0usize,
        dropped: 0u32,
        seq: 1u64,
    }
}

fn table_new_17() -> Table17 {
    let z = empty_slot_17();
    Table17 {
        slots: [z; 16],
        occupied: [false; 16],
        count: 0u32,
        evictions: 0u32,
        version: 1u64,
        checksum: 0x2AEBC78794793D5Du64,
    }
}

fn apply_reg_policy_17(raw: u64, mode: u64, level: u64, slot_id: u64) -> Result<Reg17, Err17> {
    if mode > 15u64 || level > 255u64 {
        return Err(Err17::InvalidReg);
    }
    let mut r = Reg17::from_raw(raw);
    r.set_enabled(true);
    r.set_ready(true);
    r.set_irq_en((level & 1u64) == 0u64);
    r.set_err_flag(false);
    r.set_mode(mode & 0xFu64);
    r.set_level(level & 0xFFu64);
    r.set_slot_id(slot_id & 0xFFFFu64);
    r.set_seq(((raw >> 8).wrapping_add(level)) & 0xFFFFu64);
    r.set_flags((mode << 8) | (level & 0xFFu64));
    Ok(r)
}

fn entry_digest_17(e: Entry17) -> u64 {
    let mut h = 0x2AEBC78794793D5Du64;
    h = fnv1a_step(h, e.handle.raw());
    h = fnv1a_step(h, checksum_desc(e.hdr));
    h = fnv1a_step(h, e.reg.raw());
    h = fnv1a_step(h, e.seq);
    h = fnv1a_step(h, ((e.weight as u64) << 32) | (e.crc as u64));
    mix64(h)
}

fn make_entry_17(idx: u32, seed: u64) -> Result<Entry17, Err17> {
    let paddr = PhysAddr::new(0x00220000u64.wrapping_add((idx as u64).wrapping_mul(4096u64)));
    let valid_p = validate_paddr(paddr, 0x1000u64).map_err(Err17::Core)?;
    let vaddr = VirtAddr::new(
        0x0000_5000_0000_0000u64
            .wrapping_add(0x00220000u64 << 4)
            .wrapping_add((idx as u64).wrapping_mul(4096u64)),
    );
    let valid_v = validate_vaddr(vaddr).map_err(Err17::Core)?;
    let ctrl = build_ctrl_reg(
        ((idx as u64).wrapping_add(17u64)) & 7u64,
        16u64.wrapping_add((idx as u64) & 15u64),
        seed & 3u64,
        (seed >> 16) & 0xFFFFu64,
    )
    .map_err(Err17::Core)?;

    let reg = apply_reg_policy_17(
        seed ^ 0x3061AF5E97D0DD99u64,
        ((idx as u64).wrapping_add(17u64)) & 15u64,
        ((idx as u64).wrapping_mul(7u64).wrapping_add(17u64)) & 255u64,
        idx as u64,
    )?;

    let hdr = DescHeader {
        paddr: valid_p,
        vaddr: valid_v,
        ctrl,
        len: 4096u32.wrapping_add((idx & 7u32).wrapping_mul(64u32)),
        flags: idx.wrapping_mul(31u32).wrapping_add(17u32),
    };
    let h_val = mix64(seed ^ checksum_desc(hdr) ^ 0x2AEBC78794793D5Du64);
    let crc = crc_step(idx.wrapping_add(17u32), (h_val & 0xFFFF_FFFFu64) as u32);

    Ok(Entry17 {
        handle: Handle17::new(h_val | 1u64),
        hdr,
        reg,
        seq: (idx as u64).wrapping_add(1u64),
        weight: ((idx & 15u32).wrapping_add(1u32)).wrapping_mul(3u32),
        crc,
    })
}

fn validate_entry_17(e: Entry17) -> Result<u64, Err17> {
    if !e.handle.is_valid() {
        return Err(Err17::BadEntry);
    }
    if !e.reg.enabled() || e.reg.err_flag() {
        return Err(Err17::InvalidReg);
    }
    if e.hdr.len < 64u32 {
        return Err(Err17::BadEntry);
    }
    Ok(entry_digest_17(e))
}

fn ring_push_17(ring: &mut Ring17, entry: Entry17) -> Result<usize, Err17> {
    if ring.count >= 16usize {
        ring.dropped = ring.dropped.wrapping_add(1u32);
        return Err(Err17::RingFull);
    }
    let _ = validate_entry_17(entry)?;
    let pos = ring.tail;
    ring.items[pos] = entry;
    ring.tail = ring_next(ring.tail, 16usize);
    ring.count += 1usize;
    ring.seq = ring.seq.wrapping_add(1u64);
    Ok(pos)
}

fn ring_pop_17(ring: &mut Ring17) -> Result<Entry17, Err17> {
    if ring.count == 0usize {
        return Err(Err17::RingEmpty);
    }
    let pos = ring.head;
    let item = ring.items[pos];
    ring.head = ring_next(ring.head, 16usize);
    ring.count -= 1usize;
    Ok(item)
}

fn ring_peek_hash_17(ring: &Ring17) -> u64 {
    let mut acc = 0x3061AF5E97D0DD99u64 ^ ring.seq;
    let mut idx = ring.head;
    let mut n: usize = 0usize;
    while n < ring.count {
        acc = fnv1a_step(acc, entry_digest_17(ring.items[idx]));
        idx = ring_next(idx, 16usize);
        n += 1usize;
    }
    mix64(acc)
}

fn ring_drain_fold_17(ring: &mut Ring17, init: u64) -> Result<u64, Err17> {
    let mut acc = init;
    while ring.count > 0usize {
        let item = ring_pop_17(ring)?;
        let d = validate_entry_17(item)?;
        acc = fnv1a_step(acc, d ^ (item.weight as u64));
    }
    Ok(mix64(acc))
}

fn make_slot_17(idx: u32, entry: Entry17) -> Result<SlotDesc17, Err17> {
    let pte = encode_pte(
        entry.hdr.paddr,
        (idx & 1u32) == 0u32,
        (idx & 2u32) != 0u32,
        (idx & 4u32) != 0u32,
    )
    .map_err(Err17::Core)?;

    let frame = FrameMeta {
        paddr: entry.hdr.paddr,
        pte,
        refcount: (idx & 7u32).wrapping_add(1u32),
        zone_id: 17u16 & 15u16,
        order: (idx as u16) & 3u16,
    };
    let fsum = checksum_frame(frame);
    let dig = mix64(fsum ^ entry.reg.raw() ^ (entry.crc as u64));
    Ok(SlotDesc17 {
        frame,
        reg: entry.reg,
        owner_tag: (entry.handle.tag() as u32) | (17u32 << 16),
        generation: idx.wrapping_add(1u32),
        digest: dig,
    })
}

fn table_insert_17(tbl: &mut Table17, slot: usize, desc: SlotDesc17) -> Result<u64, Err17> {
    if slot >= 16usize {
        return Err(Err17::SlotMissing(slot as u16));
    }
    if tbl.occupied[slot] {
        return Err(Err17::SlotBusy(slot as u16));
    }
    tbl.slots[slot] = desc;
    tbl.occupied[slot] = true;
    tbl.count = tbl.count.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = mix64(tbl.checksum ^ desc.digest ^ (slot as u64));
    Ok(tbl.checksum)
}

fn table_lookup_17(tbl: &Table17, slot: usize) -> Result<SlotDesc17, Err17> {
    if slot >= 16usize || !tbl.occupied[slot] {
        return Err(Err17::SlotMissing(slot as u16));
    }
    Ok(tbl.slots[slot])
}

fn table_evict_17(tbl: &mut Table17, slot: usize) -> Result<u64, Err17> {
    if slot >= 16usize || !tbl.occupied[slot] {
        return Err(Err17::SlotMissing(slot as u16));
    }
    let old = tbl.slots[slot];
    tbl.occupied[slot] = false;
    tbl.slots[slot] = empty_slot_17();
    tbl.count = tbl.count.wrapping_sub(1u32);
    tbl.evictions = tbl.evictions.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = fnv1a_step(tbl.checksum, old.digest);
    Ok(old.digest)
}

fn table_rehash_17(tbl: &mut Table17) -> u64 {
    let mut acc = 0x2AEBC78794793D5Du64 ^ tbl.version;
    for i in 0..16usize {
        if tbl.occupied[i] {
            let s = tbl.slots[i];
            acc = fnv1a_step(acc, s.digest ^ ((s.owner_tag as u64) << 32) ^ (s.generation as u64));
        } else {
            acc = mix64(acc.wrapping_add(i as u64));
        }
    }
    tbl.checksum = mix64(acc);
    tbl.checksum
}

fn pipeline_step_17(ring: &mut Ring17, tbl: &mut Table17, seed: u64, step: u32) -> Result<u64, Err17> {
    let entry = make_entry_17(step, seed)?;
    let pos = ring_push_17(ring, entry)?;
    let slot_idx = (pos + (step as usize)) & 15usize;

    let mut evicted_hash: u64 = 0u64;
    if tbl.occupied[slot_idx] {
        evicted_hash = table_evict_17(tbl, slot_idx)?;
    }

    let slot_desc = make_slot_17(step, entry)?;
    let tbl_hash = table_insert_17(tbl, slot_idx, slot_desc)?;
    let looked = table_lookup_17(tbl, slot_idx)?;
    let ring_h = ring_peek_hash_17(ring);

    Ok(mix64(tbl_hash ^ looked.digest ^ ring_h ^ evicted_hash))
}

fn audit_subsystem_17(ring: &Ring17, tbl: &Table17) -> TableStats {
    let mut active: u32 = 0u32;
    let mut acc: u64 = tbl.checksum ^ ring_peek_hash_17(ring);
    for i in 0..16usize {
        if tbl.occupied[i] {
            active = active.wrapping_add(1u32);
            acc = fnv1a_step(acc, tbl.slots[i].digest);
        }
    }
    TableStats {
        active,
        capacity: 16u32,
        evictions: tbl.evictions,
        errors: ring.dropped,
        digest: mix64(acc),
    }
}

pub fn mod_17_handoff(val: u64, tag: u32) -> u64 {
    let mut h = mix64(val ^ 0x2AEBC78794793D5Du64);
    let c = crc_step(tag.wrapping_add(17u32), (h & 0xFFFF_FFFFu64) as u32);
    h = fnv1a_step(h, 0x3061AF5E97D0DD99u64 ^ (c as u64));
    let reg = Reg17::from_raw(h);
    let combined = reg.raw() ^ ((reg.seq() << 16) | reg.slot_id());
    mix64(combined)
}

pub fn run_mod_17(seed: u64) -> Result<u64, KernelErr> {
    let mut ring = ring_new_17();
    let mut tbl = table_new_17();
    let prev_mix = mod_16_handoff(seed, 17u32);
    let mid_mix = mod_08_handoff(prev_mix, 228u32);
    let leaf_tweak: u64 = 17u64;
    let mut acc = mix64(mid_mix ^ leaf_tweak ^ 0x2AEBC78794793D5Du64);

    for i in 0..12u32 {
        let step_h = pipeline_step_17(&mut ring, &mut tbl, acc, i).map_err(map_err_17)?;
        acc = fnv1a_step(acc, step_h);
    }

    let rehash = table_rehash_17(&mut tbl);
    let stats_before = audit_subsystem_17(&ring, &tbl);
    let drained = ring_drain_fold_17(&mut ring, acc ^ rehash).map_err(map_err_17)?;

    for i in 0..4u32 {
        let slot_idx = ((i.wrapping_mul(3u32)) & 15u32) as usize;
        if tbl.occupied[slot_idx] {
            let ev = table_evict_17(&mut tbl, slot_idx).map_err(map_err_17)?;
            acc = fnv1a_step(acc, ev);
        }
    }

    let stats_after = audit_subsystem_17(&ring, &tbl);
    let merged = combine_stats(stats_before, stats_after);
    let out = mix64(acc ^ drained ^ merged.digest ^ (merged.evictions as u64) ^ leaf_tweak);
    Ok(out)
}
