const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const arena = require('../orbit-arena.js');
const colosseum = require('../orbit-colosseum.js');

const PASSWORD = 'safe-password-123';

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-colosseum-'));
        t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    }
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    const closed = new Promise(resolve => { server.once('close', resolve); });
    t.after(() => new Promise(resolve => { if (!server.listening) return resolve(); server.close(() => resolve()); }));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state, server, directory, close: () => new Promise(resolve => server.close(() => resolve())).then(() => closed) };
}

function client(baseUrl, cookie) {
    const call = async (method, url, body) => {
        const response = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        return { status: response.status, json, text };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body), del: (url, body = {}) => call('DELETE', url, body) };
}

async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}

test('saved sections (IP bans, contracts, replays) survive a restart', async t => {
    const first = await startServer(t);
    first.state.extras.plus.ipBans = [{ userId: 'troll', hashes: ['abc'], at: 1 }];
    first.state.extras.plus.contracts = { items: [{ id: 'c1', reward: 500 }] };
    first.state.extras.plus.replays = { items: [] };
    await first.state.funDeps.saveExtras(first.state);
    await first.close();
    const second = await startServer(t, first.directory);
    assert.deepEqual(second.state.extras.plus.ipBans, [{ userId: 'troll', hashes: ['abc'], at: 1 }]);
    assert.equal(second.state.extras.plus.contracts.items[0].reward, 500);
    assert.ok(second.state.extras.plus.replays);
});

test('hazards change the fight but replay exactly, and calm changes nothing', () => {
    const sides = [[{ type: 'blade' }], [{ type: 'thorn' }]];
    const plain = arena.simulateFight(sides, 99);
    const calm = arena.simulateFight(sides, 99, { hazard: 'calm' });
    assert.equal(JSON.stringify(calm.frames), JSON.stringify(plain.frames));
    assert.equal(calm.hazard, null);
    for (const id of ['lava', 'zerog', 'shrink', 'storm', 'bumpers']) {
        const a = arena.simulateFight(sides, 99, { hazard: id });
        const b = arena.simulateFight(sides, 99, { hazard: id });
        assert.equal(JSON.stringify(a.frames), JSON.stringify(b.frames), `${id} is deterministic`);
        assert.equal(a.hazard.id, id);
    }
    const lava = arena.simulateFight(sides, 5, { hazard: 'lava' });
    assert.ok(lava.hazard.pools.length >= 1);
    const shrink = arena.simulateFight(sides, 5, { hazard: 'shrink', maxSeconds: 30 });
    assert.ok(shrink.frames.some(frame => frame.w > 0), 'walls close in');
    const storm = arena.simulateFight(sides, 5, { hazard: 'storm' });
    assert.ok(storm.frames.some(frame => frame.o.some(object => object[0] === 90)), 'storm warnings are recorded');
});

test('the arena reports today’s hazard and the director can force one', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    let res = await ana.get('/api/arena');
    assert.equal(res.status, 200);
    assert.ok(arena.HAZARD_IDS.includes(res.json.hazard.id));
    arena.setHazardOverride(state, 'storm', Date.now() + 60000);
    res = await ana.get('/api/arena');
    assert.equal(res.json.hazard.id, 'storm');
    assert.equal(res.json.hazard.forced, true);
    assert.equal(arena.currentHazard(state).id, 'storm');
    arena.setHazardOverride(state, 'calm', Date.now() - 1);
    assert.notEqual(arena.currentHazard(state).forced, true, 'an expired override falls back to the daily pick');
});

test('replays save, replay the same fight, share to chat, and stay private for practice', async t => {
    const { baseUrl } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    const fight = await ana.post('/api/arena/challenge', { username: 'Orbit' });
    assert.equal(fight.status, 200);
    const battleId = fight.json.battle.id;
    const original = await ana.get(`/api/arena/battles/${battleId}`);
    let res = await ben.post('/api/colosseum/replays', { battleId });
    assert.equal(res.status, 403, 'someone else’s practice fight');
    res = await ana.post('/api/colosseum/replays', { battleId, title: '  My   best fight  ' });
    assert.equal(res.status, 201);
    assert.equal(res.json.replay.title, 'My best fight');
    const id = res.json.replay.id;
    res = await ana.post('/api/colosseum/replays', { battleId });
    assert.equal(res.status, 409);
    res = await ben.get(`/api/colosseum/replays/${id}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.battle.replay, true);
    assert.equal(JSON.stringify(res.json.battle.fight.frames), JSON.stringify(original.json.battle.fight.frames), 'the replay is the same fight');
    res = await ana.get('/api/colosseum/replays?tab=top');
    assert.equal(res.json.replays[0].views, 1, 'Ben’s view counted');
    res = await ana.get('/api/colosseum/replays?tab=mine');
    assert.equal(res.json.replays.length, 1);
    assert.equal(res.json.replays[0].mine, true);
    res = await ben.post(`/api/colosseum/replays/${id}/share`, { channelId: 'general' });
    assert.equal(res.status, 201);
    res = await ben.post(`/api/colosseum/replays/${id}/share`, { channelId: 'general' });
    assert.equal(res.status, 429);
    const messages = await ana.get('/api/messages?channel=general');
    assert.ok(messages.json.messages.some(message => message.replayId === id));
    res = await ben.del(`/api/colosseum/replays/${id}`);
    assert.equal(res.status, 403);
    res = await ana.del(`/api/colosseum/replays/${id}`);
    assert.equal(res.status, 200);
    res = await ana.get(`/api/colosseum/replays/${id}`);
    assert.equal(res.status, 404);
});

test('the fusion lab makes a hybrid you can equip and fight with, and scrapping retires it', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    let res = await ana.get('/api/colosseum/fusion');
    assert.equal(res.status, 200);
    assert.equal(res.json.balls.length, 38);
    res = await ana.post('/api/colosseum/fusion', { a: 'blade', b: 'medic', name: 'Saint Edge' });
    assert.equal(res.status, 400, 'no eddies yet');
    const account = state.accounts.get('ana');
    account.eddies = 5000;
    account.xp = 2000;
    res = await ana.post('/api/colosseum/fusion', { a: 'blade', b: 'blade', name: 'Twin' });
    assert.equal(res.status, 400);
    res = await ana.post('/api/colosseum/fusion', { a: 'blade', b: 'overlord', name: 'Cheat' });
    assert.equal(res.status, 403, 'dev balls can’t be fused without permission');
    res = await ana.post('/api/colosseum/fusion', { a: 'blade', b: 'medic', name: 'Blade' });
    assert.equal(res.status, 409, 'name taken');
    res = await ana.post('/api/colosseum/fusion', { a: 'blade', b: 'medic', name: 'Saint Edge', icon: 'b' });
    assert.equal(res.status, 201);
    const hybrid = res.json.hybrid;
    assert.match(hybrid.id, /^hy-[a-f0-9]{6}$/);
    assert.deepEqual(hybrid.abilities, ['blade', 'medic']);
    assert.equal(hybrid.icon, arena.BALLS.medic.icon);
    assert.equal(res.json.eddies, 4000);
    assert.equal(account.spentXp, 300);
    // Only Ana can use it.
    res = await ben.post('/api/arena/ball', { ball: hybrid.id });
    assert.equal(res.status, 403);
    res = await ana.post('/api/arena/ball', { ball: hybrid.id });
    assert.equal(res.status, 200);
    res = await ana.get('/api/arena');
    assert.ok(res.json.balls.some(ball => ball.id === hybrid.id), 'it shows in Ana’s roster');
    res = await ben.get('/api/arena');
    assert.ok(!res.json.balls.some(ball => ball.id === hybrid.id), 'but not Ben’s');
    const fight = await ana.post('/api/arena/challenge', { username: 'Orbit' });
    assert.equal(fight.status, 200);
    const mine = await ben.get(`/api/arena/battles/${fight.json.battle.id}`);
    assert.equal(mine.json.battle.players[0].ball, hybrid.id);
    assert.ok(mine.json.battle.balls.some(ball => ball.id === hybrid.id && ball.abilities.includes('medic')), 'the viewer gets the hybrid’s kit');
    // Save a replay with it, then scrap it: it retires (kept for the replay) instead of vanishing.
    res = await ana.post('/api/colosseum/replays', { battleId: fight.json.battle.id });
    assert.equal(res.status, 201);
    const replayId = res.json.replay.id;
    res = await ana.del(`/api/colosseum/fusion/${hybrid.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.ball, arena.DEFAULT_BALL);
    assert.equal(arena.BALLS[hybrid.id].retired, true);
    res = await ana.post('/api/arena/ball', { ball: hybrid.id });
    assert.equal(res.status, 403, 'a scrapped hybrid can’t be equipped');
    res = await ana.get(`/api/colosseum/replays/${replayId}`);
    assert.equal(res.status, 200, 'its replay still plays');
    assert.equal(colosseum.mixColors(['#000000', '#ffffff']), '#808080');
});

test('tournaments take fees, fill up, run the bracket and pay the champion', async t => {
    const { baseUrl, state } = await startServer(t);
    const names = ['Ana', 'Ben', 'Cal', 'Dee', 'Eve'];
    const players = {};
    for (const name of names) {
        players[name] = await join(baseUrl, name);
        state.accounts.get(name.toLowerCase()).eddies = 1000;
    }
    let res = await players.Ana.post('/api/colosseum/tournaments', { name: 'X', size: 4, fee: 100 });
    assert.equal(res.status, 400, 'name too short');
    res = await players.Ana.post('/api/colosseum/tournaments', { name: 'Friday Night Brawl', size: 4, fee: 100 });
    assert.equal(res.status, 201);
    const id = res.json.tournament.id;
    assert.equal(res.json.eddies, 900);
    res = await players.Ana.post('/api/colosseum/tournaments', { name: 'Second one', size: 4 });
    assert.equal(res.status, 400, 'one at a time');
    res = await players.Ben.post(`/api/colosseum/tournaments/${id}/start`);
    assert.equal(res.status, 403);
    res = await players.Ana.post(`/api/colosseum/tournaments/${id}/start`);
    assert.equal(res.status, 400, 'needs at least 3');
    for (const name of ['Ben', 'Cal']) {
        res = await players[name].post(`/api/colosseum/tournaments/${id}/join`);
        assert.equal(res.status, 200);
    }
    res = await players.Cal.post(`/api/colosseum/tournaments/${id}/leave`);
    assert.equal(res.status, 200);
    assert.equal(state.accounts.get('cal').eddies, 1000, 'leaving refunds the fee');
    for (const name of ['Cal', 'Dee']) await players[name].post(`/api/colosseum/tournaments/${id}/join`);
    // Four of four: it started on its own.
    res = await players.Eve.get(`/api/colosseum/tournaments/${id}`);
    assert.equal(res.json.tournament.status, 'running');
    assert.equal(res.json.tournament.rounds.length, 1);
    assert.equal(res.json.tournament.rounds[0].length, 2);
    assert.equal(res.json.tournament.pot, 400);
    res = await players.Eve.post(`/api/colosseum/tournaments/${id}/join`);
    assert.equal(res.status, 400);
    // Watch a first-round match.
    res = await players.Eve.get(`/api/colosseum/tournaments/${id}/matches/0/0`);
    assert.equal(res.status, 200);
    assert.ok(res.json.battle.fight.frames.length > 10);
    assert.ok(res.json.battle.title.includes('Semifinals'));
    // Skip the waits: play the final, then crown the champion.
    const stored = colosseum.tournamentStore(state).items.find(item => item.id === id);
    await colosseum.advanceTournament(state, state.nexusDeps, id, stored.nextAt + 1);
    assert.equal(stored.rounds.length, 2);
    await colosseum.advanceTournament(state, state.nexusDeps, id, stored.nextAt + 1);
    assert.equal(stored.status, 'done');
    const champion = state.accounts.get(stored.champion);
    const runnerUp = state.accounts.get(stored.runnerUp);
    assert.equal(champion.eddies, 900 + 280, '70% of the pot');
    assert.equal(runnerUp.eddies, 900 + 120, '30% of the pot');
    assert.equal(champion.tourneyWins, 1);
    const messages = await players.Eve.get('/api/messages?channel=general');
    assert.ok(messages.json.messages.some(message => message.tournamentId === id && /won the/.test(message.content)));
    res = await players.Eve.get('/api/colosseum/tournaments');
    assert.equal(res.json.champions[0].wins, 1);
});

test('a tournament that doesn’t fill in time is cancelled with refunds', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    state.accounts.get('ana').eddies = 500;
    state.accounts.get('ben').eddies = 500;
    let res = await ana.post('/api/colosseum/tournaments', { name: 'Ghost Town Cup', size: 8, fee: 200 });
    assert.equal(res.status, 201);
    const id = res.json.tournament.id;
    await ben.post(`/api/colosseum/tournaments/${id}/join`);
    assert.equal(state.accounts.get('ben').eddies, 300);
    const stored = colosseum.tournamentStore(state).items.find(item => item.id === id);
    await colosseum.tick(state, state.nexusDeps, stored.expiresAt + 1);
    assert.equal(stored.status, 'cancelled');
    assert.equal(state.accounts.get('ana').eddies, 500);
    assert.equal(state.accounts.get('ben').eddies, 500);
    res = await ana.get(`/api/colosseum/tournaments/${id}`);
    assert.equal(res.json.tournament.status, 'cancelled');
});
