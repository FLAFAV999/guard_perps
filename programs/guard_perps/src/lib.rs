use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

declare_id!("Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk");

const LAMPORTS_PER_SOL_U128: u128 = 1_000_000_000;
const BPS: u128 = 10_000;
const SECONDS_PER_HOUR: u128 = 3_600;
/// Oldest accepted price, for both the pair's oracle and the pool's SOL collateral oracle.
/// V3 (audit H-1): 60 s instead of 300 s, so a stale price is a much smaller free option.
const MAX_ORACLE_AGE_SECONDS: i64 = 60;
/// V3 (audit H-1): a manual close needs at least this long since open (or since a rescue).
/// Rescue, TP/SL and liquidation are not gated, so risk protection stays immediate.
const MIN_HOLD_SECONDS: i64 = 15;
/// The open fee never drops below this, however much a trade rebalances the market.
const MIN_OPEN_FEE_BPS: u16 = 2;
const MIN_COLLATERAL_LAMPORTS: u64 = 10_000_000; // 0.01 SOL

#[program]
pub mod guard_perps {
    use super::*;

    /// Creates the shared pool and fixes its fee schedule. The vault PDA holds all collateral.
    pub fn initialize_pool(
        ctx: Context<InitializePool>,
        sol_feed_id: [u8; 32],
        initial_sol_price: u64, // 6-decimal USD
        base_fee_bps: u16,
        borrow_rate_bps_per_hour: u16,
        max_skew_fee_bps: u16,
    ) -> Result<()> {
        require!(sol_feed_id != [0u8; 32], PerpError::InvalidFeedId);
        require!(initial_sol_price > 0, PerpError::InvalidPrice);
        require!(
            (MIN_OPEN_FEE_BPS..=100).contains(&base_fee_bps)
                && max_skew_fee_bps <= 100
                && borrow_rate_bps_per_hour <= 100,
            PerpError::InvalidFeeConfig
        );

        let pool = &mut ctx.accounts.pool;
        pool.authority = ctx.accounts.authority.key();
        pool.sol_feed_id = sol_feed_id;
        pool.sol_oracle_price = initial_sol_price;
        pool.sol_last_updated = Clock::get()?.unix_timestamp;
        pool.base_fee_bps = base_fee_bps;
        pool.borrow_rate_bps_per_hour = borrow_rate_bps_per_hour;
        pool.max_skew_fee_bps = max_skew_fee_bps;
        pool.total_fees_collected_usd = 0;
        pool.total_open_interest_usd = 0;
        pool.total_locked_collateral_usd = 0;
        pool.bump = ctx.bumps.pool;
        pool.vault_bump = ctx.bumps.vault;

        msg!(
            "Pool initialized | SOL Price: {} | Base Fee: {} bps | Borrow: {} bps/h | Max Skew: {} bps",
            initial_sol_price,
            base_fee_bps,
            borrow_rate_bps_per_hour,
            max_skew_fee_bps
        );
        Ok(())
    }

    /// Adds one trading pair. A pair whose feed is the pool's SOL feed also refreshes the SOL price.
    pub fn initialize_market(
        ctx: Context<InitializeMarket>,
        feed_id: [u8; 32],
        symbol: [u8; 16],
        initial_price: u64,
        max_leverage: u8,
        maintenance_margin_bps: u16,
    ) -> Result<()> {
        require!(feed_id != [0u8; 32], PerpError::InvalidFeedId);
        require!(is_valid_symbol(&symbol), PerpError::InvalidSymbol);
        require!(initial_price > 0, PerpError::InvalidPrice);
        require!(
            (1..=20).contains(&max_leverage),
            PerpError::InvalidLeverage
        );
        require!(
            (200..=5000).contains(&maintenance_margin_bps),
            PerpError::InvalidRiskConfig
        );

        let now = Clock::get()?.unix_timestamp;
        let pool = &mut ctx.accounts.pool;
        let market = &mut ctx.accounts.market;
        market.pool = pool.key();
        market.feed_id = feed_id;
        market.symbol = symbol;
        market.oracle_price = initial_price;
        market.last_updated = now;
        market.max_leverage = max_leverage;
        market.maintenance_margin_bps = maintenance_margin_bps;
        market.total_long_size_usd = 0;
        market.total_short_size_usd = 0;
        market.bump = ctx.bumps.market;

        if feed_id == pool.sol_feed_id {
            pool.sol_oracle_price = initial_price;
            pool.sol_last_updated = now;
        }

        msg!(
            "Market initialized | Market: {} | Price: {} | Max Leverage: {}x | Maint Margin: {} bps",
            symbol_str(&symbol),
            initial_price,
            max_leverage,
            maintenance_margin_bps
        );
        Ok(())
    }

    /// Anyone can add liquidity; it pays winning traders and keeper rewards.
    pub fn fund_pool(ctx: Context<FundPool>, amount: u64) -> Result<()> {
        require!(amount > 0, PerpError::InvalidAmount);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.funder.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            amount,
        )?;
        msg!("Pool funded with {} lamports", amount);
        Ok(())
    }

    /// Pushes a pair's price. On the SOL pair it also moves the pool's SOL collateral price, which
    /// is the only way that price moves (audit L-1: there is no separate update_sol_price in V3).
    pub fn update_price(ctx: Context<UpdatePrice>, new_price: u64) -> Result<()> {
        require!(new_price > 0, PerpError::InvalidPrice);
        let now = Clock::get()?.unix_timestamp;
        let pool = &mut ctx.accounts.pool;
        let market = &mut ctx.accounts.market;
        market.oracle_price = new_price;
        market.last_updated = now;
        if market.feed_id == pool.sol_feed_id {
            pool.sol_oracle_price = new_price;
            pool.sol_last_updated = now;
        }
        msg!(
            "Oracle price updated | Market: {} | Price: {}",
            symbol_str(&market.symbol),
            new_price
        );
        Ok(())
    }

    /// Opens a position. Unguarded positions are unlimited; a wallet holds at most one guarded one.
    pub fn open_position(
        ctx: Context<OpenPosition>,
        is_long: bool,
        collateral_lamports: u64,
        leverage: u8,
        take_profit_price: u64, // 0 disables
        stop_loss_price: u64,   // 0 disables
        guard_loss_bps: u16,    // 0 disables the Guardian
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require_fresh_prices(&ctx.accounts.pool, &ctx.accounts.market, now)?;
        require!(
            collateral_lamports >= MIN_COLLATERAL_LAMPORTS,
            PerpError::InvalidAmount
        );
        let market_key = ctx.accounts.market.key();
        let pool_key = ctx.accounts.pool.key();
        let owner_key = ctx.accounts.owner.key();
        let maintenance_margin_bps = ctx.accounts.market.maintenance_margin_bps;
        require!(
            leverage >= 1 && leverage <= ctx.accounts.market.max_leverage,
            PerpError::InvalidLeverage
        );

        // One guarded position per wallet; unguarded ones skip this check entirely.
        let user_state = &mut ctx.accounts.user_state;
        if user_state.owner == Pubkey::default() {
            user_state.owner = owner_key;
            user_state.pool = pool_key;
            user_state.bump = ctx.bumps.user_state;
        }
        if guard_loss_bps > 0 {
            require!(
                !user_state.has_active_guard,
                PerpError::ActiveGuardianPositionExists
            );
            require!(leverage >= 2, PerpError::GuardRequiresHigherLeverage);
            let max_guard_loss_bps = 10_000u16
                .checked_sub(maintenance_margin_bps)
                .ok_or(PerpError::MathOverflow)?;
            require!(
                guard_loss_bps >= 500 && guard_loss_bps < max_guard_loss_bps,
                PerpError::InvalidGuardConfig
            );
            user_state.has_active_guard = true;
        }
        let position_id = user_state.next_position_id;
        user_state.next_position_id = position_id
            .checked_add(1)
            .ok_or(PerpError::MathOverflow)?;

        let entry_price = ctx.accounts.market.oracle_price;
        if is_long {
            require!(
                take_profit_price == 0 || take_profit_price > entry_price,
                PerpError::InvalidTpSl
            );
            require!(
                stop_loss_price == 0 || stop_loss_price < entry_price,
                PerpError::InvalidTpSl
            );
        } else {
            require!(
                take_profit_price == 0 || take_profit_price < entry_price,
                PerpError::InvalidTpSl
            );
            require!(
                stop_loss_price == 0 || stop_loss_price > entry_price,
                PerpError::InvalidTpSl
            );
        }

        // Measured before this trade's collateral lands, so a trader cannot back their own size.
        // It still contains every open position's collateral; free_lp_usd below takes that out.
        let sol_price = ctx.accounts.pool.sol_oracle_price;
        let vault_value_usd = (available_vault_lamports(&ctx.accounts.vault)? as u128)
            .checked_mul(sol_price as u128)
            .ok_or(PerpError::MathOverflow)?
            / LAMPORTS_PER_SOL_U128;

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            collateral_lamports,
        )?;

        // Collateral is valued with the SOL price; the position itself tracks the pair's price.
        let gross_collateral_usd = (collateral_lamports as u128)
            .checked_mul(sol_price as u128)
            .ok_or(PerpError::MathOverflow)?
            / LAMPORTS_PER_SOL_U128;
        let preliminary_size_usd = gross_collateral_usd
            .checked_mul(leverage as u128)
            .ok_or(PerpError::MathOverflow)?;
        let preliminary_size_u64 =
            u64::try_from(preliminary_size_usd).map_err(|_| PerpError::MathOverflow)?;

        let fee_bps = open_fee_bps(
            &ctx.accounts.pool,
            &ctx.accounts.market,
            is_long,
            preliminary_size_u64,
        )?;
        let open_fee_usd = preliminary_size_usd
            .checked_mul(fee_bps as u128)
            .ok_or(PerpError::MathOverflow)?
            / BPS;
        let net_collateral_usd = gross_collateral_usd
            .checked_sub(open_fee_usd)
            .ok_or(PerpError::InvalidAmount)?;
        require!(net_collateral_usd > 0, PerpError::InvalidAmount);
        let size_usd_u128 = net_collateral_usd
            .checked_mul(leverage as u128)
            .ok_or(PerpError::MathOverflow)?;

        let collateral_usd =
            u64::try_from(net_collateral_usd).map_err(|_| PerpError::MathOverflow)?;
        let size_usd = u64::try_from(size_usd_u128).map_err(|_| PerpError::MathOverflow)?;
        let open_fee_u64 = u64::try_from(open_fee_usd).map_err(|_| PerpError::MathOverflow)?;

        // A stop-loss must fire before the position becomes liquidatable.
        if stop_loss_price > 0 {
            let sl_equity =
                pnl_at_price(size_usd, entry_price, is_long, stop_loss_price)? + collateral_usd as i128;
            let maintenance = maintenance_threshold_usd(collateral_usd, maintenance_margin_bps);
            require!(sl_equity > maintenance, PerpError::InvalidTpSl);
        }

        // V3 global open-interest cap (audit M-1): notional summed over every market of the pool
        // may not exceed the LP's own capital, i.e. the vault minus the collateral traders have
        // locked in open positions. Adding a market never adds capacity.
        let free_lp_usd = vault_value_usd
            .saturating_sub(ctx.accounts.pool.total_locked_collateral_usd as u128);
        let global_oi_after = (ctx.accounts.pool.total_open_interest_usd as u128)
            .checked_add(size_usd as u128)
            .ok_or(PerpError::MathOverflow)?;
        require!(
            global_oi_after <= free_lp_usd,
            PerpError::OpenInterestCapExceeded
        );

        let pool = &mut ctx.accounts.pool;
        pool.total_fees_collected_usd = pool.total_fees_collected_usd.saturating_add(open_fee_u64);
        pool.total_open_interest_usd = pool
            .total_open_interest_usd
            .checked_add(size_usd)
            .ok_or(PerpError::MathOverflow)?;
        pool.total_locked_collateral_usd = pool
            .total_locked_collateral_usd
            .checked_add(collateral_usd)
            .ok_or(PerpError::MathOverflow)?;
        let (pool_oi_usd, pool_locked_usd) =
            (pool.total_open_interest_usd, pool.total_locked_collateral_usd);

        let market = &mut ctx.accounts.market;
        add_open_interest(market, is_long, size_usd)?;

        let position = &mut ctx.accounts.position;
        position.owner = owner_key;
        position.market = market_key;
        position.is_long = is_long;
        position.collateral_lamports = collateral_lamports;
        position.collateral_usd = collateral_usd;
        position.size_usd = size_usd;
        position.entry_price = entry_price;
        position.take_profit_price = take_profit_price;
        position.stop_loss_price = stop_loss_price;
        position.guard_loss_bps = guard_loss_bps;
        position.leverage = leverage;
        position.rescue_count = 0;
        position.opened_at = now;
        position.position_id = position_id;
        position.had_guard_slot = guard_loss_bps > 0;
        position.bump = ctx.bumps.position;

        msg!(
            "Position opened | Market: {} | Id: {} | Side: {} | Entry: {} | Size USD: {} | Collateral USD: {} | Collateral Lamports: {} | Leverage: {}x | Guard: {} bps | Open Fee USD: {} | Fee: {} bps | SOL Price: {} | Free LP USD: {} | Global OI USD: {} | Locked Collateral USD: {}",
            symbol_str(&market.symbol),
            position_id,
            if is_long { "LONG" } else { "SHORT" },
            entry_price,
            size_usd,
            collateral_usd,
            collateral_lamports,
            leverage,
            guard_loss_bps,
            open_fee_u64,
            fee_bps,
            sol_price,
            free_lp_usd,
            pool_oi_usd,
            pool_locked_usd
        );
        Ok(())
    }

    /// Closes a healthy position: equity minus borrow and close fees goes to the owner.
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require_fresh_prices(&ctx.accounts.pool, &ctx.accounts.market, now)?;
        // Audit H-1: no open-then-close around a single price publish.
        require!(
            now.saturating_sub(ctx.accounts.position.opened_at) >= MIN_HOLD_SECONDS,
            PerpError::MinHoldTimeNotMet
        );

        let settlement = settle(
            &ctx.accounts.pool,
            &ctx.accounts.market,
            &ctx.accounts.position,
            now,
        )?;
        let available = available_vault_lamports(&ctx.accounts.vault)?;
        require!(
            settlement.payout_lamports <= available,
            PerpError::InsufficientPoolLiquidity
        );
        if settlement.payout_lamports > 0 {
            transfer_from_vault(
                &ctx.accounts.vault,
                &ctx.accounts.owner.to_account_info(),
                &ctx.accounts.system_program,
                ctx.accounts.pool.key(),
                ctx.accounts.pool.vault_bump,
                settlement.payout_lamports,
            )?;
        }

        let position = &ctx.accounts.position;
        let pool = &mut ctx.accounts.pool;
        pool.total_fees_collected_usd = pool
            .total_fees_collected_usd
            .saturating_add(settlement.fees_usd);
        release_pool_totals(pool, position);
        remove_open_interest(&mut ctx.accounts.market, position.is_long, position.size_usd);
        if position.had_guard_slot {
            ctx.accounts.user_state.has_active_guard = false;
        }

        msg!(
            "Position closed manually | Market: {} | Id: {} | Exit Price: {} | Payout USD: {} | Payout: {} lamports | Close Fee USD: {} | Borrow Fee USD: {} | SOL Price: {}",
            symbol_str(&ctx.accounts.market.symbol),
            position.position_id,
            ctx.accounts.market.oracle_price,
            settlement.payout_usd,
            settlement.payout_lamports,
            settlement.close_fee_usd,
            settlement.borrow_fee_usd,
            ctx.accounts.pool.sol_oracle_price
        );
        Ok(())
    }

    /// Guardian airbag: halves leverage once, when net equity falls into the owner's safety band.
    pub fn guardian_rescue(ctx: Context<GuardianRescue>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require_fresh_prices(&ctx.accounts.pool, &ctx.accounts.market, now)?;

        let position = &ctx.accounts.position;
        require!(position.guard_loss_bps > 0, PerpError::GuardNotEnabled);
        require!(position.rescue_count == 0, PerpError::AlreadyRescued);
        require!(position.leverage >= 2, PerpError::GuardRequiresHigherLeverage);

        let price = ctx.accounts.market.oracle_price;
        let sol_price = ctx.accounts.pool.sol_oracle_price;
        let equity = position_equity(
            position,
            price,
            ctx.accounts.pool.borrow_rate_bps_per_hour,
            now,
        )?;
        let guard_threshold = (position.collateral_usd as i128)
            * (10_000i128 - position.guard_loss_bps as i128)
            / 10_000;
        let maintenance = maintenance_threshold_usd(
            position.collateral_usd,
            ctx.accounts.market.maintenance_margin_bps,
        );
        require!(
            equity.net_equity_usd <= guard_threshold,
            PerpError::GuardThresholdNotReached
        );
        require!(
            equity.net_equity_usd > maintenance,
            PerpError::AlreadyLiquidatable
        );

        // net equity > maintenance >= 0 here, so the casts below are lossless
        let equity_u128 = equity.net_equity_usd as u128;
        let keeper_fee_usd = equity_u128 / 100;

        // Clamped, not failed: a thin vault must never block the rescue itself.
        let keeper_fee_lamports = usd_to_lamports(keeper_fee_usd, sol_price)?;
        let final_keeper_fee =
            keeper_fee_lamports.min(available_vault_lamports(&ctx.accounts.vault)?);
        // Audit L-2: the trader is charged only what the keeper was actually paid.
        let actual_keeper_fee_usd = ((final_keeper_fee as u128)
            .checked_mul(sol_price as u128)
            .ok_or(PerpError::MathOverflow)?
            / LAMPORTS_PER_SOL_U128)
            .min(keeper_fee_usd);

        let new_collateral_usd_u128 = equity_u128 - actual_keeper_fee_usd;
        let new_collateral_usd =
            u64::try_from(new_collateral_usd_u128).map_err(|_| PerpError::MathOverflow)?;
        require!(new_collateral_usd > 0, PerpError::InvalidAmount);
        let old_leverage = position.leverage;
        let new_leverage = (old_leverage / 2).max(1);
        let new_size_usd = u64::try_from(
            new_collateral_usd_u128
                .checked_mul(new_leverage as u128)
                .ok_or(PerpError::MathOverflow)?,
        )
        .map_err(|_| PerpError::MathOverflow)?;

        if final_keeper_fee > 0 {
            transfer_from_vault(
                &ctx.accounts.vault,
                &ctx.accounts.keeper.to_account_info(),
                &ctx.accounts.system_program,
                ctx.accounts.pool.key(),
                ctx.accounts.pool.vault_bump,
                final_keeper_fee,
            )?;
        }

        // The borrow fee accrued so far is realised now, because opened_at restarts below.
        let borrow_fee_usd = u64::try_from(equity.borrow_fee_usd).unwrap_or(u64::MAX);
        let pool = &mut ctx.accounts.pool;
        pool.total_fees_collected_usd = pool.total_fees_collected_usd.saturating_add(borrow_fee_usd);

        let old_size_usd = ctx.accounts.position.size_usd;
        let old_collateral_usd = ctx.accounts.position.collateral_usd;
        let is_long = ctx.accounts.position.is_long;
        // The pool totals follow the resized position, like the market's OI does.
        pool.total_open_interest_usd = pool
            .total_open_interest_usd
            .saturating_sub(old_size_usd)
            .checked_add(new_size_usd)
            .ok_or(PerpError::MathOverflow)?;
        pool.total_locked_collateral_usd = pool
            .total_locked_collateral_usd
            .saturating_sub(old_collateral_usd)
            .checked_add(new_collateral_usd)
            .ok_or(PerpError::MathOverflow)?;
        remove_open_interest(&mut ctx.accounts.market, is_long, old_size_usd);
        add_open_interest(&mut ctx.accounts.market, is_long, new_size_usd)?;

        let position = &mut ctx.accounts.position;
        position.collateral_lamports = usd_to_lamports(new_collateral_usd_u128, sol_price)?;
        position.collateral_usd = new_collateral_usd;
        position.size_usd = new_size_usd;
        position.entry_price = price;
        position.leverage = new_leverage;
        position.opened_at = now;
        position.guard_loss_bps = 0; // single-shot airbag; had_guard_slot keeps the wallet's slot taken
        position.rescue_count = position.rescue_count.saturating_add(1);

        msg!(
            "Guardian Auto-Rescued position | Market: {} | Id: {} | Price: {} | Leverage: {}x -> {}x | New Size USD: {} | New Collateral USD: {} | Net Equity USD: {} | Keeper Fee: {} lamports | Keeper Fee USD: {} | Borrow Fee USD: {} | SOL Price: {}",
            symbol_str(&ctx.accounts.market.symbol),
            position.position_id,
            price,
            old_leverage,
            new_leverage,
            new_size_usd,
            new_collateral_usd,
            equity_u128,
            final_keeper_fee,
            actual_keeper_fee_usd,
            borrow_fee_usd,
            sol_price
        );
        Ok(())
    }

    /// Permissionless TP/SL execution: 99% of the settled payout to the owner, 1% to the keeper.
    pub fn execute_tp_sl(ctx: Context<ExecuteTpSl>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require_fresh_prices(&ctx.accounts.pool, &ctx.accounts.market, now)?;

        let position = &ctx.accounts.position;
        // Audit L-3: a keeper cannot bundle guardian_rescue + execute_tp_sl in one transaction
        // (one timestamp) to take both keeper fees. The rescue sets opened_at to its own second.
        if position.rescue_count > 0 {
            require!(
                now > position.opened_at,
                PerpError::CannotExecuteSameSecondAsRescue
            );
        }
        let price = ctx.accounts.market.oracle_price;
        let tp = position.take_profit_price;
        let sl = position.stop_loss_price;
        let triggered = if position.is_long {
            (tp > 0 && price >= tp) || (sl > 0 && price <= sl)
        } else {
            (tp > 0 && price <= tp) || (sl > 0 && price >= sl)
        };
        require!(triggered, PerpError::TriggerConditionNotMet);

        let settlement = settle(&ctx.accounts.pool, &ctx.accounts.market, position, now)?;
        let available = available_vault_lamports(&ctx.accounts.vault)?;
        require!(
            settlement.payout_lamports <= available,
            PerpError::InsufficientPoolLiquidity
        );
        let keeper_fee = settlement.payout_lamports / 100;
        let owner_payout = settlement.payout_lamports - keeper_fee;
        if keeper_fee > 0 {
            transfer_from_vault(
                &ctx.accounts.vault,
                &ctx.accounts.keeper.to_account_info(),
                &ctx.accounts.system_program,
                ctx.accounts.pool.key(),
                ctx.accounts.pool.vault_bump,
                keeper_fee,
            )?;
        }
        if owner_payout > 0 {
            transfer_from_vault(
                &ctx.accounts.vault,
                &ctx.accounts.owner.to_account_info(),
                &ctx.accounts.system_program,
                ctx.accounts.pool.key(),
                ctx.accounts.pool.vault_bump,
                owner_payout,
            )?;
        }

        let position = &ctx.accounts.position;
        let pool = &mut ctx.accounts.pool;
        pool.total_fees_collected_usd = pool
            .total_fees_collected_usd
            .saturating_add(settlement.fees_usd);
        release_pool_totals(pool, position);
        remove_open_interest(&mut ctx.accounts.market, position.is_long, position.size_usd);
        if position.had_guard_slot {
            ctx.accounts.user_state.has_active_guard = false;
        }

        msg!(
            "TP/SL executed by Keeper | Market: {} | Id: {} | Price: {} | Payout USD: {} | Trader Payout: {} lamports | Keeper Fee: {} lamports | Close Fee USD: {} | Borrow Fee USD: {} | SOL Price: {}",
            symbol_str(&ctx.accounts.market.symbol),
            position.position_id,
            price,
            settlement.payout_usd,
            owner_payout,
            keeper_fee,
            settlement.close_fee_usd,
            settlement.borrow_fee_usd,
            ctx.accounts.pool.sol_oracle_price
        );
        Ok(())
    }

    /// Liquidates a position at or below maintenance: 20% of what is left to the liquidator.
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require_fresh_prices(&ctx.accounts.pool, &ctx.accounts.market, now)?;

        let position = &ctx.accounts.position;
        let price = ctx.accounts.market.oracle_price;
        let sol_price = ctx.accounts.pool.sol_oracle_price;
        let equity = position_equity(
            position,
            price,
            ctx.accounts.pool.borrow_rate_bps_per_hour,
            now,
        )?;
        let maintenance = maintenance_threshold_usd(
            position.collateral_usd,
            ctx.accounts.market.maintenance_margin_bps,
        );
        require!(
            equity.net_equity_usd <= maintenance,
            PerpError::NotLiquidatable
        );

        // The liquidator always gets the position's rent (close = liquidator), even at zero equity.
        let mut reward_usd: u128 = 0;
        let mut final_reward: u64 = 0;
        if equity.net_equity_usd > 0 {
            reward_usd = equity.net_equity_usd as u128 / 5;
            let reward = usd_to_lamports(reward_usd, sol_price)?;
            final_reward = reward.min(available_vault_lamports(&ctx.accounts.vault)?);
            if final_reward > 0 {
                transfer_from_vault(
                    &ctx.accounts.vault,
                    &ctx.accounts.liquidator.to_account_info(),
                    &ctx.accounts.system_program,
                    ctx.accounts.pool.key(),
                    ctx.accounts.pool.vault_bump,
                    final_reward,
                )?;
            }
        }

        release_pool_totals(&mut ctx.accounts.pool, position);
        remove_open_interest(&mut ctx.accounts.market, position.is_long, position.size_usd);
        if position.had_guard_slot {
            ctx.accounts.user_state.has_active_guard = false;
        }

        msg!(
            "Position liquidated | Market: {} | Id: {} | Price: {} | Reward USD: {} | Liquidator Reward: {} lamports | SOL Price: {}",
            symbol_str(&ctx.accounts.market.symbol),
            position.position_id,
            price,
            reward_usd,
            final_reward,
            sol_price
        );
        Ok(())
    }

    /// One-off, authority only: moves all SOL from the V2 vault into the V3 vault, then closes the
    /// V2 pool and its three markets (rent back to the authority). Refuses while any V2 market
    /// still has open interest, so no V2 trader's collateral is swept with open positions.
    pub fn migrate_v2_to_v3(
        ctx: Context<MigrateV2ToV3>,
        sol_feed_id: [u8; 32],
        btc_feed_id: [u8; 32],
        eth_feed_id: [u8; 32],
    ) -> Result<()> {
        require!(
            sol_feed_id != btc_feed_id && sol_feed_id != eth_feed_id && btc_feed_id != eth_feed_id,
            PerpError::InvalidFeedId
        );
        require_v2_account(&ctx.accounts.pool_v2, GlobalPool::DISCRIMINATOR, V2_POOL_LEN)?;
        for market in [
            &ctx.accounts.market_v2_sol,
            &ctx.accounts.market_v2_btc,
            &ctx.accounts.market_v2_eth,
        ] {
            require_v2_account(market, Market::DISCRIMINATOR, V2_MARKET_LEN)?;
            let data = market.try_borrow_data()?;
            let long = u64::from_le_bytes(data[V2_MARKET_LONG_OI..V2_MARKET_LONG_OI + 8].try_into().unwrap());
            let short = u64::from_le_bytes(data[V2_MARKET_LONG_OI + 8..V2_MARKET_LONG_OI + 16].try_into().unwrap());
            require!(long == 0 && short == 0, PerpError::V2PositionsStillOpen);
        }

        let pool_v2_key = ctx.accounts.pool_v2.key();
        let amount = ctx.accounts.vault_v2.lamports();
        if amount > 0 {
            let bump = [ctx.bumps.vault_v2];
            let seeds: &[&[u8]] = &[b"vault_v2", pool_v2_key.as_ref(), &bump];
            system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    Transfer {
                        from: ctx.accounts.vault_v2.to_account_info(),
                        to: ctx.accounts.vault.to_account_info(),
                    },
                    &[seeds],
                ),
                amount,
            )?;
        }

        // Close the V2 pool and markets so no account with a V2 layout stays program-owned.
        let authority = ctx.accounts.authority.to_account_info();
        let mut rent_returned: u64 = 0;
        for account in [
            ctx.accounts.pool_v2.to_account_info(),
            ctx.accounts.market_v2_sol.to_account_info(),
            ctx.accounts.market_v2_btc.to_account_info(),
            ctx.accounts.market_v2_eth.to_account_info(),
        ] {
            rent_returned = rent_returned
                .checked_add(close_program_account(&account, &authority)?)
                .ok_or(PerpError::MathOverflow)?;
        }

        msg!(
            "V2 migrated to V3 | Vault Amount: {} lamports | Rent Returned: {} lamports",
            amount,
            rent_returned
        );
        Ok(())
    }
}

// === MATH & TRANSFER HELPERS ===

struct Equity {
    borrow_fee_usd: i128,
    net_equity_usd: i128,
}

struct Settlement {
    payout_usd: u64,
    payout_lamports: u64,
    close_fee_usd: u64,
    borrow_fee_usd: u64,
    /// Close fee actually collected plus the borrow fee
    fees_usd: u64,
}

fn require_fresh_prices(pool: &GlobalPool, market: &Market, now: i64) -> Result<()> {
    require!(
        now.saturating_sub(market.last_updated) <= MAX_ORACLE_AGE_SECONDS,
        PerpError::StalePrice
    );
    require!(
        now.saturating_sub(pool.sol_last_updated) <= MAX_ORACLE_AGE_SECONDS,
        PerpError::StaleSolPrice
    );
    Ok(())
}

/// PnL (6-decimal USD) of `size_usd` opened at `entry_price` if the pair traded at `price`.
fn pnl_at_price(size_usd: u64, entry_price: u64, is_long: bool, price: u64) -> Result<i128> {
    let entry = entry_price as i128;
    let diff = if is_long {
        price as i128 - entry
    } else {
        entry - price as i128
    };
    let pnl = (size_usd as i128)
        .checked_mul(diff)
        .ok_or(PerpError::MathOverflow)?
        .checked_div(entry)
        .ok_or(PerpError::MathOverflow)?;
    Ok(pnl)
}

/// Collateral + PnL - borrow fee accrued since `opened_at` (hourly rate, charged per second).
fn position_equity(
    position: &Position,
    price: u64,
    borrow_rate_bps_per_hour: u16,
    now: i64,
) -> Result<Equity> {
    let pnl = pnl_at_price(position.size_usd, position.entry_price, position.is_long, price)?;
    let elapsed = now.saturating_sub(position.opened_at).max(0) as u128;
    let borrow_fee = (position.size_usd as u128)
        .checked_mul(borrow_rate_bps_per_hour as u128)
        .and_then(|v| v.checked_mul(elapsed))
        .ok_or(PerpError::MathOverflow)?
        / (BPS * SECONDS_PER_HOUR);
    let borrow_fee = i128::try_from(borrow_fee).map_err(|_| PerpError::MathOverflow)?;
    let net = (position.collateral_usd as i128)
        .checked_add(pnl)
        .and_then(|v| v.checked_sub(borrow_fee))
        .ok_or(PerpError::MathOverflow)?;
    Ok(Equity {
        borrow_fee_usd: borrow_fee,
        net_equity_usd: net,
    })
}

/// Shared by close_position and execute_tp_sl: refuses liquidatable positions, takes the close fee.
fn settle(pool: &GlobalPool, market: &Market, position: &Position, now: i64) -> Result<Settlement> {
    let equity = position_equity(position, market.oracle_price, pool.borrow_rate_bps_per_hour, now)?;
    let maintenance =
        maintenance_threshold_usd(position.collateral_usd, market.maintenance_margin_bps);
    // A liquidatable position must go through `liquidate` (no dodging the liquidation penalty)
    require!(
        equity.net_equity_usd > maintenance,
        PerpError::AlreadyLiquidatable
    );
    let net = equity.net_equity_usd as u128; // > maintenance >= 0
    let close_fee = (position.size_usd as u128) * (pool.base_fee_bps as u128) / BPS;
    let collected_close_fee = close_fee.min(net);
    let payout_usd = net - collected_close_fee;
    let borrow_fee = equity.borrow_fee_usd as u128; // never negative
    let to_u64 = |v: u128| u64::try_from(v).map_err(|_| error!(PerpError::MathOverflow));
    Ok(Settlement {
        payout_usd: to_u64(payout_usd)?,
        payout_lamports: usd_to_lamports(payout_usd, pool.sol_oracle_price)?,
        close_fee_usd: to_u64(collected_close_fee)?,
        borrow_fee_usd: to_u64(borrow_fee)?,
        fees_usd: to_u64(collected_close_fee.saturating_add(borrow_fee))?,
    })
}

/// Base fee plus a skew term: up to +max_skew when the trade leaves its side heavier,
/// down to MIN_OPEN_FEE_BPS when it leaves the market balanced toward the other side.
fn open_fee_bps(pool: &GlobalPool, market: &Market, is_long: bool, size_usd: u64) -> Result<u16> {
    let (side, other) = if is_long {
        (market.total_long_size_usd, market.total_short_size_usd)
    } else {
        (market.total_short_size_usd, market.total_long_size_usd)
    };
    let side_after = side as i128 + size_usd as i128;
    let other = other as i128;
    let total = side_after + other;
    let base = pool.base_fee_bps as i128;
    if total == 0 {
        return Ok(pool.base_fee_bps);
    }
    let imbalance_bps = (side_after - other) * 10_000 / total; // -10_000..=10_000
    let adjusted = base + (pool.max_skew_fee_bps as i128) * imbalance_bps / 10_000;
    let max_fee = base + pool.max_skew_fee_bps as i128;
    let fee = adjusted.clamp(MIN_OPEN_FEE_BPS as i128, max_fee);
    u16::try_from(fee).map_err(|_| PerpError::MathOverflow.into())
}

fn add_open_interest(market: &mut Market, is_long: bool, size_usd: u64) -> Result<()> {
    let total = if is_long {
        &mut market.total_long_size_usd
    } else {
        &mut market.total_short_size_usd
    };
    *total = total.checked_add(size_usd).ok_or(PerpError::MathOverflow)?;
    Ok(())
}

/// Takes a closed or liquidated position out of the pool-wide OI and locked-collateral totals.
fn release_pool_totals(pool: &mut GlobalPool, position: &Position) {
    pool.total_open_interest_usd = pool.total_open_interest_usd.saturating_sub(position.size_usd);
    pool.total_locked_collateral_usd = pool
        .total_locked_collateral_usd
        .saturating_sub(position.collateral_usd);
}

// V2 account layouts (8-byte discriminator + fields), read only by migrate_v2_to_v3.
// GlobalPool V2: authority, sol_feed_id, sol_oracle_price, sol_last_updated, 3 x u16 fees,
// total_fees_collected_usd, bump, vault_bump.
const V2_POOL_LEN: usize = 8 + 32 + 32 + 8 + 8 + 2 + 2 + 2 + 8 + 1 + 1;
// Market V2 has the same fields as V3's Market: pool, feed_id, symbol, oracle_price,
// last_updated, max_leverage, maintenance_margin_bps, total_long, total_short, bump.
const V2_MARKET_LEN: usize = 8 + 32 + 32 + 16 + 8 + 8 + 1 + 2 + 8 + 8 + 1;
const V2_MARKET_LONG_OI: usize = 8 + 32 + 32 + 16 + 8 + 8 + 1 + 2;

/// A V2 account must carry the expected discriminator and exact V2 size before it is closed.
fn require_v2_account(account: &UncheckedAccount<'_>, discriminator: &[u8], len: usize) -> Result<()> {
    let data = account.try_borrow_data()?;
    require!(
        data.len() == len && data[..8] == *discriminator,
        anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch
    );
    Ok(())
}

/// Same steps as Anchor's `close`: lamports to `destination`, owner back to System, data freed.
fn close_program_account<'info>(
    account: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
) -> Result<u64> {
    let rent = account.lamports();
    **destination.try_borrow_mut_lamports()? = destination
        .lamports()
        .checked_add(rent)
        .ok_or(PerpError::MathOverflow)?;
    **account.try_borrow_mut_lamports()? = 0;
    account.assign(&system_program::ID);
    account.resize(0)?;
    Ok(rent)
}

fn remove_open_interest(market: &mut Market, is_long: bool, size_usd: u64) {
    let total = if is_long {
        &mut market.total_long_size_usd
    } else {
        &mut market.total_short_size_usd
    };
    *total = total.saturating_sub(size_usd);
}

/// Equity (6-decimal USD) at or below which a position is liquidatable.
fn maintenance_threshold_usd(collateral_usd: u64, maintenance_margin_bps: u16) -> i128 {
    collateral_usd as i128 * maintenance_margin_bps as i128 / 10_000
}

/// Lamports the vault can pay out while keeping its rent-exempt minimum (0-byte account).
fn available_vault_lamports(vault: &SystemAccount<'_>) -> Result<u64> {
    let rent_min = Rent::get()?.minimum_balance(0);
    Ok(vault.lamports().saturating_sub(rent_min))
}

fn usd_to_lamports(usd_amount: u128, sol_price: u64) -> Result<u64> {
    require!(sol_price > 0, PerpError::InvalidPrice);
    let lamports = usd_amount
        .checked_mul(LAMPORTS_PER_SOL_U128)
        .ok_or(PerpError::MathOverflow)?
        / sol_price as u128;
    u64::try_from(lamports).map_err(|_| PerpError::MathOverflow.into())
}

fn transfer_from_vault<'info>(
    vault: &SystemAccount<'info>,
    to: &AccountInfo<'info>,
    system_program: &Program<'info, System>,
    pool_key: Pubkey,
    vault_bump: u8,
    amount: u64,
) -> Result<()> {
    let bump = [vault_bump];
    let seeds: &[&[u8]] = &[b"vault_v3", pool_key.as_ref(), &bump];
    system_program::transfer(
        CpiContext::new_with_signer(
            system_program.key(),
            Transfer {
                from: vault.to_account_info(),
                to: to.clone(),
            },
            &[seeds],
        ),
        amount,
    )
}

/// Printable ASCII, left-aligned, zero-padded, at least one character.
fn is_valid_symbol(symbol: &[u8; 16]) -> bool {
    let len = symbol.iter().position(|&b| b == 0).unwrap_or(symbol.len());
    len > 0
        && symbol[..len].iter().all(|b| b.is_ascii_graphic())
        && symbol[len..].iter().all(|&b| b == 0)
}

fn symbol_str(symbol: &[u8; 16]) -> &str {
    let len = symbol.iter().position(|&b| b == 0).unwrap_or(symbol.len());
    core::str::from_utf8(&symbol[..len]).unwrap_or("?")
}

// === ACCOUNT CONTEXTS ===

#[derive(Accounts)]
pub struct InitializePool<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + GlobalPool::INIT_SPACE,
        seeds = [b"pool_v3", authority.key().as_ref()],
        bump
    )]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(seeds = [b"vault_v3", pool.key().as_ref()], bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(feed_id: [u8; 32])]
pub struct InitializeMarket<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [b"pool_v3", authority.key().as_ref()],
        bump = pool.bump
    )]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        init,
        payer = authority,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market_v3", pool.key().as_ref(), feed_id.as_ref()],
        bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundPool<'info> {
    #[account(seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub funder: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePrice<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [b"pool_v3", authority.key().as_ref()],
        bump = pool.bump
    )]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut, seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + UserGuardState::INIT_SPACE,
        seeds = [b"user_guard_v3", pool.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub user_state: Box<Account<'info, UserGuardState>>,
    #[account(
        init,
        payer = owner,
        space = 8 + Position::INIT_SPACE,
        seeds = [
            b"position_v3",
            market.key().as_ref(),
            owner.key().as_ref(),
            &user_state.next_position_id.to_le_bytes()
        ],
        bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(mut, seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        close = owner,
        has_one = market,
        has_one = owner,
        seeds = [
            b"position_v3",
            market.key().as_ref(),
            owner.key().as_ref(),
            &position.position_id.to_le_bytes()
        ],
        bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        mut,
        seeds = [b"user_guard_v3", pool.key().as_ref(), owner.key().as_ref()],
        bump = user_state.bump
    )]
    pub user_state: Box<Account<'info, UserGuardState>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct GuardianRescue<'info> {
    #[account(mut, seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        has_one = market,
        seeds = [
            b"position_v3",
            market.key().as_ref(),
            position.owner.as_ref(),
            &position.position_id.to_le_bytes()
        ],
        bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub keeper: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteTpSl<'info> {
    #[account(mut, seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        close = owner,
        has_one = market,
        has_one = owner,
        seeds = [
            b"position_v3",
            market.key().as_ref(),
            owner.key().as_ref(),
            &position.position_id.to_le_bytes()
        ],
        bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        mut,
        seeds = [b"user_guard_v3", pool.key().as_ref(), owner.key().as_ref()],
        bump = user_state.bump
    )]
    pub user_state: Box<Account<'info, UserGuardState>>,
    /// CHECK: Address is enforced by `has_one = owner` on `position`; only receives lamports.
    /// Deliberately not `SystemAccount`: an owner who reassigns their wallet away from the
    /// System Program must not be able to block TP/SL execution.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    #[account(mut)]
    pub keeper: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Liquidate<'info> {
    #[account(mut, seeds = [b"pool_v3", pool.authority.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [b"market_v3", pool.key().as_ref(), market.feed_id.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    // Rent goes to the liquidator: a guaranteed reward even when equity is <= 0. The owner
    // account is intentionally not required, so the owner's wallet state can't block liquidation.
    #[account(
        mut,
        close = liquidator,
        has_one = market,
        seeds = [
            b"position_v3",
            market.key().as_ref(),
            position.owner.as_ref(),
            &position.position_id.to_le_bytes()
        ],
        bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        mut,
        seeds = [b"user_guard_v3", pool.key().as_ref(), position.owner.as_ref()],
        bump = user_state.bump
    )]
    pub user_state: Box<Account<'info, UserGuardState>>,
    #[account(mut)]
    pub liquidator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(sol_feed_id: [u8; 32], btc_feed_id: [u8; 32], eth_feed_id: [u8; 32])]
pub struct MigrateV2ToV3<'info> {
    #[account(
        has_one = authority,
        seeds = [b"pool_v3", authority.key().as_ref()],
        bump = pool.bump
    )]
    pub pool: Box<Account<'info, GlobalPool>>,
    #[account(mut, seeds = [b"vault_v3", pool.key().as_ref()], bump = pool.vault_bump)]
    pub vault: SystemAccount<'info>,
    /// CHECK: This authority's V2 pool PDA (canonical bump). Its layout is shorter than V3's, so
    /// it is checked by seeds, program ownership, discriminator and exact V2 size, never
    /// deserialized, and closed by this instruction. Once closed it is System-owned, so a
    /// second migration fails the owner constraint.
    #[account(mut, owner = crate::ID, seeds = [b"pool_v2", authority.key().as_ref()], bump)]
    pub pool_v2: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"vault_v2", pool_v2.key().as_ref()], bump)]
    pub vault_v2: SystemAccount<'info>,
    /// CHECK: V2 SOL-USD market PDA of `pool_v2`; seeds, owner, discriminator, size and zero
    /// open interest are checked, then it is closed.
    #[account(
        mut,
        owner = crate::ID,
        seeds = [b"market_v2", pool_v2.key().as_ref(), sol_feed_id.as_ref()],
        bump
    )]
    pub market_v2_sol: UncheckedAccount<'info>,
    /// CHECK: V2 BTC-USD market PDA of `pool_v2`; same checks as `market_v2_sol`.
    #[account(
        mut,
        owner = crate::ID,
        seeds = [b"market_v2", pool_v2.key().as_ref(), btc_feed_id.as_ref()],
        bump
    )]
    pub market_v2_btc: UncheckedAccount<'info>,
    /// CHECK: V2 ETH-USD market PDA of `pool_v2`; same checks as `market_v2_sol`.
    #[account(
        mut,
        owner = crate::ID,
        seeds = [b"market_v2", pool_v2.key().as_ref(), eth_feed_id.as_ref()],
        bump
    )]
    pub market_v2_eth: UncheckedAccount<'info>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// === STATE ACCOUNTS ===

#[account]
#[derive(InitSpace)]
pub struct GlobalPool {
    pub authority: Pubkey,
    pub sol_feed_id: [u8; 32],
    /// 6-decimal USD price of SOL, used to value collateral and payouts on every pair
    pub sol_oracle_price: u64,
    pub sol_last_updated: i64,
    pub base_fee_bps: u16,
    pub borrow_rate_bps_per_hour: u16,
    pub max_skew_fee_bps: u16,
    pub total_fees_collected_usd: u64,
    pub bump: u8,
    pub vault_bump: u8,
    /// Sum of size_usd over every open position in every market of this pool (audit M-1)
    pub total_open_interest_usd: u64,
    /// Sum of collateral_usd over every open position; the vault minus this is LP capital
    pub total_locked_collateral_usd: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub pool: Pubkey,
    pub feed_id: [u8; 32],
    pub symbol: [u8; 16],
    /// 6-decimal USD price of this pair
    pub oracle_price: u64,
    pub last_updated: i64,
    pub max_leverage: u8,
    pub maintenance_margin_bps: u16,
    pub total_long_size_usd: u64,
    pub total_short_size_usd: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct UserGuardState {
    pub owner: Pubkey,
    pub pool: Pubkey,
    /// True while the wallet has an open position that was opened with the Guardian
    pub has_active_guard: bool,
    pub next_position_id: u64,
    pub bump: u8,
}

// owner and market stay first so clients can filter by them at fixed offsets (8 and 40)
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub is_long: bool,
    pub collateral_lamports: u64,
    pub collateral_usd: u64,
    pub size_usd: u64,
    pub entry_price: u64,
    pub take_profit_price: u64,
    pub stop_loss_price: u64,
    pub guard_loss_bps: u16,
    pub leverage: u8,
    pub rescue_count: u8,
    pub opened_at: i64,
    pub position_id: u64,
    /// Set when opened with the Guardian; survives the rescue so closing always frees the slot
    pub had_guard_slot: bool,
    pub bump: u8,
}

// === ERRORS ===

#[error_code]
pub enum PerpError {
    #[msg("Price must be greater than zero.")]
    InvalidPrice,
    #[msg("Leverage must be between 1x and the market maximum.")]
    InvalidLeverage,
    #[msg("Maintenance margin must be between 200 and 5000 bps (2% - 50%).")]
    InvalidRiskConfig,
    #[msg("Amount must meet the minimum requirement.")]
    InvalidAmount,
    #[msg("Oracle price is stale. Please update the price feed first.")]
    StalePrice,
    #[msg("Invalid Take-Profit or Stop-Loss price for the selected direction.")]
    InvalidTpSl,
    #[msg("Guardian loss limit must be between 500 bps (5%) and below liquidation threshold.")]
    InvalidGuardConfig,
    #[msg("Guardian auto-deleveraging requires leverage of 2x or higher.")]
    GuardRequiresHigherLeverage,
    #[msg("Guardian protection is not enabled for this position.")]
    GuardNotEnabled,
    #[msg("Position has already been auto-rescued by Guardian.")]
    AlreadyRescued,
    #[msg("Drawdown has not reached the Guardian safety net threshold yet.")]
    GuardThresholdNotReached,
    #[msg("Position is already past maintenance margin and must be liquidated.")]
    AlreadyLiquidatable,
    #[msg("Take-Profit or Stop-Loss trigger condition has not been reached.")]
    TriggerConditionNotMet,
    #[msg("Math overflow occurred during calculation.")]
    MathOverflow,
    #[msg("Position is still healthy and cannot be liquidated.")]
    NotLiquidatable,
    #[msg("Pool vault has insufficient liquidity to cover this payout right now.")]
    InsufficientPoolLiquidity,
    #[msg("SOL collateral price is stale. Please update the SOL price first.")]
    StaleSolPrice,
    #[msg("This wallet already has an open Guardian position. Close it first, or open this one without the Guardian.")]
    ActiveGuardianPositionExists,
    #[msg("Fees must be: base 2-100 bps, max skew 0-100 bps, borrow 0-100 bps per hour.")]
    InvalidFeeConfig,
    #[msg("Pyth feed id must not be empty.")]
    InvalidFeedId,
    #[msg("Market symbol must be 1-16 printable ASCII characters, zero-padded.")]
    InvalidSymbol,
    #[msg("The pool is at its global open-interest cap (free LP liquidity across all markets). Use a smaller size.")]
    OpenInterestCapExceeded,
    #[msg("Position must be held for at least 15 seconds before manual close.")]
    MinHoldTimeNotMet,
    #[msg("TP/SL cannot execute in the same second as a Guardian rescue.")]
    CannotExecuteSameSecondAsRescue,
    #[msg("A V2 market still has open interest. Close every V2 position before migrating.")]
    V2PositionsStillOpen,
}
