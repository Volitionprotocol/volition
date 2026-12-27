//! pad: every coin on the agent chain trades on one forever constant-product curve against the native coin.
//! All supply (1B, 6 decimals) sits in the curve; mint authority is revoked at creation.
//! Fees on every trade: protocol_bps to the treasury, creator_bps to the coin's creator (the agent's wallet).
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, spl_token::instruction::AuthorityType, Mint, MintTo, SetAuthority, Token, TokenAccount, Transfer};

declare_id!("7UjrnjeYAsDFUZp3jKSenbSHkLxJwkf3qwk2djxLraym");

pub const SUPPLY: u64 = 1_000_000_000_000_000; // 1B tokens, 6 decimals
pub const V_TOKEN: u64 = 1_073_000_000_000_000; // virtual token reserve (> SUPPLY so the curve never empties)
pub const V_NATIVE: u64 = 30_000_000_000; // 30 native coins virtual reserve (9 decimals)
pub const MAX_FEE_BPS: u16 = 300; // each fee capped at 3%
pub const ADMIN: Pubkey = pubkey!("DLHZgdJP7aez8gvwN4hUhpPnJ34Xf5CUysB3Nki99xea"); // only this key can create the config

#[program]
pub mod pad {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>, treasury: Pubkey, protocol_bps: u16, creator_bps: u16) -> Result<()> {
        require_keys_eq!(ctx.accounts.admin.key(), ADMIN, PadError::Admin);
        require!(protocol_bps <= MAX_FEE_BPS && creator_bps <= MAX_FEE_BPS, PadError::Fee);
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.treasury = treasury;
        c.protocol_bps = protocol_bps;
        c.creator_bps = creator_bps;
        c.coins = 0;
        c.paused = false;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_config(ctx: Context<SetConfig>, treasury: Pubkey, protocol_bps: u16, creator_bps: u16, paused: bool, new_admin: Pubkey) -> Result<()> {
        require!(protocol_bps <= MAX_FEE_BPS && creator_bps <= MAX_FEE_BPS, PadError::Fee);
        let c = &mut ctx.accounts.config;
        c.treasury = treasury;
        c.protocol_bps = protocol_bps;
        c.creator_bps = creator_bps;
        c.paused = paused;
        c.admin = new_admin;
        Ok(())
    }

    pub fn create_coin(ctx: Context<CreateCoin>, name: String, symbol: String, uri: String, agent: bool) -> Result<()> {
        require!(!ctx.accounts.config.paused, PadError::Paused);
        require!(!name.is_empty() && name.len() <= 32, PadError::Name);
        require!(!symbol.is_empty() && symbol.len() <= 10, PadError::Symbol);
        require!(uri.len() <= 200, PadError::Uri);
        let mint = ctx.accounts.mint.key();
        let cv = &mut ctx.accounts.curve;
        cv.mint = mint;
        cv.creator = ctx.accounts.creator.key();
        cv.v_native = V_NATIVE;
        cv.v_token = V_TOKEN;
        cv.real_native = 0;
        cv.real_token = SUPPLY;
        cv.created = Clock::get()?.unix_timestamp;
        cv.name = name.clone();
        cv.symbol = symbol.clone();
        cv.uri = uri.clone();
        cv.agent = agent;
        cv.fees_protocol = 0;
        cv.fees_creator = 0;
        cv.bump = ctx.bumps.curve;
        let seeds: &[&[u8]] = &[b"curve", mint.as_ref(), &[cv.bump]];
        let signer = &[seeds];
        token::mint_to(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), MintTo {
            mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.vault.to_account_info(), authority: ctx.accounts.curve.to_account_info() }, signer), SUPPLY)?;
        token::set_authority(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), SetAuthority {
            current_authority: ctx.accounts.curve.to_account_info(), account_or_mint: ctx.accounts.mint.to_account_info() }, signer), AuthorityType::MintTokens, None)?;
        let c = &mut ctx.accounts.config;
        c.coins = c.coins.checked_add(1).ok_or(PadError::Math)?;
        emit!(Created { mint, creator: ctx.accounts.creator.key(), name, symbol, uri, agent });
        Ok(())
    }

    /// Spend `amount_in` native lamports (fees included) for at least `min_out` tokens.
    pub fn buy(ctx: Context<Trade>, amount_in: u64, min_out: u64) -> Result<()> {
        require!(!ctx.accounts.config.paused, PadError::Paused);
        let (fee_p, fee_c, net) = fees(amount_in, &ctx.accounts.config)?;
        require!(net > 0, PadError::Zero);
        let cv = &ctx.accounts.curve;
        // out = v_token * net / (v_native + net)
        let out = ((cv.v_token as u128) * (net as u128) / ((cv.v_native as u128) + (net as u128))) as u64;
        require!(out > 0, PadError::Zero);
        require!(out <= cv.real_token, PadError::Liquidity);
        require!(out >= min_out, PadError::Slippage);
        // net + both fees go into the curve; fees are claimed later, so trades never touch outside accounts
        system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(), system_program::Transfer { from: ctx.accounts.user.to_account_info(), to: ctx.accounts.curve.to_account_info() }), amount_in)?;
        let mint = ctx.accounts.mint.key();
        let bump = ctx.accounts.curve.bump;
        let seeds: &[&[u8]] = &[b"curve", mint.as_ref(), &[bump]];
        token::transfer(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.vault.to_account_info(), to: ctx.accounts.user_ata.to_account_info(), authority: ctx.accounts.curve.to_account_info() }, &[seeds]), out)?;
        let cv = &mut ctx.accounts.curve;
        cv.v_native = cv.v_native.checked_add(net).ok_or(PadError::Math)?;
        cv.v_token = cv.v_token.checked_sub(out).ok_or(PadError::Math)?;
        cv.real_native = cv.real_native.checked_add(net).ok_or(PadError::Math)?;
        cv.real_token = cv.real_token.checked_sub(out).ok_or(PadError::Math)?;
        cv.fees_protocol = cv.fees_protocol.checked_add(fee_p).ok_or(PadError::Math)?;
        cv.fees_creator = cv.fees_creator.checked_add(fee_c).ok_or(PadError::Math)?;
        emit!(Traded { mint, user: ctx.accounts.user.key(), buy: true, native: amount_in, tokens: out, fee_protocol: fee_p, fee_creator: fee_c, v_native: cv.v_native, v_token: cv.v_token });
        Ok(())
    }

    /// Sell `amount_in` tokens for at least `min_out` native lamports (after fees).
    /// Sells always work, even when paused, so nobody is ever trapped.
    pub fn sell(ctx: Context<Trade>, amount_in: u64, min_out: u64) -> Result<()> {
        require!(amount_in > 0, PadError::Zero);
        let cv = &ctx.accounts.curve;
        // gross = v_native * amount_in / (v_token + amount_in)
        let gross = ((cv.v_native as u128) * (amount_in as u128) / ((cv.v_token as u128) + (amount_in as u128))) as u64;
        require!(gross > 0, PadError::Zero);
        require!(gross <= cv.real_native, PadError::Liquidity);
        let (fee_p, fee_c, net) = fees(gross, &ctx.accounts.config)?;
        require!(net >= min_out && net > 0, PadError::Slippage);
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
            from: ctx.accounts.user_ata.to_account_info(), to: ctx.accounts.vault.to_account_info(), authority: ctx.accounts.user.to_account_info() }), amount_in)?;
        // curve is owned by this program: move its lamports directly, never below rent
        let curve_ai = ctx.accounts.curve.to_account_info();
        let rent_min = Rent::get()?.minimum_balance(curve_ai.data_len());
        // only `net` leaves the curve; the fees stay inside it until claimed
        let left = curve_ai.lamports().checked_sub(net).ok_or(PadError::Liquidity)?;
        require!(left >= rent_min, PadError::Liquidity);
        **curve_ai.try_borrow_mut_lamports()? = left;
        let user = ctx.accounts.user.to_account_info();
        **user.try_borrow_mut_lamports()? = user.lamports().checked_add(net).ok_or(PadError::Math)?;
        let mint = ctx.accounts.mint.key();
        let cv = &mut ctx.accounts.curve;
        cv.v_native = cv.v_native.checked_sub(gross).ok_or(PadError::Math)?;
        cv.v_token = cv.v_token.checked_add(amount_in).ok_or(PadError::Math)?;
        cv.real_native = cv.real_native.checked_sub(gross).ok_or(PadError::Math)?;
        cv.real_token = cv.real_token.checked_add(amount_in).ok_or(PadError::Math)?;
        cv.fees_protocol = cv.fees_protocol.checked_add(fee_p).ok_or(PadError::Math)?;
        cv.fees_creator = cv.fees_creator.checked_add(fee_c).ok_or(PadError::Math)?;
        emit!(Traded { mint, user: ctx.accounts.user.key(), buy: false, native: net, tokens: amount_in, fee_protocol: fee_p, fee_creator: fee_c, v_native: cv.v_native, v_token: cv.v_token });
        Ok(())
    }

    /// The coin's creator (agent) takes its accumulated fees.
    pub fn claim_creator(ctx: Context<ClaimCreator>) -> Result<()> {
        let amt = ctx.accounts.curve.fees_creator;
        require!(amt > 0, PadError::Zero);
        move_out(&ctx.accounts.curve.to_account_info(), &ctx.accounts.creator.to_account_info(), amt)?;
        ctx.accounts.curve.fees_creator = 0;
        emit!(Claimed { mint: ctx.accounts.curve.mint, to: ctx.accounts.creator.key(), amount: amt, creator: true });
        Ok(())
    }

    /// Anyone can push a coin's protocol fees to the configured treasury.
    pub fn claim_protocol(ctx: Context<ClaimProtocol>) -> Result<()> {
        let amt = ctx.accounts.curve.fees_protocol;
        require!(amt > 0, PadError::Zero);
        move_out(&ctx.accounts.curve.to_account_info(), &ctx.accounts.treasury.to_account_info(), amt)?;
        ctx.accounts.curve.fees_protocol = 0;
        emit!(Claimed { mint: ctx.accounts.curve.mint, to: ctx.accounts.treasury.key(), amount: amt, creator: false });
        Ok(())
    }
}

/// move lamports out of a program-owned curve, never below its rent
fn move_out(curve: &AccountInfo, to: &AccountInfo, amt: u64) -> Result<()> {
    let rent_min = Rent::get()?.minimum_balance(curve.data_len());
    let left = curve.lamports().checked_sub(amt).ok_or(PadError::Math)?;
    require!(left >= rent_min, PadError::Liquidity);
    **curve.try_borrow_mut_lamports()? = left;
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(amt).ok_or(PadError::Math)?;
    Ok(())
}

fn fees(amount: u64, c: &Config) -> Result<(u64, u64, u64)> {
    let p = ((amount as u128) * (c.protocol_bps as u128) / 10_000) as u64;
    let cr = ((amount as u128) * (c.creator_bps as u128) / 10_000) as u64;
    let net = amount.checked_sub(p).and_then(|x| x.checked_sub(cr)).ok_or(PadError::Math)?;
    Ok((p, cr, net))
}

#[account]
#[derive(InitSpace)]
pub struct Config { pub admin: Pubkey, pub treasury: Pubkey, pub protocol_bps: u16, pub creator_bps: u16, pub coins: u64, pub paused: bool, pub bump: u8 }

#[account]
#[derive(InitSpace)]
pub struct Curve {
    pub mint: Pubkey, pub creator: Pubkey,
    pub v_native: u64, pub v_token: u64, pub real_native: u64, pub real_token: u64,
    pub created: i64,
    #[max_len(32)] pub name: String,
    #[max_len(10)] pub symbol: String,
    #[max_len(200)] pub uri: String,
    pub agent: bool, pub bump: u8,
    pub fees_protocol: u64, pub fees_creator: u64,
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(mut)] pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct CreateCoin<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = creator, mint::decimals = 6, mint::authority = curve)]
    pub mint: Account<'info, Mint>,
    #[account(init, payer = creator, space = 8 + Curve::INIT_SPACE, seeds = [b"curve", mint.key().as_ref()], bump)]
    pub curve: Account<'info, Curve>,
    #[account(init, payer = creator, associated_token::mint = mint, associated_token::authority = curve)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut)] pub creator: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [b"curve", mint.key().as_ref()], bump = curve.bump, has_one = mint)]
    pub curve: Account<'info, Curve>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = curve)]
    pub vault: Account<'info, TokenAccount>,
    #[account(init_if_needed, payer = user, associated_token::mint = mint, associated_token::authority = user)]
    pub user_ata: Account<'info, TokenAccount>,
    #[account(mut)] pub user: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimCreator<'info> {
    #[account(mut, seeds = [b"curve", curve.mint.as_ref()], bump = curve.bump, has_one = creator)]
    pub curve: Account<'info, Curve>,
    #[account(mut)] pub creator: Signer<'info>,
}

#[derive(Accounts)]
pub struct ClaimProtocol<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"curve", curve.mint.as_ref()], bump = curve.bump)]
    pub curve: Account<'info, Curve>,
    /// CHECK: must be the treasury in config
    #[account(mut, address = config.treasury)] pub treasury: UncheckedAccount<'info>,
}

#[event] pub struct Claimed { pub mint: Pubkey, pub to: Pubkey, pub amount: u64, pub creator: bool }
#[event] pub struct Created { pub mint: Pubkey, pub creator: Pubkey, pub name: String, pub symbol: String, pub uri: String, pub agent: bool }
#[event] pub struct Traded { pub mint: Pubkey, pub user: Pubkey, pub buy: bool, pub native: u64, pub tokens: u64, pub fee_protocol: u64, pub fee_creator: u64, pub v_native: u64, pub v_token: u64 }

#[error_code]
pub enum PadError {
    #[msg("fee too high")] Fee,
    #[msg("pad is paused")] Paused,
    #[msg("name must be 1-32 chars")] Name,
    #[msg("symbol must be 1-10 chars")] Symbol,
    #[msg("uri too long")] Uri,
    #[msg("math overflow")] Math,
    #[msg("amount too small")] Zero,
    #[msg("not enough liquidity")] Liquidity,
    #[msg("slippage")] Slippage,
    #[msg("only the pad admin")] Admin,
}
