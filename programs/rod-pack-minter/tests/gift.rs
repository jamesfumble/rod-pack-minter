mod common;

use anchor_lang::{
    prelude::Pubkey,
    solana_program::instruction::{AccountMeta, Instruction},
    solana_program::system_program,
    InstructionData, ToAccountMetas,
};
use common::*;
use litesvm::types::TransactionMetadata;
use rod_pack_minter::{
    bubblegum,
    constants::*,
    draw::{draw_pack, pack_seed},
};
use solana_keypair::Keypair;
use solana_signer::Signer;

// Test cards: ids 0-21 Common, 22-43 Rare, 44-65 Epic.
const COUNTS: [u16; 4] = [22, 22, 22, 0];

fn receipt_pda(gift: &[u8; 16]) -> Pubkey {
    Pubkey::find_program_address(&[GIFT_SEED, gift.as_ref()], &rod_pack_minter::ID).0
}

fn gift_id(n: u8) -> [u8; 16] {
    let mut g = [0u8; 16];
    g[..5].copy_from_slice(b"gift-");
    g[15] = n;
    g
}

/// Program ready to sell, plus a funded gift authority set by the admin.
fn ready_with_gifts() -> (Env, u16, Pubkey, Keypair) {
    let (mut env, id, tree) = Env::ready();
    let gifter = Keypair::new();
    env.svm.airdrop(&gifter.pubkey(), 10_000_000_000).unwrap();
    set_gift_authority(&mut env, &gifter.pubkey()).expect("set_gift_authority");
    (env, id, tree, gifter)
}

fn set_gift_authority(env: &mut Env, key: &Pubkey) -> Result<TransactionMetadata, String> {
    let ix = env.admin_ix(rod_pack_minter::instruction::SetGiftAuthority { gift_authority: *key }.data());
    env.run_admin(ix)
}

fn gift_cards_ix(env: &Env, gifter: &Pubkey, id: u16, gift: [u8; 16], card_ids: Vec<u16>, expires_at: i64) -> Instruction {
    let tree = env.config().active_tree;
    Instruction::new_with_bytes(
        rod_pack_minter::ID,
        &rod_pack_minter::instruction::ClaimGiftCards { expansion_id: id, gift_id: gift, card_ids, expires_at }.data(),
        rod_pack_minter::accounts::ClaimGiftCards {
            player: env.player.pubkey(),
            gift_authority: *gifter,
            config: config_pda(),
            expansion: expansion_pda(id),
            card_table: cards_pda(id),
            gift_receipt: receipt_pda(&gift),
            mint: env.mint_accounts(&tree),
            system_program: system_program::ID,
            event_authority: event_authority_pda(),
            program: rod_pack_minter::ID,
        }
        .to_account_metas(None),
    )
}

fn gift_pack_ix(env: &Env, gifter: &Pubkey, id: u16, gift: [u8; 16], pack_size: u8, guarantee: bool, expires_at: i64) -> Instruction {
    let c = env.config();
    let active_tc = bubblegum::tree_config_address(&c.active_tree);
    let standby_tc = if c.standby_tree == Pubkey::default() { active_tc } else { bubblegum::tree_config_address(&c.standby_tree) };
    Instruction::new_with_bytes(
        rod_pack_minter::ID,
        &rod_pack_minter::instruction::ClaimGiftPack { expansion_id: id, gift_id: gift, pack_size, guarantee, expires_at }.data(),
        rod_pack_minter::accounts::ClaimGiftPack {
            player: env.player.pubkey(),
            gift_authority: *gifter,
            config: config_pda(),
            expansion: expansion_pda(id),
            card_table: cards_pda(id),
            pending_pack: pending_pda(&env.player.pubkey(), &gift),
            gift_receipt: receipt_pda(&gift),
            active_tree_config: active_tc,
            standby_tree_config: standby_tc,
            system_program: system_program::ID,
            event_authority: event_authority_pda(),
            program: rod_pack_minter::ID,
        }
        .to_account_metas(None),
    )
}

/// The gift authority pays (fee payer) and the player co-signs.
fn claim(env: &mut Env, gifter: &Keypair, ix: Instruction) -> Result<TransactionMetadata, String> {
    let player = env.player.insecure_clone();
    send(&mut env.svm, &[compute_limit_ix(1_400_000), ix], gifter, &[&player])
}

/// open_pack of a gift pack: the payout accounts replaced by `rent_to` (the gift authority).
fn open_gift_ix(env: &Env, opener: &Pubkey, gift: &[u8; 16], id: u16, rent_to: Option<Pubkey>) -> Instruction {
    let mut ix = env.open_ix(opener, gift, &env.player.pubkey(), id);
    ix.accounts.retain(|m| m.pubkey != env.shop_token);
    if let Some(k) = rent_to {
        ix.accounts.push(AccountMeta::new(k, false));
    }
    ix
}

fn open_gift(env: &mut Env, gift: &[u8; 16], id: u16, rent_to: Option<Pubkey>) -> Result<TransactionMetadata, String> {
    let s = current_slot(&env.svm);
    warp(&mut env.svm, s + 1);
    let opener = env.opener.insecure_clone();
    let ix = open_gift_ix(env, &opener.pubkey(), gift, id, rent_to);
    send(&mut env.svm, &[compute_limit_ix(1_400_000), ix], &opener, &[])
}

fn cards_event(meta: &TransactionMetadata) -> rod_pack_minter::GiftCardsClaimed {
    use anchor_lang::{AnchorDeserialize, Discriminator};
    for inner in meta.inner_instructions.iter().flatten() {
        let data = &inner.instruction.data;
        if data.len() > 16 && data[8..16] == rod_pack_minter::GiftCardsClaimed::DISCRIMINATOR[..] {
            return rod_pack_minter::GiftCardsClaimed::deserialize(&mut &data[16..]).unwrap();
        }
    }
    panic!("no GiftCardsClaimed event");
}

fn expected(env: &Env, gift: &[u8; 16], slot: u64, id: u16, size: u8, regular: [u16; 4], last: [u16; 4]) -> Vec<u16> {
    let seed = pack_seed(&slot_hash_of(slot), gift, &env.player.pubkey().to_bytes(), slot, id);
    draw_pack(&seed, size, &regular, &last, &COUNTS).unwrap().into_iter().map(|(r, i)| r as u16 * 22 + i).collect()
}

#[test]
fn gifts_are_off_until_the_admin_sets_a_gift_authority() {
    let (mut env, id, _) = Env::ready();
    let gifter = Keypair::new();
    env.svm.airdrop(&gifter.pubkey(), 10_000_000_000).unwrap();
    assert_eq!(env.config().gift_authority, Pubkey::default());
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![3], 0);
    assert_err(claim(&mut env, &gifter, ix), "WrongGiftAuthority");

    // Only the admin sets it, and never to the approver or the admin key.
    let mut ix = env.admin_ix(rod_pack_minter::instruction::SetGiftAuthority { gift_authority: gifter.pubkey() }.data());
    ix.accounts[0].pubkey = gifter.pubkey();
    assert_err(send(&mut env.svm, &[ix], &gifter, &[]), "Unauthorized");
    let approver = env.approver.pubkey();
    assert_err(set_gift_authority(&mut env, &approver), "WrongGiftAuthority");
    let admin = env.admin.pubkey();
    assert_err(set_gift_authority(&mut env, &admin), "WrongGiftAuthority");

    set_gift_authority(&mut env, &gifter.pubkey()).unwrap();
    assert_eq!(env.config().gift_authority, gifter.pubkey());
    // Another key is still refused.
    let other = Keypair::new();
    env.svm.airdrop(&other.pubkey(), 10_000_000_000).unwrap();
    let ix = gift_cards_ix(&env, &other.pubkey(), id, gift_id(1), vec![3], 0);
    assert_err(claim(&mut env, &other, ix), "WrongGiftAuthority");
}

#[test]
fn a_card_gift_mints_the_chosen_cards_and_the_player_pays_nothing() {
    let (mut env, id, tree, gifter) = ready_with_gifts();
    let player = env.player.pubkey();
    let sol_before = env.svm.get_balance(&player).unwrap();
    let gifter_before = env.svm.get_balance(&gifter.pubkey()).unwrap();

    // A pre-order: the Idol's Common, Rare and Epic card.
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![5, 27, 49], 0);
    let meta = claim(&mut env, &gifter, ix).expect("claim_gift_cards");
    println!("claim_gift_cards (3 cards) compute units: {}", meta.compute_units_consumed);

    assert_eq!(env.num_minted(&tree), 3);
    let ev = cards_event(&meta);
    assert_eq!((ev.gift_id, ev.expansion_id, ev.player, ev.tree, ev.first_leaf_index), (gift_id(1), id, player, tree, 0));
    assert_eq!(ev.card_ids, vec![5, 27, 49]);
    assert_eq!(env.svm.get_balance(&player).unwrap(), sol_before, "the player paid nothing");
    let receipt_rent = env.svm.get_balance(&receipt_pda(&gift_id(1))).unwrap();
    assert_eq!(gifter_before - env.svm.get_balance(&gifter.pubkey()).unwrap(), 10_000 + receipt_rent, "the gift authority paid the fee and the receipt");
    let c = env.config();
    assert_eq!((c.cards_minted, c.gifts_claimed, c.packs_sold), (3, 1, 0));
    assert_eq!(env.expansion(id).cards_minted, 3);

    // Six cards (repeats allowed) fit in one transaction.
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(2), vec![60; 6], 0);
    let meta = claim(&mut env, &gifter, ix).expect("six cards");
    println!("claim_gift_cards (6 cards) compute units: {}", meta.compute_units_consumed);
    assert_eq!(env.num_minted(&tree), 9);
}

#[test]
fn a_card_gift_needs_the_players_signature_and_valid_cards() {
    let (mut env, id, _, gifter) = ready_with_gifts();
    // Without the player's signature (the gift authority alone cannot push cards).
    let mut ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1], 0);
    ix.accounts[0].is_signer = false;
    assert!(send(&mut env.svm, &[ix], &gifter, &[]).is_err());

    for (cards, err) in [(vec![], "BadGiftSize"), (vec![1; 7], "BadGiftSize"), (vec![1, 66], "BadCardId")] {
        let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), cards, 0);
        assert_err(claim(&mut env, &gifter, ix), err);
    }
}

#[test]
fn an_expired_gift_cannot_be_claimed() {
    let (mut env, id, _, gifter) = ready_with_gifts();
    let now = env.now();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1], now - 1);
    assert_err(claim(&mut env, &gifter, ix), "GiftExpired");
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(2), 0, true, now - 1);
    assert_err(claim(&mut env, &gifter, ix), "GiftExpired");
    // Up to and including the expiry second.
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(3), vec![1], now);
    claim(&mut env, &gifter, ix).expect("claim at the expiry second");
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(4), 0, true, now + 60);
    claim(&mut env, &gifter, ix).expect("claim before expiry");
}

#[test]
fn a_paused_expansion_or_program_refuses_gifts() {
    let (mut env, id, _, gifter) = ready_with_gifts();
    let ix = env.expansion_admin_ix(id, rod_pack_minter::instruction::SetExpansionPaused { expansion_id: id, paused: true }.data());
    env.run_admin(ix).unwrap();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1], 0);
    assert_err(claim(&mut env, &gifter, ix), "ExpansionPaused");
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(1), 0, true, 0);
    assert_err(claim(&mut env, &gifter, ix), "ExpansionPaused");

    let ix = env.expansion_admin_ix(id, rod_pack_minter::instruction::SetExpansionPaused { expansion_id: id, paused: false }.data());
    env.run_admin(ix).unwrap();
    env.set_paused(true).unwrap();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1], 0);
    assert_err(claim(&mut env, &gifter, ix), "ProgramPaused");
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(1), 0, true, 0);
    assert_err(claim(&mut env, &gifter, ix), "ProgramPaused");

    // The sale period does not apply to gifts.
    env.set_paused(false).unwrap();
    let now = env.now();
    let ix = env.expansion_admin_ix(id, rod_pack_minter::instruction::SetSalePeriod { expansion_id: id, sale_start: now + 3600, sale_end: 0 }.data());
    env.run_admin(ix).unwrap();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1], 0);
    claim(&mut env, &gifter, ix).expect("outside the sale period");
}

#[test]
fn a_gift_pack_opens_like_a_bought_pack_and_its_rent_returns_to_the_gift_authority() {
    let (mut env, id, tree, gifter) = ready_with_gifts();
    let player = env.player.pubkey();
    let opener = env.opener.pubkey();
    let sol_before = env.svm.get_balance(&player).unwrap();
    let gifter_before = env.svm.get_balance(&gifter.pubkey()).unwrap();
    let shop_before = token_amount(&env.svm, &env.shop_token);

    let gift = gift_id(1);
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, 0, true, 0);
    let meta = claim(&mut env, &gifter, ix).expect("claim_gift_pack");
    println!("claim_gift_pack compute units: {}", meta.compute_units_consumed);
    let slot = current_slot(&env.svm);
    let p = env.pending(&gift).expect("pending gift pack");
    assert_eq!((p.price, p.pack_size, p.gift, p.currency, p.order_id), (0, 6, true, CURRENCY_BOOTY, gift));
    let c = env.config();
    assert_eq!((c.pending_packs, c.reserved_leaves, c.gifts_claimed), (1, 6, 1));

    // Opening needs the gift authority as the rent receiver.
    let s = current_slot(&env.svm);
    warp(&mut env.svm, s + 1);
    let o = env.opener.insecure_clone();
    let ix = open_gift_ix(&env, &opener, &gift, id, None);
    assert_err(send(&mut env.svm, &[compute_limit_ix(1_400_000), ix], &o, &[]), "WrongRentReceiver");
    let ix = open_gift_ix(&env, &opener, &gift, id, Some(player));
    assert_err(send(&mut env.svm, &[compute_limit_ix(1_400_000), ix], &o, &[]), "WrongRentReceiver");

    let opener_before = env.svm.get_balance(&opener).unwrap();
    let meta = open_gift(&mut env, &gift, id, Some(gifter.pubkey())).expect("open gift pack");
    let ev = pack_event(&meta);
    let e = env.expansion(id);
    assert_eq!(ev.card_ids, expected(&env, &gift, slot, id, 6, e.weights_regular, e.weights_guaranteed));
    assert_eq!((ev.order_id, ev.player, ev.price, ev.tree), (gift, player, 0, tree));
    assert_eq!(env.num_minted(&tree), 6);
    assert!(env.pending(&gift).is_none());

    assert_eq!(env.svm.get_balance(&player).unwrap(), sol_before, "the player paid nothing");
    let receipt_rent = env.svm.get_balance(&receipt_pda(&gift)).unwrap();
    assert!(receipt_rent > 0, "the receipt stays");
    assert_eq!(gifter_before - env.svm.get_balance(&gifter.pubkey()).unwrap(), 10_000 + receipt_rent, "the pack's rent came back; fees and the receipt are the cost");
    assert_eq!(env.svm.get_balance(&opener).unwrap() as i64 - opener_before as i64, -5_000, "no open fee in a gift pack");
    assert_eq!((p.open_fee, p.retry_fee, p.retry_pool), (0, 0, 0));
    assert_eq!(token_amount(&env.svm, &env.shop_token), shop_before, "no payout");
    let c = env.config();
    assert_eq!((c.packs_sold, c.cards_minted, c.pending_packs, c.reserved_leaves, c.gifts_claimed), (0, 6, 0, 0, 1));
    assert_eq!(env.expansion(id).packs_sold, 0);
}

#[test]
fn random_cards_are_a_pack_without_the_guarantee() {
    let (mut env, id, tree, gifter) = ready_with_gifts();
    let e = env.expansion(id);
    for (n, size) in [(1u8, 5u8), (2, 1), (3, 10)] {
        let gift = gift_id(n);
        let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, size, false, 0);
        claim(&mut env, &gifter, ix).expect("claim random cards");
        let slot = current_slot(&env.svm);
        let p = env.pending(&gift).unwrap();
        assert_eq!((p.pack_size, p.weights_guaranteed), (size, e.weights_regular));
        let meta = open_gift(&mut env, &gift, id, Some(gifter.pubkey())).expect("open");
        assert_eq!(pack_event(&meta).card_ids, expected(&env, &gift, slot, id, size, e.weights_regular, e.weights_regular));
    }
    assert_eq!(env.num_minted(&tree), 16);
    for size in [11u8] {
        let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(9), size, false, 0);
        assert_err(claim(&mut env, &gifter, ix), "BadGiftSize");
    }
}

#[test]
fn a_gift_id_cannot_be_claimed_twice_while_its_pack_is_pending() {
    let (mut env, id, _, gifter) = ready_with_gifts();
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(1), 0, true, 0);
    claim(&mut env, &gifter, ix).unwrap();
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(1), 0, true, 0);
    assert_err(claim(&mut env, &gifter, ix), "already in use");
}

#[test]
fn switching_gifts_off_still_opens_pending_gift_packs() {
    let (mut env, id, tree, gifter) = ready_with_gifts();
    let gift = gift_id(1);
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, 0, true, 0);
    claim(&mut env, &gifter, ix).unwrap();
    set_gift_authority(&mut env, &Pubkey::default()).unwrap();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(2), vec![1], 0);
    assert_err(claim(&mut env, &gifter, ix), "WrongGiftAuthority");
    // The pack still opens; its rent goes to the player.
    let player = env.player.pubkey();
    let before = env.svm.get_balance(&player).unwrap();
    open_gift(&mut env, &gift, id, None).expect("open after gifts were switched off");
    assert_eq!(env.num_minted(&tree), 6);
    assert!(env.svm.get_balance(&player).unwrap() > before);
}

#[test]
fn a_refunded_gift_pack_returns_its_rent_to_the_gift_authority() {
    let (mut env, id, _, gifter) = ready_with_gifts();
    let gift = gift_id(1);
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, 0, true, 0);
    claim(&mut env, &gifter, ix).unwrap();
    let rent = env.svm.get_balance(&pending_pda(&env.player.pubkey(), &gift)).unwrap();
    let now = env.now();
    env.set_time(now + REFUND_AFTER);
    let admin = env.admin.insecure_clone();
    let ix = env.refund_ix(&admin.pubkey(), &gift);
    assert_err(send(&mut env.svm, &[ix.clone()], &admin, &[]), "WrongRentReceiver");
    let mut ix = ix;
    ix.accounts.push(AccountMeta::new(gifter.pubkey(), false));
    let before = env.svm.get_balance(&gifter.pubkey()).unwrap();
    send(&mut env.svm, &[ix], &admin, &[]).expect("refund gift pack");
    assert!(env.pending(&gift).is_none());
    assert_eq!(env.svm.get_balance(&gifter.pubkey()).unwrap() - before, rent, "the whole rent (a gift pack has no open fee)");
    let c = env.config();
    assert_eq!((c.pending_packs, c.reserved_leaves), (0, 0));
}

#[test]
fn a_gift_id_can_never_be_claimed_twice() {
    let (mut env, id, tree, gifter) = ready_with_gifts();
    // A card gift: the second claim of the same id fails on the receipt.
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1, 2], 0);
    claim(&mut env, &gifter, ix).expect("first claim");
    let s = current_slot(&env.svm);
    warp(&mut env.svm, s + 1);
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift_id(1), vec![1, 2], 0);
    assert_err(claim(&mut env, &gifter, ix), "already in use");
    // The same id cannot be reused for a pack either.
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift_id(1), 0, true, 0);
    assert_err(claim(&mut env, &gifter, ix), "already in use");
    // A pack gift: also not after it was opened and its PendingPack closed.
    let gift = gift_id(2);
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, 0, true, 0);
    claim(&mut env, &gifter, ix).unwrap();
    open_gift(&mut env, &gift, id, Some(gifter.pubkey())).unwrap();
    assert!(env.pending(&gift).is_none());
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, gift, 0, true, 0);
    assert_err(claim(&mut env, &gifter, ix), "already in use");
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift, vec![1], 0);
    assert_err(claim(&mut env, &gifter, ix), "already in use");
    assert_eq!(env.num_minted(&tree), 2 + 6);
}

fn close_receipts_ix(closer: &Pubkey, receipts: &[Pubkey]) -> Instruction {
    let mut accounts = rod_pack_minter::accounts::CloseGiftReceipts { closer: *closer, config: config_pda() }.to_account_metas(None);
    accounts.extend(receipts.iter().map(|r| AccountMeta::new(*r, false)));
    Instruction::new_with_bytes(rod_pack_minter::ID, &rod_pack_minter::instruction::CloseGiftReceipts {}.data(), accounts)
}

fn close_receipts(env: &mut Env, closer: &Keypair, receipts: &[Pubkey]) -> Result<TransactionMetadata, String> {
    let s = current_slot(&env.svm);
    warp(&mut env.svm, s + 1);
    send(&mut env.svm, &[close_receipts_ix(&closer.pubkey(), receipts)], closer, &[])
}

#[test]
fn old_gift_receipts_return_their_rent_to_the_gift_authority() {
    let (mut env, id, _tree, gifter) = ready_with_gifts();
    let (cards, pack) = (gift_id(1), gift_id(2));
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, cards, vec![1], 0);
    claim(&mut env, &gifter, ix).unwrap();
    let ix = gift_pack_ix(&env, &gifter.pubkey(), id, pack, 0, true, 0);
    claim(&mut env, &gifter, ix).unwrap();
    open_gift(&mut env, &pack, id, Some(gifter.pubkey())).unwrap();
    let receipts = [receipt_pda(&cards), receipt_pda(&pack)];
    let claimed_at = env.now();
    let rent: u64 = receipts.iter().map(|r| env.svm.get_account(r).unwrap().lamports).sum();
    assert!(rent > 0 && rent < 2_100_000, "receipt rent {rent}");

    // Not before a day has passed.
    env.set_time(claimed_at + GIFT_RECEIPT_CLOSE_DELAY_SECS - 1);
    assert_err(close_receipts(&mut env, &gifter, &receipts), "ReceiptTooNew");

    env.set_time(claimed_at + GIFT_RECEIPT_CLOSE_DELAY_SECS);
    let before = env.svm.get_balance(&gifter.pubkey()).unwrap();
    let meta = close_receipts(&mut env, &gifter, &receipts).expect("close");
    println!("close_gift_receipts of 2: {} CU", meta.compute_units_consumed);
    let after = env.svm.get_balance(&gifter.pubkey()).unwrap();
    assert_eq!(after, before + rent - 5_000, "rent back, minus the fee");
    assert!(receipts.iter().all(|r| env.svm.get_account(r).map_or(true, |a| a.lamports == 0)));
}

#[test]
fn only_the_gift_authority_or_admin_closes_receipts_and_only_receipts() {
    let (mut env, id, _tree, gifter) = ready_with_gifts();
    let gift = gift_id(1);
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift, vec![1], 0);
    claim(&mut env, &gifter, ix).unwrap();
    env.set_time(env.now() + GIFT_RECEIPT_CLOSE_DELAY_SECS);
    let receipt = receipt_pda(&gift);

    let player = env.player.insecure_clone();
    assert_err(close_receipts(&mut env, &player, &[receipt]), "Unauthorized");
    // Other program accounts are refused, and so is a receipt listed twice.
    assert_err(close_receipts(&mut env, &gifter, &[expansion_pda(id)]), "NotAGiftReceipt");
    assert_err(close_receipts(&mut env, &gifter, &[receipt, receipt]), "NotAGiftReceipt");
    assert_err(close_receipts(&mut env, &gifter, &[]), "NotAGiftReceipt");
    // A read-only receipt is refused.
    let mut ix = close_receipts_ix(&gifter.pubkey(), &[receipt]);
    ix.accounts[2].is_writable = false;
    assert_err(send(&mut env.svm, &[ix], &gifter, &[]), "NotAGiftReceipt");

    // The admin can close too (for example after gifts were switched off).
    set_gift_authority(&mut env, &Pubkey::default()).unwrap();
    assert_err(close_receipts(&mut env, &gifter, &[receipt]), "Unauthorized");
    let admin = env.admin.insecure_clone();
    close_receipts(&mut env, &admin, &[receipt]).expect("admin closes");
}

#[test]
fn a_closed_receipt_frees_its_gift_id_so_the_backend_must_never_reuse_one() {
    // This is why the backend closes only receipts of gifts it recorded as claimed, and gives a released gift a new id.
    let (mut env, id, _tree, gifter) = ready_with_gifts();
    let gift = gift_id(1);
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift, vec![1], 0);
    claim(&mut env, &gifter, ix).unwrap();
    env.set_time(env.now() + GIFT_RECEIPT_CLOSE_DELAY_SECS);
    close_receipts(&mut env, &gifter, &[receipt_pda(&gift)]).unwrap();
    let ix = gift_cards_ix(&env, &gifter.pubkey(), id, gift, vec![1], 0);
    claim(&mut env, &gifter, ix).expect("the program alone no longer stops it");
}
