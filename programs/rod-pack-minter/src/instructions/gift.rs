//! Gifts: cards or packs the game gives a player for free (pre-orders, promotions, later the Backstage Pass).
//!
//! The gift itself lives in the game backend. When the player claims it, the backend builds one of these transactions,
//! the player signs it (they accept the gift and prove they own the wallet) and the config's gift authority co-signs
//! and pays for it. The backend co-signs one transaction per gift, the same rule as the approver's `buy_pack`
//! (docs/security.md); `gift_id` ties the mint to the backend's gift for delivery. `expires_at` (0 = never) is checked
//! here too, so a co-signed claim cannot land after the gift expired. Both are refused while the program or the
//! expansion is paused (the backend then leaves the gift unclaimed); the sale period does not apply.

use anchor_lang::prelude::*;

use crate::instructions::buy_pack::free_leaves;
use crate::instructions::mint::*;
use crate::{
    constants::*,
    draw::effective_weights,
    error::ErrorCode,
    state::{rarity_counts, CardTable, Config, Expansion, GiftCardsClaimed, GiftPackClaimed, GiftReceipt, PendingPack},
};

fn check_gift(config: &Config, expansion: &Expansion, gift_authority: &Pubkey, expires_at: i64, now: i64) -> Result<()> {
    require!(config.gift_authority != Pubkey::default(), ErrorCode::WrongGiftAuthority);
    require_keys_eq!(*gift_authority, config.gift_authority, ErrorCode::WrongGiftAuthority);
    require!(!config.paused, ErrorCode::ProgramPaused);
    require!(!expansion.paused, ErrorCode::ExpansionPaused);
    require!(expires_at == 0 || now <= expires_at, ErrorCode::GiftExpired);
    Ok(())
}

/// Chosen cards (1-MAX_GIFT_CARDS, repeats allowed), minted straight to the player.
#[event_cpi]
#[derive(Accounts)]
#[instruction(expansion_id: u16, gift_id: [u8; 16])]
pub struct ClaimGiftCards<'info> {
    /// Receives the cards. Signs to accept the gift; pays nothing.
    pub player: Signer<'info>,
    /// The backend's gift authority: co-signs and is the Bubblegum payer (normally the fee payer too).
    #[account(mut)]
    pub gift_authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [EXPANSION_SEED, expansion_id.to_le_bytes().as_ref()], bump = expansion.bump)]
    pub expansion: Box<Account<'info, Expansion>>,
    #[account(seeds = [CARDS_SEED, expansion_id.to_le_bytes().as_ref()], bump = card_table.bump)]
    pub card_table: Box<Account<'info, CardTable>>,
    /// Makes the gift id single use: a second claim fails because the receipt exists.
    #[account(init, payer = gift_authority, space = 8 + GiftReceipt::INIT_SPACE, seeds = [GIFT_SEED, gift_id.as_ref()], bump)]
    pub gift_receipt: Box<Account<'info, GiftReceipt>>,
    pub mint: MintAccounts<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handle_claim_gift_cards(ctx: Context<ClaimGiftCards>, expansion_id: u16, gift_id: [u8; 16], card_ids: Vec<u16>, expires_at: i64) -> Result<()> {
    let config = &ctx.accounts.config;
    let expansion = &ctx.accounts.expansion;
    check_gift(config, expansion, &ctx.accounts.gift_authority.key(), expires_at, Clock::get()?.unix_timestamp)?;
    require!(!card_ids.is_empty() && card_ids.len() <= MAX_GIFT_CARDS, ErrorCode::BadGiftSize);
    let count = ctx.accounts.card_table.count;
    require!(card_ids.iter().all(|id| *id < count), ErrorCode::BadCardId);

    // Like admin mints, gifts may not use leaves promised to pending packs.
    let n = card_ids.len() as u64;
    let needed = config.reserved_leaves.checked_add(n).ok_or(ErrorCode::Overflow)?;
    let view = ctx.accounts.mint.prepare(config, expansion, needed)?;
    let player = ctx.accounts.player.to_account_info();
    let payer = ctx.accounts.gift_authority.to_account_info();
    ctx.accounts.mint.mint_cards(config, expansion, &ctx.accounts.card_table, &player, &payer, &card_ids)?;

    ctx.accounts.gift_receipt.claimed_at = Clock::get()?.unix_timestamp;
    let tree = config.active_tree;
    let config = &mut ctx.accounts.config;
    config.cards_minted = config.cards_minted.checked_add(n).ok_or(ErrorCode::Overflow)?;
    config.gifts_claimed = config.gifts_claimed.checked_add(1).ok_or(ErrorCode::Overflow)?;
    let expansion = &mut ctx.accounts.expansion;
    expansion.cards_minted = expansion.cards_minted.checked_add(n).ok_or(ErrorCode::Overflow)?;

    emit_cpi!(GiftCardsClaimed {
        gift_id,
        expansion_id,
        player: ctx.accounts.player.key(),
        tree,
        first_leaf_index: view.num_minted,
        card_ids,
    });
    Ok(())
}

/// A free pack, or N random cards (a pack of N without the guarantee). Creates a PendingPack exactly like `buy_pack`
/// (order_id = gift_id, price 0), so the cards come from the claim slot's hash and `open_pack` mints them: nobody can
/// see or choose them before the claim lands. The gift authority pays the rent (no open fee or retry pool); it goes
/// back to it when the pack is opened (pass it as the remaining account of `open_pack`).
#[event_cpi]
#[derive(Accounts)]
#[instruction(expansion_id: u16, gift_id: [u8; 16])]
pub struct ClaimGiftPack<'info> {
    /// Receives the cards when the pack is opened. Signs to accept the gift; pays nothing.
    pub player: Signer<'info>,
    /// The backend's gift authority: co-signs and pays the rent of the PendingPack and the receipt (normally the fee payer too).
    #[account(mut)]
    pub gift_authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [EXPANSION_SEED, expansion_id.to_le_bytes().as_ref()], bump = expansion.bump)]
    pub expansion: Box<Account<'info, Expansion>>,
    #[account(seeds = [CARDS_SEED, expansion_id.to_le_bytes().as_ref()], bump = card_table.bump)]
    pub card_table: Box<Account<'info, CardTable>>,
    #[account(
        init, payer = gift_authority, space = 8 + PendingPack::INIT_SPACE,
        seeds = [PACK_SEED, player.key().as_ref(), gift_id.as_ref()], bump
    )]
    pub pending_pack: Box<Account<'info, PendingPack>>,
    /// Makes the gift id single use, also after the pack was opened and its PendingPack closed.
    #[account(init, payer = gift_authority, space = 8 + GiftReceipt::INIT_SPACE, seeds = [GIFT_SEED, gift_id.as_ref()], bump)]
    pub gift_receipt: Box<Account<'info, GiftReceipt>>,
    /// CHECK: Bubblegum tree config of the active tree (checked in `free_leaves`).
    pub active_tree_config: UncheckedAccount<'info>,
    /// CHECK: tree config of the standby tree, or the active tree config again when there is no standby tree.
    pub standby_tree_config: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// `pack_size`: 0 = the expansion's pack size, else 1..=MAX_PACK_SIZE. `guarantee`: false draws every card with the
/// regular weights (N random cards); true keeps the expansion's last-card guarantee.
pub fn handle_claim_gift_pack(
    ctx: Context<ClaimGiftPack>,
    expansion_id: u16,
    gift_id: [u8; 16],
    pack_size: u8,
    guarantee: bool,
    expires_at: i64,
) -> Result<()> {
    let clock = Clock::get()?;
    let config = &ctx.accounts.config;
    let expansion = &ctx.accounts.expansion;
    check_gift(config, expansion, &ctx.accounts.gift_authority.key(), expires_at, clock.unix_timestamp)?;
    require!(ctx.accounts.card_table.count > 0, ErrorCode::NoCards);
    let pack_size = if pack_size == 0 { expansion.pack_size } else { pack_size };
    require!(pack_size >= 1 && pack_size <= MAX_PACK_SIZE, ErrorCode::BadGiftSize);

    // Same checks as a purchase: the pack must be mintable when it is opened.
    let reserved = config.reserved_leaves.checked_add(pack_size as u64).ok_or(ErrorCode::Overflow)?;
    let free = free_leaves(config, &ctx.accounts.active_tree_config.to_account_info(), &ctx.accounts.standby_tree_config.to_account_info())?;
    require!(free >= reserved, ErrorCode::TreeFull);
    let counts = {
        let info = ctx.accounts.card_table.to_account_info();
        let data = info.try_borrow_data()?;
        rarity_counts(&data, ctx.accounts.card_table.count)
    };
    require!(effective_weights(&expansion.weights_regular, &counts).iter().sum::<u64>() > 0, ErrorCode::BadWeights);
    let weights_regular = expansion.weights_regular;
    // Without the guarantee the last slot uses the regular weights like every other slot.
    let weights_guaranteed = if guarantee { expansion.weights_guaranteed } else { expansion.weights_regular };

    // No open fee and no retry pool: whoever opened or sealed a gift pack first would otherwise keep part of the gift
    // authority's deposit. The backend opens gift packs at its own cost; the gift authority pays only the rent.
    let (open_fee, retry_fee, retry_pool) = (0u64, 0u64, 0u64);

    let p = &mut ctx.accounts.pending_pack;
    p.player = ctx.accounts.player.key();
    p.expansion_id = expansion_id;
    p.order_id = gift_id;
    p.price = 0;
    p.pack_size = pack_size;
    p.purchase_slot = clock.slot;
    p.purchased_at = clock.unix_timestamp;
    p.sealed = false;
    p.slot_hash = [0u8; 32];
    p.open_fee = open_fee;
    p.retry_fee = retry_fee;
    p.retry_pool = retry_pool;
    p.bump = ctx.bumps.pending_pack;
    p.weights_regular = weights_regular;
    p.weights_guaranteed = weights_guaranteed;
    p.rarity_counts = counts;
    p.redraws = 0;
    // A $BOOTY pack of price 0: `open_pack` checks the $BOOTY vault and pays nothing out.
    p.currency = CURRENCY_BOOTY;
    p.gift = true;
    p._reserved = [0u8; 31];
    ctx.accounts.gift_receipt.claimed_at = clock.unix_timestamp;

    let config = &mut ctx.accounts.config;
    config.pending_packs = config.pending_packs.checked_add(1).ok_or(ErrorCode::Overflow)?;
    config.reserved_leaves = reserved;
    config.gifts_claimed = config.gifts_claimed.checked_add(1).ok_or(ErrorCode::Overflow)?;

    emit_cpi!(GiftPackClaimed {
        gift_id,
        expansion_id,
        player: ctx.accounts.player.key(),
        pending_pack: ctx.accounts.pending_pack.key(),
        pack_size,
        guarantee,
        purchase_slot: clock.slot,
    });
    Ok(())
}

/// Where a closing PendingPack's rent and unused retry pool go: the player, or for a gift the current gift authority,
/// which must then be the first remaining account (writable). If gifts were switched off meanwhile (gift authority
/// reset after a leak), a gift pack still opens and its rent goes to the player. Returns the receiver and the
/// remaining accounts left for the payout.
pub fn rent_receiver<'a, 'info>(
    pending: &PendingPack,
    config: &Config,
    player: &AccountInfo<'info>,
    remaining: &'a [AccountInfo<'info>],
) -> Result<(AccountInfo<'info>, &'a [AccountInfo<'info>])> {
    if !pending.gift || config.gift_authority == Pubkey::default() {
        return Ok((player.clone(), remaining));
    }
    let to = remaining.first().ok_or(ErrorCode::WrongRentReceiver)?;
    require_keys_eq!(to.key(), config.gift_authority, ErrorCode::WrongRentReceiver);
    require!(to.is_writable, ErrorCode::WrongRentReceiver);
    Ok((to.clone(), &remaining[1..]))
}

/// Returns the rent of old gift receipts (remaining accounts, writable, up to MAX_RECEIPTS_PER_CLOSE) to the caller: the
/// gift authority, or the admin (for example after gifts were switched off). Each receipt must be at least
/// GIFT_RECEIPT_CLOSE_DELAY_SECS old. The backend closes only receipts of gifts it has recorded as claimed.
#[derive(Accounts)]
pub struct CloseGiftReceipts<'info> {
    #[account(mut)]
    pub closer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

pub fn handle_close_gift_receipts<'info>(ctx: Context<'info, CloseGiftReceipts<'info>>) -> Result<()> {
    let config = &ctx.accounts.config;
    let closer = ctx.accounts.closer.key();
    require!(
        closer == config.admin || (config.gift_authority != Pubkey::default() && closer == config.gift_authority),
        ErrorCode::Unauthorized
    );
    let receipts = ctx.remaining_accounts;
    require!(!receipts.is_empty() && receipts.len() <= MAX_RECEIPTS_PER_CLOSE, ErrorCode::NotAGiftReceipt);
    let now = Clock::get()?.unix_timestamp;
    let to = ctx.accounts.closer.to_account_info();
    for info in receipts {
        require!(info.is_writable, ErrorCode::NotAGiftReceipt);
        // Checks the owner (this program) and the GiftReceipt discriminator; an account closed earlier in the same
        // transaction belongs to the system program by then and fails here.
        let receipt: Account<'info, GiftReceipt> = Account::try_from(info).map_err(|_| error!(ErrorCode::NotAGiftReceipt))?;
        let old_enough = receipt.claimed_at.checked_add(GIFT_RECEIPT_CLOSE_DELAY_SECS).ok_or(ErrorCode::Overflow)? <= now;
        require!(old_enough, ErrorCode::ReceiptTooNew);
        receipt.close(to.clone())?;
    }
    Ok(())
}
