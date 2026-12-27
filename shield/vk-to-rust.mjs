// verification key -> constants for the on-chain verifier
import { readFileSync, writeFileSync } from 'fs'
const vk = JSON.parse(readFileSync(new URL('./keys/vk.json', import.meta.url)))
const be = s => Array.from(Buffer.from(BigInt(s).toString(16).padStart(64, '0'), 'hex'))
const g1 = p => [...be(p[0]), ...be(p[1])], g2 = p => [...be(p[0][1]), ...be(p[0][0]), ...be(p[1][1]), ...be(p[1][0])]
const arr = a => '[' + a.join(', ') + ']'
writeFileSync(new URL('../programs/shield/programs/shield/src/vk.rs', import.meta.url), `// made by shield/vk-to-rust.mjs from shield/keys/vk.json. Do not edit.
pub const ALPHA: [u8; 64] = ${arr(g1(vk.vk_alpha_1))};
pub const BETA: [u8; 128] = ${arr(g2(vk.vk_beta_2))};
pub const GAMMA: [u8; 128] = ${arr(g2(vk.vk_gamma_2))};
pub const DELTA: [u8; 128] = ${arr(g2(vk.vk_delta_2))};
pub const IC: [[u8; 64]; ${vk.IC.length}] = [\n${vk.IC.map(p => '    ' + arr(g1(p)) + ',').join('\n')}\n];
`)
