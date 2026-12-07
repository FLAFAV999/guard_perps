# Guard Perps: Security Patch Plan & Claude Execution Prompt

**Target File:** `programs/guard_perps/src/lib.rs`
**Program ID (Devnet):** `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`
**Audit Reference:** `problem.md` (Findings #1 to #5)

## Toolchain Constraints (CRITICAL: DO NOT IGNORE)
- This environment uses Anchor 1.x (`CpiContext::new` and `CpiContext::new_with_signer` take `Pubkey` via `.key()`, NOT `.to_account_info()`).
- **Do NOT run `anchor build`** (it uses platform-tools v1.52 which cannot compile SBPFv3).
- Always compile with `cargo build-sbf --arch v3`.
- Always regenerate the IDL with `anchor idl build -o target/idl/guard_perps.json`.
- Keep `update_price` (`authority`-fed) intact for the Devnet MVP.

---

## Prompt / Instructions for Claude Code

Read `problem.md` and apply all 5 security patches below cleanly to `programs/guard_perps/src/lib.rs`. Keep all existing PDA seeds (`["market", authority]`, `["vault", market]`, `["position", market, owner]`) and `Market` struct fields unchanged.

### Patch 1 (High, Fix #1: Prevent `SystemProgram::assign` Liquidation & TP/SL Griefing)
In **both** `ExecuteTpSl<'info>` and `Liquidate<'info>`:
- Replace:
  ```rust
  #[account(mut)]
  pub owner: SystemAccount<'info>,
  ```
- With:
  ```rust
  /// CHECK: Address is enforced by `has_one = owner` on `position`; only receives lamports.
  #[account(mut)]
  pub owner: UncheckedAccount<'info>,
  ```
- **Why:** A malicious trader can call `SystemProgram::assign` to change ownership of their own wallet away from the System Program, which causes Anchor's `SystemAccount` check to reject `execute_tp_sl` and `liquidate` indefinitely while `close_position` still works.

---

### Patch 2 (Medium, Fix #2: Ensure Underwater Positions With <= 0 Equity Still Get Liquidated)
In `Liquidate<'info>`:
- Change `close = owner` on `position` to:
  ```rust
  #[account(
      mut,
      close = liquidator,
      has_one = market,
      has_one = owner
  )]
  pub position: Account<'info, Position>,
  ```
- **Why:** If price gaps past zero equity, 20% of equity is `0`. Refunding the `Position` PDA's rent (~0.002 SOL) to `liquidator` guarantees a minimum reward so underwater positions are always cleaned up.

---

### Patch 3 (Medium, Fix #3: Prevent Traders From Dodging the 80% Liquidation Penalty)
1. Refactor the math helper into pure-argument functions so both `open_position` (before writing `Position`) and existing positions can use the exact same calculation:
   ```rust
   fn calculate_equity_at_price(
       collateral_usd: u64,
       size_usd: u64,
       entry_price: u64,
       is_long: bool,
       target_price: u64,
   ) -> Result<i128> {
       let entry = entry_price as i128;
       let target = target_price as i128;
       let size = size_usd as i128;

       let price_diff = if is_long {
           target.checked_sub(entry).ok_or(PerpError::MathOverflow)?
       } else {
           entry.checked_sub(target).ok_or(PerpError::MathOverflow)?
       };

       let pnl_usd = size
           .checked_mul(price_diff)
           .ok_or(PerpError::MathOverflow)?
           .checked_div(entry)
           .ok_or(PerpError::MathOverflow)?;

       (collateral_usd as i128)
           .checked_add(pnl_usd)
           .ok_or(PerpError::MathOverflow)
   }

   fn maintenance_threshold_usd(collateral_usd: u64, maintenance_margin_bps: u16) -> Result<i128> {
       (collateral_usd as i128)
           .checked_mul(maintenance_margin_bps as i128)
           .ok_or(PerpError::MathOverflow)?
           .checked_div(10_000)
           .ok_or(PerpError::MathOverflow)
   }
   ```
   *(Update `calculate_equity_usd(position, current_price)` to delegate to `calculate_equity_at_price`, and update `guardian_rescue` and `liquidate` to use `maintenance_threshold_usd`).*

2. In **`close_position`** and **`execute_tp_sl`**:
   - Right after calculating `equity_usd`, enforce that the position has not already crossed into liquidation territory:
     ```rust
     let maintenance_threshold =
         maintenance_threshold_usd(position.collateral_usd, market.maintenance_margin_bps)?;
     require!(equity_usd > maintenance_threshold, PerpError::AlreadyLiquidatable);
     ```
   - **Why:** Traders cannot front-run liquidation via `close_position` or a deep Stop-Loss to keep 99%-100% of remaining equity instead of the 80% pool liquidation retention.

3. In **`open_position`**:
   - Right after computing `collateral_usd` and `size_usd`, if `stop_loss_price > 0`, verify that the projected equity at `stop_loss_price` is strictly above `maintenance_threshold`:
     ```rust
     if stop_loss_price > 0 {
         let sl_equity = calculate_equity_at_price(
             collateral_usd,
             size_usd,
             entry_price,
             is_long,
             stop_loss_price,
         )?;
         let maintenance_threshold =
             maintenance_threshold_usd(collateral_usd, market.maintenance_margin_bps)?;
         require!(sl_equity > maintenance_threshold, PerpError::InvalidTpSl);
     }
     ```
   - **Why:** Blocks traders from setting an SL beyond the liquidation price.

---

### Patch 4 & Patch 5 (Medium + Low, Fix #4 & #5: Preserve Vault Rent Minimum & Stop Silent Payout Truncation)
1. Add a new error variant to `PerpError`:
   ```rust
   #[msg("Pool vault has insufficient liquidity to cover this payout right now.")]
   InsufficientPoolLiquidity,
   ```

2. Add a helper to compute withdrawable Vault lamports while always keeping the 0-byte rent-exempt minimum (~890,880 lamports) safe inside the Vault:
   ```rust
   fn available_vault_lamports(vault: &SystemAccount) -> Result<u64> {
       let rent_min = Rent::get()?.minimum_balance(0);
       Ok(vault.lamports().saturating_sub(rent_min))
   }
   ```

3. In **`close_position`**:
   - Replace the silent `if payout_lamports > vault_balance { payout_lamports = vault_balance; }` truncation with:
     ```rust
     let available = available_vault_lamports(&ctx.accounts.vault)?;
     require!(payout_lamports <= available, PerpError::InsufficientPoolLiquidity);
     ```

4. In **`execute_tp_sl`**:
   - Replace the silent `if total_payout > vault_balance { total_payout = vault_balance; }` truncation with:
     ```rust
     let available = available_vault_lamports(&ctx.accounts.vault)?;
     require!(total_payout <= available, PerpError::InsufficientPoolLiquidity);
     ```

5. In **`guardian_rescue`**:
   - Check available Vault funds before paying `keeper_fee_lamports`:
     ```rust
     let available = available_vault_lamports(&ctx.accounts.vault)?;
     require!(keeper_fee_lamports <= available, PerpError::InsufficientPoolLiquidity);
     ```
     and transfer `keeper_fee_lamports` (instead of silently clamping).

6. In **`liquidate`**:
   - Keep `liquidate` non-blocking even if the Vault is low (so underwater positions can always be closed and removed), while protecting the Vault's rent minimum:
     ```rust
     let available = available_vault_lamports(&ctx.accounts.vault)?;
     final_reward = reward.min(available);
     ```

*(Note on solvency tracking: We intentionally avoid altering `Market` fields here so the Devnet account layout stays lightweight for the MVP; `InsufficientPoolLiquidity` guarantees winners are never silently shortchanged and positions stay safely open until `fund_pool` tops up liquidity).*

---

## Build, Regenerate IDL & Upgrade Devnet Commands

After applying all 5 patches to `programs/guard_perps/src/lib.rs`, run:

```bash
# 1. Build SBPFv3 binary
cd ~/guard_perps/programs/guard_perps
cargo build-sbf --arch v3

# 2. Regenerate target/idl/guard_perps.json
cd ~/guard_perps
anchor idl build -o target/idl/guard_perps.json

# 3. Upgrade the live Devnet program in place
solana program deploy target/deploy/guard_perps.so \
  --program-id target/deploy/guard_perps-keypair.json \
  --url devnet
```

---

## Post-Patch Verification & Devnet Setup Tasks

After the Devnet upgrade succeeds:
1. Verify program status:
   ```bash
   solana program show Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk --url devnet
   ```
2. Write and run a TypeScript Devnet verification script (`scripts/verify-devnet.ts`) using `~/.config/solana/id.json` and `target/idl/guard_perps.json` that:
   - Fetches live SOL/USD price from Pyth Hermes API (`https://hermes.pyth.network/v2/updates/price/latest?ids[]=ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`).
   - Calls `initialize_market` (if not already initialized) with `max_leverage = 10` and `maintenance_margin_bps = 1000`, and calls `fund_pool` with `0.5 SOL`.
   - Tests **Guardian Auto-Rescue**: opens a `0.02 SOL` 10x Long with `guard_loss_bps = 2500` (-25%), updates price down -5%, calls `guardian_rescue`, and verifies leverage drops `10x -> 5x` while the position stays open, then closes it cleanly.
   - Tests **Patch #1 (`SystemProgram::assign` PoC)** using a throwaway generated `Keypair`: funds it slightly, opens a 10x Long, calls `SystemProgram.assign` on that wallet to reassign it away from System Program, drops the price past maintenance margin, and proves `liquidate` **still succeeds** (returning the PDA rent to the liquidator).
   - Restores `update_price` back to the live Pyth Hermes SOL/USD price at the end of the script.
3. Save a brief summary of verified transactions in `PATCHES_VERIFIED.md` with Devnet Solana Explorer links.