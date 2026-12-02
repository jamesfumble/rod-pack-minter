use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};
use anchor_spl::token_interface::{transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::{
    bubblegum::{tree_config_address, TreeConfigView},
    constants::*,
    draw::effective_weights,
    error::ErrorCode,
    instructions::payment::{mint_and_vault, to_raw},
    state::{rarity_counts, CardTable, Config, Expansion, LustConfig, PackBought, PendingPack},
};

/// Step 1 of a purchase: the price moves into the program's vault and a PendingPack records the purchase slot.
/// No card is drawn here. The cards come from the hash of the purchase slot, which only exists once this
/// transaction's slot is complete, when the purchase can no longer be undone, so nobody (player, backend or opener)
/// can see the cards before paying or choose them afterwards.
#[event_cpi]
#[derive(Accounts)]
#[instruction(expansion_id: u16, order_id: [u8; 16])]
pub struct BuyPack<'info> {
    /// Pays the price, the transaction fee, the PendingPack rent (returned when the pack is opened or refunded) and
    /// the opener's fee deposit.
    #[account(mut)]
    pub player: Signer<'info>,
    /// The backend's approver key: every purchase goes through the game's order flow.
    pub approver: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [EXPANSION_SEED, expansion_id.to_le_bytes().as_ref()], bump = expansion.bump)]
    pub expansion: Box<Account<'info, Expansion>>,
    #[account(seeds = [CARDS_SEED, expansion_id.to_le_bytes().as_ref()], bump = card_table.bump)]
    pub card_table: Box<Account<'info, CardTable>>,
    #[account(
        init, payer = player, space = 8 + PendingPack::INIT_SPACE,
        seeds = [PACK_SEED, player.key().as_ref(), order_id.as_ref()], bump
    )]
    pub pending_pack: Box<Account<'info, PendingPack>>,
    /// The player's token account of the payment currency (transfer_checked enforces owner and mint).
    #[account(mut)]
    pub player_token: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The vault of the payment currency (checked in the handler).
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// $BOOTY or $LUST mint (checked in the handler).
    pub payment_mint: Box<InterfaceAccount<'info, Mint>>,
    /// Required for $LUST payments.
    #[account(seeds = [LUST_SEED], bump = lust_config.bump)]
    pub lust_config: Option<Box<Account<'info, LustConfig>>>,
    pub token_program: Interface<'info, TokenInterface>,
    /// CHECK: Bubblegum tree config of the active tree (checked in the handler).
    pub active_tree_config: UncheckedAccount<'info>,
    /// CHECK: tree config of the standby tree, or the active tree config again when there is no standby tree.
    pub standby_tree_config: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Leaves of the active and standby trees that packs can really use. A pack must fit in one tree and a tree can be
/// rotated away with up to ROTATION_WASTE leaves left, so those are not counted. Shared with `claim_gift_pack`.
pub fn free_leaves(config: &Config, active_tree_config: &AccountInfo, standby_tree_config: &AccountInfo) -> Result<u64> {
    require!(config.active_tree != Pubkey::default(), ErrorCode::NoActiveTree);
    let active = TreeConfigView::load(active_tree_config, &config.active_tree)?;
    let mut free = active.free_leaves().saturating_sub(ROTATION_WASTE);
    if config.standby_tree != Pubkey::default() {
        require_keys_eq!(standby_tree_config.key(), tree_config_address(&config.standby_tree), ErrorCode::BadTreeConfig);
        let standby = TreeConfigView::load(standby_tree_config, &config.standby_tree)?;
        free = free.saturating_add(standby.free_leaves().saturating_sub(ROTATION_WASTE));
    }
    Ok(free)
}

/// `currency`: CURRENCY_BOOTY or CURRENCY_LUST. `max_price`: the most the player accepts, in raw units of that mint.
pub fn handle_buy_pack(ctx: Context<BuyPack>, expansion_id: u16, order_id: [u8; 16], currency: u8, max_price: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    let expansion = &ctx.accounts.expansion;
    require!(!config.paused, ErrorCode::ProgramPaused);
    require!(!expansion.paused, ErrorCode::ExpansionPaused);
    require_keys_eq!(ctx.accounts.approver.key(), config.approver, ErrorCode::WrongApprover);
    let (mint, vault) = mint_and_vault(currency, config, ctx.accounts.lust_config.as_deref().map(|b| &**b))?;
    require_keys_eq!(ctx.accounts.payment_mint.key(), mint, ErrorCode::WrongPaymentAccount);
    require_keys_eq!(ctx.accounts.vault.key(), vault, ErrorCode::WrongVault);
    let clock = Clock::get()?;
    require!(expansion.on_sale(clock.unix_timestamp), ErrorCode::OutsideSalePeriod);
    require!(ctx.accounts.card_table.count > 0, ErrorCode::NoCards);

    // The pack must be mintable when it is opened: room in the trees (counting every pending pack) and drawable
    // weights. Otherwise a paid pack could get stuck.
    let pack_size = expansion.pack_size;
    let reserved = config.reserved_leaves.checked_add(pack_size as u64).ok_or(ErrorCode::Overflow)?;
    require!(
        free_leaves(config, &ctx.accounts.active_tree_config.to_account_info(), &ctx.accounts.standby_tree_config.to_account_info())? >= reserved,
        ErrorCode::TreeFull
    );
    let counts = {
        let info = ctx.accounts.card_table.to_account_info();
        let data = info.try_borrow_data()?;
        rarity_counts(&data, ctx.accounts.card_table.count)
    };
    require!(effective_weights(&expansion.weights_regular, &counts).iter().sum::<u64>() > 0, ErrorCode::BadWeights);
    let (weights_regular, weights_guaranteed) = (expansion.weights_regular, expansion.weights_guaranteed);

    let whole = expansion.current_price(currency, clock.unix_timestamp).ok_or(ErrorCode::NotForSale)?;
    let decimals = ctx.accounts.payment_mint.decimals;
    let price = to_raw(whole, decimals)?;
    require!(price <= max_price, ErrorCode::PriceAboveMax);

    transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.player_token.to_account_info(),
                mint: ctx.accounts.payment_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.player.to_account_info(),
            },
        ),
        price,
        decimals,
    )?;

    // The opener's fee plus a retry pool for seals/redraws, paid by the player now and handed out by the program
    // later. The unused part of the pool comes back to the player when the pack is opened.
    let (open_fee, retry_fee) = (config.open_fee_lamports, config.retry_fee_lamports);
    let retry_pool = retry_fee.checked_mul(config.paid_retries as u64).ok_or(ErrorCode::Overflow)?;
    let deposit = open_fee.checked_add(retry_pool).ok_or(ErrorCode::Overflow)?;
    if deposit > 0 {
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer { from: ctx.accounts.player.to_account_info(), to: ctx.accounts.pending_pack.to_account_info() },
            ),
            deposit,
        )?;
    }

    let p = &mut ctx.accounts.pending_pack;
    p.player = ctx.accounts.player.key();
    p.expansion_id = expansion_id;
    p.order_id = order_id;
    p.price = price;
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
    p.currency = currency;
    p.gift = false;
    p._reserved = [0u8; 31];

    let config = &mut ctx.accounts.config;
    config.pending_packs = config.pending_packs.checked_add(1).ok_or(ErrorCode::Overflow)?;
    config.reserved_leaves = reserved;

    emit_cpi!(PackBought {
        expansion_id,
        order_id,
        player: ctx.accounts.player.key(),
        pending_pack: ctx.accounts.pending_pack.key(),
        currency,
        price,
        purchase_slot: clock.slot,
    });
    Ok(())
}
