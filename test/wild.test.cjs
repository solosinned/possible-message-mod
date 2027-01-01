const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const arena = require('../orbit-arena.js');
const balls = require('../orbit-balls.js');
const swap = require('../orbit-swap.js');
const wild = require('../orbit-wild.js');

const PASSWORD = 'safe-password-123';
const HOUR = 3600000;

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-wild-'));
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
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body), put: (url, body = {}) => call('PUT', url, body), patch: (url, body = {}) => call('PATCH', url, body), del: url => call('DELETE', url) };
}
async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD }) });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}
const texts = async (who, channel = 'general') => (await who.get(`/api/messages?channel=${channel}&after=0`)).json.messages;

test('there are twenty new ordinary balls and every one of them can fight', () => {
    // The Outage ball only comes from the comeback crate, so it isn't an ordinary one.
    assert.deepEqual(balls.IDS.filter(id => arena.BALLS[id].exclusive), ['outage']);
    assert.equal(balls.IDS.filter(id => !arena.BALLS[id].exclusive).length, 20);
    assert.equal(arena.NORMAL_BALLS().length, 38);
    for (const id of balls.IDS) {
        const fight = arena.simulateBattle(id, 'blade', 42);
        assert.ok([0, 1].includes(fight.winner), `${id} finishes its fight`);
        assert.ok(fight.frames.every(frame => frame.b.every(row => row.every(Number.isFinite)) && frame.o.every(row => row.every(Number.isFinite))), `${id} draws clean numbers`);
        assert.deepEqual(fight.frames, arena.simulateBattle(id, 'blade', 42).frames, `${id} replays the same way`);
    }
    // A Parrot fights with what it copied, and says so.
    const parrot = arena.simulateBattle('parrot', 'blade', 42);
    assert.ok(parrot.copied.some(([index, ability]) => index === 0 && ability === 'blade'));
});

test('you can fuse up to five balls and add one more to a hybrid you have', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const account = state.accounts.get('ana');
    Object.assign(account, { eddies: 9000, xp: 5000 });
    let res = await ana.post('/api/colosseum/fusion', { balls: ['blade', 'frog', 'blade'], name: 'Twice Over' });
    assert.equal(res.status, 400, 'the same ball can’t go in twice');
    res = await ana.post('/api/colosseum/fusion', { balls: ['blade', 'frog', 'hive', 'bull', 'shark', 'tar'], name: 'Too Much' });
    assert.equal(res.status, 400, 'six is too many');
    res = await ana.post('/api/colosseum/fusion', { balls: ['blade', 'frog', 'hive', 'bull', 'shark'], name: 'Five Alive' });
    assert.equal(res.status, 400, 'five costs more than she has');
    assert.equal(account.eddies, 9000);
    res = await ana.post('/api/colosseum/fusion', { balls: ['blade', 'frog', 'hive', 'bull'], name: 'Swamp Thing', icon: 'frog', equip: true });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual(res.json.hybrid.abilities, ['blade', 'frog', 'hive', 'bull']);
    assert.equal(res.json.hybrid.icon, '🐸');
    assert.equal(account.eddies, 1000);
    const first = res.json.hybrid.id;
    assert.equal(account.arenaBall, first);
    res = await ana.post(`/api/colosseum/fusion/${first}/add`, { ball: 'shark' });
    assert.equal(res.status, 400, 'she can’t pay for the fifth yet');
    account.eddies = 7000;
    res = await ana.post(`/api/colosseum/fusion/${first}/add`, { ball: 'frog' });
    assert.equal(res.status, 400, 'it already has a Frog');
    res = await ana.post(`/api/colosseum/fusion/${first}/add`, { ball: 'shark' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.hybrid.abilities.length, 5);
    assert.equal(res.json.hybrid.name, 'Swamp Thing');
    assert.equal(account.eddies, 0, 'only the difference is charged');
    assert.equal(account.arenaBall, res.json.hybrid.id, 'it stays equipped');
    assert.equal((await ana.get('/api/colosseum/fusion')).json.hybrids.length, 1);
    res = await ana.post(`/api/colosseum/fusion/${res.json.hybrid.id}/add`, { ball: 'tar' });
    assert.equal(res.status, 400, 'five is the most');
});

test('dev balls can be fused, but only by people the developer picked', async t => {
    const { baseUrl, state, directory, close } = await startServer(t);
    const [dev, ana, ben] = [await join(baseUrl, 'Dev'), await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben')];
    state.accounts.get('dev').role = 'developer';
    for (const id of ['ana', 'ben']) Object.assign(state.accounts.get(id), { eddies: 20000, xp: 5000 });
    const access = (who, body) => who.post('/api/arena/access', body);
    // Having a dev ball isn't enough, and nobody can give themselves permission.
    assert.equal((await access(dev, { username: 'Ana', ball: 'zyl' })).status, 200);
    assert.equal((await ana.post('/api/colosseum/fusion', { balls: ['zyl', 'blade'], name: 'Not Yet' })).status, 403);
    assert.equal((await access(ana, { username: 'Ana', fuse: true })).status, 403);
    assert.ok(!(await ana.get('/api/colosseum/fusion')).json.balls.some(ball => ball.dev));
    let res = await access(dev, { username: 'ana', fuse: true });
    assert.deepEqual(res.json.fusers, [{ username: 'Ana', balls: 1 }]);
    assert.equal((await ana.get('/api/arena')).json.fusers, undefined, 'only the developer sees who was picked');
    // Only the dev balls she was given are on offer.
    res = await ana.get('/api/colosseum/fusion');
    assert.deepEqual(res.json.balls.filter(ball => ball.dev).map(ball => ball.id), ['zyl']);
    assert.equal((await ana.post('/api/colosseum/fusion', { balls: ['zyl', 'erebus'], name: 'Reaching' })).status, 403);
    res = await ana.post('/api/colosseum/fusion', { balls: ['zyl', 'blade'], name: 'Zyl Edge', equip: true });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const { id, hp } = res.json.hybrid;
    assert.equal(hp, Math.round(arena.BALLS.zyl.hp * 0.8));
    assert.ok(arena.BALLS[id].abilities.includes('blade') && arena.BALLS.zyl.abilities.every(ability => arena.BALLS[id].abilities.includes(ability)), 'it has everything both can do');
    // It counts as a dev ball: no Relic, no standard tournaments, no levels.
    assert.equal((await ana.post('/api/wild/relic/challenge')).status, 403);
    assert.equal((await ana.post('/api/colosseum/tournaments', { name: 'Fair Cup', size: 4, fee: 0, rules: 'standard' })).status, 400);
    assert.equal((await ana.get('/api/arena')).json.levels[id], undefined);
    assert.equal((await access(dev, { username: 'Ben', ball: id })).status, 400, 'someone’s hybrid can’t be handed out');
    // Ben was picked but has no dev balls, so there is nothing for him to add.
    await access(dev, { username: 'Ben', fuse: true });
    assert.equal((await ben.post('/api/colosseum/fusion', { balls: ['zyl', 'blade'], name: 'Copycat' })).status, 403);
    // Everything is still there after a restart.
    await close();
    const again = await startServer(t, directory);
    const login = async who => client(again.baseUrl, (await fetch(`${again.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: who, password: PASSWORD }) })).headers.get('set-cookie').split(';')[0]);
    assert.equal(again.state.accounts.get('ana').fuseDev, true);
    const [dev2, ana2] = [await login('Dev'), await login('Ana')];
    assert.equal((await ana2.get('/api/arena')).json.ball, id);
    // Taking permission back locks the hybrid. Giving it back unlocks it.
    await access(dev2, { username: 'Ana', fuse: false });
    assert.equal((await ana2.get('/api/arena')).json.ball, arena.DEFAULT_BALL);
    assert.equal((await ana2.get('/api/colosseum/fusion')).json.hybrids[0].locked, true);
    assert.equal((await ana2.post('/api/arena/ball', { ball: id })).status, 403);
    assert.equal((await ana2.post(`/api/colosseum/fusion/${id}/add`, { ball: 'frog' })).status, 403);
    await access(dev2, { username: 'Ana', fuse: true });
    assert.equal((await ana2.get('/api/arena')).json.ball, id);
    // So does losing the dev ball that's in it.
    await access(dev2, { username: 'Ana', ball: 'zyl', grant: false });
    assert.equal((await ana2.get('/api/arena')).json.ball, arena.DEFAULT_BALL);
});

test('fused dev balls fight without breaking, and rise again when Solo or Wil is in them', () => {
    const colosseum = require('../orbit-colosseum.js');
    const make = (name, parts) => {
        const item = colosseum.buildHybrid({ owner: { username: 'Dev' }, name, parts, icon: '' });
        arena.ensureHybrids({ extras: { plus: { hybrids: { items: [item] } } } });
        return item.id;
    };
    // Omega's laser and Prism's sweep share a clock, which used to crash the fight.
    const beams = make('Two Beams', ['omega', 'prism']);
    for (let seed = 1; seed <= 12; seed++) assert.ok([0, 1].includes(arena.simulateFight([[{ type: beams }], [{ type: 'colossus' }]], seed).winner));
    const dev = Object.keys(arena.BALLS).filter(id => arena.BALLS[id].devOnly && !arena.BALLS[id].hidden && !arena.BALLS[id].hybridOf);
    dev.forEach((id, i) => {
        const type = make(`Mix ${i}`, [id, dev[(i + 7) % dev.length], dev[(i + 13) % dev.length]]);
        const fight = arena.simulateFight([[{ type }], [{ type: dev[(i + 3) % dev.length] }]], i + 1);
        assert.ok(!/null/.test(JSON.stringify(fight.frames)), `${arena.BALLS[type].hybrid} has only real numbers`);
    });
    const songs = arena.deathSongsFor({ extras: { settings: { deathSong: { data: 'x', seconds: 40 } } } }, ['blade']);
    assert.equal(songs, undefined);
    for (const [part, settings] of [['solosinned', { deathSong: { data: 'x', seconds: 40 } }], ['wil', { deathSongs: { wil: { data: 'x', seconds: 40 } } }]]) {
        const type = make(`Risen ${part}`, [part, 'zyl']);
        const deathSongs = arena.deathSongsFor({ extras: { settings } }, [type]);
        assert.deepEqual(deathSongs, { [type]: { seconds: 40, ball: part } });
        let rose = 0;
        for (let seed = 1; seed <= 12 && !rose; seed++) if (arena.simulateFight([[{ type, hp: 200 }], [{ type: part, power: 8 }]], seed, { deathSongs }).deathType === type) rose++;
        assert.equal(rose, 1, `a hybrid with ${part} rises again`);
        assert.ok(arena.squadRules(type).power > arena.squadRules(part).power, 'and a squad gets more help against it than against the ball alone');
    }
});

test('two members make an egg, keep it warm, and both get the baby', async t => {
    const { baseUrl, state, directory, close } = await startServer(t);
    const [ana, ben, cat] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben'), await join(baseUrl, 'Cat')];
    for (const id of ['ana', 'ben', 'cat']) state.accounts.get(id).eddies = 2000;
    let res = await ana.post('/api/wild/eggs', { username: 'Ana', ball: 'frog' });
    assert.equal(res.status, 400, 'not with yourself');
    res = await ana.post('/api/wild/eggs', { username: 'Ben', ball: 'solosinned' });
    assert.equal(res.status, 400, 'no developer balls');
    res = await ana.post('/api/wild/eggs', { username: 'Ben', ball: 'frog' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(state.accounts.get('ana').eddies, 1500);
    // Taking it back refunds it.
    res = await ben.post(`/api/wild/eggs/${res.json.eggs[0].id}/decline`);
    assert.equal(res.status, 200);
    assert.equal(state.accounts.get('ana').eddies, 2000);
    res = await ana.post('/api/wild/eggs', { username: 'Ben', ball: 'frog' });
    const id = res.json.eggs[0].id;
    assert.equal((await cat.post(`/api/wild/eggs/${id}/accept`, { ball: 'tar' })).status, 404, 'it isn’t Cat’s egg');
    assert.equal((await ana.post(`/api/wild/eggs/${id}/accept`, { ball: 'tar' })).status, 409, 'Ana can’t answer for Ben');
    res = await ben.post(`/api/wild/eggs/${id}/accept`, { ball: 'spider' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(state.accounts.get('ben').eddies, 1500);
    assert.equal((await ana.post('/api/wild/eggs', { username: 'Cat', ball: 'frog' })).status, 409, 'one egg at a time');
    // Chatting warms it, at most once a minute.
    const egg = state.extras.plus.eggs.items[0];
    await ana.post('/api/messages', { channel: 'general', content: 'hello egg' });
    await ana.post('/api/messages', { channel: 'general', content: 'hello again' });
    assert.equal(egg.chat, 1);
    const now = Date.now();
    assert.ok(wild.warmth(egg, now) < 5);
    await wild.tick(state, state.nexusDeps, now + 6 * HOUR);
    assert.equal(state.extras.plus.eggs.items.length, 1, 'half a day hasn’t passed');
    await wild.tick(state, state.nexusDeps, now + 13 * HOUR);
    assert.equal(state.extras.plus.eggs.items.length, 0);
    const [hers, his] = [(await ana.get('/api/wild/eggs')).json.babies, (await ben.get('/api/wild/eggs')).json.babies];
    assert.equal(hers.length, 1);
    assert.equal(his.length, 1);
    assert.deepEqual(hers[0].abilities.slice(0, 2), ['frog', 'spider']);
    assert.deepEqual(hers[0].abilities, his[0].abilities);
    assert.equal((await ana.post('/api/arena/ball', { ball: hers[0].id })).status, 200);
    assert.equal((await ben.post('/api/arena/ball', { ball: hers[0].id })).status, 403, 'each parent has their own');
    res = await ana.patch(`/api/wild/babies/${hers[0].id}`, { name: 'Webby Toad' });
    assert.equal(res.json.babies[0].name, 'Webby Toad');
    // A baby doesn't take up a fusion slot, and it's still there after a restart.
    assert.equal((await ana.get('/api/colosseum/fusion')).json.hybrids.length, 0);
    await close();
    delete arena.BALLS[hers[0].id];
    const again = await startServer(t, directory);
    assert.equal(arena.BALLS[hers[0].id].name, 'Webby Toad');
    assert.equal(again.state.accounts.get('ana').arenaBall, hers[0].id);
});

test('hatching: same ball twice is a pure-bred, and luck adds a trait or a shine', () => {
    const luck = values => () => values.shift();
    assert.deepEqual(wild.hatchParts('frog', 'frog', luck([0.9, 0.9])), { parts: ['frog'], mutated: false, shiny: false });
    const lucky = wild.hatchParts('frog', 'tar', luck([0.01, 0.5, 0.01]));
    assert.equal(lucky.parts.length, 3);
    assert.equal(new Set(lucky.parts).size, 3);
    assert.ok(lucky.mutated && lucky.shiny);
    assert.ok(arena.NORMAL_BALLS().every(a => arena.NORMAL_BALLS().every(b => /^[\p{L}\p{N}][\p{L}\p{N} '’-]{2,23}$/u.test(wild.babyName(arena.BALLS[a].name, arena.BALLS[b].name)))), 'every pair makes a proper name');
});

test('the Relic: one holder, fair fights only, and the holder can’t dodge', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben, dev] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben'), await join(baseUrl, 'Dev')];
    state.accounts.get('dev').role = 'developer';
    for (const id of ['ana', 'ben']) state.accounts.get(id).eddies = 5000;
    let res = await ana.get('/api/wild/relic');
    assert.equal(res.json.holder, null);
    state.accounts.get('dev').arenaBall = 'overlord';
    if (arena.BALLS.overlord) assert.equal((await dev.post('/api/wild/relic/challenge')).status, 403, 'no developer balls');
    const relic = () => state.extras.plus.relic;
    // Ana keeps trying until she beats the Keeper.
    for (let tries = 0; relic().holder !== 'ana' && tries < 60; tries++) {
        Object.assign(relic(), { tries: {}, restUntil: 0, reveal: null });
        state.arena.busy.clear();
        state.accounts.get('ana').eddies = 5000;
        res = await ana.post('/api/wild/relic/challenge');
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.match(res.json.battle, /^[a-f0-9]{12}$/);
        assert.equal(res.json.holder, null, 'nothing is given away while the fight plays');
        assert.equal(state.accounts.get('ana').eddies, 4900);
    }
    assert.equal(relic().holder, 'ana');
    assert.equal((await ben.post('/api/wild/relic/challenge')).status, 409, 'the fight is still playing');
    relic().reveal = null;
    assert.equal((await ben.get('/api/wild/relic')).json.holder, 'Ana');
    state.usersCache = null;
    assert.equal((await ben.get('/api/users')).json.relic, 'Ana', 'the member list knows who wears it');
    assert.equal((await ben.post('/api/wild/relic/challenge')).status, 429, 'she gets a rest first');
    relic().restUntil = 0;
    state.arena.busy.clear();
    res = await ben.post('/api/wild/relic/challenge');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.battle, null, 'the holder gets a minute');
    assert.equal(res.json.challenge.by, 'Ben');
    res = await ana.post('/api/wild/relic/answer');
    assert.equal(res.status, 200);
    assert.ok(res.json.battle);
    const summary = (await ben.get(`/api/arena/battles/${res.json.battle}`)).json.battle;
    assert.equal(summary.relic, true);
    if (relic().holder === 'ana') { assert.equal(relic().defenses, 1); assert.equal(state.accounts.get('ana').eddies, 5000, 'she keeps his entry fee'); }
    else assert.equal(relic().holder, 'ben');
    // The holder is paid by the hour, and loses it after three days away.
    const holder = relic().holder, before = state.accounts.get(holder).eddies;
    relic().paidAt = Date.now() - 2.5 * HOUR;
    await wild.tick(state, state.nexusDeps);
    assert.equal(state.accounts.get(holder).eddies, before + 2 * wild.RELIC_PAY);
    await wild.tick(state, state.nexusDeps, Date.now() + wild.RELIC_AWAY_MS + HOUR);
    assert.equal(relic().holder, null);
});

test('a ghosted member never shows up with the Relic, an egg offer or graffiti', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben')];
    Object.assign(state.accounts.get('ana'), { ghosted: true, ghostedBy: ['ben'], eddies: 5000 });
    let res = await ana.post('/api/wild/relic/challenge');
    assert.equal(res.status, 200);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(state.extras.plus.relic.holder, null);
    assert.ok(!(await texts(ben)).some(message => /Relic/.test(message.content)), 'nothing in chat');
    res = await ana.post('/api/wild/eggs', { username: 'Ben', ball: 'frog' });
    assert.equal(res.json.eggs.length, 1);
    assert.equal((await ben.get('/api/wild/eggs')).json.eggs.length, 0);
    res = await ana.post('/api/wild/graffiti/Ben', { text: 'boo' });
    assert.equal(res.json.tags.length, 1);
    assert.equal((await ben.get('/api/wild/graffiti/Ben')).json.tags.length, 0);
});

test('graffiti: costs eddies, fades, and the owner is in charge of their wall', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben, mod] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben'), await join(baseUrl, 'Mod')];
    state.accounts.get('mod').role = 'moderator';
    Object.assign(state.accounts.get('ana'), { eddies: 1000 });
    Object.assign(state.accounts.get('ben'), { eddies: 0 });
    state.extras.plus.automod.blockedWords = ['badword'];
    assert.equal((await ana.post('/api/wild/graffiti/Ana', { text: 'me' })).status, 400);
    assert.equal((await ana.post('/api/wild/graffiti/Ben', { text: 'a badword' })).status, 400);
    assert.equal(state.accounts.get('ana').eddies, 1000);
    let res = await ana.post('/api/wild/graffiti/Ben', { text: 'Ana was here', color: 'lime' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(state.accounts.get('ana').eddies, 850);
    assert.equal(res.json.tags[0].by, 'Ana');
    assert.equal((await ana.post('/api/wild/graffiti/Ben', { text: 'again' })).status, 429, 'once a day');
    const id = res.json.tags[0].id;
    assert.equal((await ben.del(`/api/wild/graffiti/Ben/${id}`)).status, 400, 'Ben can’t afford to clean it');
    state.accounts.get('ben').eddies = 100;
    assert.equal((await ben.del(`/api/wild/graffiti/Ben/${id}`)).json.tags.length, 0);
    assert.equal(state.accounts.get('ben').eddies, 0);
    // Staff clean for free, and an old tag fades by itself.
    state.extras.plus.graffiti.walls.ben = [{ id: 'aaaaaaaaaaaa', by: 'ana', text: 'x', color: 'pink', spot: 0, at: Date.now() - 1000 }, { id: 'bbbbbbbbbbbb', by: 'mod', text: 'y', color: 'pink', spot: 1, at: Date.now() - wild.TAG_MS - 1 }];
    assert.equal((await ana.get('/api/wild/graffiti/Ben')).json.tags.length, 1);
    assert.equal((await mod.del('/api/wild/graffiti/Ben/aaaaaaaaaaaa')).status, 200);
    assert.equal((await ben.put('/api/wild/graffiti/Ben', { off: true })).json.off, true);
    assert.equal((await ana.post('/api/wild/graffiti/Ben', { text: 'hello' })).status, 403);
    assert.equal((await ana.put('/api/wild/graffiti/Ben', { off: false })).status, 403, 'only Ben decides that');
    const font = await fetch(`${baseUrl}/fonts/permanent-marker.woff2`);
    assert.equal(font.status, 200);
    assert.equal(font.headers.get('content-type'), 'font/woff2');
});

test('body swap: borrowed names in public channels, real ones for staff, and a reveal', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben, cat, eve, mod] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben'), await join(baseUrl, 'Cat'), await join(baseUrl, 'Eve'), await join(baseUrl, 'Mod')];
    state.accounts.get('mod').role = 'moderator';
    let res = await ana.post('/api/wild/swap');
    assert.equal(res.json.phase, 'open');
    assert.ok(res.json.joined);
    assert.equal((await ana.post('/api/wild/swap/start')).status, 400, 'it takes three');
    assert.equal((await ben.post('/api/wild/swap/join')).status, 200);
    assert.equal((await cat.post('/api/wild/swap/join')).status, 200);
    assert.equal((await ben.post('/api/wild/swap/start')).status, 403, 'Ana opened it');
    res = await ana.post('/api/wild/swap/start');
    assert.equal(res.json.phase, 'live');
    const as = res.json.as;
    assert.ok(['Ben', 'Cat'].includes(as));
    const sent = await ana.post('/api/messages', { channel: 'general', content: 'guess who' });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.json.message.swap, { as, mine: true });
    assert.equal(sent.json.message.author, 'Ana');
    const find = async who => (await texts(who)).find(message => message.content === 'guess who');
    let seen = await find(eve);
    assert.equal(seen.author, as);
    assert.deepEqual(seen.swap, { on: true });
    assert.ok(!JSON.stringify(seen).includes('Ana'), 'nothing in it gives her away');
    seen = await find(mod);
    assert.equal(seen.author, 'Ana');
    assert.deepEqual(seen.swap, { as, staff: true });
    // Replies, search, saved messages and typing don't give it away either.
    await eve.post('/api/messages', { channel: 'general', content: 'a reply', replyToId: sent.json.message.id });
    const reply = (await texts(ben)).find(message => message.content === 'a reply');
    assert.equal(reply.replyTo.author, as);
    const hits = (await eve.get('/api/search?author=ana&q=guess')).json.messages || [];
    assert.ok(!hits.some(message => message.content === 'guess who'), 'searching for Ana doesn’t find it');
    await ana.post('/api/typing', { channel: 'general', typing: true });
    assert.deepEqual((await eve.get('/api/typing?channel=general')).json.users, [as]);
    assert.deepEqual((await mod.get('/api/typing?channel=general')).json.users, ['Ana']);
    // One guess per borrowed name.
    const other = as === 'Ben' ? 'Cat' : 'Ben';
    assert.equal((await mod.post('/api/wild/swap/guess', { as, who: 'Ana' })).status, 403);
    assert.equal((await ana.post('/api/wild/swap/guess', { as, who: other })).status, 400, 'that’s her');
    res = await eve.post('/api/wild/swap/guess', { as, who: 'Ana' });
    assert.equal(res.json.right, true, JSON.stringify(res.json));
    assert.equal(state.accounts.get('eve').eddies, swap.GUESS_REWARD);
    assert.equal((await eve.post('/api/wild/swap/guess', { as, who: 'Ana' })).status, 409);
    // It's over: everyone sees the real name again.
    await wild.tick(state, state.nexusDeps, Date.now() + swap.LIVE_MS + 1000);
    seen = await find(eve);
    assert.equal(seen.author, 'Ana');
    assert.deepEqual(seen.swap, { as, over: true });
    assert.ok((await texts(eve)).some(message => /Everyone has their own body back/.test(message.content) && /Best detective: \*\*Eve\*\*/.test(message.content)));
    res = await cat.post('/api/messages', { channel: 'general', content: 'me again' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.message.swap, undefined);
    assert.equal((await ben.post('/api/wild/swap')).status, 429, 'there’s a rest between rounds');
});

test('the developer or owner can end a body swap early, and nobody else', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben, cat, dev, own] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben'), await join(baseUrl, 'Cat'), await join(baseUrl, 'Dev'), await join(baseUrl, 'Own')];
    state.accounts.get('dev').role = 'developer';
    state.accounts.get('own').role = 'owner';
    assert.equal((await dev.post('/api/wild/swap/end')).status, 409, 'nothing is on');
    // Different people write each time, because everyone has a short wait between messages.
    for (const [boss, writer, name, other] of [[dev, ana, 'Ana', ben], [own, cat, 'Cat', own]]) {
        assert.equal((await own.post('/api/wild/swap')).json.phase, 'open');
        for (const who of [ana, ben, cat]) assert.equal((await who.post('/api/wild/swap/join')).status, 200);
        assert.equal((await own.post('/api/wild/swap/start')).json.phase, 'live');
        const sent = await writer.post('/api/messages', { channel: 'general', content: 'who am i' });
        assert.ok(sent.json.message.swap.as);
        assert.equal((await ana.post('/api/wild/swap/end')).status, 403);
        const ended = await Promise.all([boss.post('/api/wild/swap/end'), boss.post('/api/wild/swap/end')]);
        assert.deepEqual(ended.map(res => res.status).sort(), [200, 409], 'two taps end it once');
        assert.equal(swap.isLive(state), false);
        const seen = (await texts(other)).filter(message => message.content === 'who am i').at(-1);
        assert.equal(seen.author, name, 'real names are back right away');
        const after = await other.post('/api/messages', { channel: 'general', content: 'me again' });
        assert.equal(after.status, 201, JSON.stringify(after.json));
        assert.equal(after.json.message.swap, undefined);
    }
    assert.equal((await texts(cat)).filter(message => /Everyone has their own body back/.test(message.content)).length, 2);
    // One that's still filling is called off, and the last reveal is kept.
    await dev.post('/api/wild/swap');
    assert.equal((await ana.post('/api/wild/swap/end')).status, 403);
    const off = await dev.post('/api/wild/swap/end');
    assert.equal(off.json.phase, 'off');
    assert.equal(off.json.last.pairs.length, 4);
    assert.equal((await ana.post('/api/wild/swap/join')).status, 409);
});

test('dealing never gives anyone themselves', () => {
    for (let size = 3; size < 12; size++) {
        const ids = Array.from({ length: size }, (_, i) => `m${i}`);
        const dealt = swap.deal(ids);
        assert.deepEqual(Object.values(dealt).sort(), [...ids].sort());
        assert.ok(ids.every(id => dealt[id] !== id));
    }
});

test('the crowd can throw things at a fight they have open, and nothing else', async t => {
    const { baseUrl, state } = await startServer(t);
    const [ana, ben] = [await join(baseUrl, 'Ana'), await join(baseUrl, 'Ben')];
    const started = await ana.post('/api/arena/challenge', { username: 'Orbit', ball: 'frog' });
    const id = started.json.battle.id;
    assert.equal((await ben.post(`/api/arena/battles/${id}/throw`, { what: 'tomato' })).status, 404, 'open it first');
    await ben.get(`/api/arena/battles/${id}`);
    assert.equal((await ben.post(`/api/arena/battles/${id}/throw`, { what: 'chair' })).status, 400);
    assert.equal((await ben.post(`/api/arena/battles/${id}/throw`, { what: 'tomato', x: 0.4, y: 9 })).status, 200);
    assert.equal((await ben.post(`/api/arena/battles/${id}/throw`, { what: 'rose' })).status, 429, 'not all at once');
    assert.ok(state.arena.battles.get(id).crowd.size >= 1);
});
