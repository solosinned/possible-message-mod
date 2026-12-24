const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const nexus = require('../orbit-nexus.js');

const PASSWORD = 'safe-password-123';

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-nexus-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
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
    return {
        get: url => call('GET', url),
        post: (url, body = {}) => call('POST', url, body),
        del: (url, body = {}) => call('DELETE', url, body)
    };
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

test('sound reactions count up, check the sound and rate-limit', async t => {
    const { baseUrl } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    const posted = await ana.post('/api/messages', { channel: 'general', content: 'drop the beat' });
    assert.equal(posted.status, 201);
    const id = posted.json.message.id;
    let res = await ben.post(`/api/nexus/messages/${id}/sound`, { channel: 'general', sound: 'boom' });
    assert.equal(res.status, 200);
    assert.equal(res.json.sounds.boom, 1);
    res = await ben.post(`/api/nexus/messages/${id}/sound`, { channel: 'general', sound: 'horn' });
    assert.equal(res.status, 429, 'cooldown between sounds');
    res = await ana.post(`/api/nexus/messages/${id}/sound`, { channel: 'general', sound: 'nope' });
    assert.equal(res.status, 400);
    res = await ana.post(`/api/nexus/messages/${id}/sound`, { channel: 'general', sound: 'boom' });
    assert.equal(res.json.sounds.boom, 2);
    const list = await ben.get('/api/messages?channel=general');
    assert.equal(list.json.messages.find(item => item.id === id).sounds.boom, 2);
});

test('time capsules stay sealed (even in replies) until the scheduler opens them', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    let res = await ana.post('/api/nexus/capsules', { channel: 'general', content: 'secret future text', unlockAt: new Date(Date.now() + 10000).toISOString() });
    assert.equal(res.status, 400, 'too soon');
    res = await ana.post('/api/nexus/capsules', { channel: 'general', content: 'secret future text', title: 'For later', unlockAt: new Date(Date.now() + 120000).toISOString() });
    assert.equal(res.status, 201);
    assert.ok(!res.text.includes('secret future text'), 'the author’s own reply hides it too');
    const id = res.json.message.id;
    const list = await ben.get('/api/messages?channel=general');
    assert.ok(!list.text.includes('secret future text'));
    const sealed = list.json.messages.find(item => item.id === id);
    assert.equal(sealed.kind, 'capsule');
    assert.equal(sealed.capsule.opened, false);
    assert.equal(sealed.capsule.title, 'For later');
    // Fast-forward: the scheduler opens it.
    const stored = state.messages.get('general').find(item => item.id === id);
    stored.capsule.unlockAt = new Date(Date.now() - 1000).toISOString();
    await nexus.tick(state, state.nexusDeps);
    const after = await ben.get('/api/messages?channel=general');
    const opened = after.json.messages.find(item => item.id === id);
    assert.equal(opened.capsule.opened, true);
    assert.equal(opened.content, 'secret future text');
});

test('braindance records a moment that the channel can replay', async t => {
    const { baseUrl } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    const ids = [];
    for (const [who, text] of [[ana, 'one'], [ben, 'two'], [ana, 'the moment'], [ben, 'four']]) {
        ids.push((await who.post('/api/messages', { channel: 'general', content: text })).json.message.id);
        await new Promise(resolve => setTimeout(resolve, 320)); // the per-user send cooldown
    }
    const res = await ben.post('/api/nexus/braindance', { channel: 'general', messageId: ids[2], title: 'Legendary' });
    assert.equal(res.status, 201);
    const clipId = res.json.clip.id;
    const list = await ana.get('/api/messages?channel=general');
    assert.ok(list.json.messages.some(item => item.braindanceId === clipId), 'announced in chat');
    const clip = await ana.get(`/api/nexus/braindance/${clipId}`);
    assert.equal(clip.status, 200);
    assert.equal(clip.json.clip.title, 'Legendary');
    assert.deepEqual(clip.json.clip.messages.map(item => item.content).slice(0, 4), ['one', 'two', 'the moment', 'four']);
    assert.equal(clip.json.clip.focusId, ids[2]);
    const library = await ana.get('/api/nexus/braindance');
    assert.equal(library.json.clips[0].id, clipId);
});

test('ghosted posts are hidden from everyone but the author and the developer', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    state.accounts.get('ana').ghosted = true;
    const posted = await ana.post('/api/messages', { channel: 'general', content: 'can anyone see me' });
    assert.equal(posted.status, 201);
    const id = posted.json.message.id;
    assert.ok(!(await ben.get('/api/messages?channel=general')).json.messages.some(item => item.id === id), 'members can’t');
    const staffView = (await dev.get('/api/messages?channel=general')).json.messages.find(item => item.id === id);
    assert.ok(staffView, 'the developer can');
    assert.equal(staffView.ghost, true);
    assert.ok((await ana.get('/api/messages?channel=general')).json.messages.some(item => item.id === id), 'the author can');
});

test('contracts hold the reward in escrow and pay the worker, with turf for their district', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    state.accounts.get('ana').eddies = 1000;
    assert.equal((await ben.post('/api/nexus/districts', { district: 'docks' })).status, 200);
    let res = await ana.post('/api/nexus/contracts', { title: 'Find my lost cat', details: 'Orange, answers to Byte', reward: 400 });
    assert.equal(res.status, 201);
    assert.equal(res.json.eddies, 600, 'reward is escrowed');
    const id = res.json.contract.id;
    assert.equal((await ana.post(`/api/nexus/contracts/${id}/claim`)).status, 400, 'can’t take your own');
    assert.equal((await ben.post(`/api/nexus/contracts/${id}/claim`)).status, 200);
    assert.equal((await ben.post(`/api/nexus/contracts/${id}/submit`, { note: 'Found him on a roof' })).status, 200);
    assert.equal((await ben.post(`/api/nexus/contracts/${id}/approve`)).status, 403, 'only the client signs off');
    res = await ana.post(`/api/nexus/contracts/${id}/approve`);
    assert.equal(res.status, 200);
    assert.equal(res.json.contract.status, 'paid');
    assert.equal(state.accounts.get('ben').eddies, 400);
    const turf = (await ben.get('/api/nexus/districts')).json;
    assert.ok(turf.districts.find(item => item.id === 'docks').points >= nexus.TURF_SOURCES.contract);
    // Pulling an open contract refunds it.
    res = await ana.post('/api/nexus/contracts', { title: 'Second job here', reward: 100 });
    assert.equal((await ana.post(`/api/nexus/contracts/${res.json.contract.id}/cancel`)).json.eddies, 600);
});

test('districts: join, switch cooldown, and the weekly turf war pays the winner', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    assert.equal((await ana.post('/api/nexus/districts', { district: 'mars' })).status, 400);
    assert.equal((await ana.post('/api/nexus/districts', { district: 'neon' })).status, 200);
    assert.equal((await ana.post('/api/nexus/districts', { district: 'heights' })).status, 429, 'one switch a week');
    nexus.addTurf(state, 'ana', 'gig');
    const store = state.extras.plus.districts;
    assert.equal(store.points.neon, nexus.TURF_SOURCES.gig);
    store.week = '1999-W01';
    await nexus.tick(state, state.nexusDeps);
    assert.equal(state.accounts.get('ana').eddies, 250);
    assert.equal(state.accounts.get('ana').turfCrowns, 1);
    assert.equal(store.history.at(-1).winner, 'neon');
    assert.deepEqual(store.points, {});
});

test('netrunner duels: same grid for both, first valid trace takes the pot', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    state.accounts.get('ana').eddies = 500;
    state.accounts.get('ben').eddies = 500;
    let res = await ana.post('/api/nexus/duels', { target: 'Ben', stake: 200 });
    assert.equal(res.status, 201);
    const id = res.json.duel.id;
    assert.equal(res.json.duel.puzzle, null);
    res = await ben.post(`/api/nexus/duels/${id}/accept`);
    assert.equal(res.status, 200);
    assert.equal(state.accounts.get('ana').eddies, 300, 'stakes held');
    const duel = state.nexus.duels.get(id);
    assert.equal((await ana.post(`/api/nexus/duels/${id}/solve`, { cells: [0] })).status, 400, 'countdown first');
    duel.startsAt = Date.now() - 10;
    const view = (await ben.get(`/api/nexus/duels/${id}`)).json.duel;
    assert.equal(view.puzzle.grid.length, 36);
    // Find a valid path by brute force over the generated grid.
    const { grid, target } = duel;
    const size = 6;
    let found = null;
    const walk = (cells) => {
        if (found) return;
        if (cells.length === target.length) { if (nexus.duelPathValid(grid, target, cells)) found = [...cells]; return; }
        const i = cells.length;
        for (let index = 0; index < size * size; index++) {
            if (cells.includes(index) || grid[index] !== target[i]) continue;
            if (i === 0 && Math.floor(index / size) !== 0) continue;
            if (i > 0) {
                const prev = cells[i - 1];
                const ok = i % 2 === 1 ? index % size === prev % size : Math.floor(index / size) === Math.floor(prev / size);
                if (!ok) continue;
            }
            walk([...cells, index]);
        }
    };
    walk([]);
    assert.ok(found, 'the generated grid is solvable');
    res = await ben.post(`/api/nexus/duels/${id}/solve`, { cells: [found[1], found[0], ...found.slice(2)] });
    assert.equal(res.json.ok, false, 'a wrong trace locks you out');
    assert.equal((await ben.post(`/api/nexus/duels/${id}/solve`, { cells: found })).status, 429);
    res = await ana.post(`/api/nexus/duels/${id}/solve`, { cells: found });
    assert.equal(res.json.duel.winner, 'Ana');
    assert.equal(state.accounts.get('ana').eddies, 700);
    assert.equal(state.accounts.get('ben').eddies, 300);
    assert.equal(state.accounts.get('ana').duelWins, 1);
});

test('song of the week: vote for others, crown the winner weekly', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    state.accounts.get('ana').music = 'data:audio/mpeg;base64,AAAA';
    let res = await ana.post('/api/nexus/song-week', { username: 'Ana' });
    assert.equal(res.status, 400, 'no self votes');
    assert.equal((await ana.post('/api/nexus/song-week', { username: 'Ben' })).status, 404, 'no song');
    res = await ben.post('/api/nexus/song-week', { username: 'Ana' });
    assert.equal(res.status, 200);
    assert.equal(res.json.entries[0].username, 'Ana');
    assert.equal(res.json.entries[0].votes, 1);
    assert.equal(res.json.myVote, 'ana');
    state.extras.plus.songweek.week = '1999-W01';
    const before = Number(state.accounts.get('ana').xp) || 0;
    await nexus.tick(state, state.nexusDeps);
    assert.equal(state.accounts.get('ana').songWeekWins, 1);
    assert.ok(Number(state.accounts.get('ana').xp) > before);
    const view = (await ben.get('/api/nexus/song-week')).json;
    assert.equal(view.featured.username, 'Ana');
    const profile = (await ben.get('/api/users')).json.users?.find?.(item => item.username === 'Ana');
    if (profile) assert.equal(profile.nexus.songOfWeek, true);
});

test('event director: owners only, fires queued events', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const ana = await join(baseUrl, 'Ana');
    assert.equal((await ana.get('/api/nexus/director')).status, 403);
    assert.equal((await ana.get('/api/nexus/analytics')).status, 403);
    let res = await dev.post('/api/nexus/director', { type: 'announce', text: 'Boss fight in 10!', at: new Date(Date.now() + 3600000).toISOString() });
    assert.equal(res.status, 201);
    assert.equal(res.json.items[0].status, 'queued');
    res = await dev.post('/api/nexus/director', { type: 'turfSurge', minutes: 30, now: true });
    assert.equal(res.status, 201);
    assert.equal(res.json.items.find(item => item.type === 'turfSurge').status, 'done');
    assert.ok(state.extras.plus.districts.surgeUntil > Date.now());
    res = await dev.post('/api/nexus/director', { type: 'blackout', minutes: 99, now: true });
    assert.equal(res.status, 400);
    const queued = state.extras.plus.director.items.find(item => item.type === 'announce');
    queued.at = new Date(Date.now() - 1000).toISOString();
    await nexus.tick(state, state.nexusDeps);
    assert.equal(queued.status, 'done');
    const general = await ana.get('/api/messages?channel=general');
    assert.ok(general.json.messages.some(item => item.content.includes('Boss fight in 10!')));
    const stats = await dev.get('/api/nexus/analytics');
    assert.equal(stats.status, 200);
    assert.ok(stats.json.totals.members >= 2);
    assert.equal(stats.json.series.length, 30);
    assert.equal(stats.json.heat.length, 7);
});
