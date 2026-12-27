//! Groth16 over BN254 with the runtime's own curve operations. Points and numbers are big-endian (EIP-197 layout).
use crate::vk::*;
use solana_program::alt_bn128::prelude::*;

/// the scalar field size r
pub const R: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d, 0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

pub fn in_field(x: &[u8; 32]) -> bool {
    x < &R
}
pub fn from_u64(v: u64) -> [u8; 32] {
    let mut o = [0u8; 32];
    o[24..].copy_from_slice(&v.to_be_bytes());
    o
}
/// r - v, and 0 for 0
pub fn neg_u64(v: u64) -> [u8; 32] {
    if v == 0 {
        return [0u8; 32];
    }
    let (b, mut o, mut borrow) = (from_u64(v), [0u8; 32], 0i16);
    for i in (0..32).rev() {
        let mut d = R[i] as i16 - b[i] as i16 - borrow;
        borrow = (d < 0) as i16;
        if d < 0 {
            d += 256;
        }
        o[i] = d as u8;
    }
    o
}

/// proof = -A (64) | B (128) | C (64). The runtime rejects points off the curve or outside the right subgroup.
pub fn verify(proof: &[u8; 256], inputs: &[[u8; 32]; 7]) -> bool {
    let mut x: [u8; 64] = IC[0];
    for (i, s) in inputs.iter().enumerate() {
        if !in_field(s) {
            return false;
        }
        let mut m = [0u8; 96];
        m[..64].copy_from_slice(&IC[i + 1]);
        m[64..].copy_from_slice(s);
        let Ok(p) = alt_bn128_multiplication(&m) else { return false };
        let mut a = [0u8; 128];
        a[..64].copy_from_slice(&x);
        a[64..].copy_from_slice(&p);
        let Ok(sum) = alt_bn128_addition(&a) else { return false };
        x.copy_from_slice(&sum);
    }
    let mut e = Vec::with_capacity(768);
    e.extend_from_slice(&proof[..192]);
    e.extend_from_slice(&ALPHA);
    e.extend_from_slice(&BETA);
    e.extend_from_slice(&x);
    e.extend_from_slice(&GAMMA);
    e.extend_from_slice(&proof[192..]);
    e.extend_from_slice(&DELTA);
    match alt_bn128_pairing(&e) {
        Ok(r) => r.len() == 32 && r[31] == 1 && r[..31].iter().all(|b| *b == 0),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers() {
        assert_eq!(neg_u64(0), [0u8; 32]);
        let mut m1 = R;
        m1[31] = 0;
        assert_eq!(neg_u64(1), m1);
        assert!(in_field(&neg_u64(u64::MAX)));
        assert!(!in_field(&R));
        // neg(v) + v == r
        for v in [1u64, 255, 256, 1 << 40, u64::MAX] {
            let (a, b, mut c, mut o) = (neg_u64(v), from_u64(v), 0u16, [0u8; 32]);
            for i in (0..32).rev() {
                let t = a[i] as u16 + b[i] as u16 + c;
                o[i] = t as u8;
                c = t >> 8;
            }
            assert_eq!(o, R);
        }
    }
}
