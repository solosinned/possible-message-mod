// The comeback event, ball races and ball trips.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer, runScheduledWork } = require('../bot.js');
const arena = require('../orbit-arena.js');
const comeback = require('../orbit-comeback.js');
const features = require('../features.js');
const races = require('../orbit-races.js');
const track = require('../orbit-track.js');
const trips = require('../orbit-trips.js');

const PASSWORD = 'safe-password-123';
const DAY = 86400000;

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-comeback-'));
        t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    }
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    const closed = new Promise(resolve => { server.once('close', resolve); });
    t.after(() => new Promise(resolve => { features.setStreakPause(null); if (!server.listening) return resolve(); server.close(() => resolve()); }));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state, directory, close: () => new Promise(resolve => server.close(() => resolve())).then(() => closed) };
}
function client(baseUrl, cookie) {
    const call = async (method, url, body) => {
        const response = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: response.status, json: await response.json().catch(() => null) };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
}
async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD, acceptRules: true }) });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}
const texts = async (who, channel = 'general') => (await who.get(`/api/messages?channel=${channel}&after=0`)).json.messages;
const old = (state, ...names) => { for (const name of names) state.accounts.get(name).createdAt = '2026-09-01T10:00:00.000Z'; };

test('a site nobody used before the outage never starts the comeback', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    await comeback.tick(state, state.nexusDeps);
    assert.equal(state.extras.plus.comeback, undefined);
    assert.deepEqual((await ana.get('/api/comeback')).json, { active: false });
    assert.equal((await ana.post('/api/comeback/crate')).status, 409);
    assert.equal(comeback.power(state, 'ana', 'chat'), 0);
    const script = await fetch(`${baseUrl}/back-online.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
});

test('starting puts right what the outage broke, once', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    for (const name of ['Bob', 'Cat', 'Dan']) await join(baseUrl, name);
    old(state, 'ana', 'bob', 'cat');
    const now = Date.now(), plus = state.extras.plus, acc = name => state.accounts.get(name);
    acc('ana').loan = { principal: 100, owed: 120, takenAt: 1, dueAt: Date.UTC(2026, 11, 28), defaulted: false };
    // Already hunted down by the bank, which puts a price on them and locks them up.
    acc('bob').loan = { principal: 500, owed: 600, takenAt: 1, dueAt: Date.UTC(2026, 11, 27), defaulted: true, defaultedAt: 5 };
    Object.assign(acc('bob'), { jailedUntil: now + 9e6, jailReason: 'Didn’t pay back a loan' });
    plus.bounties = { nextId: 2, items: [{ id: 1, target: 'bob', amount: 600, status: 'open', bank: true, by: 'Orbit Bank' }], records: {} };
    // This one gave up on paying long before: that's on them.
    acc('cat').loan = { principal: 500, owed: 600, takenAt: 1, dueAt: Date.UTC(2026, 10, 2), defaulted: true };
    acc('ana').dock = { pet: { kind: 'cat', name: 'Mo', full: 3, fedAt: now - 9 * DAY, xp: 0 } };
    plus.tables = { games: [{ id: 'a'.repeat(12), status: 'on', kind: 'chess', players: ['ana', 'bob'], movedAt: now - 9 * DAY, createdAt: now - 12 * DAY, moves: [1, 2], turn: 0 }] };
    Object.assign(acc('ana').streak ||= {}, { count: 12, best: 12, lastDay: '2026-12-26' });
    Object.assign(acc('bob').streak ||= {}, { count: 30, best: 30, lastDay: '2026-12-20' });

    await runScheduledWork(state);
    assert.ok(acc('ana').loan.dueAt > now + 2.9 * DAY);
    assert.equal(acc('bob').loan.defaulted, false);
    assert.equal(acc('bob').jailedUntil, 0);
    assert.equal(plus.bounties.items[0].status, 'cancelled');
    assert.equal(acc('cat').loan.defaulted, true, 'an old default stays');
    assert.equal(acc('ana').dock.pet.full, 100);
    assert.ok(plus.tables.games.find(game => game.status === 'on' && game.movedAt >= now), 'the chess clock starts over instead of running out');
    assert.equal(features.currentStreak(acc('ana')), 12, 'a streak that was alive carries on');
    assert.equal(features.currentStreak(acc('bob')), 0, 'one that had already ended does not');
    assert.equal((await texts(ana)).filter(message => /back online/i.test(message.content)).length, 1);

    acc('ana').dock.pet.full = 50;
    await runScheduledWork(state);
    assert.equal(acc('ana').dock.pet.full, 50, 'it only happens once');
    assert.equal((await texts(ana)).filter(message => /back online/i.test(message.content)).length, 1);
});

test('the crate opens once, only for people from before, and everything in it works', async t => {
    const { baseUrl, state, directory, close } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    old(state, 'ana');
    await comeback.tick(state, state.nexusDeps);
    await new Promise(resolve => setTimeout(resolve, 5));
    const newbie = await join(baseUrl, 'Newbie');
    assert.equal((await newbie.post('/api/arena/ball', { ball: 'outage' })).status, 403, 'nobody has the ball without a crate');
    assert.equal((await newbie.post('/api/comeback/crate')).status, 403);
    assert.equal((await ana.get('/api/comeback')).json.crate.ready, true);
    const before = state.accounts.get('ana').eddies || 0;
    const [first, second] = await Promise.all([ana.post('/api/comeback/crate'), ana.post('/api/comeback/crate')]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409], 'clicking twice only opens one');
    const opened = first.status === 200 ? first.json : second.json;
    assert.deepEqual(opened.rewards.map(item => item.kind), ['eddies', 'ball', 'style', 'badge']);
    assert.equal(state.accounts.get('ana').eddies, before + comeback.CRATE_EDDIES);
    assert.equal((await ana.post('/api/arena/ball', { ball: 'outage' })).status, 200);
    assert.equal((await ana.post('/api/style/wear', { kind: 'trail', id: 'static' })).status, 200);
    assert.equal((await newbie.post('/api/style/wear', { kind: 'trail', id: 'static' })).status, 403);
    assert.equal((await newbie.post('/api/style/buy', { key: 'trail:static' })).status, 403, 'it can’t be bought');
    assert.ok(state.accounts.get('ana').owned.includes('badge-survivor'));
    // It isn't handed out to bots, eggs or the fusion lab.
    assert.ok(!arena.NORMAL_BALLS().includes('outage'));
    assert.ok(!(await newbie.get('/api/arena')).json.balls.some(ball => ball.id === 'outage'));
    assert.ok((await ana.get('/api/arena')).json.balls.some(ball => ball.id === 'outage'));

    await close();
    const again = await startServer(t, directory);
    assert.ok(again.state.extras.plus.comeback.crates.ana, 'remembered after a restart');
    assert.deepEqual(again.state.accounts.get('ana').devBalls, ['outage']);
});

test('one gift a day, seven in all, with the last one worth waiting for', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    old(state, 'ana');
    await comeback.tick(state, state.nexusDeps);
    for (let n = 0; n < comeback.GIFTS.length; n++) {
        const result = await ana.post('/api/comeback/gift');
        assert.equal(result.status, 200, `gift ${n + 1}: ${result.json?.error}`);
        assert.ok(result.json.rewards.length);
        assert.equal((await ana.post('/api/comeback/gift')).status, 409);
        state.extras.plus.comeback.gifts.ana.day = '2026-01-01';
    }
    assert.equal((await ana.post('/api/comeback/gift')).status, 409, 'there is no eighth');
    const owned = state.extras.plus.ballStyles.ana.owned;
    assert.ok(owned.includes('hat:hardhat'));
    assert.equal(new Set(owned).size, owned.length);
    assert.equal(owned.length, 3);
    state.extras.plus.comeback.endsAt = Date.now() - 1;
    state.extras.plus.comeback.gifts = {};
    assert.equal((await ana.post('/api/comeback/gift')).status, 409, 'nothing after it ends');
});

test('everyone’s activity lights up the city, with a daily limit each', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana'), bob = await join(baseUrl, 'Bob'), gho = await join(baseUrl, 'Gho');
    old(state, 'ana', 'bob', 'gho');
    state.accounts.get('gho').ghosted = true;
    await comeback.tick(state, state.nexusDeps);
    const grid = state.extras.plus.comeback.grid;
    await ana.post('/api/messages', { channel: 'general', content: 'hello again' });
    await ana.post('/api/messages', { channel: 'general', content: 'still here' });
    await gho.post('/api/messages', { channel: 'general', content: 'boo' });
    assert.equal(grid.by.ana, comeback.WATTS.chat, 'only one message a minute counts');
    assert.equal(grid.by.gho, undefined);
    for (let n = 0; n < 100; n++) comeback.power(state, 'ana', 'fight');
    assert.equal(grid.by.ana, comeback.DAILY_WATTS);
    assert.equal((await ana.post('/api/comeback/district', { id: 'streets' })).status, 409, 'still dark');
    grid.watts = Math.ceil(grid.target * 0.25) - 1;
    comeback.power(state, 'bob', 'race');
    assert.deepEqual(grid.lit, ['streets']);
    assert.equal((await bob.post('/api/comeback/district', { id: 'streets' })).status, 403, 'six watts isn’t enough');
    const had = state.accounts.get('ana').eddies || 0;
    assert.equal((await ana.post('/api/comeback/district', { id: 'streets' })).status, 200);
    assert.equal(state.accounts.get('ana').eddies, had + 750);
    assert.equal((await ana.post('/api/comeback/district', { id: 'streets' })).status, 409);
    grid.watts = grid.target - 1;
    comeback.power(state, 'bob', 'trip');
    assert.equal(grid.lit.length, 4);
    assert.equal(grid.watts, grid.target);
    const last = await ana.post('/api/comeback/district', { id: 'city' });
    assert.ok(last.json.rewards.some(item => item.key === 'entrance:poweron'));
    assert.equal((await ana.post('/api/comeback/manage', { action: 'end' })).status, 403);
    state.accounts.get('bob').role = 'developer';
    assert.equal((await bob.post('/api/comeback/manage', { action: 'end' })).json.running, false);
    assert.equal((await bob.post('/api/comeback/manage', { action: 'extend' })).json.running, true);
});

test('a claim that can’t be saved gives nothing and can be tried again', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    old(state, 'ana');
    await comeback.tick(state, state.nexusDeps);
    const save = state.nexusDeps.saveAccountsNow, had = state.accounts.get('ana').eddies;
    state.nexusDeps.saveAccountsNow = async () => { throw new Error('database is away'); };
    assert.equal((await ana.post('/api/comeback/crate')).status, 500);
    assert.equal(state.accounts.get('ana').eddies, had);
    assert.equal(state.accounts.get('ana').devBalls, undefined);
    assert.equal(state.extras.plus.comeback.crates.ana, undefined);
    state.nexusDeps.saveAccountsNow = save;
    assert.equal((await ana.post('/api/comeback/crate')).status, 200);
});

test('a race always finishes, plays back the same and only uses real numbers', () => {
    for (const seed of [1, 22, 333, 4444, 55555]) {
        const run = track.race(seed);
        assert.equal(new Set(run.order).size, 8);
        assert.ok(run.frames.every(frame => frame.length === 16 && frame.every(Number.isFinite)));
        assert.ok(run.frames.every(frame => frame.every((v, n) => n % 2 || (v >= 0 && v <= track.WIDTH))), 'nobody leaves the track');
        assert.ok(run.seconds > 12 && run.seconds < 70, `${run.seconds}s`);
        const [a, b, c] = run.order.map(lane => run.times[lane]);
        assert.ok(a <= b && b <= c);
        assert.deepEqual(track.race(seed).frames, run.frames);
    }
});

test('a race takes bets and riders, pays once, and keeps private channels private', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana'), bob = await join(baseUrl, 'Bob'), cat = await join(baseUrl, 'Cat');
    for (const name of ['ana', 'bob', 'cat']) state.accounts.get(name).eddies = 1000;
    assert.equal((await ana.post('/api/races', {})).status, 400, 'needs a channel');
    const made = await ana.post('/api/races', { channel: 'general' });
    assert.equal(made.status, 200);
    const { id } = made.json.race;
    assert.equal(made.json.race.lanes[0].username, 'Ana');
    assert.ok((await texts(bob)).some(message => message.raceId === id));
    assert.equal((await bob.post('/api/races', { channel: 'general' })).status, 409, 'one at a time in a channel');
    assert.equal((await bob.post(`/api/races/${id}/bet`, { lane: 1, amount: 200 })).status, 200);
    assert.equal(state.accounts.get('bob').eddies, 800);
    assert.equal((await bob.post(`/api/races/${id}/bet`, { lane: 2, amount: 200 })).status, 409, 'one bet each');
    for (const amount of [1, 5000, 'x', -50]) assert.equal((await cat.post(`/api/races/${id}/bet`, { lane: 1, amount })).status, 400);
    assert.equal((await cat.post(`/api/races/${id}/bet`, { lane: 9, amount: 100 })).status, 400);
    const joined = await cat.post(`/api/races/${id}/join`);
    assert.equal(joined.json.race.lanes.findIndex(lane => lane.username === 'Cat'), 2, 'skips the lane someone bet on');
    assert.equal((await cat.post(`/api/races/${id}/join`)).status, 409);
    assert.ok(joined.json.race.lanes.every((lane, n) => lane.username || n === 1 || lane.name !== joined.json.race.lanes[2].name), 'no house ball that looks like theirs');
    assert.equal((await ana.get(`/api/races/${id}/run`)).status, 409, 'nothing to see before it starts');

    const race = races.races(state).get(id);
    await races.start(state, race);
    assert.equal((await cat.post(`/api/races/${id}/bet`, { lane: 1, amount: 100 })).status, 409, 'too late');
    const run = (await ana.get(`/api/races/${id}/run`)).json;
    assert.equal(run.frames.length, race.result.frames.length);
    assert.equal((await ana.get(`/api/races/${id}`)).json.race.order, null, 'the result stays hidden until it’s over');
    race.result.order = [1, 0, 2, 3, 4, 5, 6, 7];
    await Promise.all([races.finish(state, race), races.finish(state, race)]);
    assert.equal(state.accounts.get('bob').eddies, 800 + 200 * races.PAYS);
    assert.equal(state.accounts.get('ana').eddies, 1000 + races.PRIZES[1]);
    assert.equal(state.accounts.get('cat').eddies, 1000 + races.PRIZES[2]);
    assert.deepEqual(state.extras.plus.races.open, {});
    assert.deepEqual((await ana.get(`/api/races/${id}`)).json.race.order, race.result.order);
});

test('bets on a race that a restart cut short come back', async t => {
    const { baseUrl, state, directory, close } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    state.accounts.get('ana').eddies = 1000;
    const { race } = (await ana.post('/api/races', { channel: 'general' })).json;
    await ana.post(`/api/races/${race.id}/bet`, { lane: 3, amount: 400 });
    clearTimeout(races.races(state).get(race.id).timer);
    await close();
    const again = await startServer(t, directory);
    assert.equal(again.state.accounts.get('ana').eddies, 600);
    await runScheduledWork(again.state);
    assert.equal(again.state.accounts.get('ana').eddies, 1000);
    await runScheduledWork(again.state);
    assert.equal(again.state.accounts.get('ana').eddies, 1000, 'only once');
});

test('a trip comes back with something, and a full shelf pays out', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    assert.equal((await ana.post('/api/trips/send', { place: 'nowhere' })).status, 400);
    assert.equal((await ana.post('/api/trips/send', { place: 'edge', ball: 'solosinned' })).status, 403);
    assert.equal((await ana.post('/api/trips/welcome')).status, 409);
    const sent = await ana.post('/api/trips/send', { place: 'edge', ball: 'blade' });
    assert.equal(sent.json.trip.place, 'edge');
    assert.ok(sent.json.places.every(place => place.items.every(item => !item.name)), 'what’s out there is a surprise');
    assert.equal((await ana.post('/api/trips/send', { place: 'arcade' })).status, 409, 'one at a time');
    assert.equal((await ana.post('/api/trips/welcome')).status, 409, 'not back yet');
    const mine = () => state.extras.plus.trips.ana, had = state.accounts.get('ana').eddies || 0;
    mine().trip.backAt = Date.now() - 1;
    await trips.tick(state, state.nexusDeps);
    assert.equal(mine().trip.told, true);
    const { result } = (await ana.post('/api/trips/welcome')).json;
    assert.equal(result.story.length, 3);
    assert.equal(new Set(result.story).size, 3);
    assert.ok(result.story.every(line => !line.includes('{b}')));
    assert.ok(result.item.isNew, 'the edge always has something');
    assert.equal(state.accounts.get('ana').eddies, had + result.eddies);
    assert.equal((await ana.post('/api/trips/welcome')).status, 409);

    // One short of everything there is.
    const keys = Object.keys(trips.ITEMS), edge = keys.filter(key => key.startsWith('edge.'));
    for (let tries = 0; !mine().sets.includes('edge') && tries < 200; tries++) {
        Object.assign(mine(), { shelf: Object.fromEntries(keys.filter(key => key !== edge[1]).map(key => [key, 1])), sets: ['arcade', 'market', 'harbour', 'desert', 'station'], trip: { place: 'edge', ball: 'blade', startedAt: 0, backAt: 1 } });
        const last = (await ana.post('/api/trips/welcome')).json;
        if (mine().sets.includes('edge')) { assert.equal(last.result.set.bonus, trips.SET_BONUS); assert.equal(last.result.helmet, true); assert.equal(last.found, trips.TOTAL); }
    }
    assert.ok(state.extras.plus.ballStyles.ana.owned.includes('hat:astronaut'));
    const { shelf } = (await ana.get('/api/trips/shelf/Ana')).json;
    assert.equal(shelf.found, trips.TOTAL);
    assert.equal(shelf.best[0].rarity, 'legendary');
});
