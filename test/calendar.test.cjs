const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const calendar = require('../orbit-dailies.js');

const PASSWORD = 'safe-password-123';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-cal-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null
    });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

function client(baseUrl, cookie = null) {
    const call = async (method, url, body) => {
        const response = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        return { status: response.status, json };
    };
    return {
        cookie,
        get: url => call('GET', url),
        post: (url, body = {}) => call('POST', url, body),
        del: url => call('DELETE', url)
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

async function say(api, content) {
    await sleep(320);
    return api.post('/api/messages', { channel: 'general', content });
}

// ---- Unit tests on the module (deterministic clock) -------------------------------

function fakeState(members) {
    const accounts = new Map();
    for (const name of members) accounts.set(name.toLowerCase(), { username: name, banned: false, role: 'member' });
    return { accounts, extras: { plus: {} } };
}

function fakeDeps(sink) {
    return {
        postChannelMessage: (state, channel, author, text) => { sink.posts.push(text); return Promise.resolve(); },
        liveSend: () => {},
        queueXpGift: (state, account, gift) => { sink.gifts.push({ user: account.username, amount: gift.amount, note: gift.note }); return { ...gift }; },
        saveAccountsNow: () => Promise.resolve(),
        saveExtras: () => Promise.resolve(),
        sendJson: () => {},
        readJson: () => ({})
    };
}

test('calendar rotates to a new event each UTC day and a new one each week', () => {
    const state = fakeState(['A', 'B', 'C']);
    const sink = { posts: [], gifts: [] };
    calendar.attach(state, fakeDeps(sink));

    const wed = Date.UTC(2026, 2, 4, 9, 0, 0);
    calendar.tick(state, wed);
    const cal = calendar.calendarState(state);
    const firstDaily = cal.daily.template;
    const firstWeekly = cal.weekly.template;
    assert.ok(cal.daily && cal.weekly, 'both slots filled');
    assert.equal(cal.daily.status, 'active');

    // Same day: no rotation.
    calendar.tick(state, wed + 3 * 3600000);
    assert.equal(calendar.calendarState(state).daily.template, firstDaily);

    // Next day: a different daily (pool has 6, so neighbours differ).
    calendar.tick(state, wed + 24 * 3600000);
    assert.notEqual(calendar.calendarState(state).daily.template, firstDaily);
    assert.equal(calendar.calendarState(state).weekly.template, firstWeekly, 'still the same week');

    // Jump a full week: weekly rotates too.
    calendar.tick(state, wed + 8 * 24 * 3600000);
    assert.notEqual(calendar.calendarState(state).weekly.template, firstWeekly);
});

test('a goal event completes and pays everyone who joined in', () => {
    const state = fakeState(['A', 'B']);
    const sink = { posts: [], gifts: [] };
    calendar.attach(state, fakeDeps(sink));

    // Find a day index whose daily is the messages-type 'chatterbox' (pool index 0).
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 6; i += 1) {
        if (Math.floor((now + i * 86400000) / 86400000) % 6 === 0) { now += i * 86400000; break; }
    }
    calendar.tick(state, now);
    const event = calendar.calendarState(state).daily;
    assert.equal(event.type, 'messages');
    const goal = event.goal;

    for (let i = 0; i < goal; i += 1) {
        calendar.recordMessage(state, state.accounts.get(i % 2 ? 'b' : 'a'), now + 1000 + i);
    }
    const done = calendar.calendarState(state).daily;
    assert.equal(done.status, 'complete');
    assert.equal(done.progress, goal);
    const paid = sink.gifts.filter(gift => gift.amount === event.reward);
    assert.equal(paid.length, 2, 'both contributors paid the full reward');
});

test('an unfinished goal event ends with a half reward when the day rolls over', () => {
    const state = fakeState(['A', 'B']);
    const sink = { posts: [], gifts: [] };
    calendar.attach(state, fakeDeps(sink));

    let now = Date.UTC(2026, 5, 1, 0, 0, 0);
    for (let i = 0; i < 6; i += 1) {
        if (Math.floor((now + i * 86400000) / 86400000) % 6 === 0) { now += i * 86400000; break; }
    }
    calendar.tick(state, now);
    const event = calendar.calendarState(state).daily;
    calendar.recordMessage(state, state.accounts.get('a'), now + 1000);
    sink.gifts.length = 0;

    // Roll into the next day without hitting the goal.
    calendar.tick(state, now + 24 * 3600000 + 1000);
    const consolation = Math.floor(event.reward / 2);
    assert.ok(sink.gifts.some(gift => gift.amount === consolation), 'contributor gets the half reward');
});

test('a Double XP event multiplies message XP while it runs', () => {
    const state = fakeState(['A']);
    const sink = { posts: [], gifts: [] };
    calendar.attach(state, fakeDeps(sink));

    // Pool index 1 is the daily 'double-xp' (xp type).
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 6; i += 1) {
        if (Math.floor((now + i * 86400000) / 86400000) % 6 === 1) { now += i * 86400000; break; }
    }
    calendar.tick(state, now);
    assert.equal(calendar.calendarState(state).daily.type, 'xp');
    assert.ok(calendar.messageXpMultiplier(state, now) >= 2, 'double XP active');
    // After the day ends the multiplier is gone.
    assert.equal(calendar.messageXpMultiplier(state, now + 24 * 3600000 + 1000), 1);
});

// ---- Integration tests over HTTP --------------------------------------------------

test('GET /api/calendar shows today and this week, and chatting counts', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');

    const before = (await mia.get('/api/calendar')).json;
    assert.ok(before.daily && before.weekly, 'both events present');
    assert.ok(typeof before.daily.title === 'string');
    assert.equal(before.daily.yourContribution, 0);
    assert.equal(before.daily.joined, false);

    for (let i = 0; i < 3; i += 1) assert.equal((await say(mia, `hello ${i}`)).status, 201);

    const after = (await mia.get('/api/calendar')).json;
    assert.equal(after.daily.yourContribution, 3, 'messages counted for me');
    assert.equal(after.daily.joined, true);
    assert.ok(after.daily.participants >= 1);
});

test('only developers can skip the daily event', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const member = await join(baseUrl, 'Normal');
    state.accounts.get('devon').role = 'developer';

    assert.equal((await member.post('/api/calendar/skip')).status, 403);

    const before = (await dev.get('/api/calendar')).json.daily.title;
    const skipped = await dev.post('/api/calendar/skip');
    assert.equal(skipped.status, 200);
    assert.notEqual(skipped.json.daily.title, before, 'daily changed to the next event');
});
