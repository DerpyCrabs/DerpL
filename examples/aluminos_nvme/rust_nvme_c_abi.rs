#![no_std]

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Bounds,
    Unsupported,
    Busy,
    Completion,
    Controller,
    Timeout,
    ReadOnly,
    Resources,
}
pub type Result<T> = core::result::Result<T, Error>;

fn err_to_code(e: Error) -> i32 {
    match e {
        Error::Bounds => 1,
        Error::Unsupported => 2,
        Error::Busy => 3,
        Error::Completion => 4,
        Error::Controller => 5,
        Error::Timeout => 6,
        Error::ReadOnly => 7,
        Error::Resources => 8,
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub queue_entries: u32,
    pub doorbell_stride: u32,
    pub ready_timeout_ns: u64,
}
impl Capabilities {
    pub fn parse(cap: u64) -> Result<Self> {
        let minimum = (cap >> 48) & 15;
        let maximum = (cap >> 52) & 15;
        if cap & (1 << 37) == 0 || minimum != 0 || maximum < minimum {
            return Err(Error::Unsupported);
        }
        let queue_entries = (cap as u32 & 0xffff) + 1;
        if queue_entries < 2 {
            return Err(Error::Unsupported);
        }
        Ok(Self {
            queue_entries,
            doorbell_stride: 4 << ((cap >> 32) & 15),
            ready_timeout_ns: (((cap >> 24) & 255) + 1) * 500_000_000,
        })
    }
    pub fn doorbell(self, queue: u16, completion: bool, bar_bytes: u64) -> Result<u64> {
        let offset = 0x1000
            + (u64::from(queue) * 2 + u64::from(completion)) * u64::from(self.doorbell_stride);
        if offset.checked_add(4).ok_or(Error::Bounds)? > bar_bytes {
            return Err(Error::Bounds);
        }
        Ok(offset)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Command(pub [u32; 16]);
impl Command {
    pub fn new(opcode: u8, cid: u16, namespace: u32) -> Self {
        let mut words = [0; 16];
        words[0] = u32::from(opcode) | (u32::from(cid) << 16);
        words[1] = namespace;
        Self(words)
    }
    pub fn set_prps(&mut self, first: u64, second: u64) {
        self.0[6] = first as u32;
        self.0[7] = (first >> 32) as u32;
        self.0[8] = second as u32;
        self.0[9] = (second >> 32) as u32;
    }
    pub fn read_write(
        write: bool,
        cid: u16,
        namespace: u32,
        lba: u64,
        blocks: u32,
    ) -> Result<Self> {
        Self::read_write_fua(write, false, cid, namespace, lba, blocks)
    }
    pub fn read_write_fua(
        write: bool,
        fua: bool,
        cid: u16,
        namespace: u32,
        lba: u64,
        blocks: u32,
    ) -> Result<Self> {
        if namespace == 0
            || namespace == u32::MAX
            || !(1..=65536).contains(&blocks)
            || lba.checked_add(u64::from(blocks) - 1).is_none()
        {
            return Err(Error::Bounds);
        }
        let mut command = Self::new(if write { 1 } else { 2 }, cid, namespace);
        command.0[10] = lba as u32;
        command.0[11] = (lba >> 32) as u32;
        command.0[12] = (blocks - 1) | if fua { 1u32 << 30 } else { 0 };
        Ok(command)
    }
    pub fn bytes(self) -> [u8; 64] {
        let mut bytes = [0; 64];
        for (word, chunk) in self.0.into_iter().zip(bytes.chunks_exact_mut(4)) {
            chunk.copy_from_slice(&word.to_le_bytes());
        }
        bytes
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Completion {
    pub result: u32,
    pub sq_head: u16,
    pub sq_id: u16,
    pub cid: u16,
    pub status: u16,
    pub phase: bool,
}
impl Completion {
    pub fn parse(bytes: [u8; 16]) -> Self {
        let status = u16::from_le_bytes([bytes[14], bytes[15]]);
        Self {
            result: u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            sq_head: u16::from_le_bytes([bytes[8], bytes[9]]),
            sq_id: u16::from_le_bytes([bytes[10], bytes[11]]),
            cid: u16::from_le_bytes([bytes[12], bytes[13]]),
            status: status >> 1,
            phase: status & 1 != 0,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Prps {
    pub prp1: u64,
    pub prp2: u64,
}

pub fn direct_prps(address: u64, bytes: usize) -> Result<Prps> {
    if address == 0 || address & 3 != 0 || bytes == 0 {
        return Err(Error::Bounds);
    }
    address
        .checked_add(u64::try_from(bytes - 1).map_err(|_| Error::Bounds)?)
        .ok_or(Error::Bounds)?;
    let first = 4096 - (address & 4095) as usize;
    if bytes <= first {
        return Ok(Prps { prp1: address, prp2: 0 });
    }
    if bytes - first > 4096 {
        return Err(Error::Bounds);
    }
    Ok(Prps {
        prp1: address,
        prp2: address.checked_add(first as u64).ok_or(Error::Bounds)?,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pending {
    cid: u16,
    position: u64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Submission {
    pub command: Command,
    pub sq_index: u16,
    pub tail: u16,
    pub owner: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub completion: Completion,
    pub owner: usize,
    pub cq_head: u16,
}

pub struct Pair<const N: usize> {
    id: u16,
    entries: u32,
    published: u64,
    consumed: u64,
    next_cid: u16,
    cq_head: u32,
    phase: bool,
    failed: bool,
    pending: [Option<Pending>; N],
    free_stack: [usize; N],
    free_len: usize,
    pending_count: usize,
    live_mask: u64,
}
impl<const N: usize> Pair<N> {
    pub fn new(id: u16, entries: u32) -> Result<Self> {
        if !(2..=65536).contains(&entries) || N == 0 || N >= 65536 {
            return Err(Error::Bounds);
        }
        let free_stack = core::array::from_fn(|i| N - 1 - i);
        Ok(Self {
            id,
            entries,
            published: 0,
            consumed: 0,
            next_cid: 0,
            cq_head: 0,
            phase: true,
            failed: false,
            pending: [None; N],
            free_stack,
            free_len: N,
            pending_count: 0,
            live_mask: 0,
        })
    }
    pub fn capacity(&self) -> usize {
        N.min((self.entries - 1) as usize)
    }
    pub fn pending(&self) -> usize {
        self.pending_count
    }
    pub fn cq_index(&self) -> u16 {
        self.cq_head as u16
    }
    pub fn phase(&self) -> bool {
        self.phase
    }
    pub fn poison(&mut self) {
        self.failed = true;
    }
    fn find_cid(&self, cid: u16) -> Option<usize> {
        if N <= 64 {
            let mut mask = self.live_mask;
            while mask != 0 {
                let idx = mask.trailing_zeros() as usize;
                if self.pending[idx].is_some_and(|p| p.cid == cid) {
                    return Some(idx);
                }
                mask &= mask - 1;
            }
            None
        } else {
            self.pending.iter().position(|p| p.is_some_and(|p| p.cid == cid))
        }
    }
    pub fn submit(&mut self, mut command: Command) -> Result<Submission> {
        if self.failed {
            return Err(Error::Controller);
        }
        if self.published - self.consumed >= u64::from(self.entries - 1) || self.free_len == 0 {
            return Err(Error::Busy);
        }
        let next = self.published.checked_add(1).ok_or(Error::Bounds)?;
        let owner = self.free_stack[self.free_len - 1];
        self.free_len -= 1;
        let mut cid = self.next_cid;
        while self.find_cid(cid).is_some() {
            cid = cid.wrapping_add(1);
        }
        command.0[0] = (command.0[0] & 0xffff) | (u32::from(cid) << 16);
        let sq_index = (self.published % u64::from(self.entries)) as u16;
        self.pending[owner] = Some(Pending { cid, position: self.published });
        self.pending_count += 1;
        if N <= 64 {
            self.live_mask |= 1u64 << owner;
        }
        self.next_cid = cid.wrapping_add(1);
        self.published = next;
        Ok(Submission {
            command,
            sq_index,
            tail: (next % u64::from(self.entries)) as u16,
            owner,
        })
    }
    pub fn complete(&mut self, completion: Completion) -> Result<Option<Receipt>> {
        if self.failed {
            return Err(Error::Controller);
        }
        if completion.phase != self.phase {
            return Ok(None);
        }
        let checked = self.validate(completion);
        let (owner, consumed) = match checked {
            Ok(value) => value,
            Err(error) => {
                self.poison();
                return Err(error);
            }
        };
        self.consumed = consumed;
        self.pending[owner] = None;
        self.pending_count -= 1;
        if N <= 64 {
            self.live_mask &= !(1u64 << owner);
        }
        self.free_stack[self.free_len] = owner;
        self.free_len += 1;
        self.cq_head += 1;
        if self.cq_head == self.entries {
            self.cq_head = 0;
            self.phase = !self.phase;
        }
        Ok(Some(Receipt { completion, owner, cq_head: self.cq_head as u16 }))
    }
    fn validate(&self, c: Completion) -> Result<(usize, u64)> {
        if c.sq_id != self.id || u32::from(c.sq_head) >= self.entries {
            return Err(Error::Completion);
        }
        let owner = self.find_cid(c.cid).ok_or(Error::Completion)?;
        let current = self.consumed % u64::from(self.entries);
        let advance =
            (u64::from(c.sq_head) + u64::from(self.entries) - current) % u64::from(self.entries);
        if advance > self.published - self.consumed {
            return Err(Error::Completion);
        }
        let consumed = self.consumed + advance;
        if self.pending[owner].unwrap().position >= consumed {
            return Err(Error::Completion);
        }
        Ok((owner, consumed))
    }
}

#[repr(C)]
pub struct CNvmeBytes64 {
    pub data: [u8; 64],
}

#[repr(C)]
pub struct CNvmeBytes16 {
    pub data: [u8; 16],
}

#[repr(C)]
pub struct CNvmePair64 {
    inner: Pair<64>,
}

#[no_mangle]
pub extern "C" fn nvme_capabilities_parse(cap: u64, out: &mut Capabilities) -> i32 {
    match Capabilities::parse(cap) {
        Ok(v) => { *out = v; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_capabilities_doorbell(
    cap: Capabilities,
    queue: u16,
    completion: bool,
    bar_bytes: u64,
    out_offset: &mut u64,
) -> i32 {
    match cap.doorbell(queue, completion, bar_bytes) {
        Ok(off) => { *out_offset = off; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_command_new(opcode: u8, cid: u16, namespace: u32) -> Command {
    Command::new(opcode, cid, namespace)
}

#[no_mangle]
pub extern "C" fn nvme_command_set_prps(cmd: &mut Command, first: u64, second: u64) {
    cmd.set_prps(first, second);
}

#[no_mangle]
pub extern "C" fn nvme_command_read_write_fua(
    write: bool,
    fua: bool,
    cid: u16,
    namespace: u32,
    lba: u64,
    blocks: u32,
    out: &mut Command,
) -> i32 {
    match Command::read_write_fua(write, fua, cid, namespace, lba, blocks) {
        Ok(c) => { *out = c; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_command_bytes(cmd: Command) -> CNvmeBytes64 {
    CNvmeBytes64 { data: cmd.bytes() }
}

#[no_mangle]
pub extern "C" fn nvme_completion_parse(bytes: CNvmeBytes16) -> Completion {
    Completion::parse(bytes.data)
}

#[no_mangle]
pub extern "C" fn nvme_direct_prps(address: u64, bytes: usize, out: &mut Prps) -> i32 {
    match direct_prps(address, bytes) {
        Ok(p) => { *out = p; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_pair64_init(id: u16, entries: u32, out: &mut CNvmePair64) -> i32 {
    match Pair::<64>::new(id, entries) {
        Ok(p) => { *out = CNvmePair64 { inner: p }; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_pair64_capacity(q: &mut CNvmePair64) -> usize {
    q.inner.capacity()
}

#[no_mangle]
pub extern "C" fn nvme_pair64_pending(q: &mut CNvmePair64) -> usize {
    q.inner.pending()
}

#[no_mangle]
pub extern "C" fn nvme_pair64_cq_index(q: &mut CNvmePair64) -> u16 {
    q.inner.cq_index()
}

#[no_mangle]
pub extern "C" fn nvme_pair64_phase(q: &mut CNvmePair64) -> bool {
    q.inner.phase()
}

#[no_mangle]
pub extern "C" fn nvme_pair64_poison(q: &mut CNvmePair64) {
    q.inner.poison();
}

#[no_mangle]
pub extern "C" fn nvme_pair64_submit(
    q: &mut CNvmePair64,
    cmd: Command,
    out: &mut Submission,
) -> i32 {
    match q.inner.submit(cmd) {
        Ok(sub) => { *out = sub; 0 }
        Err(e) => err_to_code(e),
    }
}

#[no_mangle]
pub extern "C" fn nvme_pair64_complete(
    q: &mut CNvmePair64,
    comp: Completion,
    out: &mut Receipt,
) -> i32 {
    match q.inner.complete(comp) {
        Ok(Some(rec)) => { *out = rec; 0 }
        Ok(None) => -1,
        Err(e) => err_to_code(e),
    }
}
