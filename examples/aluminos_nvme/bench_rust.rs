// 1,000,000-cycle NVMe submit + wire-encode + wire-decode + complete benchmark (Rust).

mod nvme {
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

    pub fn direct_prps(address: u64, bytes: usize) -> Result<(u64, u64)> {
        if address == 0 || address & 3 != 0 || bytes == 0 {
            return Err(Error::Bounds);
        }
        address
            .checked_add(u64::try_from(bytes - 1).map_err(|_| Error::Bounds)?)
            .ok_or(Error::Bounds)?;
        let first = 4096 - (address & 4095) as usize;
        if bytes <= first {
            return Ok((address, 0));
        }
        if bytes - first > 4096 {
            return Err(Error::Bounds);
        }
        Ok((address, address.checked_add(first as u64).ok_or(Error::Bounds)?))
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct Pending {
        cid: u16,
        position: u64,
    }
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct Submission {
        pub command: Command,
        pub sq_index: u16,
        pub tail: u16,
        pub owner: usize,
    }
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
            let advance = (u64::from(c.sq_head) + u64::from(self.entries) - current)
                % u64::from(self.entries);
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
}

use nvme::{Command, Completion, Pair, direct_prps};

fn main() {
    let mut q = Pair::<64>::new(1, 64).unwrap();
    let mut checksum: u64 = 0;
    let mut comp_bytes = [0u8; 16];

    for i in 0..1_000_000u64 {
        let addr = 0x10_0000u64 + ((i & 63) << 6);
        let (prp1, prp2) = direct_prps(addr, 4096).unwrap();
        let is_write = (i & 1) != 0;
        let is_fua = (i & 3) == 0;
        let mut cmd = Command::read_write_fua(is_write, is_fua, 0, 1, i, 8).unwrap();
        cmd.set_prps(prp1, prp2);

        let sub = q.submit(cmd).unwrap();
        let wire = sub.command.bytes();
        let cid = (sub.command.0[0] >> 16) as u16;

        let phase_bit: u16 = if q.phase() { 1 } else { 0 };
        comp_bytes[0..4].copy_from_slice(&(i as u32).to_le_bytes());
        comp_bytes[8..10].copy_from_slice(&sub.tail.to_le_bytes());
        comp_bytes[10..12].copy_from_slice(&1u16.to_le_bytes());
        comp_bytes[12..14].copy_from_slice(&cid.to_le_bytes());
        comp_bytes[14..16].copy_from_slice(&phase_bit.to_le_bytes());

        let comp = Completion::parse(comp_bytes);
        let rec = q.complete(comp).unwrap().unwrap();

        checksum = checksum
            .wrapping_add(u64::from(wire[0]))
            .wrapping_add(u64::from(wire[40]))
            .wrapping_add(rec.owner as u64)
            .wrapping_add(u64::from(rec.cq_head))
            .wrapping_add(u64::from(rec.completion.result))
            .wrapping_add(u64::from(sub.sq_index));
    }

    println!("{checksum}");
}
