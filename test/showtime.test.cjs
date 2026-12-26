// Secret fusions, 2v2 fights, ball styles and walkouts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const arena = require('../orbit-arena.js');
const duo = require('../orbit-duo.js');
const fusions = require('../orbit-fusions.js');
const style = require('../orbit-style.js');

const PASSWORD = 'safe-password-123';

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-showtime-'));
        t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    }
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    const closed = new Promise(resolve => { server.once('close', resolve); });
    t.after(() => new Promise(resolve => { if (!server.listening) return resolve(); server.close(() => resolve()); }));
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
    const response = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD }) });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}
const texts = async (who, channel = 'general') => (await who.get(`/api/messages?channel=${channel}&after=0`)).json.messages;
const finite = fight => fight.frames.every(frame => frame.b.every(row => row.every(Number.isFinite)) && frame.o.every(row => row.every(Number.isFinite)));

test('every secret can be picked, fights cleanly and replays the same way', () => {
    const store = fusions.secretStore({});
    assert.equal(fusions.IDS.length, 8);
    const seen = new Set();
    for (const id of fusions.IDS) {
        const parts = store.recipes[id];
        assert.equal(new Set(parts).size, parts.length, `${id} never asks for the same ball twice`);
        for (const ball of parts) assert.ok(arena.BALLS[ball] && !arena.BALLS[ball].devOnly, `${ball} is an ordinary ball`);
        const key = [...parts].sort().join('+');
        assert.ok(!seen.has(key), `${id} has a mix of its own`);
        seen.add(key);
        const item = { id: `hy-0000${fusions.IDS.indexOf(id)}a`, owner: 'x', parts, contact: 5, hp: 90, name: 'Test', icon: '🧪', color: '#888888', secret: id };
        arena.BALLS[item.id] = arena.hybridBall(item);
        const sides = [[{ type: item.id }], [{ type: 'blade' }]];
        const fight = arena.simulateFight(sides, 7, {});
        assert.ok(finite(fight), `${id} draws clean numbers`);
        assert.ok(fight.frames.some(frame => frame.o.some(([kind]) => kind >= 120 && kind < 130)), `${id} uses its own move`);
        assert.deepEqual(fight.frames, arena.simulateFight(sides, 7, {}).frames);
        delete arena.BALLS[item.id];
    }
});

test('working out a secret mix reveals it, credits the first finder and never leaks the recipe', async t => {
    const { baseUrl, state, directory, close } = await startServer(t);
    const [ana, bo, dev, gho] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Bob'), await join(baseUrl, 'Dev'), await join(baseUrl, 'Gho')];
    for (const name of ['ana', 'bob', 'gho']) Object.assign(state.accounts.get(name), { eddies: 90000, xp: 9000 });
    state.accounts.get('dev').role = 'developer';
    let lab = (await ana.get('/api/colosseum/fusion')).json;
    assert.equal(lab.secrets.length, 8);
    assert.ok(lab.secrets.every(slot => slot.secret === null && slot.riddle && !slot.by));
    const { recipes } = fusions.secretStore(state.extras.plus);
    // Nothing the page is told gives a name, an id or a recipe away.
    const told = JSON.stringify(lab.secrets);
    for (const id of fusions.IDS) assert.ok(!told.includes(fusions.SECRETS[id].name) && !told.includes(`"${id}"`), `${id} stays a secret`);
    assert.equal((await ana.get('/api/colosseum/fusion/recipes')).status, 403);
    const shown = await dev.get('/api/colosseum/fusion/recipes');
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.json.recipes.map(recipe => recipe.balls.map(ball => ball.id)), fusions.IDS.map(id => recipes[id]));

    // Close, but not it: a whisper says one of them belongs.
    const [first, second] = recipes.geyser;
    const other = arena.NORMAL_BALLS().find(ball => ball !== first && ball !== second && !fusions.secretFor(state.extras.plus, [first, ball]));
    let res = await ana.post('/api/colosseum/fusion', { balls: [first, other], name: 'So Close' });
    assert.equal(res.status, 201);
    assert.equal(res.json.secret, null);
    assert.ok(res.json.near >= 1);

    // A developer's own find doesn't take the credit.
    res = await dev.post('/api/colosseum/fusion', { balls: recipes.geyser, name: 'Dev Try' });
    assert.equal(res.json.secret.id, 'geyser');
    assert.equal(res.json.secret.first, false);
    assert.equal(fusions.secretStore(state.extras.plus).found.geyser, undefined);

    // A ghosted finder is told they were first, and nobody else hears about it.
    state.accounts.get('gho').ghosted = true;
    const ghosted = state.nexusDeps.accountIsGhosted(state.accounts.get('gho'));
    if (ghosted) {
        res = await gho.post('/api/colosseum/fusion', { balls: recipes.geyser, name: 'Quiet One' });
        assert.equal(res.json.secret.first, true);
        assert.equal((await gho.get('/api/colosseum/fusion')).json.secrets.find(slot => slot.secret)?.by, 'Gho');
        assert.equal((await bo.get('/api/colosseum/fusion')).json.secrets.some(slot => slot.by), false);
    }

    // The order doesn't matter.
    res = await ana.post('/api/colosseum/fusion', { balls: [...recipes.geyser].reverse(), name: 'My Geyser' });
    assert.equal(res.status, 201);
    assert.equal(res.json.secret.name, fusions.SECRETS.geyser.name);
    assert.equal(res.json.secret.first, true);
    assert.equal(res.json.hybrid.name, 'My Geyser');
    assert.equal(res.json.hybrid.secret.id, 'geyser');
    assert.ok(arena.BALLS[res.json.hybrid.id].abilities.includes('x-geyser'));
    assert.ok((await texts(bo)).some(message => /Ana\*\* found a secret fusion/.test(message.content)));
    // Second place gets the ball, not the credit.
    res = await bo.post('/api/colosseum/fusion', { balls: recipes.geyser, name: 'Me Too' });
    assert.equal(res.json.secret.first, false);
    lab = (await bo.get('/api/colosseum/fusion')).json;
    assert.equal(lab.secrets.find(slot => slot.secret).by, 'Ana');

    // Adding the last ball to a hybrid counts too.
    const [a, b, c] = recipes.superstorm;
    res = await bo.post('/api/colosseum/fusion', { balls: [a, b], name: 'Almost' });
    res = await bo.post(`/api/colosseum/fusion/${res.json.hybrid.id}/add`, { ball: c });
    assert.equal(res.json.secret.id, 'superstorm');
    await close();
    const again = await startServer(t, directory);
    const kept = fusions.secretStore(again.state.extras.plus);
    assert.deepEqual(kept.recipes, recipes, 'the recipes survive a restart');
    assert.equal(kept.found.geyser.by, 'Ana');
});

test('styles cost eddies, are only yours once bought and never reach the fight', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, bo] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Bob')];
    const account = state.accounts.get('ana');
    account.eddies = 2000;
    let res = await ana.post('/api/style/wear', { kind: 'hat', id: 'crown' });
    assert.equal(res.status, 403);
    assert.equal((await ana.post('/api/style/buy', { key: 'hat:crown' })).status, 400, 'can’t afford it');
    assert.equal((await ana.post('/api/style/buy', { key: '__proto__' })).status, 404);
    assert.equal((await ana.post('/api/style/wear', { kind: 'owned', id: 'x' })).status, 400);
    res = await ana.post('/api/style/buy', { key: 'trail:flame' });
    assert.equal(res.status, 200);
    assert.equal(res.json.eddies, 800);
    assert.equal(res.json.wearing.trail, 'flame');
    assert.equal((await ana.post('/api/style/buy', { key: 'trail:flame' })).status, 409);
    assert.equal(account.eddies, 800, 'only paid once');
    assert.equal((await ana.post('/api/style/buy', { key: 'taunt:next' })).status, 200);
    assert.deepEqual(style.look(state, account), { trail: 'flame', taunt: 'Next!' });
    assert.equal(style.look(state, state.accounts.get('bob')), undefined);
    assert.equal((await ana.post('/api/style/walkout', { nickname: '<b>hi</b>', songAt: 3 })).status, 400);
    res = await ana.post('/api/style/walkout', { nickname: '  The   Night Shift ', songAt: 41.26 });
    assert.equal(res.json.nickname, 'The Night Shift');
    assert.equal(res.json.songAt, 41.3);
    // If the save fails nothing is charged and nothing is handed over.
    const deps = state.nexusDeps, saveExtras = deps.saveExtras, log = console.error;
    deps.saveExtras = async () => { throw new Error('disk full'); };
    console.error = () => {};
    assert.equal((await ana.post('/api/style/buy', { key: 'pose:spin' })).status, 500);
    deps.saveExtras = saveExtras;
    console.error = log;
    assert.equal(account.eddies, 300 + 200);
    assert.equal((await ana.get('/api/style')).json.catalog.find(item => item.key === 'pose:spin').owned, false);
    assert.equal((await bo.get('/api/style')).json.wearing.entrance, 'spotlight', 'everyone has the spotlight');
});

test('a one on one starts with both walkouts, and the result waits for them', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, bo] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Bob')];
    state.accounts.get('ana').eddies = 5000;
    await ana.post('/api/style/buy', { key: 'entrance:thunder' });
    await ana.post('/api/style/walkout', { nickname: 'Storm Queen', songAt: 12 });
    assert.equal((await ana.post('/api/arena/challenge', { username: 'Bob', channel: 'general' })).status, 200);
    const pending = [...arena.arenaMemory(state).challenges.values()][0];
    pending.opens = 0; // everyone who wanted to has had their chance to bet
    const started = Date.now();
    const res = await bo.post(`/api/arena/challenges/${pending.id}/accept`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const { battle } = (await ana.get(`/api/arena/battles/${res.json.battle.id}`)).json;
    assert.equal(battle.walkouts.length, 2);
    assert.equal(battle.walkouts[0].entrance, 'thunder');
    assert.equal(battle.walkouts[0].nickname, 'Storm Queen');
    assert.equal(battle.walkouts[1].entrance, 'spotlight');
    assert.equal(battle.walkouts[1].song, null);
    const length = (battle.fight.frames.length / battle.fight.fps) * 1000;
    assert.ok(battle.endsAt - started >= length + 2 * style.WALKOUT_MS, 'the fight isn’t over until the walkouts and the fight are');
});

test('two on two: every combo works, and the numbers stay clean', () => {
    const pick = kind => arena.NORMAL_BALLS().find(ball => duo.styleOf(ball, arena.BALLS) === kind) || arena.NORMAL_BALLS()[0];
    const seen = new Set();
    for (const [left, right] of [['brawler', 'brawler'], ['shooter', 'shooter'], ['trickster', 'trickster'], ['brawler', 'shooter'], ['brawler', 'trickster'], ['shooter', 'trickster']]) {
        for (let seed = 1; seed < 9 && !seen.has(`${left}${right}`); seed++) {
            const sides = [[{ type: pick(left), hp: 120 }, { type: pick(right), hp: 120 }], [{ type: 'blade', hp: 110 }, { type: 'archer', hp: 110 }]];
            const fight = arena.simulateFight(sides, seed, { size: 460, maxSeconds: 75, duo: true });
            assert.ok(finite(fight));
            assert.deepEqual(fight.team, [0, 0, 1, 1]);
            assert.ok(fight.frames.every(frame => frame.m.length === 2 && frame.m.every(full => full >= 0 && full <= 100)));
            if (fight.frames.some(frame => frame.o.some(([kind, , , , , team]) => kind === 145 && team === 0))) seen.add(`${left}${right}`);
            assert.equal(fight.combos[0], duo.comboFor(pick(left), pick(right), arena.BALLS));
        }
    }
    assert.equal(seen.size, 6, 'every pairing pulled off its combo');
});

test('a 2v2 fills up from chat, takes bets, counts for everyone and turns dev balls away', async t => {
    const { baseUrl, state } = await startServer(t);
    const people = {};
    for (const name of ['Ana', 'Bob', 'Cyd', 'Dee', 'Eve', 'Gho']) people[name] = await join(baseUrl, name);
    for (const account of state.accounts.values()) account.xp = 5000;
    const { Ana, Bob: Bo, Cyd: Cy, Dee, Eve } = people;
    assert.equal((await Ana.post('/api/duos', { channel: 'general', partner: 'Nobody' })).status, 404);
    assert.equal((await Ana.post('/api/duos', { channel: 'general', partner: 'Ana' })).status, 400);
    assert.equal((await Ana.post('/api/duos', { channel: 'nowhere' })).status, 400);
    let res = await Ana.post('/api/duos', { channel: 'general', partner: 'Bob' });
    assert.equal(res.status, 201);
    const { id } = res.json.lobby;
    assert.ok((await texts(Eve)).some(message => message.duoId === id), 'the card is in chat');
    assert.equal((await Ana.post('/api/duos', { channel: 'general' })).status, 409, 'one at a time');
    assert.equal((await Cy.post(`/api/duos/${id}/join`, { side: 0 })).status, 403, 'that seat is saved for Bo');
    state.accounts.get('cyd').arenaBall = 'solosinned';
    state.extras.plus.devBallAccess ||= {};
    const dev = Object.keys(arena.BALLS).find(ball => arena.BALLS[ball].devOnly && !arena.BALLS[ball].hidden);
    state.accounts.get('cyd').role = 'developer';
    state.accounts.get('cyd').arenaBall = dev;
    assert.equal((await Cy.post(`/api/duos/${id}/join`, { side: 1 })).status, 400, 'dev balls stay out');
    state.accounts.get('cyd').role = 'member';
    state.accounts.get('cyd').arenaBall = 'archer';
    assert.equal((await Bo.post(`/api/duos/${id}/join`, { side: 0 })).status, 200);
    assert.equal((await Cy.post(`/api/duos/${id}/join`, { side: 1 })).status, 200);
    assert.equal((await Eve.post(`/api/duos/${id}/bots`)).status, 403);
    res = await Dee.post(`/api/duos/${id}/join`, { side: 1 });
    assert.equal(res.json.lobby.status, 'betting');
    assert.equal((await Eve.post(`/api/duos/${id}/join`, { side: 1 })).status, 409);
    // The four of them can't bet. Anyone else can.
    for (const who of [Ana, Bo, Cy, Dee]) assert.equal((await who.post(`/api/arena/bets/${id}`, { side: 'from', amount: 50 })).status, 400);
    res = await Eve.post(`/api/arena/bets/${id}`, { side: 'from', amount: 50 });
    assert.equal(res.status, 200);
    assert.equal(res.json.book.from, 'Ana & Bob');
    let lobby;
    for (let tries = 0; tries < 60; tries++) {
        lobby = (await Eve.get(`/api/duos/${id}`)).json.lobby;
        if (lobby.battleId) break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(lobby.battleId, 'the fight starts on its own');
    const { battle } = (await Eve.get(`/api/arena/battles/${lobby.battleId}`)).json;
    assert.deepEqual(battle.fighters.map(player => player.username), ['Ana', 'Bob', 'Cyd', 'Dee']);
    assert.equal(battle.walkouts.length, 2);
    assert.equal(battle.walkouts[0].fighters.length, 2);
    const { records } = arena.bountyStore(state);
    for (const [index, name] of ['ana', 'bob', 'cyd', 'dee'].entries()) {
        const won = battle.winner === (index < 2 ? 0 : 1);
        assert.equal(records[name].wins, won ? 1 : 0, `${name}'s wins`);
        assert.equal(records[name].losses, won ? 0 : 1, `${name}'s losses`);
    }
});

test('a 2v2 with bots is just for fun, and a ghosted member finds out nothing', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, bo] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Bob')];
    const before = (await texts(bo)).length;
    let res = await ana.post('/api/duos', { bots: true });
    assert.equal(res.status, 200);
    assert.equal(res.json.battle.practice, true);
    const { battle } = (await ana.get(`/api/arena/battles/${res.json.battle.id}`)).json;
    assert.equal(battle.fighters.filter(player => player.bot).length, 3);
    assert.equal(battle.walkouts[1], null, 'bots don’t walk out');
    assert.equal(arena.bountyStore(state).records.ana?.wins || 0, 0);
    assert.equal((await texts(bo)).length, before, 'nothing goes in chat');
    // Called off by whoever opened it.
    res = await bo.post('/api/duos', { channel: 'general' });
    const { id } = res.json.lobby;
    assert.equal((await bo.post(`/api/duos/${id}/leave`)).json.lobby.status, 'cancelled');
    assert.equal((await bo.post(`/api/duos/${id}/leave`)).status, 409);
    state.accounts.get('bob').ghosted = true;
    if (state.nexusDeps.accountIsGhosted(state.accounts.get('bob'))) {
        res = await bo.post('/api/duos', { channel: 'general' });
        assert.equal(res.status, 409);
        assert.doesNotMatch(res.json.error, /ghost/i);
    }
});
