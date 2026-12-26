// Arenas people build: the rules, how fights play out on them, voting and the arena of the day.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const arena = require('../orbit-arena.js');
const maps = require('../orbit-maps.js');
const builder = require('../orbit-builder.js');

const DAY = 86400000;
const EVEN = Math.ceil(Date.now() / DAY / 2) * 2 * DAY + 3600000;
const rows = (...lines) => lines.join('');
const EMPTY = '.'.repeat(144);
const VOLCANO = {
    cells: rows('............', '.##......##.', '.#........#.', '............', '.....~~.....', '....~~~~....', '....~~~~....', '.....~~.....', '............', '.#........#.', '.##......##.', '............'),
    bumpers: [[6, 2], [6, 10]], portals: []
};
const PORTALS = {
    cells: rows('.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....'),
    bumpers: [], portals: [[1, 1, 11, 11], [11, 1, 1, 11]]
};
const LOPSIDED = { cells: rows('............', '#...........', ...Array(10).fill('............')), bumpers: [[5, 1]], portals: [[1, 4, 6, 10]] };

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-builder-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => new Promise(resolve => { if (!server.listening) return resolve(); server.close(() => resolve()); }));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}
async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: 'safe-password-123' }) });
    assert.equal(response.status, 201, `register ${username}`);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const call = async (method, url, body) => {
        const reply = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: reply.status, json: await reply.json().catch(() => null) };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body), del: url => call('DELETE', url) };
}
const said = async who => (await who.get('/api/messages?channel=general&after=0')).json.messages.map(message => message.content).join('\n');

test('a map has to be fair to stand in, and leave a way through', () => {
    const put = (cells, column, row, mark) => { const at = row * 12 + column; return cells.slice(0, at) + mark + cells.slice(at + 1); };
    const refuse = (map, why) => assert.throws(() => maps.clean({ bumpers: [], portals: [], cells: EMPTY, ...map }), error => error.statusCode === 400 && why.test(error.message), String(why));
    for (const good of [VOLCANO, PORTALS, LOPSIDED]) assert.deepEqual(maps.clean({ ...good, extra: 'ignored' }), good);
    refuse({}, /empty/);
    refuse({ cells: 'x'.repeat(144) }, /couldn’t be read/);
    refuse({ cells: '#' }, /couldn’t be read/);
    refuse({ bumpers: [[0, 4]] }, /couldn’t be read/);
    refuse({ bumpers: [[1.5, 4]] }, /couldn’t be read/);
    refuse({ bumpers: 'no' }, /couldn’t be read/);
    refuse({ cells: put(EMPTY, 2, 5, '#') }, /start areas/);
    refuse({ bumpers: [[4, 5]] }, /start areas/);
    refuse({ portals: [[1, 1, 3, 9]] }, /start areas/);
    refuse({ cells: put(EMPTY, 5, 5, '#'), bumpers: [[6, 6]] }, /on top of each other/);
    refuse({ bumpers: [[6, 6], [6, 7]] }, /on top of each other/);
    refuse({ portals: [[1, 1, 3, 1]] }, /further apart/);
    refuse({ cells: '#'.repeat(37) + '.'.repeat(107) }, /too many walls/);
    assert.ok(maps.clean({ cells: '#'.repeat(36) + '.'.repeat(108) }), 'every wall used, and still a way through');
    refuse({ cells: '~'.repeat(24) + '.'.repeat(120) }, /too much lava/);
    refuse({ bumpers: [[1, 1], [3, 1], [5, 1], [7, 1], [9, 1], [11, 1], [1, 11]] }, /too many bumpers/);
    // A wall across the middle needs a gap a ball fits through, or a portal.
    refuse({ cells: PORTALS.cells }, /can’t get to each other/);
    const gap = height => ({ cells: Array.from({ length: 12 }, (_, row) => (row >= 5 && row < 5 + height ? '............' : '.....#......')).join('') });
    refuse(gap(1), /can’t get to each other/);
    assert.ok(maps.clean(gap(2)));
    // A portal that stays on one side of the wall doesn't help.
    refuse({ cells: PORTALS.cells, portals: [[1, 1, 1, 11]] }, /can’t get to each other/);
    const twin = maps.mirrored(LOPSIDED);
    assert.equal(twin.cells[23], '#');
    assert.deepEqual([twin.bumpers, twin.portals], [[[7, 1]], [[11, 4, 6, 10]]]);
    assert.ok(maps.isSame(maps.mirrored(twin), LOPSIDED));
});

test('nobody ends up inside a wall, and the same fight always plays the same way', () => {
    const balls = arena.NORMAL_BALLS();
    let trips = 0, burns = 0;
    for (const [index, ball] of balls.entries()) {
        for (const map of [VOLCANO, PORTALS]) {
            const duo = index % 3 === 0, size = duo ? 460 : 360, other = balls[(index * 7 + 3) % balls.length];
            const sides = duo ? [[{ type: ball }, { type: other }], [{ type: other }, { type: ball }]] : [[{ type: ball }], [{ type: other }]];
            const fight = arena.simulateFight(sides, 5000 + index, { map: { ...map, name: 'Test', by: 'Ana' }, size, duo });
            assert.ok(fight.winner === 0 || fight.winner === 1);
            assert.equal(fight.hazard.id, 'map');
            for (const frame of fight.frames) {
                trips += frame.o.filter(object => object[0] === 95 && object[3] >= 36).length / 2;
                burns += frame.o.filter(object => object[0] === 92 && object[3] >= 40).length;
                frame.b.forEach((row, who) => {
                    assert.ok(row.every(Number.isFinite), `${ball} vs ${other}`);
                    // In the air or in the middle of a combo it's above the map.
                    if (row[2] <= 0 || (row[6] || 0) & 1 || frame.o.some(object => object[0] >= 140)) return;
                    const cell = map.cells[Math.floor(row[1] / size * 12) * 12 + Math.floor(row[0] / size * 12)];
                    assert.notEqual(cell, '#', `${ball} vs ${other}: ball ${who} is in a wall at ${row[0]},${row[1]}`);
                });
            }
        }
    }
    assert.ok(trips > 20, `balls use the portals (${trips})`);
    assert.ok(burns > 20, `lava burns (${burns})`);
    const once = () => JSON.stringify(arena.simulateFight([[{ type: 'archer' }], [{ type: 'splitter' }]], 77, { map: VOLCANO }));
    assert.equal(once(), once());
    // Without a map, nothing about a fight has changed.
    const plain = arena.simulateFight([[{ type: 'blade' }], [{ type: 'thorn' }]], 42);
    assert.equal(plain.hazard, null);
    assert.equal(plain.frames[0].b[0][0] < 100, true);
});

test('a portal by the side doesn’t keep a ball going round and round', () => {
    // Walls above and below each end: a ball moving straight up and down used to drop back in over and over.
    const map = {
        cells: rows('............', '.###....###.', '............', '............', '.....~~.....', '.....~~.....', '.....~~.....', '.....~~.....', '............', '............', '.###....###.', '............'),
        bumpers: [[6, 2], [6, 10]], portals: [[1, 6, 11, 6]]
    };
    let trips = 0, loops = 0;
    for (let seed = 1; seed <= 60; seed++) {
        const fight = arena.simulateFight([[{ type: 'bull' }], [{ type: 'thorn' }]], seed, { map });
        for (const who of [0, 1]) {
            const jumps = [];
            for (let at = 1; at < fight.frames.length; at++) {
                const now = fight.frames[at].b[who], before = fight.frames[at - 1].b[who];
                if (now[2] > 0 && fight.frames[at].o.some(object => object[0] === 95) && Math.abs(now[0] - before[0]) > 200) jumps.push(at);
            }
            trips += jumps.length;
            // Four trips inside four seconds is stuck.
            if (jumps.some((at, index) => index >= 3 && at - jumps[index - 3] < 60)) loops++;
        }
    }
    assert.ok(trips > 60, `they still get used (${trips})`);
    assert.equal(loops, 0);
});

test('saving, editing, voting and taking down', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, bo, cy] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Boo'), await join(baseUrl, 'Cyd')];
    assert.equal((await fetch(`${baseUrl}/api/arenas`)).status, 401);
    assert.equal((await ana.post('/api/arenas', { ...VOLCANO, name: '<b>' })).status, 400);
    assert.equal((await ana.post('/api/arenas', { cells: EMPTY, name: 'Nothing' })).status, 400);
    let res = await ana.post('/api/arenas', { ...VOLCANO, name: '  Hot   Potato ' });
    assert.equal(res.status, 201);
    const id = res.json.saved;
    assert.deepEqual([res.json.mine[0].name, res.json.mine[0].votes, res.json.mine[0].canRemove], ['Hot Potato', 0, true]);

    assert.equal((await ana.post(`/api/arenas/${id}/vote`, { on: true })).status, 400, 'not your own');
    assert.deepEqual([(await bo.post(`/api/arenas/${id}/vote`, { on: true })).json.arena.votes, (await bo.post(`/api/arenas/${id}/vote`, { on: true })).json.arena.votes], [1, 1], 'one each');
    assert.equal((await bo.post(`/api/arenas/${id}/vote`, { on: false })).json.arena.votes, 0);
    await bo.post(`/api/arenas/${id}/vote`, { on: true });

    // A new name keeps its votes, a new layout doesn't.
    res = await ana.post('/api/arenas', { ...VOLCANO, id, name: 'Hotter Potato' });
    assert.deepEqual([res.status, res.json.mine[0].name, res.json.mine[0].votes], [200, 'Hotter Potato', 1]);
    res = await ana.post('/api/arenas', { ...PORTALS, id, name: 'Hotter Potato' });
    assert.equal(res.json.mine[0].votes, 0);
    assert.equal((await bo.post('/api/arenas', { ...VOLCANO, id, name: 'Mine now' })).status, 404, 'someone else’s');

    for (let n = 2; n <= builder.MAX_EACH; n++) assert.equal((await ana.post('/api/arenas', { ...VOLCANO, name: `Arena ${n}` })).status, 201);
    assert.equal((await ana.post('/api/arenas', { ...VOLCANO, name: 'One more' })).status, 409);

    // What someone builds or votes for while ghosted only shows up for them.
    const cyd = state.accounts.get('cyd');
    cyd.ghosted = true;
    res = await cy.post('/api/arenas', { ...VOLCANO, name: 'Unseen' });
    const unseen = res.json.saved;
    assert.equal(res.json.mine.length, 1);
    assert.equal((await cy.post(`/api/arenas/${id}/vote`, { on: true })).json.arena.votes, 1);
    res = await bo.get('/api/arenas');
    assert.ok(!res.json.others.some(map => map.id === unseen));
    assert.equal(res.json.others.find(map => map.id === id).votes, 0);
    assert.equal((await bo.post(`/api/arenas/${unseen}/vote`, { on: true })).status, 404);
    assert.equal((await bo.post('/api/arena/challenge', { username: 'Ana', channel: 'general', arena: unseen })).status, 404);
    cyd.ghosted = false;

    state.accounts.get('boo').mutedUntil = Date.now() + 60000;
    assert.equal((await bo.post('/api/arenas', { ...VOLCANO, name: 'Quiet one' })).status, 403);
    assert.equal((await bo.del(`/api/arenas/${id}`)).status, 403);
    state.accounts.get('boo').role = 'moderator';
    res = await bo.del(`/api/arenas/${id}`);
    assert.equal(res.status, 200);
    assert.ok(!res.json.others.some(map => map.id === id));
    assert.equal((await ana.get('/api/arenas')).json.mine.length, builder.MAX_EACH - 1);
});

test('fighting on one: tests, challenges, 2v2 and replays', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, bo] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Boo')];
    for (const name of ['ana', 'boo']) state.accounts.get(name).arenaBall = 'bull';
    let res = await ana.post('/api/arenas/test', VOLCANO);
    assert.equal(res.status, 200, 'before it’s even saved');
    let battle = (await ana.get(`/api/arena/battles/${res.json.battle.id}`)).json.battle;
    assert.deepEqual([battle.fight.hazard.id, battle.fight.hazard.cells, battle.practice], ['map', VOLCANO.cells, true]);
    assert.equal((await ana.post('/api/arenas/test', { cells: EMPTY })).status, 400);

    const { saved: id } = (await ana.post('/api/arenas', { ...LOPSIDED, name: 'Hot Potato' })).json;
    assert.deepEqual((await bo.get('/api/arena')).json.arenas, [{ id, name: 'Hot Potato', by: 'Ana', mine: false }]);
    assert.equal((await ana.post('/api/arena/challenge', { username: 'Boo', channel: 'general', arena: 'nope' })).status, 404);
    res = await bo.post('/api/arena/challenge', { username: 'Ana', channel: 'general', arena: id });
    assert.equal(res.json.pending, true);
    assert.match(await said(ana), /challenged \*\*Ana\*\* \(Bull\) on \*\*Hot Potato\*\*!/);
    const challenge = [...state.arena.challenges.values()][0];
    challenge.opens = 0;
    res = await ana.post(`/api/arena/challenges/${challenge.id}/accept`);
    battle = (await ana.get(`/api/arena/battles/${res.json.battle.id}`)).json.battle;
    assert.deepEqual([battle.hazard, battle.arena, battle.fight.hazard.by], ['map', 'Hot Potato', 'Ana']);
    // It may have been mirrored to be fair, but it's still that map.
    assert.ok(maps.isSame(battle.fight.hazard, LOPSIDED) || maps.isSame(battle.fight.hazard, maps.mirrored(LOPSIDED)));
    // Deleting the map doesn't break the replay.
    res = await ana.post('/api/colosseum/replays', { battleId: battle.id });
    assert.ok(res.status < 300, JSON.stringify(res.json));
    await ana.del(`/api/arenas/${id}`);
    const list = (await ana.get('/api/colosseum/replays')).json;
    const replay = Object.values(list).filter(Array.isArray).flat().find(item => item.arena === 'Hot Potato');
    const again = (await ana.get(`/api/colosseum/replays/${replay.id}`)).json;
    assert.deepEqual((again.battle || again.replay.battle).fight.frames, battle.fight.frames);

    state.arena.busy.clear();
    const { saved: other } = (await ana.post('/api/arenas', { ...VOLCANO, name: 'Volcano' })).json;
    res = await ana.post('/api/duos', { bots: true, arena: other });
    battle = (await ana.get(`/api/arena/battles/${res.json.battle.id}`)).json.battle;
    assert.deepEqual([battle.arena, battle.fight.size], ['Volcano', 460]);
    res = await ana.post('/api/duos', { channel: 'general', arena: other });
    assert.equal(res.json.lobby?.arena ?? null, res.status === 201 ? 'Volcano' : null);
    // Armies and squads keep their own arena.
    const side = count => ({ members: Array.from({ length: count }, () => ({ type: 'blade' })), fighters: [], army: 0 });
    assert.equal(arena.fightSides(side(3), side(1), { map: VOLCANO }).fight.hazard, null);
});

test('three votes put it up every other day, for everyone', async t => {
    const { baseUrl, state } = await startServer(t);
    const people = {};
    for (const name of ['Ana', 'Boo', 'Cyd', 'Dee', 'Eli']) people[name] = await join(baseUrl, name);
    const make = async (who, name) => (await people[who].post('/api/arenas', { ...VOLCANO, name })).json.saved;
    const vote = (id, ...names) => Promise.all(names.map(name => people[name].post(`/api/arenas/${id}/vote`, { on: true })));
    const first = await make('Ana', 'First'), second = await make('Boo', 'Second');
    await vote(first, 'Boo', 'Cyd');
    assert.equal(maps.mapOfDay(state, EVEN), null, 'two votes aren’t enough');
    assert.notEqual(arena.currentHazard(state, EVEN).id, 'map');
    await vote(first, 'Dee');
    await vote(second, 'Ana', 'Cyd', 'Dee', 'Eli');
    assert.equal(maps.mapOfDay(state, EVEN).name, 'Second', 'most votes first');
    assert.equal(arena.currentHazard(state, EVEN).map.by, 'Boo');
    assert.equal(maps.mapOfDay(state, EVEN + DAY), null, 'the usual ones have the days between');
    assert.equal(maps.mapOfDay(state, EVEN + 2 * DAY).name, 'First', 'then it’s the other one’s turn');
    assert.equal(maps.mapOfDay(state, EVEN + 4 * DAY).name, 'Second');

    // Changing it during the day doesn't change today's.
    await people.Boo.post('/api/arenas', { ...PORTALS, id: second, name: 'Second' });
    assert.equal(maps.mapOfDay(state, EVEN + 4 * DAY).cells, VOLCANO.cells);
    // Banned or deleted, it comes down straight away.
    state.accounts.get('boo').banned = true;
    assert.equal(maps.mapOfDay(state, EVEN + 4 * DAY).name, 'First');
    await people.Ana.del(`/api/arenas/${first}`);
    assert.equal(maps.mapOfDay(state, EVEN + 4 * DAY), null);
    state.accounts.get('boo').banned = false;

    // Announced once, and a developer's own pick still comes first.
    const third = await make('Cyd', 'Third');
    await vote(third, 'Ana', 'Boo', 'Dee');
    const day = EVEN + 6 * DAY;
    await builder.tick(state, state.nexusDeps, day);
    await builder.tick(state, state.nexusDeps, day);
    assert.equal((await said(people.Ana)).split('Today’s arena is **Third**, built by **Cyd**').length, 2);
    arena.setHazardOverride(state, 'storm', day + 1000);
    assert.equal(arena.currentHazard(state, day).id, 'storm');
    // It has to be there for a 2v2, a tournament and the Relic too: they all ask the same place.
    assert.deepEqual(Object.keys(arena.stageFor(state, day)), ['hazard']);
    assert.equal(arena.stageFor(state, day + 2000).map.name, 'Third');
});
