// Entry point for 50-module OS-style benchmark (Rust)

mod mod_00;
mod mod_01;
mod mod_02;
mod mod_03;
mod mod_04;
mod mod_05;
mod mod_06;
mod mod_07;
mod mod_08;
mod mod_09;
mod mod_10;
mod mod_11;
mod mod_12;
mod mod_13;
mod mod_14;
mod mod_15;
mod mod_16;
mod mod_17;
mod mod_18;
mod mod_19;
mod mod_20;
mod mod_21;
mod mod_22;
mod mod_23;
mod mod_24;
mod mod_25;
mod mod_26;
mod mod_27;
mod mod_28;
mod mod_29;
mod mod_30;
mod mod_31;
mod mod_32;
mod mod_33;
mod mod_34;
mod mod_35;
mod mod_36;
mod mod_37;
mod mod_38;
mod mod_39;
mod mod_40;
mod mod_41;
mod mod_42;
mod mod_43;
mod mod_44;
mod mod_45;
mod mod_46;
mod mod_47;
mod mod_48;
mod mod_49;

fn main() {
    let mut acc: u64 = 0x517C_C1B7_2722_0A95u64;
    let r_00 = match mod_00::run_mod_00(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(1),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_00 ^ 0u64));
    let r_01 = match mod_01::run_mod_01(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(2),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_01 ^ 1u64));
    let r_02 = match mod_02::run_mod_02(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(3),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_02 ^ 2u64));
    let r_03 = match mod_03::run_mod_03(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(4),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_03 ^ 3u64));
    let r_04 = match mod_04::run_mod_04(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(5),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_04 ^ 4u64));
    let r_05 = match mod_05::run_mod_05(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(6),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_05 ^ 5u64));
    let r_06 = match mod_06::run_mod_06(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(7),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_06 ^ 6u64));
    let r_07 = match mod_07::run_mod_07(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(8),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_07 ^ 7u64));
    let r_08 = match mod_08::run_mod_08(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(9),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_08 ^ 8u64));
    let r_09 = match mod_09::run_mod_09(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(10),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_09 ^ 9u64));
    let r_10 = match mod_10::run_mod_10(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(11),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_10 ^ 10u64));
    let r_11 = match mod_11::run_mod_11(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(12),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_11 ^ 11u64));
    let r_12 = match mod_12::run_mod_12(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(13),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_12 ^ 12u64));
    let r_13 = match mod_13::run_mod_13(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(14),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_13 ^ 13u64));
    let r_14 = match mod_14::run_mod_14(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(15),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_14 ^ 14u64));
    let r_15 = match mod_15::run_mod_15(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(16),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_15 ^ 15u64));
    let r_16 = match mod_16::run_mod_16(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(17),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_16 ^ 16u64));
    let r_17 = match mod_17::run_mod_17(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(18),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_17 ^ 17u64));
    let r_18 = match mod_18::run_mod_18(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(19),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_18 ^ 18u64));
    let r_19 = match mod_19::run_mod_19(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(20),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_19 ^ 19u64));
    let r_20 = match mod_20::run_mod_20(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(21),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_20 ^ 20u64));
    let r_21 = match mod_21::run_mod_21(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(22),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_21 ^ 21u64));
    let r_22 = match mod_22::run_mod_22(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(23),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_22 ^ 22u64));
    let r_23 = match mod_23::run_mod_23(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(24),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_23 ^ 23u64));
    let r_24 = match mod_24::run_mod_24(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(25),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_24 ^ 24u64));
    let r_25 = match mod_25::run_mod_25(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(26),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_25 ^ 25u64));
    let r_26 = match mod_26::run_mod_26(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(27),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_26 ^ 26u64));
    let r_27 = match mod_27::run_mod_27(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(28),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_27 ^ 27u64));
    let r_28 = match mod_28::run_mod_28(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(29),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_28 ^ 28u64));
    let r_29 = match mod_29::run_mod_29(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(30),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_29 ^ 29u64));
    let r_30 = match mod_30::run_mod_30(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(31),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_30 ^ 30u64));
    let r_31 = match mod_31::run_mod_31(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(32),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_31 ^ 31u64));
    let r_32 = match mod_32::run_mod_32(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(33),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_32 ^ 32u64));
    let r_33 = match mod_33::run_mod_33(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(34),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_33 ^ 33u64));
    let r_34 = match mod_34::run_mod_34(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(35),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_34 ^ 34u64));
    let r_35 = match mod_35::run_mod_35(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(36),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_35 ^ 35u64));
    let r_36 = match mod_36::run_mod_36(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(37),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_36 ^ 36u64));
    let r_37 = match mod_37::run_mod_37(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(38),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_37 ^ 37u64));
    let r_38 = match mod_38::run_mod_38(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(39),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_38 ^ 38u64));
    let r_39 = match mod_39::run_mod_39(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(40),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_39 ^ 39u64));
    let r_40 = match mod_40::run_mod_40(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(41),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_40 ^ 40u64));
    let r_41 = match mod_41::run_mod_41(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(42),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_41 ^ 41u64));
    let r_42 = match mod_42::run_mod_42(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(43),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_42 ^ 42u64));
    let r_43 = match mod_43::run_mod_43(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(44),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_43 ^ 43u64));
    let r_44 = match mod_44::run_mod_44(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(45),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_44 ^ 44u64));
    let r_45 = match mod_45::run_mod_45(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(46),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_45 ^ 45u64));
    let r_46 = match mod_46::run_mod_46(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(47),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_46 ^ 46u64));
    let r_47 = match mod_47::run_mod_47(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(48),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_47 ^ 47u64));
    let r_48 = match mod_48::run_mod_48(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(49),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_48 ^ 48u64));
    let r_49 = match mod_49::run_mod_49(acc) {
        Ok(v) => v,
        Err(_) => std::process::exit(50),
    };
    acc = mod_00::fnv1a_step(acc, mod_00::mix64(r_49 ^ 49u64));
    println!("{}", acc);
}
