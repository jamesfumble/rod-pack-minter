# Mainnet deployment (runbook)

**Steps 0-2 are done (2026-12-08):** build `bcf36e19…` is deployed at `RoD7T8…` (the on-chain hash was checked) and set
up, paused; the addresses are in `deployments/mainnet.json`. The first deploy try on the public RPC was rate-limited; its
buffer was closed and the deploy redone through Helius. This is the plan James agreed on 2026-12-07, and the order to run it in. Every mainnet
transaction is sent by `scripts/mainnet.mjs`. The script shows each transaction and waits for "yes". Public addresses
go to `deployments/mainnet.json`.

## Decisions (James, 2026-12-07)

| Topic | Decision |
|---|---|
| Admin and upgrade authority | `CiAdmmKS8CWfyViauk5VJt92jFswNTsKgG7Ciqt6H7D7`. It also signs the whole set-up. Its key is exported to a file |
| Collection | `CARDZyRf4WTYYPv8WwkeNeFfCa15kYfzvXAQsoFBbrPR`, for every expansion. `CiAdmm...` is its update authority |
| Expansions | First Crush is **expansion 1** (66 cards), Angels & Demons is **expansion 2** (338 cards). Both go live at the same time |
| Prices | First Crush 150 $BOOTY, Angels & Demons 400 $BOOTY. $LUST prices: open (0 = not sold for $LUST until set in the catalog) |
| Fees | As on devnet: open fee 20,000 lamports, 3 retries of 5,000, admin refund after 24 h |
| Old cNFTs | There are no First Crush cNFTs on mainnet. The other original cNFTs in `TREEvWX...` are not affected: the tree allowlist (`program_card_sets`) only covers First Crush and Angels & Demons |
| Before the deploy | A rehearsal on Surfpool forked from mainnet, a security review of the gifts code and a new review of the whole program. Both reviews (2026-12-07) found no critical or high issue; their findings are fixed in the program and the backend (see `docs/security.md`) |

## Keys

| Key | Role | Where | SOL |
|---|---|---|---|
| Program id `RoD7T8...` | Needed only for the first deploy | James, offline. Its path is passed to `deploy` and never read by the script | 0 |
| `CiAdmm...` (admin) | Upgrade authority, program admin, collection update authority. It pays for the whole set-up | `%USERPROFILE%\.config\rod-pack-minter\mainnet\admin.json` (no spaces in the path), and Phantom for the admin site | **about 4.3 for the set-up**, plus about 3.5 whenever an upgrade is sent (the buffer, refunded) |
| Approver (new) | Co-signs `buy_pack`, pays its own redraws | Backend `MAINNET_PACK_APPROVER_SECRET` | 0.05 |
| Opener (new) | Sends `open_pack` / `seal_pack` (the player's deposit pays it back) | `MAINNET_PACK_OPENER_SECRET` | 0.1 |
| Tree funder (new) | Pays each later standby tree (0.245 SOL per 16,384 cards, about 2,700 packs) | `MAINNET_PACK_TREE_FUNDER_SECRET` | 0.5-1 |
| Gift authority (new) | Co-signs and pays gift claims. Must differ from the approver and the admin | `MAINNET_PACK_GIFT_AUTHORITY_SECRET` | 0.2-0.5, plus about 0.001 per gift claimed in the last day (the receipts' rent, returned after 24 h) and the rent of unopened gift packs (returned at opening). A gift to 1,500 holders needs about 1.5 SOL for a day, then costs only the fees |

All four backend keys are new: none is reused from devnet. Only their public addresses go into
`deployments/mainnet.params.json`.

## SOL for the set-up (rent at today's rate)

| Item | SOL |
|---|---|
| Program data (about 716 KB with the 2026-12-07 review fixes and receipt closing) | 3.64 |
| Config, the $BOOTY and $LUST vaults, LustConfig, the collection authority record, the lookup table | 0.015 |
| First Crush: expansion + 66-card table | 0.039 |
| Angels & Demons: expansion + 338-card table | 0.187 |
| Two trees (active + standby) | 0.490 |
| Fees (about 700 deploy writes and about 70 set-up transactions, with a priority fee) | about 0.05 |
| **Total** | **about 4.4**: have **5 SOL** on `CiAdmm...` |

`node scripts/mainnet.mjs check` prints the exact amount still to spend.

## Order

### 0. Preparation (no transactions)

1. Fill `deployments/mainnet.params.json`:
   - the four backend keys' addresses;
   - the $BOOTY and $LUST mints;
   - the shop wallet and the four $LUST wallets (team, giveaway, stake, absorption), all from the VPS `MAINNET_*` values.
   
   The program pays out to these wallets' associated token accounts, which must exist.
2. Put the admin key at `%USERPROFILE%\.config\rod-pack-minter\mainnet\admin.json`.
3. Build from a clean, reviewed commit with `anchor build` (see the README). The script refuses to deploy if the
   program sources have uncommitted changes, and records the commit and the sha256 of the `.so`.
4. Run `$env:MAINNET_RPC_URL='<Helius mainnet URL>'; node scripts/mainnet.mjs check` until it reports no problems. It
   checks:
   - the mints are plain 9-decimal SPL mints;
   - the token accounts exist and are not frozen;
   - `CARDZ...`'s update authority is the admin key;
   - the card lists;
   - the balances and the cost.

### 1. Rehearsal on Surfpool forked from mainnet

Use a different port from the local economy's Surfpool (18899):

```powershell
& "$env:LOCALAPPDATA\ReignOfDesire\surfpool\1.6.1\surfpool.exe" start --network mainnet --no-deploy --no-tui --no-studio -p 18999 -w 19000
$env:RPM_NETWORK='surfnet'
node scripts/mainnet.mjs rehearsal-setup        # test keys with SOL; CARDZ...'s update authority set to the test admin in the fork
node scripts/mainnet.mjs rehearsal-deploy       # target/deploy/rod_pack_minter.so at RoD7T8... in the fork
node scripts/mainnet.mjs check
node scripts/mainnet.mjs init
node scripts/mainnet.mjs lust
node scripts/mainnet.mjs collection-authority
node scripts/mainnet.mjs add-expansion first_crush
node scripts/mainnet.mjs add-expansion angels_demons
node scripts/mainnet.mjs tree; node scripts/mainnet.mjs tree
node scripts/mainnet.mjs lookup-table
node scripts/mainnet.mjs admin-mint first_crush 0 <test wallet>
node scripts/mainnet.mjs pause false; node scripts/mainnet.mjs pause-expansion first_crush false; node scripts/mainnet.mjs pause-expansion angels_demons false
node scripts/mainnet.mjs rehearse-buy first_crush booty
node scripts/mainnet.mjs rehearse-buy angels_demons booty
```

### 2. Mainnet (only on James's go)

```powershell
$env:RPM_NETWORK='mainnet'; $env:MAINNET_RPC_URL='<Helius mainnet URL>'
node scripts/mainnet.mjs deploy <path to the RoD7T8... key file>   # CiAdmm... pays (about 3.5 SOL) and becomes the upgrade authority
node scripts/mainnet.mjs init                                      # paused
node scripts/mainnet.mjs lust
node scripts/mainnet.mjs collection-authority
node scripts/mainnet.mjs add-expansion first_crush                 # expansion 1, paused, 9 card transactions
node scripts/mainnet.mjs add-expansion angels_demons               # expansion 2, paused, 43 card transactions
node scripts/mainnet.mjs tree                                      # active
node scripts/mainnet.mjs tree                                      # standby
node scripts/mainnet.mjs lookup-table
node scripts/mainnet.mjs status
```

Everything stays paused (globally and per expansion) after this step.

### 3. Backend (VPS)

Set these only **after** `init`:

| Variable | Value |
|---|---|
| `MAINNET_NFT_PACKS` | `true` |
| `NFT_PACKS_MAINNET` | `true` (the second, deliberate switch) |
| `MAINNET_PACK_APPROVER_SECRET`, `MAINNET_PACK_OPENER_SECRET`, `MAINNET_PACK_TREE_FUNDER_SECRET`, `MAINNET_PACK_GIFT_AUTHORITY_SECRET` | The new keys |
| `MAINNET_PACK_LOOKUP_TABLE` | From `deployments/mainnet.json` |
| `MAINNET_PACK_COLLECTIONS` | `CARDZyRf4WTYYPv8WwkeNeFfCa15kYfzvXAQsoFBbrPR` |
| `MAINNET_PACK_DAS_URL` | Empty: the mainnet `HELIUS_RPC_URL` is used |

With packs on, the API refuses to start if its approver key is not the program config's approver. Setting the
variables before `init` would take production down.

After the restart, the admin site's Card packs page on mainnet should show:
- the config, with admin `CiAdmm...`;
- the three keys with their balances;
- both trees;
- no `FAILED` jobs.

Then switch Gifts on there.

### 4. Shop (admin site, mainnet API)

1. Create two catalog items as **draft**:
   - `nft_pack:fc_pack`: expansion id **1**, 150 $BOOTY;
   - `nft_pack:ad_pack`: expansion id **2**, 400 $BOOTY.
2. Save, then Sync. `CiAdmm...` signs `set_price` / `set_sale_period` in Phantom.
3. On mainnet, the season reward packs point at expansion ids 1 and 2.
4. Check that the production Addressables content (the CDN) has the Angels & Demons art and both PackData.

### 5. Smoke test

1. A pause also stops admin mints, so for the mint, unpause globally and First Crush first, then pause again:
   ```powershell
   node scripts/mainnet.mjs pause false
   node scripts/mainnet.mjs pause-expansion first_crush false
   node scripts/mainnet.mjs admin-mint first_crush 0 <James's wallet>
   node scripts/mainnet.mjs pause-expansion first_crush true
   ```
   Check that Helius DAS shows the card as a verified member of `CARDZ...`, and that the game's wallet sync shows it.
2. Unpause globally (admin site), set one item live, and buy one pack with James's wallet. Check:
   - the price reached the shop wallet;
   - the reveal;
   - the wallet sync.
3. Pause again if anything is wrong.

### 6. Live

1. Set both items live: Sync unpauses the expansions.
2. Watch:
   - the tree funder's balance (the backend logs an ALERT when it cannot pay a tree);
   - pending packs and redraws;
   - `FAILED` jobs;
   - the gift authority's balance.

## Rehearsal result (2026-12-07)

The whole sequence ran on Surfpool 1.6.1 forked from mainnet. It used the `a967a40` build: 686,232 bytes, sha256
`e91f70fc…bd2c4`. Stand-in $BOOTY / $LUST mints were used, because the mainnet addresses were not filled in yet.
- Steps that passed: init, $LUST, the `CARDZ...` collection authority, First Crush (expansion 1, 66 cards) and
  Angels & Demons (expansion 2, 338 cards), both read back exactly, two trees and the lookup table (35 addresses).
- Admin mints into `CARDZ...`: one card of each expansion.
- Purchases: one paid 6-card pack of each expansion, bought and opened, at 422k and 417k CU.

Two notes:
- Surfpool charges more rent than mainnet: a tree costs 0.336 SOL there instead of 0.245.
- A remote-fetch error from Surfpool needed one retry.

Repeated after the review fixes (commit `748812a`), in a fresh fork: build 706,176 bytes, sha256
`e9ea4ef2454f481734252ad74ffd550601fb52edcb4d4c2577d6e1901c7858bf`. The same sequence passed, with packs at 401k and
408k CU. The same Surfpool fetch error needed one retry.

Final build, with the last review fix and `close_gift_receipts` (59 tests): 716,168 bytes, sha256
`bcf36e191d35b8f28e5d92458c862c99d6e197eb4c99f252adb5e2c378530bfd`. The whole sequence passed again in a fresh fork,
with packs at 398k and 402k CU. **This is the build to deploy**: `deploy` records the sha256, so compare it.

## Upgrades later

1. `anchor build` from a reviewed commit.
2. Run `solana program deploy target\deploy\rod_pack_minter.so --program-id RoD7T8KRzHoTPnbS15uibfKAaqV5bYzcVDW8X9zWmZN --upgrade-authority <admin.json> -k <admin.json> --use-rpc -u <mainnet RPC>`.
   - The buffer needs the program's size in SOL for a moment.
   - If the new build is larger than the program account, first run `solana program extend`.
3. Never change an account layout without the spare bytes (`docs/security.md`, "Account layouts").
