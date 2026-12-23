'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const powers = require('../orbit-powers.js');
const casino = require('../orbit-casino.js');
const mystery = require('../orbit-mystery.js');
const arena = require('../orbit-arena.js');
const features = require('../features.js');
const toolkit = require('../orbit-toolkit.js');
const tables = require('../orbit-tables.js');

const PASSWORD = 'safe-password-123';
const ME = 'solosinned';

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-powers-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => { clearTimeout(state.mystery?.timer); return new Promise(resolve => server.close(() => resolve())); });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        state,
        join: async username => {
            const response = await fetch(`${baseUrl}/api/auth/register`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
            });
            assert.equal(response.status, 201, `register ${username}`);
            const cookie = response.headers.get('set-cookie').split(';')[0];
            const call = async (method, url, body) => {
                const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
                return { status: res.status, json: await res.json() };
            };
            const account = state.accounts.get(username.toLowerCase());
            Object.assign(account, { xp: 1e6, eddies: 1e5 });
            return { account, get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
        }
    };
}
const turnOn = (person, ...ids) => { person.account.powers = Object.fromEntries(ids.map(id => [id, true])); };

test('powers: only one account can see or change them, and they start off', async t => {
    const { join } = await startServer(t);
    const me = await join(ME), dev = await join('Devon'), ana = await join('Ana');

    const mine = (await me.get('/api/powers')).json;
    assert.equal(mine.powers.length, powers.POWERS.length);
    assert.ok(mine.powers.every(power => power.pick ? power.value === '' : power.value === false), 'everything starts off');
    assert.equal(mine.roles.length, Object.keys(mystery.ROLES).length - 1);
    assert.deepEqual((await me.get('/api/kit')).json.powers, mine);

    for (const role of ['developer', 'owner', 'co-owner', 'member']) {
        dev.account.role = role;
        const missing = await dev.get('/api/nothing-here');
        assert.deepEqual(await dev.get('/api/powers'), missing, `${role} gets the usual not-found answer`);
        assert.deepEqual(await dev.post('/api/powers', { all: true }), await dev.post('/api/nothing-here', { all: true }));
        assert.equal((await dev.get('/api/kit')).json.powers, undefined);
        // Even with the switches somehow saved on the account, nothing happens.
        dev.account.powers = Object.fromEntries(powers.POWERS.map(power => [power.id, true]));
        assert.ok(powers.POWERS.every(power => !powers.on(dev.account, power.id)));
        delete dev.account.powers;
    }
    assert.equal(ana.account.powers, undefined);

    assert.equal((await me.post('/api/powers', { id: 'nope', value: true })).status, 400);
    assert.equal((await me.post('/api/powers', { id: 'mystery-role', value: 'nope' })).status, 400);
    const one = (await me.post('/api/powers', { id: 'casino', value: true })).json;
    assert.deepEqual(one.powers.filter(power => power.value).map(power => power.id), ['casino']);
    const picked = (await me.post('/api/powers', { id: 'mystery-role', value: 'trickster' })).json.powers.find(power => power.pick);
    assert.deepEqual([picked.value, picked.valueName], ['trickster', mystery.ROLES.trickster.name]);
    assert.ok((await me.post('/api/powers', { all: true })).json.powers.every(power => power.value));
    assert.ok((await me.post('/api/powers', { all: false })).json.powers.every(power => !power.value));
});

test('casino: always win beats every game, and sight shows what is hidden', async t => {
    const { join } = await startServer(t);
    const me = await join(ME);
    const play = async (game, body) => {
        me.account.casinoLastAt = 0;
        const res = await me.post(`/api/casino/${game}`, body);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        return res.json[game] || res.json;
    };
    turnOn(me, 'casino', 'casino-sight');
    const bet = { bet: 10, currency: 'xp' };
    for (let i = 0; i < 12; i += 1) {
        assert.equal(new Set((await play('slots', bet)).reels).size, 1);
        const dice = await play('dice', { ...bet, chance: 5 });
        assert.ok(dice.payout > 10, 'dice pays');

        let hand = await play('blackjack', { ...bet, action: 'deal' });
        if (hand.status === 'playing') {
            assert.ok(hand.peek.rank >= 1, 'the hidden card is shown');
            hand = await play('blackjack', { action: i % 2 ? 'hit' : 'stand' });
            if (hand.status === 'playing') hand = await play('blackjack', { action: 'stand' });
        }
        assert.ok(hand.payout > hand.bet, `blackjack ${hand.outcome}`);
        assert.equal(hand.peek, undefined, 'nothing left to peek at once it is over');

        let run = await play('hilo', { ...bet, action: 'start' });
        for (let step = 0; step < 4; step += 1) {
            assert.ok(run.peek.rank);
            run = await play('hilo', { action: 'guess', guess: step % 2 ? 'higher' : 'lower' });
            assert.equal(run.status, 'playing');
        }
        await play('hilo', { action: 'cashout' });
    }
    // Mines: press every mine on purpose. Each one slides away.
    let board = await play('mines', { ...bet, action: 'start', mines: 5 });
    for (let step = 0; step < 6; step += 1) {
        assert.equal(board.peek.length, 5);
        board = await play('mines', { action: 'reveal', tile: board.peek[0] });
        assert.equal(board.status, 'playing');
    }
    assert.ok((await play('mines', { action: 'cashout' })).payout > 10);
    const rocket = await play('crash', { ...bet, action: 'start' });
    assert.equal(rocket.peek, 100);
    await play('crash', { action: 'cashout' });

    // Switched off, it's a normal game again.
    turnOn(me);
    assert.equal((await play('mines', { ...bet, action: 'start', mines: 24 })).peek, undefined);
    assert.equal((await me.get('/api/casino')).json.open.mines.peek, undefined);
});

test('casino: the replayed dealer hand stays a legal one', () => {
    const c = rank => ({ rank, suit: 0 });
    for (let i = 0; i < 200; i += 1) {
        const game = { stake: { amount: 10, currency: 'xp' }, player: [c(2), c(10)], dealer: [c(10), c(13)], doubled: false };
        assert.ok(casino.luckyBlackjack(game) > 10);
        assert.deepEqual(game.dealer[0], c(10), 'the card everyone saw is still there');
        assert.ok(casino.handValue(game.dealer).total > 21, 'twelve only wins when the dealer busts');
    }
});

test('Night City: roulette skips you, breach and duel paths work, prices come true, jailbreaks open', async t => {
    const { state, join } = await startServer(t);
    const me = await join(ME), ben = await join('Ben');
    turnOn(me, 'roulette', 'breach', 'exchange', 'jail', 'heist');

    for (let i = 0; i < 6; i += 1) {
        const { table: made } = (await me.post('/api/cyber/roulette/create', { ante: 50 })).json;
        let { table } = (await me.post('/api/cyber/roulette/start', { id: made.id })).json;
        while (table.status === 'playing') {
            assert.ok(table.bulletAt >= table.cylinderPos, 'the chamber with the bullet is still ahead');
            table = (await me.post('/api/cyber/roulette/pull', { id: made.id })).json.table;
        }
        assert.equal(table.winner, ME);
        assert.equal(table.bulletAt, undefined);
        me.account.rouletteAt = 0;
    }
    const plain = (await ben.post('/api/cyber/roulette/create', { ante: 50 })).json.table;
    const shot = (await ben.post('/api/cyber/roulette/start', { id: plain.id })).json.table;
    assert.equal(shot.bulletAt, undefined);

    const breach = (await me.get('/api/cyber/breach')).json;
    assert.equal(breach.peek.length, breach.target.length);
    assert.equal((await ben.get('/api/cyber/breach')).json.peek, undefined);
    const solved = await me.post('/api/cyber/breach', { path: breach.peek, cells: breach.peek });
    assert.equal(solved.status, 200, JSON.stringify(solved.json));

    const { duel } = (await me.post('/api/nexus/duels', { target: 'Ben', stake: 50 })).json;
    await ben.post(`/api/nexus/duels/${duel.id}/accept`);
    state.nexus.duels.get(duel.id).startsAt = Date.now() - 10;
    assert.equal((await ben.get(`/api/nexus/duels/${duel.id}`)).json.duel.puzzle.peek, undefined);
    const { peek } = (await me.get(`/api/nexus/duels/${duel.id}`)).json.duel.puzzle;
    assert.equal((await me.post(`/api/nexus/duels/${duel.id}/solve`, { cells: peek })).json.duel.winner, ME);

    const before = (await me.get('/api/kit/exchange')).json;
    assert.ok(before.stocks.every(stock => stock.peek.length === 10 && stock.peek.every(price => price > 0)));
    assert.ok((await ben.get('/api/kit/exchange')).json.stocks.every(stock => stock.peek === undefined));
    for (let step = 0; step < 3; step += 1) {
        state.extras.plus.exchange.at = Date.now() - toolkit.EXCHANGE_TICK_MS - 1000;
        const now = (await me.get('/api/kit/exchange')).json;
        for (const [i, stock] of now.stocks.entries()) assert.ok(Math.abs(stock.price / before.stocks[i].peek[step] - 1) < 0.01, `${stock.id} step ${step + 1}`);
    }

    for (let i = 0; i < 5; i += 1) {
        Object.assign(me.account, { jailedUntil: Date.now() + 600000, jailReason: 'heist', jailbreakTried: i > 0 });
        const tried = await me.post('/api/crime/jailbreak', { hits: 0 });
        assert.equal(tried.json.escaped, true, JSON.stringify(tried.json));
    }
});

test('Hollow Night: see every role, pick one, and survive the night', async t => {
    const { state, join } = await startServer(t);
    const people = [];
    for (const name of [ME, 'Ben', 'Cal', 'Dee', 'Eve']) people.push(await join(name));
    const [me, ...others] = people;
    turnOn(me, 'mystery-sight', 'mystery-shield');
    me.account.powers['mystery-role'] = 'villager';
    await me.post('/api/mystery/open', {});
    for (const person of others) assert.equal((await person.post('/api/mystery/join')).status, 200);
    assert.equal((await me.post('/api/mystery/start')).status, 200);

    const { game } = state.mystery;
    const mine = game.players.find(player => player.id === ME);
    assert.equal(mine.role, 'villager');
    const seen = (await me.get('/api/mystery')).json.game;
    assert.ok(seen.players.every(player => player.role?.name), 'every role shows');
    const theirs = (await others[0].get('/api/mystery')).json.game;
    assert.equal(theirs.players.find(player => player.id === ME).role ?? null, null);

    // The Lord goes for them, and the night runs out.
    const lord = game.players.find(player => player.role === 'hollowlord');
    game.actions = { [lord.id]: ME };
    game.endsAt = Date.now() - 1;
    mystery.tick(state, state.nexusDeps);
    assert.notEqual(game.phase, 'night');
    assert.equal(mine.alive, true);
});

test('Hollow Night: a picked role keeps the sides even', () => {
    const count = roles => roles.filter(role => mystery.ROLES[role].faction === 'hollow').length;
    for (const { id: role } of mystery.pickableRoles()) {
        for (let players = mystery.MIN_PLAYERS; players <= mystery.MAX_PLAYERS; players += 3) {
            const roles = mystery.roleList(players, Math.random), hollow = count(roles);
            mystery.dealPicked(roles, 2, role);
            assert.equal(roles[2], mystery.ROLES[role].faction === 'hollow' && !roles.includes(role) ? 'hollowlord' : role, `${role} with ${players}`);
            assert.equal(roles.length, players);
            assert.equal(count(roles), hollow);
            assert.ok(roles.includes('hollowlord') && roles.includes('constable') && roles.includes('physician'));
        }
    }
});

test('fights: the favored side wins, even against far stronger balls', () => {
    const plain = Object.keys(arena.BALLS).filter(id => !arena.BALLS[id].devOnly && !arena.BALLS[id].hidden);
    for (let i = 0; i < 12; i += 1) {
        const weak = [{ type: plain[i % plain.length], hp: 40, power: 0.5 }], strong = [{ type: 'solosinned', hp: 900, power: 2 }];
        const favor = i % 2;
        const { fight } = arena.runFight(favor ? [strong, weak] : [weak, strong], { size: 1000, maxSeconds: 60 }, favor);
        assert.equal(fight.winner, favor, `round ${i}`);
    }
    // Two balls that can't hurt each other: the last push also wins when time runs out.
    const still = [[{ type: 'blade', hp: 500, power: 0.0001 }], [{ type: 'blade', hp: 500, power: 0.0001 }]];
    const pushed = { size: 1000, maxSeconds: 5 };
    for (const favor of [0, 1]) for (let seed = 0; seed < 8; seed += 1) {
        const fight = arena.simulateFight(still, seed, { ...pushed, favor });
        assert.deepEqual([fight.timeout, fight.winner], [true, favor]);
    }
    // A saved fight plays back with the same ending.
    const { fight, seed, sides, options } = arena.runFight([[{ type: 'medic', hp: 1, power: 0.01 }], [{ type: 'solosinned', hp: 900, power: 5 }]], pushed, 0);
    const again = arena.simulateFight(sides, seed, options);
    assert.deepEqual([again.winner, again.frames.length], [0, fight.frames.length]);
});

test('fights: your bets win, but your own fights stay fair', async t => {
    const { state, join } = await startServer(t);
    const me = await join(ME), ben = await join('Ben'), cat = await join('Cat');
    assert.equal(powers.POWERS.some(power => power.id === 'arena'), false);
    assert.equal((await me.post('/api/powers', { id: 'arena', value: true })).status, 400);
    assert.equal((await me.post('/api/powers', { all: true })).status, 200);

    // Every power on, with a weak ball against the strongest one: they lose like anyone would.
    Object.assign(me.account, { role: 'developer', arenaBall: 'medic' });
    const { battle } = (await me.post('/api/arena/challenge', { username: 'Orbit', botBall: 'solosinned' })).json;
    assert.deepEqual(battle.players.map(player => player.ball), ['medic', 'solosinned']);
    assert.equal(battle.winner, 1);

    // Someone else's fight, with a bet on the side that would normally lose.
    Object.assign(ben.account, { arenaBall: 'medic' });
    Object.assign(cat.account, { arenaBall: 'solosinned', role: 'developer' });
    for (const person of [ben, cat]) person.account.createdAt = new Date(Date.now() - 30 * 86400000).toISOString();
    assert.equal((await ben.post('/api/arena/challenge', { username: 'Cat', channel: 'general' })).json.pending, true);
    const [id] = state.arena.challenges.keys();
    assert.equal((await me.post(`/api/arena/bets/${id}`, { side: 'from', amount: 50 })).status, 200);
    state.arena.challenges.get(id).opens = Date.now();
    const accepted = await cat.post(`/api/arena/challenges/${id}/accept`);
    assert.ok(accepted.status < 300, JSON.stringify(accepted.json));
    assert.deepEqual(accepted.json.battle.players.map(player => player.ball), ['medic', 'solosinned']);
    assert.equal(accepted.json.battle.winner, 0);
});

test('quick games: mines, votes, the word, the fish and secrets', async t => {
    const { state, join } = await startServer(t);
    const me = await join(ME), ben = await join('Ben');
    turnOn(me, 'minefield', 'vote', 'decoder', 'fishing', 'secrets', 'boxes', 'sketch');

    const field = (await me.get('/api/parlor/field')).json;
    const mines = new Set(field.peek);
    const safe = Array.from({ length: field.cells.length }, (_, cell) => cell).filter(cell => !mines.has(cell));
    let last;
    for (let i = 0; i < safe.length && !last?.over; i += 8) last = (await me.post('/api/parlor/field', { day: field.day, cells: safe.slice(i, i + 8) })).json;
    assert.equal(last.over, 'won');
    assert.equal(last.peek, undefined);
    assert.equal((await ben.get('/api/parlor/field')).json.peek, undefined);

    await ben.post('/api/parlor/vote', { side: 'b' });
    assert.deepEqual((await me.get('/api/parlor/vote')).json.peek, [0, 1]);
    const cat = await join('Cat');
    assert.equal((await cat.get('/api/parlor/vote')).json.peek, undefined);

    const { peek: word } = (await me.get('/api/kit/decoder')).json;
    assert.equal((await ben.get('/api/kit/decoder')).json.peek, undefined);
    const guessed = (await me.post('/api/kit/decoder', { guess: word })).json;
    assert.equal(guessed.done, true);
    assert.equal(guessed.peek, undefined);

    const bait = (await me.get('/api/play/dock')).json.bait.left;
    const { cast } = (await me.post('/api/play/dock/cast', { hour: 12 })).json;
    const { caught } = (await me.post('/api/play/dock/reel', { id: cast.id })).json;
    assert.equal(caught.rarity, 'legendary');
    assert.equal((await me.get('/api/play/dock')).json.bait.left, bait);

    const hunt = (await me.get('/api/secrets')).json.secrets, open = hunt.filter(secret => secret.claimable);
    assert.ok(open.length > 3 && open.every(secret => secret.name !== '???'));
    assert.equal((await me.post('/api/secrets/claim', { id: open[0].id })).status, 200);
    assert.ok((await ben.get('/api/secrets')).json.secrets.every(secret => secret.claimable === undefined));

    for (let i = 0; i < 12; i += 1) {
        const box = await me.post('/api/fun/mystery-box');
        assert.equal(box.status, 200, JSON.stringify(box.json));
        assert.ok(box.json.prize.kind === 'item' || box.json.prize.xp === 600);
    }
    assert.equal(state.accounts.get('ben').powers, undefined);
});

test('chat: rigged rolls, flips and wheels land where asked, and only with the power', async t => {
    for (const [text, sum] of [['/roll 20 = 7', 7], ['/roll 3d6 = 18', 18], ['/roll 4d6=4', 4], ['/roll d100 = 42', 42]]) {
        for (let i = 0; i < 20; i += 1) {
            const { game } = features.runCommand(text, { rig: true });
            const { rolls } = game;
            assert.equal(rolls.reduce((total, value) => total + value, 0), sum, text);
            assert.ok(rolls.every(value => value >= 1), text);
        }
    }
    const wheel = features.runCommand('/wheel pizza, tacos*, sushi', { rig: true }).game;
    assert.deepEqual([wheel.options, wheel.options[wheel.index]], [['pizza', 'tacos', 'sushi'], 'tacos']);
    for (let i = 0; i < 20; i += 1) assert.match(JSON.stringify(features.runCommand('/flip tails', { rig: true })), /Tails/);
    const fair = new Set(Array.from({ length: 60 }, () => JSON.stringify(features.runCommand('/flip tails')).includes('Tails')));
    assert.equal(fair.size, 2, 'without the power it is still a coin flip');

    const { join } = await startServer(t);
    const me = await join(ME), ben = await join('Ben'), cat = await join('Cat');
    turnOn(me, 'trivia');
    const started = await ben.post('/api/messages', { channel: 'general', content: '/trivia' });
    assert.ok(started.status < 300, JSON.stringify(started.json));
    const round = async person => (await person.get('/api/messages?channel=general')).json.messages.find(message => message.trivia)?.trivia;
    const mine = await round(me);
    assert.equal(typeof mine.peek, 'number');
    assert.equal(mine.answer, null);
    assert.equal((await round(cat)).peek, undefined);
});

test('four in a row: the hints find wins and blocks', async t => {
    const drop = (columns, board = tables.newFour().board) => columns.reduce((now, col, i) => tables.dropFour(now, col, i % 2).board, board);
    // Three in a row for the first player, and it's their turn.
    const win = tables.fourHints(drop([0, 0, 1, 1, 2, 2]), 0);
    assert.deepEqual([win[0].move, win[0].mate, win[0].text], [3, 1, 'Column 4']);
    // The other side is about to do it: every other column loses next turn.
    const block = tables.fourHints(drop([0, 6, 1, 6, 2]), 1);
    assert.equal(block[0].move, 3);
    assert.ok(block.slice(1).every(move => move.mate === -1), JSON.stringify(block));

    const { join } = await startServer(t);
    const me = await join(ME), ben = await join('Ben');
    const { game } = (await me.post('/api/play/tables/challenge', { username: 'Ben', game: 'four', stake: 0, first: 'me' })).json;
    await ben.post(`/api/play/tables/${game.id}/accept`);
    const hint = await me.get(`/api/play/tables/${game.id}/hint`);
    assert.equal(hint.status, 200);
    assert.equal(hint.json.moves.length, 3);
    assert.equal((await ben.get(`/api/play/tables/${game.id}`)).json.game.hints, undefined);
    assert.equal((await ben.get(`/api/play/tables/${game.id}/hint`)).status, 404);
});
