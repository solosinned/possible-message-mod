const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const crime = require("../orbit-crime.js");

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

test('loans add XP, charge interest, and can be paid back', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('alice').xp = 2000;
    const overview = (await alice.get('/api/crime')).json;
    assert.equal(overview.loanLimit, 1000);
    assert.equal((await alice.post('/api/crime/borrow', { amount: 5000 })).status, 400);
    const borrowed = await alice.post('/api/crime/borrow', { amount: 500 });
    assert.equal(borrowed.status, 200);
    assert.equal(borrowed.json.loan.owed, 600);
    assert.equal(borrowed.json.balance, 2500);
    assert.equal((await alice.get('/api/shop')).json.balance, 2500, 'opening the shop doesn’t lose the loan');
    assert.equal((await alice.post('/api/crime/borrow', { amount: 200 })).status, 409, 'one loan at a time');
    const part = await alice.post('/api/crime/repay', { amount: 100 });
    assert.equal(part.json.loan.owed, 500);
    const paid = await alice.post('/api/crime/repay', { amount: 'all' });
    assert.equal(paid.json.loan, null);
    assert.equal(paid.json.balance, 1900);
});

test('missed loans put a bounty on you and send you to jail', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('alice').xp = 2000;
    aged(state, 'alice');
    await alice.post('/api/crime/borrow', { amount: 400 });
    await crime.collectDebts(state, state.arenaDeps, Date.now() + 4 * 86400000);
    const account = state.accounts.get('alice');
    assert.equal(account.loan.defaulted, true);
    assert.ok(account.jailedUntil > Date.now() + 4 * 86400000, 'jailed');
    const bounty = state.extras.plus.bounties.items.find(item => item.target === 'alice' && item.status === 'open');
    assert.ok(bounty && bounty.bank, 'bank bounty');
    // Paying the debt off cancels the bank bounty.
    await alice.post('/api/crime/repay', { amount: 'all' });
    assert.equal(bounty.status, 'cancelled');
});

test('prisoners can only talk in #jail; friends can bail them out', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    aged(state, 'alice');
    aged(state, 'bobby');
    assert.equal((await alice.post('/api/crime/jail', { username: 'Bobby', minutes: 10 })).status, 403);
    assert.equal((await dev.post('/api/crime/jail', { username: 'Devon', minutes: 10 })).status, 400, 'developers can’t be jailed');
    const jailed = await dev.post('/api/crime/jail', { username: 'Alice', minutes: 10, reason: 'Testing' });
    assert.equal(jailed.status, 200);
    assert.equal((await say(alice, 'general', 'let me out')).status, 403);
    assert.equal((await say(alice, 'jail', 'it is cold in here')).status, 201);
    const overview = (await bob.get('/api/crime')).json;
    assert.equal(overview.prisoners[0].username, 'Alice');
    assert.equal((await bob.post('/api/crime/bail', { username: 'Alice' })).status, 400, 'Bob is broke');
    state.accounts.get('bobby').xp = 5000;
    assert.equal((await bob.post('/api/crime/bail', { username: 'Alice' })).status, 200);
    assert.equal((await say(alice, 'general', 'free!')).status, 201);
    await dev.post('/api/crime/jail', { username: 'Alice', minutes: 5 });
    assert.equal((await dev.post('/api/crime/release', { username: 'Alice' })).status, 200);
    assert.equal(crime.jailedUntil(state.accounts.get('alice')), 0);
});

test('jailbreaks either free you with a bounty or add time', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    await dev.post('/api/crime/jail', { username: 'Alice', minutes: 30 });
    const before = state.accounts.get('alice').jailedUntil;
    const tried = await alice.post('/api/crime/jailbreak', { hits: 0 });
    assert.equal(tried.status, 200);
    if (tried.json.escaped) assert.equal(state.accounts.get('alice').jailedUntil || 0, 0);
    else assert.ok(state.accounts.get('alice').jailedUntil > before);
    if (!tried.json.escaped) assert.equal((await alice.post('/api/crime/jailbreak', { hits: 3 })).status, 409, 'one try per sentence');
    // A jail key always works.
    await dev.post('/api/crime/jail', { username: 'Alice', minutes: 30 });
    state.accounts.get('alice').jailKeys = 1;
    const key = await alice.post('/api/crime/jailbreak', { key: true });
    assert.equal(key.json.escaped, true);
    assert.equal(state.accounts.get('alice').jailKeys, 0);
});

test('the black market sells rare items while it is open', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    assert.equal((await alice.post('/api/crime/market/buy', { item: 'jail-key' })).status, 409, 'closed');
    assert.equal((await alice.post('/api/crime/market/open')).status, 403);
    const opened = await dev.post('/api/crime/market/open');
    assert.equal(opened.json.market.open, true);
    const rare = opened.json.market.items.find(item => !item.consumable);
    assert.ok(rare, 'stocks a rare item');
    state.accounts.get('alice').xp = 20000;
    const bought = await alice.post('/api/crime/market/buy', { item: rare.id });
    assert.equal(bought.status, 200);
    assert.ok(state.accounts.get('alice').owned.includes(rare.id));
    const key = await alice.post('/api/crime/market/buy', { item: 'jail-key' });
    assert.equal(key.json.market.jailKeys, 1);
    // Market-only items can’t be bought from the regular shop.
    assert.notEqual((await alice.post('/api/me/shop/buy', { item: 'badge-skull' })).status, 200);
});

test('secrets pay XP once and fill the leaderboard', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const start = (await alice.get('/api/secrets')).json;
    assert.equal(start.found, 0);
    assert.ok(start.secrets.every(secret => secret.name === '???'));
    const first = await alice.post('/api/secrets/claim', { id: 'cheat-code' });
    assert.equal(first.json.already, false);
    assert.equal(state.accounts.get('alice').xp, 150);
    const again = await alice.post('/api/secrets/claim', { id: 'cheat-code' });
    assert.equal(again.json.already, true);
    assert.equal(state.accounts.get('alice').xp, 150, 'only pays once');
    const command = await alice.post('/api/secrets/claim', { command: '/XYZZY' });
    assert.equal(command.json.secret.id, 'magic-word');
    assert.ok(command.json.reply);
    assert.equal((await alice.post('/api/secrets/claim', { command: '/nope' })).status, 404);
    assert.equal((await alice.post('/api/secrets/claim', { id: 'collector' })).status, 404, 'can’t claim the completion prize');
    for (const id of ['logo-spin', 'meaning', 'backwards', 'night-owl', 'bot-poke', 'archaeologist', 'speedrun', 'self-high-five']) await alice.post('/api/secrets/claim', { id });
    const last = await alice.post('/api/secrets/claim', { id: 'hidden-door' });
    assert.equal(last.json.bonus.id, 'collector');
    const hunt = (await alice.get('/api/secrets')).json;
    assert.equal(hunt.found, hunt.total);
    assert.deepEqual(hunt.leaderboard[0], { username: 'Alice', count: hunt.total });
});

test('developer toys: possess Orbit, time machine, fight highlights, backwards troll', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    aged(state, 'alice');
    assert.equal((await alice.post('/api/devtools/possess', { channel: 'general', content: 'hi' })).status, 403);
    const possessed = await dev.post('/api/devtools/possess', { channel: 'general', content: 'I am Orbit' });
    assert.equal(possessed.status, 201);
    const posted = state.messages.get('general').at(-1);
    assert.equal(posted.author, 'Orbit');
    assert.equal(posted.content, 'I am Orbit');
    const today = new Date().toISOString().slice(0, 10);
    assert.equal((await alice.get(`/api/devtools/time-machine?channel=general&date=${today}`)).status, 403);
    const trip = (await dev.get(`/api/devtools/time-machine?channel=general&date=${today}&offset=0`)).json;
    assert.equal(trip.exact, true);
    assert.ok(trip.messages.some(message => message.content === 'I am Orbit'));
    const past = (await dev.get('/api/devtools/time-machine?channel=general&date=2020-01-01')).json;
    assert.equal(past.messages.length, 0);
    // Highlights: save a fight and replay the exact same thing.
    const arenaModule = require('../orbit-arena.js');
    const sides = [[{ type: 'blade' }], [{ type: 'comet' }]];
    const fight = arenaModule.simulateFight(sides, 4242);
    Object.defineProperty(fight, 'recipe', { value: { sides, seed: 4242, options: {} }, enumerable: false });
    const players = [{ username: 'Alice', ball: 'blade' }, { username: 'Devon', ball: 'comet' }];
    arenaModule.arenaMemory(state).battles.set('abcdef123456', { id: 'abcdef123456', players, fight, winner: fight.winner, at: Date.now(), endsAt: Date.now() });
    assert.equal((await alice.post('/api/devtools/highlights', { battleId: 'abcdef123456' })).status, 403);
    const saved = await dev.post('/api/devtools/highlights', { battleId: 'abcdef123456', title: 'Great fight' });
    assert.equal(saved.status, 201);
    assert.equal((await dev.post('/api/devtools/highlights', { battleId: 'abcdef123456' })).status, 409);
    const list = (await alice.get('/api/devtools/highlights')).json;
    assert.equal(list.highlights[0].title, 'Great fight');
    assert.equal(list.canSave, false);
    const replay = (await alice.get(`/api/devtools/highlights/${list.highlights[0].id}`)).json.battle;
    assert.equal(JSON.stringify(replay.fight.frames), JSON.stringify(fight.frames));
    assert.equal(replay.replay, true);
    // Backwards troll: messages come out reversed while it lasts.
    state.accounts.get('alice').backwardsUntil = Date.now() + 60000;
    assert.equal((await say(alice, 'general', 'hello there')).status, 201);
    assert.equal(state.messages.get('general').at(-1).content, 'ereht olleh');
});
