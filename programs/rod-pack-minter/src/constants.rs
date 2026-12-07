use anchor_lang::prelude::*;

// PDA seeds
pub const CONFIG_SEED: &[u8] = b"config";
pub const EXPANSION_SEED: &[u8] = b"expansion";
pub const CARDS_SEED: &[u8] = b"cards";
pub const MINT_AUTHORITY_SEED: &[u8] = b"mint_authority";
pub const VAULT_SEED: &[u8] = b"vault";
pub const PACK_SEED: &[u8] = b"pack";
pub const LUST_SEED: &[u8] = b"lust";
/// GiftReceipt PDA ["gift", gift_id]: makes a gift id single use on chain.
pub const GIFT_SEED: &[u8] = b"gift";
/// A gift receipt can be closed (its rent returned) only this long after the claim.
pub const GIFT_RECEIPT_CLOSE_DELAY_SECS: i64 = 86_400;
/// Receipts per `close_gift_receipts` transaction (remaining accounts).
pub const MAX_RECEIPTS_PER_CLOSE: usize = 24;

/// Payment currencies of `buy_pack`.
pub const CURRENCY_BOOTY: u8 = 0;
pub const CURRENCY_LUST: u8 = 1;
/// Number of $LUST split destinations (team, giveaway, stake, absorption pool); the rest of a payment is burned.
pub const LUST_SPLITS: usize = 4;

// External programs (same addresses on mainnet, devnet and Surfpool)
pub const BUBBLEGUM_ID: Pubkey = pubkey!("BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY");
pub const ACCOUNT_COMPRESSION_ID: Pubkey = pubkey!("cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK");
pub const NOOP_ID: Pubkey = pubkey!("noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV");
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const COMPUTE_BUDGET_ID: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");
pub const SLOT_HASHES_ID: Pubkey = pubkey!("SysvarS1otHashes111111111111111111111111111");

/// Largest pack an expansion may sell. A pack is minted in one transaction, so this is bounded by compute (1.4M CU).
pub const MAX_PACK_SIZE: u8 = 10;
/// The active tree may be rotated to the standby tree once it has fewer free leaves than this.
pub const ROTATE_BELOW_FREE_LEAVES: u64 = MAX_PACK_SIZE as u64;
pub const MAX_ADMIN_MINT: u8 = 6;
/// Most cards one `claim_gift_cards` mints (one transaction; a larger gift is split by the backend).
pub const MAX_GIFT_CARDS: usize = 6;

/// Rarities 0..RARITY_COUNT (First Crush: 0 Common, 1 Rare, 2 Epic). Four slots leave room for a later Legendary tier.
pub const RARITY_COUNT: usize = 4;

// Bubblegum / Token Metadata limits
pub const MAX_NAME_LEN: usize = 32;
pub const MAX_SYMBOL_LEN: usize = 10;
pub const MAX_URI_LEN: usize = 200;
pub const MAX_URI_PREFIX_LEN: usize = 128;
pub const MAX_URI_SUFFIX_LEN: usize = 72;
pub const MAX_EXPANSION_NAME_LEN: usize = 32;
/// Cards per expansion. The table is read in place (not deserialised), so its size does not touch the heap.
pub const MAX_CARDS: usize = 400;

/// Bounds for `set_tree_size` (account compression supports depth 3..=30).
pub const MIN_TREE_DEPTH: u32 = 3;
pub const MAX_TREE_DEPTH: u32 = 30;
/// Upper bound for the per-purchase lamport deposits, so a mistyped fee cannot overcharge players.
pub const MAX_FEE_LAMPORTS: u64 = 10_000_000;
/// Upper bound for the number of seals/redraws the player's retry pool pays for.
pub const MAX_PAID_RETRIES: u8 = 10;
/// A separate `seal_pack` is only paid this many slots (~1 minute) after purchase; before that the backend's
/// `open_pack` seals for free, so bots gain nothing by sealing every pack at once.
pub const SEAL_PAY_DELAY_SLOTS: u64 = 150;
/// Leaves a tree can lose at rotation (rotation is allowed below MAX_PACK_SIZE free leaves).
pub const ROTATION_WASTE: u64 = MAX_PACK_SIZE as u64 - 1;
