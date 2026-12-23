'use strict';

// Night City layer: a second "crime" currency (eddies €$) and a street-cred
// ladder, a fixer gig board, the Breach Protocol daily hacking minigame, and
// high-stakes Russian roulette tables. All original — no copyrighted names or
// assets, just the cyberpunk flavour the owner asked for.

const features = require('./features.js');
const powers = require('./orbit-powers.js');

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

// ---- Eddies (€$) ------------------------------------------------------------
// A light second currency. XP is the big economy; eddies are the crime payout.
function eddies(account) {
    return Math.max(0, Math.floor(Number(account?.eddies) || 0));
}
function grantEddies(account, amount) {
    account.eddies = eddies(account) + Math.max(0, Math.floor(amount));
    return account.eddies;
}
function chargeEddies(account, amount) {
    const cost = Math.max(0, Math.floor(amount));
    if (eddies(account) < cost) return false;
    account.eddies = eddies(account) - cost;
    return true;
}

// ---- Street cred ------------------------------------------------------------
const CRED_RANKS = [
    { min: 0, name: 'Nobody' },
    { min: 60, name: 'Rookie' },
    { min: 220, name: 'Runner' },
    { min: 520, name: 'Fixer' },
    { min: 1100, name: 'Netrunner' },
    { min: 2400, name: 'Legend of Night City' }
];
function cred(account) {
    return Math.max(0, Math.floor(Number(account?.cred) || 0));
}
function addCred(account, amount) {
    account.cred = cred(account) + Math.max(0, Math.floor(amount));
    return account.cred;
}
function credRank(account) {
    const value = cred(account);
    let current = CRED_RANKS[0];
    let next = null;
    for (let i = 0; i < CRED_RANKS.length; i++) {
        if (value >= CRED_RANKS[i].min) { current = CRED_RANKS[i]; next = CRED_RANKS[i + 1] || null; }
    }
    return {
        value,
        name: current.name,
        tier: CRED_RANKS.indexOf(current),
        floor: current.min,
        next: next ? { name: next.name, at: next.min } : null
    };
}

// ---- Breach Protocol (daily hack minigame) ---------------------------------
// A grid of hex "bytes". You build a path that spells the target sequence,
// alternating between picking within a column and within a row (starting in the
// top row), exactly like the breach puzzle the owner referenced. The generator
// lays a valid path down first so a solution always exists; the server only has
// to check the submitted path obeys the alternation rule and reads the target.
const HEX_BYTES = ['1C', '55', 'BD', 'E9', '7A', 'FF', '0B', 'A3'];
const BREACH_SIZE = 5;
const BREACH_TARGET = 4;
const BREACH_REWARD_EDDIES = 45;
const BREACH_REWARD_CRED = 20;

function randomByte(rand) {
    return HEX_BYTES[Math.floor(rand() * HEX_BYTES.length)];
}

// Deterministic per-user, per-day puzzle so a refresh can't reroll it.
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function seedFor(account, dayKey) {
    const text = `${account.username.toLowerCase()}:${dayKey}`;
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
    return hash >>> 0;
}

// Build a grid plus the valid solution path (cell indices) and the target bytes.
function buildBreach(account, dayKey) {
    const rand = mulberry32(seedFor(account, dayKey));
    const grid = Array.from({ length: BREACH_SIZE * BREACH_SIZE }, () => randomByte(rand));
    // Walk a legal path: start in row 0, then alternate column-locked / row-locked.
    const path = [];
    let row = 0;
    let col = Math.floor(rand() * BREACH_SIZE);
    path.push(row * BREACH_SIZE + col);
    for (let step = 1; step < BREACH_TARGET; step++) {
        if (step % 2 === 1) {
            // Column locked: same col, a different row.
            let r = Math.floor(rand() * BREACH_SIZE);
            if (r === row) r = (r + 1) % BREACH_SIZE;
            row = r;
        } else {
            // Row locked: same row, a different col.
            let c = Math.floor(rand() * BREACH_SIZE);
            if (c === col) c = (c + 1) % BREACH_SIZE;
            col = c;
        }
        path.push(row * BREACH_SIZE + col);
    }
    const target = path.map(index => grid[index]);
    // Overwrite the path cells so the target is actually readable along it.
    path.forEach((index, i) => { grid[index] = target[i]; });
    return { grid, target, path, size: BREACH_SIZE };
}

// Does a submitted list of cell indices obey the alternation rule and read the
// target sequence? (Any legal path that spells the target counts, not just the
// generated one.)
function breachPathValid(grid, target, cells) {
    if (!Array.isArray(cells) || cells.length !== target.length) return false;
    const seen = new Set();
    for (let i = 0; i < cells.length; i++) {
        const index = cells[i];
        if (!Number.isInteger(index) || index < 0 || index >= grid.length) return false;
        if (seen.has(index)) return false;
        seen.add(index);
        if (grid[index] !== target[i]) return false;
        if (i === 0) {
            if (Math.floor(index / BREACH_SIZE) !== 0) return false; // must start in the top row
        } else {
            const prev = cells[i - 1];
            const sameRow = Math.floor(index / BREACH_SIZE) === Math.floor(prev / BREACH_SIZE);
            const sameCol = index % BREACH_SIZE === prev % BREACH_SIZE;
            // Odd steps are column-locked, even steps are row-locked.
            if (i % 2 === 1 ? !sameCol : !sameRow) return false;
        }
    }
    return true;
}

function breachDayKey(now) {
    return features.dayKey(now, 'UTC');
}
function breachState(account, now) {
    const day = breachDayKey(now);
    if (!account.breach || account.breach.day !== day) account.breach = { day, solved: false };
    return account.breach;
}

// ---- Russian roulette -------------------------------------------------------
const ROULETTE_CHAMBERS = 6;
const ROULETTE_MAX_PLAYERS = 6;
const ROULETTE_MIN_ANTE = 5;
const ROULETTE_MAX_ANTE = 5000;
const ROULETTE_WIN_EDDIES = 30;
const ROULETTE_WIN_CRED = 25;
const ROULETTE_TURN_MS = 45000;   // auto-pull a stalling player after this
const ROULETTE_LOBBY_MS = 600000; // drop a lobby nobody starts after 10 min
const ROULETTE_DONE_MS = 45000;   // clear a finished table after 45s
const HOUSE = { username: 'The House', key: '::house::', house: true };

function cyberStore(state) {
    if (!state.cyber) state.cyber = { tables: new Map() };
    return state.cyber;
}
function gigStore(state) {
    const plus = state.extras.plus;
    if (!Array.isArray(plus.gigs)) plus.gigs = [];
    return plus.gigs;
}

function newCylinder(rand = Math.random) {
    return { bulletAt: Math.floor(rand() * ROULETTE_CHAMBERS), pos: 0 };
}
function aliveSeats(table) {
    return table.seats.filter(seat => seat.alive);
}
function currentSeat(table) {
    return table.seats[table.turn] || null;
}
function advanceTurn(table) {
    for (let i = 1; i <= table.seats.length; i++) {
        const next = (table.turn + i) % table.seats.length;
        if (table.seats[next].alive) { table.turn = next; return; }
    }
}

// One trigger pull by whoever's turn it is. Mutates the table, returns a frame
// the client animates: who pulled, click or bang, where the cylinder was.
// `safe` is the dev power: the bullet moves to a later chamber instead of firing.
function resolvePull(table, safe = false) {
    const seat = currentSeat(table);
    const chamber = table.cylinder.pos;
    if (safe && chamber === table.cylinder.bulletAt) {
        const left = ROULETTE_CHAMBERS - 1 - chamber;
        // Out of later chambers: a fresh cylinder, which the next player starts from the top.
        if (left > 0) table.cylinder.bulletAt = chamber + 1 + Math.floor(Math.random() * left);
        else table.cylinder = { ...newCylinder(), pos: -1 };
    }
    const fired = chamber === table.cylinder.bulletAt && table.cylinder.pos === chamber;
    const frame = {
        seat: seat.username,
        house: !!seat.house,
        chamber,
        chambers: ROULETTE_CHAMBERS,
        result: fired ? 'bang' : 'click'
    };
    table.version++;
    if (fired) {
        seat.alive = false;
        const alive = aliveSeats(table);
        if (alive.length <= 1) {
            table.status = 'over';
            table.winnerKey = alive[0] ? alive[0].key : null;
            table.winner = alive[0] ? alive[0].username : null;
            frame.eliminated = seat.username;
            frame.over = true;
            frame.winner = table.winner;
        } else {
            frame.eliminated = seat.username;
            table.cylinder = newCylinder(); // fresh cylinder, respun, for the survivors
            advanceTurn(table);
        }
    } else {
        table.cylinder.pos++;
        advanceTurn(table);
    }
    table.lastActionAt = Date.now();
    return frame;
}

function publicTable(table, viewerKey, peek = false) {
    return {
        // Only sent to the account with the power to see it.
        ...(peek && table.status === 'playing' && table.cylinder ? { bulletAt: table.cylinder.bulletAt } : {}),
        id: table.id,
        host: table.host,
        ante: table.ante,
        pot: table.pot,
        status: table.status,
        houseGame: table.houseGame,
        version: table.version,
        chambers: ROULETTE_CHAMBERS,
        cylinderPos: table.cylinder ? table.cylinder.pos : 0, // never leak bulletAt
        turn: table.status === 'playing' && currentSeat(table) ? currentSeat(table).username : null,
        yourTurn: table.status === 'playing' && currentSeat(table) ? currentSeat(table).key === viewerKey : false,
        you: viewerKey,
        winner: table.winner || null,
        seats: table.seats.map(seat => ({ username: seat.username, alive: seat.alive, house: !!seat.house, you: seat.key === viewerKey })),
        turnEndsAt: table.status === 'playing' ? table.lastActionAt + ROULETTE_TURN_MS : null
    };
}
function lobbyTable(table) {
    return {
        id: table.id,
        host: table.host,
        ante: table.ante,
        status: table.status,
        players: table.seats.length,
        max: ROULETTE_MAX_PLAYERS
    };
}

const sees = (state, key) => powers.on(state.accounts.get(key), 'roulette');
const pull = (state, table) => resolvePull(table, sees(state, currentSeat(table)?.key));

function tableParticipants(table) {
    return table.seats.filter(seat => !seat.house).map(seat => seat.key);
}
function pushTable(state, deps, table, frames) {
    for (const key of tableParticipants(table)) {
        deps.liveSend(state, [key], 'roulette', { table: publicTable(table, key, sees(state, key)), frames: frames || [] });
    }
}

// Pay out a finished table: the winner takes the pot (as spendable XP) plus an eddie
// and street-cred bonus. Everyone else already paid their ante on start.
async function settleTable(state, deps, table) {
    if (table.settled) return;
    table.settled = true;
    const touched = [];
    if (table.winnerKey && !table.winnerKey.startsWith('::')) {
        const winner = state.accounts.get(table.winnerKey);
        if (winner) {
            if (!deps.hasUnlimitedXp(winner)) features.addBalance(winner, table.pot);
            grantEddies(winner, ROULETTE_WIN_EDDIES);
            addCred(winner, ROULETTE_WIN_CRED);
            touched.push(table.winnerKey);
            deps.recordAudit?.(state, { actor: winner.username, action: 'roulette.win', target: '', details: `${table.pot} XP pot` });
        }
    }
    if (touched.length) await deps.saveAccountsNow(touched);
}

// ---- The tick: auto-pull stalls, clear dead tables -------------------------
async function tick(state, now = Date.now()) {
    if (!state.cyber) return;
    const { tables } = state.cyber;
    for (const [id, table] of [...tables.entries()]) {
        if (table.status === 'lobby' && now - table.createdAt > ROULETTE_LOBBY_MS) {
            tables.delete(id);
            continue;
        }
        if (table.status === 'over' && now - table.lastActionAt > ROULETTE_DONE_MS) {
            tables.delete(id);
            continue;
        }
        if (table.status === 'playing' && now - table.lastActionAt > ROULETTE_TURN_MS) {
            // The current player stalled — pull for them, then run any house turns.
            const frames = [pull(state, table)];
            while (table.status === 'playing' && currentSeat(table) && currentSeat(table).house) {
                frames.push(pull(state, table));
            }
            if (table.status === 'over') await settleTable(state, state.cyberDeps || {}, table);
            pushTable(state, state.cyberDeps || {}, table, frames);
        }
    }
}

// ---- Overview ---------------------------------------------------------------
function meSummary(account, now) {
    const rank = credRank(account);
    return {
        username: account.username,
        eddies: eddies(account),
        cred: rank.value,
        credName: rank.name,
        credTier: rank.tier,
        credFloor: rank.floor,
        credNext: rank.next,
        breachSolvedToday: breachState(account, now).solved
    };
}
function gigView(gig, account, deps) {
    const canManage = deps.isFixer(account);
    return {
        id: gig.id,
        title: gig.title,
        desc: gig.desc,
        reward: gig.reward,
        cred: gig.cred,
        status: gig.status,
        claimant: gig.claimant,
        mine: gig.claimant && account && gig.claimant.toLowerCase() === account.username.toLowerCase(),
        canManage
    };
}

// ---- HTTP -------------------------------------------------------------------
async function handle(ctx) {
    const { request, response, pathname, state, account, deps } = ctx;
    if (!pathname.startsWith('/api/cyber')) return false;
    state.cyberDeps = deps; // let the tick reach liveSend / saveAccountsNow
    const sendJson = (status, body) => deps.sendJson(response, status, body);
    if (!account) { sendJson(401, { error: 'Sign in first.' }); return true; }
    const now = Date.now();
    const uid = account.username.toLowerCase();
    const store = cyberStore(state);

    const routes = [
        [/^\/api\/cyber$/, overviewRoute],
        [/^\/api\/cyber\/breach$/, breachRoute],
        [/^\/api\/cyber\/gig$/, gigRoute],
        [/^\/api\/cyber\/gig\/claim$/, gigClaimRoute],
        [/^\/api\/cyber\/gig\/submit$/, gigSubmitRoute],
        [/^\/api\/cyber\/gig\/resolve$/, gigResolveRoute],
        [/^\/api\/cyber\/roulette\/create$/, rouletteCreateRoute],
        [/^\/api\/cyber\/roulette\/join$/, rouletteJoinRoute],
        [/^\/api\/cyber\/roulette\/leave$/, rouletteLeaveRoute],
        [/^\/api\/cyber\/roulette\/start$/, rouletteStartRoute],
        [/^\/api\/cyber\/roulette\/pull$/, roulettePullRoute],
        [/^\/api\/cyber\/grant$/, grantRoute]
    ];
    for (const [pattern, route] of routes) {
        if (!pattern.test(pathname)) continue;
        try {
            if (await route() !== false) return true;
            sendJson(405, { error: 'Method not allowed.' });
            return true;
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            sendJson(error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
            return true;
        }
    }
    sendJson(404, { error: 'Not found.' });
    return true;

    // --- routes ---
    function overview() {
        const tables = [...store.tables.values()]
            .filter(table => table.status !== 'over')
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(lobbyTable);
        const yourTable = [...store.tables.values()].find(table =>
            table.status !== 'over' && table.seats.some(seat => seat.key === uid));
        return {
            me: meSummary(account, now),
            gigs: gigStore(state).map(gig => gigView(gig, account, deps)),
            isFixer: deps.isFixer(account),
            roulette: { tables, yours: yourTable ? publicTable(yourTable, uid, sees(state, uid)) : null }
        };
    }

    async function overviewRoute() {
        if (request.method !== 'GET') return false;
        return sendJson(200, overview());
    }

    async function breachRoute() {
        if (request.method === 'GET') {
            const puzzle = buildBreach(account, breachDayKey(now));
            const bs = breachState(account, now);
            return sendJson(200, {
                size: puzzle.size,
                grid: puzzle.grid,
                target: puzzle.target,
                solved: bs.solved,
                ...(powers.on(account, 'breach') && !bs.solved ? { peek: powers.breachPath(puzzle.grid, puzzle.target, puzzle.size) } : {}),
                reward: { eddies: BREACH_REWARD_EDDIES, cred: BREACH_REWARD_CRED }
            });
        }
        if (request.method !== 'POST') return false;
        const bs = breachState(account, now);
        if (bs.solved) throw httpError(409, 'You already cracked today’s daemon. Come back tomorrow.');
        const data = await deps.readJson(request).catch(() => ({}));
        const puzzle = buildBreach(account, breachDayKey(now));
        if (!breachPathValid(puzzle.grid, puzzle.target, data.cells)) {
            throw httpError(400, 'Breach failed — that path doesn’t spell the daemon.');
        }
        bs.solved = true;
        grantEddies(account, BREACH_REWARD_EDDIES);
        addCred(account, BREACH_REWARD_CRED);
        deps.addTurf?.(state, account, 'breach');
        await deps.saveAccountsNow([uid]);
        return sendJson(200, { ok: true, eddies: eddies(account), cred: credRank(account), reward: { eddies: BREACH_REWARD_EDDIES, cred: BREACH_REWARD_CRED } });
    }

    // Developers / owners hand out eddies (the Night City currency) to a member.
    async function grantRoute() {
        if (request.method !== 'POST') return false;
        if (!deps.isFixer(account)) throw httpError(403, 'Only developers can hand out eddies.');
        const data = await deps.readJson(request).catch(() => ({}));
        const name = String(data.username || '').trim().toLowerCase();
        const target = name ? state.accounts.get(name) : null;
        if (!target) throw httpError(404, 'No member by that name.');
        const amount = Math.floor(Number(data.amount));
        if (!Number.isFinite(amount) || amount === 0) throw httpError(400, 'Enter how many eddies to give.');
        if (amount > 0) grantEddies(target, amount);
        else { target.eddies = Math.max(0, eddies(target) + amount); }
        await deps.saveAccountsNow([name]);
        deps.recordAudit?.(state, { actor: account.username, action: amount > 0 ? 'eddies.give' : 'eddies.take', target: target.username, details: `€$${amount}` });
        deps.liveSend(state, [name], 'eddiesGranted', { amount, eddies: eddies(target), by: account.username });
        return sendJson(200, { ok: true, username: target.username, eddies: eddies(target), amount });
    }

    async function gigRoute() {
        if (request.method === 'POST') {
            if (!deps.isFixer(account)) throw httpError(403, 'Only the fixer can post gigs.');
            const data = await deps.readJson(request).catch(() => ({}));
            const title = String(data.title || '').trim().slice(0, 80);
            const desc = String(data.desc || '').trim().slice(0, 400);
            const reward = Math.max(0, Math.min(100000, Math.floor(Number(data.reward) || 0)));
            const credReward = Math.max(0, Math.min(1000, Math.floor(Number(data.cred) || 0)));
            if (!title) throw httpError(400, 'Give the gig a title.');
            const gigs = gigStore(state);
            if (gigs.length >= 40) throw httpError(400, 'Too many open gigs — clear some first.');
            gigs.unshift({
                id: `gig_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                title, desc, reward, cred: credReward,
                status: 'open', claimant: null, postedBy: account.username, createdAt: now
            });
            await deps.saveExtras(state);
            deps.liveSend(state, null, 'gigs', { changed: true });
            return sendJson(200, overview());
        }
        if (request.method === 'DELETE') {
            if (!deps.isFixer(account)) throw httpError(403, 'Only the fixer can remove gigs.');
            const data = await deps.readJson(request).catch(() => ({}));
            const gigs = gigStore(state);
            const index = gigs.findIndex(gig => gig.id === String(data.id || ''));
            if (index === -1) throw httpError(404, 'No such gig.');
            gigs.splice(index, 1);
            await deps.saveExtras(state);
            deps.liveSend(state, null, 'gigs', { changed: true });
            return sendJson(200, overview());
        }
        return false;
    }

    async function gigClaimRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const gig = gigStore(state).find(item => item.id === String(data.id || ''));
        if (!gig) throw httpError(404, 'No such gig.');
        if (gig.status !== 'open') throw httpError(409, 'That gig is already taken.');
        gig.status = 'claimed';
        gig.claimant = account.username;
        await deps.saveExtras(state);
        notifyFixers('gigUpdate', { title: gig.title, by: account.username, claimed: true });
        return sendJson(200, overview());
    }

    async function gigSubmitRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const gig = gigStore(state).find(item => item.id === String(data.id || ''));
        if (!gig) throw httpError(404, 'No such gig.');
        if (!gig.claimant || gig.claimant.toLowerCase() !== uid) throw httpError(403, 'That’s not your gig.');
        if (gig.status !== 'claimed') throw httpError(409, 'Nothing to turn in.');
        gig.status = 'submitted';
        await deps.saveExtras(state);
        notifyFixers('gigUpdate', { title: gig.title, by: account.username, submitted: true });
        return sendJson(200, overview());
    }

    async function gigResolveRoute() {
        if (request.method !== 'POST') return false;
        if (!deps.isFixer(account)) throw httpError(403, 'Only the fixer can settle gigs.');
        const data = await deps.readJson(request).catch(() => ({}));
        const gigs = gigStore(state);
        const gig = gigs.find(item => item.id === String(data.id || ''));
        if (!gig) throw httpError(404, 'No such gig.');
        const approve = data.action !== 'reject';
        const worker = gig.claimant ? state.accounts.get(gig.claimant.toLowerCase()) : null;
        if (approve) {
            if (!worker) throw httpError(409, 'Nobody is on that gig.');
            grantEddies(worker, gig.reward);
            addCred(worker, gig.cred);
            deps.addTurf?.(state, worker, 'gig');
            await deps.saveAccountsNow([worker.username.toLowerCase()]);
            deps.recordAudit?.(state, { actor: account.username, action: 'gig.pay', target: worker.username, details: `${gig.title} (€$${gig.reward})` });
            deps.liveSend(state, [worker.username.toLowerCase()], 'gigPaid', { title: gig.title, eddies: gig.reward, cred: gig.cred });
            gigs.splice(gigs.indexOf(gig), 1);
        } else {
            gig.status = 'open';
            gig.claimant = null;
            if (worker) deps.liveSend(state, [worker.username.toLowerCase()], 'gigUpdate', { title: gig.title, rejected: true });
        }
        await deps.saveExtras(state);
        return sendJson(200, overview());
    }

    async function rouletteCreateRoute() {
        if (request.method !== 'POST') return false;
        for (const table of store.tables.values()) {
            if (table.status !== 'over' && table.seats.some(seat => seat.key === uid)) {
                throw httpError(409, 'You’re already at a table. Leave it first.');
            }
        }
        const data = await deps.readJson(request).catch(() => ({}));
        const ante = Math.floor(Number(data.ante) || 0);
        if (ante < ROULETTE_MIN_ANTE || ante > ROULETTE_MAX_ANTE) {
            throw httpError(400, `Ante must be between ${ROULETTE_MIN_ANTE} and ${ROULETTE_MAX_ANTE} XP.`);
        }
        if (!deps.hasUnlimitedXp(account) && deps.spendableXp(account) < ante) {
            throw httpError(400, 'You can’t cover that ante.');
        }
        const id = `rl_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const table = {
            id, host: account.username, ante, pot: 0, status: 'lobby',
            houseGame: false, settled: false, version: 0,
            seats: [{ username: account.username, key: uid, alive: true }],
            cylinder: null, turn: 0, winner: null, winnerKey: null,
            createdAt: now, lastActionAt: now
        };
        store.tables.set(id, table);
        return sendJson(200, { table: publicTable(table, uid, sees(state, uid)) });
    }

    async function rouletteJoinRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const table = store.tables.get(String(data.id || ''));
        if (!table || table.status === 'over') throw httpError(404, 'That table is gone.');
        if (table.status !== 'lobby') throw httpError(409, 'That game already started.');
        if (table.seats.some(seat => seat.key === uid)) return sendJson(200, { table: publicTable(table, uid, sees(state, uid)) });
        if (table.seats.length >= ROULETTE_MAX_PLAYERS) throw httpError(409, 'That table is full.');
        if (!deps.hasUnlimitedXp(account) && deps.spendableXp(account) < table.ante) {
            throw httpError(400, 'You can’t cover that ante.');
        }
        table.seats.push({ username: account.username, key: uid, alive: true });
        pushTable(state, deps, table);
        return sendJson(200, { table: publicTable(table, uid, sees(state, uid)) });
    }

    async function rouletteLeaveRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const table = store.tables.get(String(data.id || ''));
        if (!table) return sendJson(200, { ok: true });
        if (table.status === 'lobby') {
            if (table.host.toLowerCase() === uid) {
                store.tables.delete(table.id);
                pushTable(state, deps, { ...table, seats: table.seats }, [{ disbanded: true }]);
            } else {
                table.seats = table.seats.filter(seat => seat.key !== uid);
                pushTable(state, deps, table);
            }
        }
        return sendJson(200, { ok: true });
    }

    async function rouletteStartRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const table = store.tables.get(String(data.id || ''));
        if (!table || table.status === 'over') throw httpError(404, 'That table is gone.');
        if (table.host.toLowerCase() !== uid) throw httpError(403, 'Only the host can start.');
        if (table.status !== 'lobby') throw httpError(409, 'Already started.');

        const humans = table.seats.filter(seat => !seat.house);
        // Charge every human their ante (unless they ride on unlimited XP).
        const touched = [];
        for (const seat of humans) {
            const player = state.accounts.get(seat.key);
            if (!player) throw httpError(409, `${seat.username} is gone.`);
            if (!deps.hasUnlimitedXp(player)) {
                if (deps.spendableXp(player) < table.ante) throw httpError(400, `${seat.username} can no longer cover the ante.`);
            }
        }
        for (const seat of humans) {
            const player = state.accounts.get(seat.key);
            if (!deps.hasUnlimitedXp(player)) player.spentXp = (Number(player.spentXp) || 0) + table.ante;
            touched.push(seat.key);
        }
        table.pot = table.ante * humans.length;
        // Solo players face the House, which matches the ante to sweeten the pot.
        if (humans.length === 1) {
            table.houseGame = true;
            table.seats.push({ username: HOUSE.username, key: HOUSE.key, alive: true, house: true });
            table.pot += table.ante;
        }
        table.status = 'playing';
        table.cylinder = newCylinder();
        table.turn = 0;
        table.version++;
        table.lastActionAt = now;
        await deps.saveAccountsNow(touched);

        // If the House somehow leads, run its turns up front.
        const frames = [];
        while (table.status === 'playing' && currentSeat(table) && currentSeat(table).house) {
            frames.push(pull(state, table));
        }
        if (table.status === 'over') await settleTable(state, deps, table);
        pushTable(state, deps, table, frames);
        return sendJson(200, { table: publicTable(table, uid, sees(state, uid)), frames });
    }

    async function roulettePullRoute() {
        if (request.method !== 'POST') return false;
        const data = await deps.readJson(request).catch(() => ({}));
        const table = store.tables.get(String(data.id || ''));
        if (!table) throw httpError(404, 'That table is gone.');
        if (table.status !== 'playing') throw httpError(409, 'That game isn’t running.');
        const seat = currentSeat(table);
        if (!seat || seat.key !== uid) throw httpError(409, 'It’s not your turn.');

        const frames = [pull(state, table)];
        // Resolve any House turns that follow, so the client can animate the volley.
        while (table.status === 'playing' && currentSeat(table) && currentSeat(table).house) {
            frames.push(pull(state, table));
        }
        if (table.status === 'over') await settleTable(state, deps, table);
        pushTable(state, deps, table, frames);
        return sendJson(200, { table: publicTable(table, uid, sees(state, uid)), frames, me: meSummary(account, now) });
    }

    function notifyFixers(event, payload) {
        const fixers = [...state.accounts.values()].filter(item => deps.isFixer(item)).map(item => item.username.toLowerCase());
        if (fixers.length) deps.liveSend(state, fixers, event, payload);
    }
}

module.exports = {
    handle, tick,
    eddies, grantEddies, chargeEddies,
    cred, addCred, credRank, CRED_RANKS,
    buildBreach, breachPathValid, breachState, breachDayKey,
    resolvePull, newCylinder, publicTable,
    ROULETTE_CHAMBERS, BREACH_SIZE, BREACH_TARGET
};
