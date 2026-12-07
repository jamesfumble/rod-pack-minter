# rod-pack-minter

Solana program (Anchor 1.2.2) that sells Reign of Desire card packs as Bubblegum v1 cNFTs in the expansion's Token
Metadata collection. A purchase has two steps:

1. `buy_pack` (player + backend approver): the price, in $BOOTY or $LUST, moves into that currency's vault and a
   PendingPack records the purchase slot. Tree room is reserved and the draw inputs (weights, card counts) are frozen.
2. `open_pack` (anyone, normally the backend a moment later): the cards are drawn from the hash of the purchase slot,
   which only exists once the purchase is irreversible, then minted to the player. $BOOTY goes to the shop; $LUST is
   split (team 10%, giveaway 10%, stake 45%, absorption pool 25%) and the rest (10%) burned.

Nobody (player, backend, opener or admin) can choose or re-roll a paid pack's cards. Only `admin_mint` (admin-signed)
and a card gift (`claim_gift_cards`, gift authority + player) pick a card. The player pays every fee: `buy_pack` takes a deposit (an open fee for whoever opens the pack, plus a retry pool for
up to `paid_retries` seals/redraws, returned unused at opening).
Failed transactions need no refund: a failed `buy_pack` takes nothing, and a failed `open_pack` is simply retried
(the cards are already fixed). If nobody opens a pack while its slot hash is in SlotHashes (~3.4 minutes, i.e. an
outage), the backend automatically calls `redraw_pack`: the pack gets a new purchase slot and then opens
normally, so the price never leaves the vault and nobody handles refunds.

Plan and decisions: `ci-cardgame/docs/plans/2026-11-22-first-crush-expansion.md`. Security notes: `docs/security.md`.

## Instructions

| Instruction | Signer | What it does |
|---|---|---|
| `initialize` | program upgrade authority | Config (paused), vault, approver, tree funder, $BOOTY mint and destination, tree size, fees |
| `migrate_config`, `init_vault` | admin | One-off upgrade of a v1 config (devnet) |
| `set_paused`, `set_approver`, `set_tree_funder`, `set_tree_size`, `set_fees`, `set_payment`, `set_destination`, `propose_admin` / `accept_admin` | admin | Global settings |
| `add_expansion`, `update_expansion`, `set_price`, `set_sale_period`, `set_expansion_paused`, `upsert_cards` | admin | Expansions. `set_price` and `set_sale_period` mirror the shop catalog: list prices in whole $BOOTY and $LUST (0 = not sold for that currency), one percentage discount with its period, the availability window. Cards are appended or renamed (only while nothing is pending), never removed or re-rarified |
| `set_lust_payment` | admin | $LUST mint, vault and the four split destinations with their shares (the rest is burned) |
| `create_tree` | admin or tree funder | Initialises a pre-allocated tree with the program's PDA as creator and delegate; becomes active or standby |
| `rotate_tree` | anyone | Promotes the standby tree once the active tree has fewer than 10 free leaves. Without a standby tree it changes nothing (and succeeds) |
| `buy_pack(expansion_id, order_id, currency, max_price)` | player + approver | Step 1: price to the currency's vault, PendingPack, fee deposit |
| `open_pack` | anyone | Step 2: seal, draw, mint, pay out the price (remaining accounts: the payout accounts), open fee to the opener, rent and unused pool back to the player |
| `seal_pack` | anyone | Stores the purchase slot's hash early (when opening must wait); paid from the deposit |
| `redraw_pack` | approver (once per pack) or admin | After an outage: gives an unopened, unsealed pack whose slot hash expired a new purchase slot |
| `refund_pack` | admin | Support tool only: price back to the player for an unopened pack (after `refund_after_secs`) |
| `admin_mint(expansion_id, card_id, count)` | admin | Mints a chosen card to any wallet, no payment |
| `set_gift_authority(gift_authority)` | admin | The backend key that co-signs and pays gift claims. Default (`11111111111111111111111111111111`) = gifts off. Never the approver or the admin |
| `claim_gift_cards(expansion_id, gift_id, card_ids, expires_at)` | player + gift authority | A gift of chosen cards (1-6, repeats allowed) minted to the player. Free for the player. Creates the receipt PDA `["gift", gift_id]`, so a gift id is claimed once |
| `claim_gift_pack(expansion_id, gift_id, pack_size, guarantee, expires_at)` | player + gift authority | A free PendingPack (order_id = gift_id, price 0) that `open_pack` opens like a bought one. `pack_size` 0 = the expansion's; `guarantee=false` = N random cards (no last-card guarantee). No open fee or retry pool. The gift authority pays the rent and gets it back at opening (pass it as `open_pack`'s remaining account), and pays the gift receipt |
| `close_gift_receipts()` + receipts as remaining accounts (1-24, writable) | gift authority or admin | Returns the rent of gift receipts at least 24 h old to the caller (`ReceiptTooNew` before). The backend closes only receipts of claimed gifts |

Pause (global or per expansion) stops `buy_pack`, `admin_mint` and gift claims; already paid or claimed packs can still be
opened. Gift claims ignore the sale period. `expires_at` (unix seconds, 0 = never) is the last second a claim may land.

## Build and test on Windows (native, no WSL)

Tools: Rust (MSVC), Visual Studio Build Tools, Solana CLI 4.1.2 (Agave Windows build in
`%USERPROFILE%\.local\share\solana\install\active_release\bin`), Anchor CLI 1.2.2.

```powershell
.\scripts\setup-windows.ps1      # checks tools; applies the platform-tools v1.57 rustc workaround
.\scripts\fetch-fixtures.ps1     # Bubblegum, account compression, noop, Token Metadata binaries for tests
anchor build                     # target\deploy\rod_pack_minter.so + target\idl\rod_pack_minter.json
cargo test -p rod-pack-minter -- --nocapture
```

The tests (59) run in LiteSVM with the real Metaplex programs. Measured: `buy_pack` ~30-46k CU, `open_pack` of 6 cards
~400-440k CU, 10 cards ~650-770k CU (also with a full 400-card table), `admin_mint` of 3 cards ~200k CU, `claim_gift_cards` of 3 / 6
cards ~228k / ~403k CU (with the gift receipt), `claim_gift_pack` ~34k CU, `close_gift_receipts` ~2.2k CU per receipt (callers must set a compute limit). With a lookup table: `buy_pack` 444-476 bytes, `rotate_tree` + `open_pack` 361-377 bytes.

`idl/rod_pack_minter.json` is the committed copy of the IDL for the backend and admin site; refresh it after changes.

## Keys

No key file is ever committed (`.gitignore` blocks `*keypair*.json`, `.env`, `target/`). Scripts take key file paths
as arguments and never print keys.

Program id: `RoD7T8KRzHoTPnbS15uibfKAaqV5bYzcVDW8X9zWmZN`, the same on devnet and mainnet. Its key file is kept
offline by James and is needed only for the first deploy on each network (`--program-id <path>`); after that the
upgrade authority signs upgrades.

`anchor build` writes a random placeholder `target/deploy/rod_pack_minter-keypair.json` when the real key file is not
there and prints "Program ID mismatch". That is harmless for building and testing. **Never run `anchor keys sync`**: it
would replace the program id with the placeholder. Deploy with `solana program deploy ... --program-id <real key path>`.
