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
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-season-'));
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



const holiday = require('../orbit-holiday.js');
const plusModule = require('../orbit-plus.js');

// Jumping the clock weeks ahead would expire the test sessions.
function jump(t, state, when) {
    t.mock.timers.setTime(when);
    for (const session of state.sessions.values()) {
        session.lastSeenAt = Date.now();
        if ('createdAt' in session) session.createdAt = Date.now();
        if ('expiresAt' in session) session.expiresAt = Date.now() + 86400000;
    }
}

function patch(api) {
    api.patch = (url, body = {}) => api.request('PATCH', url, body);
    return api;
}

test('clubs: create, join, requests, tags and leaderboards', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = patch(await join(baseUrl, 'Alice'));
    const bob = patch(await join(baseUrl, 'Bobby'));
    const cara = patch(await join(baseUrl, 'Carla'));
    state.accounts.get('alice').xp = 400;
    assert.equal((await alice.post('/api/clubs', { name: 'Night Owls', tag: 'owl', color: '#8b7cf6', emoji: '🦉' })).status, 400, 'not enough XP');
    state.accounts.get('alice').xp = 2000;
    state.accounts.get('bobby').xp = 300;
    const created = await alice.post('/api/clubs', { name: 'Night Owls', tag: 'owl', color: '#8b7cf6', emoji: '🦉', description: 'Up late.' });
    assert.equal(created.status, 201);
    assert.equal(created.json.club.tag, 'OWL');
    assert.equal(state.accounts.get('alice').spentXp, 500);
    const id = created.json.club.id;
    assert.equal((await bob.post('/api/clubs', { name: 'Night owls', tag: 'NO' })).status, 409, 'name taken');
    assert.equal((await bob.post(`/api/clubs/${id}/join`)).json.message, 'You joined Night Owls!');
    const users = (await cara.get('/api/users')).json;
    const listed = [...users.users, ...users.offlineUsers].find(user => user.username === 'Bobby');
    assert.equal(listed.club.tag, 'OWL');
    // Closed clubs take requests.
    assert.equal((await alice.patch(`/api/clubs/${id}`, { open: false })).status, 200);
    assert.equal((await bob.patch(`/api/clubs/${id}`, { name: 'Bob club' })).status, 403);
    assert.match((await cara.post(`/api/clubs/${id}/join`)).json.message, /Request sent/);
    const mine = (await alice.get('/api/clubs')).json.mine;
    assert.deepEqual(mine.requests, ['Carla']);
    assert.equal(mine.xp, 2300);
    assert.equal((await alice.post(`/api/clubs/${id}/accept`, { username: 'Carla' })).status, 200);
    assert.equal((await cara.get('/api/clubs')).json.mine.memberCount, 3);
    // Leader leaving hands the club on.
    await alice.post(`/api/clubs/${id}/leave`);
    const after = (await bob.get('/api/clubs')).json.mine;
    assert.equal(after.leader, 'Bobby');
    assert.equal(after.isLeader, true);
    assert.equal((await bob.post(`/api/clubs/${id}/kick`, { username: 'Carla' })).status, 200);
    assert.equal((await bob.request('DELETE', `/api/clubs/${id}`)).status, 200);
    assert.equal((await bob.get('/api/clubs')).json.clubs.length, 0);
});

test('showcase pins messages, badges and songs, up to three', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    age(state, 'alice');
    const sent = await say(alice, 'general', 'My favorite message ever');
    assert.equal(sent.status, 201);
    const messageId = sent.json.message.id;
    assert.equal((await alice.post('/api/me/showcase', { type: 'message', channelId: 'general', messageId })).status, 200);
    assert.equal((await alice.post('/api/me/showcase', { type: 'message', channelId: 'general', messageId })).status, 409);
    assert.equal((await alice.post('/api/me/showcase', { type: 'badge', id: 'regular' })).status, 400, 'not unlocked');
    const badge = await alice.post('/api/me/showcase', { type: 'badge', id: 'first-words' });
    assert.equal(badge.status, 200, JSON.stringify(badge.json));
    assert.equal((await alice.post('/api/me/showcase', { type: 'song', url: 'https://evil.example/x', title: 'Bad' })).status, 400);
    const song = await alice.post('/api/me/showcase', { type: 'song', url: 'https://soundcloud.com/artist/track', title: 'Snow Day' });
    assert.deepEqual(song.json.pins.map(pin => pin.type), ['message', 'badge', 'song']);
    assert.equal((await alice.post('/api/me/showcase', { type: 'song', url: 'https://soundcloud.com/a/b', title: 'Four' })).status, 409);
    assert.deepEqual((await alice.put('/api/me/showcase', { order: [2, 0, 1] })).json.pins.map(pin => pin.type), ['song', 'message', 'badge']);
    assert.equal((await alice.del('/api/me/showcase/0')).json.pins.length, 2);
    const profile = (await alice.get('/api/profile/Alice')).json.profile;
    assert.equal(profile.showcasePins[1].name, 'First words');
});

test('holiday shop items are only sold in season; the advent badge is never sold', async t => {
    const account = { username: 'Alice', xp: 99999, spentXp: 0, owned: [], equipped: {} };
    const december = Date.UTC(2026, 11, 10);
    const march = Date.UTC(2027, 2, 10);
    const inDecember = plusModule.shopState ? null : null;
    void inDecember;
    t.mock.timers.enable({ apis: ['Date'], now: march });
    assert.throws(() => plusModule.buyItem(account, 'badge-tree'), /only sold/);
    t.mock.timers.setTime(december);
    plusModule.buyItem(account, 'badge-tree');
    assert.ok(account.owned.includes('badge-tree'));
    assert.throws(() => plusModule.buyItem(account, 'badge-advent'), /earned/);
    t.mock.timers.reset();
});

test('advent calendar, Secret Santa and snowballs', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 3, 12) });
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const cara = await join(baseUrl, 'Carla');
    const olive = await join(baseUrl, 'Olive');
    state.accounts.get('olive').role = 'owner';
    for (const name of ['alice', 'bobby', 'carla']) state.accounts.get(name).xp = 1000;

    // Advent: doors 1-3 are open on December 3, door 4 isn't.
    const overview = (await alice.get('/api/holiday')).json;
    assert.equal(overview.active, true);
    assert.equal(overview.advent.unlockedThrough, 3);
    const door = await alice.post('/api/holiday/advent/2');
    assert.equal(door.status, 200);
    assert.equal(state.accounts.get('alice').xp, 1000 + holiday.adventReward(2));
    assert.equal((await alice.post('/api/holiday/advent/2')).status, 409);
    assert.equal((await alice.post('/api/holiday/advent/4')).status, 409);
    // Opening all 25 earns the badge.
    state.accounts.get('alice').advent = { year: 2026, opened: Array.from({ length: 24 }, (_, i) => i + 1) };
    jump(t, state, Date.UTC(2026, 11, 25, 12));
    const last = await alice.post('/api/holiday/advent/25');
    assert.equal(last.json.badge, 'Advent star');
    assert.ok(state.accounts.get('alice').owned.includes('badge-advent'));

    // Secret Santa
    jump(t, state, Date.UTC(2026, 11, 5, 12));
    for (const api of [alice, bob, cara]) assert.equal((await api.post('/api/holiday/santa/join')).json.santa.signedUp, true);
    assert.equal((await alice.post('/api/holiday/santa/gift', { amount: 100 })).status, 409, 'not matched yet');
    assert.equal((await alice.post('/api/holiday/santa/match')).status, 403);
    assert.equal((await olive.post('/api/holiday/santa/match')).json.santa.status, 'matched');
    const pairs = state.extras.plus.holiday.santa.pairs;
    assert.deepEqual(Object.keys(pairs).sort(), ['alice', 'bobby', 'carla']);
    assert.ok(Object.entries(pairs).every(([giver, receiver]) => giver !== receiver));
    const aliceView = (await alice.get('/api/holiday')).json.santa;
    assert.ok(aliceView.recipient);
    assert.equal((await alice.post('/api/holiday/santa/gift', { amount: 99999 })).status, 400);
    assert.equal((await alice.post('/api/holiday/santa/gift', { amount: 300, note: 'Merry Christmas!' })).status, 200);
    const spent = state.accounts.get('alice').spentXp;
    await alice.post('/api/holiday/santa/gift', { amount: 200, note: 'Changed my mind' });
    assert.equal(state.accounts.get('alice').spentXp, spent - 100, 'changing a gift refunds the difference');
    // Christmas: gifts arrive. Bob and Carla never sent one, so the elves cover.
    jump(t, state, Date.UTC(2026, 11, 25, 1));
    await holiday.tick(state);
    assert.equal(state.extras.plus.holiday.santa.status, 'revealed');
    const receiver = state.accounts.get(pairs.alice);
    assert.ok(receiver.xpGifts.some(gift => gift.amount === 200 && /Alice/.test(gift.from)));
    const total = ['alice', 'bobby', 'carla'].reduce((sum, name) => sum + state.accounts.get(name).xpGifts.length, 0);
    assert.equal(total, 3);

    // Snowballs
    const thrown = await alice.post('/api/holiday/snowball', { username: 'Bobby', channel: 'general' });
    assert.equal(thrown.status, 200);
    assert.equal(typeof thrown.json.hit, 'boolean');
    assert.equal((await alice.post('/api/holiday/snowball', { username: 'Bobby' })).status, 429);
    // A throw waits in Bobby's inbox (in case he missed the live event) and is handed out once.
    const inbox = await bob.get('/api/holiday/snowballs');
    assert.equal(inbox.json.throws.length, 1);
    assert.equal(inbox.json.throws[0].from, 'Alice');
    assert.equal(inbox.json.throws[0].hit, thrown.json.hit);
    assert.equal((await bob.get('/api/holiday/snowballs')).json.throws.length, 0);
    assert.equal((await bob.post('/api/holiday/snowball', { username: 'Bobby' })).status, 400);
    jump(t, state, Date.UTC(2027, 2, 1));
    assert.equal((await bob.post('/api/holiday/snowball', { username: 'Alice' })).status, 409, 'out of season');
    t.mock.timers.reset();
});

test('username changes need owner approval, then carry over messages, DMs and sign-in', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const ruby = await join(baseUrl, 'Ruby');
    const sam = await join(baseUrl, 'Sam');
    state.accounts.get('olive').role = 'owner';

    assert.equal((await ruby.post('/api/me/username', { username: 'RubyRed' })).status, 403);
    assert.equal((await ruby.get('/api/me/username')).json.status, 'none');
    assert.equal((await ruby.post('/api/admin/username-requests/ruby', { approve: true })).status, 403);

    const asked = await ruby.post('/api/me/username/request', { note: 'new vibe' });
    assert.equal(asked.json.status, 'pending');
    assert.equal((await ruby.post('/api/me/username/request', {})).status, 409);
    const list = await owner.get('/api/admin/username-requests');
    assert.deepEqual(list.json.requests.map(item => [item.username, item.note]), [['Ruby', 'new vibe']]);

    // Declined requests can't be re-sent the same day.
    await sam.post('/api/me/username/request', {});
    assert.equal((await owner.post('/api/admin/username-requests/sam', { approve: false })).json.status, 'denied');
    assert.equal((await sam.post('/api/me/username/request', {})).status, 429);

    assert.equal((await owner.post('/api/admin/username-requests/ruby', { approve: true })).json.status, 'approved');

    assert.equal((await say(ruby, 'general', 'hello from ruby')).status, 201);
    assert.equal((await sam.post('/api/dms', { recipient: 'Ruby', content: 'hey ruby' })).status, 201);
    await sam.post('/api/follow/Ruby').catch(() => {});

    assert.equal((await ruby.post('/api/me/username', { username: 'Sam' })).status, 409);
    assert.equal((await ruby.post('/api/me/username', { username: 'solosinned' })).status, 409);
    assert.equal((await ruby.post('/api/me/username', { username: 'no spaces' })).status, 400);
    const renamed = await ruby.post('/api/me/username', { username: 'RubyRed' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.previous, 'Ruby');

    // Same session keeps working under the new name.
    const me = await ruby.get('/api/session');
    assert.equal(me.json.user.username, 'RubyRed');
    assert.ok(!state.accounts.has('ruby'));
    assert.ok(state.accounts.has('rubyred'));

    const general = await ruby.get('/api/messages?channel=general');
    const mine = (general.json.messages || general.json).filter(message => message.content === 'hello from ruby');
    assert.equal(mine[0].author, 'RubyRed');
    const dms = await sam.get('/api/dms/RubyRed');
    assert.equal(dms.status, 200);
    assert.ok(JSON.stringify(dms.json).includes('hey ruby'));
    assert.ok([...state.directMessages.keys()].includes('rubyred:sam'));

    // Signing in uses the new name; the old one is free again.
    const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'RubyRed', password: PASSWORD })
    });
    assert.equal(login.status, 200);
    assert.ok(state.accounts.get('rubyred').usernameChange.previousNames.includes('Ruby'));

    // Approved members can rename again later (after a short cooldown).
    assert.equal((await ruby.post('/api/me/username', { username: 'RubyTwo' })).status, 429);
    state.accounts.get('rubyred').usernameChange.lastRenamedAt = new Date(Date.now() - 120000).toISOString();
    assert.equal((await ruby.post('/api/me/username', { username: 'RubyTwo' })).status, 200);

    // Owners can take the permission back.
    await owner.post('/api/admin/username-requests/rubytwo', { revoke: true });
    assert.equal((await ruby.get('/api/me/username')).json.status, 'none');
});
