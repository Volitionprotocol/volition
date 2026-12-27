pragma circom 2.1.6;
// Shielded transfer: 2 notes in, 2 notes out. Same shape as a Zcash join-split.
//   ak = H(sk)                     spend authority (sk never leaves the owner)
//   pk = H(ak, nk)                 who a note belongs to. (ak, nk) can see everything but cannot spend
//   cm = H(1, amount, pk, blind)   the note, a leaf of the tree
//   nf = H(nk, cm, index)          published when the note is spent, so it can be spent only once
include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";
include "../node_modules/circomlib/circuits/switcher.circom";

template Note() {
  signal input amount, pk, blind;
  signal output out;
  component h = Poseidon(4);
  h.inputs[0] <== 1; h.inputs[1] <== amount; h.inputs[2] <== pk; h.inputs[3] <== blind;
  out <== h.out;
}

template MerkleRoot(levels) {
  signal input leaf, index, path[levels];
  signal output root;
  component bits = Num2Bits(levels); bits.in <== index; // index < 2^levels, one single value per position
  component sw[levels], h[levels];
  signal cur[levels + 1]; cur[0] <== leaf;
  for (var i = 0; i < levels; i++) {
    sw[i] = Switcher(); sw[i].sel <== bits.out[i]; sw[i].L <== cur[i]; sw[i].R <== path[i];
    h[i] = Poseidon(2); h[i].inputs[0] <== sw[i].outL; h[i].inputs[1] <== sw[i].outR;
    cur[i + 1] <== h[i].out;
  }
  root <== cur[levels];
}

template Shield(levels) {
  signal input root, publicAmount, extHash, nf[2], cm[2];                      // public
  signal input inAmount[2], inBlind[2], inIndex[2], inPath[2][levels], sk[2], nk[2]; // private
  signal input outAmount[2], outPk[2], outBlind[2];

  component ak[2], pk[2], note[2], tree[2], nul[2], eq[2], outNote[2], range[2];
  for (var i = 0; i < 2; i++) {
    ak[i] = Poseidon(1); ak[i].inputs[0] <== sk[i];
    pk[i] = Poseidon(2); pk[i].inputs[0] <== ak[i].out; pk[i].inputs[1] <== nk[i];
    note[i] = Note(); note[i].amount <== inAmount[i]; note[i].pk <== pk[i].out; note[i].blind <== inBlind[i];
    nul[i] = Poseidon(3); nul[i].inputs[0] <== nk[i]; nul[i].inputs[1] <== note[i].out; nul[i].inputs[2] <== inIndex[i];
    nul[i].out === nf[i];
    tree[i] = MerkleRoot(levels); tree[i].leaf <== note[i].out; tree[i].index <== inIndex[i];
    for (var j = 0; j < levels; j++) tree[i].path[j] <== inPath[i][j];
    // a note worth something must be in the tree. A zero note is padding and may be made up
    eq[i] = ForceEqualIfEnabled(); eq[i].enabled <== inAmount[i]; eq[i].in[0] <== root; eq[i].in[1] <== tree[i].root;
  }
  for (var i = 0; i < 2; i++) {
    range[i] = Num2Bits(64); range[i].in <== outAmount[i];
    outNote[i] = Note(); outNote[i].amount <== outAmount[i]; outNote[i].pk <== outPk[i]; outNote[i].blind <== outBlind[i];
    outNote[i].out === cm[i];
  }
  component same = IsEqual(); same.in[0] <== nf[0]; same.in[1] <== nf[1]; same.out === 0;
  inAmount[0] + inAmount[1] + publicAmount === outAmount[0] + outAmount[1];
  signal bind; bind <== extHash * extHash; // ties recipient, fee and encrypted notes to this proof
}
component main {public [root, publicAmount, extHash, nf, cm]} = Shield(24);
