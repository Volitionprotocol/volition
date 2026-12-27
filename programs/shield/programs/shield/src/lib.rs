//! shield: a private pool for the chain's native coin.
//! Notes live as hashes in a Merkle tree. To spend, the owner proves in zero knowledge that they own notes in the tree
//! and that amounts add up, and publishes a nullifier so the same note can never be spent twice. The chain learns
//! nothing about who paid, who was paid or how much. What goes in and out of the pool is public.
//! `shielded` is the turnstile: the pool can never pay out more than was put in, whatever a proof says.
//! Every encrypted note is stored on-chain in the same transaction set, so a wallet can be rebuilt from chain state alone.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{hash::hashv, program::invoke_signed, system_instruction, system_program};
use solana_program::poseidon::{self, Endianness, Parameters};

mod groth16;
mod vk;

declare_id!("GNbZSTXnwEKDknLhrRENN4rWHy4egcoBW6yLVPu1RGCF");

pub const ADMIN: Pubkey = pubkey!("DLHZgdJP7aez8gvwN4hUhpPnJ34Xf5CUysB3Nki99xea"); // only this key can create the pool
pub const MAX_FEE_BPS: u16 = 300;
pub const LEVELS: usize = 24;
pub const ROOTS: usize = 256;
pub const VAULT_RENT: u64 = 890_880; // keeps the vault account alive, never counted as shielded

pub const DATA_LEN: usize = 3568; // two encrypted notes, 1784 bytes each, whether real or padding
pub const NOTES_HEAD: usize = 208;
pub const NOTES_DISC: &[u8; 8] = b"shnotes1";
pub const ADDR_DISC: &[u8; 8] = b"shaddr01";
pub const ADDR_LEN: usize = 1312; // pk 32, x25519 32, ml-kem-768 1184, the wallet's signature over those 64

#[program]
pub mod shield {
    use super::*;

    pub fn init(ctx: Context<Init>, fee_bps: u16, cap: u64) -> Result<()> {
        require!(fee_bps <= MAX_FEE_BPS, ShieldError::Fee);
        let mut s = ctx.accounts.state.load_init()?;
        s.admin = ctx.accounts.admin.key();
        s.pending_admin = s.admin;
        s.treasury = ctx.accounts.treasury.key();
        s.cap = cap;
        s.fee_bps = fee_bps as u64;
        s.vault_bump = ctx.bumps.vault as u64;
        let mut z = [0u8; 32];
        for i in 0..LEVELS {
            s.zeros[i] = z;
            s.filled[i] = z;
            z = h2(&z, &z)?;
        }
        s.roots[0] = z;
        anchor_lang::system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(), anchor_lang::system_program::Transfer {
            from: ctx.accounts.admin.to_account_info(), to: ctx.accounts.vault.to_account_info() }), VAULT_RENT)
    }

    /// These only ever affect money going IN: the treasury is used by deposits alone, `paused` and `cap` stop deposits alone.
    /// A new admin takes over only after signing `accept_admin`.
    pub fn set_config(ctx: Context<SetConfig>, fee_bps: u16, cap: u64, paused: bool, new_admin: Pubkey) -> Result<()> {
        require!(fee_bps <= MAX_FEE_BPS, ShieldError::Fee);
        let mut s = ctx.accounts.state.load_mut()?;
        s.treasury = ctx.accounts.treasury.key();
        s.fee_bps = fee_bps as u64;
        s.cap = cap;
        s.paused = paused as u64;
        s.pending_admin = new_admin;
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let mut s = ctx.accounts.state.load_mut()?;
        require!(s.pending_admin == ctx.accounts.admin.key(), ShieldError::Admin);
        s.admin = s.pending_admin;
        Ok(())
    }

    /// Publish the keys others need to pay you privately. Sent in pieces; it ends with the wallet's own
    /// signature, which senders verify, so neither a half-written one nor a lying RPC server can pass for it.
    pub fn set_address(ctx: Context<SetAddress>, offset: u16, bytes: Vec<u8>) -> Result<()> {
        let (o, a) = (offset as usize, &ctx.accounts.address);
        require!(o + bytes.len() <= ADDR_LEN, ShieldError::Size);
        let w = ctx.accounts.wallet.key();
        if a.owner == &system_program::ID {
            create_pda(&ctx.accounts.wallet, a, &ctx.accounts.system_program, 40 + ADDR_LEN, &[b"addr", w.as_ref(), &[ctx.bumps.address]])?;
            let mut d = a.try_borrow_mut_data()?;
            d[..8].copy_from_slice(ADDR_DISC);
            d[8..40].copy_from_slice(w.as_ref());
        }
        let mut d = a.try_borrow_mut_data()?;
        require!(d.len() == 40 + ADDR_LEN && &d[..8] == ADDR_DISC, ShieldError::Notes);
        d[40 + o..40 + o + bytes.len()].copy_from_slice(&bytes);
        Ok(())
    }

    /// Start uploading the two encrypted notes of a transfer.
    pub fn open_notes(ctx: Context<OpenNotes>, nf0: [u8; 32], bytes: Vec<u8>) -> Result<()> {
        require!(bytes.len() <= DATA_LEN, ShieldError::Size);
        let p = ctx.accounts.payer.key();
        let n = &ctx.accounts.notes;
        create_pda(&ctx.accounts.payer, n, &ctx.accounts.system_program, NOTES_HEAD + DATA_LEN, &[b"note", p.as_ref(), &nf0, &[ctx.bumps.notes]])?;
        let mut d = n.try_borrow_mut_data()?;
        d[..8].copy_from_slice(NOTES_DISC);
        d[8..40].copy_from_slice(p.as_ref());
        d[NOTES_HEAD..NOTES_HEAD + bytes.len()].copy_from_slice(&bytes);
        Ok(())
    }

    pub fn write_notes(ctx: Context<EditNotes>, offset: u16, bytes: Vec<u8>) -> Result<()> {
        let o = offset as usize;
        require!(o + bytes.len() <= DATA_LEN, ShieldError::Size);
        let mut d = ctx.accounts.notes.try_borrow_mut_data()?;
        open_and_owned(&d, &ctx.accounts.payer.key())?;
        d[NOTES_HEAD + o..NOTES_HEAD + o + bytes.len()].copy_from_slice(&bytes);
        Ok(())
    }

    /// Give up on an upload that was never used and take the rent back. A used one is permanent.
    pub fn drop_notes(ctx: Context<EditNotes>) -> Result<()> {
        let n = ctx.accounts.notes.to_account_info();
        open_and_owned(&n.try_borrow_data()?, &ctx.accounts.payer.key())?;
        let l = n.lamports();
        **n.try_borrow_mut_lamports()? = 0;
        **ctx.accounts.payer.to_account_info().try_borrow_mut_lamports()? += l;
        n.assign(&system_program::ID);
        n.realloc(0, false).map_err(Into::into)
    }

    /// Shield (ext > 0), send privately (ext = 0) or unshield (ext < 0). `fee` leaves the pool and pays whoever submits,
    /// so the sender's own wallet never has to appear.
    pub fn transact(ctx: Context<Transact>, proof: [u8; 256], root: [u8; 32], nf: [[u8; 32]; 2], cm: [[u8; 32]; 2], ext: i64, fee: u64) -> Result<()> {
        let a = &ctx.accounts;
        let payer = a.payer.key();
        for x in nf.iter().chain(cm.iter()) {
            // one number = one byte string. Without this, nf and nf+r are two accounts for the same note: a double spend
            require!(groth16::in_field(x), ShieldError::Field);
        }
        require!(nf[0] != nf[1], ShieldError::Spent);

        // 1. what the proof must be bound to
        let mut eh = {
            let d = a.notes.try_borrow_data()?;
            open_and_owned(&d, &payer)?;
            let dh = hashv(&[&d[NOTES_HEAD..]]).to_bytes();
            hashv(&[b"shield-v1", crate::ID.as_ref(), a.recipient.key.as_ref(), payer.as_ref(), &ext.to_le_bytes(), &fee.to_le_bytes(), &dh]).to_bytes()
        };
        eh[0] = 0; // fits the field
        let out = if ext < 0 { ext.unsigned_abs() } else { 0 };
        let leaving = out.checked_add(fee).ok_or(ShieldError::Math)?;
        let public = if ext > 0 {
            require!(fee == 0, ShieldError::Fee);
            groth16::from_u64(ext as u64)
        } else {
            groth16::neg_u64(leaving)
        };

        // 2. the proof
        let mut s = a.state.load_mut()?;
        // a full tree takes no new notes, but coins must always be able to leave. No note can be kept then, so the sender must
        // say "no change" by uploading all zeros (the proof covers those bytes): an ordinary withdrawal fails instead of losing its change
        let full = s.next_index as usize + 2 > 1 << LEVELS;
        require!(!full || (ext < 0 && a.notes.try_borrow_data()?[NOTES_HEAD..].iter().all(|b| *b == 0)), ShieldError::Full);
        require!(root != [0u8; 32] && s.roots.iter().any(|r| r == &root), ShieldError::Root);
        require!(groth16::verify(&proof, &[root, public, eh, nf[0], nf[1], cm[0], cm[1]]), ShieldError::Proof);

        // 3. burn the nullifiers. create_pda fails if one exists already
        create_pda(&a.payer, &a.nf0, &a.system_program, 0, &[b"nf", &nf[0], &[ctx.bumps.nf0]])?;
        create_pda(&a.payer, &a.nf1, &a.system_program, 0, &[b"nf", &nf[1], &[ctx.bumps.nf1]])?;

        // 4. money
        let sys = a.system_program.to_account_info();
        if ext > 0 {
            let amt = ext as u64;
            require!(s.paused == 0, ShieldError::Paused);
            require_keys_eq!(a.treasury.key(), s.treasury, ShieldError::Fee);
            let cut = (amt as u128 * s.fee_bps as u128 / 10_000) as u64;
            s.shielded = s.shielded.checked_add(amt).ok_or(ShieldError::Math)?;
            require!(s.shielded <= s.cap, ShieldError::Cap);
            s.total_in = s.total_in.wrapping_add(amt);
            anchor_lang::system_program::transfer(CpiContext::new(sys.clone(), anchor_lang::system_program::Transfer { from: a.payer.to_account_info(), to: a.vault.to_account_info() }), amt)?;
            if cut > 0 {
                anchor_lang::system_program::transfer(CpiContext::new(sys, anchor_lang::system_program::Transfer { from: a.payer.to_account_info(), to: a.treasury.to_account_info() }), cut)?;
            }
        } else if leaving > 0 {
            s.shielded = s.shielded.checked_sub(leaving).ok_or(ShieldError::Turnstile)?;
            s.total_out = s.total_out.wrapping_add(leaving);
            let seeds: &[&[u8]] = &[b"vault", &[s.vault_bump as u8]];
            for (to, l) in [(a.recipient.to_account_info(), out), (a.payer.to_account_info(), fee)] {
                if l > 0 {
                    anchor_lang::system_program::transfer(CpiContext::new_with_signer(sys.clone(), anchor_lang::system_program::Transfer { from: a.vault.to_account_info(), to }, &[seeds]), l)?;
                }
            }
        }

        // 5. add the two new notes to the tree
        if full {
            a.notes.try_borrow_mut_data()?[200] = 2; // sealed, not in the tree
            return Ok(());
        }
        let index = s.next_index;
        let (mut cur, mut i) = (h2(&cm[0], &cm[1])?, index >> 1);
        for l in 1..LEVELS {
            cur = if i & 1 == 0 {
                s.filled[l] = cur;
                h2(&cur, &s.zeros[l])?
            } else {
                h2(&s.filled[l], &cur)?
            };
            i >>= 1;
        }
        s.next_index = index + 2;
        s.root_at = (s.root_at + 1) % ROOTS as u64;
        let at = s.root_at as usize;
        s.roots[at] = cur;

        // 6. seal the encrypted notes for good
        let mut d = a.notes.try_borrow_mut_data()?;
        d[40..48].copy_from_slice(&index.to_le_bytes());
        d[48..56].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
        d[56..88].copy_from_slice(&nf[0]);
        d[88..120].copy_from_slice(&nf[1]);
        d[120..152].copy_from_slice(&cm[0]);
        d[152..184].copy_from_slice(&cm[1]);
        d[184..192].copy_from_slice(&ext.to_le_bytes());
        d[192..200].copy_from_slice(&fee.to_le_bytes());
        d[200] = 1;
        Ok(())
    }
}

fn h2(a: &[u8; 32], b: &[u8; 32]) -> Result<[u8; 32]> {
    Ok(poseidon::hashv(Parameters::Bn254X5, Endianness::BigEndian, &[a, b]).map_err(|_| ShieldError::Field)?.to_bytes())
}

fn vault_key() -> Pubkey {
    Pubkey::find_program_address(&[b"vault"], &crate::ID).0
}

fn open_and_owned(d: &[u8], payer: &Pubkey) -> Result<()> {
    require!(d.len() == NOTES_HEAD + DATA_LEN && &d[..8] == NOTES_DISC && &d[8..40] == payer.as_ref() && d[200] == 0, ShieldError::Notes);
    Ok(())
}

/// Create a program-owned account at a PDA. Works when somebody already sent lamports there; fails if it already exists.
fn create_pda<'a>(payer: &Signer<'a>, acc: &UncheckedAccount<'a>, sys: &Program<'a, System>, space: usize, seeds: &[&[u8]]) -> Result<()> {
    let (acc, payer, sys) = (acc.to_account_info(), payer.to_account_info(), sys.to_account_info());
    require!(acc.owner == &system_program::ID && acc.data_is_empty(), ShieldError::Spent);
    let need = Rent::get()?.minimum_balance(space).saturating_sub(acc.lamports());
    if need > 0 {
        anchor_lang::solana_program::program::invoke(&system_instruction::transfer(payer.key, acc.key, need), &[payer, acc.clone(), sys.clone()])?;
    }
    if space > 0 {
        invoke_signed(&system_instruction::allocate(acc.key, space as u64), &[acc.clone(), sys.clone()], &[seeds])?;
    }
    invoke_signed(&system_instruction::assign(acc.key, &crate::ID), &[acc, sys], &[seeds])?;
    Ok(())
}

#[account(zero_copy)]
pub struct State {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub pending_admin: Pubkey,
    pub shielded: u64,
    pub cap: u64,
    pub fee_bps: u64,
    pub paused: u64,
    pub vault_bump: u64,
    pub next_index: u64,
    pub root_at: u64,
    pub total_in: u64,
    pub total_out: u64,
    pub zeros: [[u8; 32]; LEVELS],
    pub filled: [[u8; 32]; LEVELS],
    pub roots: [[u8; 32]; ROOTS],
}

#[derive(Accounts)]
pub struct Init<'info> {
    #[account(mut, address = ADMIN @ ShieldError::Admin)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + std::mem::size_of::<State>(), seeds = [b"state"], bump)]
    pub state: AccountLoader<'info, State>,
    /// CHECK: system-owned PDA that holds the shielded coins
    #[account(mut, seeds = [b"vault"], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: a plain wallet that can receive
    #[account(mut, owner = system_program::ID @ ShieldError::Fee, constraint = !treasury.executable && treasury.key() != vault.key() @ ShieldError::Fee)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump, has_one = admin @ ShieldError::Admin)]
    pub state: AccountLoader<'info, State>,
    /// CHECK: a plain wallet that can receive
    #[account(mut, owner = system_program::ID @ ShieldError::Fee, constraint = !treasury.executable && treasury.key() != vault_key() @ ShieldError::Fee)]
    pub treasury: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump)]
    pub state: AccountLoader<'info, State>,
}

#[derive(Accounts)]
pub struct SetAddress<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    /// CHECK: created and checked by hand
    #[account(mut, seeds = [b"addr", wallet.key().as_ref()], bump)]
    pub address: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(nf0: [u8; 32])]
pub struct OpenNotes<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: created by hand
    #[account(mut, seeds = [b"note", payer.key().as_ref(), nf0.as_ref()], bump)]
    pub notes: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EditNotes<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: owner, tag, payer and "not used yet" are checked by hand
    #[account(mut, owner = crate::ID @ ShieldError::Notes)]
    pub notes: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(proof: [u8; 256], root: [u8; 32], nf: [[u8; 32]; 2])]
pub struct Transact<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump)]
    pub state: AccountLoader<'info, State>,
    /// CHECK: system-owned PDA
    #[account(mut, seeds = [b"vault"], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: owner, tag, payer and "not used yet" are checked by hand
    #[account(mut, owner = crate::ID @ ShieldError::Notes)]
    pub notes: UncheckedAccount<'info>,
    /// CHECK: must not exist yet
    #[account(mut, seeds = [b"nf", nf[0].as_ref()], bump)]
    pub nf0: UncheckedAccount<'info>,
    /// CHECK: must not exist yet
    #[account(mut, seeds = [b"nf", nf[1].as_ref()], bump)]
    pub nf1: UncheckedAccount<'info>,
    /// CHECK: any address; the proof is bound to it
    #[account(mut, constraint = recipient.key() != vault.key() @ ShieldError::Recipient)]
    pub recipient: UncheckedAccount<'info>,
    /// CHECK: only a deposit pays it, and only a deposit checks it, so no treasury setting can stop a withdrawal
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum ShieldError {
    #[msg("only the admin can do this")]
    Admin,
    #[msg("bad fee")]
    Fee,
    #[msg("too large")]
    Size,
    #[msg("bad notes account")]
    Notes,
    #[msg("value out of range")]
    Field,
    #[msg("already spent")]
    Spent,
    #[msg("the pool moved on, prove again")]
    Root,
    #[msg("the proof does not hold")]
    Proof,
    #[msg("shielding is paused")]
    Paused,
    #[msg("the pool is at its cap")]
    Cap,
    #[msg("more than the pool holds")]
    Turnstile,
    #[msg("the tree is full")]
    Full,
    #[msg("bad recipient")]
    Recipient,
    #[msg("overflow")]
    Math,
}
