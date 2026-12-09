// Module 41: tty_line (Rust)
// Subsystem descriptor ring, slot table, register policy, and checksum pipeline.

#![allow(dead_code)]

use crate::mod_00::{
    PhysAddr, VirtAddr, PteFlags, CtrlReg,
    DescHeader, FrameMeta, TableStats, KernelErr,
    mix64, fnv1a_step, crc_step, checksum_desc, checksum_frame,
    validate_paddr, validate_vaddr, encode_pte, build_ctrl_reg,
    ring_next, combine_stats,
};
use crate::mod_40::mod_40_handoff;
use crate::mod_20::mod_20_handoff;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Handle41(pub u64);

impl Handle41 {
    pub fn new(raw: u64) -> Handle41 {
        Handle41(raw)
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

    pub fn bump(self, delta: u64) -> Handle41 {
        Handle41(self.0.wrapping_add(delta))
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Reg41(u64);

impl Reg41 {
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
pub struct Entry41 {
    pub handle: Handle41,
    pub hdr: DescHeader,
    pub reg: Reg41,
    pub seq: u64,
    pub weight: u32,
    pub crc: u32,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct SlotDesc41 {
    pub frame: FrameMeta,
    pub reg: Reg41,
    pub owner_tag: u32,
    pub generation: u32,
    pub digest: u64,
}

pub struct Ring41 {
    pub items: [Entry41; 16],
    pub head: usize,
    pub tail: usize,
    pub count: usize,
    pub dropped: u32,
    pub seq: u64,
}

pub struct Table41 {
    pub slots: [SlotDesc41; 16],
    pub occupied: [bool; 16],
    pub count: u32,
    pub evictions: u32,
    pub version: u64,
    pub checksum: u64,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Err41 {
    RingFull,
    RingEmpty,
    SlotBusy(u16),
    SlotMissing(u16),
    InvalidReg,
    BadEntry,
    Core(KernelErr),
}

fn map_err_41(e: Err41) -> KernelErr {
    match e {
        Err41::RingFull => KernelErr::TableFull,
        Err41::RingEmpty => KernelErr::TableEmpty,
        Err41::SlotBusy(s) => KernelErr::BadTag(s),
        Err41::SlotMissing(s) => KernelErr::OutOfRange(s as u32),
        Err41::InvalidReg => KernelErr::InvalidState,
        Err41::BadEntry => KernelErr::BadChecksum,
        Err41::Core(ke) => ke,
    }
}

fn empty_entry_41() -> Entry41 {
    Entry41 {
        handle: Handle41::new(0u64),
        hdr: DescHeader {
            paddr: PhysAddr::new(0u64),
            vaddr: VirtAddr::new(0u64),
            ctrl: CtrlReg::zero(),
            len: 0u32,
            flags: 0u32,
        },
        reg: Reg41::zero(),
        seq: 0u64,
        weight: 0u32,
        crc: 0u32,
    }
}

fn empty_slot_41() -> SlotDesc41 {
    SlotDesc41 {
        frame: FrameMeta {
            paddr: PhysAddr::new(0u64),
            pte: PteFlags::zero(),
            refcount: 0u32,
            zone_id: 0u16,
            order: 0u16,
        },
        reg: Reg41::zero(),
        owner_tag: 0u32,
        generation: 0u32,
        digest: 0u64,
    }
}

fn ring_new_41() -> Ring41 {
    let z = empty_entry_41();
    Ring41 {
        items: [z; 16],
        head: 0usize,
        tail: 0usize,
        count: 0usize,
        dropped: 0u32,
        seq: 1u64,
    }
}

fn table_new_41() -> Table41 {
    let z = empty_slot_41();
    Table41 {
        slots: [z; 16],
        occupied: [false; 16],
        count: 0u32,
        evictions: 0u32,
        version: 1u64,
        checksum: 0x3B1409C0DFE2B6B5u64,
    }
}

fn apply_reg_policy_41(raw: u64, mode: u64, level: u64, slot_id: u64) -> Result<Reg41, Err41> {
    if mode > 15u64 || level > 255u64 {
        return Err(Err41::InvalidReg);
    }
    let mut r = Reg41::from_raw(raw);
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

fn entry_digest_41(e: Entry41) -> u64 {
    let mut h = 0x3B1409C0DFE2B6B5u64;
    h = fnv1a_step(h, e.handle.raw());
    h = fnv1a_step(h, checksum_desc(e.hdr));
    h = fnv1a_step(h, e.reg.raw());
    h = fnv1a_step(h, e.seq);
    h = fnv1a_step(h, ((e.weight as u64) << 32) | (e.crc as u64));
    mix64(h)
}

fn make_entry_41(idx: u32, seed: u64) -> Result<Entry41, Err41> {
    let paddr = PhysAddr::new(0x003A0000u64.wrapping_add((idx as u64).wrapping_mul(4096u64)));
    let valid_p = validate_paddr(paddr, 0x1000u64).map_err(Err41::Core)?;
    let vaddr = VirtAddr::new(
        0x0000_5000_0000_0000u64
            .wrapping_add(0x003A0000u64 << 4)
            .wrapping_add((idx as u64).wrapping_mul(4096u64)),
    );
    let valid_v = validate_vaddr(vaddr).map_err(Err41::Core)?;
    let ctrl = build_ctrl_reg(
        ((idx as u64).wrapping_add(41u64)) & 7u64,
        16u64.wrapping_add((idx as u64) & 15u64),
        seed & 3u64,
        (seed >> 16) & 0xFFFFu64,
    )
    .map_err(Err41::Core)?;

    let reg = apply_reg_policy_41(
        seed ^ 0x04EE84C4C34933A1u64,
        ((idx as u64).wrapping_add(41u64)) & 15u64,
        ((idx as u64).wrapping_mul(7u64).wrapping_add(41u64)) & 255u64,
        idx as u64,
    )?;

    let hdr = DescHeader {
        paddr: valid_p,
        vaddr: valid_v,
        ctrl,
        len: 4096u32.wrapping_add((idx & 7u32).wrapping_mul(64u32)),
        flags: idx.wrapping_mul(31u32).wrapping_add(41u32),
    };
    let h_val = mix64(seed ^ checksum_desc(hdr) ^ 0x3B1409C0DFE2B6B5u64);
    let crc = crc_step(idx.wrapping_add(41u32), (h_val & 0xFFFF_FFFFu64) as u32);

    Ok(Entry41 {
        handle: Handle41::new(h_val | 1u64),
        hdr,
        reg,
        seq: (idx as u64).wrapping_add(1u64),
        weight: ((idx & 15u32).wrapping_add(1u32)).wrapping_mul(3u32),
        crc,
    })
}

fn validate_entry_41(e: Entry41) -> Result<u64, Err41> {
    if !e.handle.is_valid() {
        return Err(Err41::BadEntry);
    }
    if !e.reg.enabled() || e.reg.err_flag() {
        return Err(Err41::InvalidReg);
    }
    if e.hdr.len < 64u32 {
        return Err(Err41::BadEntry);
    }
    Ok(entry_digest_41(e))
}

fn ring_push_41(ring: &mut Ring41, entry: Entry41) -> Result<usize, Err41> {
    if ring.count >= 16usize {
        ring.dropped = ring.dropped.wrapping_add(1u32);
        return Err(Err41::RingFull);
    }
    let _ = validate_entry_41(entry)?;
    let pos = ring.tail;
    ring.items[pos] = entry;
    ring.tail = ring_next(ring.tail, 16usize);
    ring.count += 1usize;
    ring.seq = ring.seq.wrapping_add(1u64);
    Ok(pos)
}

fn ring_pop_41(ring: &mut Ring41) -> Result<Entry41, Err41> {
    if ring.count == 0usize {
        return Err(Err41::RingEmpty);
    }
    let pos = ring.head;
    let item = ring.items[pos];
    ring.head = ring_next(ring.head, 16usize);
    ring.count -= 1usize;
    Ok(item)
}

fn ring_peek_hash_41(ring: &Ring41) -> u64 {
    let mut acc = 0x04EE84C4C34933A1u64 ^ ring.seq;
    let mut idx = ring.head;
    let mut n: usize = 0usize;
    while n < ring.count {
        acc = fnv1a_step(acc, entry_digest_41(ring.items[idx]));
        idx = ring_next(idx, 16usize);
        n += 1usize;
    }
    mix64(acc)
}

fn ring_drain_fold_41(ring: &mut Ring41, init: u64) -> Result<u64, Err41> {
    let mut acc = init;
    while ring.count > 0usize {
        let item = ring_pop_41(ring)?;
        let d = validate_entry_41(item)?;
        acc = fnv1a_step(acc, d ^ (item.weight as u64));
    }
    Ok(mix64(acc))
}

fn make_slot_41(idx: u32, entry: Entry41) -> Result<SlotDesc41, Err41> {
    let pte = encode_pte(
        entry.hdr.paddr,
        (idx & 1u32) == 0u32,
        (idx & 2u32) != 0u32,
        (idx & 4u32) != 0u32,
    )
    .map_err(Err41::Core)?;

    let frame = FrameMeta {
        paddr: entry.hdr.paddr,
        pte,
        refcount: (idx & 7u32).wrapping_add(1u32),
        zone_id: 41u16 & 15u16,
        order: (idx as u16) & 3u16,
    };
    let fsum = checksum_frame(frame);
    let dig = mix64(fsum ^ entry.reg.raw() ^ (entry.crc as u64));
    Ok(SlotDesc41 {
        frame,
        reg: entry.reg,
        owner_tag: (entry.handle.tag() as u32) | (41u32 << 16),
        generation: idx.wrapping_add(1u32),
        digest: dig,
    })
}

fn table_insert_41(tbl: &mut Table41, slot: usize, desc: SlotDesc41) -> Result<u64, Err41> {
    if slot >= 16usize {
        return Err(Err41::SlotMissing(slot as u16));
    }
    if tbl.occupied[slot] {
        return Err(Err41::SlotBusy(slot as u16));
    }
    tbl.slots[slot] = desc;
    tbl.occupied[slot] = true;
    tbl.count = tbl.count.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = mix64(tbl.checksum ^ desc.digest ^ (slot as u64));
    Ok(tbl.checksum)
}

fn table_lookup_41(tbl: &Table41, slot: usize) -> Result<SlotDesc41, Err41> {
    if slot >= 16usize || !tbl.occupied[slot] {
        return Err(Err41::SlotMissing(slot as u16));
    }
    Ok(tbl.slots[slot])
}

fn table_evict_41(tbl: &mut Table41, slot: usize) -> Result<u64, Err41> {
    if slot >= 16usize || !tbl.occupied[slot] {
        return Err(Err41::SlotMissing(slot as u16));
    }
    let old = tbl.slots[slot];
    tbl.occupied[slot] = false;
    tbl.slots[slot] = empty_slot_41();
    tbl.count = tbl.count.wrapping_sub(1u32);
    tbl.evictions = tbl.evictions.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = fnv1a_step(tbl.checksum, old.digest);
    Ok(old.digest)
}

fn table_rehash_41(tbl: &mut Table41) -> u64 {
    let mut acc = 0x3B1409C0DFE2B6B5u64 ^ tbl.version;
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

fn pipeline_step_41(ring: &mut Ring41, tbl: &mut Table41, seed: u64, step: u32) -> Result<u64, Err41> {
    let entry = make_entry_41(step, seed)?;
    let pos = ring_push_41(ring, entry)?;
    let slot_idx = (pos + (step as usize)) & 15usize;

    let mut evicted_hash: u64 = 0u64;
    if tbl.occupied[slot_idx] {
        evicted_hash = table_evict_41(tbl, slot_idx)?;
    }

    let slot_desc = make_slot_41(step, entry)?;
    let tbl_hash = table_insert_41(tbl, slot_idx, slot_desc)?;
    let looked = table_lookup_41(tbl, slot_idx)?;
    let ring_h = ring_peek_hash_41(ring);

    Ok(mix64(tbl_hash ^ looked.digest ^ ring_h ^ evicted_hash))
}

fn audit_subsystem_41(ring: &Ring41, tbl: &Table41) -> TableStats {
    let mut active: u32 = 0u32;
    let mut acc: u64 = tbl.checksum ^ ring_peek_hash_41(ring);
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

pub fn mod_41_handoff(val: u64, tag: u32) -> u64 {
    let mut h = mix64(val ^ 0x3B1409C0DFE2B6B5u64);
    let c = crc_step(tag.wrapping_add(41u32), (h & 0xFFFF_FFFFu64) as u32);
    h = fnv1a_step(h, 0x04EE84C4C34933A1u64 ^ (c as u64));
    let reg = Reg41::from_raw(h);
    let combined = reg.raw() ^ ((reg.seq() << 16) | reg.slot_id());
    mix64(combined)
}

pub fn run_mod_41(seed: u64) -> Result<u64, KernelErr> {
    let mut ring = ring_new_41();
    let mut tbl = table_new_41();
    let prev_mix = mod_40_handoff(seed, 41u32);
    let mid_mix = mod_20_handoff(prev_mix, 540u32);
    let leaf_tweak: u64 = 41u64;
    let mut acc = mix64(mid_mix ^ leaf_tweak ^ 0x3B1409C0DFE2B6B5u64);

    for i in 0..12u32 {
        let step_h = pipeline_step_41(&mut ring, &mut tbl, acc, i).map_err(map_err_41)?;
        acc = fnv1a_step(acc, step_h);
    }

    let rehash = table_rehash_41(&mut tbl);
    let stats_before = audit_subsystem_41(&ring, &tbl);
    let drained = ring_drain_fold_41(&mut ring, acc ^ rehash).map_err(map_err_41)?;

    for i in 0..4u32 {
        let slot_idx = ((i.wrapping_mul(3u32)) & 15u32) as usize;
        if tbl.occupied[slot_idx] {
            let ev = table_evict_41(&mut tbl, slot_idx).map_err(map_err_41)?;
            acc = fnv1a_step(acc, ev);
        }
    }

    let stats_after = audit_subsystem_41(&ring, &tbl);
    let merged = combine_stats(stats_before, stats_after);
    let out = mix64(acc ^ drained ^ merged.digest ^ (merged.evictions as u64) ^ leaf_tweak);
    Ok(out)
}
