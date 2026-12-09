#!/usr/bin/env python3
"""Deterministic generator for the 50-module (~22k LOC) OS-style benchmark.

Generates equivalent 50-module projects in:
  - derp_proj/  (mod_00.derp .. mod_49.derp + main.derp)
  - rust_proj/  (Cargo.toml + src/mod_00.rs .. src/mod_49.rs + src/main.rs)

Both binaries execute identical OS-style workloads and print the exact same
u64 checksum to stdout.
"""

from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parent
DERP_DIR = ROOT / "derp_proj"
RUST_DIR = ROOT / "rust_proj"
RUST_SRC = RUST_DIR / "src"

SUBSYSTEMS = [
    "core_types", "pmm_zone", "vmm_ptable", "iommu_dom", "nvme_sq",
    "nvme_cq", "ahci_port", "virtio_vq", "net_tx", "net_rx",
    "irq_apic", "irq_ioapic", "sched_rq", "sched_cfs", "ipc_chan",
    "ipc_ring", "slab_cache", "buddy_alloc", "blk_cache", "journal_log",
    "cap_table", "vfs_dentry", "vfs_inode", "page_cache", "swap_slot",
    "dma_pool", "pci_bar", "acpi_madt", "hpet_timer", "tsc_clock",
    "smp_ipi", "futex_wait", "rcu_epoch", "sec_audit", "crypto_hash",
    "net_ipv4", "net_tcp", "net_udp", "net_arp", "usb_xhci",
    "gpu_cmdq", "tty_line", "rtc_alarm", "watchdog", "thermal_mon",
    "power_acpi", "elf_loader", "syscall_tbl", "signal_q", "telemetry",
]

assert len(SUBSYSTEMS) == 50


def mod_const_a(k: int) -> int:
    return ((0x9E37_79B9_7F4A_7C15 ^ (k * 0xBF58_476D_1CE4_E5B9)) & 0xFFFF_FFFF_FFFF_FFFF) | 1


def mod_const_b(k: int) -> int:
    return ((0xD1B5_4A32_D192_ED03 ^ (k * 0x94D0_49BB_1331_11EB)) & 0xFFFF_FFFF_FFFF_FFFF) | 1


def mod_base_addr(k: int) -> int:
    return 0x0010_0000 + (k + 1) * 0x0001_0000


def gen_derp_mod_00() -> str:
    return """\
// Module 00: core_types (DerpLang)
// Shared OS kernel primitives, hardware bitfields, C-ABI descriptors, and checksums.

pub distinct type PhysAddr = u64;
pub distinct type VirtAddr = u64;
pub distinct type IrqVec = u32;
pub distinct type DmaTag = u64;

impl PhysAddr {
    pub fn new(raw: u64) -> PhysAddr {
        return PhysAddr(raw);
    }

    pub fn raw(self) -> u64 {
        return self.0;
    }

    pub fn is_page_aligned(self) -> bool {
        return (self.0 & 4095u64) == 0u64;
    }

    pub fn page_offset(self) -> u64 {
        return self.0 & 4095u64;
    }

    pub fn align_down(self) -> PhysAddr {
        return PhysAddr(self.0 & 0xFFFF_FFFF_FFFF_F000u64);
    }

    pub fn offset(self, delta: u64) -> PhysAddr {
        return PhysAddr(self.0 +% delta);
    }

    pub fn pfn(self) -> u64 {
        return self.0 >> 12;
    }
}

impl VirtAddr {
    pub fn new(raw: u64) -> VirtAddr {
        return VirtAddr(raw);
    }

    pub fn raw(self) -> u64 {
        return self.0;
    }

    pub fn is_canonical(self) -> bool {
        let top = self.0 >> 48;
        return top == 0u64 || top == 0xFFFFu64;
    }

    pub fn vpn_l1(self) -> u64 {
        return (self.0 >> 12) & 0x1FFu64;
    }

    pub fn vpn_l2(self) -> u64 {
        return (self.0 >> 21) & 0x1FFu64;
    }

    pub fn offset(self, delta: u64) -> VirtAddr {
        return VirtAddr(self.0 +% delta);
    }
}

impl IrqVec {
    pub fn new(v: u32) -> IrqVec {
        return IrqVec(v & 0xFFu32);
    }

    pub fn raw(self) -> u32 {
        return self.0;
    }

    pub fn is_external(self) -> bool {
        return self.0 >= 32u32;
    }

    pub fn priority(self) -> u32 {
        return self.0 >> 4;
    }
}

impl DmaTag {
    pub fn new(raw: u64) -> DmaTag {
        return DmaTag(raw);
    }

    pub fn raw(self) -> u64 {
        return self.0;
    }

    pub fn domain(self) -> u32 {
        return (self.0 >> 48) as u32;
    }

    pub fn token(self) -> u64 {
        return self.0 & 0x0000_FFFF_FFFF_FFFFu64;
    }
}

pub bitfield PteFlags(u64) {
    present:       0,
    writable:      1,
    user:          2,
    write_through: 3,
    cache_disable: 4,
    accessed:      5,
    dirty:         6,
    huge:          7,
    global:        8,
    pfn:           12..52,
    nx:            63,
}

pub bitfield CtrlReg(u64) {
    enable:      0,
    irq_en:      1,
    dma_en:      2,
    reset:       3,
    mode:        4..8,
    queue_depth: 8..16,
    priority:    16..20,
    tag:         20..36,
    status:      48..64,
}

pub bitfield CapBits(u32) {
    read:   0,
    write:  1,
    exec:   2,
    grant:  3,
    revoke: 4,
    domain: 8..16,
    epoch:  16..32,
}

@repr(C)
pub struct DescHeader {
    pub paddr: PhysAddr,
    pub vaddr: VirtAddr,
    pub ctrl: CtrlReg,
    pub len: u32,
    pub flags: u32,
}

@repr(C)
pub struct FrameMeta {
    pub paddr: PhysAddr,
    pub pte: PteFlags,
    pub refcount: u32,
    pub zone_id: u16,
    pub order: u16,
}

@repr(C)
pub struct RegionInfo {
    pub base: PhysAddr,
    pub limit: u64,
    pub caps: CapBits,
    pub irq: IrqVec,
    pub tag: DmaTag,
}

@repr(C)
pub struct PacketMeta {
    pub cookie: DmaTag,
    pub seq: u64,
    pub payload_len: u32,
    pub checksum: u32,
}

@repr(C)
pub struct TableStats {
    pub active: u32,
    pub capacity: u32,
    pub evictions: u32,
    pub errors: u32,
    pub digest: u64,
}

pub enum KernelErr {
    InvalidAddr,
    Unaligned,
    TableFull,
    TableEmpty,
    BadChecksum,
    InvalidState,
    PermDenied,
    OutOfRange(u32),
    BadTag(u16),
}

pub fn mix64(x: u64) -> u64 {
    var z = x +% 0x9E37_79B9_7F4A_7C15u64;
    z = (z ^ (z >> 30)) *% 0xBF58_476D_1CE4_E5B9u64;
    z = (z ^ (z >> 27)) *% 0x94D0_49BB_1331_11EBu64;
    return z ^ (z >> 31);
}

pub fn fnv1a_step(acc: u64, val: u64) -> u64 {
    var h = acc ^ val;
    h = h *% 0x0000_0100_0000_01B3u64;
    return h;
}

pub fn crc_step(crc: u32, word: u32) -> u32 {
    var c = crc ^ word;
    var i: u32 = 0u32;
    while i < 8u32 {
        let mask: u32 = if (c & 1u32) != 0u32 { 0xEDB8_8320u32 } else { 0u32 };
        c = (c >> 1) ^ mask;
        i = i + 1u32;
    }
    return c;
}

pub fn checksum_desc(d: DescHeader) -> u64 {
    var h = 0xCBF2_9CE4_8422_2325u64;
    h = fnv1a_step(h, d.paddr.raw());
    h = fnv1a_step(h, d.vaddr.raw());
    h = fnv1a_step(h, d.ctrl.raw());
    h = fnv1a_step(h, ((d.len as u64) << 32) | (d.flags as u64));
    return mix64(h);
}

pub fn checksum_frame(f: FrameMeta) -> u64 {
    var h = 0x8422_2325_CBF2_9CE4u64;
    h = fnv1a_step(h, f.paddr.raw());
    h = fnv1a_step(h, f.pte.raw());
    let packed: u64 = ((f.refcount as u64) << 32)
        | ((f.zone_id as u64) << 16)
        | (f.order as u64);
    h = fnv1a_step(h, packed);
    return mix64(h);
}

pub fn checksum_region(r: RegionInfo) -> u64 {
    var h = 0x1337_CAFE_BEEF_4242u64;
    h = fnv1a_step(h, r.base.raw());
    h = fnv1a_step(h, r.limit);
    h = fnv1a_step(h, ((r.caps.raw() as u64) << 32) | (r.irq.raw() as u64));
    h = fnv1a_step(h, r.tag.raw());
    return mix64(h);
}

pub fn validate_paddr(addr: PhysAddr, min_base: u64) -> Result[PhysAddr, KernelErr] {
    if addr.raw() < min_base {
        return Err(KernelErr.InvalidAddr);
    }
    if !addr.is_page_aligned() {
        return Err(KernelErr.Unaligned);
    }
    return Ok(addr);
}

pub fn validate_vaddr(addr: VirtAddr) -> Result[VirtAddr, KernelErr] {
    if addr.raw() == 0u64 {
        return Err(KernelErr.InvalidAddr);
    }
    if !addr.is_canonical() {
        return Err(KernelErr.InvalidAddr);
    }
    return Ok(addr);
}

pub fn encode_pte(paddr: PhysAddr, writable: bool, user: bool, nx: bool) -> Result[PteFlags, KernelErr] {
    let valid = try validate_paddr(paddr, 0x1000u64);
    var pte = PteFlags.zero();
    pte.set_present(true);
    pte.set_writable(writable);
    pte.set_user(user);
    pte.set_pfn(valid.pfn() & 0x000F_FFFF_FFFFu64);
    pte.set_nx(nx);
    return Ok(pte);
}

pub fn decode_pte_paddr(pte: PteFlags) -> Result[PhysAddr, KernelErr] {
    if !pte.present() {
        return Err(KernelErr.InvalidState);
    }
    return Ok(PhysAddr.new(pte.pfn() << 12));
}

pub fn build_ctrl_reg(mode: u64, depth: u64, prio: u64, tag: u64) -> Result[CtrlReg, KernelErr] {
    if depth == 0u64 || depth > 255u64 {
        return Err(KernelErr.OutOfRange(depth as u32));
    }
    if mode > 15u64 {
        return Err(KernelErr.InvalidState);
    }
    var reg = CtrlReg.zero();
    reg.set_enable(true);
    reg.set_irq_en((prio & 1u64) != 0u64);
    reg.set_dma_en(true);
    reg.set_mode(mode & 0xFu64);
    reg.set_queue_depth(depth & 0xFFu64);
    reg.set_priority(prio & 0xFu64);
    reg.set_tag(tag & 0xFFFFu64);
    reg.set_status(0x100u64 | (mode & 0xFu64));
    return Ok(reg);
}

pub fn check_cap_mask(caps: CapBits, need_write: bool, need_exec: bool) -> Result[u32, KernelErr] {
    if !caps.read() {
        return Err(KernelErr.PermDenied);
    }
    if need_write && !caps.write() {
        return Err(KernelErr.PermDenied);
    }
    if need_exec && !caps.exec() {
        return Err(KernelErr.PermDenied);
    }
    return Ok((caps.domain() << 16) | caps.epoch());
}

pub fn ring_next(idx: usize, cap: usize) -> usize {
    let next = idx + 1usize;
    if next >= cap {
        return 0usize;
    }
    return next;
}

pub fn ring_distance(head: usize, tail: usize, cap: usize) -> usize {
    if tail >= head {
        return tail - head;
    }
    return cap - head + tail;
}

pub fn combine_stats(a: TableStats, b: TableStats) -> TableStats {
    return TableStats {
        active: a.active +% b.active,
        capacity: a.capacity +% b.capacity,
        evictions: a.evictions +% b.evictions,
        errors: a.errors +% b.errors,
        digest: mix64(a.digest ^ b.digest),
    };
}

pub fn err_code(e: KernelErr) -> u64 {
    return match e {
        KernelErr.InvalidAddr => 1u64,
        KernelErr.Unaligned => 2u64,
        KernelErr.TableFull => 3u64,
        KernelErr.TableEmpty => 4u64,
        KernelErr.BadChecksum => 5u64,
        KernelErr.InvalidState => 6u64,
        KernelErr.PermDenied => 7u64,
        KernelErr.OutOfRange(v) => 100u64 +% (v as u64),
        KernelErr.BadTag(t) => 200u64 +% (t as u64),
    };
}

pub fn mod_00_handoff(val: u64, tag: u32) -> u64 {
    var acc = mix64(val ^ (tag as u64));
    let crc = crc_step(tag, (acc & 0xFFFF_FFFFu64) as u32);
    acc = fnv1a_step(acc, (crc as u64) | ((tag as u64) << 32));
    return mix64(acc);
}

pub fn run_mod_00(seed: u64) -> Result[u64, KernelErr] {
    var acc = mix64(seed +% 0x1020_3040_5060_7080u64);
    var stats = TableStats {
        active: 0u32,
        capacity: 32u32,
        evictions: 0u32,
        errors: 0u32,
        digest: acc,
    };

    for i in 0..16usize {
        let paddr = PhysAddr.new(0x0020_0000u64 +% ((i as u64) *% 4096u64));
        let vaddr = VirtAddr.new(0x0000_4000_0000_0000u64 +% ((i as u64) *% 4096u64));
        let valid_v = try validate_vaddr(vaddr);
        let pte = try encode_pte(paddr, (i & 1usize) == 0usize, (i & 2usize) != 0usize, (i & 4usize) != 0usize);
        let decoded = try decode_pte_paddr(pte);
        if decoded.raw() != paddr.raw() {
            return Err(KernelErr.BadChecksum);
        }

        let ctrl = try build_ctrl_reg((i as u64) & 7u64, 16u64 +% (i as u64), (i as u64) & 3u64, (acc & 0xFFFFu64));
        let desc = DescHeader {
            paddr: paddr,
            vaddr: valid_v,
            ctrl: ctrl,
            len: 4096u32,
            flags: (i as u32) *% 17u32,
        };
        let frame = FrameMeta {
            paddr: paddr,
            pte: pte,
            refcount: (i as u32) + 1u32,
            zone_id: (i as u16) & 3u16,
            order: 0u16,
        };

        var caps = CapBits.zero();
        caps.set_read(true);
        caps.set_write(true);
        caps.set_exec((i & 1usize) == 0usize);
        caps.set_domain((i as u32) & 0xFFu32);
        caps.set_epoch(((i as u32) + 1u32) & 0xFFFFu32);
        let cap_word = try check_cap_mask(caps, true, false);

        let region = RegionInfo {
            base: paddr,
            limit: 4096u64 *% ((i as u64) + 1u64),
            caps: caps,
            irq: IrqVec.new(32u32 + (i as u32)),
            tag: DmaTag.new(acc ^ (i as u64)),
        };

        let d_sum = checksum_desc(desc);
        let f_sum = checksum_frame(frame);
        let r_sum = checksum_region(region);
        let step_hash = mix64(d_sum ^ f_sum ^ r_sum ^ (cap_word as u64));
        acc = fnv1a_step(acc, step_hash);

        let cur = TableStats {
            active: (i as u32) + 1u32,
            capacity: 16u32,
            evictions: (i as u32) >> 2,
            errors: 0u32,
            digest: step_hash,
        };
        stats = combine_stats(stats, cur);
    }

    let final_h = mix64(acc ^ stats.digest ^ (stats.active as u64));
    return Ok(final_h);
}
"""


def gen_rust_mod_00() -> str:
    return """\
// Module 00: core_types (Rust)
// Shared OS kernel primitives, hardware bitfields, C-ABI descriptors, and checksums.

#![allow(dead_code)]

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct PhysAddr(pub u64);

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct VirtAddr(pub u64);

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct IrqVec(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct DmaTag(pub u64);

impl PhysAddr {
    pub fn new(raw: u64) -> PhysAddr {
        PhysAddr(raw)
    }

    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn is_page_aligned(self) -> bool {
        (self.0 & 4095u64) == 0u64
    }

    pub fn page_offset(self) -> u64 {
        self.0 & 4095u64
    }

    pub fn align_down(self) -> PhysAddr {
        PhysAddr(self.0 & 0xFFFF_FFFF_FFFF_F000u64)
    }

    pub fn offset(self, delta: u64) -> PhysAddr {
        PhysAddr(self.0.wrapping_add(delta))
    }

    pub fn pfn(self) -> u64 {
        self.0 >> 12
    }
}

impl VirtAddr {
    pub fn new(raw: u64) -> VirtAddr {
        VirtAddr(raw)
    }

    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn is_canonical(self) -> bool {
        let top = self.0 >> 48;
        top == 0u64 || top == 0xFFFFu64
    }

    pub fn vpn_l1(self) -> u64 {
        (self.0 >> 12) & 0x1FFu64
    }

    pub fn vpn_l2(self) -> u64 {
        (self.0 >> 21) & 0x1FFu64
    }

    pub fn offset(self, delta: u64) -> VirtAddr {
        VirtAddr(self.0.wrapping_add(delta))
    }
}

impl IrqVec {
    pub fn new(v: u32) -> IrqVec {
        IrqVec(v & 0xFFu32)
    }

    pub fn raw(self) -> u32 {
        self.0
    }

    pub fn is_external(self) -> bool {
        self.0 >= 32u32
    }

    pub fn priority(self) -> u32 {
        self.0 >> 4
    }
}

impl DmaTag {
    pub fn new(raw: u64) -> DmaTag {
        DmaTag(raw)
    }

    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn domain(self) -> u32 {
        (self.0 >> 48) as u32
    }

    pub fn token(self) -> u64 {
        self.0 & 0x0000_FFFF_FFFF_FFFFu64
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct PteFlags(u64);

impl PteFlags {
    pub fn zero() -> Self { Self(0) }
    pub fn from_raw(v: u64) -> Self { Self(v) }
    pub fn raw(self) -> u64 { self.0 }
    pub fn present(self) -> bool { (self.0 & 1u64) != 0 }
    pub fn set_present(&mut self, v: bool) { if v { self.0 |= 1u64; } else { self.0 &= !1u64; } }
    pub fn writable(self) -> bool { ((self.0 >> 1) & 1u64) != 0 }
    pub fn set_writable(&mut self, v: bool) { if v { self.0 |= 1u64 << 1; } else { self.0 &= !(1u64 << 1); } }
    pub fn user(self) -> bool { ((self.0 >> 2) & 1u64) != 0 }
    pub fn set_user(&mut self, v: bool) { if v { self.0 |= 1u64 << 2; } else { self.0 &= !(1u64 << 2); } }
    pub fn pfn(self) -> u64 { (self.0 >> 12) & 0x000F_FFFF_FFFFu64 }
    pub fn set_pfn(&mut self, v: u64) { self.0 = (self.0 & !(0x000F_FFFF_FFFFu64 << 12)) | ((v & 0x000F_FFFF_FFFFu64) << 12); }
    pub fn nx(self) -> bool { ((self.0 >> 63) & 1u64) != 0 }
    pub fn set_nx(&mut self, v: bool) { if v { self.0 |= 1u64 << 63; } else { self.0 &= !(1u64 << 63); } }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct CtrlReg(u64);

impl CtrlReg {
    pub fn zero() -> Self { Self(0) }
    pub fn from_raw(v: u64) -> Self { Self(v) }
    pub fn raw(self) -> u64 { self.0 }
    pub fn enable(self) -> bool { (self.0 & 1u64) != 0 }
    pub fn set_enable(&mut self, v: bool) { if v { self.0 |= 1u64; } else { self.0 &= !1u64; } }
    pub fn irq_en(self) -> bool { ((self.0 >> 1) & 1u64) != 0 }
    pub fn set_irq_en(&mut self, v: bool) { if v { self.0 |= 1u64 << 1; } else { self.0 &= !(1u64 << 1); } }
    pub fn dma_en(self) -> bool { ((self.0 >> 2) & 1u64) != 0 }
    pub fn set_dma_en(&mut self, v: bool) { if v { self.0 |= 1u64 << 2; } else { self.0 &= !(1u64 << 2); } }
    pub fn reset(self) -> bool { ((self.0 >> 3) & 1u64) != 0 }
    pub fn set_reset(&mut self, v: bool) { if v { self.0 |= 1u64 << 3; } else { self.0 &= !(1u64 << 3); } }
    pub fn mode(self) -> u64 { (self.0 >> 4) & 0xFu64 }
    pub fn set_mode(&mut self, v: u64) { self.0 = (self.0 & !(0xFu64 << 4)) | ((v & 0xFu64) << 4); }
    pub fn queue_depth(self) -> u64 { (self.0 >> 8) & 0xFFu64 }
    pub fn set_queue_depth(&mut self, v: u64) { self.0 = (self.0 & !(0xFFu64 << 8)) | ((v & 0xFFu64) << 8); }
    pub fn priority(self) -> u64 { (self.0 >> 16) & 0xFu64 }
    pub fn set_priority(&mut self, v: u64) { self.0 = (self.0 & !(0xFu64 << 16)) | ((v & 0xFu64) << 16); }
    pub fn tag(self) -> u64 { (self.0 >> 20) & 0xFFFFu64 }
    pub fn set_tag(&mut self, v: u64) { self.0 = (self.0 & !(0xFFFFu64 << 20)) | ((v & 0xFFFFu64) << 20); }
    pub fn status(self) -> u64 { (self.0 >> 48) & 0xFFFFu64 }
    pub fn set_status(&mut self, v: u64) { self.0 = (self.0 & !(0xFFFFu64 << 48)) | ((v & 0xFFFFu64) << 48); }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct CapBits(u32);

impl CapBits {
    pub fn zero() -> Self { Self(0) }
    pub fn from_raw(v: u32) -> Self { Self(v) }
    pub fn raw(self) -> u32 { self.0 }
    pub fn read(self) -> bool { (self.0 & 1u32) != 0 }
    pub fn set_read(&mut self, v: bool) { if v { self.0 |= 1u32; } else { self.0 &= !1u32; } }
    pub fn write(self) -> bool { ((self.0 >> 1) & 1u32) != 0 }
    pub fn set_write(&mut self, v: bool) { if v { self.0 |= 1u32 << 1; } else { self.0 &= !(1u32 << 1); } }
    pub fn exec(self) -> bool { ((self.0 >> 2) & 1u32) != 0 }
    pub fn set_exec(&mut self, v: bool) { if v { self.0 |= 1u32 << 2; } else { self.0 &= !(1u32 << 2); } }
    pub fn domain(self) -> u32 { (self.0 >> 8) & 0xFFu32 }
    pub fn set_domain(&mut self, v: u32) { self.0 = (self.0 & !(0xFFu32 << 8)) | ((v & 0xFFu32) << 8); }
    pub fn epoch(self) -> u32 { (self.0 >> 16) & 0xFFFFu32 }
    pub fn set_epoch(&mut self, v: u32) { self.0 = (self.0 & !(0xFFFFu32 << 16)) | ((v & 0xFFFFu32) << 16); }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct DescHeader {
    pub paddr: PhysAddr,
    pub vaddr: VirtAddr,
    pub ctrl: CtrlReg,
    pub len: u32,
    pub flags: u32,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct FrameMeta {
    pub paddr: PhysAddr,
    pub pte: PteFlags,
    pub refcount: u32,
    pub zone_id: u16,
    pub order: u16,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct RegionInfo {
    pub base: PhysAddr,
    pub limit: u64,
    pub caps: CapBits,
    pub irq: IrqVec,
    pub tag: DmaTag,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct PacketMeta {
    pub cookie: DmaTag,
    pub seq: u64,
    pub payload_len: u32,
    pub checksum: u32,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct TableStats {
    pub active: u32,
    pub capacity: u32,
    pub evictions: u32,
    pub errors: u32,
    pub digest: u64,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum KernelErr {
    InvalidAddr,
    Unaligned,
    TableFull,
    TableEmpty,
    BadChecksum,
    InvalidState,
    PermDenied,
    OutOfRange(u32),
    BadTag(u16),
}

pub fn mix64(x: u64) -> u64 {
    let mut z = x.wrapping_add(0x9E37_79B9_7F4A_7C15u64);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9u64);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EBu64);
    z ^ (z >> 31)
}

pub fn fnv1a_step(acc: u64, val: u64) -> u64 {
    let mut h = acc ^ val;
    h = h.wrapping_mul(0x0000_0100_0000_01B3u64);
    h
}

pub fn crc_step(crc: u32, word: u32) -> u32 {
    let mut c = crc ^ word;
    let mut i: u32 = 0u32;
    while i < 8u32 {
        let mask: u32 = if (c & 1u32) != 0u32 { 0xEDB8_8320u32 } else { 0u32 };
        c = (c >> 1) ^ mask;
        i += 1u32;
    }
    c
}

pub fn checksum_desc(d: DescHeader) -> u64 {
    let mut h = 0xCBF2_9CE4_8422_2325u64;
    h = fnv1a_step(h, d.paddr.raw());
    h = fnv1a_step(h, d.vaddr.raw());
    h = fnv1a_step(h, d.ctrl.raw());
    h = fnv1a_step(h, ((d.len as u64) << 32) | (d.flags as u64));
    mix64(h)
}

pub fn checksum_frame(f: FrameMeta) -> u64 {
    let mut h = 0x8422_2325_CBF2_9CE4u64;
    h = fnv1a_step(h, f.paddr.raw());
    h = fnv1a_step(h, f.pte.raw());
    let packed: u64 = ((f.refcount as u64) << 32)
        | ((f.zone_id as u64) << 16)
        | (f.order as u64);
    h = fnv1a_step(h, packed);
    mix64(h)
}

pub fn checksum_region(r: RegionInfo) -> u64 {
    let mut h = 0x1337_CAFE_BEEF_4242u64;
    h = fnv1a_step(h, r.base.raw());
    h = fnv1a_step(h, r.limit);
    h = fnv1a_step(h, ((r.caps.raw() as u64) << 32) | (r.irq.raw() as u64));
    h = fnv1a_step(h, r.tag.raw());
    mix64(h)
}

pub fn validate_paddr(addr: PhysAddr, min_base: u64) -> Result<PhysAddr, KernelErr> {
    if addr.raw() < min_base {
        return Err(KernelErr::InvalidAddr);
    }
    if !addr.is_page_aligned() {
        return Err(KernelErr::Unaligned);
    }
    Ok(addr)
}

pub fn validate_vaddr(addr: VirtAddr) -> Result<VirtAddr, KernelErr> {
    if addr.raw() == 0u64 {
        return Err(KernelErr::InvalidAddr);
    }
    if !addr.is_canonical() {
        return Err(KernelErr::InvalidAddr);
    }
    Ok(addr)
}

pub fn encode_pte(paddr: PhysAddr, writable: bool, user: bool, nx: bool) -> Result<PteFlags, KernelErr> {
    let valid = validate_paddr(paddr, 0x1000u64)?;
    let mut pte = PteFlags::zero();
    pte.set_present(true);
    pte.set_writable(writable);
    pte.set_user(user);
    pte.set_pfn(valid.pfn() & 0x000F_FFFF_FFFFu64);
    pte.set_nx(nx);
    Ok(pte)
}

pub fn decode_pte_paddr(pte: PteFlags) -> Result<PhysAddr, KernelErr> {
    if !pte.present() {
        return Err(KernelErr::InvalidState);
    }
    Ok(PhysAddr::new(pte.pfn() << 12))
}

pub fn build_ctrl_reg(mode: u64, depth: u64, prio: u64, tag: u64) -> Result<CtrlReg, KernelErr> {
    if depth == 0u64 || depth > 255u64 {
        return Err(KernelErr::OutOfRange(depth as u32));
    }
    if mode > 15u64 {
        return Err(KernelErr::InvalidState);
    }
    let mut reg = CtrlReg::zero();
    reg.set_enable(true);
    reg.set_irq_en((prio & 1u64) != 0u64);
    reg.set_dma_en(true);
    reg.set_mode(mode & 0xFu64);
    reg.set_queue_depth(depth & 0xFFu64);
    reg.set_priority(prio & 0xFu64);
    reg.set_tag(tag & 0xFFFFu64);
    reg.set_status(0x100u64 | (mode & 0xFu64));
    Ok(reg)
}

pub fn check_cap_mask(caps: CapBits, need_write: bool, need_exec: bool) -> Result<u32, KernelErr> {
    if !caps.read() {
        return Err(KernelErr::PermDenied);
    }
    if need_write && !caps.write() {
        return Err(KernelErr::PermDenied);
    }
    if need_exec && !caps.exec() {
        return Err(KernelErr::PermDenied);
    }
    Ok((caps.domain() << 16) | caps.epoch())
}

pub fn ring_next(idx: usize, cap: usize) -> usize {
    let next = idx + 1usize;
    if next >= cap {
        return 0usize;
    }
    next
}

pub fn ring_distance(head: usize, tail: usize, cap: usize) -> usize {
    if tail >= head {
        return tail - head;
    }
    cap - head + tail
}

pub fn combine_stats(a: TableStats, b: TableStats) -> TableStats {
    TableStats {
        active: a.active.wrapping_add(b.active),
        capacity: a.capacity.wrapping_add(b.capacity),
        evictions: a.evictions.wrapping_add(b.evictions),
        errors: a.errors.wrapping_add(b.errors),
        digest: mix64(a.digest ^ b.digest),
    }
}

pub fn err_code(e: KernelErr) -> u64 {
    match e {
        KernelErr::InvalidAddr => 1u64,
        KernelErr::Unaligned => 2u64,
        KernelErr::TableFull => 3u64,
        KernelErr::TableEmpty => 4u64,
        KernelErr::BadChecksum => 5u64,
        KernelErr::InvalidState => 6u64,
        KernelErr::PermDenied => 7u64,
        KernelErr::OutOfRange(v) => 100u64.wrapping_add(v as u64),
        KernelErr::BadTag(t) => 200u64.wrapping_add(t as u64),
    }
}

pub fn mod_00_handoff(val: u64, tag: u32) -> u64 {
    let mut acc = mix64(val ^ (tag as u64));
    let crc = crc_step(tag, (acc & 0xFFFF_FFFFu64) as u32);
    acc = fnv1a_step(acc, (crc as u64) | ((tag as u64) << 32));
    mix64(acc)
}

pub fn run_mod_00(seed: u64) -> Result<u64, KernelErr> {
    let mut acc = mix64(seed.wrapping_add(0x1020_3040_5060_7080u64));
    let mut stats = TableStats {
        active: 0u32,
        capacity: 32u32,
        evictions: 0u32,
        errors: 0u32,
        digest: acc,
    };

    for i in 0..16usize {
        let paddr = PhysAddr::new(0x0020_0000u64.wrapping_add((i as u64).wrapping_mul(4096u64)));
        let vaddr = VirtAddr::new(0x0000_4000_0000_0000u64.wrapping_add((i as u64).wrapping_mul(4096u64)));
        let valid_v = validate_vaddr(vaddr)?;
        let pte = encode_pte(paddr, (i & 1usize) == 0usize, (i & 2usize) != 0usize, (i & 4usize) != 0usize)?;
        let decoded = decode_pte_paddr(pte)?;
        if decoded.raw() != paddr.raw() {
            return Err(KernelErr::BadChecksum);
        }

        let ctrl = build_ctrl_reg((i as u64) & 7u64, 16u64.wrapping_add(i as u64), (i as u64) & 3u64, acc & 0xFFFFu64)?;
        let desc = DescHeader {
            paddr,
            vaddr: valid_v,
            ctrl,
            len: 4096u32,
            flags: (i as u32).wrapping_mul(17u32),
        };
        let frame = FrameMeta {
            paddr,
            pte,
            refcount: (i as u32) + 1u32,
            zone_id: (i as u16) & 3u16,
            order: 0u16,
        };

        let mut caps = CapBits::zero();
        caps.set_read(true);
        caps.set_write(true);
        caps.set_exec((i & 1usize) == 0usize);
        caps.set_domain((i as u32) & 0xFFu32);
        caps.set_epoch(((i as u32) + 1u32) & 0xFFFFu32);
        let cap_word = check_cap_mask(caps, true, false)?;

        let region = RegionInfo {
            base: paddr,
            limit: 4096u64.wrapping_mul((i as u64) + 1u64),
            caps,
            irq: IrqVec::new(32u32 + (i as u32)),
            tag: DmaTag::new(acc ^ (i as u64)),
        };

        let d_sum = checksum_desc(desc);
        let f_sum = checksum_frame(frame);
        let r_sum = checksum_region(region);
        let step_hash = mix64(d_sum ^ f_sum ^ r_sum ^ (cap_word as u64));
        acc = fnv1a_step(acc, step_hash);

        let cur = TableStats {
            active: (i as u32) + 1u32,
            capacity: 16u32,
            evictions: (i as u32) >> 2,
            errors: 0u32,
            digest: step_hash,
        };
        stats = combine_stats(stats, cur);
    }

    let final_h = mix64(acc ^ stats.digest ^ (stats.active as u64));
    Ok(final_h)
}
"""


def gen_derp_mod_k(k: int) -> str:
    ks = f"{k:02d}"
    prev_k = k - 1
    prev_ks = f"{prev_k:02d}"
    sub = SUBSYSTEMS[k]
    ca = f"0x{mod_const_a(k):016X}u64"
    cb = f"0x{mod_const_b(k):016X}u64"
    base = f"0x{mod_base_addr(k):08X}u64"
    has_mid = (k >= 4) and (k < 49)
    mid_k = k // 2
    mid_ks = f"{mid_k:02d}"

    extra_import = f"import mod_{mid_ks}.{{mod_{mid_ks}_handoff}};\n" if has_mid else ""
    if prev_k == 0:
        prev_import = ""
        prev_from_00 = ", mod_00_handoff"
    else:
        prev_import = f"import mod_{prev_ks}.{{mod_{prev_ks}_handoff}};\n"
        prev_from_00 = ""

    mid_call = (
        f"    let mid_mix = mod_{mid_ks}_handoff(prev_mix, {(k * 13 + 7) & 0xFFFF}u32);\n"
        if has_mid
        else "    let mid_mix = prev_mix;\n"
    )

    marker_line = (
        "    let leaf_tweak: u64 = 0x0000_0000_0000_0001u64; // BENCH_EDIT_MARKER\n"
        if k == 49
        else f"    let leaf_tweak: u64 = {k}u64;\n"
    )

    return f"""\
// Module {ks}: {sub} (DerpLang)
// Subsystem descriptor ring, slot table, register policy, and checksum pipeline.

import mod_00.{{
    PhysAddr, VirtAddr, IrqVec, DmaTag, PteFlags, CtrlReg, CapBits,
    DescHeader, FrameMeta, RegionInfo, TableStats, KernelErr,
    mix64, fnv1a_step, crc_step, checksum_desc, checksum_frame,
    validate_paddr, validate_vaddr, encode_pte, build_ctrl_reg,
    ring_next, combine_stats{prev_from_00}
}};
{prev_import}{extra_import}
pub distinct type Handle{ks} = u64;

impl Handle{ks} {{
    pub fn new(raw: u64) -> Handle{ks} {{
        return Handle{ks}(raw);
    }}

    pub fn raw(self) -> u64 {{
        return self.0;
    }}

    pub fn tag(self) -> u16 {{
        return ((self.0 >> 16) & 0xFFFFu64) as u16;
    }}

    pub fn is_valid(self) -> bool {{
        return self.0 != 0u64;
    }}

    pub fn bump(self, delta: u64) -> Handle{ks} {{
        return Handle{ks}(self.0 +% delta);
    }}
}}

pub bitfield Reg{ks}(u64) {{
    enabled:  0,
    ready:    1,
    irq_en:   2,
    err_flag: 3,
    mode:     4..8,
    level:    8..16,
    slot_id:  16..32,
    seq:      32..48,
    flags:    48..64,
}}

@repr(C)
pub struct Entry{ks} {{
    pub handle: Handle{ks},
    pub hdr: DescHeader,
    pub reg: Reg{ks},
    pub seq: u64,
    pub weight: u32,
    pub crc: u32,
}}

@repr(C)
pub struct SlotDesc{ks} {{
    pub frame: FrameMeta,
    pub reg: Reg{ks},
    pub owner_tag: u32,
    pub generation: u32,
    pub digest: u64,
}}

pub struct Ring{ks} {{
    pub items: [Entry{ks}; 16],
    pub head: usize,
    pub tail: usize,
    pub count: usize,
    pub dropped: u32,
    pub seq: u64,
}}

pub struct Table{ks} {{
    pub slots: [SlotDesc{ks}; 16],
    pub occupied: [bool; 16],
    pub count: u32,
    pub evictions: u32,
    pub version: u64,
    pub checksum: u64,
}}

pub enum Err{ks} {{
    RingFull,
    RingEmpty,
    SlotBusy(u16),
    SlotMissing(u16),
    InvalidReg,
    BadEntry,
    Core(KernelErr),
}}

fn map_err_{ks}(e: Err{ks}) -> KernelErr {{
    return match e {{
        Err{ks}.RingFull => KernelErr.TableFull,
        Err{ks}.RingEmpty => KernelErr.TableEmpty,
        Err{ks}.SlotBusy(s) => KernelErr.BadTag(s),
        Err{ks}.SlotMissing(s) => KernelErr.OutOfRange(s as u32),
        Err{ks}.InvalidReg => KernelErr.InvalidState,
        Err{ks}.BadEntry => KernelErr.BadChecksum,
        Err{ks}.Core(ke) => ke,
    }};
}}

fn empty_entry_{ks}() -> Entry{ks} {{
    return Entry{ks} {{
        handle: Handle{ks}.new(0u64),
        hdr: DescHeader {{
            paddr: PhysAddr.new(0u64),
            vaddr: VirtAddr.new(0u64),
            ctrl: CtrlReg.zero(),
            len: 0u32,
            flags: 0u32,
        }},
        reg: Reg{ks}.zero(),
        seq: 0u64,
        weight: 0u32,
        crc: 0u32,
    }};
}}

fn empty_slot_{ks}() -> SlotDesc{ks} {{
    return SlotDesc{ks} {{
        frame: FrameMeta {{
            paddr: PhysAddr.new(0u64),
            pte: PteFlags.zero(),
            refcount: 0u32,
            zone_id: 0u16,
            order: 0u16,
        }},
        reg: Reg{ks}.zero(),
        owner_tag: 0u32,
        generation: 0u32,
        digest: 0u64,
    }};
}}

fn ring_new_{ks}() -> Ring{ks} {{
    let z = empty_entry_{ks}();
    return Ring{ks} {{
        items: [z; 16],
        head: 0usize,
        tail: 0usize,
        count: 0usize,
        dropped: 0u32,
        seq: 1u64,
    }};
}}

fn table_new_{ks}() -> Table{ks} {{
    let z = empty_slot_{ks}();
    return Table{ks} {{
        slots: [z; 16],
        occupied: [false; 16],
        count: 0u32,
        evictions: 0u32,
        version: 1u64,
        checksum: {ca},
    }};
}}

fn apply_reg_policy_{ks}(raw: u64, mode: u64, level: u64, slot_id: u64) -> Result[Reg{ks}, Err{ks}] {{
    if mode > 15u64 || level > 255u64 {{
        return Err(Err{ks}.InvalidReg);
    }}
    var r = Reg{ks}.from_raw(raw);
    r.set_enabled(true);
    r.set_ready(true);
    r.set_irq_en((level & 1u64) == 0u64);
    r.set_err_flag(false);
    r.set_mode(mode & 0xFu64);
    r.set_level(level & 0xFFu64);
    r.set_slot_id(slot_id & 0xFFFFu64);
    r.set_seq(((raw >> 8) +% level) & 0xFFFFu64);
    r.set_flags((mode << 8) | (level & 0xFFu64));
    return Ok(r);
}}

fn entry_digest_{ks}(e: Entry{ks}) -> u64 {{
    var h = {ca};
    h = fnv1a_step(h, e.handle.raw());
    h = fnv1a_step(h, checksum_desc(e.hdr));
    h = fnv1a_step(h, e.reg.raw());
    h = fnv1a_step(h, e.seq);
    h = fnv1a_step(h, ((e.weight as u64) << 32) | (e.crc as u64));
    return mix64(h);
}}

fn make_entry_{ks}(idx: u32, seed: u64) -> Result[Entry{ks}, Err{ks}] {{
    let paddr = PhysAddr.new({base} +% ((idx as u64) *% 4096u64));
    let valid_p = try validate_paddr(paddr, 0x1000u64) else |e| return Err(Err{ks}.Core(e));
    let vaddr = VirtAddr.new(0x0000_5000_0000_0000u64 +% ({base} << 4) +% ((idx as u64) *% 4096u64));
    let valid_v = try validate_vaddr(vaddr) else |e| return Err(Err{ks}.Core(e));
    let ctrl = try build_ctrl_reg(
        ((idx as u64) +% {k}u64) & 7u64,
        16u64 +% ((idx as u64) & 15u64),
        (seed & 3u64),
        (seed >> 16) & 0xFFFFu64
    ) else |e| return Err(Err{ks}.Core(e));

    let reg = try apply_reg_policy_{ks}(
        seed ^ {cb},
        ((idx as u64) +% {k}u64) & 15u64,
        ((idx as u64) *% 7u64 +% {k}u64) & 255u64,
        (idx as u64)
    );

    let hdr = DescHeader {{
        paddr: valid_p,
        vaddr: valid_v,
        ctrl: ctrl,
        len: 4096u32 +% ((idx & 7u32) *% 64u32),
        flags: (idx *% 31u32) +% {k}u32,
    }};
    let h_val = mix64(seed ^ checksum_desc(hdr) ^ {ca});
    let crc = crc_step(idx +% {k}u32, (h_val & 0xFFFF_FFFFu64) as u32);

    return Ok(Entry{ks} {{
        handle: Handle{ks}.new(h_val | 1u64),
        hdr: hdr,
        reg: reg,
        seq: (idx as u64) +% 1u64,
        weight: ((idx & 15u32) +% 1u32) *% 3u32,
        crc: crc,
    }});
}}

fn validate_entry_{ks}(e: Entry{ks}) -> Result[u64, Err{ks}] {{
    if !e.handle.is_valid() {{
        return Err(Err{ks}.BadEntry);
    }}
    if !e.reg.enabled() || e.reg.err_flag() {{
        return Err(Err{ks}.InvalidReg);
    }}
    if e.hdr.len < 64u32 {{
        return Err(Err{ks}.BadEntry);
    }}
    return Ok(entry_digest_{ks}(e));
}}

fn ring_push_{ks}(inout ring: Ring{ks}, entry: Entry{ks}) -> Result[usize, Err{ks}] {{
    if ring.count >= 16usize {{
        ring.dropped = ring.dropped +% 1u32;
        return Err(Err{ks}.RingFull);
    }}
    let _ = try validate_entry_{ks}(entry);
    let pos = ring.tail;
    ring.items[pos] = entry;
    ring.tail = ring_next(ring.tail, 16usize);
    ring.count = ring.count + 1usize;
    ring.seq = ring.seq +% 1u64;
    return Ok(pos);
}}

fn ring_pop_{ks}(inout ring: Ring{ks}) -> Result[Entry{ks}, Err{ks}] {{
    if ring.count == 0usize {{
        return Err(Err{ks}.RingEmpty);
    }}
    let pos = ring.head;
    let item = ring.items[pos];
    ring.head = ring_next(ring.head, 16usize);
    ring.count = ring.count - 1usize;
    return Ok(item);
}}

fn ring_peek_hash_{ks}(ring: Ring{ks}) -> u64 {{
    var acc = {cb} ^ ring.seq;
    var idx = ring.head;
    var n: usize = 0usize;
    while n < ring.count {{
        acc = fnv1a_step(acc, entry_digest_{ks}(ring.items[idx]));
        idx = ring_next(idx, 16usize);
        n = n + 1usize;
    }}
    return mix64(acc);
}}

fn ring_drain_fold_{ks}(inout ring: Ring{ks}, init: u64) -> Result[u64, Err{ks}] {{
    var acc = init;
    while ring.count > 0usize {{
        let item = try ring_pop_{ks}(inout ring);
        let d = try validate_entry_{ks}(item);
        acc = fnv1a_step(acc, d ^ (item.weight as u64));
    }}
    return Ok(mix64(acc));
}}

fn make_slot_{ks}(idx: u32, entry: Entry{ks}) -> Result[SlotDesc{ks}, Err{ks}] {{
    let pte = try encode_pte(
        entry.hdr.paddr,
        (idx & 1u32) == 0u32,
        (idx & 2u32) != 0u32,
        (idx & 4u32) != 0u32
    ) else |e| return Err(Err{ks}.Core(e));

    let frame = FrameMeta {{
        paddr: entry.hdr.paddr,
        pte: pte,
        refcount: (idx & 7u32) +% 1u32,
        zone_id: ({k}u16 & 15u16),
        order: (idx as u16) & 3u16,
    }};
    let fsum = checksum_frame(frame);
    let dig = mix64(fsum ^ entry.reg.raw() ^ (entry.crc as u64));
    return Ok(SlotDesc{ks} {{
        frame: frame,
        reg: entry.reg,
        owner_tag: (entry.handle.tag() as u32) | ({k}u32 << 16),
        generation: idx +% 1u32,
        digest: dig,
    }});
}}

fn table_insert_{ks}(inout tbl: Table{ks}, slot: usize, desc: SlotDesc{ks}) -> Result[u64, Err{ks}] {{
    if slot >= 16usize {{
        return Err(Err{ks}.SlotMissing(slot as u16));
    }}
    if tbl.occupied[slot] {{
        return Err(Err{ks}.SlotBusy(slot as u16));
    }}
    tbl.slots[slot] = desc;
    tbl.occupied[slot] = true;
    tbl.count = tbl.count +% 1u32;
    tbl.version = tbl.version +% 1u64;
    tbl.checksum = mix64(tbl.checksum ^ desc.digest ^ (slot as u64));
    return Ok(tbl.checksum);
}}

fn table_lookup_{ks}(tbl: Table{ks}, slot: usize) -> Result[SlotDesc{ks}, Err{ks}] {{
    if slot >= 16usize || !tbl.occupied[slot] {{
        return Err(Err{ks}.SlotMissing(slot as u16));
    }}
    return Ok(tbl.slots[slot]);
}}

fn table_evict_{ks}(inout tbl: Table{ks}, slot: usize) -> Result[u64, Err{ks}] {{
    if slot >= 16usize || !tbl.occupied[slot] {{
        return Err(Err{ks}.SlotMissing(slot as u16));
    }}
    let old = tbl.slots[slot];
    tbl.occupied[slot] = false;
    tbl.slots[slot] = empty_slot_{ks}();
    tbl.count = tbl.count -% 1u32;
    tbl.evictions = tbl.evictions +% 1u32;
    tbl.version = tbl.version +% 1u64;
    tbl.checksum = fnv1a_step(tbl.checksum, old.digest);
    return Ok(old.digest);
}}

fn table_rehash_{ks}(inout tbl: Table{ks}) -> u64 {{
    var acc = {ca} ^ tbl.version;
    for i in 0..16usize {{
        if tbl.occupied[i] {{
            let s = tbl.slots[i];
            acc = fnv1a_step(acc, s.digest ^ ((s.owner_tag as u64) << 32) ^ (s.generation as u64));
        }} else {{
            acc = mix64(acc +% (i as u64));
        }}
    }}
    tbl.checksum = mix64(acc);
    return tbl.checksum;
}}

fn pipeline_step_{ks}(inout ring: Ring{ks}, inout tbl: Table{ks}, seed: u64, step: u32) -> Result[u64, Err{ks}] {{
    let entry = try make_entry_{ks}(step, seed);
    let pos = try ring_push_{ks}(inout ring, entry);
    let slot_idx = (pos + (step as usize)) & 15usize;

    var evicted_hash: u64 = 0u64;
    if tbl.occupied[slot_idx] {{
        evicted_hash = try table_evict_{ks}(inout tbl, slot_idx);
    }}

    let slot_desc = try make_slot_{ks}(step, entry);
    let tbl_hash = try table_insert_{ks}(inout tbl, slot_idx, slot_desc);
    let looked = try table_lookup_{ks}(tbl, slot_idx);
    let ring_h = ring_peek_hash_{ks}(ring);

    return Ok(mix64(tbl_hash ^ looked.digest ^ ring_h ^ evicted_hash));
}}

fn audit_subsystem_{ks}(ring: Ring{ks}, tbl: Table{ks}) -> TableStats {{
    var active: u32 = 0u32;
    var acc: u64 = tbl.checksum ^ ring_peek_hash_{ks}(ring);
    for i in 0..16usize {{
        if tbl.occupied[i] {{
            active = active +% 1u32;
            acc = fnv1a_step(acc, tbl.slots[i].digest);
        }}
    }}
    return TableStats {{
        active: active,
        capacity: 16u32,
        evictions: tbl.evictions,
        errors: ring.dropped,
        digest: mix64(acc),
    }};
}}

pub fn mod_{ks}_handoff(val: u64, tag: u32) -> u64 {{
    var h = mix64(val ^ {ca});
    let c = crc_step(tag +% {k}u32, (h & 0xFFFF_FFFFu64) as u32);
    h = fnv1a_step(h, {cb} ^ (c as u64));
    let reg = Reg{ks}.from_raw(h);
    let combined = reg.raw() ^ ((reg.seq() << 16) | reg.slot_id());
    return mix64(combined);
}}

pub fn run_mod_{ks}(seed: u64) -> Result[u64, KernelErr] {{
    var ring = ring_new_{ks}();
    var tbl = table_new_{ks}();
    let prev_mix = mod_{prev_ks}_handoff(seed, {k}u32);
{mid_call}{marker_line}    var acc = mix64(mid_mix ^ leaf_tweak ^ {ca});

    for i in 0..12u32 {{
        let step_h = try pipeline_step_{ks}(inout ring, inout tbl, acc, i)
            else |e| return Err(map_err_{ks}(e));
        acc = fnv1a_step(acc, step_h);
    }}

    let rehash = table_rehash_{ks}(inout tbl);
    let stats_before = audit_subsystem_{ks}(ring, tbl);
    let drained = try ring_drain_fold_{ks}(inout ring, acc ^ rehash)
        else |e| return Err(map_err_{ks}(e));

    for i in 0..4u32 {{
        let slot_idx = ((i *% 3u32) & 15u32) as usize;
        if tbl.occupied[slot_idx] {{
            let ev = try table_evict_{ks}(inout tbl, slot_idx)
                else |e| return Err(map_err_{ks}(e));
            acc = fnv1a_step(acc, ev);
        }}
    }}

    let stats_after = audit_subsystem_{ks}(ring, tbl);
    let merged = combine_stats(stats_before, stats_after);
    let out = mix64(acc ^ drained ^ merged.digest ^ (merged.evictions as u64) ^ leaf_tweak);
    return Ok(out);
}}
"""


def gen_rust_mod_k(k: int) -> str:
    ks = f"{k:02d}"
    prev_k = k - 1
    prev_ks = f"{prev_k:02d}"
    sub = SUBSYSTEMS[k]
    ca = f"0x{mod_const_a(k):016X}u64"
    cb = f"0x{mod_const_b(k):016X}u64"
    base = f"0x{mod_base_addr(k):08X}u64"
    has_mid = (k >= 4) and (k < 49)
    mid_k = k // 2
    mid_ks = f"{mid_k:02d}"

    extra_import = f"use crate::mod_{mid_ks}::mod_{mid_ks}_handoff;\n" if has_mid else ""
    if prev_k == 0:
        prev_import = ""
        prev_from_00 = ", mod_00_handoff"
    else:
        prev_import = f"use crate::mod_{prev_ks}::mod_{prev_ks}_handoff;\n"
        prev_from_00 = ""

    mid_call = (
        f"    let mid_mix = mod_{mid_ks}_handoff(prev_mix, {(k * 13 + 7) & 0xFFFF}u32);\n"
        if has_mid
        else "    let mid_mix = prev_mix;\n"
    )

    marker_line = (
        "    let leaf_tweak: u64 = 0x0000_0000_0000_0001u64; // BENCH_EDIT_MARKER\n"
        if k == 49
        else f"    let leaf_tweak: u64 = {k}u64;\n"
    )

    return f"""\
// Module {ks}: {sub} (Rust)
// Subsystem descriptor ring, slot table, register policy, and checksum pipeline.

#![allow(dead_code)]

use crate::mod_00::{{
    PhysAddr, VirtAddr, PteFlags, CtrlReg,
    DescHeader, FrameMeta, TableStats, KernelErr,
    mix64, fnv1a_step, crc_step, checksum_desc, checksum_frame,
    validate_paddr, validate_vaddr, encode_pte, build_ctrl_reg,
    ring_next, combine_stats{prev_from_00},
}};
{prev_import}{extra_import}
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Handle{ks}(pub u64);

impl Handle{ks} {{
    pub fn new(raw: u64) -> Handle{ks} {{
        Handle{ks}(raw)
    }}

    pub fn raw(self) -> u64 {{
        self.0
    }}

    pub fn tag(self) -> u16 {{
        ((self.0 >> 16) & 0xFFFFu64) as u16
    }}

    pub fn is_valid(self) -> bool {{
        self.0 != 0u64
    }}

    pub fn bump(self, delta: u64) -> Handle{ks} {{
        Handle{ks}(self.0.wrapping_add(delta))
    }}
}}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct Reg{ks}(u64);

impl Reg{ks} {{
    pub fn zero() -> Self {{ Self(0) }}
    pub fn from_raw(v: u64) -> Self {{ Self(v) }}
    pub fn raw(self) -> u64 {{ self.0 }}
    pub fn enabled(self) -> bool {{ (self.0 & 1u64) != 0 }}
    pub fn set_enabled(&mut self, v: bool) {{ if v {{ self.0 |= 1u64; }} else {{ self.0 &= !1u64; }} }}
    pub fn ready(self) -> bool {{ ((self.0 >> 1) & 1u64) != 0 }}
    pub fn set_ready(&mut self, v: bool) {{ if v {{ self.0 |= 1u64 << 1; }} else {{ self.0 &= !(1u64 << 1); }} }}
    pub fn irq_en(self) -> bool {{ ((self.0 >> 2) & 1u64) != 0 }}
    pub fn set_irq_en(&mut self, v: bool) {{ if v {{ self.0 |= 1u64 << 2; }} else {{ self.0 &= !(1u64 << 2); }} }}
    pub fn err_flag(self) -> bool {{ ((self.0 >> 3) & 1u64) != 0 }}
    pub fn set_err_flag(&mut self, v: bool) {{ if v {{ self.0 |= 1u64 << 3; }} else {{ self.0 &= !(1u64 << 3); }} }}
    pub fn mode(self) -> u64 {{ (self.0 >> 4) & 0xFu64 }}
    pub fn set_mode(&mut self, v: u64) {{ self.0 = (self.0 & !(0xFu64 << 4)) | ((v & 0xFu64) << 4); }}
    pub fn level(self) -> u64 {{ (self.0 >> 8) & 0xFFu64 }}
    pub fn set_level(&mut self, v: u64) {{ self.0 = (self.0 & !(0xFFu64 << 8)) | ((v & 0xFFu64) << 8); }}
    pub fn slot_id(self) -> u64 {{ (self.0 >> 16) & 0xFFFFu64 }}
    pub fn set_slot_id(&mut self, v: u64) {{ self.0 = (self.0 & !(0xFFFFu64 << 16)) | ((v & 0xFFFFu64) << 16); }}
    pub fn seq(self) -> u64 {{ (self.0 >> 32) & 0xFFFFu64 }}
    pub fn set_seq(&mut self, v: u64) {{ self.0 = (self.0 & !(0xFFFFu64 << 32)) | ((v & 0xFFFFu64) << 32); }}
    pub fn flags(self) -> u64 {{ (self.0 >> 48) & 0xFFFFu64 }}
    pub fn set_flags(&mut self, v: u64) {{ self.0 = (self.0 & !(0xFFFFu64 << 48)) | ((v & 0xFFFFu64) << 48); }}
}}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct Entry{ks} {{
    pub handle: Handle{ks},
    pub hdr: DescHeader,
    pub reg: Reg{ks},
    pub seq: u64,
    pub weight: u32,
    pub crc: u32,
}}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct SlotDesc{ks} {{
    pub frame: FrameMeta,
    pub reg: Reg{ks},
    pub owner_tag: u32,
    pub generation: u32,
    pub digest: u64,
}}

pub struct Ring{ks} {{
    pub items: [Entry{ks}; 16],
    pub head: usize,
    pub tail: usize,
    pub count: usize,
    pub dropped: u32,
    pub seq: u64,
}}

pub struct Table{ks} {{
    pub slots: [SlotDesc{ks}; 16],
    pub occupied: [bool; 16],
    pub count: u32,
    pub evictions: u32,
    pub version: u64,
    pub checksum: u64,
}}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Err{ks} {{
    RingFull,
    RingEmpty,
    SlotBusy(u16),
    SlotMissing(u16),
    InvalidReg,
    BadEntry,
    Core(KernelErr),
}}

fn map_err_{ks}(e: Err{ks}) -> KernelErr {{
    match e {{
        Err{ks}::RingFull => KernelErr::TableFull,
        Err{ks}::RingEmpty => KernelErr::TableEmpty,
        Err{ks}::SlotBusy(s) => KernelErr::BadTag(s),
        Err{ks}::SlotMissing(s) => KernelErr::OutOfRange(s as u32),
        Err{ks}::InvalidReg => KernelErr::InvalidState,
        Err{ks}::BadEntry => KernelErr::BadChecksum,
        Err{ks}::Core(ke) => ke,
    }}
}}

fn empty_entry_{ks}() -> Entry{ks} {{
    Entry{ks} {{
        handle: Handle{ks}::new(0u64),
        hdr: DescHeader {{
            paddr: PhysAddr::new(0u64),
            vaddr: VirtAddr::new(0u64),
            ctrl: CtrlReg::zero(),
            len: 0u32,
            flags: 0u32,
        }},
        reg: Reg{ks}::zero(),
        seq: 0u64,
        weight: 0u32,
        crc: 0u32,
    }}
}}

fn empty_slot_{ks}() -> SlotDesc{ks} {{
    SlotDesc{ks} {{
        frame: FrameMeta {{
            paddr: PhysAddr::new(0u64),
            pte: PteFlags::zero(),
            refcount: 0u32,
            zone_id: 0u16,
            order: 0u16,
        }},
        reg: Reg{ks}::zero(),
        owner_tag: 0u32,
        generation: 0u32,
        digest: 0u64,
    }}
}}

fn ring_new_{ks}() -> Ring{ks} {{
    let z = empty_entry_{ks}();
    Ring{ks} {{
        items: [z; 16],
        head: 0usize,
        tail: 0usize,
        count: 0usize,
        dropped: 0u32,
        seq: 1u64,
    }}
}}

fn table_new_{ks}() -> Table{ks} {{
    let z = empty_slot_{ks}();
    Table{ks} {{
        slots: [z; 16],
        occupied: [false; 16],
        count: 0u32,
        evictions: 0u32,
        version: 1u64,
        checksum: {ca},
    }}
}}

fn apply_reg_policy_{ks}(raw: u64, mode: u64, level: u64, slot_id: u64) -> Result<Reg{ks}, Err{ks}> {{
    if mode > 15u64 || level > 255u64 {{
        return Err(Err{ks}::InvalidReg);
    }}
    let mut r = Reg{ks}::from_raw(raw);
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
}}

fn entry_digest_{ks}(e: Entry{ks}) -> u64 {{
    let mut h = {ca};
    h = fnv1a_step(h, e.handle.raw());
    h = fnv1a_step(h, checksum_desc(e.hdr));
    h = fnv1a_step(h, e.reg.raw());
    h = fnv1a_step(h, e.seq);
    h = fnv1a_step(h, ((e.weight as u64) << 32) | (e.crc as u64));
    mix64(h)
}}

fn make_entry_{ks}(idx: u32, seed: u64) -> Result<Entry{ks}, Err{ks}> {{
    let paddr = PhysAddr::new({base}.wrapping_add((idx as u64).wrapping_mul(4096u64)));
    let valid_p = validate_paddr(paddr, 0x1000u64).map_err(Err{ks}::Core)?;
    let vaddr = VirtAddr::new(
        0x0000_5000_0000_0000u64
            .wrapping_add({base} << 4)
            .wrapping_add((idx as u64).wrapping_mul(4096u64)),
    );
    let valid_v = validate_vaddr(vaddr).map_err(Err{ks}::Core)?;
    let ctrl = build_ctrl_reg(
        ((idx as u64).wrapping_add({k}u64)) & 7u64,
        16u64.wrapping_add((idx as u64) & 15u64),
        seed & 3u64,
        (seed >> 16) & 0xFFFFu64,
    )
    .map_err(Err{ks}::Core)?;

    let reg = apply_reg_policy_{ks}(
        seed ^ {cb},
        ((idx as u64).wrapping_add({k}u64)) & 15u64,
        ((idx as u64).wrapping_mul(7u64).wrapping_add({k}u64)) & 255u64,
        idx as u64,
    )?;

    let hdr = DescHeader {{
        paddr: valid_p,
        vaddr: valid_v,
        ctrl,
        len: 4096u32.wrapping_add((idx & 7u32).wrapping_mul(64u32)),
        flags: idx.wrapping_mul(31u32).wrapping_add({k}u32),
    }};
    let h_val = mix64(seed ^ checksum_desc(hdr) ^ {ca});
    let crc = crc_step(idx.wrapping_add({k}u32), (h_val & 0xFFFF_FFFFu64) as u32);

    Ok(Entry{ks} {{
        handle: Handle{ks}::new(h_val | 1u64),
        hdr,
        reg,
        seq: (idx as u64).wrapping_add(1u64),
        weight: ((idx & 15u32).wrapping_add(1u32)).wrapping_mul(3u32),
        crc,
    }})
}}

fn validate_entry_{ks}(e: Entry{ks}) -> Result<u64, Err{ks}> {{
    if !e.handle.is_valid() {{
        return Err(Err{ks}::BadEntry);
    }}
    if !e.reg.enabled() || e.reg.err_flag() {{
        return Err(Err{ks}::InvalidReg);
    }}
    if e.hdr.len < 64u32 {{
        return Err(Err{ks}::BadEntry);
    }}
    Ok(entry_digest_{ks}(e))
}}

fn ring_push_{ks}(ring: &mut Ring{ks}, entry: Entry{ks}) -> Result<usize, Err{ks}> {{
    if ring.count >= 16usize {{
        ring.dropped = ring.dropped.wrapping_add(1u32);
        return Err(Err{ks}::RingFull);
    }}
    let _ = validate_entry_{ks}(entry)?;
    let pos = ring.tail;
    ring.items[pos] = entry;
    ring.tail = ring_next(ring.tail, 16usize);
    ring.count += 1usize;
    ring.seq = ring.seq.wrapping_add(1u64);
    Ok(pos)
}}

fn ring_pop_{ks}(ring: &mut Ring{ks}) -> Result<Entry{ks}, Err{ks}> {{
    if ring.count == 0usize {{
        return Err(Err{ks}::RingEmpty);
    }}
    let pos = ring.head;
    let item = ring.items[pos];
    ring.head = ring_next(ring.head, 16usize);
    ring.count -= 1usize;
    Ok(item)
}}

fn ring_peek_hash_{ks}(ring: &Ring{ks}) -> u64 {{
    let mut acc = {cb} ^ ring.seq;
    let mut idx = ring.head;
    let mut n: usize = 0usize;
    while n < ring.count {{
        acc = fnv1a_step(acc, entry_digest_{ks}(ring.items[idx]));
        idx = ring_next(idx, 16usize);
        n += 1usize;
    }}
    mix64(acc)
}}

fn ring_drain_fold_{ks}(ring: &mut Ring{ks}, init: u64) -> Result<u64, Err{ks}> {{
    let mut acc = init;
    while ring.count > 0usize {{
        let item = ring_pop_{ks}(ring)?;
        let d = validate_entry_{ks}(item)?;
        acc = fnv1a_step(acc, d ^ (item.weight as u64));
    }}
    Ok(mix64(acc))
}}

fn make_slot_{ks}(idx: u32, entry: Entry{ks}) -> Result<SlotDesc{ks}, Err{ks}> {{
    let pte = encode_pte(
        entry.hdr.paddr,
        (idx & 1u32) == 0u32,
        (idx & 2u32) != 0u32,
        (idx & 4u32) != 0u32,
    )
    .map_err(Err{ks}::Core)?;

    let frame = FrameMeta {{
        paddr: entry.hdr.paddr,
        pte,
        refcount: (idx & 7u32).wrapping_add(1u32),
        zone_id: {k}u16 & 15u16,
        order: (idx as u16) & 3u16,
    }};
    let fsum = checksum_frame(frame);
    let dig = mix64(fsum ^ entry.reg.raw() ^ (entry.crc as u64));
    Ok(SlotDesc{ks} {{
        frame,
        reg: entry.reg,
        owner_tag: (entry.handle.tag() as u32) | ({k}u32 << 16),
        generation: idx.wrapping_add(1u32),
        digest: dig,
    }})
}}

fn table_insert_{ks}(tbl: &mut Table{ks}, slot: usize, desc: SlotDesc{ks}) -> Result<u64, Err{ks}> {{
    if slot >= 16usize {{
        return Err(Err{ks}::SlotMissing(slot as u16));
    }}
    if tbl.occupied[slot] {{
        return Err(Err{ks}::SlotBusy(slot as u16));
    }}
    tbl.slots[slot] = desc;
    tbl.occupied[slot] = true;
    tbl.count = tbl.count.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = mix64(tbl.checksum ^ desc.digest ^ (slot as u64));
    Ok(tbl.checksum)
}}

fn table_lookup_{ks}(tbl: &Table{ks}, slot: usize) -> Result<SlotDesc{ks}, Err{ks}> {{
    if slot >= 16usize || !tbl.occupied[slot] {{
        return Err(Err{ks}::SlotMissing(slot as u16));
    }}
    Ok(tbl.slots[slot])
}}

fn table_evict_{ks}(tbl: &mut Table{ks}, slot: usize) -> Result<u64, Err{ks}> {{
    if slot >= 16usize || !tbl.occupied[slot] {{
        return Err(Err{ks}::SlotMissing(slot as u16));
    }}
    let old = tbl.slots[slot];
    tbl.occupied[slot] = false;
    tbl.slots[slot] = empty_slot_{ks}();
    tbl.count = tbl.count.wrapping_sub(1u32);
    tbl.evictions = tbl.evictions.wrapping_add(1u32);
    tbl.version = tbl.version.wrapping_add(1u64);
    tbl.checksum = fnv1a_step(tbl.checksum, old.digest);
    Ok(old.digest)
}}

fn table_rehash_{ks}(tbl: &mut Table{ks}) -> u64 {{
    let mut acc = {ca} ^ tbl.version;
    for i in 0..16usize {{
        if tbl.occupied[i] {{
            let s = tbl.slots[i];
            acc = fnv1a_step(acc, s.digest ^ ((s.owner_tag as u64) << 32) ^ (s.generation as u64));
        }} else {{
            acc = mix64(acc.wrapping_add(i as u64));
        }}
    }}
    tbl.checksum = mix64(acc);
    tbl.checksum
}}

fn pipeline_step_{ks}(ring: &mut Ring{ks}, tbl: &mut Table{ks}, seed: u64, step: u32) -> Result<u64, Err{ks}> {{
    let entry = make_entry_{ks}(step, seed)?;
    let pos = ring_push_{ks}(ring, entry)?;
    let slot_idx = (pos + (step as usize)) & 15usize;

    let mut evicted_hash: u64 = 0u64;
    if tbl.occupied[slot_idx] {{
        evicted_hash = table_evict_{ks}(tbl, slot_idx)?;
    }}

    let slot_desc = make_slot_{ks}(step, entry)?;
    let tbl_hash = table_insert_{ks}(tbl, slot_idx, slot_desc)?;
    let looked = table_lookup_{ks}(tbl, slot_idx)?;
    let ring_h = ring_peek_hash_{ks}(ring);

    Ok(mix64(tbl_hash ^ looked.digest ^ ring_h ^ evicted_hash))
}}

fn audit_subsystem_{ks}(ring: &Ring{ks}, tbl: &Table{ks}) -> TableStats {{
    let mut active: u32 = 0u32;
    let mut acc: u64 = tbl.checksum ^ ring_peek_hash_{ks}(ring);
    for i in 0..16usize {{
        if tbl.occupied[i] {{
            active = active.wrapping_add(1u32);
            acc = fnv1a_step(acc, tbl.slots[i].digest);
        }}
    }}
    TableStats {{
        active,
        capacity: 16u32,
        evictions: tbl.evictions,
        errors: ring.dropped,
        digest: mix64(acc),
    }}
}}

pub fn mod_{ks}_handoff(val: u64, tag: u32) -> u64 {{
    let mut h = mix64(val ^ {ca});
    let c = crc_step(tag.wrapping_add({k}u32), (h & 0xFFFF_FFFFu64) as u32);
    h = fnv1a_step(h, {cb} ^ (c as u64));
    let reg = Reg{ks}::from_raw(h);
    let combined = reg.raw() ^ ((reg.seq() << 16) | reg.slot_id());
    mix64(combined)
}}

pub fn run_mod_{ks}(seed: u64) -> Result<u64, KernelErr> {{
    let mut ring = ring_new_{ks}();
    let mut tbl = table_new_{ks}();
    let prev_mix = mod_{prev_ks}_handoff(seed, {k}u32);
{mid_call}{marker_line}    let mut acc = mix64(mid_mix ^ leaf_tweak ^ {ca});

    for i in 0..12u32 {{
        let step_h = pipeline_step_{ks}(&mut ring, &mut tbl, acc, i).map_err(map_err_{ks})?;
        acc = fnv1a_step(acc, step_h);
    }}

    let rehash = table_rehash_{ks}(&mut tbl);
    let stats_before = audit_subsystem_{ks}(&ring, &tbl);
    let drained = ring_drain_fold_{ks}(&mut ring, acc ^ rehash).map_err(map_err_{ks})?;

    for i in 0..4u32 {{
        let slot_idx = ((i.wrapping_mul(3u32)) & 15u32) as usize;
        if tbl.occupied[slot_idx] {{
            let ev = table_evict_{ks}(&mut tbl, slot_idx).map_err(map_err_{ks})?;
            acc = fnv1a_step(acc, ev);
        }}
    }}

    let stats_after = audit_subsystem_{ks}(&ring, &tbl);
    let merged = combine_stats(stats_before, stats_after);
    let out = mix64(acc ^ drained ^ merged.digest ^ (merged.evictions as u64) ^ leaf_tweak);
    Ok(out)
}}
"""


def gen_derp_main() -> str:
    imports = ["import mod_00.{mix64, fnv1a_step, run_mod_00};"]
    for k in range(1, 50):
        imports.append(f"import mod_{k:02d}.{{run_mod_{k:02d}}};")

    calls = []
    for k in range(50):
        ks = f"{k:02d}"
        calls.append(f"""\
    let r_{ks} = match run_mod_{ks}(acc) {{
        Ok(v) => v,
        Err(_) => return {(k + 1)}i32,
    }};
    acc = fnv1a_step(acc, mix64(r_{ks} ^ {k}u64));""")

    return (
        "// Entry point for 50-module OS-style benchmark (DerpLang)\n\n"
        + "\n".join(imports)
        + """

@extern("C")
fn putchar(c: i32) -> i32;

fn print_u64(val: u64) {
    var buf: [u8; 24] = [0u8; 24];
    var len: usize = 0usize;
    var n = val;
    if n == 0u64 {
        buf[0] = 48u8;
        len = 1usize;
    } else {
        while n > 0u64 {
            buf[len] = ((n % 10u64) as u8) + 48u8;
            n = n / 10u64;
            len = len + 1usize;
        }
    }
    trust(Ffi) {
        var i = len;
        while i > 0usize {
            i = i - 1usize;
            let _ = putchar(buf[i] as i32);
        }
        let _ = putchar(10i32);
    }
}

pub fn main() -> i32 {
    var acc: u64 = 0x517C_C1B7_2722_0A95u64;
"""
        + "\n".join(calls)
        + """
    print_u64(acc);
    return 0i32;
}
"""
    )


def gen_rust_main() -> str:
    mods = [f"mod mod_{k:02d};" for k in range(50)]
    calls = []
    for k in range(50):
        ks = f"{k:02d}"
        calls.append(f"""\
    let r_{ks} = match mod_{ks}::run_mod_{ks}(acc) {{
        Ok(v) => v,
        Err(_) => std::process::exit({k + 1}),
    }};
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_{ks} ^ {k}u64));""")

    return (
        "// Entry point for 50-module OS-style benchmark (Rust)\n\n"
        + "\n".join(mods)
        + """

fn main() {
    let mut acc: u64 = 0x517C_C1B7_2722_0A95u64;
"""
        + "\n".join(calls)
        + """
    println!("{}", acc);
}
"""
    )


def gen_cargo_toml() -> str:
    return """\
[workspace]

[package]
name = "scale_50mod"
version = "0.1.0"
edition = "2024"

[profile.release]
opt-level = 3
"""


def main() -> None:
    if DERP_DIR.exists():
        shutil.rmtree(DERP_DIR)
    if RUST_DIR.exists():
        shutil.rmtree(RUST_DIR)

    DERP_DIR.mkdir(parents=True, exist_ok=True)
    RUST_SRC.mkdir(parents=True, exist_ok=True)

    derp_loc = 0
    rust_loc = 0

    d0 = gen_derp_mod_00()
    r0 = gen_rust_mod_00()
    (DERP_DIR / "mod_00.derp").write_text(d0)
    (RUST_SRC / "mod_00.rs").write_text(r0)
    derp_loc += len(d0.splitlines())
    rust_loc += len(r0.splitlines())

    for k in range(1, 50):
        dk = gen_derp_mod_k(k)
        rk = gen_rust_mod_k(k)
        (DERP_DIR / f"mod_{k:02d}.derp").write_text(dk)
        (RUST_SRC / f"mod_{k:02d}.rs").write_text(rk)
        derp_loc += len(dk.splitlines())
        rust_loc += len(rk.splitlines())

    dm = gen_derp_main()
    rm = gen_rust_main()
    (DERP_DIR / "main.derp").write_text(dm)
    (RUST_SRC / "main.rs").write_text(rm)
    (RUST_DIR / "Cargo.toml").write_text(gen_cargo_toml())
    derp_loc += len(dm.splitlines())
    rust_loc += len(rm.splitlines())

    print(f"Generated 50-module projects:")
    print(f"  DerpLang: {derp_loc} LOC ({len(list(DERP_DIR.glob('*.derp')))} files) in {DERP_DIR}")
    print(f"  Rust:     {rust_loc} LOC ({len(list(RUST_SRC.glob('*.rs')))} files) in {RUST_DIR}")


if __name__ == "__main__":
    main()
