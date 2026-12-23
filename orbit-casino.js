'use strict';

// The casino: risk-and-reward games you play with XP or eddies (€$).
// Slots, blackjack, mines, crash, higher-or-lower and dice. Every roll, card
// and mine is decided on the server with crypto randomness, hidden information
// (the dealer's hole card, where the mines are, when the rocket crashes, the
// next card) never leaves the server until it's revealed, and each game keeps a
// small house edge so the XP economy can't be farmed. Unfinished games are kept
// on the account, so a restart or a closed tab never eats a bet.

const crypto = require('node:crypto');
const features = require('./features.js');
const cyber = require('./orbit-cyber.js');
const powers = require('./orbit-powers.js');

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

const LIMITS = { xp: { min: 10, max: 5000 }, eddies: { min: 5, max: 5000 } };
const MAX_MULTIPLIER = 1000;   // no single bet can return more than this
const EDGE = 0.97;             // most games return 97% over the long run
const FEED_SIZE = 15;
const MIN_GAP_MS = 250;        // stops a script from hammering the slot machine

const roll = max => crypto.randomInt(max);          // 0 .. max-1
const unit = () => crypto.randomInt(0, 2 ** 32) / 2 ** 32; // [0, 1)

// ---- Money ---------------------------------------------------------------------
function wallet(account, deps) {
    return {
        xp: deps.spendableXp(account),
        eddies: cyber.eddies(account),
        unlimited: Boolean(deps.hasUnlimitedXp(account))
    };
}

function readBet(data) {
    const currency = data.currency === 'eddies' ? 'eddies' : 'xp';
    const amount = Math.floor(Number(data.bet));
    const { min, max } = LIMITS[currency];
    const label = currency === 'xp' ? 'XP' : '€$';
    if (!Number.isFinite(amount) || amount < min || amount > max) {
        throw httpError(400, `Bets are ${min.toLocaleString()} to ${max.toLocaleString()} ${label}.`);
    }
    return { currency, amount };
}

// Takes the bet off the player. Returns a stake record to pay out against later.
function takeStake(account, bet, deps) {
    if (bet.currency === 'eddies') {
        if (!cyber.chargeEddies(account, bet.amount)) throw httpError(400, 'You don’t have enough €$ for that bet.');
        return { currency: 'eddies', amount: bet.amount };
    }
    if (deps.hasUnlimitedXp(account)) return { currency: 'xp', amount: bet.amount, free: true };
    if (deps.spendableXp(account) < bet.amount) throw httpError(400, 'You don’t have enough XP for that bet.');
    account.spentXp = (Number(account.spentXp) || 0) + bet.amount;
    return { currency: 'xp', amount: bet.amount };
}

// Settles a stake: `payout` is the total returned (0 = lost, stake = push).
// XP winnings above the stake are real earned XP; losses come out of spendable XP.
function payOut(account, stake, payout) {
    payout = Math.max(0, Math.floor(payout));
    const stats = casinoStats(account);
    const line = stats[stake.currency];
    line.wagered += stake.amount;
    line.returned += payout;
    if (payout > stake.amount && payout - stake.amount > (stats.best?.profit || 0)) {
        stats.best = { profit: payout - stake.amount, currency: stake.currency, at: Date.now() };
    }
    if (stake.currency === 'eddies') {
        if (payout > 0) cyber.grantEddies(account, payout);
        return payout;
    }
    if (stake.free) return payout;
    account.spentXp = (Number(account.spentXp) || 0) - stake.amount;
    const net = payout - stake.amount;
    if (net > 0) features.addXp(account, net);
    else account.spentXp += -net;
    return payout;
}

function casinoStats(account) {
    const stats = account.casinoStats && typeof account.casinoStats === 'object' ? account.casinoStats : {};
    for (const key of ['xp', 'eddies']) {
        if (!stats[key] || typeof stats[key] !== 'object') stats[key] = { wagered: 0, returned: 0 };
    }
    account.casinoStats = stats;
    return stats;
}

function statsView(account) {
    const stats = casinoStats(account);
    return {
        xp: { wagered: stats.xp.wagered, net: stats.xp.returned - stats.xp.wagered },
        eddies: { wagered: stats.eddies.wagered, net: stats.eddies.returned - stats.eddies.wagered },
        best: stats.best || null
    };
}

function openGames(account) {
    if (!account.casino || typeof account.casino !== 'object') account.casino = {};
    return account.casino;
}

const capPayout = (stake, multiplier) => Math.floor(stake.amount * Math.min(MAX_MULTIPLIER, multiplier));

// ---- Slots -----------------------------------------------------------------------
// Three reels drawn from the same weighted strip. Three of a kind pays big, a
// pair pays a little; together they return a bit under 96%.
const SLOT_SYMBOLS = [
    { id: 'cherry', weight: 28, three: 4, pair: 1.2 },
    { id: 'lemon', weight: 24, three: 5, pair: 1.2 },
    { id: 'bell', weight: 18, three: 8, pair: 1.5 },
    { id: 'star', weight: 13, three: 12, pair: 2 },
    { id: 'diamond', weight: 9, three: 25, pair: 3 },
    { id: 'seven', weight: 5, three: 60, pair: 5 },
    { id: 'orbit', weight: 3, three: 200, pair: 10 }
];
const SLOT_TOTAL = SLOT_SYMBOLS.reduce((sum, symbol) => sum + symbol.weight, 0);

function spinReel() {
    let pick = roll(SLOT_TOTAL);
    for (const symbol of SLOT_SYMBOLS) {
        if (pick < symbol.weight) return symbol.id;
        pick -= symbol.weight;
    }
    return SLOT_SYMBOLS[0].id;
}

function slotMultiplier(reels) {
    const counts = new Map();
    for (const id of reels) counts.set(id, (counts.get(id) || 0) + 1);
    let best = 0;
    for (const [id, count] of counts) {
        const symbol = SLOT_SYMBOLS.find(item => item.id === id);
        if (count === 3) best = Math.max(best, symbol.three);
        else if (count === 2) best = Math.max(best, symbol.pair);
    }
    return best;
}

// The exact long-run return of the slot machine (used by the tests and shown on the paytable).
function slotsReturn() {
    let total = 0;
    for (const a of SLOT_SYMBOLS) for (const b of SLOT_SYMBOLS) for (const c of SLOT_SYMBOLS) {
        const chance = (a.weight * b.weight * c.weight) / SLOT_TOTAL ** 3;
        total += chance * slotMultiplier([a.id, b.id, c.id]);
    }
    return total;
}

// ---- Dice ------------------------------------------------------------------------
// Pick your chance to win (2% to 95%). The lower the chance, the bigger the payout.
function diceMultiplier(chance) {
    return Math.floor((EDGE * 100 / chance) * 100) / 100;
}

// ---- Cards (blackjack and higher-or-lower use an endless shuffled deck) ----------
const drawCard = () => { const n = roll(52); return { rank: (n % 13) + 1, suit: Math.floor(n / 13) }; };

function handValue(cards) {
    let total = 0;
    let aces = 0;
    for (const card of cards) {
        if (card.rank === 1) { aces++; total += 11; }
        else total += Math.min(10, card.rank);
    }
    while (total > 21 && aces) { total -= 10; aces--; }
    return { total, soft: aces > 0 };
}
const isBlackjack = cards => cards.length === 2 && handValue(cards).total === 21;

// ---- Blackjack -------------------------------------------------------------------
// Dealer stands on all 17s, blackjack pays 3 to 2, you can double on your first two cards.
function blackjackView(game, final = false) {
    const showDealer = final || game.status !== 'playing';
    return {
        status: game.status,
        player: game.player,
        playerTotal: handValue(game.player).total,
        dealer: showDealer ? game.dealer : [game.dealer[0]],
        dealerTotal: showDealer ? handValue(game.dealer).total : handValue([game.dealer[0]]).total,
        hidden: showDealer ? 0 : game.dealer.length - 1,
        bet: game.stake.amount,
        currency: game.stake.currency,
        doubled: Boolean(game.doubled),
        canDouble: game.status === 'playing' && game.player.length === 2 && !game.doubled,
        outcome: game.outcome || null,
        payout: game.payout ?? null
    };
}

function finishBlackjack(game) {
    const player = handValue(game.player).total;
    if (player > 21) { game.outcome = 'bust'; return 0; }
    while (handValue(game.dealer).total < 17) game.dealer.push(drawCard());
    const dealer = handValue(game.dealer).total;
    const stake = game.stake.amount;
    if (dealer > 21) { game.outcome = 'dealer-bust'; return stake * 2; }
    if (player > dealer) { game.outcome = 'win'; return stake * 2; }
    if (player === dealer) { game.outcome = 'push'; return stake; }
    game.outcome = 'lose';
    return 0;
}

// ---- Mines -----------------------------------------------------------------------
// A 5x5 grid hides some mines. Every safe tile raises the multiplier; cash out
// whenever you like, but hit a mine and the bet is gone.
const MINE_TILES = 25;
function minesMultiplier(mines, revealed) {
    let fair = 1;
    for (let i = 0; i < revealed; i++) fair *= (MINE_TILES - i) / (MINE_TILES - mines - i);
    return Math.min(MAX_MULTIPLIER, Math.floor(EDGE * fair * 100) / 100);
}

function minesView(game, final = false) {
    const over = final || game.status !== 'playing';
    return {
        status: game.status,
        mines: game.count,
        revealed: game.revealed,
        boom: game.boom ?? null,
        layout: over ? game.layout : null,
        multiplier: game.revealed.length ? minesMultiplier(game.count, game.revealed.length) : 1,
        next: game.revealed.length < MINE_TILES - game.count ? minesMultiplier(game.count, game.revealed.length + 1) : null,
        bet: game.stake.amount,
        currency: game.stake.currency,
        payout: game.payout ?? null
    };
}

// ---- Higher or lower -------------------------------------------------------------
// Call whether the next card is higher-or-same or lower-or-same. Riskier calls pay
// more; the edge is taken once when you cash out, not on every card.
const hiloChance = (rank, guess) => guess === 'higher' ? (14 - rank) / 13 : rank / 13;
function hiloView(game) {
    const fair = game.fair || 1;
    const options = {};
    for (const guess of ['higher', 'lower']) {
        options[guess] = Math.floor(EDGE * fair / hiloChance(game.card.rank, guess) * 100) / 100;
    }
    return {
        status: game.status,
        card: game.card,
        history: game.history,
        multiplier: game.history.length ? Math.min(MAX_MULTIPLIER, Math.floor(EDGE * fair * 100) / 100) : 1,
        options,
        bet: game.stake.amount,
        currency: game.stake.currency,
        payout: game.payout ?? null,
        last: game.last || null
    };
}

// ---- Crash -----------------------------------------------------------------------
// A multiplier climbs from 1.00x and crashes at a random point. Cash out before it
// does. The crash point is fixed the moment the round starts and only revealed
// once you're out. Climbs as e^(0.1·t): 2x after ~7s, 10x after ~23s, capped at 100x.
const CRASH_RATE = 0.1;
const CRASH_CAP = 100;
function crashPoint(u = unit()) {
    const raw = Math.floor((100 * 0.96) / (1 - u)) / 100;
    return Math.min(CRASH_CAP, Math.max(1, raw));
}
const crashAt = (elapsedMs) => Math.floor(Math.exp(CRASH_RATE * elapsedMs / 1000) * 100) / 100;
const crashTime = point => Math.log(point) / CRASH_RATE * 1000;

function crashView(game, now) {
    const over = game.status !== 'playing';
    return {
        status: game.status,
        elapsed: over ? null : now - game.startedAt,
        multiplier: over ? (game.cashedAt ?? game.point) : crashAt(now - game.startedAt),
        point: over ? game.point : null,
        cashedAt: game.cashedAt ?? null,
        auto: game.auto || null,
        rate: CRASH_RATE,
        bet: game.stake.amount,
        currency: game.stake.currency,
        payout: game.payout ?? null
    };
}

// Settle a running crash round if time has decided it (auto cash-out hit, or it crashed).
function resolveCrash(game, now) {
    if (game.status !== 'playing') return null;
    const crashedMs = crashTime(game.point);
    if (game.auto && game.auto < game.point && now - game.startedAt >= crashTime(game.auto)) {
        game.status = 'cashed';
        game.cashedAt = game.auto;
        return capPayout(game.stake, game.auto);
    }
    if (now - game.startedAt >= crashedMs) {
        // With the "always win" power, a rocket nobody cashed out pays at the very top.
        if (game.sure) { game.status = 'cashed'; game.cashedAt = game.point; return capPayout(game.stake, game.point); }
        game.status = 'crashed';
        return 0;
    }
    return null;
}

// ---- Feed of big wins --------------------------------------------------------------
function casinoStore(state) {
    if (!state.casino) state.casino = { feed: [] };
    return state.casino;
}
function noteWin(state, account, game, stake, payout) {
    const multiplier = payout / stake.amount;
    if (multiplier < 5 && payout - stake.amount < 1500) return;
    const feed = casinoStore(state).feed;
    feed.unshift({ username: account.username, game, multiplier: Math.round(multiplier * 100) / 100, payout, currency: stake.currency, at: Date.now() });
    feed.length = Math.min(feed.length, FEED_SIZE);
}

// ---- HTTP ----------------------------------------------------------------------------
// ---- Dev powers ------------------------------------------------------------------
// What the games do when the "always win" power is on.
const luckyReels = () => { const { id } = SLOT_SYMBOLS[roll(SLOT_SYMBOLS.length)]; return [id, id, id]; };
function luckyCard(cards) {
    let card = drawCard();
    while (handValue([...cards, card]).total > 21) card = drawCard();
    return card;
}
// Replays the dealer's hand until you beat it. The face-up card stays, and the hidden one only
// changes when there's no way to win against it.
function luckyBlackjack(game) {
    const [up, hole] = game.dealer;
    for (let tries = 0; tries < 2000; tries += 1) {
        const hand = { ...game, dealer: [up, tries < 200 ? hole : drawCard()] };
        const payout = finishBlackjack(hand);
        if (payout > game.stake.amount) { Object.assign(game, { dealer: hand.dealer, outcome: hand.outcome }); return payout; }
    }
    return finishBlackjack(game);
}
// Slides a mine out from under the square you pressed.
function dodgeMine(game, tile) {
    const free = Array.from({ length: MINE_TILES }, (_, i) => i).filter(i => i !== tile && !game.layout.includes(i) && !game.revealed.includes(i));
    game.layout = [...game.layout.filter(mine => mine !== tile), ...(free.length ? [free[roll(free.length)]] : [])].sort((a, b) => a - b);
}

async function handle(ctx) {
    const { request, response, pathname, state, account, deps } = ctx;
    if (!pathname.startsWith('/api/casino')) return false;
    const sendJson = (status, body) => deps.sendJson(response, status, body);
    if (!account) { sendJson(401, { error: 'Sign in first.' }); return true; }
    const now = Date.now();
    const uid = account.username.toLowerCase();
    const games = openGames(account);
    const lucky = powers.on(account, 'casino');
    const sight = powers.on(account, 'casino-sight');
    const showing = (game, view, secret) => sight && game.status === 'playing' ? { ...view, peek: secret() } : view;
    const showBlackjack = (game, final) => showing(game, blackjackView(game, final), () => game.dealer[1]);
    const showMines = (game, final) => showing(game, minesView(game, final), () => game.layout);
    const showHilo = game => showing(game, hiloView(game), () => game.next ||= drawCard());
    const showCrash = (game, at) => showing(game, crashView(game, at), () => game.point);

    const routes = {
        '/api/casino': overviewRoute,
        '/api/casino/slots': slotsRoute,
        '/api/casino/dice': diceRoute,
        '/api/casino/blackjack': blackjackRoute,
        '/api/casino/mines': minesRoute,
        '/api/casino/hilo': hiloRoute,
        '/api/casino/crash': crashRoute
    };
    const route = routes[pathname];
    if (!route) { sendJson(404, { error: 'Not found.' }); return true; }
    try {
        if (request.method === 'GET' && route === overviewRoute) await overviewRoute();
        else if (request.method === 'POST' && route !== overviewRoute) {
            // Only the instant games are rate limited, so a crash cash-out is never refused.
            if (route === slotsRoute || route === diceRoute) {
                if (now - (account.casinoLastAt || 0) < MIN_GAP_MS) throw httpError(429, 'Easy, slow down a little.');
                account.casinoLastAt = now;
            }
            await route(await deps.readJson(request).catch(() => ({})));
        } else sendJson(405, { error: 'Method not allowed.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        sendJson(error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;

    function reply(body) {
        return sendJson(200, { ...body, wallet: wallet(account, deps), stats: statsView(account), feed: casinoStore(state).feed });
    }
    async function save() { await deps.saveAccountsNow([uid]); }
    function settle(name, game, payout) {
        game.payout = payOut(account, game.stake, payout);
        if (game.payout > game.stake.amount) noteWin(state, account, name, game.stake, game.payout);
        delete games[name];
    }

    async function overviewRoute() {
        // A crash round that ran out while you were away gets settled now.
        if (games.crash) {
            const payout = resolveCrash(games.crash, now);
            if (payout !== null) { settle('crash', games.crash, payout); await save(); }
        }
        return reply({
            limits: LIMITS,
            maxMultiplier: MAX_MULTIPLIER,
            slots: { symbols: SLOT_SYMBOLS.map(({ id, three, pair }) => ({ id, three, pair })), rtp: Math.round(slotsReturn() * 1000) / 10 },
            open: {
                blackjack: games.blackjack ? showBlackjack(games.blackjack) : null,
                mines: games.mines ? showMines(games.mines) : null,
                hilo: games.hilo ? showHilo(games.hilo) : null,
                crash: games.crash ? showCrash(games.crash, now) : null
            },
            feed: casinoStore(state).feed
        });
    }

    async function slotsRoute(data) {
        const stake = takeStake(account, readBet(data), deps);
        const reels = lucky ? luckyReels() : [spinReel(), spinReel(), spinReel()];
        const multiplier = slotMultiplier(reels);
        const game = { stake };
        settle('slots', game, capPayout(stake, multiplier));
        await save();
        return reply({ reels, multiplier, payout: game.payout, bet: stake.amount, currency: stake.currency });
    }

    async function diceRoute(data) {
        const chance = Math.floor(Number(data.chance));
        if (!Number.isFinite(chance) || chance < 2 || chance > 95) throw httpError(400, 'Pick a win chance between 2% and 95%.');
        const stake = takeStake(account, readBet(data), deps);
        const rolled = roll(lucky ? chance * 100 : 10000) / 100; // 0.00 – 99.99
        const won = rolled < chance;
        const multiplier = diceMultiplier(chance);
        const game = { stake };
        settle('dice', game, won ? capPayout(stake, multiplier) : 0);
        await save();
        return reply({ rolled, chance, won, multiplier, payout: game.payout, bet: stake.amount, currency: stake.currency });
    }

    async function blackjackRoute(data) {
        const action = String(data.action || '');
        let game = games.blackjack;
        if (action === 'deal') {
            if (game) throw httpError(409, 'Finish the hand you’re playing first.');
            game = { stake: takeStake(account, readBet(data), deps), player: [drawCard(), drawCard()], dealer: [drawCard(), drawCard()], status: 'playing', doubled: false };
            games.blackjack = game;
            while (lucky && isBlackjack(game.dealer)) game.dealer = [drawCard(), drawCard()];
            const playerBj = isBlackjack(game.player);
            const dealerBj = isBlackjack(game.dealer);
            if (playerBj || dealerBj) {
                game.status = 'done';
                game.outcome = playerBj && dealerBj ? 'push' : playerBj ? 'blackjack' : 'dealer-blackjack';
                const payout = playerBj && dealerBj ? game.stake.amount : playerBj ? game.stake.amount * 2.5 : 0;
                settle('blackjack', game, payout);
            }
            await save();
            return reply({ blackjack: showBlackjack(game, game.status !== 'playing') });
        }
        if (!game || game.status !== 'playing') throw httpError(409, 'Deal a new hand first.');
        const finishHand = lucky ? luckyBlackjack : finishBlackjack;
        const nextCard = () => lucky ? luckyCard(game.player) : drawCard();
        if (action === 'hit') {
            game.player.push(nextCard());
            if (handValue(game.player).total > 21) {
                game.status = 'done';
                game.outcome = 'bust';
                settle('blackjack', game, 0);
            } else if (handValue(game.player).total === 21) {
                game.status = 'done';
                settle('blackjack', game, finishHand(game));
            }
        } else if (action === 'stand') {
            game.status = 'done';
            settle('blackjack', game, finishHand(game));
        } else if (action === 'double') {
            if (game.player.length !== 2 || game.doubled) throw httpError(409, 'You can only double on your first two cards.');
            // Doubling puts up a second, equal bet; the two are paid out as one stake.
            takeStake(account, { currency: game.stake.currency, amount: game.stake.amount }, deps);
            game.stake = { ...game.stake, amount: game.stake.amount * 2 };
            game.doubled = true;
            game.player.push(nextCard());
            game.status = 'done';
            settle('blackjack', game, finishHand(game));
        } else {
            throw httpError(400, 'Unknown move.');
        }
        await save();
        return reply({ blackjack: showBlackjack(game, game.status !== 'playing') });
    }

    async function minesRoute(data) {
        const action = String(data.action || '');
        let game = games.mines;
        if (action === 'start') {
            if (game) throw httpError(409, 'Finish your current board first.');
            const count = Math.floor(Number(data.mines));
            if (!Number.isFinite(count) || count < 1 || count > 24) throw httpError(400, 'Pick between 1 and 24 mines.');
            const stake = takeStake(account, readBet(data), deps);
            const tiles = Array.from({ length: MINE_TILES }, (_, i) => i);
            for (let i = tiles.length - 1; i > 0; i--) { const j = roll(i + 1); [tiles[i], tiles[j]] = [tiles[j], tiles[i]]; }
            game = { stake, count, layout: tiles.slice(0, count).sort((a, b) => a - b), revealed: [], status: 'playing' };
            games.mines = game;
            await save();
            return reply({ mines: showMines(game) });
        }
        if (!game || game.status !== 'playing') throw httpError(409, 'Start a new board first.');
        if (action === 'reveal') {
            const tile = Math.floor(Number(data.tile));
            if (!Number.isInteger(tile) || tile < 0 || tile >= MINE_TILES) throw httpError(400, 'That tile isn’t on the board.');
            if (game.revealed.includes(tile)) return reply({ mines: showMines(game) });
            if (lucky && game.layout.includes(tile)) dodgeMine(game, tile);
            if (game.layout.includes(tile)) {
                game.status = 'boom';
                game.boom = tile;
                settle('mines', game, 0);
            } else {
                game.revealed.push(tile);
                // Every safe tile found: cash out automatically.
                if (game.revealed.length === MINE_TILES - game.count) {
                    game.status = 'cashed';
                    settle('mines', game, capPayout(game.stake, minesMultiplier(game.count, game.revealed.length)));
                }
            }
        } else if (action === 'cashout') {
            if (!game.revealed.length) throw httpError(409, 'Reveal at least one tile first.');
            game.status = 'cashed';
            settle('mines', game, capPayout(game.stake, minesMultiplier(game.count, game.revealed.length)));
        } else {
            throw httpError(400, 'Unknown move.');
        }
        await save();
        return reply({ mines: showMines(game, game.status !== 'playing') });
    }

    async function hiloRoute(data) {
        const action = String(data.action || '');
        let game = games.hilo;
        if (action === 'start') {
            if (game) throw httpError(409, 'Finish your current run first.');
            game = { stake: takeStake(account, readBet(data), deps), card: drawCard(), history: [], fair: 1, status: 'playing' };
            games.hilo = game;
            await save();
            return reply({ hilo: showHilo(game) });
        }
        if (!game || game.status !== 'playing') throw httpError(409, 'Start a new run first.');
        if (action === 'guess') {
            const guess = data.guess === 'lower' ? 'lower' : data.guess === 'higher' ? 'higher' : null;
            if (!guess) throw httpError(400, 'Call higher or lower.');
            const chance = hiloChance(game.card.rank, guess);
            const fits = card => guess === 'higher' ? card.rank >= game.card.rank : card.rank <= game.card.rank;
            let next = game.next || drawCard();
            delete game.next;
            while (lucky && !fits(next)) next = drawCard();
            const right = fits(next);
            game.last = { from: game.card, to: next, guess, right };
            game.history.push(game.card);
            game.card = next;
            if (!right) {
                game.status = 'lost';
                settle('hilo', game, 0);
            } else {
                game.fair *= 1 / chance;
                // Past the payout cap there's nothing more to win: cash out for them.
                if (EDGE * game.fair >= MAX_MULTIPLIER) {
                    game.status = 'cashed';
                    settle('hilo', game, capPayout(game.stake, EDGE * game.fair));
                }
            }
        } else if (action === 'cashout') {
            if (!game.history.length) throw httpError(409, 'Call at least one card first.');
            game.status = 'cashed';
            settle('hilo', game, capPayout(game.stake, Math.floor(EDGE * game.fair * 100) / 100));
        } else {
            throw httpError(400, 'Unknown move.');
        }
        await save();
        return reply({ hilo: showHilo(game) });
    }

    async function crashRoute(data) {
        const action = String(data.action || '');
        let game = games.crash;
        if (action === 'start') {
            if (game) {
                const payout = resolveCrash(game, now);
                if (payout === null) throw httpError(409, 'Your rocket is still flying.');
                settle('crash', game, payout);
            }
            let auto = data.auto === undefined || data.auto === null || data.auto === '' ? null : Math.round(Number(data.auto) * 100) / 100;
            if (auto !== null && (!Number.isFinite(auto) || auto < 1.01 || auto > CRASH_CAP)) throw httpError(400, `Auto cash-out must be between 1.01x and ${CRASH_CAP}x.`);
            game = { stake: takeStake(account, readBet(data), deps), point: lucky ? CRASH_CAP : crashPoint(), startedAt: now, auto, status: 'playing', ...(lucky ? { sure: true } : {}) };
            games.crash = game;
            // A 1.00x round crashes on the spot.
            const instant = resolveCrash(game, now);
            if (instant !== null) settle('crash', game, instant);
            await save();
            return reply({ crash: showCrash(game, now) });
        }
        if (!game) throw httpError(409, 'Launch a rocket first.');
        let payout = resolveCrash(game, now);
        if (payout === null && action === 'cashout') {
            game.status = 'cashed';
            game.cashedAt = Math.min(crashAt(now - game.startedAt), game.point);
            payout = capPayout(game.stake, game.cashedAt);
        } else if (payout === null && action !== 'status') {
            throw httpError(400, 'Unknown move.');
        }
        if (payout !== null) { settle('crash', game, payout); await save(); }
        return reply({ crash: showCrash(game, now) });
    }
}

module.exports = {
    handle,
    LIMITS, MAX_MULTIPLIER, EDGE,
    SLOT_SYMBOLS, slotMultiplier, slotsReturn, spinReel,
    diceMultiplier, handValue, isBlackjack, finishBlackjack,
    minesMultiplier, hiloChance, crashPoint, crashAt, crashTime, resolveCrash, luckyBlackjack, dodgeMine,
    takeStake, payOut, readBet
};
