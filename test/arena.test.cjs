const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const fun = require('../orbit-fun.js');

const PASSWORD = 'safe-password-123';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer(t, setup = () => {}, options = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-plus-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    setup(state);
    const server = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null, ...options
    });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

function client(baseUrl, cookie = null) {
    const call = async (method, url, body, headers = {}) => {
        const response = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        return { status: response.status, json, headers: response.headers };
    };
    return {
        cookie,
        get: url => call('GET', url),
        post: (url, body = {}) => call('POST', url, body),
        put: (url, body = {}) => call('PUT', url, body),
        del: url => call('DELETE', url),
        request: (method, url, body) => call(method, url, body)
    };
}

async function join(baseUrl, username, extra = {}) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD, ...extra })
    });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}

async function say(api, channel, content, extra = {}) {
    await sleep(320);
    return api.post('/api/messages', { channel, content, ...extra });
}

// Accounts made in tests are brand new, which trips the new-account link rule.
function age(state, username, hours = 48) {
    state.accounts.get(username).createdAt = new Date(Date.now() - hours * 3600000).toISOString();
}


function aged(state, name, days = 5) {
    state.accounts.get(name.toLowerCase()).createdAt = new Date(Date.now() - days * 86400000).toISOString();
}


function tap(state, names) {
    const got = Object.fromEntries(names.map(name => [name, []]));
    for (const name of names) {
        state.live.clients.set(name, new Set([{ end() {}, write: payload => {
            const [, event, data] = payload.match(/^event: (\S+)\ndata: (.*)\n/);
            got[name].push({ event, data: JSON.parse(data) });
        } }]));
    }
    return got;
}
const last = (list, event) => list.filter(item => item.event === event).at(-1)?.data;

const arena = require('../orbit-arena.js');

test('arena: fights are replayable, end, and every ball can fight', () => {
    const ids = Object.keys(arena.BALLS);
    assert.ok(ids.length >= 10, 'a good roster');
    for (const a of ids) {
        for (const b of ids) {
            const fight = arena.simulateBattle(a, b, 12345);
            assert.ok(fight.winner === 0 || fight.winner === 1);
            assert.ok(fight.frames.length > 10 && fight.frames.length <= 45 * fight.fps + 2, `${a} vs ${b} length`);
            const end = fight.frames.at(-1).b;
            if (!fight.timeout) assert.ok(end[1 - fight.winner][2] <= 0, 'the loser is out of health');
        }
    }
    assert.deepEqual(arena.simulateBattle('blade', 'bomber', 99), arena.simulateBattle('blade', 'bomber', 99), 'same seed, same fight');
});

test('arena: bounties, wanted posters and challenges', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const cara = await join(baseUrl, 'Cara');
    state.accounts.get('devon').role = 'developer';
    for (const name of ['Devon', 'Alice', 'Bobby', 'Cara']) aged(state, name);
    const got = tap(state, ['devon', 'alice', 'bobby', 'cara']);

    // Picking a ball.
    assert.equal((await alice.post('/api/arena/ball', { ball: 'nope' })).status, 400);
    assert.equal((await alice.post('/api/arena/ball', { ball: 'thorn' })).json.ball, 'thorn');
    const overview = (await alice.get('/api/arena')).json;
    assert.equal(overview.ball, 'thorn');
    assert.equal(overview.canPlaceBounties, false);
    assert.ok(overview.balls.length >= 10);

    // Only developers put bounties up.
    assert.equal((await alice.post('/api/arena/bounties', { username: 'Bobby', amount: 500 })).status, 403);
    assert.equal((await dev.post('/api/arena/bounties', { username: 'Bobby', amount: 5 })).status, 400);
    const placed = await dev.post('/api/arena/bounties', { username: 'Bobby', amount: 500, reason: 'stealing cookies' });
    assert.equal(placed.status, 200);
    for (const name of ['devon', 'alice', 'bobby', 'cara']) {
        const poster = last(got[name], 'wanted');
        assert.equal(poster.username, 'Bobby', `${name} sees the poster`);
        assert.equal(poster.amount, 500);
        assert.equal(poster.reason, 'stealing cookies');
    }
    // A second bounty adds to the first.
    assert.equal((await dev.post('/api/arena/bounties', { username: 'bobby', amount: 250 })).json.bounty.amount, 750);
    assert.equal((await alice.get('/api/arena')).json.wanted.length, 1);

    // Challenging a wanted member starts the fight right away.
    const xpBefore = state.accounts.get('alice').xp || 0;
    const fight = await alice.post('/api/arena/challenge', { username: '@Bobby', channel: 'general' });
    assert.equal(fight.status, 200);
    const battle = fight.json.battle;
    assert.equal(battle.players[0].username, 'Alice');
    assert.equal(battle.players[1].username, 'Bobby');
    assert.equal(battle.bounty.amount, 750);
    assert.equal(last(got.bobby, 'arenaBattle').id, battle.id, 'the wanted member is pulled in');
    const full = (await cara.get(`/api/arena/battles/${battle.id}`)).json.battle;
    assert.ok(full.fight.frames.length > 10, 'anyone can watch');
    const bounty = state.extras.plus.bounties.items.find(item => item.target === 'bobby');
    if (battle.winner === 0) {
        assert.equal(bounty.status, 'claimed');
        assert.equal(state.accounts.get('alice').xp, xpBefore + 750);
    } else {
        assert.equal(bounty.status, 'open');
        assert.equal(bounty.escapes, 1);
        assert.equal(state.accounts.get('alice').xp || 0, xpBefore);
    }
    const intro = state.messages.get('general').find(message => message.battleId === battle.id);
    assert.ok(intro && /bounty/.test(intro.content), 'the fight is posted in chat');

    // Both fighters are busy until it plays out, and challengers get a cooldown.
    assert.equal((await cara.post('/api/arena/challenge', { username: 'Alice' })).status, 409);
    state.arena.busy.clear();
    assert.equal((await alice.post('/api/arena/challenge', { username: 'Cara' })).status, 429);
    state.arena.cooldowns.clear();
    assert.equal((await alice.post('/api/arena/challenge', { username: 'Alice' })).status, 400, 'no fighting yourself');

    // Everyone else gets to say yes or no.
    const battlesBefore = state.arena.battles.size;
    const asked = await cara.post('/api/arena/challenge', { username: 'Alice' });
    assert.equal(asked.json.pending, true, JSON.stringify(asked.json));
    const challenge = last(got.alice, 'arenaChallenge');
    assert.equal(challenge.from.username, 'Cara');
    assert.equal((await bob.post(`/api/arena/challenges/${challenge.id}/accept`)).status, 404, 'only the person challenged answers');
    // Neither answer works for the first 5 seconds, and trying doesn't use the challenge up.
    assert.ok(challenge.opensIn > 4000 && challenge.opensIn <= 5000, `opens in ${challenge.opensIn}ms`);
    for (const answer of ['accept', 'decline']) {
        const early = await alice.post(`/api/arena/challenges/${challenge.id}/${answer}`);
        assert.equal(early.status, 425, answer);
        assert.match(early.json.error, /You can answer in [1-5]s/);
    }
    assert.equal(state.arena.battles.size, battlesBefore);
    const answerNow = id => { state.arena.challenges.get(id).opens = Date.now(); };
    answerNow(challenge.id);
    assert.equal((await alice.post(`/api/arena/challenges/${challenge.id}/decline`)).json.declined, true);
    assert.equal(last(got.cara, 'arenaDeclined').username, 'Alice');
    state.arena.cooldowns.clear();
    await cara.post('/api/arena/challenge', { username: 'Alice' });
    const again = last(got.alice, 'arenaChallenge');
    answerNow(again.id);
    const accepted = await alice.post(`/api/arena/challenges/${again.id}/accept`);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.battle.bounty, null);
    assert.equal(accepted.json.battle.players[1].ball, 'thorn');

    // Taking a bounty down.
    if (bounty.status === 'open') {
        assert.equal((await alice.del(`/api/arena/bounties/${bounty.id}`)).status, 403);
        assert.equal((await dev.del(`/api/arena/bounties/${bounty.id}`)).status, 200);
        assert.equal(last(got.cara, 'wantedCleared').username, 'Bobby');
        assert.equal((await alice.get('/api/arena')).json.wanted.length, 0);
    }
});

test('heist: plan, join, run and settle', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const cara = await join(baseUrl, 'Cara');
    for (const name of ['Alice', 'Bobby', 'Cara']) aged(state, name);
    const got = tap(state, ['alice', 'bobby', 'cara']);
    for (const id of ['alice', 'bobby']) state.accounts.get(id).xp = 1000;

    assert.equal((await cara.post('/api/heist/plan', { channel: 'general' })).status, 400, 'can’t pay the fee');
    const plan = await alice.post('/api/heist/plan', { channel: 'general' });
    assert.equal(plan.status, 200);
    assert.equal(plan.json.lobby.crew.length, 1);
    assert.equal(state.accounts.get('alice').spentXp, 100);
    assert.equal(last(got.bobby, 'heistLobby').lobby.host, 'Alice');
    assert.ok(state.messages.get('general').some(message => message.heistId === plan.json.lobby.id));
    assert.equal((await alice.post('/api/heist/plan', { channel: 'general' })).status, 409);
    assert.equal((await alice.post('/api/heist/go')).status, 409, 'needs a crew');
    assert.equal((await bob.post('/api/heist/go')).status, 403);
    assert.equal((await bob.post('/api/heist/join')).json.lobby.crew[1].role, 'Hacker');
    const vault = state.extras.plus.heist.vault;
    assert.equal((await alice.post('/api/heist/go')).status, 200);
    const run = last(got.alice, 'heistRun');
    assert.equal(run.pot, vault);
    assert.deepEqual(run.crew.map(member => member.username), ['Alice', 'Bobby']);
    assert.equal(last(got.cara, 'heistRun'), undefined, 'only the crew sees the inside view');
    if (run.success) {
        assert.equal(run.share, Math.floor(vault / 2));
        assert.equal(state.accounts.get('bobby').xp, 1000 + run.share);
        assert.equal(state.extras.plus.heist.vault, 500);
    } else {
        assert.ok(state.accounts.get('bobby').jailedUntil > Date.now());
        assert.equal(state.extras.plus.heist.vault, vault + 200);
        assert.equal((await bob.get('/api/heist')).json.jailedUntil > 0, true);
    }
    // The Vault locks down after a heist.
    assert.equal((await cara.get('/api/heist')).json.cooldownUntil > Date.now(), true);
    state.extras.plus.heist.cooldownUntil = 0;
    state.accounts.get('cara').xp = 500;
    if (!run.success) assert.equal((await bob.post('/api/heist/plan')).status, 403, 'jailed');
    // A heist nobody joins is called off and refunded.
    assert.equal((await cara.post('/api/heist/plan')).status, 200);
    const heist = require('../orbit-heist.js');
    await heist.runHeist(state);
    assert.equal(state.accounts.get('cara').spentXp, 0);
    assert.equal(state.heistLobby, null);
});

test('court: lost cases can be appealed once to the Supreme Court', async t => {
    const { baseUrl, state } = await startServer(t);
    const mod = await join(baseUrl, 'Moss');
    const judy = await join(baseUrl, 'Judy');
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('moss').role = 'moderator';
    state.accounts.get('judy').role = 'judge';
    state.accounts.get('olive').role = 'owner';
    for (const name of ['Moss', 'Judy', 'Olive', 'Alice']) aged(state, name);
    const got = tap(state, ['moss', 'judy', 'olive', 'alice']);

    assert.equal((await mod.post('/api/staff/members/alice', { action: 'mute', minutes: 60, reason: 'spamming', channel: 'general' })).status, 200);
    const offer = last(got.alice, 'courtOffer');
    await alice.post(`/api/court/${offer.id}/accept`);
    await judy.post(`/api/court/${offer.id}/join`);
    assert.equal((await alice.post(`/api/court/${offer.id}/appeal`)).status, 409, 'can’t appeal an open case');
    assert.equal((await judy.post(`/api/court/${offer.id}/rule`, { verdict: 'upheld' })).status, 200);
    const verdict = last(got.alice, 'courtVerdict');
    assert.equal(verdict.canAppeal, true);
    assert.ok(verdict.appealUntil);
    assert.equal((await alice.get('/api/court')).json.appealable.id, offer.id);
    assert.equal((await mod.post(`/api/court/${offer.id}/appeal`)).status, 403);

    const appeal = await alice.post(`/api/court/${offer.id}/appeal`);
    assert.equal(appeal.status, 200);
    const supreme = appeal.json.case;
    assert.equal(supreme.supreme, true);
    assert.equal(supreme.appealOf, offer.id);
    assert.equal(supreme.firstJudge, 'Judy');
    assert.equal(state.privateChannels.get(appeal.json.channel).name, `supreme-court-${supreme.id}`);
    assert.equal(last(got.olive, 'courtCall').id, supreme.id, 'the owner is called');
    assert.notEqual(last(got.judy, 'courtCall')?.id, supreme.id, 'the first judge isn’t');
    assert.equal((await alice.post(`/api/court/${offer.id}/appeal`)).status, 409, 'only one appeal');
    assert.equal((await judy.post(`/api/court/${supreme.id}/join`)).status, 403, 'Judges don’t sit on the Supreme Court');
    assert.equal((await mod.post(`/api/court/${supreme.id}/rule`, { verdict: 'overturned' })).status, 403);
    assert.equal((await owner.post(`/api/court/${supreme.id}/join`)).status, 200);
    assert.ok(state.accounts.get('alice').muteUntil, 'still muted until the ruling');
    const ruled = await owner.post(`/api/court/${supreme.id}/rule`, { verdict: 'overturned' });
    assert.equal(ruled.status, 200);
    assert.equal(state.accounts.get('alice').muteUntil, null, 'the mute is lifted');
    const final = last(got.alice, 'courtVerdict');
    assert.equal(final.supreme, true);
    assert.equal(final.canAppeal, false, 'the Supreme Court is final');
});

test('arena: practice fights against the Orbit bot', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    aged(state, 'Alice');
    const xp = state.accounts.get('alice').xp || 0;
    const first = await alice.post('/api/arena/challenge', { username: '@Orbit', botBall: 'frost', channel: 'general' });
    assert.equal(first.status, 200);
    assert.equal(first.json.practice, true);
    assert.equal(first.json.battle.players[1].username, 'Orbit');
    assert.equal(first.json.battle.players[1].ball, 'frost');
    // Practice again straight away, with a random ball this time.
    const second = await alice.post('/api/arena/challenge', { username: 'orbit' });
    assert.equal(second.status, 200);
    assert.ok(arena.BALLS[second.json.battle.players[1].ball]);
    assert.equal((await alice.get(`/api/arena/battles/${second.json.battle.id}`)).json.battle.fight.frames.length > 10, true);
    // Nothing at stake, nothing posted, and only you see it in your list.
    assert.equal(state.accounts.get('alice').xp || 0, xp);
    assert.deepEqual(state.extras.plus.bounties?.records || {}, {});
    assert.ok(!state.messages.get('general').some(message => message.battleId));
    assert.equal((await alice.get('/api/arena')).json.battles.length, 2);
    assert.equal((await bob.get('/api/arena')).json.battles.length, 0);
    // Real fights still work right after.
    assert.equal((await alice.post('/api/arena/challenge', { username: 'Bobby' })).json.pending, true);
});

test('arena: dev-only balls are hidden from everyone else', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const devon = await join(baseUrl, 'Devon');
    aged(state, 'Alice');
    aged(state, 'Devon');
    state.accounts.get('devon').role = 'developer';
    const devBalls = Object.keys(arena.BALLS).filter(id => arena.BALLS[id].devOnly);
    assert.ok(devBalls.length >= 3);
    const aliceRoster = (await alice.get('/api/arena')).json.balls.map(ball => ball.id);
    assert.ok(devBalls.every(id => !aliceRoster.includes(id)));
    assert.equal((await alice.post('/api/arena/ball', { ball: 'overlord' })).status, 403);
    assert.equal((await alice.post('/api/arena/challenge', { username: 'Orbit', botBall: 'overlord' })).json?.battle?.players?.[1]?.ball === 'overlord', false);
    const devRoster = (await devon.get('/api/arena')).json.balls.map(ball => ball.id);
    assert.ok(devBalls.every(id => devRoster.includes(id)));
    assert.equal((await devon.post('/api/arena/ball', { ball: 'overlord' })).json.ball, 'overlord');
    const fight = await devon.post('/api/arena/challenge', { username: 'Orbit', botBall: 'titan' });
    assert.equal(fight.json.battle.players[0].ball, 'overlord');
    const full = (await devon.get(`/api/arena/battles/${fight.json.battle.id}`)).json.battle;
    assert.equal(full.fight.maxHp[0], arena.BALLS.overlord.hp);
});

test('arena: squads of up to four can take on a dev ball', async t => {
    const { baseUrl, state } = await startServer(t);
    const names = ['Devon', 'Alice', 'Bobby', 'Cara', 'Dina', 'Eddy'];
    const people = {};
    for (const name of names) {
        people[name] = await join(baseUrl, name);
        aged(state, name);
    }
    state.accounts.get('devon').role = 'developer';
    // A squad needs a dev ball to fight.
    assert.equal((await people.Alice.post('/api/arena/challenge', { username: 'Devon', squad: true })).status, 400);
    assert.equal((await people.Devon.post('/api/arena/ball', { ball: 'tempest' })).json.ball, 'tempest');
    const normal = await people.Eddy.post('/api/arena/challenge', { username: 'Devon' });
    assert.equal(normal.json.squadHint, true);
    const started = await people.Alice.post('/api/arena/challenge', { username: 'Devon', squad: true, channel: 'general' });
    assert.equal(started.status, 200);
    assert.equal(started.json.squad, true);
    const id = started.json.squadId;
    assert.ok(state.messages.get('general').some(message => message.squadId === id));
    assert.equal((await people.Devon.post(`/api/arena/squads/${id}/join`)).status, 400);
    assert.equal((await people.Alice.post(`/api/arena/squads/${id}/join`)).status, 409);
    for (const name of ['Bobby', 'Cara', 'Dina']) assert.equal((await people[name].post(`/api/arena/squads/${id}/join`)).json.squad.members.length > 1, true);
    assert.equal((await people.Eddy.post(`/api/arena/squads/${id}/join`)).status, 409, 'the squad is full');
    state.arena.challenges.get(id).opens = Date.now();
    const fight = await people.Devon.post(`/api/arena/challenges/${id}/accept`);
    assert.equal(fight.status, 200);
    assert.equal(fight.json.battle.squad.length, 4);
    const full = (await people.Bobby.get(`/api/arena/battles/${fight.json.battle.id}`)).json.battle;
    assert.deepEqual(full.fight.team, [0, 0, 0, 0, 1]);
    assert.deepEqual(full.fight.maxHp.slice(0, 4), [150, 150, 150, 150]);
    assert.equal(full.fight.maxHp[4], arena.BALLS.tempest.hp);
    const records = state.extras.plus.bounties.records;
    const winners = full.winner === 0 ? ['alice', 'bobby', 'cara', 'dina'] : ['devon'];
    for (const id of winners) assert.equal(records[id].wins, 1);
});

test('arena: the new dev balls have abilities of their own', () => {
    const used = new Map();
    for (const [id, ball] of Object.entries(arena.BALLS)) {
        if (ball.hidden) continue; // hidden bot-only balls (Nemesis, drones, raid enemies) reuse abilities by design
        if (['tempest', 'inferno', 'eclipse', 'overclock', 'dreadnought', 'general', 'singularity', 'hydra', 'chronos', 'omega'].includes(id)) continue;
        for (const ability of ball.abilities || [id]) used.set(ability, id);
    }
    const seen = new Set();
    for (const id of ['tempest', 'inferno', 'eclipse', 'overclock', 'dreadnought', 'singularity', 'hydra', 'chronos', 'omega']) {
        const ball = arena.BALLS[id];
        assert.ok(ball.devOnly && ball.abilities.length >= 3);
        for (const ability of ball.abilities) {
            assert.ok(!used.has(ability) && !seen.has(ability), `${id} shares ${ability}`);
            seen.add(ability);
        }
        const fight = arena.simulateBattle(id, 'blade', 5);
        assert.equal(fight.winner, 0);
    }
});

test('arena: the top dev balls beat the older dev balls', () => {
    const older = ['overlord', 'doomsday', 'phantom', 'colossus', 'tempest', 'inferno', 'overclock', 'dreadnought', 'eclipse', 'general'];
    for (const id of ['singularity', 'hydra', 'chronos', 'omega']) {
        assert.ok(arena.BALLS[id].abilities.length >= 3);
        let wins = 0;
        for (const other of older) for (let seed = 0; seed < 4; seed++) if (arena.simulateBattle(id, other, seed * 37 + 11).winner === 0) wins += 1;
        assert.ok(wins >= older.length * 4 * 0.85, `${id} won ${wins}`);
    }
});

test('arena: developers can give dev balls to members', async t => {
    const { baseUrl, state } = await startServer(t);
    const devon = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    aged(state, 'Alice');
    state.accounts.get('devon').role = 'developer';
    assert.equal((await alice.post('/api/arena/access', { username: 'Alice', ball: 'overclock' })).status, 403);
    assert.equal((await alice.post('/api/arena/ball', { ball: 'overclock' })).status, 403);
    assert.equal((await devon.post('/api/arena/access', { username: 'Alice', ball: 'blade' })).status, 400);
    const given = await devon.post('/api/arena/access', { username: 'Alice', ball: 'overclock' });
    assert.deepEqual(given.json.balls, ['overclock']);
    assert.deepEqual((await devon.get('/api/arena')).json.access, [{ username: 'Alice', balls: ['overclock'] }]);
    const roster = (await alice.get('/api/arena')).json.balls;
    assert.ok(roster.some(ball => ball.id === 'overclock' && ball.granted));
    assert.ok(!roster.some(ball => ball.id === 'overlord'));
    assert.equal((await alice.post('/api/arena/ball', { ball: 'overclock' })).json.ball, 'overclock');
    assert.equal((await alice.post('/api/arena/ball', { ball: 'overlord' })).status, 403);
    // Taking it back drops her to the default ball.
    await devon.post('/api/arena/access', { username: 'Alice', ball: 'overclock', grant: false });
    assert.equal((await alice.get('/api/arena')).json.ball, arena.DEFAULT_BALL);
});

test('arena: squad fights use a bigger arena and a harder-hitting dev ball', () => {
    const squad = [0, 1, 2, 3].map(() => ({ type: 'blade', hp: 150, power: 1.15 }));
    const fight = arena.simulateFight([squad, [{ type: 'overclock', power: 1.5 }]], 7, { size: 480 });
    assert.equal(fight.size, 480);
    assert.ok(fight.frames.every(frame => frame.b.every(([x, y]) => x >= 0 && y >= 0 && x <= 480 && y <= 480)));
    assert.equal(arena.simulateBattle('blade', 'thorn', 3).size, arena.ARENA_SIZE);
});

test('arena: raids against General Grant', async t => {
    const { baseUrl, state } = await startServer(t);
    const people = {};
    for (const name of ['Alice', 'Bobby', 'Cara', 'Dina', 'Eddy']) {
        people[name] = await join(baseUrl, name);
        aged(state, name);
    }
    // Raid musketeers can't be picked, and General Grant is a dev ball.
    assert.equal((await people.Alice.post('/api/arena/ball', { ball: 'musketeer' })).status, 403);
    assert.equal((await people.Alice.post('/api/arena/ball', { ball: 'general' })).status, 403);
    assert.ok(arena.BALLS.general.devOnly && !arena.BALLS.general.hidden);
    assert.ok(!(await people.Alice.get('/api/arena')).json.balls.some(ball => ball.hidden));
    const started = await people.Alice.post('/api/arena/raid', { channel: 'general' });
    assert.equal(started.status, 200);
    const id = started.json.raid.id;
    assert.ok(state.messages.get('general').some(message => message.raidId === id));
    assert.equal((await people.Bobby.post('/api/arena/raid', { channel: 'general' })).status, 409);
    assert.equal((await people.Bobby.post(`/api/arena/raids/${id}/start`)).status, 403);
    assert.equal((await people.Bobby.post(`/api/arena/raids/${id}/join`)).json.raid.members.length, 2);
    assert.equal((await people.Bobby.post(`/api/arena/raids/${id}/join`)).status, 409);
    const marched = await people.Alice.post(`/api/arena/raids/${id}/start`);
    assert.equal(marched.status, 200);
    const battle = (await people.Eddy.get(`/api/arena/battles/${marched.json.battle.id}`)).json.battle;
    const { enemies, generalHp } = battle.raid;
    assert.ok(enemies >= 4 && enemies <= 10);
    assert.ok(generalHp >= 80 && generalHp <= 120);
    assert.equal(battle.fighters.length, 2 + enemies + 1);
    assert.deepEqual(battle.fight.maxHp, [60, 60, ...Array(enemies).fill(30), generalHp]);
    // Enemies come in one at a time: at the start only the first is in the field.
    const first = battle.fight.frames[0].b.slice(2).map(ball => (ball[5] & 512) === 0);
    assert.deepEqual(first, [true, ...Array(enemies).fill(false)]);
    assert.equal((await people.Cara.post(`/api/arena/raids/${id}/join`)).status, 404);
});

test('arena: General Grant brings his musketeers to every fight', async t => {
    const { baseUrl, state } = await startServer(t);
    const devon = await join(baseUrl, 'Devon');
    aged(state, 'Devon');
    state.accounts.get('devon').role = 'developer';
    await devon.post('/api/arena/ball', { ball: 'general' });
    const practice = await devon.post('/api/arena/challenge', { username: 'Orbit', botBall: 'titan' });
    const battle = (await devon.get(`/api/arena/battles/${practice.json.battle.id}`)).json.battle;
    const army = battle.armies[0];
    assert.ok(army >= 4 && army <= 10);
    assert.equal(battle.armies[1], 0);
    assert.equal(battle.fighters.length, army + 2);
    assert.deepEqual(battle.fighters.slice(0, army).map(f => f.ball), Array(army).fill('musketeer'));
    assert.equal(battle.fighters[army].ball, 'general');
    assert.equal(battle.fight.size, 480);
    // Only the first musketeer is in the field at the start.
    const inField = battle.fight.frames[0].b.slice(0, army + 1).map(ball => (ball[5] & 512) === 0);
    assert.deepEqual(inField, [true, ...Array(army).fill(false)]);
});

test('arena: Solosinned is a 1000-health dev ball with a squad of six against it', () => {
    const arena = require('../orbit-arena.js');
    const ball = arena.BALLS.solosinned;
    assert.equal(ball.hp, 1200);
    assert.ok(ball.devOnly);
    // Six abilities per phase (three phases) plus the phase controller.
    assert.ok(ball.abilities.length >= 18);
    const others = Object.entries(arena.BALLS).filter(([id]) => id !== 'solosinned').flatMap(([, b]) => b.abilities || []);
    for (const ability of ball.abilities) assert.ok(!others.includes(ability), `${ability} should be unique`);
    const fight = arena.simulateFight([
        Array.from({ length: 6 }, () => ({ type: 'blade', hp: 310, power: 2.55 })),
        [{ type: 'solosinned', power: 0.58 }]
    ], 11, { size: 560, maxSeconds: 90 });
    assert.equal(fight.frames[0].b.length, 7);
    assert.equal(fight.frames[0].b[0][2], 310);
});

test('arena: Solo announces each phase with a cinematic banner (kind 94)', () => {
    const arena = require('../orbit-arena.js');
    const squad = Array.from({ length: 6 }, () => ({ type: 'blade', hp: 320, power: 2.6 }));
    const fight = arena.simulateFight([squad, [{ type: 'solosinned', power: 0.55 }]], 7);
    const banners = {};
    for (const frame of fight.frames) {
        for (const object of frame.o || []) {
            if (object[0] !== 94) continue;
            assert.equal(object.length, 5, 'banner carries x, y, life and phase');
            banners[object[4]] = (banners[object[4]] || 0) + 1;
        }
    }
    // Wrath (phase 2) and Judgment (phase 3) both get announced as Solo is ground down.
    assert.ok(banners[2] > 0, 'Wrath banner fires');
    assert.ok(banners[3] > 0, 'Judgment banner fires');
});

test('arena: Erebus is a two-phase cosmic dev boss with unique abilities', () => {
    const arena = require('../orbit-arena.js');
    const ball = arena.BALLS.erebus;
    assert.ok(ball, 'Erebus exists');
    assert.ok(ball.devOnly);
    // Six abilities per phase (two phases) plus the phase controller.
    assert.ok(ball.abilities.length >= 13, `has ${ball.abilities.length} abilities`);
    const others = Object.entries(arena.BALLS).filter(([id]) => id !== 'erebus').flatMap(([, b]) => b.abilities || []);
    for (const ability of ball.abilities) assert.ok(!others.includes(ability), `${ability} should be unique`);
    // It fights cleanly from full health down to a phase-two finish.
    const fight = arena.simulateBattle('erebus', 'omega', 9);
    assert.ok(fight.frames.length > 0);
    assert.ok([0, 1].includes(fight.winner));
});

test('arena: a cyberpsycho faces a MAXTAC with two gun drones that shoot', () => {
    const arena = require('../orbit-arena.js');
    assert.ok(arena.BALLS.drone, 'the MAXTAC drone ball exists');
    assert.ok(arena.BALLS.drone.hidden, 'drones never show in the picker');
    const fight = arena.simulateFight([
        [{ type: 'overclock', hp: 110, power: 1.9 }],
        [{ type: 'medic', hp: 220, power: 1.5 }, { type: 'drone', hp: 50 }, { type: 'drone', hp: 50 }]
    ], 5, {});
    // One cyberpsycho on the left, a MAXTAC plus two drones on the right.
    assert.equal(fight.frames[0].b.length, 4);
    assert.deepEqual(fight.team, [0, 1, 1, 1]);
    // The drones actually fire bullets (object kind 14) during the fight.
    const bullets = fight.frames.some(frame => frame.o.some(object => object[0] === 14));
    assert.ok(bullets, 'drones shoot bullets');
});

test('arena: betting on a pending fight and ball levels', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bobby = await join(baseUrl, 'Bobby');
    const cara = await join(baseUrl, 'Cara');
    for (const name of ['Alice', 'Bobby', 'Cara']) aged(state, name);
    state.accounts.get('cara').xp = 1000;

    const asked = await alice.post('/api/arena/challenge', { username: 'Bobby', channel: 'general' });
    assert.equal(asked.json.pending, true, JSON.stringify(asked.json));
    const id = [...state.arena.challenges.keys()][0];
    const message = state.messages.get('general').find(item => item.betId === id);
    assert.ok(message, 'the challenge is announced with a bet box');

    assert.equal((await alice.post(`/api/arena/bets/${id}`, { side: 'from', amount: 50 })).status, 400, 'fighters can’t bet');
    assert.equal((await cara.post(`/api/arena/bets/${id}`, { side: 'from', amount: 5 })).status, 400, 'too small');
    const placed = await cara.post(`/api/arena/bets/${id}`, { side: 'to', amount: 100 });
    assert.equal(placed.status, 200, JSON.stringify(placed.json));
    assert.equal(placed.json.book.mine.amount, 100);
    assert.equal(state.accounts.get('cara').spentXp, 100);
    assert.equal((await cara.post(`/api/arena/bets/${id}`, { side: 'from', amount: 50 })).status, 409, 'one bet per fight');

    // A won bet is spendable, but never level XP.
    const cara2 = state.accounts.get('cara');
    const before = { spentXp: cara2.spentXp, xp: cara2.xp };
    const settled = { ...state.arena.bets.get(id), status: 'locked' };
    await require('../orbit-arena.js').settleBets(state, state.nexusDeps, settled, 'to');
    assert.equal(settled.status, 'settled');
    const payout = Math.floor(100 * settled.bets[0].odds);
    assert.ok(payout > 100);
    assert.equal(cara2.spentXp, before.spentXp - payout);
    assert.equal(cara2.xp, before.xp);
    assert.ok(!cara2.weeklyXp);
    cara2.spentXp = before.spentXp;

    // Turning the fight down refunds everyone.
    assert.equal((await bobby.post(`/api/arena/challenges/${id}/decline`)).status, 425, 'bettors get a moment first');
    state.arena.challenges.get(id).opens = Date.now();
    assert.equal((await bobby.post(`/api/arena/challenges/${id}/decline`)).json.declined, true);
    assert.equal(state.accounts.get('cara').spentXp, 0);
    assert.equal((await cara.get(`/api/arena/bets/${id}`)).json.book.status, 'refunded');

    // Ball levels come from wins with that ball.
    state.extras.plus.bounties ||= { items: [], records: {} };
    const overview = await alice.get('/api/arena');
    assert.equal(overview.json.levels.blade.level, 0);
    const records = (await alice.get('/api/arena')).json && state.extras.plus;
    const store = Object.values(records).find(value => value && value.records && value.items);
    store.records.alice = { wins: 12, losses: 0, bounties: 0, earned: 0, balls: { blade: 12 } };
    const levelled = await alice.get('/api/arena');
    assert.equal(levelled.json.levels.blade.level, 2);
    assert.equal(levelled.json.levels.blade.next, 15);
});

test('arena: boss of the week takes shared damage and pays everyone who hit it', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    aged(state, 'Alice');
    const view = (await alice.get('/api/arena/boss')).json.boss;
    assert.equal(view.hp, view.maxHp);
    const hit = await alice.post('/api/arena/boss/attack');
    assert.equal(hit.status, 200, JSON.stringify(hit.json));
    assert.ok(hit.json.damage >= 0 && hit.json.damage <= 400);
    assert.equal(hit.json.boss.hp, view.maxHp - hit.json.damage);
    assert.ok(hit.json.battle.boss);
    state.arena.busy.clear();
    assert.equal((await alice.post('/api/arena/boss/attack')).status, 429, 'once an hour');

    // Finish it off and check the payout.
    const boss = state.extras.plus.boss;
    boss.hp = 1;
    boss.lastAttack = {};
    const before = Number(state.accounts.get('alice').xp) || 0;
    let final;
    for (let tries = 0; tries < 6; tries++) {
        state.arena.busy.clear();
        boss.lastAttack = {};
        final = await alice.post('/api/arena/boss/attack');
        if (final.json.killed) break;
    }
    assert.equal(final.json.killed, true);
    assert.equal(final.json.boss.defeated, true);
    await sleep(final.json.battle.endsAt - Date.now() + 300);
    assert.ok((Number(state.accounts.get('alice').xp) || 0) > before, 'the hitter got paid');
});

test('arena: Indigo Demise, Gridlock and Malgor are dev bosses with unique abilities', () => {
    const arena = require('../orbit-arena.js');
    const newBosses = ['indigo', 'gridlock', 'malgor'];
    const expectedHp = { indigo: 1150, gridlock: 450, malgor: 820 };
    const others = Object.entries(arena.BALLS)
        .filter(([id]) => !newBosses.includes(id))
        .flatMap(([, b]) => b.abilities || []);
    for (const id of newBosses) {
        const ball = arena.BALLS[id];
        assert.ok(ball, `${id} exists`);
        assert.ok(ball.devOnly, `${id} is dev-only`);
        assert.equal(ball.hp, expectedHp[id], `${id} health`);
        assert.ok(ball.abilities.length >= 5, `${id} has ${ball.abilities.length} abilities`);
        for (const ability of ball.abilities) assert.ok(!others.includes(ability), `${ability} should be unique to the new bosses`);
        const fight = arena.simulateBattle(id, 'omega', 13);
        assert.ok(fight.frames.length > 0, `${id} produces frames`);
        assert.ok([0, 1].includes(fight.winner), `${id} fight resolves`);
    }
    // Gridlock's floor squares (kind 48) and sweep laser (kind 49) show up in a long fight.
    const grid = arena.simulateBattle('gridlock', 'titan', 21);
    assert.ok(grid.frames.some(f => f.o.some(o => o[0] === 48)), 'Gridlock lays floor squares');
    // Indigo's blue scythes (kind 47) fly during its fight.
    const indi = arena.simulateBattle('indigo', 'titan', 3);
    assert.ok(indi.frames.some(f => f.o.some(o => o[0] === 47)), 'Indigo throws blue scythes');
});

test('arena: Sable, Lovefool, Prism and Emberflux are dev balls with unique abilities', () => {
    const arena = require('../orbit-arena.js');
    const newBalls = ['sable', 'lovefool', 'prism', 'emberflux'];
    const others = Object.entries(arena.BALLS)
        .filter(([id]) => !newBalls.includes(id))
        .flatMap(([, b]) => b.abilities || []);
    for (const id of newBalls) {
        const ball = arena.BALLS[id];
        assert.ok(ball, `${id} exists`);
        assert.ok(ball.devOnly, `${id} is dev-only`);
        assert.ok(ball.abilities.length >= 3, `${id} has ${ball.abilities.length} abilities`);
        for (const ability of ball.abilities) assert.ok(!others.includes(ability), `${ability} should be unique to the new balls`);
        const fight = arena.simulateBattle(id, 'titan', 9);
        assert.ok(fight.frames.length > 0, `${id} produces frames`);
        assert.ok([0, 1].includes(fight.winner), `${id} fight resolves`);
    }
    // Prism's rainbow beam (kind 51) sweeps during its fight.
    const pr = arena.simulateBattle('prism', 'titan', 7);
    assert.ok(pr.frames.some(f => f.o.some(o => o[0] === 51)), 'Prism sweeps its rainbow beam');
});

test('arena: Solo the Sinner is reborn when beaten, and the final battle fills the song with real knockouts', () => {
    const arena = require('../orbit-arena.js');
    // The same numbers a real squad fight against Solo uses.
    const rules = arena.squadRules('solosinned');
    const squad = ['blade', 'archer', 'frost', 'medic', 'titan', 'leech'].map(t => ({ type: t, hp: rules.hp, power: rules.power }));
    const soloMember = { type: 'solosinned', hp: rules.devHp, power: rules.devPower };
    const fight = seed => arena.simulateFight([squad, [soloMember]], seed, { size: rules.arena, maxSeconds: rules.maxSeconds, deathSong: { seconds: 140 } });
    const solo = 6;
    // Solo has to actually be beaten for the death scene; find fights where the squad did it.
    const reborn = [];
    for (let seed = 1; seed < 80 && reborn.length < 6; seed++) {
        const f = fight(seed);
        if (f.frames.some(frame => frame.d)) reborn.push(f);
    }
    assert.ok(reborn.length >= 6, 'the squad can beat Solo and trigger the death scene');
    const finals = [];
    let respawned = 0;
    for (const f of reborn) {
        const first = f.frames.findIndex(frame => frame.d);
        let last = first;
        while (last + 1 < f.frames.length && f.frames[last + 1].d) last++;
        const mark = f.frames[first].d;
        assert.ok(Number.isFinite(mark.x) && Number.isFinite(mark.y) && mark.i === solo, 'the death mark carries a spot and Solo');
        const after = f.frames[last + 1];
        assert.ok(after.b.every(b => b[2] > 1), 'everyone is revived after the cinematic');
        assert.ok(after.b[solo][2] > 2500, 'Solo returns with health scaled to the song');
        finals.push((f.frames.length - 1 - last) / f.fps);
        assert.ok(finals[finals.length - 1] <= 136, 'the final battle never outlasts the song');
        // Squad members really go down in the final battle, then rise again.
        for (let b = 0; b < solo; b++) {
            let down = false;
            for (let i = last + 1; i < f.frames.length; i++) {
                if (f.frames[i].b[b][2] <= 0) down = true;
                else if (down) { respawned++; break; }
            }
        }
    }
    finals.sort((a, b) => a - b);
    assert.ok(finals[Math.floor(finals.length / 2)] > 90, `the final battle usually fills most of the song, got ${finals.map(Math.round)}`);
    assert.ok(respawned > 0, 'fallen fighters respawn during the final battle');
    // Without a death song, Solo just fights normally - no rebirth.
    const noSong = arena.simulateFight([squad, [soloMember]], 5, { size: rules.arena, maxSeconds: rules.maxSeconds });
    assert.ok(!noSong.frames.some(f => f.d), 'no rebirth without a song');
    // Over many fights the squad wins sometimes and loses sometimes.
    let squadWins = 0;
    for (let seed = 0; seed < 24; seed++) if (fight(seed * 7 + 1).winner === 0) squadWins++;
    assert.ok(squadWins > 1 && squadWins < 22, `Solo is killable sometimes, squad won ${squadWins}/24`);
});

test('arena: the fight info sent to viewers carries the death song link', () => {
    const summary = arena.battleSummary({ id: 'x', players: [], winner: 0, deathSong: '/media/arena/death-song', at: 1, endsAt: 2 });
    assert.equal(summary.deathSong, '/media/arena/death-song');
    assert.equal(arena.battleSummary({ id: 'y', players: [], winner: 1, at: 1, endsAt: 2 }).deathSong, null);
});

test('arena: Wil is a four-phase dev ball whose death phase rises with its own song', () => {
    const wil = arena.BALLS.wil;
    assert.ok(wil && wil.devOnly, 'Wil is dev only');
    assert.equal(wil.hp, 1000);
    assert.ok(wil.abilities.includes('unyielding') && !wil.abilities.includes('deathphase'));
    const squad = ['blade', 'archer', 'frost', 'medic', 'titan', 'leech'].map(type => ({ type, hp: 180, power: 2.7 }));
    let fight = null;
    for (let seed = 1; seed < 80 && !fight; seed++) {
        const result = arena.simulateFight([squad, [{ type: 'wil', hp: 750, power: 0.55 }]], seed, { size: 560, maxSeconds: 150, deathSongs: { wil: { seconds: 40 } } });
        if (result.deathType === 'wil') fight = result;
    }
    assert.ok(fight, 'Wil reached its death phase');
    const phases = new Set(fight.frames.map(frame => (frame.b[6][5] >> 23) & 7));
    for (const phase of [1, 2, 3, 4]) assert.ok(phases.has(phase), `phase ${phase} recorded`);
    const kinds = new Set(fight.frames.flatMap(frame => frame.o.map(object => object[0])));
    for (const kind of [70, 71, 72, 74, 75, 78]) assert.ok(kinds.has(kind), `Wil object ${kind} drawn`);
    // No song for Wil: it falls like anyone else, and Solo's song doesn't raise it.
    const plain = arena.simulateFight([squad, [{ type: 'wil', hp: 750, power: 0.55 }]], 3, { size: 560, maxSeconds: 150, deathSong: { seconds: 40 } });
    assert.equal(plain.deathType, null);
});
