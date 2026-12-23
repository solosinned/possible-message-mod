const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const casino = require('../orbit-casino.js');

const PASSWORD = 'safe-password-123';

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-casino-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.equal(response.status, 201, `register ${username}`);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const call = async (method, url, body) => {
        const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, json: await res.json() };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const spendable = account => (account.xp || 0) - (account.spentXp || 0);

test('casino: every game keeps a house edge (returns 94-98%)', () => {
    const slots = casino.slotsReturn();
    assert.ok(slots > 0.94 && slots < 0.98, `slots return ${slots}`);
    assert.equal(casino.diceMultiplier(50), 1.94);
    // Mines with one tile revealed returns 97% of the fair odds.
    assert.equal(casino.minesMultiplier(1, 1), Math.floor(0.97 * 25 / 24 * 100) / 100);
    assert.ok(casino.minesMultiplier(24, 1) >= 24);
    // Crash points: at least 1x, never above the cap, and ~96% expected return at 2x.
    let wins = 0;
    for (let i = 0; i < 20000; i++) if (casino.crashPoint(i / 20000) > 2) wins++;
    assert.ok(Math.abs((wins / 20000) * 2 - 0.96) < 0.02, `crash return ${wins / 10000}`);
    assert.equal(casino.crashPoint(0), 1);
    assert.equal(casino.crashPoint(0.999999), 100);
});

test('casino: blackjack hand values count aces soft and hard', () => {
    const c = rank => ({ rank, suit: 0 });
    assert.equal(casino.handValue([c(1), c(13)]).total, 21);
    assert.ok(casino.isBlackjack([c(1), c(12)]));
    assert.equal(casino.handValue([c(1), c(1), c(9)]).total, 21);
    assert.equal(casino.handValue([c(1), c(9), c(5)]).total, 15);
});

test('casino: slots and dice take the bet and pay winnings as XP', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');
    account.xp = 50000;

    const overview = await mia.get('/api/casino');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.wallet.xp, 50000);
    assert.ok(overview.json.slots.symbols.length >= 5);

    const before = spendable(account);
    const spin = await mia.post('/api/casino/slots', { bet: 100, currency: 'xp' });
    assert.equal(spin.status, 200, JSON.stringify(spin.json));
    assert.equal(spin.json.reels.length, 3);
    assert.equal(spin.json.payout, Math.floor(100 * spin.json.multiplier));
    assert.equal(spendable(account), before - 100 + spin.json.payout);
    assert.equal(spin.json.wallet.xp, spendable(account));

    await pause(300);
    const dice = await mia.post('/api/casino/dice', { bet: 200, currency: 'xp', chance: 50 });
    assert.equal(dice.status, 200);
    assert.equal(dice.json.won, dice.json.rolled < 50);
    assert.equal(dice.json.payout, dice.json.won ? Math.floor(200 * 1.94) : 0);

    // Limits and funds are enforced.
    await pause(300);
    assert.equal((await mia.post('/api/casino/slots', { bet: 5, currency: 'xp' })).status, 400);
    await pause(300);
    assert.equal((await mia.post('/api/casino/dice', { bet: 100, currency: 'xp', chance: 99 })).status, 400);
    account.spentXp = account.xp - 50;
    await pause(300);
    assert.equal((await mia.post('/api/casino/slots', { bet: 100, currency: 'xp' })).status, 400);
});

test('casino: eddies bets charge and pay in eddies', async t => {
    const { baseUrl, state } = await startServer(t);
    const kai = await join(baseUrl, 'Kai');
    const account = state.accounts.get('kai');
    account.eddies = 1000;
    const spin = await kai.post('/api/casino/slots', { bet: 100, currency: 'eddies' });
    assert.equal(spin.status, 200);
    assert.equal(account.eddies, 900 + spin.json.payout);
    assert.equal(spin.json.wallet.eddies, account.eddies);
    account.eddies = 10;
    await pause(300);
    assert.equal((await kai.post('/api/casino/slots', { bet: 100, currency: 'eddies' })).status, 400);
});

test('casino: XP bets never raise a level or the weekly board', async t => {
    const { baseUrl, state } = await startServer(t);
    const rae = await join(baseUrl, 'Rae');
    const account = state.accounts.get('rae');
    account.xp = 20000;
    account.spentXp = 20000 - 1000;
    for (let round = 0; round < 8; round++) {
        const start = await rae.post('/api/casino/mines', { action: 'start', bet: 500, currency: 'xp', mines: 3 });
        assert.equal(start.status, 200, JSON.stringify(start.json));
        const layout = account.casino.mines.layout;
        await rae.post('/api/casino/mines', { action: 'reveal', tile: [...Array(25).keys()].find(i => !layout.includes(i)) });
        assert.equal((await rae.post('/api/casino/mines', { action: 'cashout' })).json.mines.status, 'cashed');
    }
    const each = Math.floor(500 * casino.minesMultiplier(3, 1)) - 500;
    assert.ok(each > 0);
    assert.equal(spendable(account), 1000 + each * 8, 'every win can be spent');
    assert.equal(account.xp, 20000, 'level XP is untouched');
    assert.ok(!account.weeklyXp);

    // Winnings above everything ever earned survive a visit to the shop.
    account.spentXp = -700;
    assert.equal((await rae.get('/api/shop')).json.balance, 20700);
    assert.equal(account.spentXp, -700);
});

test('casino: blackjack hides the hole card and settles a hand', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const account = state.accounts.get('ana');
    account.xp = 10000;
    for (let hand = 0; hand < 6; hand++) {
        const before = spendable(account);
        const deal = await ana.post('/api/casino/blackjack', { action: 'deal', bet: 100, currency: 'xp' });
        assert.equal(deal.status, 200, JSON.stringify(deal.json));
        let view = deal.json.blackjack;
        if (view.status === 'playing') {
            assert.equal(view.dealer.length, 1, 'only the up card is shown');
            assert.equal(view.hidden, 1);
            assert.equal(spendable(account), before - 100, 'the bet is locked while you play');
            assert.equal((await ana.post('/api/casino/blackjack', { action: 'deal', bet: 100, currency: 'xp' })).status, 409);
            view = (await ana.post('/api/casino/blackjack', { action: 'stand' })).json.blackjack;
        }
        assert.equal(view.status, 'done');
        assert.ok(view.dealer.length >= 2);
        assert.equal(spendable(account), before - 100 + view.payout);
        assert.ok(!account.casino.blackjack, 'the finished hand is cleared');
    }
});

test('casino: mines hides the board, pays on cash out, loses on a mine', async t => {
    const { baseUrl, state } = await startServer(t);
    const leo = await join(baseUrl, 'Leo');
    const account = state.accounts.get('leo');
    account.xp = 10000;
    const start = await leo.post('/api/casino/mines', { action: 'start', bet: 100, currency: 'xp', mines: 3 });
    assert.equal(start.status, 200);
    assert.equal(start.json.mines.layout, null, 'mine positions stay secret');
    const layout = account.casino.mines.layout;
    const safe = [...Array(25).keys()].filter(i => !layout.includes(i));
    await leo.post('/api/casino/mines', { action: 'reveal', tile: safe[0] });
    const second = await leo.post('/api/casino/mines', { action: 'reveal', tile: safe[1] });
    assert.equal(second.json.mines.multiplier, casino.minesMultiplier(3, 2));
    const before = spendable(account);
    const cash = await leo.post('/api/casino/mines', { action: 'cashout' });
    assert.equal(cash.json.mines.status, 'cashed');
    assert.equal(cash.json.mines.payout, Math.floor(100 * casino.minesMultiplier(3, 2)));
    assert.equal(spendable(account), before + cash.json.mines.payout);
    assert.equal(cash.json.mines.layout.length, 3, 'board is revealed at the end');

    await leo.post('/api/casino/mines', { action: 'start', bet: 100, currency: 'xp', mines: 5 });
    const boom = await leo.post('/api/casino/mines', { action: 'reveal', tile: account.casino.mines.layout[0] });
    assert.equal(boom.json.mines.status, 'boom');
    assert.equal(boom.json.mines.payout, 0);
});

test('casino: higher-or-lower and crash play through', async t => {
    const { baseUrl, state } = await startServer(t);
    const zoe = await join(baseUrl, 'Zoe');
    const account = state.accounts.get('zoe');
    account.xp = 10000;

    const run = await zoe.post('/api/casino/hilo', { action: 'start', bet: 100, currency: 'xp' });
    assert.equal(run.status, 200);
    assert.ok(run.json.hilo.options.higher > 0 && run.json.hilo.options.lower > 0);
    const rank = run.json.hilo.card.rank;
    const guess = rank <= 7 ? 'higher' : 'lower';
    const call = await zoe.post('/api/casino/hilo', { action: 'guess', guess });
    assert.equal(call.json.hilo.last.right, guess === 'higher' ? call.json.hilo.card.rank >= rank : call.json.hilo.card.rank <= rank);
    if (call.json.hilo.status === 'playing') {
        const out = await zoe.post('/api/casino/hilo', { action: 'cashout' });
        assert.equal(out.json.hilo.status, 'cashed');
        assert.ok(out.json.hilo.payout > 0);
    } else {
        assert.equal(call.json.hilo.payout, 0);
    }

    // Crash: the crash point stays hidden while flying; a 1.00x round ends at once.
    const launch = await zoe.post('/api/casino/crash', { action: 'start', bet: 100, currency: 'xp' });
    assert.equal(launch.status, 200);
    const flight = launch.json.crash;
    if (flight.status === 'playing') {
        assert.equal(flight.point, null);
        account.casino.crash.point = 50; // make sure it's still flying when we cash out
        const out = await zoe.post('/api/casino/crash', { action: 'cashout' });
        assert.equal(out.json.crash.status, 'cashed');
        assert.equal(out.json.crash.payout, Math.floor(100 * out.json.crash.cashedAt));
    } else {
        assert.equal(flight.status, 'crashed');
    }

    // Auto cash-out is honoured even if you never ask: the next look settles it.
    await zoe.post('/api/casino/crash', { action: 'start', bet: 100, currency: 'xp', auto: 1.05 });
    if (account.casino.crash) {
        account.casino.crash.point = 10;
        account.casino.crash.startedAt -= 5000;
        const look = await zoe.get('/api/casino');
        assert.equal(look.json.open.crash, null);
        assert.ok(!account.casino.crash);
    }
});
