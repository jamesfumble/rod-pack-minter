// Devnet set-up and test commands for rod_pack_minter. TEST KEYS ONLY: they live in
// %USERPROFILE%\.config\rod-pack-minter\devnet\ (outside every repo) and are never printed. Public addresses of what
// this creates are written to deployments/devnet.json.
//
//   node scripts/devnet.mjs keys | fund | booty | lust | collection | deploy <program-keypair-path> | upgrade | init | migrate
//                           expansion | tree [admin|funder] | unpause | buy [booty|lust] | buy-only [booty|lust] | open <order-hex> | seal <order-hex>
//                           refund <order-hex> | admin-mint <cardId> <count> [recipient] | status
//                           add-expansion <key> <name> <card list> [--dry-run] | verify-expansion <key> <card list> | pause-expansion <key> [true|false]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    Connection, Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, sendAndConfirmTransaction,
    TransactionInstruction, SYSVAR_RENT_PUBKEY, LAMPORTS_PER_SOL, TransactionMessage, VersionedTransaction, AddressLookupTableProgram,
} from '@solana/web3.js';
import {
    TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, getAssociatedTokenAddressSync,
    createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getMinimumBalanceForRentExemptMint,
} from '@solana/spl-token';
import * as c from './lib/client.mjs';

// RPM_NETWORK=surfnet + DEVNET_RPC_URL=http://127.0.0.1:18899 rehearses everything on a Surfpool forked from devnet.
const NETWORK = process.env.RPM_NETWORK || 'devnet';
const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const KEYS = join(homedir(), '.config', 'rod-pack-minter', 'devnet');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STATE = join(ROOT, 'deployments', NETWORK + '.json');
const CARD_LIST = process.env.CARD_LIST || 'C:/Projects/rod-expansions/First Crush/CardListStructureInfo.json';
const SOLANA = process.env.SOLANA_BIN || join(homedir(), '.local', 'share', 'solana', 'install', 'active_release', 'bin', process.platform === 'win32' ? 'solana.exe' : 'solana');
const BOOTY = 1_000_000_000n; // 9 decimals
const LUST = 1_000_000_000n; // 9 decimals
// First Crush list prices in whole tokens (0 = not sold for that currency), as in the shop catalog.
const FC_PRICE = { booty: 150n, lust: 1_000n };
const LUST_SPLIT = [1000, 1000, 4500, 2500]; // team, giveaway, stake, absorption pool; 10% burned
const TREE = { depth: 14, buffer: 64, canopy: 8 };
// The player's per-purchase deposit: the open fee plus a retry pool (retry fee x paid retries, the unused part is
// returned at opening), and the delay before an admin refund.
const FEES = { open: 20_000n, retry: 5_000n, paidRetries: 3, refundAfterSecs: 86_400n };
const SLOT_HASHES = 'SysvarS1otHashes111111111111111111111111111';
const ROYALTY_CREATOR = 'GSqgkoPSWXgyovHvpqZgdW7SQ6P23dMH5dweWMNMLbGD';

const conn = new Connection(RPC, 'confirmed');
const key = (name) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEYS, name + '.json'), 'utf8'))));
const K = () => ({ admin: key('admin'), approver: key('approver'), funder: key('tree-funder'), owner: key('collection-owner'), player: key('player'), opener: key('opener') });
const state = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {});
const save = (patch) => {
    mkdirSync(join(ROOT, 'deployments'), { recursive: true });
    const s = { ...state(), ...patch, network: NETWORK, programId: c.PROGRAM_ID.toBase58() };
    writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n');
    return s;
};
const sol = async (pk) => (await conn.getBalance(new PublicKey(pk))) / LAMPORTS_PER_SOL;
const send = (ixs, payer, ...signers) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...signers], { commitment: 'confirmed' });
const explorer = (sig) => NETWORK === 'devnet' ? `https://explorer.solana.com/tx/${sig}?cluster=devnet` : sig;

/** The First Crush expansion id (1 at first; a later id on devnet after the card-table format change). */
const fcId = () => state().expansions?.first_crush?.id ?? 1;
const isLegacyTable = (data) => data.length !== c.CARD_HEADER_LEN + data.readUInt16LE(11) * c.CARD_ENTRY_LEN;
const NONE = c.PROGRAM_ID; // an absent optional account
/** (mint, vault, player token account) of a currency, and the payout accounts open_pack needs. */
async function currencyAccounts(cur, cfg) {
    const s = state();
    if (cur === c.CURRENCY.lust) {
        const l = await conn.getAccountInfo(c.lustConfigPda());
        if (!l) throw new Error('$LUST payments are not set up (node scripts/devnet.mjs lust)');
        const d = l.data; const key = (o) => new PublicKey(d.subarray(o, o + 32));
        return { mint: key(8), vault: key(40), player: new PublicKey(s.playerLust), lustConfig: c.lustConfigPda(), payout: [key(72), key(104), key(136), key(168)] };
    }
    return { mint: cfg.bootyMint, vault: cfg.vault, player: new PublicKey(s.playerBooty), lustConfig: NONE, payout: [cfg.bootyDestination] };
}

const CARD_URI_PREFIX = 'https://f005.backblazeb2.com/file/cryptoidolz/cards/metadata/';
/** Card list -> upsert_cards entries in list order (card id = position). Checks rarity, name (<= 32 bytes, unique per
 *  rarity), URI (shared prefix, suffix <= 72 bytes, unique) and that every card belongs to the expansion. */
function cardsFromList(path, expansionName) {
    const list = JSON.parse(readFileSync(path, 'utf8'));
    const RARITY = { Common: 0, Rare: 1, Epic: 2 };
    const seen = new Set(), problems = [];
    const cards = list.map((e, i) => {
        const card = e.Card ?? {}; const at = `entry ${i} (#${card.Counter} ${card.Name})`;
        if (!(card.Rarity in RARITY)) problems.push(`${at}: rarity ${card.Rarity}`);
        if (!card.Name || Buffer.byteLength(card.Name) > 32 || card.Name !== card.Name.trim()) problems.push(`${at}: name`);
        if (expansionName && card.Collection !== expansionName) problems.push(`${at}: collection ${card.Collection}`);
        const uri = String(e.JsonURL ?? '');
        const suffix = uri.slice(CARD_URI_PREFIX.length);
        if (!uri.startsWith(CARD_URI_PREFIX) || !suffix || Buffer.byteLength(suffix) > 72) problems.push(`${at}: URI ${uri}`);
        for (const k of ['uri:' + suffix, `name:${card.Name}|${card.Rarity}`]) { if (seen.has(k)) problems.push(`${at}: duplicate ${k}`); seen.add(k); }
        return { rarity: RARITY[card.Rarity], name: card.Name, uri_suffix: suffix };
    });
    if (!cards.length || cards.length > 400) problems.push(`${cards.length} cards (1-400 allowed)`);
    if (problems.length) throw new Error('card list problems:\n' + problems.join('\n'));
    return cards;
}

const commands = {
    async keys() {
        for (const [n, k] of Object.entries(K())) console.log(n.padEnd(8), k.publicKey.toBase58(), (await sol(k.publicKey)).toFixed(4), 'SOL');
    },

    // Spread SOL from the admin to the other test keys.
    async fund() {
        const k = K();
        const want = { funder: 0.4, owner: 0.05, approver: 0.01, player: 0.05, opener: 0.02 };
        const ixs = [];
        for (const [n, amount] of Object.entries(want)) {
            const have = await sol(k[n].publicKey);
            if (have < amount) ixs.push(SystemProgram.transfer({ fromPubkey: k.admin.publicKey, toPubkey: k[n].publicKey, lamports: Math.round((amount - have) * LAMPORTS_PER_SOL) }));
        }
        if (ixs.length) console.log('fund', explorer(await send(ixs, k.admin)));
        await commands.keys();
    },

    // Test $BOOTY: mint authority = admin, the shop destination = admin's token account, the player gets 10,000.
    async booty() {
        const k = K();
        if (state().bootyMint) return console.log('booty exists', state().bootyMint);
        const mint = Keypair.generate();
        const shop = getAssociatedTokenAddressSync(mint.publicKey, k.admin.publicKey);
        const player = getAssociatedTokenAddressSync(mint.publicKey, k.player.publicKey);
        const sig = await send([
            SystemProgram.createAccount({ fromPubkey: k.admin.publicKey, newAccountPubkey: mint.publicKey, space: MINT_SIZE, lamports: await getMinimumBalanceForRentExemptMint(conn), programId: TOKEN_PROGRAM_ID }),
            createInitializeMint2Instruction(mint.publicKey, 9, k.admin.publicKey, null),
            createAssociatedTokenAccountIdempotentInstruction(k.admin.publicKey, shop, k.admin.publicKey, mint.publicKey),
            createAssociatedTokenAccountIdempotentInstruction(k.admin.publicKey, player, k.player.publicKey, mint.publicKey),
            createMintToInstruction(mint.publicKey, player, k.admin.publicKey, 10_000n * BOOTY),
        ], k.admin, mint);
        console.log('booty', explorer(sig));
        console.log(save({ bootyMint: mint.publicKey.toBase58(), bootyDestination: shop.toBase58(), playerBooty: player.toBase58() }));
    },

    // Test $LUST: mint authority = admin, the player gets 100,000, four split destinations (random owners), the vault,
    // and the split (10 / 10 / 45 / 25, 10% burned).
    async lust() {
        const k = K(); let s = state();
        if (!s.lustMint) {
            const mint = Keypair.generate();
            const player = getAssociatedTokenAddressSync(mint.publicKey, k.player.publicKey);
            const owners = [0, 1, 2, 3].map(() => Keypair.generate().publicKey);
            const dests = owners.map((o) => getAssociatedTokenAddressSync(mint.publicKey, o));
            const sig = await send([
                SystemProgram.createAccount({ fromPubkey: k.admin.publicKey, newAccountPubkey: mint.publicKey, space: MINT_SIZE, lamports: await getMinimumBalanceForRentExemptMint(conn), programId: TOKEN_PROGRAM_ID }),
                createInitializeMint2Instruction(mint.publicKey, 9, k.admin.publicKey, null),
                createAssociatedTokenAccountIdempotentInstruction(k.admin.publicKey, player, k.player.publicKey, mint.publicKey),
                ...dests.map((d, i) => createAssociatedTokenAccountIdempotentInstruction(k.admin.publicKey, d, owners[i], mint.publicKey)),
                createMintToInstruction(mint.publicKey, player, k.admin.publicKey, 100_000n * LUST),
            ], k.admin, mint);
            console.log('test $LUST', explorer(sig));
            s = save({ lustMint: mint.publicKey.toBase58(), playerLust: player.toBase58(), lustDestinations: dests.map((d) => d.toBase58()) });
        }
        const vault = c.vaultPda(s.lustMint);
        if (!(await conn.getAccountInfo(vault))) {
            const i = c.ix('init_vault', {}, { admin: k.admin.publicKey, config: c.configPda(), booty_mint: s.lustMint, vault, token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
            console.log('init_vault ($LUST)', explorer(await send([i], k.admin)));
        }
        const [team, giveaway, stake, absorption] = s.lustDestinations;
        const i = c.ix('set_lust_payment', { split_bps: LUST_SPLIT }, { admin: k.admin.publicKey, config: c.configPda(), lust_config: c.lustConfigPda(),
            lust_mint: s.lustMint, vault, team, giveaway, stake, absorption, system_program: SystemProgram.programId });
        console.log('set_lust_payment', explorer(await send([i], k.admin)));
        save({ lustVault: vault.toBase58(), lustConfig: c.lustConfigPda().toBase58() });
    },

    // A sized Token Metadata collection NFT owned by the test collection owner, and the collection-authority record for
    // the program's mint authority (on mainnet CiAdmm... signs this one step for CARDZ...).
    async collection() {
        const k = K();
        const owner = k.owner.publicKey;
        let mintAddr = state().collectionMint;
        if (!mintAddr) {
            const mint = Keypair.generate();
            const holder = getAssociatedTokenAddressSync(mint.publicKey, owner);
            const metadata = c.metadataPda(mint.publicKey);
            const edition = c.editionPda(mint.publicKey);
            const str = (s) => { const b = Buffer.from(s); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };
            const mdData = Buffer.concat([Buffer.from([33]), str('Crypto Idolz Cards (devnet)'), str(''), str('https://f005.backblazeb2.com/file/cryptoidolz/cards/metadata/JGPY83YBVXNHWYDS1R.json'),
                Buffer.from([0, 0]), Buffer.from([0, 0, 0]), Buffer.from([1]), Buffer.from([1, 0]), Buffer.alloc(8)]);
            const createMd = new TransactionInstruction({ programId: c.TOKEN_METADATA_ID, data: mdData, keys: [
                { pubkey: metadata, isSigner: false, isWritable: true }, { pubkey: mint.publicKey, isSigner: false, isWritable: false },
                { pubkey: owner, isSigner: true, isWritable: false }, { pubkey: owner, isSigner: true, isWritable: true },
                { pubkey: owner, isSigner: true, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
                { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }] });
            const meData = Buffer.concat([Buffer.from([17, 1]), Buffer.alloc(8)]);
            const createMe = new TransactionInstruction({ programId: c.TOKEN_METADATA_ID, data: meData, keys: [
                { pubkey: edition, isSigner: false, isWritable: true }, { pubkey: mint.publicKey, isSigner: false, isWritable: true },
                { pubkey: owner, isSigner: true, isWritable: false }, { pubkey: owner, isSigner: true, isWritable: false },
                { pubkey: owner, isSigner: true, isWritable: true }, { pubkey: metadata, isSigner: false, isWritable: true },
                { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
                { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }] });
            const sig = await send([
                SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: mint.publicKey, space: MINT_SIZE, lamports: await getMinimumBalanceForRentExemptMint(conn), programId: TOKEN_PROGRAM_ID }),
                createInitializeMint2Instruction(mint.publicKey, 0, owner, owner),
                createAssociatedTokenAccountIdempotentInstruction(owner, holder, owner, mint.publicKey),
                createMintToInstruction(mint.publicKey, holder, owner, 1n),
                createMd, createMe,
            ], k.owner, mint);
            console.log('collection', explorer(sig));
            mintAddr = mint.publicKey.toBase58();
            save({ collectionMint: mintAddr });
        }
        const authority = c.mintAuthorityPda();
        const record = c.collectionRecordPda(mintAddr, authority);
        if (await conn.getAccountInfo(record)) return console.log('collection authority record exists', record.toBase58());
        const approve = new TransactionInstruction({ programId: c.TOKEN_METADATA_ID, data: Buffer.from([23]), keys: [
            { pubkey: record, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false },
            { pubkey: owner, isSigner: true, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: true },
            { pubkey: c.metadataPda(mintAddr), isSigner: false, isWritable: false }, { pubkey: new PublicKey(mintAddr), isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }] });
        console.log('approve collection authority', explorer(await send([approve], k.owner)));
        console.log(save({ collectionAuthorityRecord: record.toBase58() }));
    },

    // First deploy. The program keypair is passed by path to the Solana CLI and never read here.
    async deploy(programKeypairPath) {
        if (!programKeypairPath) throw new Error('usage: deploy <program-keypair-path>');
        const so = join(ROOT, 'target', 'deploy', 'rod_pack_minter.so');
        const adminPath = join(KEYS, 'admin.json');
        // The Solana CLI rejects key paths that contain spaces ("unrecognized signer source"), so run it from the key's
        // folder and pass the bare file name.
        execFileSync(SOLANA, ['program', 'deploy', so, '--program-id', basename(programKeypairPath), '--upgrade-authority', adminPath,
            '--keypair', adminPath, '--url', RPC, '--with-compute-unit-price', '10000', '--max-sign-attempts', '30'], { stdio: 'inherit', cwd: dirname(programKeypairPath) });
        save({ deployedAt: new Date().toISOString() });
    },

    // Upgrade the deployed program to target/deploy/rod_pack_minter.so (signed by the devnet admin = upgrade authority).
    async upgrade() {
        const so = join(ROOT, 'target', 'deploy', 'rod_pack_minter.so');
        const adminPath = join(KEYS, 'admin.json');
        execFileSync(SOLANA, ['program', 'deploy', so, '--program-id', c.PROGRAM_ID.toBase58(), '--upgrade-authority', adminPath,
            '--keypair', adminPath, '--url', RPC, '--with-compute-unit-price', '10000', '--max-sign-attempts', '30'], { stdio: 'inherit' });
        save({ upgradedAt: new Date().toISOString() });
    },

    // One-off after the two-step upgrade: extend the v1 config, create the vault, register it.
    async migrate() {
        const k = K(); const s = state();
        let cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        if (cfg.v1) {
            const i = c.ix('migrate_config', { open_fee_lamports: FEES.open, retry_fee_lamports: FEES.retry, paid_retries: FEES.paidRetries, refund_after_secs: FEES.refundAfterSecs },
                { admin: k.admin.publicKey, config: c.configPda(), system_program: SystemProgram.programId });
            console.log('migrate_config', explorer(await send([i], k.admin)));
        }
        const vault = c.vaultPda(s.bootyMint);
        if (!(await conn.getAccountInfo(vault))) {
            const i = c.ix('init_vault', {}, { admin: k.admin.publicKey, config: c.configPda(), booty_mint: s.bootyMint, vault, token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
            console.log('init_vault', explorer(await send([i], k.admin)));
        }
        cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        if (!cfg.vault.equals(vault)) {
            const i = c.ix('set_payment', {}, { admin: k.admin.publicKey, config: c.configPda(), booty_mint: s.bootyMint, booty_destination: s.bootyDestination, vault, lust_config: c.lustConfigPda() });
            console.log('set_payment', explorer(await send([i], k.admin)));
        }
        save({ vault: vault.toBase58() });
        await commands.status();
    },

    // Apply FEES to an existing config (devnet was migrated before the retry pool existed).
    async fees() {
        const k = K();
        const i = c.ix('set_fees', { open_fee_lamports: FEES.open, retry_fee_lamports: FEES.retry, paid_retries: FEES.paidRetries, refund_after_secs: FEES.refundAfterSecs },
            { admin: k.admin.publicKey, config: c.configPda() });
        console.log('set_fees', explorer(await send([i], k.admin)));
    },

    async init() {
        const k = K(); const s = state();
        if (await conn.getAccountInfo(c.configPda())) return console.log('already initialised');
        const params = { approver: k.approver.publicKey, tree_funder: k.funder.publicKey, tree_max_depth: TREE.depth, tree_max_buffer: TREE.buffer, tree_canopy_depth: TREE.canopy,
            open_fee_lamports: FEES.open, retry_fee_lamports: FEES.retry, paid_retries: FEES.paidRetries, refund_after_secs: FEES.refundAfterSecs };
        const i = c.ix('initialize', { params }, {
            admin: k.admin.publicKey, config: c.configPda(), mint_authority: c.mintAuthorityPda(), program: c.PROGRAM_ID, program_data: c.programDataPda(),
            booty_mint: s.bootyMint, booty_destination: s.bootyDestination, vault: c.vaultPda(s.bootyMint), token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
        console.log('initialize', explorer(await send([i], k.admin)));
        console.log(save({ config: c.configPda().toBase58(), mintAuthority: c.mintAuthorityPda().toBase58(), vault: c.vaultPda(s.bootyMint).toBase58() }));
    },

    // First Crush from the card list: rarity Common 0, Rare 1, Epic 2; URI prefix shared, suffix per card.
    async expansion() {
        const k = K(); const s = state();
        let id = fcId();
        const existing = await conn.getAccountInfo(c.cardsPda(id));
        const existingExp = await conn.getAccountInfo(c.expansionPda(id));
        if ((existing && isLegacyTable(existing.data)) || (existingExp && existingExp.data.length !== c.EXPANSION_LEN)) {
            // Devnet only: expansion `id` has an older layout (card table or prices). Pause it and start First Crush again
            // under the next expansion id in the current format, as mainnet will from the start.
            const e = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
            if (!e.paused) {
                const i = c.ix('set_expansion_paused', { expansion_id: id, paused: true }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id) });
                // An expansion whose layout predates the program cannot even be read by it (so it cannot be sold either);
                // then there is nothing to pause.
                try { console.log(`pause legacy expansion ${id}`, explorer(await send([i], k.admin))); }
                catch { console.log(`legacy expansion ${id} cannot be read by the current program (not for sale); skipped`); }
            }
            id = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data).nextExpansionId;
            console.log('First Crush moves to expansion', id);
        }
        const list = JSON.parse(readFileSync(CARD_LIST, 'utf8'));
        const RARITY = { Common: 0, Rare: 1, Epic: 2 };
        const prefix = 'https://f005.backblazeb2.com/file/cryptoidolz/cards/metadata/';
        const cards = list.map((e) => {
            if (!e.JsonURL.startsWith(prefix)) throw new Error('unexpected URI ' + e.JsonURL);
            if (!(e.Card.Rarity in RARITY)) throw new Error('unexpected rarity ' + e.Card.Rarity);
            return { rarity: RARITY[e.Card.Rarity], name: e.Card.Name, uri_suffix: e.JsonURL.slice(prefix.length) };
        });
        if (!(await conn.getAccountInfo(c.expansionPda(id)))) {
            const params = { name: 'First Crush', collection_mint: s.collectionMint, creator: ROYALTY_CREATOR, royalty_bps: 690, symbol: '', uri_prefix: prefix,
                pack_size: 6, weights_regular: [70, 25, 5, 0], weights_guaranteed: [0, 25, 5, 0], sale_start: 0, sale_end: 0 };
            const i = c.ix('add_expansion', { params, price_booty: FC_PRICE.booty, price_lust: FC_PRICE.lust }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            console.log('add_expansion', explorer(await send([i], k.admin)));
        }
        const table = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        let first = cards.findIndex((x, i) => !table.cards[i] || table.cards[i].name !== x.name || table.cards[i].uriSuffix !== x.uri_suffix || table.cards[i].rarity !== x.rarity);
        if (first < 0) first = cards.length;
        first = Math.min(first, table.count);
        for (let start = first; start < cards.length; start += 8) {
            const chunk = cards.slice(start, start + 8);
            const i = c.ix('upsert_cards', { expansion_id: id, start_index: start, cards: chunk }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            console.log(`upsert_cards ${start}-${start + chunk.length - 1}`, explorer(await send([i], k.admin)));
        }
        const after = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        const same = after.cards.length === cards.length && after.cards.every((x, i) => x.name === cards[i].name && x.uriSuffix === cards[i].uri_suffix && x.rarity === cards[i].rarity);
        console.log(`card table: ${after.cards.length} cards, matches the card list: ${same}`);
        const e = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
        if (e.paused) {
            const i = c.ix('set_expansion_paused', { expansion_id: id, paused: false }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id) });
            console.log('unpause expansion', explorer(await send([i], k.admin)));
        }
        save({ legacyExpansions: id === 1 ? undefined : [1], expansions: { ...state().expansions, first_crush: { id, expansion: c.expansionPda(id).toBase58(), cardTable: c.cardsPda(id).toBase58() } } });
    },

    // A further expansion from its card list (same format as First Crush's CardListStructureInfo.json), added PAUSED
    // and left paused: unpause it with `pause-expansion <key> false` only on James's go. Re-running continues an
    // interrupted run (the expansion is found again by its name) and appends only the cards still missing.
    //   node scripts/devnet.mjs add-expansion angels_demons "Angels & Demons" "<card list path>" [--dry-run]
    async 'add-expansion'(stateKey, name, cardListPath, flag) {
        if (!stateKey || !name || !cardListPath) throw new Error('usage: add-expansion <stateKey> <name> <card list path> [--dry-run]');
        const dry = flag === '--dry-run';
        const k = K(); const s = state();
        const cards = cardsFromList(cardListPath, name);
        const params = { name, collection_mint: s.collectionMint, creator: ROYALTY_CREATOR, royalty_bps: 690, symbol: '', uri_prefix: CARD_URI_PREFIX,
            pack_size: 6, weights_regular: [70, 25, 5, 0], weights_guaranteed: [0, 25, 5, 0], sale_start: 0, sale_end: 0 };
        const counts = [0, 1, 2].map((r) => cards.filter((x) => x.rarity === r).length);
        console.log(`${name}: ${cards.length} cards (Common ${counts[0]}, Rare ${counts[1]}, Epic ${counts[2]}), all checked`);
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        // An earlier run may have created it before saving the state: look it up by name.
        let id = s.expansions?.[stateKey]?.id;
        for (let i = 1; !id && i < cfg.nextExpansionId; i++) {
            const info = await conn.getAccountInfo(c.expansionPda(i));
            if (info && info.data.length === c.EXPANSION_LEN && c.decodeExpansion(info.data).name === name) id = i;
        }
        if (!id) {
            id = cfg.nextExpansionId;
            const i = c.ix('add_expansion', { params, price_booty: FC_PRICE.booty, price_lust: FC_PRICE.lust }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            if (dry) {
                const tx = new Transaction().add(i); tx.feePayer = k.admin.publicKey;
                const sim = await conn.simulateTransaction(tx, [k.admin]);
                console.log(`dry run: add_expansion as id ${id}:`, sim.value.err ? JSON.stringify(sim.value.err) : 'ok', (sim.value.logs || []).filter((l) => /Error|failed/i.test(l)).join('\n'));
                return;
            }
            console.log(`add_expansion ${id} (paused)`, explorer(await send([i], k.admin)));
        } else if (dry) return console.log(`dry run: ${name} already exists as expansion ${id}`);
        save({ expansions: { ...state().expansions, [stateKey]: { id, expansion: c.expansionPda(id).toBase58(), cardTable: c.cardsPda(id).toBase58() } } });
        const table = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        for (let i = 0; i < table.count; i++) {
            const a = table.cards[i], b = cards[i];
            if (!b || a.name !== b.name || a.uriSuffix !== b.uri_suffix || a.rarity !== b.rarity) throw new Error(`card ${i} on chain differs from the list; stopping (cards cannot be re-rarified or removed)`);
        }
        for (let start = table.count; start < cards.length; start += 8) {
            const chunk = cards.slice(start, start + 8);
            const i = c.ix('upsert_cards', { expansion_id: id, start_index: start, cards: chunk }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            console.log(`upsert_cards ${start}-${start + chunk.length - 1}`, explorer(await send([i], k.admin)));
            await new Promise((r) => setTimeout(r, 2500)); // the public devnet RPC rate-limits (429)
        }
        await commands['verify-expansion'](stateKey, cardListPath);
    },

    // Reads an expansion and its card table back and compares them with the card list and the expected settings.
    async 'verify-expansion'(stateKey, cardListPath) {
        const s = state(); const id = s.expansions?.[stateKey]?.id;
        if (!id) throw new Error(`no expansion ${stateKey} in ${STATE}`);
        const e = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
        const cards = cardsFromList(cardListPath, e.name);
        const t = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        const diffs = [];
        const want = { id, collectionMint: s.collectionMint, creator: ROYALTY_CREATOR, royaltyBps: 690, symbol: '', uriPrefix: CARD_URI_PREFIX, packSize: 6,
            weightsRegular: '70,25,5,0', weightsGuaranteed: '0,25,5,0', priceBooty: FC_PRICE.booty, priceLust: FC_PRICE.lust, discountPercent: 0, saleStart: 0, saleEnd: 0 };
        const got = { id: e.id, collectionMint: e.collectionMint.toBase58(), creator: e.creator.toBase58(), royaltyBps: e.royaltyBps, symbol: e.symbol, uriPrefix: e.uriPrefix, packSize: e.packSize,
            weightsRegular: e.weightsRegular.join(','), weightsGuaranteed: e.weightsGuaranteed.join(','), priceBooty: e.priceBooty, priceLust: e.priceLust, discountPercent: e.discountPercent,
            saleStart: e.saleStart, saleEnd: e.saleEnd };
        for (const f of Object.keys(want)) if (String(want[f]) !== String(got[f])) diffs.push(`${f}: ${got[f]} (expected ${want[f]})`);
        if (t.expansionId !== id) diffs.push(`card table expansion id ${t.expansionId}`);
        if (t.count !== cards.length || t.cards.length !== cards.length) diffs.push(`card count ${t.count} (expected ${cards.length})`);
        cards.forEach((x, i) => { const y = t.cards[i]; if (!y || y.name !== x.name || y.uriSuffix !== x.uri_suffix || y.rarity !== x.rarity) diffs.push(`card ${i}: ${JSON.stringify(y)} (expected ${JSON.stringify(x)})`); });
        console.log(`expansion ${id} "${e.name}": paused ${e.paused}, ${t.count} cards, packs sold ${e.packsSold}, cards minted ${e.cardsMinted}`);
        console.log(diffs.length ? `MISMATCHES (${diffs.length}):\n` + diffs.slice(0, 40).join('\n') : 'matches the card list and the expected settings');
        if (diffs.length) process.exitCode = 1;
    },

    // Gifts: the backend key that co-signs and pays gift claims (pass its public address, never a key file), or "off".
    async 'gift-authority'(address) {
        if (!address) throw new Error('usage: gift-authority <address>|off');
        const k = K();
        const target = address === 'off' ? new PublicKey('11111111111111111111111111111111') : new PublicKey(address);
        const i = c.ix('set_gift_authority', { gift_authority: target }, { admin: k.admin.publicKey, config: c.configPda() });
        console.log('set_gift_authority', target.toBase58(), explorer(await send([i], k.admin)));
        save({ giftAuthority: address === 'off' ? null : target.toBase58() });
    },

    async 'pause-expansion'(stateKey, paused = 'true') {
        const k = K(); const id = state().expansions?.[stateKey]?.id;
        if (!id) throw new Error(`no expansion ${stateKey}`);
        const i = c.ix('set_expansion_paused', { expansion_id: id, paused: paused !== 'false' }, { admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id) });
        console.log(`set_expansion_paused ${id} ${paused !== 'false'}`, explorer(await send([i], k.admin)));
    },

    async tree(who = 'funder') {
        const k = K();
        const signer = who === 'admin' ? k.admin : k.funder;
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        const tree = Keypair.generate();
        const size = c.merkleTreeSize(cfg.treeMaxDepth, cfg.treeMaxBuffer, cfg.treeCanopyDepth);
        const lamports = await conn.getMinimumBalanceForRentExemption(size);
        const alloc = SystemProgram.createAccount({ fromPubkey: signer.publicKey, newAccountPubkey: tree.publicKey, space: size, lamports, programId: c.COMPRESSION_ID });
        const i = c.ix('create_tree', {}, { authority: signer.publicKey, config: c.configPda(), merkle_tree: tree.publicKey, tree_config: c.treeConfigPda(tree.publicKey),
            mint_authority: c.mintAuthorityPda(), system_program: SystemProgram.programId, ...c.eventAccounts() });
        console.log(`create_tree (${size} bytes, ${lamports / LAMPORTS_PER_SOL} SOL)`, explorer(await send([alloc, i], signer, tree)));
        const trees = state().trees ?? [];
        save({ trees: [...trees, tree.publicKey.toBase58()] });
        await commands.status();
    },

    async unpause() {
        const k = K();
        const i = c.ix('set_paused', { paused: false }, { admin: k.admin.publicKey, config: c.configPda() });
        console.log('unpause', explorer(await send([i], k.admin)));
    },

    // Step 1: buy_pack as the test player, co-signed by the approver (wallet signs first, approver second).
    async 'buy-only'(currencyName = 'booty') {
        const k = K(); const s = state();
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        const id = fcId();
        const cur = c.CURRENCY[currencyName];
        if (cur === undefined) throw new Error('currency: booty | lust');
        const pay = await currencyAccounts(cur, cfg);
        const maxPrice = (cur === c.CURRENCY.lust ? FC_PRICE.lust * LUST : FC_PRICE.booty * BOOTY);
        const orderId = Buffer.alloc(16); Buffer.from('dev-' + Date.now().toString(36)).copy(orderId);
        const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
            c.ix('buy_pack', { expansion_id: id, order_id: [...orderId], currency: cur, max_price: maxPrice }, {
                player: k.player.publicKey, approver: k.approver.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id),
                pending_pack: c.pendingPda(k.player.publicKey, orderId), player_token: pay.player, vault: pay.vault, payment_mint: pay.mint,
                lust_config: pay.lustConfig, token_program: TOKEN_PROGRAM_ID, active_tree_config: c.treeConfigPda(cfg.activeTree),
                standby_tree_config: c.treeConfigPda(cfg.standbyTree.equals(PublicKey.default) ? cfg.activeTree : cfg.standbyTree),
                system_program: SystemProgram.programId, ...c.eventAccounts() })];
        const lut = await ensureLookupTable(k.admin, ixs, [k.player.publicKey, k.approver.publicKey, pay.player, c.pendingPda(k.player.publicKey, orderId)]);
        const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
        const tx = new VersionedTransaction(new TransactionMessage({ payerKey: k.player.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message([lut]));
        tx.sign([k.player]);
        tx.sign([k.approver]);
        const sig = await conn.sendTransaction(tx, { maxRetries: 5 });
        await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
        const tr = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
        console.log(`buy_pack (${tx.serialize().length} bytes, ${tr.meta.computeUnitsConsumed} CU, slot ${tr.slot})`, explorer(sig));
        console.log('order', orderId.toString('hex'));
        return orderId;
    },

    // Step 2: open_pack, sent by the opener key (the backend's role); anyone could send it.
    async open(orderHex) {
        const k = K(); const s = state();
        const orderId = Buffer.from(orderHex, 'hex');
        const pendingKey = c.pendingPda(k.player.publicKey, orderId);
        const info = await conn.getAccountInfo(pendingKey);
        if (!info) throw new Error('no pending pack ' + pendingKey.toBase58());
        const pending = c.decodePendingPack(info.data);
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        const exp = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(pending.expansionId))).data);
        const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 })];
        let tree = cfg.activeTree;
        const tc = c.treeConfigInfo((await conn.getAccountInfo(c.treeConfigPda(tree))).data);
        if (tc.capacity - tc.numMinted < 10n && !cfg.standbyTree.equals(PublicKey.default)) {
            ixs.push(c.ix('rotate_tree', {}, { config: c.configPda(), active_tree_config: c.treeConfigPda(tree), ...c.eventAccounts() }));
            tree = cfg.standbyTree;
        }
        const pay = await currencyAccounts(pending.currency, cfg);
        const openIx = c.ix('open_pack', {}, {
            opener: k.opener.publicKey, config: c.configPda(), pending_pack: pendingKey, player: pending.player,
            expansion: c.expansionPda(pending.expansionId), card_table: c.cardsPda(pending.expansionId), vault: pay.vault,
            payment_mint: pay.mint, lust_config: pay.lustConfig, token_program: TOKEN_PROGRAM_ID,
            slot_hashes: SLOT_HASHES, ...c.mintAccounts(tree, exp.collectionMint), ...c.eventAccounts() });
        for (const d of pay.payout) openIx.keys.push({ pubkey: new PublicKey(d), isSigner: false, isWritable: true });
        // Only the $LUST burn needs the mint writable; a $BOOTY open leaves the mint read-only.
        if (pending.currency === c.CURRENCY.lust) for (const m of openIx.keys) if (m.pubkey.equals(pay.mint)) m.isWritable = true;
        ixs.push(openIx);
        const lut = await ensureLookupTable(k.admin, ixs, [k.opener.publicKey, pending.player, pendingKey]);
        const before = await conn.getBalance(k.opener.publicKey);
        const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
        const tx = new VersionedTransaction(new TransactionMessage({ payerKey: k.opener.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message([lut]));
        tx.sign([k.opener]);
        const sig = await conn.sendTransaction(tx, { maxRetries: 5 });
        await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
        console.log(`open_pack (${tx.serialize().length} bytes)`, explorer(sig));
        console.log('opener net lamports:', (await conn.getBalance(k.opener.publicKey)) - before);
        await showPack(sig, exp);
    },

    // After an outage: a pack whose purchase slot hash expired unsealed gets a new purchase slot, then opens normally.
    async redraw(orderHex) {
        const k = K();
        const pendingKey = c.pendingPda(k.player.publicKey, Buffer.from(orderHex, 'hex'));
        // Only the backend approver (or the admin) may redraw.
        const i = c.ix('redraw_pack', {}, { caller: k.approver.publicKey, config: c.configPda(), pending_pack: pendingKey, slot_hashes: SLOT_HASHES, ...c.eventAccounts() });
        console.log('redraw_pack', explorer(await send([i], k.approver)));
        await new Promise((r) => setTimeout(r, 2000));
        await commands.open(orderHex);
    },

    // Both steps, the way the backend will run them: buy, wait for the purchase slot to complete, open.
    async buy(currencyName = 'booty') {
        const k = K();
        const before = await conn.getBalance(k.player.publicKey);
        const order = await commands['buy-only'](currencyName);
        await new Promise((r) => setTimeout(r, 2000));
        await commands.open(order.toString('hex'));
        console.log('player net lamports for the pack:', (await conn.getBalance(k.player.publicKey)) - before);
    },

    async seal(orderHex) {
        const k = K();
        const pendingKey = c.pendingPda(k.player.publicKey, Buffer.from(orderHex, 'hex'));
        const i = c.ix('seal_pack', {}, { sealer: k.opener.publicKey, pending_pack: pendingKey, slot_hashes: SLOT_HASHES, ...c.eventAccounts() });
        console.log('seal_pack', explorer(await send([i], k.opener)));
    },

    async refund(orderHex) {
        const k = K(); const s = state();
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        const pendingKey = c.pendingPda(k.player.publicKey, Buffer.from(orderHex, 'hex'));
        const pending = c.decodePendingPack((await conn.getAccountInfo(pendingKey)).data);
        const pay = await currencyAccounts(pending.currency, cfg);
        const i = c.ix('refund_pack', {}, { admin: k.admin.publicKey, player: k.player.publicKey, config: c.configPda(), pending_pack: pendingKey, vault: pay.vault,
            player_token: pay.player, payment_mint: pay.mint, lust_config: pay.lustConfig, token_program: TOKEN_PROGRAM_ID, ...c.eventAccounts() });
        console.log('refund_pack (admin)', explorer(await send([i], k.admin)));
    },

    async 'admin-mint'(cardId, count = '1', recipient) {
        const k = K();
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        const id = fcId();
        const exp = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
        const i = c.ix('admin_mint', { expansion_id: id, card_id: Number(cardId), count: Number(count) }, {
            admin: k.admin.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id),
            recipient: recipient || k.player.publicKey, ...c.mintAccounts(cfg.activeTree, exp.collectionMint), ...c.eventAccounts() });
        const sig = await send([ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 + 90_000 * Number(count) }), i], k.admin);
        console.log('admin_mint', explorer(sig));
    },

    // Moves payments to another pair of test mints (the game backend's devnet $BOOTY / $LUST, so the backend's test-token faucet
    // pays for packs): a vault per mint, $BOOTY to the shop wallet's token account, $LUST split to the four wallets' token
    // accounts (10 / 10 / 45 / 25, 10% burned). Only while no pack is pending. Every token account must already exist.
    async payments(bootyMint, lustMint, shopWallet, team, giveaway, stake, absorption) {
        if (!absorption) throw new Error('usage: payments <bootyMint> <lustMint> <shopWallet> <team> <giveaway> <stake> <absorption>');
        const k = K(); const s = state();
        const cfg = c.decodeConfig((await conn.getAccountInfo(c.configPda())).data);
        if (cfg.pendingPacks > 0n) throw new Error(cfg.pendingPacks + ' pack(s) pending: open or refund them first');
        const ataOf = (owner, mint) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner));
        const shop = ataOf(shopWallet, bootyMint);
        const dests = [team, giveaway, stake, absorption].map((o) => ataOf(o, lustMint));
        for (const a of [shop, ...dests]) if (!(await conn.getAccountInfo(a))) throw new Error('token account ' + a.toBase58() + ' does not exist');
        for (const mint of [bootyMint, lustMint]) {
            const vault = c.vaultPda(mint);
            if (await conn.getAccountInfo(vault)) continue;
            const i = c.ix('init_vault', {}, { admin: k.admin.publicKey, config: c.configPda(), booty_mint: mint, vault, token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
            console.log('init_vault ' + mint, explorer(await send([i], k.admin)));
        }
        const pay = c.ix('set_payment', {}, { admin: k.admin.publicKey, config: c.configPda(), booty_mint: bootyMint, booty_destination: shop, vault: c.vaultPda(bootyMint), lust_config: c.lustConfigPda() });
        console.log('set_payment', explorer(await send([pay], k.admin)));
        const lust = c.ix('set_lust_payment', { split_bps: LUST_SPLIT }, { admin: k.admin.publicKey, config: c.configPda(), lust_config: c.lustConfigPda(),
            lust_mint: lustMint, vault: c.vaultPda(lustMint), team: dests[0], giveaway: dests[1], stake: dests[2], absorption: dests[3], system_program: SystemProgram.programId });
        console.log('set_lust_payment', explorer(await send([lust], k.admin)));
        const previous = [...(s.previousPaymentMints || []), { bootyMint: s.bootyMint, lustMint: s.lustMint, until: new Date().toISOString() }];
        save({ bootyMint, bootyDestination: shop.toBase58(), vault: c.vaultPda(bootyMint).toBase58(), lustMint, lustVault: c.vaultPda(lustMint).toBase58(),
            lustDestinations: dests.map((d) => d.toBase58()), playerBooty: ataOf(k.player.publicKey, bootyMint).toBase58(), playerLust: ataOf(k.player.publicKey, lustMint).toBase58(),
            previousPaymentMints: previous, paymentsSwitchedAt: new Date().toISOString() });
        await commands.status();
    },

    async status() {
        const info = await conn.getAccountInfo(c.configPda());
        if (!info) return console.log('not initialised');
        const cfg = c.decodeConfig(info.data);
        console.log({ admin: cfg.admin.toBase58(), approver: cfg.approver.toBase58(), treeFunder: cfg.treeFunder.toBase58(), paused: cfg.paused,
            activeTree: cfg.activeTree.toBase58(), standbyTree: cfg.standbyTree.toBase58(), treesCreated: cfg.treesCreated, packsSold: cfg.packsSold.toString(), cardsMinted: cfg.cardsMinted.toString(),
            vault: cfg.vault?.toBase58(), openFee: cfg.openFee?.toString(), retryFee: cfg.retryFee?.toString(), paidRetries: cfg.paidRetries, reservedLeaves: cfg.reservedLeaves?.toString(), refundAfterSecs: cfg.refundAfterSecs?.toString(), pendingPacks: cfg.pendingPacks?.toString(), packsRefunded: cfg.packsRefunded?.toString() });
        for (const t of [cfg.activeTree, cfg.standbyTree]) {
            if (t.equals(PublicKey.default)) continue;
            const tc = c.treeConfigInfo((await conn.getAccountInfo(c.treeConfigPda(t))).data);
            console.log(`tree ${t.toBase58()}: ${tc.numMinted}/${tc.capacity} minted, creator=delegate=mint authority: ${tc.creator.equals(c.mintAuthorityPda()) && tc.delegate.equals(c.mintAuthorityPda())}`);
        }
    },
};

async function ensureLookupTable(authority, ixs, exclude) {
    const addresses = [];
    for (const i of ixs) for (const a of [i.programId, ...i.keys.map((m) => m.pubkey)]) {
        if (!exclude.some((e) => e.equals(a)) && !addresses.some((x) => x.equals(a))) addresses.push(a);
    }
    let s = state();
    if (s.lookupTable) {
        const lut = (await conn.getAddressLookupTable(new PublicKey(s.lookupTable))).value;
        const missing = addresses.filter((a) => !lut.state.addresses.some((x) => x.equals(a)));
        if (!missing.length) return lut;
        const ext = AddressLookupTableProgram.extendLookupTable({ lookupTable: lut.key, authority: authority.publicKey, payer: authority.publicKey, addresses: missing });
        console.log('extend lookup table', explorer(await send([ext], authority)));
    } else {
        // An older slot: the public RPC can return a slot the executing node has not seen yet (is not a recent slot).
        const slot = (await conn.getSlot('finalized')) - 50;
        const [create, lutKey] = AddressLookupTableProgram.createLookupTable({ authority: authority.publicKey, payer: authority.publicKey, recentSlot: slot });
        const ext = AddressLookupTableProgram.extendLookupTable({ lookupTable: lutKey, authority: authority.publicKey, payer: authority.publicKey, addresses });
        console.log('create lookup table', explorer(await send([create, ext], authority)));
        save({ lookupTable: lutKey.toBase58() });
    }
    await new Promise((r) => setTimeout(r, 1500)); // a table is usable one slot after its last extension
    return (await conn.getAddressLookupTable(new PublicKey(state().lookupTable))).value;
}

async function showPack(sig, exp) {
    const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    const table = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(fcId()))).data);
    console.log('compute units', tx.meta.computeUnitsConsumed);
    for (const ev of c.decodeEvents(tx)) {
        if (ev.name !== 'PackMinted') continue;
        const p = c.decodePackMinted(ev.data);
        const R = ['Common', 'Rare', 'Epic', 'Legendary'];
        console.log(`pack: tree ${p.tree.toBase58()}, leaves ${p.firstLeafIndex}..${p.firstLeafIndex + BigInt(p.cardIds.length) - 1n}, price ${p.price / BOOTY} ${p.currency === 1 ? 'LUST' : 'BOOTY'}`);
        p.cardIds.forEach((id, i) => {
            const card = table.cards[id];
            console.log(`  ${i + 1}. #${id} ${card.name} (${R[card.rarity]})  asset ${c.assetId(p.tree, p.firstLeafIndex + BigInt(i)).toBase58()}`);
        });
    }
}

const [cmd, ...args] = process.argv.slice(2);
if (!commands[cmd]) { console.log('commands:', Object.keys(commands).join(', ')); process.exit(1); }
commands[cmd](...args).catch((e) => { console.error(e.logs ? e.logs.join('\n') : ''); console.error(e.message || e); process.exit(1); });
