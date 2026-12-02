# Devnet deployment

Program `RoD7T8KRzHoTPnbS15uibfKAaqV5bYzcVDW8X9zWmZN` was deployed to devnet on 2026-11-23 and tested with one pack
and one admin mint. Every address is in `deployments/devnet.json`. Test keys only: the devnet admin is a test key,
not `CiAdmm...`.

## What is on devnet

| Item | Address |
|---|---|
| Program (upgrade authority = devnet admin `ETpNiaa3z8TRF9QHEZd9mJ7CcRWSztzEeCZU9mMk327y`) | `RoD7T8KRzHoTPnbS15uibfKAaqV5bYzcVDW8X9zWmZN` |
| Config | `ERQ8ZiFJLnwcGBTuoR9ESSFWTuDY9dXw5WWVetdoPCSx` |
| Mint authority PDA (tree creator/delegate, collection authority) | `DBWpKB4FznUJegj4HYR6Q9BwwE8DSLHtB7gMRNU9gDfB` |
| Test collection "Crypto Idolz Cards (devnet)" (stands in for `CARDZ...`) | `GTieLvbNLMU1hhEZHUUtTjwiSoU1jf9zzMfKUj6DKFgg` |
| Collection authority record for the mint authority | `2GPzeCab2vrNzZjK9tBXVKGQtmVAoE9j23A5Lz6rBAvj` |
| Test $BOOTY mint (9 decimals, mint authority = devnet admin) | `DoLiFRNVuuGvKnAAU8WvRy2KZ1FKDCmjSyGdJw7yEBdA` |
| $BOOTY destination (stands in for the shop wallet) | `4YQFFaPwniikK9ZBm3ERuJxmi7QTqocaSb3tPBUdJtak` |
| First Crush expansion 1 / card table (66 cards, checked against the card list) | `FK9BfPbyzo5NzYZQ7qpqJ6j7zxBtayKyXyk7myFuZcSd` / `FjHZwedvmt79J2jeZ7Kc1LeXWRpQH2BP5o1Yhq81YGK4` |
| First Crush **expansion 4** / card table (current; 66 cards) | `D132m1ioeRuRJd2Sti48wGAFuxjdpZyd7d4X6LessuRT` / `G3rCPm2HCrXx53Ewi7ibax85cJhQqXZFMtgnRQdQL2Fj` |
| Angels & Demons **expansion 5** / card table (338 cards, **paused**) | `Fm7oLKoUMrwpGgKhxrt3JxSDvnZYfnDvKSkacQqmAbNa` / `9PCTyCrvRF3XH2Fae8nfz7Sjs8bupc3PDC3KBrUmsbJ` |
| Active tree (14/64/8, 16,384 leaves) | `C3XUSVPDEZTu3fXzTBBvw6TGno4DJdjsWXxMEzkTMHeH` |
| Standby tree (made by the tree funder) | `5Up12nzgJCsCkZAUAyESPvZB1wWGu1gjnDDdnY4Bi6sj` |
| Lookup table for `buy_pack` | `A44typVio7FWNQ8UuQnrW3ApzpUAnJKtDPLXdakULx9C` |

Test keys (`%USERPROFILE%\.config\rod-pack-minter\devnet\`, never committed or printed): admin, approver
`3zurkJbmHrHUeak1x2p9S1Hj27oebCxKNuCAnKdJz7Hv`, tree funder `2d9qd3rZ4Upuubfo4HeLE7aCb68CDeakAXErcbde4aow`,
collection owner `4jBVfRCTLvRL2NaMy4vf5XFyT21H9ryDBFbeeyBp5zFg`, player `9fUJVnU5RWsCf1niJML7ueBifdE1tMxnYY2h6bdTzAuC`.

## First results

- `buy_pack`: 467-byte v0 transaction, 467,068 CU, 150 $BOOTY paid, 6 cards in leaves 0-5 of the active tree
  ([transaction](https://explorer.solana.com/tx/dqur9fPravTzq9sxoSmtGKrw9Jg6kv3gsQ7MhgMoR5CoNYYa2EVCH4B5oYjQZmWxFmHvpQyy54dCharD3CdSJAC?cluster=devnet)).
- `admin_mint`: 2 copies of card #50 to the test player.
- Rent (same on mainnet, checked 2026-11-23): tree 0.2451 SOL, program 2.2236 SOL.

## Upgrade to the two-step purchase (2026-11-24)

- Program upgraded (584 KB); `migrate` extended the v1 config, created the vault
  `CLsycEHRCtxwqG6EUxthEPSTi4pb6n5EGQzbYGm4MTLa` and registered it.
- The old-format card table of expansion 1 could not be rewritten (rarities locked), so expansion 1 is paused and
  First Crush is **expansion 2** (66 cards, checked against the card list), as mainnet will start fresh.
- Two packs bought and opened: `buy_pack` 476 bytes ~42-45k CU, `open_pack` 377 bytes ~426-442k CU; player net
  36,000 lamports per pack; opener net +9,000 to +14,000 lamports.
- Outage test: a pack left unopened for 270 s could not be opened (`SlotHashUnavailable`); `redraw_pack` gave it a
  new slot and it opened normally. The price never left the vault.

## $LUST payments and catalog prices (2026-11-24)

- Program upgraded (643 KB). Test $LUST set up (`node scripts/devnet.mjs lust`): vault, four split destinations,
  split 10/10/45/25 with 10% burned.
- Expansion 2 has the older price layout and cannot be read by the program (so it cannot be sold). First Crush is
  **expansion 3**: 150 $BOOTY or 1,000 $LUST.
- One $BOOTY pack and one $LUST pack bought and opened. The $LUST pack paid out 100 / 100 / 450 / 250 $LUST, and
  100 $LUST was burned (supply 100,000 to 99,900). The vault is empty again.

## Fourth review fixes (2026-11-24)

- Program upgraded (644 KB): 32 spare bytes in PendingPack and Expansion, the mint is write-locked only for $LUST
  opens, and $LUST and $BOOTY must be different mints.
- Expansion 3 (layout without spare bytes) is paused. First Crush is **expansion 4**: 150 $BOOTY or 1,000 $LUST.
- One pack of each currency was bought and opened.

## Payments moved to the game backend's devnet mints (2026-11-24)

- `node scripts/devnet.mjs payments <bootyMint> <lustMint> <shopWallet> <team> <giveaway> <stake> <absorption>` (no pack
  pending) moved the program to the backend's devnet test mints: $BOOTY `9eh9f9jRMdNm79aC2gCvQ4t5b8wLY1sTHEMkF3VJbjAC`,
  $LUST `DYRL4grbJYzbfUViXEqYDxZdzoFULjvFNco1LbBmR1bq`. The backend's test-token faucet now pays for packs.
  - New vaults: `8rfvtSww5RDvgSx1VsUTgeTaLaKN2vDjHuvDe9EHHBNu` ($BOOTY) and `4DRq2vJbezwW6UGD97E522HtSdNtBC8uXKx7znZA1n89` ($LUST).
  - $BOOTY goes to the shop wallet's token account; $LUST is split 10/10/45/25 to the backend's team, giveaway, stake and
    absorption-pool wallets, and 10% is burned.
  - The older test mints (`DoLiFRNV...`, `43nJYK...`) are listed in `deployments/devnet.json` under `previousPaymentMints`.
    Their mint authority is the devnet admin; the new mints' authority is the backend's test mint authority.
- Rehearsal on Surfpool: `init_vault` and `set_payment` passed. `set_lust_payment` fails there with
  `ConstraintRentExempt` because Surfpool's rent (2,345,520 lamports for the 209-byte LustConfig) is higher than devnet's
  (1,711,960). It passed on devnet. `buy` / `lust` / `booty` in this script now need tokens in the new mints, which the
  devnet admin cannot mint.

## Angels & Demons is expansion 5 (2026-11-30)

- Added as data only: no program change or redeploy. `node scripts/devnet.mjs add-expansion angels_demons "Angels & Demons" "C:\Projects\rod-expansions\Angels & Demons\CardListStructureInfo.json"`.
- Same settings as First Crush (James, 2026-11-30): the test collection `GTieLvbN...`, creator `GSqg...`, 690 bps,
  symbol "", URI prefix `https://f005.backblazeb2.com/file/cryptoidolz/cards/metadata/`, 6 cards at 70/25/5 with the
  conditional guarantee (0/25/5 for the last card only when cards 1-5 are all Common), list prices 150 $BOOTY /
  1,000 $LUST (the admin site's catalog sync overrides these).
- 338 cards in list order (card id = position 0-337): 120 Common, 112 Rare, 106 Epic; 10 Location, 40 Item, 288 Idol
  (96 idols in all three rarities). The list's counters skip #51-58 (cut on purpose, James); on chain the ids are
  contiguous, so card id = position, not counter (card id 50 is counter #59 Reyna Common).
- Before sending: every card's metadata JSON (338) and art (338) was fetched from Backblaze; name, image, collection,
  card type and rarity all match the list. Three names use a curly apostrophe (’), as in their metadata.
- After: `node scripts/devnet.mjs verify-expansion angels_demons "<card list>"` read the expansion and card table back:
  everything matches. **The expansion stays paused** until James says otherwise
  (`node scripts/devnet.mjs pause-expansion angels_demons false`).
- The public devnet RPC answers 429 to fast `upsert_cards` runs; the command waits 2.5 s between chunks and resumes
  where it stopped when rerun. Surfpool was not on this machine's PATH, so this was checked with a simulated
  `add_expansion` (`--dry-run`) instead of a Surfpool rehearsal.

## Gifts (branch `feat/gifts`, 2026-12-02)

Design: the side-session note `gift-system-design.md` (James's decisions, 2026-12-02). New: `set_gift_authority`,
`claim_gift_cards`, `claim_gift_pack`. `open_pack` and `refund_pack` now close the PendingPack in the handler (to the
gift authority for gift packs). The account lists of existing instructions are unchanged, so the running backend keeps
working: paid packs open exactly as before.

Layout: Config takes `gift_authority` + `gifts_claimed` from its spare bytes, PendingPack takes `gift` (1 byte). Both
read as zero on existing accounts (gifts off, not a gift), so no migration is needed and pending packs survive the
upgrade.

Devnet: upgraded from `feat/gifts` a1852c0 on 2026-12-02 (tx 3tv4NNEC…, program data 686,232 bytes). Gifts stay off until the
gift authority is set. Setting it (and switching gifts off) belongs in the admin site, as a backend-built admin
transaction like `set_paused`; `node scripts/devnet.mjs gift-authority <address>|off` remains only for Surfpool
rehearsals. The gift authority is a new hot key of the backend (not the approver), funded with ~0.1 devnet SOL.

## How it was set up (repeatable)

Rehearse on Surfpool first (`surfpool start --network devnet --no-deploy -p 18899`, then the same commands with
`RPM_NETWORK=surfnet` and `DEVNET_RPC_URL=http://127.0.0.1:18899`; SOL from `solana airdrop`).

```powershell
node scripts/devnet.mjs keys                  # addresses and balances (fund the admin with ~5 devnet SOL)
node scripts/devnet.mjs booty                 # test $BOOTY, shop account, 10,000 to the player
node scripts/devnet.mjs deploy "<program key path>"   # first deploy only; the key is passed by path
node scripts/devnet.mjs fund                  # spreads SOL to the other test keys
node scripts/devnet.mjs collection            # test collection + collection authority record
node scripts/devnet.mjs init                  # config (paused), approver, funder, tree size 14/64/8
node scripts/devnet.mjs expansion             # First Crush + 66 cards from CardListStructureInfo.json, unpaused
node scripts/devnet.mjs add-expansion <key> "<name>" "<card list>" [--dry-run]   # a further expansion, left paused
node scripts/devnet.mjs verify-expansion <key> "<card list>"                     # read back and compare
node scripts/devnet.mjs pause-expansion <key> [true|false]
node scripts/devnet.mjs tree admin            # active tree
node scripts/devnet.mjs tree funder           # standby tree
node scripts/devnet.mjs unpause
node scripts/devnet.mjs buy                   # buy_pack (wallet first, approver second), then open_pack by the opener
node scripts/devnet.mjs buy-only              # step 1 only; prints the order id
node scripts/devnet.mjs open <order-hex>      # step 2
node scripts/devnet.mjs redraw <order-hex>    # after the slot hash expired (outage), then opens
node scripts/devnet.mjs refund <order-hex>    # admin support tool
node scripts/devnet.mjs admin-mint 50 2       # 2 copies of card 50 to the player
node scripts/devnet.mjs status
```

Upgrades after a code change: `anchor build`, then
`solana program deploy target\deploy\rod_pack_minter.so --program-id RoD7T8KRzHoTPnbS15uibfKAaqV5bYzcVDW8X9zWmZN --upgrade-authority <devnet admin key> -k <devnet admin key> -u devnet`
(no program key file needed once the program exists).

## Gotchas found

- The Solana CLI rejects key paths with spaces ("unrecognized signer source"); `deploy` runs from the key's folder.
- The devnet faucet refuses airdrops from this machine; fund the admin from faucet.solana.com.
- Lookup table creation needs a slot the executing node knows: the public RPC's newest finalized slot can be "not a
  recent slot", so the script uses one 50 slots older.
- Token Metadata names are at most 32 characters.

## Not checked yet

- Helius DAS on devnet showing the cards as verified members of the test collection (needs the Helius key that the
  backend holds).
- The backend order flow, the admin site page and Unity against this deployment.
