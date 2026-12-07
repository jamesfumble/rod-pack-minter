# Security notes

Four independent reviews were run (2026-11-23, 2026-11-24 three times). This file lists what the design guarantees, the
residual risks that were accepted, and the rules the backend must follow.

## Guarantees (enforced on chain)

- **Fair draw.** A pack's cards come from sha256(hash of the purchase slot | order_id | player | purchase slot |
  expansion id). The purchase slot's hash exists only after that slot is complete, when the purchase and its payment
  can no longer be undone.
  - The player, the approver, any opener and the admin cannot choose or re-roll the cards.
  - The opener and the opening time do not affect the seed.
  - Weights and card counts are frozen in the PendingPack at purchase.
  - Card rarities cannot change once in a table, and cards are only appended.
  - While packs are pending, existing card entries (name, URI) and the expansion's metadata settings (URI prefix,
    symbol, creator, royalty, collection) cannot change, so the admin cannot swap what a paid pack mints. Minted
    cards stay mutable through the collection's update authority, as before.
- **No refund option.** Only the admin can refund, as a support tool. The cards of a paid pack are public from the
  next slot, so a refund the player could trigger would let them return bad packs.
- **Outages: redraw, not refund.** A pack whose slot hash left SlotHashes (~512 slots) before anyone sealed or
  opened it gets a new purchase slot from `redraw_pack`. Only the backend approver (automatically) or the admin may
  call it, so a player or a colluding validator cannot time the new draw slot. The approver may redraw a pack only
  once (`ApproverRedrawUsed`); a further redraw needs the admin, so a leaked approver key cannot re-roll its holder's
  own packs (best-of-N) (review 2026-12-07, M-1).
  The new slot's hash does not exist yet when the redraw is sent, so the redraw is as fair as a new purchase. The
  price never leaves the vault. There is no fallback hash known in advance. A separate `seal_pack` is paid from the
  retry pool only from 150 slots after purchase, so bots gain nothing by sealing every pack at once.
- **Mintable when sold.** `buy_pack` reserves tree leaves against the active and standby trees' free leaves minus the
  9 a tree can lose at rotation, and requires weights that can draw a card, so a paid pack can always be opened.
  `admin_mint` cannot use reserved leaves.
- **Only the admin picks a card** (`admin_mint`). Trees are created with the program PDA as creator and delegate,
  `public = false`. Nobody can mint into them outside the program.
- **Money.**
  - Each currency's vault can only pay a pack's recorded price, once: on open to the shop ($BOOTY) or to the four
    $LUST destinations plus the burned rest ($LUST), or to the player's own account on an admin refund.
  - `set_payment` waits for zero pending packs.
  - `set_destination` can repair a broken shop account at any time, and the vault is never allowed as the
    destination.
  - Only plain mints are accepted (82 bytes, no Token-2022 extensions), for $BOOTY and $LUST.
  - Two currencies, each with its own vault; $LUST and $BOOTY must be different mints. A $LUST price is paid out to exactly the four configured destinations
    (checked against `LustConfig`), with the remainder burned; the split cannot exceed 100%.
  - Prices are mirrored from the shop catalog with Phantom-signed `set_price` / `set_sale_period`; the player's
    `max_price` caps what they pay. Price 0 means not for sale in that currency.
- **The player pays every fee.**
  - The PendingPack holds the player's deposit: `open_fee` for whoever opens (or the admin, for a refund) and a retry
    pool of `retry_fee x paid_retries` that pays each seal or redraw while it lasts.
  - The rent and the unused pool go back to the player.
  - Measured: player net 30,000 lamports per pack (devnet fees); opener net +9k to +15k.
  - `redraw_pack` is only accepted when opening has become impossible (unsealed and the purchase slot hash has left
    SlotHashes); otherwise it fails with `PackStillOpenable` / `AlreadySealed`.
- **Set-up.** Only the upgrade authority can `initialize`. Every admin instruction checks `has_one = admin`. The
  admin change is two-step.
- **Separate keys.** The approver, the gift authority and the admin are always different keys: checked in
  `initialize`, `set_approver`, `set_gift_authority`, `propose_admin` and `accept_admin` (`KeysNotSeparate`). `set_payment`
  refuses the $LUST mint as the $BOOTY mint (`SameMint`).
- **Gift ids are single use.** Both gift claims create a receipt PDA `["gift", gift_id]` (about 0.001 SOL, paid by the
  gift authority), so the same gift id cannot be claimed twice while it exists, also after a gift pack was opened.
  `close_gift_receipts` (gift authority or admin) returns that rent, but only for receipts at least 24 h old
  (`ReceiptTooNew`). By then every claim transaction signed for that id has expired: a blockhash lasts about a minute.
  The gift authority never signs with a durable nonce. After the close, only the backend stops a reuse of the id
  (see "Gifts" below).
- **Gift packs carry no deposit.** A gift pack has no open fee and no retry pool, so whoever opens or seals it first
  gains nothing. The gift authority pays only the PendingPack's rent, returned at opening, and the receipt.
- **Rotation cannot be front-run into a failure.** `rotate_tree` with no standby tree succeeds without a change, so
  a following `open_pack` against the current active tree still runs.

## Accepted residual risks

- **Outage re-roll.** The cards of a paid pack are computable from the next slot. If nobody seals or opens it for
  ~3.4 minutes, it is redrawn, so a player whose pack is bad gains from such an outage. The backend opens
  immediately, and the game client opens as a backup, so this needs a real outage of both.
- **Blocking the seal on purpose (unconfirmed).** A player could try to keep their own PendingPack from being sealed
  for ~512 blocks by filling its per-account compute limit with high-priority transactions, to force a redraw. That
  would cost on the order of several thousand max-compute transactions outbidding the backend for ~3.4 minutes, far
  more than a pack's value. Mitigation: the backend sends `open_pack` in the first slot after purchase with a
  competitive priority fee, and watches for repeated failures.
- **Block leader.** A colluding leader of the purchase slot could try block contents to influence that slot's hash.
- **Forks.** If a purchase lands on a fork that loses, a player who saw that fork's hash could try to keep the
  purchase off the winning fork. The player cannot cause forks.
- **Freeze authorities.** If the $BOOTY or $LUST mint has a freeze authority, its holder could freeze a vault and
  block opens and refunds. This is trust in the token issuer (the project itself).
- **Payout accounts.** The shop account and the four $LUST destinations must accept transfers, or every `open_pack`
  of that currency fails (until the admin replaces them with `set_destination` / `set_lust_payment`). Use only
  token accounts the project controls (plain SPL Token accounts). The admin can also change the $LUST split or
  destinations while packs are pending; they apply when those packs open (admin trust, like `set_destination`).
- **Account layouts.** Expansion has 32 spare bytes for future fields; PendingPack 31 and Config 15 (gifts took the
  rest). A layout change without
  them breaks existing accounts (as happened on devnet before mainnet, where expansions 1 and 2 are unreadable).
- **Admin key** (`CiAdmm...` on mainnet). It controls the program: prices, pause, admin mints, upgrades, refunds. It
  already controls the card collection.
- **Approver key** (backend). Its holder can sell packs at the on-chain price, but cannot choose cards. With a leaked
  approver key a holder can buy their own pack outside the shop and, if it is bad, leave it unopened for one
  redraw: best-of-2 at most, since further redraws need the admin. The backend opens every pending pack of the program
  (also ones it did not sell) and alerts on unknown ones; the response to a leak is `set_approver` to a new key.
- **Gift authority key** (backend, `set_gift_authority`). Together with any wallet's signature it can mint free cards
  of any unpaused expansion: chosen cards (`claim_gift_cards`) or packs (`claim_gift_pack`), with no limit on chain
  (James decided against an on-chain allowance, 2026-12-02). That is why it must be a different key from the approver
  and the admin (enforced). If it may have leaked, the admin switches gifts off at once with `set_gift_authority` to
  the default key, or rotates it; pending gift packs still open (their rent then goes to the player). Its balance
  limits only what it pays itself (gift-pack rent, receipts): an attacker with the key can pay the fees of
  `claim_gift_cards` from their own wallet and use up tree leaves cheaply, which the tree funder then pays new trees
  for. The backend therefore creates at most a few trees a day on its own and alerts beyond that (review 2026-12-07, L-1).

## Backend rules

- **Order ids.** Generate `order_id` on the server only (random 16 bytes), never from client input.
- **Signing.** Co-sign `buy_pack` only for a transaction the server built, with the expected `max_price`. Send it
  yourself.
- **Opening.** Send `open_pack` as soon as the purchase slot is complete (with a competitive priority fee), and retry
  on failure. If an open fails for any reason other than the seal itself (e.g. a payout account rejects the
  transfer), send `seal_pack` at once so the cards stay fixed while the cause is repaired. Mark the payment mint
  writable only for $LUST packs. If opening must wait, send `seal_pack` within ~3 minutes. A pending pack that fails with
  `SlotHashUnavailable` gets `redraw_pack` (signed by the approver), then `open_pack` one slot later. The game client should also send `open_pack` itself if the backend has not opened the
  pack after a few seconds.
- **Reading events.** Take PackBought / PackMinted only from:
  - a successful, finalized transaction;
  - inner instructions of program `RoD7T8...`;
  - whose first account is the `__event_authority` PDA, as signer;
  - whose data starts with the event-CPI tag and the event discriminator.

  Never read events from `Program data:` logs. Match `(player, order_id)`, `currency` and `price` to your order. Recompute the cards from
  `seed` if in doubt.
- **Gifts.** Generate `gift_id` on the server (random 16 bytes, never reused, never from client input). Co-sign a
  gift claim only for exactly the transaction the server built (byte for byte: the gift authority pays), once per
  gift; build a new one only after the previous one can no longer land (its blockhash expired and a history lookup
  does not find it). A failed send is not proof that it did not land. The receipt PDA stops a double claim on chain,
  but a second attempt still costs the gift authority its fee. Close a receipt only when the gift is recorded as
  claimed (its claim finalized) and the receipt is over a day old, never sign a claim for a claimed gift's id again,
  and give a released gift a new id. Never use a durable nonce for a gift claim. Pass the gift's expiry as `expires_at`. Read GiftCardsClaimed, and
  PackMinted of a gift pack (`order_id` = gift_id, price 0), with the same event rules as above. Open gift packs like
  bought ones, with the gift authority (writable) as the only remaining account instead of the payout accounts; a
  PendingPack's `gift` flag says which. Refund a gift pack the same way.
- **Trees.** Keep a standby tree: create one whenever `standby_tree` is empty (tree funder key), at most a few per day
  without the admin.
- **Redraws.** The approver redraws a pack once; a pack that needs a second redraw is parked for the admin, who signs
  `redraw_pack`.
- **Foreign packs.** Open every pending PendingPack of the program, not only the backend's own orders, and alert on one
  the backend does not know: the approver or gift key is then in use elsewhere.
