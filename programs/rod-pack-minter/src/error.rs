use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("Only the admin may do this")]
    Unauthorized,
    #[msg("Only the pending admin may accept")]
    NotPendingAdmin,
    #[msg("The program is paused")]
    ProgramPaused,
    #[msg("This expansion is paused")]
    ExpansionPaused,
    #[msg("This expansion is not on sale now")]
    OutsideSalePeriod,
    #[msg("The pack price is higher than the price the buyer accepted")]
    PriceAboveMax,
    #[msg("Wrong approver")]
    WrongApprover,
    #[msg("This is not the active tree")]
    NotActiveTree,
    #[msg("The active tree has no room for this pack; rotate to the standby tree first")]
    TreeFull,
    #[msg("There is no active tree")]
    NoActiveTree,
    #[msg("A standby tree already exists")]
    StandbyExists,
    #[msg("There is no standby tree to rotate to")]
    NoStandbyTree,
    #[msg("The active tree still has room")]
    TreeNotFull,
    #[msg("The tree account has the wrong owner or size")]
    BadTreeAccount,
    #[msg("Bad tree config account")]
    BadTreeConfig,
    #[msg("Wrong collection for this expansion")]
    WrongCollection,
    #[msg("Wrong $BOOTY mint or destination")]
    WrongPaymentAccount,
    #[msg("Pack size must be 1 to 10")]
    BadPackSize,
    #[msg("No card can be drawn with these weights: weighted rarities have no cards")]
    BadWeights,
    #[msg("Royalty must be at most 10000 bps")]
    BadRoyalty,
    #[msg("Text too long")]
    TextTooLong,
    #[msg("Bad rarity")]
    BadRarity,
    #[msg("Card id out of range")]
    BadCardId,
    #[msg("Too many cards")]
    TooManyCards,
    #[msg("Card index must be at most the current card count")]
    BadCardIndex,
    #[msg("The expansion has no cards")]
    NoCards,
    #[msg("Discount period is invalid")]
    BadDiscount,
    #[msg("Admin mint count must be 1 to 6")]
    BadCount,
    #[msg("Bad SlotHashes sysvar")]
    BadSlotHashes,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The pack can be opened from the slot after its purchase")]
    TooEarlyToOpen,
    #[msg("The pack is already sealed")]
    AlreadySealed,
    #[msg("The purchase slot's hash is no longer in SlotHashes; redraw the pack (redraw_pack) first")]
    SlotHashUnavailable,
    #[msg("The pack can still be opened (or is not yet openable); redraw is only for packs whose slot hash expired")]
    PackStillOpenable,
    #[msg("The refund period has not started")]
    TooEarlyToRefund,
    #[msg("Wrong player for this pack")]
    WrongPlayer,
    #[msg("Wrong vault")]
    WrongVault,
    #[msg("Fee too high")]
    FeeTooHigh,
    #[msg("Packs are pending; open or refund them first")]
    PacksPending,
    #[msg("The config is already migrated")]
    AlreadyMigrated,
    #[msg("Token mints with extensions are not supported")]
    MintHasExtensions,
    #[msg("Cannot change the collection after cards were minted")]
    CollectionLocked,
    #[msg("A discount needs a price above 0")]
    ZeroDiscount,
    #[msg("A card's rarity cannot change once it is in the table")]
    RarityLocked,
    #[msg("The vault cannot be the destination or the refund account")]
    VaultNotAllowed,
    #[msg("Existing cards and the expansion's metadata cannot change while packs are pending")]
    LockedWhilePending,
    #[msg("Only the backend approver or the admin may redraw a pack")]
    NotRedrawer,
    #[msg("This pack is not sold for this currency")]
    NotForSale,
    #[msg("Unknown currency, or $LUST payments are not set up")]
    BadCurrency,
    #[msg("The $LUST split must not exceed 100%")]
    BadSplit,
    #[msg("Wrong payout account")]
    WrongDestination,
    #[msg("A discount is 1-99 percent with a valid period")]
    BadDiscountPercent,
    #[msg("Gifts are off or this is not the gift authority")]
    WrongGiftAuthority,
    #[msg("This gift has expired")]
    GiftExpired,
    #[msg("A gift holds 1-6 cards, or a pack of 1-10")]
    BadGiftSize,
    #[msg("A gift pack must be closed to the gift authority (remaining account)")]
    WrongRentReceiver,
    #[msg("The approver may redraw a pack only once; a further redraw needs the admin")]
    ApproverRedrawUsed,
    #[msg("The approver, gift authority and admin must be different keys")]
    KeysNotSeparate,
    #[msg("$BOOTY and $LUST must be different mints")]
    SameMint,
    #[msg("A gift receipt can be closed only a day after the claim")]
    ReceiptTooNew,
    #[msg("Not a gift receipt of this program, or not writable")]
    NotAGiftReceipt,
}
