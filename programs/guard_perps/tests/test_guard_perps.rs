use {
    anchor_lang::{
        prelude::Pubkey,
        solana_program::{instruction::Instruction, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const SOL: u64 = 1_000_000_000;
const SOL_FEED: [u8; 32] = [0xef; 32];

fn send(svm: &mut LiteSVM, ix: Instruction, payer: &Keypair) {
    let blockhash = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(&[ix], Some(&payer.pubkey()), &blockhash);
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[payer]).unwrap();
    let res = svm.send_transaction(tx);
    assert!(res.is_ok(), "transaction failed: {:?}", res.err());
    svm.expire_blockhash();
}

fn read<T: AccountDeserialize>(svm: &LiteSVM, key: &Pubkey) -> T {
    let account = svm.get_account(key).unwrap();
    let mut data: &[u8] = &account.data;
    T::try_deserialize(&mut data).unwrap()
}

fn symbol(s: &str) -> [u8; 16] {
    let mut out = [0u8; 16];
    out[..s.len()].copy_from_slice(s.as_bytes());
    out
}

// Note: LiteSVM 0.10 cannot load SBPFv3 binaries (built with --arch v3), so devnet verification
// (scripts/setup-and-verify-v2.ts) is the source of truth. This test keeps the client API honest.
#[test]
fn test_v2_lifecycle() {
    let program_id = guard_perps::id();
    let authority = Keypair::new();
    let trader = Keypair::new();

    let mut svm = LiteSVM::new();
    let bytes = include_bytes!(concat!(
        env!("CARGO_TARGET_TMPDIR"),
        "/../deploy/guard_perps.so"
    ));
    svm.add_program(program_id, bytes).unwrap();
    svm.airdrop(&authority.pubkey(), 10 * SOL).unwrap();
    svm.airdrop(&trader.pubkey(), 5 * SOL).unwrap();

    let pda = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &program_id).0;
    let pool = pda(&[b"pool_v2", authority.pubkey().as_ref()]);
    let vault = pda(&[b"vault_v2", pool.as_ref()]);
    let market = pda(&[b"market_v2", pool.as_ref(), &SOL_FEED]);
    let user_state = pda(&[b"user_guard", pool.as_ref(), trader.pubkey().as_ref()]);
    let position = pda(&[
        b"position_v2",
        market.as_ref(),
        trader.pubkey().as_ref(),
        &0u64.to_le_bytes(),
    ]);

    // 1. initialize_pool: 0.10% base fee, 0.02%/h borrow, up to 0.10% skew
    let ix = Instruction::new_with_bytes(
        program_id,
        &guard_perps::instruction::InitializePool {
            sol_feed_id: SOL_FEED,
            initial_sol_price: 160_000_000,
            base_fee_bps: 10,
            borrow_rate_bps_per_hour: 2,
            max_skew_fee_bps: 10,
        }
        .data(),
        guard_perps::accounts::InitializePool {
            pool,
            vault,
            authority: authority.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, ix, &authority);

    // 2. initialize_market SOL-USD
    let ix = Instruction::new_with_bytes(
        program_id,
        &guard_perps::instruction::InitializeMarket {
            feed_id: SOL_FEED,
            symbol: symbol("SOL-USD"),
            initial_price: 160_000_000,
            max_leverage: 10,
            maintenance_margin_bps: 1000,
        }
        .data(),
        guard_perps::accounts::InitializeMarket {
            pool,
            market,
            authority: authority.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, ix, &authority);

    // 3. fund_pool
    let ix = Instruction::new_with_bytes(
        program_id,
        &guard_perps::instruction::FundPool { amount: 5 * SOL }.data(),
        guard_perps::accounts::FundPool {
            pool,
            vault,
            funder: authority.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, ix, &authority);
    assert_eq!(svm.get_balance(&vault).unwrap(), 5 * SOL);

    // 4. open_position: 1 SOL long at 5x with a -25% guardian into an empty market
    let ix = Instruction::new_with_bytes(
        program_id,
        &guard_perps::instruction::OpenPosition {
            is_long: true,
            collateral_lamports: SOL,
            leverage: 5,
            take_profit_price: 0,
            stop_loss_price: 0,
            guard_loss_bps: 2500,
        }
        .data(),
        guard_perps::accounts::OpenPosition {
            pool,
            market,
            vault,
            user_state,
            position,
            owner: trader.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, ix, &trader);

    // Empty market, so the trade is fully skewed: fee = 10 + 10 = 20 bps of $800 = $1.60
    let p: guard_perps::Position = read(&svm, &position);
    assert_eq!(p.collateral_usd, 158_400_000);
    assert_eq!(p.size_usd, 792_000_000);
    assert!(p.had_guard_slot);
    let u: guard_perps::UserGuardState = read(&svm, &user_state);
    assert!(u.has_active_guard);
    assert_eq!(u.next_position_id, 1);

    // 5. close_position at the same price: close fee 10 bps of $792 = $0.792
    let ix = Instruction::new_with_bytes(
        program_id,
        &guard_perps::instruction::ClosePosition {}.data(),
        guard_perps::accounts::ClosePosition {
            pool,
            market,
            vault,
            position,
            user_state,
            owner: trader.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, ix, &trader);

    let u: guard_perps::UserGuardState = read(&svm, &user_state);
    assert!(!u.has_active_guard);
    let pool_state: guard_perps::GlobalPool = read(&svm, &pool);
    assert_eq!(pool_state.total_fees_collected_usd, 1_600_000 + 792_000);
    // payout $157.608 at $160 = 0.98505 SOL
    assert_eq!(svm.get_balance(&vault).unwrap(), 5 * SOL + SOL - 985_050_000);
}
