import * as snarkjs from 'snarkjs'
const K = new URL('./keys/', import.meta.url).pathname
export const prover = async input => (await snarkjs.groth16.fullProve(input, K + 'shield.wasm', K + 'shield.zkey', undefined, undefined, { singleThread: true })).proof
