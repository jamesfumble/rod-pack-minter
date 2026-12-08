// Mainnet set-up for rod_pack_minter, and its rehearsal on a local Surfpool forked from mainnet. Only the set-up steps live
// here (no test tokens, no faucet): the devnet test commands stay in devnet.mjs and can never reach mainnet.
//
//   RPM_NETWORK=mainnet (default) | surfnet   (surfnet = a local fork, see docs/mainnet.md "Rehearsal")
//   node scripts/mainnet.mjs check                         read-only: params, mints, token accounts, CARDZ authority, balances, costs
//   node scripts/mainnet.mjs deploy <program-keypair-path> first deploy; CiAdmm... becomes the upgrade authority
//   node scripts/mainnet.mjs init                          config (paused), $BOOTY vault, approver, tree funder, tree size, fees
//   node scripts/mainnet.mjs lust                          $LUST vault and split (10/10/45/25, 10% burned)
//   node scripts/mainnet.mjs collection-authority          approve the program's mint authority PDA on CARDZ... (signed by CiAdmm...)
//   node scripts/mainnet.mjs add-expansion <key>           an expansion from params (paused), its cards, then verify-expansion
//   node scripts/mainnet.mjs verify-expansion <key>
//   node scripts/mainnet.mjs tree                          one tree, paid by the admin (active first, then standby)
//   node scripts/mainnet.mjs lookup-table                  creates or extends the lookup table with every static account
//   node scripts/mainnet.mjs admin-mint <key> <cardId> <recipient>   one card (smoke test)
//   node scripts/mainnet.mjs status
//   Rehearsal only (RPM_NETWORK=surfnet): rehearsal-setup, rehearse-buy <key> [booty|lust]
//
// Keys: the admin key file is %USERPROFILE%\.config\rod-pack-minter\mainnet\admin.json (CiAdmm..., never printed,
// never committed). Rehearsal keys are generated in ...\rod-pack-minter\mainnet-rehearsal\. Every mainnet transaction
// is shown and must be confirmed by typing "yes" (or pass --yes). The RPC URL comes from MAINNET_RPC_URL and is never printed.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import {
    Connection, Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, TransactionInstruction, SYSVAR_RENT_PUBKEY,
    LAMPORTS_PER_SOL, TransactionMessage, VersionedTransaction, AddressLookupTableProgram,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import * as c from './lib/client.mjs';

const NETWORK = (process.env.RPM_NETWORK || 'mainnet').trim();
if (!['mainnet', 'surfnet'].includes(NETWORK)) throw new Error('RPM_NETWORK must be mainnet or surfnet');
const MAINNET = NETWORK === 'mainnet';
const RPC = MAINNET ? (process.env.MAINNET_RPC_URL || 'https://api.mainnet-beta.solana.com') : (process.env.SURFNET_RPC_URL || 'http://127.0.0.1:18999');
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STATE = join(ROOT, 'deployments', MAINNET ? 'mainnet.json' : 'mainnet-surfnet.json');
// In the rehearsal, empty token addresses are replaced by stand-ins made in the fork (rehearsal-setup keeps them in the state file).
const PARAMS = (() => {
    const p = JSON.parse(readFileSync(join(ROOT, 'deployments', 'mainnet.params.json'), 'utf8'));
    const o = !MAINNET && existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')).standIns : null;
    return o ? { ...p, ...o, lustWallets: { ...p.lustWallets, ...o.lustWallets } } : p;
})();
const KEYS = join(homedir(), '.config', 'rod-pack-minter', MAINNET ? 'mainnet' : 'mainnet-rehearsal');
const SOLANA = process.env.SOLANA_BIN || join(homedir(), '.local', 'share', 'solana', 'install', 'active_release', 'bin', process.platform === 'win32' ? 'solana.exe' : 'solana');
const SO = join(ROOT, 'target', 'deploy', 'rod_pack_minter.so');
const SLOT_HASHES = new PublicKey('SysvarS1otHashes111111111111111111111111111');
const COMPUTE_BUDGET = new PublicKey('ComputeBudget111111111111111111111111111111');
const DEFAULT_KEY = new PublicKey('11111111111111111111111111111111');
const PRIORITY = BigInt(process.env.RPM_PRIORITY_MICROLAMPORTS || 100_000); // per CU, for set-up transactions
let autoYes = process.argv.includes('--yes'); // set for the rest of a run once a batch (a card list) was confirmed as a whole
const TOKEN = 1_000_000_000n; // $BOOTY and $LUST: 9 decimals (checked by `check`)

const conn = new Connection(RPC, 'confirmed');
const readKey = (name) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEYS, name + '.json'), 'utf8'))));
const admin = () => {
    const k = readKey('admin');
    if (MAINNET && k.publicKey.toBase58() !== PARAMS.admin) throw new Error('admin.json is not ' + PARAMS.admin);
    return k;
};
const pk = (a) => new PublicKey(a);
const state = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {});
const save = (patch) => {
    const s = { ...state(), ...patch, network: NETWORK, programId: c.PROGRAM_ID.toBase58() };
    writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n');
    return s;
};
const sol = (lamports) => (Number(lamports) / LAMPORTS_PER_SOL).toFixed(4);
const explorer = (sig) => MAINNET ? `https://explorer.solana.com/tx/${sig}` : sig;
const fail = (m) => { throw new Error(m); };

// The roles that differ between mainnet and the rehearsal: in the rehearsal every key is a local test key.
function roles() {
    if (MAINNET) return { approver: pk(PARAMS.approver), treeFunder: pk(PARAMS.treeFunder), giftAuthority: PARAMS.giftAuthority ? pk(PARAMS.giftAuthority) : null };
    return { approver: readKey('approver').publicKey, treeFunder: readKey('tree-funder').publicKey, giftAuthority: null };
}
const collectionMint = () => pk(state().collectionMint || PARAMS.collectionMint);
const ata = (owner, mint) => getAssociatedTokenAddressSync(pk(mint), pk(owner), true);
const bootyDestination = () => ata(PARAMS.shopWallet, PARAMS.bootyMint);
const lustDestinations = () => ['team', 'giveaway', 'stake', 'absorption'].map((n) => ata(PARAMS.lustWallets[n], PARAMS.lustMint));
const expansionParams = (key) => PARAMS.expansions.find((e) => e.key === key) || fail(`no expansion "${key}" in mainnet.params.json`);

async function guardNetwork() {
    const genesis = await conn.getGenesisHash();
    if (MAINNET && genesis !== MAINNET_GENESIS) fail('MAINNET_RPC_URL is not a mainnet endpoint');
    if (!MAINNET) {
        const host = new URL(RPC).hostname;
        if (!['127.0.0.1', 'localhost'].includes(host)) fail('the rehearsal only runs against a local Surfpool (127.0.0.1)');
    }
}

async function confirm(what) {
    if (!MAINNET) return;
    console.log(`\nMAINNET: ${what}`);
    if (autoYes) return;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Type "yes" to send: ')).trim();
    rl.close();
    if (answer !== 'yes') fail('not sent');
}

/** Sends one transaction (priority fee and compute limit included), waits for "confirmed" and returns the signature. */
async function send(what, ixs, payer, extraSigners = [], units = 200_000, luts = []) {
    await confirm(what);
    const all = [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY }), ...ixs];
    for (let attempt = 1; ; attempt++) {
        const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
        const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: all }).compileToV0Message(luts));
        tx.sign([payer, ...extraSigners]);
        const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: 'confirmed' });
        if (sim.value.err) { console.error((sim.value.logs || []).slice(-15).join('\n')); fail(`${what}: simulation failed ${JSON.stringify(sim.value.err)}`); }
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 });
        // Re-send until it lands or the blockhash expires (mainnet drops transactions under load).
        const deadline = Date.now() + 75_000;
        while (Date.now() < deadline) {
            const st = (await conn.getSignatureStatuses([sig])).value[0];
            if (st?.err) fail(`${what}: failed ${JSON.stringify(st.err)} (${sig})`);
            if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) { console.log(what, explorer(sig)); return sig; }
            if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) break;
            await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 2000));
        }
        if (attempt >= 3) fail(`${what}: did not land after 3 blockhashes (last ${sig})`);
        console.log(`${what}: not landed, retrying with a new blockhash`);
    }
}

const CARD_URI_PREFIX = 'https://f005.backblazeb2.com/file/cryptoidolz/cards/metadata/';
/** Card list -> upsert_cards entries in list order (card id = position), with the same checks as devnet.mjs. */
function cardsFromList(path, expansionName) {
    const list = JSON.parse(readFileSync(path, 'utf8'));
    const RARITY = { Common: 0, Rare: 1, Epic: 2 };
    const seen = new Set(), problems = [];
    const cards = list.map((e, i) => {
        const card = e.Card ?? {}; const at = `entry ${i} (#${card.Counter} ${card.Name})`;
        if (!(card.Rarity in RARITY)) problems.push(`${at}: rarity ${card.Rarity}`);
        if (!card.Name || Buffer.byteLength(card.Name) > 32 || card.Name !== card.Name.trim()) problems.push(`${at}: name`);
        if (card.Collection !== expansionName) problems.push(`${at}: collection ${card.Collection}`);
        const uri = String(e.JsonURL ?? '');
        const suffix = uri.slice(CARD_URI_PREFIX.length);
        if (!uri.startsWith(CARD_URI_PREFIX) || !suffix || Buffer.byteLength(suffix) > 72) problems.push(`${at}: URI ${uri}`);
        for (const k of ['uri:' + suffix, `name:${card.Name}|${card.Rarity}`]) { if (seen.has(k)) problems.push(`${at}: duplicate ${k}`); seen.add(k); }
        return { rarity: RARITY[card.Rarity], name: card.Name, uri_suffix: suffix };
    });
    if (!cards.length || cards.length > 400) problems.push(`${cards.length} cards (1-400 allowed)`);
    if (problems.length) fail('card list problems:\n' + problems.join('\n'));
    return cards;
}

async function config() {
    const info = await conn.getAccountInfo(c.configPda());
    return info ? c.decodeConfig(info.data) : null;
}

/** Plain SPL mint (82 bytes, Token program) with 9 decimals. */
async function checkMint(label, mint, out) {
    const info = await conn.getAccountInfo(pk(mint));
    if (!info) return out.push(`${label} ${mint}: does not exist`);
    if (!info.owner.equals(TOKEN_PROGRAM_ID)) out.push(`${label}: owner ${info.owner.toBase58()} is not the SPL Token program`);
    if (info.data.length !== 82) out.push(`${label}: ${info.data.length} bytes (only plain 82-byte mints are accepted)`);
    else {
        if (info.data[44] !== 9) out.push(`${label}: ${info.data[44]} decimals (expected 9)`);
        const freeze = info.data.readUInt32LE(46) === 1 ? new PublicKey(info.data.subarray(50, 82)).toBase58() : null;
        console.log(`  ${label} ${mint}: plain mint, ${info.data[44]} decimals, freeze authority ${freeze ?? 'none'}`);
    }
}

/** An existing, unfrozen token account of `mint`. */
async function checkTokenAccount(label, address, mint, out) {
    const info = await conn.getAccountInfo(address);
    if (!info) return out.push(`${label} token account ${address.toBase58()}: does not exist (create the owner's associated token account first)`);
    const a = unpackAccount(address, info, TOKEN_PROGRAM_ID);
    if (!a.mint.equals(pk(mint))) out.push(`${label}: wrong mint`);
    if (a.isFrozen) out.push(`${label}: frozen`);
    console.log(`  ${label} ${address.toBase58()} (owner ${a.owner.toBase58()}): ok`);
}

const commands = {
    // Read-only pre-flight. Prints what is ready and what is missing; changes nothing.
    async check() {
        await guardNetwork();
        const problems = [];
        const r = roles();
        console.log(`network ${NETWORK}, program ${c.PROGRAM_ID.toBase58()}`);
        for (const [n, v] of Object.entries({ admin: PARAMS.admin, approver: PARAMS.approver, treeFunder: PARAMS.treeFunder, giftAuthority: PARAMS.giftAuthority, bootyMint: PARAMS.bootyMint,
            shopWallet: PARAMS.shopWallet, lustMint: PARAMS.lustMint, ...PARAMS.lustWallets })) if (MAINNET && !v) problems.push(`params: ${n} is empty`);
        if (MAINNET) {
            const distinct = new Set([PARAMS.admin, PARAMS.approver, PARAMS.treeFunder, PARAMS.giftAuthority].filter(Boolean));
            if (distinct.size !== [PARAMS.admin, PARAMS.approver, PARAMS.treeFunder, PARAMS.giftAuthority].filter(Boolean).length) problems.push('admin, approver, tree funder and gift authority must all be different keys');
        }
        if (problems.length) { console.log(problems.join('\n')); process.exitCode = 1; return; }

        const program = await conn.getAccountInfo(c.PROGRAM_ID);
        console.log('program deployed:', !!program);
        if (existsSync(SO)) console.log(`  build ${SO}: ${readFileSync(SO).length} bytes, sha256 ${createHash('sha256').update(readFileSync(SO)).digest('hex')}`);
        const a = admin().publicKey;
        console.log(`admin ${a.toBase58()}: ${sol(await conn.getBalance(a))} SOL`);
        for (const [n, key] of Object.entries(r)) if (key) console.log(`${n} ${key.toBase58()}: ${sol(await conn.getBalance(key))} SOL`);

        await checkMint('$BOOTY', PARAMS.bootyMint, problems);
        await checkMint('$LUST', PARAMS.lustMint, problems);
        if (PARAMS.bootyMint === PARAMS.lustMint) problems.push('$BOOTY and $LUST must be different mints');
        await checkTokenAccount('$BOOTY shop', bootyDestination(), PARAMS.bootyMint, problems);
        const dests = lustDestinations();
        for (const [i, n] of ['team', 'giveaway', 'stake', 'absorption'].entries()) await checkTokenAccount(`$LUST ${n}`, dests[i], PARAMS.lustMint, problems);

        // CARDZ...: a Token Metadata collection NFT whose update authority must sign the collection-authority approval.
        const md = await conn.getAccountInfo(c.metadataPda(collectionMint()));
        if (!md) problems.push('collection metadata not found');
        else {
            const ua = new PublicKey(md.data.subarray(1, 33));
            console.log(`collection ${collectionMint().toBase58()}: update authority ${ua.toBase58()}`);
            if (!ua.equals(a)) problems.push(`the collection's update authority is not the admin key: approve-collection-authority would fail`);
        }
        if (!(await conn.getAccountInfo(c.editionPda(collectionMint())))) problems.push('collection master edition not found');
        const record = c.collectionRecordPda(collectionMint(), c.mintAuthorityPda());
        console.log('collection authority record:', (await conn.getAccountInfo(record)) ? 'exists' : 'not yet');

        for (const e of PARAMS.expansions) {
            const cards = cardsFromList(e.cardList, e.name);
            const n = [0, 1, 2].map((x) => cards.filter((y) => y.rarity === x).length);
            console.log(`expansion ${e.key} "${e.name}": ${cards.length} cards (C ${n[0]} / R ${n[1]} / E ${n[2]}), list price ${e.priceBooty} $BOOTY / ${e.priceLust} $LUST`);
        }

        // Cost of what is still missing (rent at the current rate, plus a margin for fees).
        const rent = (n) => conn.getMinimumBalanceForRentExemption(n);
        let need = 0;
        if (!program && existsSync(SO)) need += await rent(readFileSync(SO).length + 45) + await rent(36);
        const cfg = await config();
        if (!cfg) need += await rent(437) + await rent(165);
        if (!(await conn.getAccountInfo(c.lustConfigPda()))) need += await rent(209) + await rent(165);
        if (!(await conn.getAccountInfo(record))) need += await rent(35);
        for (const e of PARAMS.expansions) if (!state().expansions?.[e.key]) need += await rent(374) + await rent(c.CARD_HEADER_LEN + c.CARD_ENTRY_LEN * cardsFromList(e.cardList, e.name).length);
        const treeCount = 2 - (cfg ? [cfg.activeTree, cfg.standbyTree].filter((t) => !t.equals(PublicKey.default)).length : 0);
        need += treeCount * (await rent(c.merkleTreeSize(PARAMS.tree.depth, PARAMS.tree.buffer, PARAMS.tree.canopy)));
        if (!state().lookupTable) need += await rent(56 + 32 * 48);
        need += 0.05 * LAMPORTS_PER_SOL; // transaction and priority fees
        console.log(`\nstill to spend from the admin: about ${sol(need)} SOL (admin holds ${sol(await conn.getBalance(a))})`);
        if (problems.length) { console.log('\nPROBLEMS:\n- ' + problems.join('\n- ')); process.exitCode = 1; } else console.log('\nno problems found');
    },

    // First deploy. The program key file is passed by path to the Solana CLI and never read here; the admin (CiAdmm...)
    // pays and becomes the upgrade authority.
    async deploy(programKeypairPath) {
        if (!programKeypairPath) fail('usage: deploy <program-keypair-path>');
        await guardNetwork();
        if (await conn.getAccountInfo(c.PROGRAM_ID)) fail('the program is already deployed (upgrades: see docs/mainnet.md)');
        const id = execFileSync(join(dirname(SOLANA), process.platform === 'win32' ? 'solana-keygen.exe' : 'solana-keygen'), ['pubkey', basename(programKeypairPath)], { cwd: dirname(programKeypairPath) }).toString().trim();
        if (id !== c.PROGRAM_ID.toBase58()) fail('the program key file is not ' + c.PROGRAM_ID.toBase58());
        const so = readFileSync(SO);
        const sha = createHash('sha256').update(so).digest('hex');
        const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
        const dirty = execFileSync('git', ['status', '--porcelain', '--', 'programs', 'Cargo.lock', 'Cargo.toml'], { cwd: ROOT }).toString().trim();
        if (dirty && MAINNET) fail('the program sources have uncommitted changes: build from a clean commit');
        await confirm(`deploy ${so.length} bytes (sha256 ${sha}, commit ${commit.slice(0, 7)}), upgrade authority ${admin().publicKey.toBase58()}`);
        const adminPath = join(KEYS, 'admin.json');
        // The Solana CLI rejects key paths with spaces, so it runs from the program key's folder with the bare file name.
        // The RPC URL can hold an API key: a failure is reported without the command line.
        try {
            execFileSync(SOLANA, ['program', 'deploy', SO, '--program-id', basename(programKeypairPath), '--upgrade-authority', adminPath, '--keypair', adminPath,
                '--url', RPC, '--with-compute-unit-price', String(PRIORITY), '--max-sign-attempts', '60', '--use-rpc'], { stdio: ['ignore', 'inherit', 'inherit'], cwd: dirname(programKeypairPath) });
        } catch (e) { fail(`solana program deploy failed (exit ${e.status}); close the buffer it names with: solana program close <buffer> -u m -k admin.json --authority admin.json --bypass-warning`); }
        save({ deployedAt: new Date().toISOString(), deployedCommit: commit, deployedSha256: sha, upgradeAuthority: admin().publicKey.toBase58() });
    },

    async init() {
        await guardNetwork();
        if (await config()) return console.log('already initialised');
        const a = admin(); const r = roles();
        const f = PARAMS.fees;
        const params = { approver: r.approver, tree_funder: r.treeFunder, tree_max_depth: PARAMS.tree.depth, tree_max_buffer: PARAMS.tree.buffer, tree_canopy_depth: PARAMS.tree.canopy,
            open_fee_lamports: BigInt(f.open), retry_fee_lamports: BigInt(f.retry), paid_retries: f.paidRetries, refund_after_secs: BigInt(f.refundAfterSecs) };
        const i = c.ix('initialize', { params }, {
            admin: a.publicKey, config: c.configPda(), mint_authority: c.mintAuthorityPda(), program: c.PROGRAM_ID, program_data: c.programDataPda(),
            booty_mint: PARAMS.bootyMint, booty_destination: bootyDestination(), vault: c.vaultPda(PARAMS.bootyMint), token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
        await send(`initialize (paused): approver ${r.approver.toBase58()}, tree funder ${r.treeFunder.toBase58()}, $BOOTY to ${bootyDestination().toBase58()}`, [i], a);
        save({ config: c.configPda().toBase58(), mintAuthority: c.mintAuthorityPda().toBase58(), bootyMint: PARAMS.bootyMint, bootyDestination: bootyDestination().toBase58(), vault: c.vaultPda(PARAMS.bootyMint).toBase58() });
        await commands.status();
    },

    async lust() {
        await guardNetwork();
        const a = admin();
        const vault = c.vaultPda(PARAMS.lustMint);
        if (!(await conn.getAccountInfo(vault))) {
            const i = c.ix('init_vault', {}, { admin: a.publicKey, config: c.configPda(), booty_mint: PARAMS.lustMint, vault, token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId });
            await send(`init_vault ($LUST ${PARAMS.lustMint})`, [i], a);
        }
        const [team, giveaway, stake, absorption] = lustDestinations();
        const i = c.ix('set_lust_payment', { split_bps: PARAMS.lustSplitBps }, { admin: a.publicKey, config: c.configPda(), lust_config: c.lustConfigPda(),
            lust_mint: PARAMS.lustMint, vault, team, giveaway, stake, absorption, system_program: SystemProgram.programId });
        await send(`set_lust_payment: split ${PARAMS.lustSplitBps.join('/')} bps (rest burned) to team ${team.toBase58()}, giveaway ${giveaway.toBase58()}, stake ${stake.toBase58()}, absorption ${absorption.toBase58()}`, [i], a);
        save({ lustMint: PARAMS.lustMint, lustVault: vault.toBase58(), lustConfig: c.lustConfigPda().toBase58(), lustDestinations: [team, giveaway, stake, absorption].map((d) => d.toBase58()) });
    },

    // Token Metadata ApproveCollectionAuthority (instruction 23): the collection's update authority lets the program's
    // mint authority PDA verify cards into the collection. Once.
    async 'collection-authority'() {
        await guardNetwork();
        const a = admin(); const mint = collectionMint(); const authority = c.mintAuthorityPda();
        const record = c.collectionRecordPda(mint, authority);
        if (await conn.getAccountInfo(record)) return console.log('collection authority record exists', record.toBase58());
        const approve = new TransactionInstruction({ programId: c.TOKEN_METADATA_ID, data: Buffer.from([23]), keys: [
            { pubkey: record, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false },
            { pubkey: a.publicKey, isSigner: true, isWritable: true }, { pubkey: a.publicKey, isSigner: true, isWritable: true },
            { pubkey: c.metadataPda(mint), isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }] });
        await send(`approve collection authority on ${mint.toBase58()} for the program's mint authority ${authority.toBase58()}`, [approve], a);
        save({ collectionMint: mint.toBase58(), collectionAuthorityRecord: record.toBase58() });
    },

    // An expansion from mainnet.params.json, added paused, then its cards (8 per transaction), then read back.
    // Re-running continues an interrupted run: the expansion is found again by its name and only missing cards are sent.
    async 'add-expansion'(key) {
        await guardNetwork();
        const e = expansionParams(key); const a = admin();
        const cards = cardsFromList(e.cardList, e.name);
        const cfg = (await config()) || fail('not initialised');
        let id = state().expansions?.[key]?.id;
        for (let i = 1; !id && i < cfg.nextExpansionId; i++) {
            const info = await conn.getAccountInfo(c.expansionPda(i));
            if (info && c.decodeExpansion(info.data).name === e.name) id = i;
        }
        if (!id) {
            id = cfg.nextExpansionId;
            const params = { name: e.name, collection_mint: collectionMint(), creator: pk(PARAMS.creator), royalty_bps: PARAMS.royaltyBps, symbol: PARAMS.symbol, uri_prefix: CARD_URI_PREFIX,
                pack_size: PARAMS.packSize, weights_regular: PARAMS.weightsRegular, weights_guaranteed: PARAMS.weightsGuaranteed, sale_start: 0n, sale_end: 0n };
            const i = c.ix('add_expansion', { params, price_booty: BigInt(e.priceBooty), price_lust: BigInt(e.priceLust) },
                { admin: a.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            await send(`add_expansion ${id} "${e.name}" (paused), ${e.priceBooty} $BOOTY / ${e.priceLust} $LUST, then ${Math.ceil(cards.length / 8)} upsert_cards transactions for ${cards.length} cards`, [i], a);
        }
        save({ expansions: { ...state().expansions, [key]: { id, expansion: c.expansionPda(id).toBase58(), cardTable: c.cardsPda(id).toBase58() } } });
        const table = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        for (let i = 0; i < table.count; i++) {
            const x = table.cards[i], y = cards[i];
            if (!y || x.name !== y.name || x.uriSuffix !== y.uri_suffix || x.rarity !== y.rarity) fail(`card ${i} on chain differs from the list; stopping`);
        }
        for (let start = table.count; start < cards.length; start += 8) {
            const chunk = cards.slice(start, start + 8);
            const i = c.ix('upsert_cards', { expansion_id: id, start_index: start, cards: chunk }, { admin: a.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), system_program: SystemProgram.programId });
            if (start === table.count) await confirm(`${Math.ceil((cards.length - start) / 8)} upsert_cards transactions for cards ${start}-${cards.length - 1} of expansion ${id}`);
            autoYes = true; // confirmed above as a whole
            await send(`upsert_cards ${id}: ${start}-${start + chunk.length - 1}`, [i], a);
        }
        await commands['verify-expansion'](key);
    },

    async 'verify-expansion'(key) {
        const e = expansionParams(key);
        const id = state().expansions?.[key]?.id || fail(`no expansion ${key} in ${STATE}`);
        const x = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
        const cards = cardsFromList(e.cardList, e.name);
        const t = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        const want = { id, name: e.name, collectionMint: collectionMint().toBase58(), creator: PARAMS.creator, royaltyBps: PARAMS.royaltyBps, symbol: PARAMS.symbol, uriPrefix: CARD_URI_PREFIX,
            packSize: PARAMS.packSize, weightsRegular: PARAMS.weightsRegular.join(','), weightsGuaranteed: PARAMS.weightsGuaranteed.join(',') };
        const got = { id: x.id, name: x.name, collectionMint: x.collectionMint.toBase58(), creator: x.creator.toBase58(), royaltyBps: x.royaltyBps, symbol: x.symbol, uriPrefix: x.uriPrefix,
            packSize: x.packSize, weightsRegular: x.weightsRegular.join(','), weightsGuaranteed: x.weightsGuaranteed.join(',') };
        const diffs = Object.keys(want).filter((f) => String(want[f]) !== String(got[f])).map((f) => `${f}: ${got[f]} (expected ${want[f]})`);
        if (t.expansionId !== id) diffs.push(`card table expansion id ${t.expansionId}`);
        if (t.count !== cards.length) diffs.push(`card count ${t.count} (expected ${cards.length})`);
        cards.forEach((y, i) => { const z = t.cards[i]; if (!z || z.name !== y.name || z.uriSuffix !== y.uri_suffix || z.rarity !== y.rarity) diffs.push(`card ${i}: ${JSON.stringify(z)} (expected ${JSON.stringify(y)})`); });
        console.log(`expansion ${id} "${x.name}": paused ${x.paused}, ${t.count} cards, price ${x.priceBooty} $BOOTY / ${x.priceLust} $LUST`);
        console.log(diffs.length ? `MISMATCHES (${diffs.length}):\n` + diffs.slice(0, 40).join('\n') : 'matches the card list and the expected settings');
        if (diffs.length) process.exitCode = 1;
    },

    // One 14/64/8 tree paid by the admin: the first becomes active, the second standby. Later trees are the backend's job.
    async tree() {
        await guardNetwork();
        const a = admin();
        const cfg = (await config()) || fail('not initialised');
        if (!cfg.standbyTree.equals(PublicKey.default)) return console.log('active and standby trees exist');
        const tree = Keypair.generate();
        const size = c.merkleTreeSize(cfg.treeMaxDepth, cfg.treeMaxBuffer, cfg.treeCanopyDepth);
        const lamports = await conn.getMinimumBalanceForRentExemption(size);
        const alloc = SystemProgram.createAccount({ fromPubkey: a.publicKey, newAccountPubkey: tree.publicKey, space: size, lamports, programId: c.COMPRESSION_ID });
        const i = c.ix('create_tree', {}, { authority: a.publicKey, config: c.configPda(), merkle_tree: tree.publicKey, tree_config: c.treeConfigPda(tree.publicKey),
            mint_authority: c.mintAuthorityPda(), system_program: SystemProgram.programId, ...c.eventAccounts() });
        const role = cfg.activeTree.equals(PublicKey.default) ? 'active' : 'standby';
        await send(`create_tree (${role}, ${size} bytes, ${sol(lamports)} SOL) ${tree.publicKey.toBase58()}`, [alloc, i], a, [tree], 400_000);
        save({ trees: [...(state().trees ?? []), tree.publicKey.toBase58()] });
    },

    // Every account buy_pack / open_pack / admin_mint use that is the same for every player. The authority is the admin.
    async 'lookup-table'() {
        await guardNetwork();
        const a = admin();
        const cfg = (await config()) || fail('not initialised');
        const s = state(); const mint = collectionMint();
        const list = [c.PROGRAM_ID, c.configPda(), c.mintAuthorityPda(), c.eventAuthorityPda(), TOKEN_PROGRAM_ID, SystemProgram.programId, SLOT_HASHES, COMPUTE_BUDGET,
            c.BUBBLEGUM_ID, c.COMPRESSION_ID, c.NOOP_ID, c.TOKEN_METADATA_ID, mint, c.metadataPda(mint), c.editionPda(mint), c.collectionRecordPda(mint, c.mintAuthorityPda()), c.bubblegumSignerPda(),
            pk(PARAMS.bootyMint), cfg.vault, cfg.bootyDestination];
        if (s.lustConfig) list.push(pk(PARAMS.lustMint), pk(s.lustVault), c.lustConfigPda(), ...lustDestinations());
        for (const e of Object.values(s.expansions ?? {})) list.push(c.expansionPda(e.id), c.cardsPda(e.id));
        for (const t of [cfg.activeTree, cfg.standbyTree]) if (!t.equals(PublicKey.default)) list.push(t, c.treeConfigPda(t));
        const addresses = list.filter((x, i) => list.findIndex((y) => y.equals(x)) === i);
        let lutKey = s.lookupTable ? pk(s.lookupTable) : null;
        if (!lutKey) {
            const slot = (await conn.getSlot('finalized')) - 50; // the newest finalized slot can be "not a recent slot" for the executing node
            const [create, key] = AddressLookupTableProgram.createLookupTable({ authority: a.publicKey, payer: a.publicKey, recentSlot: slot });
            await send(`create lookup table ${key.toBase58()}`, [create], a);
            lutKey = key; save({ lookupTable: key.toBase58() });
            await new Promise((r) => setTimeout(r, 1500));
        }
        const have = (await conn.getAddressLookupTable(lutKey)).value?.state.addresses ?? [];
        const missing = addresses.filter((x) => !have.some((y) => y.equals(x)));
        for (let i = 0; i < missing.length; i += 20) {
            const ext = AddressLookupTableProgram.extendLookupTable({ lookupTable: lutKey, authority: a.publicKey, payer: a.publicKey, addresses: missing.slice(i, i + 20) });
            await send(`extend lookup table with ${missing.slice(i, i + 20).length} addresses`, [ext], a);
        }
        console.log(`lookup table ${lutKey.toBase58()}: ${have.length + missing.length} addresses`);
    },

    // One chosen card to a wallet: the smoke test that the program mints into the collection on this network.
    async 'admin-mint'(key, cardId, recipient) {
        if (!key || cardId === undefined || !recipient) fail('usage: admin-mint <expansion key> <cardId> <recipient>');
        await guardNetwork();
        const a = admin();
        const id = state().expansions?.[key]?.id || fail('no expansion ' + key);
        const cfg = await config();
        const i = c.ix('admin_mint', { expansion_id: id, card_id: Number(cardId), count: 1 }, {
            admin: a.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id), recipient: pk(recipient),
            ...c.mintAccounts(cfg.activeTree, collectionMint()), ...c.eventAccounts() });
        await send(`admin_mint card ${cardId} of expansion ${id} to ${recipient}`, [i], a, [], 200_000);
    },

    // Global pause (stops buys, admin mints and gift claims; opens continue). The admin site does the same.
    async pause(paused = 'true') {
        await guardNetwork();
        const a = admin(); const p = paused !== 'false';
        await send(`set_paused ${p}`, [c.ix('set_paused', { paused: p }, { admin: a.publicKey, config: c.configPda() })], a);
    },

    async 'pause-expansion'(key, paused = 'true') {
        await guardNetwork();
        const a = admin(); const p = paused !== 'false';
        const id = state().expansions?.[key]?.id || fail('no expansion ' + key);
        await send(`set_expansion_paused ${id} ${p}`, [c.ix('set_expansion_paused', { expansion_id: id, paused: p }, { admin: a.publicKey, config: c.configPda(), expansion: c.expansionPda(id) })], a);
    },

    async status() {
        const cfg = await config();
        if (!cfg) return console.log('not initialised');
        console.log({ network: NETWORK, admin: cfg.admin.toBase58(), approver: cfg.approver.toBase58(), treeFunder: cfg.treeFunder.toBase58(), giftAuthority: cfg.giftAuthority.toBase58(),
            paused: cfg.paused, nextExpansionId: cfg.nextExpansionId, activeTree: cfg.activeTree.toBase58(), standbyTree: cfg.standbyTree.toBase58(), vault: cfg.vault.toBase58(),
            bootyDestination: cfg.bootyDestination.toBase58(), openFee: cfg.openFee.toString(), retryFee: cfg.retryFee.toString(), paidRetries: cfg.paidRetries,
            packsSold: cfg.packsSold.toString(), cardsMinted: cfg.cardsMinted.toString(), pendingPacks: cfg.pendingPacks.toString() });
        const pd = await conn.getAccountInfo(c.programDataPda());
        if (pd) console.log('upgrade authority:', pd.data[12] === 1 ? new PublicKey(pd.data.subarray(13, 45)).toBase58() : 'none (immutable)');
        for (const e of Object.values(state().expansions ?? {})) {
            const x = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(e.id))).data);
            console.log(`expansion ${e.id} "${x.name}": paused ${x.paused}, ${x.priceBooty} $BOOTY / ${x.priceLust} $LUST, sold ${x.packsSold}`);
        }
    },

    // ---- rehearsal on a local Surfpool forked from mainnet ----

    // Test keys (admin = upgrade authority, approver, tree funder, opener, player) with SOL, and CARDZ...'s update
    // authority rewritten to the test admin in the fork, so every step can be signed without a mainnet key.
    async 'rehearsal-setup'() {
        if (MAINNET) fail('rehearsal only');
        await guardNetwork();
        mkdirSync(KEYS, { recursive: true });
        for (const n of ['admin', 'approver', 'tree-funder', 'opener', 'player']) {
            const f = join(KEYS, n + '.json');
            if (!existsSync(f)) writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]));
            const k = readKey(n);
            await rpc('surfnet_setAccount', [k.publicKey.toBase58(), { lamports: 50 * LAMPORTS_PER_SOL }]);
            console.log(n.padEnd(12), k.publicKey.toBase58(), '50 SOL');
        }
        // Stand-ins for token addresses not filled in yet: plain 9-decimal mints and wallets with token accounts.
        const raw = JSON.parse(readFileSync(join(ROOT, 'deployments', 'mainnet.params.json'), 'utf8'));
        const standIns = { lustWallets: {} };
        const mintData = () => { const d = Buffer.alloc(82); d.writeUInt32LE(1, 0); Keypair.generate().publicKey.toBuffer().copy(d, 4); d.writeBigUInt64LE(10n ** 18n, 36); d[44] = 9; d[45] = 1; return d; };
        for (const n of ['bootyMint', 'lustMint']) if (!raw[n]) {
            const m = Keypair.generate().publicKey; standIns[n] = m.toBase58();
            await rpc('surfnet_setAccount', [m.toBase58(), { data: mintData().toString('hex'), lamports: await conn.getMinimumBalanceForRentExemption(82), owner: TOKEN_PROGRAM_ID.toBase58() }]);
        }
        if (!raw.shopWallet) standIns.shopWallet = Keypair.generate().publicKey.toBase58();
        for (const n of ['team', 'giveaway', 'stake', 'absorption']) if (!raw.lustWallets[n]) standIns.lustWallets[n] = Keypair.generate().publicKey.toBase58();
        const booty = standIns.bootyMint || raw.bootyMint, lust = standIns.lustMint || raw.lustMint;
        if (standIns.shopWallet) await rpc('surfnet_setTokenAccount', [standIns.shopWallet, booty, { amount: 0 }, TOKEN_PROGRAM_ID.toBase58()]);
        for (const o of Object.values(standIns.lustWallets)) await rpc('surfnet_setTokenAccount', [o, lust, { amount: 0 }, TOKEN_PROGRAM_ID.toBase58()]);
        save({ standIns });
        console.log('stand-ins (fork only):', JSON.stringify(standIns));

        const mdKey = c.metadataPda(collectionMint());
        const md = await conn.getAccountInfo(mdKey);
        const data = Buffer.from(md.data); readKey('admin').publicKey.toBuffer().copy(data, 1);
        await rpc('surfnet_setAccount', [mdKey.toBase58(), { data: data.toString('hex'), lamports: md.lamports, owner: md.owner.toBase58() }]);
        console.log('collection update authority set to the test admin in the fork');
    },

    // Puts target/deploy/rod_pack_minter.so at the program id in the fork, with the test admin as upgrade authority
    // (the program key file is only needed for the real deploy).
    async 'rehearsal-deploy'() {
        if (MAINNET) fail('rehearsal only');
        await guardNetwork();
        const so = readFileSync(SO);
        const programData = c.programDataPda();
        const header = Buffer.alloc(45); header.writeUInt32LE(3, 0); header.writeBigUInt64LE(BigInt(await conn.getSlot()), 4); header[12] = 1;
        readKey('admin').publicKey.toBuffer().copy(header, 13);
        const pdData = Buffer.concat([header, so]);
        await rpc('surfnet_setAccount', [programData.toBase58(), { data: pdData.toString('hex'), lamports: await conn.getMinimumBalanceForRentExemption(pdData.length), owner: c.BPF_UPGRADEABLE_ID.toBase58(), executable: false }]);
        const prog = Buffer.alloc(36); prog.writeUInt32LE(2, 0); programData.toBuffer().copy(prog, 4);
        await rpc('surfnet_setAccount', [c.PROGRAM_ID.toBase58(), { data: prog.toString('hex'), lamports: await conn.getMinimumBalanceForRentExemption(36), owner: c.BPF_UPGRADEABLE_ID.toBase58(), executable: true }]);
        console.log(`program set in the fork: ${so.length} bytes, sha256 ${createHash('sha256').update(so).digest('hex')}`);
        save({ deployedAt: new Date().toISOString(), deployedSha256: createHash('sha256').update(so).digest('hex') });
    },

    // buy_pack (player + approver) and open_pack (opener) on the fork, with tokens given to the test player.
    async 'rehearse-buy'(key, currency = 'booty') {
        if (MAINNET) fail('rehearsal only');
        await guardNetwork();
        const id = state().expansions?.[key]?.id || fail('no expansion ' + key);
        const player = readKey('player'), approver = readKey('approver'), opener = readKey('opener');
        const cfg = await config();
        const cur = c.CURRENCY[currency];
        const mint = cur === c.CURRENCY.lust ? PARAMS.lustMint : PARAMS.bootyMint;
        const x = c.decodeExpansion((await conn.getAccountInfo(c.expansionPda(id))).data);
        const price = (cur === c.CURRENCY.lust ? x.priceLust : x.priceBooty) * TOKEN;
        if (!price) fail(`expansion ${id} is not sold for ${currency}`);
        await rpc('surfnet_setTokenAccount', [player.publicKey.toBase58(), mint, { amount: Number(price * 2n) }, TOKEN_PROGRAM_ID.toBase58()]);
        const playerToken = ata(player.publicKey, mint);
        const lutKey = state().lookupTable ? pk(state().lookupTable) : null;
        const luts = lutKey ? [(await conn.getAddressLookupTable(lutKey)).value] : [];
        const orderId = Buffer.alloc(16); Buffer.from('rh-' + Date.now().toString(36)).copy(orderId);
        const pending = c.pendingPda(player.publicKey, orderId);
        const buy = c.ix('buy_pack', { expansion_id: id, order_id: [...orderId], currency: cur, max_price: price }, {
            player: player.publicKey, approver: approver.publicKey, config: c.configPda(), expansion: c.expansionPda(id), card_table: c.cardsPda(id),
            pending_pack: pending, player_token: playerToken, vault: c.vaultPda(mint), payment_mint: mint,
            lust_config: cur === c.CURRENCY.lust ? c.lustConfigPda() : c.PROGRAM_ID, token_program: TOKEN_PROGRAM_ID, active_tree_config: c.treeConfigPda(cfg.activeTree),
            standby_tree_config: c.treeConfigPda(cfg.standbyTree.equals(PublicKey.default) ? cfg.activeTree : cfg.standbyTree), system_program: SystemProgram.programId, ...c.eventAccounts() });
        await send(`buy_pack ${currency}`, [buy], player, [approver], 100_000, luts);
        await new Promise((r) => setTimeout(r, 1500));
        const payout = cur === c.CURRENCY.lust ? lustDestinations() : [cfg.bootyDestination];
        const open = c.ix('open_pack', {}, {
            opener: opener.publicKey, config: c.configPda(), pending_pack: pending, player: player.publicKey, expansion: c.expansionPda(id), card_table: c.cardsPda(id),
            vault: c.vaultPda(mint), payment_mint: mint, lust_config: cur === c.CURRENCY.lust ? c.lustConfigPda() : c.PROGRAM_ID, token_program: TOKEN_PROGRAM_ID,
            slot_hashes: SLOT_HASHES, ...c.mintAccounts(cfg.activeTree, collectionMint()), ...c.eventAccounts() });
        for (const d of payout) open.keys.push({ pubkey: d, isSigner: false, isWritable: true });
        if (cur === c.CURRENCY.lust) for (const m of open.keys) if (m.pubkey.equals(pk(mint))) m.isWritable = true;
        const sig = await send('open_pack', [open], opener, [], 600_000, luts);
        const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
        const table = c.decodeCardTable((await conn.getAccountInfo(c.cardsPda(id))).data);
        for (const ev of c.decodeEvents(tx)) if (ev.name === 'PackMinted') {
            const p = c.decodePackMinted(ev.data);
            console.log(`minted ${p.cardIds.map((n) => `${table.cards[n].name} (${['C', 'R', 'E', 'L'][table.cards[n].rarity]})`).join(', ')}; ${tx.meta.computeUnitsConsumed} CU`);
        }
    },
};

async function rpc(method, params) {
    const res = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    if (res.error) fail(`${method}: ${JSON.stringify(res.error)}`);
    return res.result;
}

const [cmd, ...args] = process.argv.slice(2).filter((a) => a !== '--yes');
if (!commands[cmd]) { console.log('commands:', Object.keys(commands).join(', ')); process.exit(1); }
commands[cmd](...args).catch((e) => { console.error(e.message || e); process.exit(1); });
