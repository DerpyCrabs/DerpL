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
