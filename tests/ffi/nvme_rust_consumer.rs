#![forbid(unsafe_code)]

use nvme_gen_ffi as ffi;

fn main() {
    // 1. Capabilities: parse & doorbell (Ok + Err paths)
    let raw_cap: u64 = 63u64 | (4u64 << 24) | (1u64 << 37);
    let cap = ffi::nvme_capabilities_parse(raw_cap).expect("valid NVMe CAP");
    assert_eq!(cap.queue_entries, 64);
    assert_eq!(cap.doorbell_stride, 4);
    assert_eq!(cap.ready_timeout_ns, 2_500_000_000);

    // Unsupported CAP (missing CSS NVM bit 37) -> Err(2)
    assert_eq!(ffi::nvme_capabilities_parse(63u64), Err(2));

    let sq_db = ffi::nvme_capabilities_doorbell(cap, 1, false, 0x2000).expect("SQ1 doorbell");
    assert_eq!(sq_db, 0x1008);
    let cq_db = ffi::nvme_capabilities_doorbell(cap, 1, true, 0x2000).expect("CQ1 doorbell");
    assert_eq!(cq_db, 0x100c);
    // Out-of-BAR doorbell -> Err(1) (Bounds)
    assert_eq!(ffi::nvme_capabilities_doorbell(cap, 1, false, 0x1000), Err(1));

    // 2. Command: pure by-value `safe fn`s (nvme_command_new, nvme_command_bytes) + inout + Result
    let mut cmd = ffi::nvme_command_new(0x02, 7, 1);
    ffi::nvme_command_set_prps(&mut cmd, 0x1000_1000, 0x2000_2000);
    assert_eq!(cmd.words[0], 0x02u32 | (7u32 << 16));
    assert_eq!(cmd.words[1], 1);
    assert_eq!(cmd.words[6], 0x1000_1000);
    assert_eq!(cmd.words[8], 0x2000_2000);

    let cmd_bytes = ffi::nvme_command_bytes(cmd);
    assert_eq!(cmd_bytes.data[0], 0x02);
    assert_eq!(cmd_bytes.data[2], 7);
    assert_eq!(cmd_bytes.data[4], 1);

    let rw_cmd = ffi::nvme_command_read_write_fua(true, true, 9, 1, 0x100, 8)
        .expect("valid write+FUA command");
    assert_eq!(rw_cmd.words[0] & 0xff, 1); // write opcode
    assert_eq!(rw_cmd.words[10], 0x100);
    assert_eq!(rw_cmd.words[12], 7 | (1 << 30));
    // Namespace 0 -> Err(1) (Bounds)
    assert_eq!(ffi::nvme_command_read_write_fua(false, false, 1, 0, 0, 1), Err(1));

    // 3. DirectPRPs: single page, two pages, and invalid address
    let prp_single = ffi::nvme_direct_prps(0x10_0000, 4096).expect("single page PRP");
    assert_eq!(prp_single.prp1, 0x10_0000);
    assert_eq!(prp_single.prp2, 0);

    let prp_dual = ffi::nvme_direct_prps(0x10_0800, 4096).expect("cross-page PRP");
    assert_eq!(prp_dual.prp1, 0x10_0800);
    assert_eq!(prp_dual.prp2, 0x10_1000);

    assert_eq!(ffi::nvme_direct_prps(0, 4096), Err(1));
    assert_eq!(ffi::nvme_direct_prps(0x10_0001, 4096), Err(1)); // unaligned

    // 4. Completion: pure by-value `safe fn`
    let mut raw_cqe = [0u8; 16];
    raw_cqe[0..4].copy_from_slice(&0xdead_beefu32.to_le_bytes());
    raw_cqe[8..10].copy_from_slice(&1u16.to_le_bytes()); // sq_head = 1
    raw_cqe[10..12].copy_from_slice(&1u16.to_le_bytes()); // sq_id = 1
    raw_cqe[12..14].copy_from_slice(&0u16.to_le_bytes()); // cid = 0
    raw_cqe[14..16].copy_from_slice(&1u16.to_le_bytes()); // phase = 1, status = 0
    let comp = ffi::nvme_completion_parse(ffi::CNvmeBytes16 { data: raw_cqe });
    assert_eq!(comp.result, 0xdead_beef);
    assert_eq!(comp.sq_head, 1);
    assert_eq!(comp.sq_id, 1);
    assert_eq!(comp.cid, 0);
    assert_eq!(comp.status, 0);
    assert!(comp.phase);

    // 5. Queue (CNvmePair64): exact sizeof parity, init, submit, phase-mismatch, complete, poison
    assert_eq!(ffi::nvme_pair64_sizeof(), core::mem::size_of::<ffi::CNvmePair64>());
    let mut pair = ffi::nvme_pair64_init(1, 64).expect("pair64 init");
    assert_eq!(ffi::nvme_pair64_capacity(&mut pair), 63);
    assert_eq!(ffi::nvme_pair64_pending(&mut pair), 0);
    assert_eq!(ffi::nvme_pair64_cq_index(&mut pair), 0);
    assert!(ffi::nvme_pair64_phase(&mut pair));

    let sub = ffi::nvme_pair64_submit(&mut pair, rw_cmd).expect("submit cmd 0");
    assert_eq!(sub.sq_index, 0);
    assert_eq!(sub.tail, 1);
    assert_eq!(sub.owner, 0);
    assert_eq!(ffi::nvme_pair64_pending(&mut pair), 1);

    // Wrong phase -> NotReady (-1)
    let mut wrong_phase = comp;
    wrong_phase.phase = false;
    assert_eq!(ffi::nvme_pair64_complete(&mut pair, wrong_phase), Err(-1));
    assert_eq!(ffi::nvme_pair64_pending(&mut pair), 1);

    // Valid completion -> Receipt
    let rec = ffi::nvme_pair64_complete(&mut pair, comp).expect("complete cmd 0");
    assert_eq!(rec.owner, 0);
    assert_eq!(rec.cq_head, 1);
    assert_eq!(rec.completion.result, 0xdead_beef);
    assert_eq!(ffi::nvme_pair64_pending(&mut pair), 0);
    assert_eq!(ffi::nvme_pair64_cq_index(&mut pair), 1);

    // Poisoning blocks subsequent submissions with Controller (5)
    ffi::nvme_pair64_poison(&mut pair);
    assert_eq!(ffi::nvme_pair64_submit(&mut pair, rw_cmd), Err(5));

    // 6. Byte-slice wrappers (`&[u8]`): ControllerInfo, Namespace, Range, ActiveNamespaces
    let mut ctrl_page = [0u8; 4096];
    ctrl_page[77] = 5; // MDTS = 5 -> 2^(12+5) = 131072 bytes
    ctrl_page[263] = 1; // NPSS = 1 -> 2 power states
    ctrl_page[512] = 0x66; // SQES min=6, max=6
    ctrl_page[513] = 0x44; // CQES min=4, max=4
    ctrl_page[516..520].copy_from_slice(&4u32.to_le_bytes()); // NN = 4
    ctrl_page[525] = 1; // VWC = true
    let info = ffi::nvme_controller_info_parse(&ctrl_page).expect("parse ControllerInfo");
    assert_eq!(info.namespace_count, 4);
    assert!(info.has_max_transfer);
    assert_eq!(info.max_transfer_bytes, 131072);
    assert!(info.volatile_write_cache);
    assert_eq!(info.power_state_count, 2);
    // Short slice rejected cleanly via &[u8] length
    assert_eq!(ffi::nvme_controller_info_parse(&ctrl_page[..128]), Err(1));

    let mut ns_page = [0u8; 4096];
    ns_page[0..8].copy_from_slice(&2048u64.to_le_bytes()); // blocks
    ns_page[8..16].copy_from_slice(&2048u64.to_le_bytes()); // capacity
    ns_page[16..24].copy_from_slice(&1024u64.to_le_bytes()); // used
    ns_page[128 + 2] = 9; // 512-byte blocks (shift = 9)
    let ns = ffi::nvme_namespace_parse(1, &ns_page).expect("parse Namespace");
    assert_eq!(ns.id, 1);
    assert_eq!(ns.blocks, 2048);
    assert_eq!(ns.sectors, 2048);
    assert_eq!(ns.block_shift, 9);
    assert!(!ns.read_only);

    let rng = ffi::nvme_namespace_range(ns, 16, 8, 65536).expect("namespace range");
    assert_eq!(rng.lba, 16);
    assert_eq!(rng.blocks, 8);
    assert_eq!(rng.bytes, 4096);

    let mut active_page = [0u8; 4096];
    active_page[0..4].copy_from_slice(&1u32.to_le_bytes());
    active_page[4..8].copy_from_slice(&3u32.to_le_bytes());
    let active = ffi::nvme_active_namespaces_parse(0, &active_page).expect("active namespaces");
    assert_eq!(active.len, 2);
    assert_eq!(active.ids[0], 1);
    assert_eq!(active.ids[1], 3);

    println!("PASS: nvme_rust_consumer (Rust 2024 #![forbid(unsafe_code)] + freestanding nvme_abi.o)");
}
