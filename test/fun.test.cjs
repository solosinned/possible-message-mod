const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const plus = require('../orbit-plus.js');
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
    // Keep message XP exact: no automatic daily/weekly events (like Double XP Day) in these tests.
    state.extras ||= {};
    state.extras.plus ||= {};
    state.extras.plus.calendar = { ...(state.extras.plus.calendar || {}), paused: true };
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

test('XP events multiply message XP and show a banner', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    assert.equal((await alice.post('/api/fun/xp-event', { multiplier: 2, minutes: 30 })).status, 403);
    assert.equal((await owner.post('/api/fun/xp-event', { multiplier: 5, minutes: 30 })).status, 400);
    const started = await owner.post('/api/fun/xp-event', { multiplier: 3, minutes: 30, title: 'Weekend boost' });
    assert.equal(started.status, 200);
    assert.equal((await alice.get('/api/fun')).json.xpEvent.multiplier, 3);
    const sent = await say(alice, 'general', 'hello everyone');
    assert.equal(sent.status, 201);
    const gained = sent.json.progress.gained;
    assert.ok(gained >= 45 && gained <= 75, `triple XP: ${gained}`);
    assert.equal(state.accounts.get('alice').xp, gained);
    assert.equal((await owner.del('/api/fun/xp-event')).status, 200);
    assert.equal((await alice.get('/api/fun')).json.xpEvent, null);
});

test('stacked message bonuses stop at triple and stay whole numbers', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    const account = state.accounts.get('alice');
    account.chrome = { owned: ['synapse-burner'], equipped: { frontalCortex: 'synapse-burner' }, stacks: { frontalCortex: 3 } };
    account.xp = 100.795;
    account.weeklyXp = 0.795;
    const boost = require('../orbit-chrome.js').xpMultiplier(state, account);
    assert.ok(boost > 1.2, `implants are on: ${boost}`);
    const first = (await say(alice, 'general', 'implants only')).json.progress.gained;
    assert.ok(Number.isInteger(first) && first >= Math.floor(15 * boost) && first <= Math.ceil(25 * boost), `${first}`);
    assert.equal(account.xp, 100 + first, 'old fractions are cleaned up');

    assert.equal((await owner.post('/api/fun/xp-event', { multiplier: 3, minutes: 30, title: 'Boost' })).status, 200);
    account.lastXpAt = 0;
    await new Promise(resolve => setTimeout(resolve, 350));
    const second = (await say(alice, 'general', 'implants and triple XP')).json.progress.gained;
    assert.ok(Number.isInteger(second) && second >= 45 && second <= 75, `capped at triple: ${second}`);
    const mine = (await alice.get('/api/leaderboard')).json.me;
    assert.ok(Number.isInteger(mine.xp) && Number.isInteger(mine.weeklyXp));
});

test('developers can reset weekly XP without touching levels', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('bobby').role = 'owner';
    const weeklyXpWeek = require('../features.js').weekKey(Date.now());
    Object.assign(state.accounts.get('alice'), { xp: 90000, spentXp: 400, weeklyXp: 80000, weeklyXpWeek });
    Object.assign(state.accounts.get('bobby'), { xp: 500, weeklyXp: 500, weeklyXpWeek });
    assert.equal((await alice.post('/api/fun/weekly-reset')).status, 403);
    assert.equal(state.accounts.get('alice').weeklyXp, 80000);

    const done = await dev.post('/api/fun/weekly-reset');
    assert.equal(done.status, 200);
    assert.equal(done.json.reset, 2);
    const board = (await alice.get('/api/leaderboard')).json;
    assert.deepEqual(board.weekly, []);
    assert.equal(board.allTime[0].xp, 90000);
    const { xp, spentXp, weeklyXp } = state.accounts.get('alice');
    assert.deepEqual({ xp, spentXp, weeklyXp }, { xp: 90000, spentXp: 400, weeklyXp: 0 });

    // Chatting puts people straight back on the board.
    await say(alice, 'general', 'fresh start');
    assert.equal((await alice.get('/api/leaderboard')).json.weekly[0].username, 'Alice');
    assert.equal((await dev.post('/api/fun/weekly-reset')).json.reset, 1);
});

test('giveaways pick winners and deliver the prize as a gift', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('olive').role = 'owner';
    const created = await owner.post('/api/fun/giveaways', { title: 'Big prize', prize: 500, winners: 2, minutes: 10, channel: 'general' });
    assert.equal(created.status, 201);
    const id = created.json.giveaway.id;
    assert.equal((await alice.post(`/api/fun/giveaways/${id}/enter`)).json.giveaway.entered, true);
    assert.equal((await bob.post(`/api/fun/giveaways/${id}/enter`)).json.giveaway.entrantCount, 2);
    assert.equal((await alice.post(`/api/fun/giveaways/${id}/end`)).status, 403);
    const ended = await owner.post(`/api/fun/giveaways/${id}/end`);
    assert.equal(ended.json.giveaway.status, 'ended');
    assert.deepEqual([...ended.json.giveaway.winnerNames].sort(), ['Alice', 'Bobby']);
    const gifts = (await alice.get('/api/me/plus')).json.gifts;
    assert.equal(gifts.length, 1);
    assert.equal(gifts[0].amount, 500);
    assert.equal(gifts[0].from, 'Giveaway');
    // Ended giveaways end automatically too.
    const timed = await owner.post('/api/fun/giveaways', { title: 'Quick one', prize: 10, winners: 1, minutes: 1, channel: 'general' });
    await alice.post(`/api/fun/giveaways/${timed.json.giveaway.id}/enter`);
    await fun.tick(state, Date.now() + 2 * 60000);
    const list = (await alice.get('/api/fun')).json.giveaways;
    assert.equal(list.find(item => item.id === timed.json.giveaway.id).status, 'ended');
});

test('server quests reward everyone who helped', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    assert.equal((await owner.post('/api/fun/quest', { title: 'Chatty', goal: 10, reward: 75, hours: 2 })).status, 200);
    for (let index = 0; index < 6; index += 1) assert.equal((await say(alice, 'general', `message ${index}`)).status, 201);
    let quest = (await alice.get('/api/fun')).json.quest;
    assert.equal(quest.progress, 6);
    assert.equal(quest.mine, 6);
    for (let index = 0; index < 4; index += 1) await say(owner, 'general', `owner ${index}`);
    quest = (await alice.get('/api/fun')).json.quest;
    assert.equal(quest.status, 'complete');
    const gifts = (await alice.get('/api/me/plus')).json.gifts;
    assert.equal(gifts.find(gift => gift.from === 'Server quest').amount, 75);
});

test('mystery boxes cost XP and give a prize', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    assert.equal((await alice.post('/api/fun/mystery-box')).status, 400, 'needs XP');
    state.accounts.get('alice').xp = 5000;
    const opened = await alice.post('/api/fun/mystery-box');
    assert.equal(opened.status, 200);
    assert.ok(['xp', 'item'].includes(opened.json.prize.kind));
    assert.equal(state.accounts.get('alice').spentXp, fun.MYSTERY_BOX_COST);
    if (opened.json.prize.kind === 'item') assert.ok(state.accounts.get('alice').owned.includes(opened.json.prize.item.id));
});

test('members can tip XP with a daily limit, delivered as a gift', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('alice').xp = 1000;
    assert.equal((await alice.post('/api/fun/tip', { username: 'Bobby', amount: 50 })).status, 403, 'new accounts wait');
    aged(state, 'Alice');
    assert.equal((await alice.post('/api/fun/tip', { username: 'Alice', amount: 50 })).status, 400);
    assert.equal((await alice.post('/api/fun/tip', { username: 'Bobby', amount: 500 })).status, 400);
    assert.equal((await alice.post('/api/fun/tip', { username: 'Bobby', amount: 100, note: 'thanks!' })).status, 200);
    assert.equal((await alice.post('/api/fun/tip', { username: 'Bobby', amount: 100 })).status, 200);
    // At the 1000 XP daily cap, another tip is refused.
    state.accounts.get('alice').tips.sent = 1000;
    assert.equal((await alice.post('/api/fun/tip', { username: 'Bobby', amount: 5 })).status, 429, 'daily limit');
    assert.equal(state.accounts.get('alice').spentXp, 200);
    const gifts = (await bob.get('/api/me/plus')).json.gifts;
    assert.equal(gifts.length, 2);
    assert.equal(gifts[0].from, 'Alice');
    assert.equal(gifts[0].note, 'thanks!');
});

test('birthdays get a cake badge and a once-a-year gift', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const today = new Date().toISOString().slice(5, 10);
    state.accounts.get('alice').birthday = today;
    await fun.tick(state);
    await fun.tick(state);
    const gifts = (await alice.get('/api/me/plus')).json.gifts;
    assert.equal(gifts.filter(gift => gift.from === 'Orbit').length, 1);
    assert.equal(gifts[0].amount, fun.BIRTHDAY_GIFT_XP);
    const users = (await alice.get('/api/users')).json.users;
    assert.equal(users.find(user => user.username === 'Alice').birthdayToday, true);
});

test('update logs pop up once and developers can gift everyone online', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    assert.equal((await alice.post('/api/fun/update-log', { title: 'x', items: 'y' })).status, 403);
    const posted = await dev.post('/api/fun/update-log', { title: 'December update', items: '- Staff ranks\n- Giveaways\n\n' });
    assert.equal(posted.status, 201);
    assert.deepEqual(posted.json.updateLog.items, ['Staff ranks', 'Giveaways']);
    const seen = (await alice.get('/api/fun')).json.updateLog;
    assert.equal(seen.title, 'December update');
    assert.equal((await dev.get('/api/fun')).json.updateLog, null, 'the author already saw it');
    await alice.post('/api/fun/update-log/seen', { id: seen.id });
    assert.equal((await alice.get('/api/fun')).json.updateLog, null);
    assert.equal((await alice.post('/api/fun/gift-online', { amount: 10 })).status, 403);
    await alice.get('/api/users'); await bob.get('/api/users');
    const gifted = await dev.post('/api/fun/gift-online', { amount: 40, note: 'Thanks for hanging out' });
    assert.equal(gifted.json.gifted, 2);
    assert.equal((await bob.get('/api/me/plus')).json.gifts[0].amount, 40);
});

test('guestbooks and profile anthems', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    assert.equal((await alice.post('/api/fun/guestbook/Alice', { text: 'hi me' })).status, 400);
    const signed = await bob.post('/api/fun/guestbook/Alice', { text: 'Great music taste!' });
    assert.equal(signed.status, 201);
    assert.equal(signed.json.entries[0].from, 'Bobby');
    assert.equal((await bob.post('/api/fun/guestbook/Alice', { text: 'again' })).status, 429);
    const entries = (await alice.get('/api/fun/guestbook/Alice')).json.entries;
    assert.equal(entries[0].canDelete, true, 'owners can remove messages');
    assert.equal((await alice.get('/api/profile/Alice')).json.profile.guestbookCount, 1);
    assert.equal((await alice.del(`/api/fun/guestbook/Alice/${entries[0].id}`)).status, 200);
    assert.equal(state.accounts.get('alice').guestbook.length, 0);

    assert.equal((await alice.put('/api/fun/anthem', { track: { id: 'x', title: 'Nope' } })).status, 400);
    const anthem = await alice.put('/api/fun/anthem', { track: { id: 'D7KyD', title: 'Late Night Drive', artist: 'lofi girl', duration: 185, artwork: 'https://cdn.example/a.jpg' } });
    assert.equal(anthem.status, 200);
    const profile = (await bob.get('/api/profile/Alice')).json.profile;
    assert.equal(profile.anthem.title, 'Late Night Drive');
    assert.match(profile.anthem.stream, /tracks\/D7KyD\/stream/);
    assert.equal((await alice.put('/api/fun/anthem', { track: null })).status, 200);
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.anthem, null);
});

test('listening parties share a queue and stay in sync', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const song = (id, duration = 120) => ({ id, title: `Song ${id}`, artist: 'Band', duration });
    assert.equal((await alice.get('/api/fun/party/general')).json.party, null);
    const started = await alice.post('/api/fun/party/general', { track: song('AAAA1') });
    assert.equal(started.status, 201);
    assert.equal(started.json.party.current.title, 'Song AAAA1');
    assert.equal((await bob.post('/api/fun/party/general', { track: song('BBBB1') })).status, 409);
    assert.equal((await bob.post('/api/fun/party/general/queue', { track: song('BBBB1') })).status, 403, 'join first');
    await bob.post('/api/fun/party/general/join');
    const queued = await bob.post('/api/fun/party/general/queue', { track: song('BBBB1') });
    assert.deepEqual(queued.json.party.queue.map(item => item.title), ['Song BBBB1']);
    assert.deepEqual(queued.json.party.listeners.sort(), ['Alice', 'Bobby']);
    assert.equal((await bob.post('/api/fun/party/general/skip')).status, 403);
    // When a song ends the next one starts.
    const party = state.parties.get('general');
    party.current.startedAt -= 125 * 1000;
    const now = (await bob.get('/api/fun/party/general')).json.party;
    assert.equal(now.current.title, 'Song BBBB1');
    assert.equal(now.queue.length, 0);
    // The host leaving hands the party over.
    await alice.post('/api/fun/party/general/leave');
    assert.equal((await bob.get('/api/fun/party/general')).json.party.host, 'Bobby');
    assert.equal((await bob.del('/api/fun/party/general')).status, 200);
    assert.equal((await bob.get('/api/fun/party/general')).json.party, null);
});

test('time spent listening shows on the top listeners board', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const report = () => alice.post('/api/me/playing', { playing: true, source: 'audius', id: 'D7KyD', track: 'Song', artist: 'Band' });
    assert.equal((await report()).status, 200);
    fun.recordListening(state, state.accounts.get('alice'), 90);
    fun.recordListening(state, state.accounts.get('alice'), 90);
    const board = (await alice.get('/api/leaderboard')).json;
    assert.equal(board.listeners[0].username, 'Alice');
    assert.equal(board.listeners[0].listenSeconds, 180);
    fun.recordListening(state, state.accounts.get('alice'), 3600);
    assert.equal(fun.weeklyListenSeconds(state.accounts.get('alice')), 180, 'long gaps are ignored');
});

test('owners can see online history for the activity chart', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    await fun.tick(state);
    assert.equal((await alice.get('/api/fun/online-history')).status, 403);
    const history = await owner.get('/api/fun/online-history');
    assert.equal(history.status, 200);
    assert.ok(history.json.samples.length >= 1);
});

test('only staff can post in #rules', async t => {
    const { baseUrl, state } = await startServer(t);
    const mod = await join(baseUrl, 'Morgan');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('morgan').role = 'trialmod';
    const channels = (await alice.get('/api/channels')).json.channels;
    const rules = channels.find(channel => channel.id === 'rules');
    assert.equal(rules.readOnly, true);
    assert.equal((await mod.get('/api/channels')).json.channels.find(channel => channel.id === 'rules').readOnly, false);
    const blocked = await say(alice, 'rules', 'hi');
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /Only staff/);
    assert.equal((await alice.post('/api/scheduled', { channel: 'rules', content: 'later', sendAt: new Date(Date.now() + 120000).toISOString() })).status, 403);
    assert.equal((await say(mod, 'rules', '1. Be kind.')).status, 201);
    const messages = (await alice.get('/api/messages?channel=rules')).json.messages;
    assert.ok(messages.some(message => message.content === '1. Be kind.'));
});

test('staff applications: members apply, staff see the list, managers review', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const mod = await join(baseUrl, 'Morgan');
    const boss = await join(baseUrl, 'Bossy');
    const owner = await join(baseUrl, 'Olive');
    state.accounts.get('morgan').role = 'moderator';
    state.accounts.get('bossy').role = 'manager';
    state.accounts.get('olive').role = 'owner';

    const form = (await alice.get('/api/fun/staff-apps')).json;
    assert.equal(form.staff, false);
    assert.equal(form.mine, null);
    assert.ok(form.questions.length >= 5);
    const answers = {};
    for (const question of fun.STAFF_APP_QUESTIONS) {
        answers[question.id] = question.type === 'agree' ? true : question.type === 'choice' ? question.options[1] : 'An answer';
    }
    // New accounts must wait a few days.
    assert.equal((await alice.post('/api/fun/staff-apps', { answers })).status, 403);
    aged(state, 'Alice');
    assert.equal((await alice.post('/api/fun/staff-apps', { answers: { ...answers, why: '' } })).status, 400);
    assert.equal((await alice.post('/api/fun/staff-apps', { answers: { ...answers, agree: false } })).status, 400);
    assert.equal((await alice.post('/api/fun/staff-apps', { answers: { ...answers, activity: 'Never' } })).status, 400);
    const sent = await alice.post('/api/fun/staff-apps', { answers });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.mine.status, 'pending');
    assert.equal((await alice.post('/api/fun/staff-apps', { answers })).status, 409);
    // Staff can't apply, they see applications instead.
    assert.equal((await mod.post('/api/fun/staff-apps', { answers })).status, 400);
    const list = (await mod.get('/api/fun/staff-apps')).json;
    assert.equal(list.staff, true);
    assert.equal(list.canReview, false);
    assert.equal(list.pending, 1);
    assert.equal(list.apps[0].username, 'Alice');
    assert.equal(list.apps[0].answers.why, 'An answer');
    assert.equal(list.mine, undefined);
    // Members can't read other applications.
    assert.equal((await alice.get('/api/fun/staff-apps')).json.apps, undefined);
    const id = list.apps[0].id;
    assert.equal((await mod.post(`/api/fun/staff-apps/${id}/review`, { status: 'accepted' })).status, 403);
    assert.equal((await alice.post(`/api/fun/staff-apps/${id}/review`, { status: 'accepted' })).status, 403);
    const denied = await boss.post(`/api/fun/staff-apps/${id}/review`, { status: 'denied', note: 'Try again soon' });
    assert.equal(denied.status, 200);
    assert.equal(denied.json.app.reviewedBy, 'Bossy');
    const mine = (await alice.get('/api/fun/staff-apps')).json.mine;
    assert.equal(mine.status, 'denied');
    assert.equal(mine.note, 'Try again soon');
    // Cooldown after a denial.
    assert.equal((await alice.post('/api/fun/staff-apps', { answers })).status, 429);
    // Owners can close applications; managers can't.
    assert.equal((await boss.put('/api/fun/staff-apps/settings', { open: false })).status, 403);
    assert.equal((await owner.put('/api/fun/staff-apps/settings', { open: false })).status, 200);
    assert.equal((await alice.get('/api/fun/staff-apps')).json.open, false);
    assert.equal((await owner.del(`/api/fun/staff-apps/${id}`)).status, 200);
    assert.equal((await mod.get('/api/fun/staff-apps')).json.apps.length, 0);
    assert.equal((await alice.post('/api/fun/staff-apps', { answers })).status, 403);
});

test('chat images are sent as links, not inside every messages reply', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const eve = await join(baseUrl, 'Evelyn');
    for (const name of ['alice', 'bobby', 'evelyn']) { state.accounts.get(name).xp = 5000; age(state, name); }
    assert.equal((await say(alice, 'general', 'look', { image: PNG })).status, 201);
    const listed = await bob.get('/api/messages?channel=general');
    const message = listed.json.messages.find(item => item.content === 'look');
    assert.match(message.image, /^\/media\/msg\/c\/general\/\d+\?v=\w+$/);
    assert.ok(!JSON.stringify(listed.json).includes('base64'));
    const image = await fetch(`${baseUrl}${message.image}`, { headers: { Cookie: bob.cookie } });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(PNG.split(',')[1], 'base64'));
    assert.match(image.headers.get('cache-control'), /immutable/);
    assert.equal((await fetch(`${baseUrl}${message.image}`)).status, 404);

    // Direct message images are only visible to the two people in the chat.
    await sleep(320);
    assert.equal((await alice.post('/api/dms', { recipient: 'Bobby', content: 'secret pic', image: PNG })).status, 201);
    const dm = (await bob.get('/api/dms/Alice')).json;
    const dmMessage = (dm.messages || []).find(item => item.content === 'secret pic');
    assert.match(dmMessage.image, /^\/media\/msg\/d\/alice%3Abobby\/\d+\?v=\w+$/);
    assert.equal((await fetch(`${baseUrl}${dmMessage.image}`, { headers: { Cookie: alice.cookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}${dmMessage.image}`, { headers: { Cookie: eve.cookie } })).status, 404);
    // Stored data is unchanged.
    assert.ok(state.messages.get('general').some(item => item.image === PNG));
});

test('giveaway announcements carry a join button id', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    const created = await owner.post('/api/fun/giveaways', { title: 'Button prize', prize: 50, winners: 1, minutes: 10, channel: 'general' });
    await sleep(50);
    const messages = (await alice.get('/api/messages?channel=general')).json.messages;
    const announcement = messages.find(item => item.giveawayId === created.json.giveaway.id);
    assert.ok(announcement, 'announcement has giveawayId');
    assert.match(announcement.content, /Join giveaway/);
    assert.equal((await alice.post(`/api/fun/giveaways/${announcement.giveawayId}/enter`)).json.giveaway.entered, true);
});

test('developer fun commands: sudo, effects, rain and spotlight', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const mod = await join(baseUrl, 'Modder');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('modder').role = 'moderator';
    // Only developers.
    assert.equal((await alice.post('/api/fun/dev/sudo', { channel: 'general', username: 'Bobby', content: 'hi' })).status, 403);
    assert.equal((await mod.post('/api/fun/dev/effect', { effect: 'confetti' })).status, 403);
    // Sudo posts as the member; only they and staff see who really sent it.
    const sent = await dev.post('/api/fun/dev/sudo', { channel: 'general', username: '@alice', content: 'I love pineapple pizza' });
    assert.equal(sent.status, 201);
    const find = async api => (await api.get('/api/messages?channel=general')).json.messages.find(item => item.id === sent.json.id);
    const asBob = await find(bob);
    assert.equal(asBob.author, 'Alice');
    assert.equal(asBob.content, 'I love pineapple pizza');
    assert.equal(asBob.forcedBy, undefined);
    assert.equal((await find(alice)).forcedBy, 'Devon');
    assert.equal((await find(mod)).forcedBy, 'Devon');
    assert.equal((await dev.post('/api/fun/dev/sudo', { channel: 'staff', username: 'alice', content: 'x' })).status, 400, 'not where they can’t post');
    assert.equal((await dev.post('/api/fun/dev/sudo', { channel: 'general', username: 'nobody', content: 'x' })).status, 404);
    assert.ok(state.extras.audit.items.some(item => item.action === 'dev.sudo' && item.target === 'Alice'));
    // Effects.
    assert.equal((await dev.post('/api/fun/dev/effect', { effect: 'confetti' })).status, 200);
    assert.equal((await dev.post('/api/fun/dev/effect', { effect: 'shake' })).status, 429, 'cooldown');
    assert.equal((await dev.post('/api/fun/dev/effect', { effect: 'nuke' })).status, 400);
    // Rain splits XP between people online.
    await alice.get('/api/users');
    await bob.get('/api/users');
    const rain = await dev.post('/api/fun/dev/rain', { channel: 'general', amount: 300 });
    assert.equal(rain.status, 200);
    assert.ok(rain.json.names.length >= 2);
    assert.ok(!rain.json.names.includes('Devon'));
    assert.equal(rain.json.each, Math.floor(300 / rain.json.names.length));
    assert.equal((await dev.post('/api/fun/dev/rain', { channel: 'general', amount: 5 })).status, 400);
    // Spotlight shows in the member directory and can be switched off.
    assert.equal((await dev.post('/api/fun/dev/spotlight', { username: 'bobby', minutes: 5 })).status, 200);
    const spotlit = async () => (await alice.get('/api/users')).json.users.find(user => user.username === 'Bobby').spotlight;
    assert.equal(await spotlit(), true);
    assert.equal((await dev.post('/api/fun/dev/spotlight', { username: 'bobby', minutes: 0 })).status, 200);
    assert.equal(await spotlit(), false);
});

test('developer soundboard: upload, play for everyone anonymously, delete', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    const wav = Buffer.alloc(64);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(56, 4);
    wav.write('WAVEfmt ', 8, 'ascii');
    const upload = (api, body, name = 'Bruh') => fetch(`${baseUrl}/api/fun/sounds`, {
        method: 'POST',
        headers: { Cookie: api.cookie, 'Content-Type': 'application/octet-stream', 'X-Sound-Name': encodeURIComponent(name), 'X-Sound-Emoji': encodeURIComponent('😂') },
        body
    });
    assert.equal((await upload(alice, wav)).status, 403);
    assert.equal((await alice.get('/api/fun/sounds')).status, 403);
    assert.equal((await upload(dev, Buffer.from('not really a sound file at all'))).status, 400);
    const created = await upload(dev, wav);
    assert.equal(created.status, 201);
    const sound = (await created.json()).sound;
    assert.equal(sound.name, 'Bruh');
    assert.equal(sound.emoji, '😂');
    const list = (await dev.get('/api/fun/sounds')).json;
    assert.ok(list.builtin.includes('airhorn'));
    assert.equal(list.sounds.length, 1);
    // Any signed-in member can fetch the clip; signed-out visitors can't.
    const clip = await fetch(`${baseUrl}/sounds/${sound.id}`, { headers: { Cookie: alice.cookie } });
    assert.equal(clip.status, 200);
    assert.equal(clip.headers.get('content-type'), 'audio/wav');
    assert.equal(Buffer.from(await clip.arrayBuffer()).length, wav.length);
    assert.equal((await fetch(`${baseUrl}/sounds/${sound.id}`)).status, 404);
    // Playing sends only the sound, never who played it.
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };
    assert.equal((await alice.post(`/api/fun/sounds/${sound.id}/play`)).status, 403);
    assert.equal((await dev.post(`/api/fun/sounds/${sound.id}/play`)).status, 200);
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play')).status, 429, 'cooldown');
    await sleep(850);
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play')).status, 200);
    assert.equal((await dev.post('/api/fun/sounds/builtin-nope/play')).status, 404);
    const sfx = sent.filter(item => item.event === 'sfx');
    assert.deepEqual(sfx.map(item => item.data), [{ url: `/sounds/${sound.id}` }, { builtin: 'airhorn' }]);
    assert.ok(sfx.every(item => item.ids === null));
    assert.ok(!JSON.stringify(sfx).includes('Devon'));
    // Delete.
    assert.equal((await dev.del(`/api/fun/sounds/${sound.id}`)).status, 200);
    assert.equal((await dev.get('/api/fun/sounds')).json.sounds.length, 0);
    assert.equal((await fetch(`${baseUrl}/sounds/${sound.id}`, { headers: { Cookie: alice.cookie } })).status, 404);
});

test('saying hi or bye plays a greeting sound for everyone', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    age(state, 'alice');
    age(state, 'bobby');
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { if (event === 'sfx') sent.push({ ids, data }); return original(current, ids, event, data); };
    assert.equal((await say(alice, 'general', 'hellooo everyone')).status, 201);
    assert.deepEqual(sent.at(-1), { ids: null, data: { url: '/sound-assets/hi.mp3' } });
    assert.equal((await say(bob, 'general', 'this is it, chill')).status, 201);
    assert.equal(sent.length, 1, 'ordinary words don’t trigger it');
    // No cooldown: every greeting plays.
    assert.equal((await say(bob, 'general', 'bye')).status, 201);
    assert.deepEqual(sent.at(-1).data, { url: '/sound-assets/bye.mp3' });
    assert.equal((await say(bob, 'general', 'goodbye all')).status, 201);
    assert.equal((await say(alice, 'general', 'hi again')).status, 201);
    assert.deepEqual(sent.map(item => item.data.url.split('/').pop()), ['hi.mp3', 'bye.mp3', 'bye.mp3', 'hi.mp3']);
    // The reaction sounds.
    const reactions = [['woahhh', 'woah'], ['wow nice', 'woah'], ['grrr', 'grr'], ['im crying 😭', 'cry'], ['AHHHH', 'scared'], ['muahaha', 'evil'], ['huss huss huss', 'huss'], ['HUSS, huss, husss', 'huss']];
    for (const [index, [text, sound]] of reactions.entries()) {
        await sleep(1100);
        assert.equal((await say(index % 2 ? bob : alice, 'general', text)).status, 201, text);
        assert.equal(sent.at(-1).data.url, `/sound-assets/${sound}.mp3`, text);
    }
    for (const name of ['woah', 'grr', 'cry', 'scared', 'evil', 'huss']) {
        assert.equal((await fetch(`${baseUrl}/sound-assets/${name}.mp3`)).status, 200, name);
    }
    // The sound files are served.
    const hi = await fetch(`${baseUrl}/sound-assets/hi.mp3`);
    assert.equal(hi.status, 200);
    assert.equal(hi.headers.get('content-type'), 'audio/mpeg');
    assert.equal((await fetch(`${baseUrl}/sound-assets/bye.mp3`)).status, 200);
});

test('troll menu: developers give and take access; troll gifts look real and give no XP', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    // Nobody but developers has it to start with.
    assert.equal((await alice.get('/api/fun')).json.trollAccess, false);
    assert.equal((await dev.get('/api/fun')).json.trollAccess, true);
    assert.equal((await alice.post('/api/fun/troll/gift', { username: 'bobby', amount: 500 })).status, 403);
    assert.equal((await alice.get('/api/fun/sounds')).status, 403);
    assert.equal((await alice.post('/api/fun/troll/access', { username: 'bobby' })).status, 403, 'only developers manage access');
    // Give Alice access.
    const granted = await dev.post('/api/fun/troll/access', { username: 'alice' });
    assert.equal(granted.status, 200);
    assert.deepEqual(granted.json.people.map(person => person.username), ['Alice']);
    assert.equal((await alice.get('/api/fun')).json.trollAccess, true);
    assert.equal((await alice.get('/api/fun/sounds')).status, 200, 'can use the soundboard');
    assert.equal((await alice.post('/api/fun/sounds/builtin-airhorn/play')).status, 200);
    const wav = Buffer.alloc(64);
    const upload = await fetch(`${baseUrl}/api/fun/sounds`, { method: 'POST', headers: { Cookie: alice.cookie, 'Content-Type': 'application/octet-stream' }, body: wav });
    assert.equal(upload.status, 403, 'but only developers upload sounds');
    assert.equal((await alice.post('/api/fun/troll/gift', { username: 'devon', amount: 500 })).status, 403, 'can’t troll a developer');

    // The troll gift looks exactly like a real one.
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };
    const xpBefore = state.accounts.get('bobby').xp;
    assert.equal((await alice.post('/api/fun/troll/gift', { username: 'bobby', amount: 0 })).status, 400);
    assert.equal((await alice.post('/api/fun/troll/gift', { username: 'bobby', amount: 2500, note: 'you earned it' })).status, 200);
    assert.equal((await alice.post('/api/fun/troll/gift', { username: 'bobby', amount: 2500 })).status, 429, 'cooldown');
    const live = sent.find(item => item.event === 'xpGift');
    assert.deepEqual(live.ids, ['bobby']);
    assert.deepEqual(Object.keys(live.data).sort(), ['amount', 'at', 'from', 'id', 'note']);
    assert.equal(live.data.from, 'Alice');
    const listed = (await bob.get('/api/me/plus')).json.gifts;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].troll, undefined, 'nothing gives it away before claiming');
    const claimed = await bob.post(`/api/me/gifts/${listed[0].id}/claim`, {});
    assert.equal(claimed.status, 200);
    assert.equal(claimed.json.troll, true);
    assert.equal(claimed.json.gained, 0);
    assert.equal(state.accounts.get('bobby').xp, xpBefore);
    assert.equal((await bob.get('/api/me/plus')).json.gifts.length, 0);

    // Developers can send one to themselves to test it.
    assert.equal((await dev.post('/api/fun/troll/gift', { username: 'devon', amount: 100 })).status, 200);
    const mine = (await dev.get('/api/me/plus')).json.gifts;
    assert.equal((await dev.post(`/api/me/gifts/${mine[0].id}/claim`, {})).json.troll, true);

    // A real gift doesn't say troll.
    assert.equal((await dev.post('/api/admin/accounts/bobby', { action: 'giftXp', amount: 10, note: '' })).status, 200);
    const real = (await bob.get('/api/me/plus')).json.gifts[0];
    const realClaim = await bob.post(`/api/me/gifts/${real.id}/claim`, {});
    assert.equal(realClaim.json.troll, undefined);
    assert.equal(realClaim.json.gained, 10);

    // Take it away again.
    const removed = await dev.del('/api/fun/troll/access/Alice');
    assert.equal(removed.status, 200);
    assert.equal(removed.json.people.length, 0);
    assert.ok(sent.some(item => item.event === 'trollAccess' && item.data.enabled === false));
    assert.equal((await alice.get('/api/fun')).json.trollAccess, false);
    assert.equal((await alice.get('/api/fun/sounds')).status, 403);
    // The jumpscare files are served.
    assert.equal((await fetch(`${baseUrl}/sound-assets/jumpscare.mp3`)).status, 200);
    const sprite = await fetch(`${baseUrl}/sound-assets/jumpscare.webp`);
    assert.equal(sprite.status, 200);
    assert.equal(sprite.headers.get('content-type'), 'image/webp');
});

test('staff section: staff-private is Admin and up, Staff VC is staff only', async t => {
    const { baseUrl, state } = await startServer(t);
    const admin = await join(baseUrl, 'Adam');
    const mod = await join(baseUrl, 'Moddy');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('adam').role = 'admin';
    state.accounts.get('moddy').role = 'moderator';
    const channels = async api => (await api.get('/api/channels')).json.channels.map(channel => channel.id);
    assert.deepEqual((await channels(admin)).filter(id => id.startsWith('staff')), ['staff', 'staff-private']);
    assert.deepEqual((await channels(mod)).filter(id => id.startsWith('staff')), ['staff']);
    assert.deepEqual((await channels(alice)).filter(id => id.startsWith('staff')), []);
    assert.equal((await admin.get('/api/channels')).json.channels.find(channel => channel.id === 'staff').name, 'staff-general');
    const rooms = async api => (await api.get('/api/voice/rooms')).json.rooms.map(room => room.id);
    assert.ok((await rooms(mod)).includes('voice-staff'));
    assert.ok(!(await rooms(alice)).includes('voice-staff'));
    const joinRoom = api => api.post('/api/voice/join', { channel: 'voice-staff' });
    assert.equal((await joinRoom(alice)).status, 404);
    assert.equal((await joinRoom(mod)).status, 200);
});

test('troll pranks: fake ban and fake promotion go to one online person; sounds can target one person', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };
    // Bobby has to be online (have the live stream open) to be pranked.
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'ban' })).status, 400);
    state.live.clients.set('bobby', new Set([{ write() {}, end() {} }]));
    state.live.clients.set('devon', new Set([{ write() {}, end() {} }]));
    assert.equal((await alice.post('/api/fun/troll/prank', { username: 'bobby', kind: 'ban' })).status, 403, 'needs troll access');
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'nope' })).status, 400);
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'promote', rank: 'developer' })).status, 400, 'can’t fake developer');
    const ban = await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'ban', reason: 'Being too cool' });
    assert.equal(ban.status, 200);
    const event = sent.find(item => item.event === 'troll');
    assert.deepEqual(event.ids, ['bobby']);
    assert.deepEqual(event.data, { kind: 'ban', reason: 'Being too cool', by: 'Devon' });
    assert.equal(state.accounts.get('bobby').banned, false, 'nothing real happens');
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'promote', rank: 'moderator' })).status, 429, 'cooldown');
    state.trollGiftCooldowns.clear();
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'devon', kind: 'promote', rank: 'moderator' })).status, 200, 'works on yourself');
    assert.deepEqual(sent.filter(item => item.event === 'troll').at(-1).data, { kind: 'promote', rank: 'moderator', by: 'Devon' });
    assert.equal(state.accounts.get('devon').role, 'developer');
    // Fake demotion only works on staff; fake crash works on anyone.
    state.trollGiftCooldowns.clear();
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'demote' })).status, 400, 'Bobby isn’t staff');
    state.accounts.get('bobby').role = 'moderator';
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'demote' })).status, 200);
    assert.deepEqual(sent.filter(item => item.event === 'troll').at(-1).data, { kind: 'demote', rank: 'moderator', by: 'Devon' });
    assert.equal(state.accounts.get('bobby').role, 'moderator', 'rank unchanged');
    state.trollGiftCooldowns.clear();
    assert.equal((await dev.post('/api/fun/troll/prank', { username: 'bobby', kind: 'crash' })).status, 200);
    assert.deepEqual(sent.filter(item => item.event === 'troll').at(-1).data, { kind: 'crash', by: 'Devon' });
    // A soundboard sound for one person only.
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play', { username: 'bobby' })).status, 200);
    assert.deepEqual(sent.filter(item => item.event === 'sfx').at(-1), { ids: ['bobby'], event: 'sfx', data: { builtin: 'airhorn' } });
    await sleep(850);
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play', { username: 'alice' })).status, 400, 'they have to be online');
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play', { username: 'devon' })).status, 200, 'you can play one just for yourself');
    assert.deepEqual(sent.filter(item => item.event === 'sfx').at(-1).ids, ['devon']);
    await sleep(850);
    assert.equal((await dev.post('/api/fun/sounds/builtin-airhorn/play', {})).status, 200);
    assert.equal(sent.filter(item => item.event === 'sfx').at(-1).ids, null, 'no name plays for everyone');
});

test('removing XP never leaves someone in debt, so what they earn next counts right away', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    state.accounts.get('devon').role = 'developer';
    const bob = await join(baseUrl, 'Bobby');
    const account = state.accounts.get('bobby');
    const balance = async () => (await bob.get('/api/shop')).json.balance;
    const chat = async () => {
        account.lastXpAt = 0;
        state.sessions.forEach(session => { session.lastMessageAt = 0; });
        const sent = await bob.post('/api/messages', { channel: 'general', content: `hello ${Math.random()}` });
        assert.equal(sent.status, 201);
        return sent.json.progress.gained;
    };
    // Lots earned, nearly all of it spent, like someone who gambles.
    Object.assign(account, { xp: 300000, spentXp: 290000 });
    assert.equal(await balance(), 10000);
    assert.equal((await dev.post('/api/admin/accounts/Bobby', { action: 'removeXp', amount: 4000 })).status, 200);
    assert.equal(await balance(), 6000, 'taken from what they can spend');
    assert.equal((await dev.post('/api/admin/accounts/Bobby', { action: 'removeXp', amount: 250000 })).status, 200);
    assert.equal(account.xp, 46000);
    assert.equal(await balance(), 0);
    const gained = await chat();
    assert.ok(gained > 0);
    assert.equal(await balance(), gained, 'counts right away');

    // Anyone already stuck gets unstuck, without being handed anything.
    Object.assign(account, { xp: 500, spentXp: 90000 });
    assert.equal(await balance(), 0);
    const next = await chat();
    assert.equal(await balance(), next);
    assert.equal(account.xp, 500 + next, 'their level is untouched');

    // So does the server starting up, before they've earned anything.
    assert.equal(plus.ensureAccount({ ...account, xp: 500, spentXp: 90000 }).spentXp, 500);

    // A loan is still money on top.
    Object.assign(account, { xp: 100, spentXp: -400 });
    assert.equal(await balance(), 500);

    // A "last earned" time in the future (say the server's clock was wrong) can't freeze it either.
    account.lastXpAt = Date.now() + 86400000;
    state.sessions.forEach(session => { session.lastMessageAt = 0; });
    assert.ok((await bob.post('/api/messages', { channel: 'general', content: 'back again' })).json.progress.gained > 0);
});

test('invisible status: developers grant it, invisible people show as offline', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    const setStatus = (api, status) => api.put('/api/profile/me', { bio: '', avatar: null, status });
    const online = async () => {
        state.usersCache = null;
        return (await bob.get('/api/users')).json.users.map(user => user.username);
    };
    assert.equal((await setStatus(alice, 'invisible')).status, 403, 'needs permission');
    assert.equal((await alice.get('/api/fun')).json.invisibleAccess, false);
    assert.equal((await alice.post('/api/fun/invisible/access', { username: 'bobby' })).status, 403, 'only developers grant it');
    // Developers can always go invisible.
    assert.ok((await online()).includes('Devon'));
    const devInvisible = await setStatus(dev, 'invisible');
    assert.equal(devInvisible.status, 200);
    assert.equal(devInvisible.json.profile.status, 'invisible', 'you see your own status');
    assert.ok(!(await online()).includes('Devon'), 'shows as offline');
    assert.ok((await bob.get('/api/users')).json.offlineUsers.some(user => user.username === 'Devon'));
    assert.equal((await bob.get('/api/profile/Devon')).json.profile.status, 'offline', 'nobody else sees "invisible"');
    assert.equal((await dev.get('/api/profile/me')).json.profile.status, 'invisible');
    // Grant Alice.
    const granted = await dev.post('/api/fun/invisible/access', { username: 'alice' });
    assert.equal(granted.status, 200);
    assert.deepEqual(granted.json.people.map(person => person.username), ['Alice']);
    assert.equal((await alice.get('/api/fun')).json.invisibleAccess, true);
    assert.equal((await setStatus(alice, 'invisible')).status, 200);
    assert.ok(!(await online()).includes('Alice'));
    // Typing while invisible doesn't show.
    assert.equal((await alice.post('/api/typing', { channel: 'general', typing: true })).status, 200);
    assert.deepEqual((await bob.get('/api/typing?channel=general')).json.users, []);
    // Taking it away makes her visible again.
    const removed = await dev.del('/api/fun/invisible/access/Alice');
    assert.equal(removed.status, 200);
    assert.equal(state.accounts.get('alice').status, 'online');
    assert.ok((await online()).includes('Alice'));
    assert.equal((await setStatus(alice, 'invisible')).status, 403);
});

test('friends: request, accept, decline, cancel and remove', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const cara = await join(baseUrl, 'Carab');
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };
    assert.equal((await alice.post('/api/fun/friends/request', { username: 'alice' })).status, 400, 'not yourself');
    assert.equal((await alice.post('/api/fun/friends/request', { username: 'nobody' })).status, 404);
    const asked = await alice.post('/api/fun/friends/request', { username: 'bobby' });
    assert.equal(asked.status, 200);
    assert.deepEqual(asked.json.outgoing.map(person => person.username), ['Bobby']);
    assert.equal((await alice.post('/api/fun/friends/request', { username: 'bobby' })).status, 409, 'no double requests');
    assert.ok(sent.some(item => item.event === 'friends' && item.ids.includes('bobby') && item.data.type === 'request'));
    const bobView = (await bob.get('/api/fun/friends')).json;
    assert.deepEqual(bobView.incoming.map(person => person.username), ['Alice']);
    const accepted = await bob.post('/api/fun/friends/accept', { username: 'Alice' });
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.json.friends.map(person => person.username), ['Alice']);
    assert.deepEqual(accepted.json.incoming, []);
    const aliceView = (await alice.get('/api/fun/friends')).json;
    assert.deepEqual(aliceView.friends.map(person => person.username), ['Bobby']);
    assert.deepEqual(aliceView.outgoing, []);
    assert.equal((await alice.post('/api/fun/friends/request', { username: 'bobby' })).status, 409, 'already friends');
    // Asking someone who already asked you just makes you friends.
    await cara.post('/api/fun/friends/request', { username: 'alice' });
    const mutual = await alice.post('/api/fun/friends/request', { username: 'carab' });
    assert.deepEqual(mutual.json.friends.map(person => person.username).sort(), ['Bobby', 'Carab']);
    // Decline and cancel.
    await bob.post('/api/fun/friends/request', { username: 'carab' });
    assert.deepEqual((await cara.post('/api/fun/friends/decline', { username: 'bobby' })).json.incoming, []);
    assert.deepEqual((await bob.get('/api/fun/friends')).json.outgoing, []);
    await bob.post('/api/fun/friends/request', { username: 'carab' });
    assert.deepEqual((await bob.post('/api/fun/friends/cancel', { username: 'carab' })).json.outgoing, []);
    assert.deepEqual((await cara.get('/api/fun/friends')).json.incoming, []);
    // Remove goes both ways.
    const removed = await bob.post('/api/fun/friends/remove', { username: 'alice' });
    assert.deepEqual(removed.json.friends, []);
    assert.deepEqual((await alice.get('/api/fun/friends')).json.friends.map(person => person.username), ['Carab']);
    // Blocked people can't send requests.
    state.accounts.get('carab').blockedUsers = ['bobby'];
    assert.equal((await bob.post('/api/fun/friends/request', { username: 'carab' })).status, 403);
});

test('voice: camera flag, developer VC mute stays on until lifted', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    const sent = [];
    state.live.clients.set('alice', new Set([{ write(chunk) { sent.push(String(chunk)); }, end() {} }]));
    assert.equal((await dev.post('/api/voice/join', { channel: 'voice-lounge' })).status, 200);
    assert.equal((await alice.post('/api/voice/join', { channel: 'voice-lounge' })).json.serverMuted, false);
    assert.equal((await alice.post('/api/voice/state', { channel: 'voice-lounge', camera: true })).status, 200);
    const member = async name => (await dev.get('/api/voice?channel=voice-lounge&after=0')).json.members.find(item => item.username === name);
    assert.equal((await member('Alice')).camera, true);
    assert.equal((await alice.post('/api/voice/moderate', { channel: 'voice-lounge', username: 'devon', muted: true })).status, 403, 'developers only');
    assert.equal((await dev.post('/api/voice/moderate', { channel: 'voice-lounge', username: 'nobody', muted: true })).status, 404);
    assert.equal((await dev.post('/api/voice/moderate', { channel: 'voice-lounge', username: 'alice', muted: true })).status, 200);
    assert.ok(sent.some(chunk => chunk.includes('voiceServerMute')), 'Alice is told');
    let alicia = await member('Alice');
    assert.equal(alicia.serverMuted, true);
    assert.equal(alicia.muted, true);
    // Trying to unmute doesn't work while a developer has her muted.
    await alice.post('/api/voice/state', { channel: 'voice-lounge', muted: false });
    assert.equal((await member('Alice')).muted, true);
    // Rejoining keeps it.
    await alice.post('/api/voice/leave', { channel: 'voice-lounge' });
    assert.equal((await alice.post('/api/voice/join', { channel: 'voice-lounge' })).json.serverMuted, true);
    assert.equal((await dev.post('/api/voice/moderate', { channel: 'voice-lounge', username: 'alice', muted: false })).status, 200);
    await alice.post('/api/voice/state', { channel: 'voice-lounge', muted: false });
    alicia = await member('Alice');
    assert.equal(alicia.serverMuted, false);
    assert.equal(alicia.muted, false);
});

test('report tracking: reporters see their reports and get told when staff decide', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    age(state, 'bobby');
    const posted = await say(bob, 'general', 'something rude');
    const messageId = posted.json.message.id;
    assert.equal((await alice.post('/api/reports', { channel: 'general', messageId, reason: 'being rude' })).status, 201);
    const mine = (await alice.get('/api/reports/mine')).json.reports;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].status, 'open');
    assert.equal(mine[0].message.author, 'Bobby');
    assert.equal(mine[0].message.text, 'something rude');
    assert.deepEqual((await bob.get('/api/reports/mine')).json.reports, [], 'only your own');
    const sent = [];
    state.live.clients.set('alice', new Set([{ write(chunk) { sent.push(String(chunk)); }, end() {} }]));
    const reviewed = await dev.request('PATCH', `/api/reports/${mine[0].id}`, { status: 'resolved' });
    assert.equal(reviewed.status, 200);
    assert.ok(sent.some(chunk => chunk.includes('reportUpdate') && chunk.includes('resolved')));
    const after = (await alice.get('/api/reports/mine')).json.reports[0];
    assert.equal(after.status, 'resolved');
    assert.ok(after.reviewedAt);
});

test('myinstants search: troll menu people search, play and load clips through Orbit', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    const page = `<div class="instant"><button class="small-button" onclick="play('/media/sounds/movie_1.mp3', 'loader-1', 'bruh')"></button>
        <div class="loader"></div><a href="/en/instant/bruh/" class="instant-link link-secondary">BRUH &amp; more</a></div>
        <div class="instant"><button onclick="play('/media/sounds/../../etc.mp3', 'x', 'y')"></button><a class="instant-link">bad</a></div>`;
    const calls = [];
    state.funDeps.fetchInstants = async url => {
        calls.push(url);
        if (url.endsWith('/media/sounds/movie_1.mp3')) return new Response(Buffer.from('ID3fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
        if (url.includes('/media/sounds/')) return new Response('nope', { status: 404 });
        return new Response(page, { status: 200 });
    };
    assert.equal((await alice.get('/api/fun/instants/search?q=bruh')).status, 403, 'needs troll access');
    const found = await dev.get('/api/fun/instants/search?q=bruh');
    assert.equal(found.status, 200);
    assert.deepEqual(found.json.results.map(item => [item.file, item.name]), [['movie_1.mp3', 'BRUH & more']], 'odd paths are dropped');
    assert.ok(calls[0].includes('/en/search/?name=bruh'));
    await dev.get('/api/fun/instants/search?q=BRUH');
    assert.equal(calls.length, 1, 'searches are cached');
    // Playing sends the clip to everyone (or one person).
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };
    assert.equal((await dev.post('/api/fun/instants/play', { file: '../secret.mp3' })).status, 400);
    assert.equal((await dev.post('/api/fun/instants/play', { file: 'movie_1.mp3' })).status, 200);
    assert.deepEqual(sent.at(-1), { ids: null, event: 'sfx', data: { url: '/api/fun/instants/audio/movie_1.mp3' } });
    // Anyone signed in can load the clip, served from Orbit.
    const audio = await fetch(`${baseUrl}/api/fun/instants/audio/movie_1.mp3`, { headers: { Cookie: alice.cookie } });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await audio.text(), 'ID3fake-mp3');
    await fetch(`${baseUrl}/api/fun/instants/audio/movie_1.mp3`, { headers: { Cookie: alice.cookie } });
    assert.equal(calls.filter(url => url.endsWith('movie_1.mp3')).length, 1, 'clips are cached');
    assert.equal((await alice.get('/api/fun/instants/audio/missing.mp3')).status, 404);
});

test('direct messages load in pages: newest first page, then older with before', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
        await sleep(350);
        assert.equal((await alice.post('/api/dms', { recipient: 'Bobby', content: text })).status, 201);
    }
    const first = (await bob.get('/api/dms/Alice?limit=2')).json;
    assert.deepEqual(first.messages.map(message => message.content), ['four', 'five']);
    assert.equal(first.hasMore, true);
    const older = (await bob.get(`/api/dms/Alice?limit=2&before=${first.messages[0].id}`)).json;
    assert.deepEqual(older.messages.map(message => message.content), ['two', 'three']);
    assert.equal(older.hasMore, true);
    const oldest = (await bob.get(`/api/dms/Alice?limit=2&before=${older.messages[0].id}`)).json;
    assert.deepEqual(oldest.messages.map(message => message.content), ['one']);
    assert.equal(oldest.hasMore, false);
    assert.equal((await bob.get('/api/dms/Alice?limit=500')).status, 400);
    assert.equal((await bob.get('/api/dms/Alice?before=2&after=1')).status, 400);
});

test('voice broadcast: developers go live, listeners and host exchange signals', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const dev2 = await join(baseUrl, 'Dana');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('dana').role = 'developer';
    // Fake live streams so pushes can be read back.
    const got = { devon: [], dana: [], alice: [] };
    for (const name of Object.keys(got)) {
        state.live.clients.set(name, new Set([{ end() {}, write: payload => {
            const [, event, data] = payload.match(/^event: (\S+)\ndata: (.*)\n/);
            got[name].push({ event, data: JSON.parse(data) });
        } }]));
    }

    assert.deepEqual((await alice.get('/api/broadcast')).json, { active: false });
    assert.equal((await alice.post('/api/broadcast/start')).status, 403, 'only developers broadcast');
    assert.equal((await alice.post('/api/broadcast/signal', { to: 'devon', type: 'join' })).status, 404, 'nothing to join yet');

    assert.equal((await dev.post('/api/broadcast/start')).status, 200);
    assert.deepEqual(got.alice.at(-1), { event: 'broadcast', data: { active: true, host: 'Devon' } });
    assert.equal((await dev2.post('/api/broadcast/start')).status, 409, 'one broadcast at a time');
    const seen = (await alice.get('/api/broadcast')).json;
    assert.equal(seen.active, true);
    assert.equal(seen.host, 'Devon');
    assert.equal(seen.isHost, false);
    assert.equal((await dev.get('/api/broadcast')).json.isHost, true);

    // A listener's signal always goes to the host, whoever they name.
    assert.equal((await alice.post('/api/broadcast/signal', { to: 'dana', type: 'join' })).status, 200);
    assert.deepEqual(got.devon.at(-1), { event: 'broadcastSignal', data: { from: 'Alice', type: 'join', data: null } });
    assert.equal(got.dana.filter(item => item.event === 'broadcastSignal').length, 0);
    // The host answers one listener.
    assert.equal((await dev.post('/api/broadcast/signal', { to: 'alice', type: 'offer', data: { type: 'offer', sdp: 'v=0' } })).status, 200);
    assert.deepEqual(got.alice.at(-1), { event: 'broadcastSignal', data: { from: 'Devon', type: 'offer', data: { type: 'offer', sdp: 'v=0' } } });
    assert.equal((await dev.post('/api/broadcast/signal', { to: 'nobody', type: 'offer' })).status, 400);
    assert.equal((await dev.post('/api/broadcast/signal', { to: 'alice', type: 'hack' })).status, 404);
    assert.equal((await dev.post('/api/broadcast/signal', { to: 'alice', type: 'candidate', data: { x: 'y'.repeat(25000) } })).status, 413);

    // Someone else stopping does nothing; the host stopping ends it for everyone.
    await dev2.post('/api/broadcast/stop');
    assert.equal((await alice.get('/api/broadcast')).json.active, true);
    assert.equal((await dev.post('/api/broadcast/stop')).status, 200);
    assert.deepEqual(got.alice.at(-1), { event: 'broadcast', data: { active: false } });
    assert.equal((await dev2.post('/api/broadcast/start')).status, 200, 'free for the next developer');

    // A host who vanished ends the broadcast.
    state.live.clients.delete('dana');
    state.broadcast.startedAt -= 20000;
    assert.equal((await alice.get('/api/broadcast')).json.active, false);
});

test('soundboard: pressing a playing sound again stops it for everyone who heard it', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event }); return original(current, ids, event, data); };
    assert.equal((await alice.post('/api/fun/sounds-stop')).status, 403, 'troll menu only');
    assert.equal((await dev.post('/api/fun/sounds-stop')).status, 200);
    assert.deepEqual(sent.at(-1), { ids: null, event: 'sfxStop' });
    state.live.clients.set('alice', new Set([{ end() {}, write() {} }]));
    assert.equal((await dev.post('/api/fun/sounds-stop', { username: 'alice' })).status, 200);
    assert.deepEqual(sent.at(-1), { ids: ['alice'], event: 'sfxStop' });
});

test('owners can cancel a giveaway so no one wins', async t => {
    const { baseUrl, state } = await startServer(t);
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('olive').role = 'owner';
    const created = await owner.post('/api/fun/giveaways', { title: 'Oops prize', prize: 500, winners: 1, minutes: 10, channel: 'general' });
    const id = created.json.giveaway.id;
    await alice.post(`/api/fun/giveaways/${id}/enter`);
    assert.equal((await alice.post(`/api/fun/giveaways/${id}/cancel`)).status, 403);
    const cancelled = await owner.post(`/api/fun/giveaways/${id}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.giveaway.status, 'cancelled');
    assert.equal(cancelled.json.giveaway.cancelledBy, 'Olive');
    assert.equal((await alice.post(`/api/fun/giveaways/${id}/enter`)).status, 409);
    assert.equal((await owner.post(`/api/fun/giveaways/${id}/end`)).status, 409);
    assert.equal((await owner.post(`/api/fun/giveaways/${id}/cancel`)).status, 409);
    await fun.tick(state, Date.now() + 20 * 60000);
    assert.equal((await alice.get('/api/me/plus')).json.gifts.length, 0);
    const messages = (await alice.get('/api/messages?channel=general')).json.messages;
    assert.ok(messages.some(item => /was cancelled/.test(item.content)));
});

test('developers can remove XP from a member', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const owner = await join(baseUrl, 'Olive');
    await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('olive').role = 'owner';
    const alice = state.accounts.get('alice');
    alice.xp = 1200;
    alice.weeklyXp = 300;
    assert.equal((await owner.post('/api/admin/accounts/Alice', { action: 'removeXp', amount: 100 })).status, 403);
    assert.equal((await dev.post('/api/admin/accounts/Alice', { action: 'removeXp', amount: 0 })).status, 400);
    const first = await dev.post('/api/admin/accounts/Alice', { action: 'removeXp', amount: 500 });
    assert.equal(first.status, 200);
    assert.equal(first.json.removed, 500);
    assert.equal(alice.xp, 700);
    assert.equal(alice.weeklyXp, 0);
    const rest = await dev.post('/api/admin/accounts/Alice', { action: 'removeXp', amount: 99999 });
    assert.equal(rest.json.removed, 700);
    assert.equal(alice.xp, 0);
    assert.equal((await dev.post('/api/admin/accounts/Alice', { action: 'removeXp', amount: 1 })).status, 400);
    const listed = (await dev.get('/api/admin/accounts')).json.accounts.find(item => item.username === 'Alice');
    assert.equal(listed.xp, 0);
});

test('co-dev: gets the developer fun stuff but no XP, rank or moderation powers', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const owner = await join(baseUrl, 'Olive');
    const cody = await join(baseUrl, 'Cody');
    await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('olive').role = 'owner';
    // Only the developer can hand out Co-Dev.
    assert.ok((await owner.post('/api/admin/accounts/cody', { action: 'role', role: 'codev' })).status >= 400);
    assert.equal(state.accounts.get('cody').role, 'member');
    assert.equal((await dev.post('/api/admin/accounts/cody', { action: 'role', role: 'codev' })).status, 200);
    assert.equal(state.accounts.get('cody').role, 'codev');
    // Owners can't act on a Co-Dev.
    assert.equal((await owner.post('/api/admin/accounts/cody', { action: 'warn', reason: 'nope' })).status >= 400, true);
    assert.ok((await owner.post('/api/admin/accounts/cody', { action: 'role', role: 'member' })).status >= 400);
    assert.equal(state.accounts.get('cody').role, 'codev');

    // Fun stuff: troll menu, Invisible, dev commands and dev balls.
    const funData = (await cody.get('/api/fun')).json;
    assert.equal(funData.trollAccess, true);
    assert.equal((await cody.get('/api/fun/sounds')).status, 200);
    assert.equal((await cody.post('/api/fun/dev/effect', { effect: 'confetti' })).status, 200);
    assert.equal((await cody.post('/api/fun/dev/sudo', { channel: 'general', username: 'Bobby', content: 'hello' })).status, 201);
    assert.equal((await cody.post('/api/fun/dev/sudo', { channel: 'general', username: 'Devon', content: 'hello' })).status, 403, 'not on the developer');
    assert.equal((await cody.post('/api/arena/ball', { ball: 'omega' })).json.ball, 'omega');

    // No XP, rank, access or moderation powers.
    assert.equal((await cody.post('/api/fun/dev/rain', { channel: 'general', amount: 500 })).status, 403);
    assert.equal((await cody.post('/api/arena/bounties', { username: 'Bobby', amount: 500 })).status, 403);
    assert.equal((await cody.post('/api/fun/troll/access', { username: 'bobby' })).status, 403);
    assert.equal((await cody.post('/api/arena/access', { username: 'Bobby', ball: 'omega', grant: true })).status, 403);
    assert.equal((await cody.post('/api/admin/accounts/bobby', { action: 'warn', reason: 'x' })).status >= 400, true);
    assert.equal((await cody.post('/api/admin/accounts/bobby', { action: 'role', role: 'moderator' })).status >= 400, true);
    assert.equal(state.accounts.get('bobby').role, 'member');
    assert.equal((await cody.post('/api/fun/troll/gift', { username: 'devon', amount: 500 })).status, 403, 'can’t troll the developer');
});

test('device bans: block the banned person’s devices, not everyone on a shared network', async t => {
    const { baseUrl, state } = await startServer(t);
    const LOCAL_A = 'a'.repeat(32);
    const PRINT_A = 'b'.repeat(64);
    const device = (local, print, ip) => ({ 'X-Orbit-Local': local, 'X-Orbit-Print': print, 'X-Forwarded-For': ip });
    const register = (username, headers) => fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    const signedIn = async (username, headers) => {
        const response = await register(username, headers);
        assert.equal(response.status, 201, `register ${username}`);
        const cookie = response.headers.get('set-cookie').split(';')[0];
        // Any request with the headers records the device on the account.
        await fetch(`${baseUrl}/api/fun`, { headers: { Cookie: cookie, ...headers } });
        return client(baseUrl, cookie);
    };
    const dev = await signedIn('Devon', device('d'.repeat(32), 'd'.repeat(64), '10.0.0.9'));
    state.accounts.get('devon').role = 'developer';
    await signedIn('Mallory', device(LOCAL_A, PRINT_A, '10.0.0.1'));
    // Same web proxy address, different device: that's not an alt.
    await signedIn('Pat', device('c'.repeat(32), 'c'.repeat(64), '10.0.0.1'));
    // Same device behind a different address: that is.
    await signedIn('Mallory2', device(LOCAL_A, PRINT_A, '10.0.0.77'));
    const alts = (await dev.get('/api/admin/alts')).json.alts;
    const mallory = alts.Mallory;
    assert.equal(mallory.find(alt => alt.username === 'Mallory2').device, true);
    assert.equal(mallory.find(alt => alt.username === 'Pat').device, false, 'shared network only');
    assert.equal(mallory.find(alt => alt.username === 'Pat').weak, true);

    // Device ban Mallory (devices only by default).
    const banned = await dev.post('/api/admin/accounts/mallory', { action: 'ipban', reason: 'ban evasion' });
    assert.equal(banned.status, 200);
    assert.equal(banned.json.ipBan.networks, 0);
    assert.ok(banned.json.ipBan.devices >= 1);
    assert.equal(state.accounts.get('mallory').banned, true);

    // A new account from her device fails, even with cookies cleared and a new address.
    const evade = await register('Mallory3', device(LOCAL_A, '', '10.9.9.9'));
    assert.equal(evade.status, 403);
    assert.equal((await evade.json()).ipBanned, true);
    // The fingerprint alone also catches it (new saved ID, same browser).
    assert.equal((await register('Mallory4', device('e'.repeat(32), PRINT_A, '10.9.9.8'))).status, 403);
    // Her alt can't sign in from her device either.
    const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...device(LOCAL_A, PRINT_A, '10.0.0.77') },
        body: JSON.stringify({ identifier: 'Mallory2', password: PASSWORD })
    });
    assert.equal(login.status, 403);
    // Someone else on the same proxy address is fine.
    assert.equal((await register('Quinn', device('f'.repeat(32), '1'.repeat(64), '10.0.0.1'))).status, 201);

    // The ban shows in the list and can be lifted.
    const list = (await dev.get('/api/admin/ip-bans')).json.bans;
    assert.equal(list.length, 1);
    assert.equal(list[0].username, 'Mallory');
    assert.equal((await dev.del(`/api/admin/ip-bans/${list[0].id}`)).status, 200);
    assert.equal((await register('Mallory5', device(LOCAL_A, PRINT_A, '10.9.9.7'))).status, 201);
});

test('device bans: a network ban is opt-in and never catches the people running Orbit', async t => {
    const { baseUrl, state } = await startServer(t);
    const headers = (local, ip) => ({ 'X-Orbit-Local': local, 'X-Forwarded-For': ip });
    const make = async (username, h) => {
        const response = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...h },
            body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
        });
        const cookie = response.headers.get('set-cookie').split(';')[0];
        await fetch(`${baseUrl}/api/fun`, { headers: { Cookie: cookie, ...h } });
        return client(baseUrl, cookie);
    };
    const dev = await make('Devon', headers('1'.repeat(32), '10.1.1.1'));
    state.accounts.get('devon').role = 'developer';
    // The developer and the troublemaker share home Wi-Fi.
    await make('Sib', headers('2'.repeat(32), '10.1.1.1'));
    await make('Rex', headers('3'.repeat(32), '10.2.2.2'));
    const sib = await dev.post('/api/admin/accounts/sib', { action: 'ipban', network: true });
    assert.equal(sib.json.ipBan.networks, 0, 'the developer’s network is protected');
    const rex = await dev.post('/api/admin/accounts/rex', { action: 'ipban', network: true });
    assert.equal(rex.json.ipBan.networks, 1);
    const blocked = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers('4'.repeat(32), '10.2.2.2') },
        body: JSON.stringify({ username: 'Newbie', email: 'newbie@example.com', password: PASSWORD })
    });
    assert.equal(blocked.status, 403);
    // Staff panels can't device ban, and nobody can device ban a developer.
    assert.equal((await dev.post('/api/admin/accounts/devon', { action: 'ipban' })).status, 400);
});

test('server events: blackout hides names and an outbreak spreads through replies', async t => {
    const { baseUrl, state } = await startServer(t);
    const devon = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bobby = await join(baseUrl, 'Bobby');
    for (const name of ['Devon', 'Alice', 'Bobby']) aged(state, name);
    state.accounts.get('devon').role = 'developer';

    assert.equal((await alice.post('/api/server-events/blackout', { minutes: 5 })).status, 403);
    const dark = await devon.post('/api/server-events/blackout', { minutes: 5 });
    assert.equal(dark.status, 200, JSON.stringify(dark.json));
    assert.ok(dark.json.blackout);
    assert.equal((await say(alice, 'general', 'who am i')).status, 201);
    const seenByBobby = (await bobby.get('/api/messages?channel=general')).json.messages.find(item => item.content === 'who am i');
    assert.equal(seenByBobby.author, 'Someone in the dark');
    const seenByAlice = (await alice.get('/api/messages?channel=general')).json.messages.find(item => item.content === 'who am i');
    assert.equal(seenByAlice.author, 'Alice', 'you still see your own name');
    const seenByDev = (await devon.get('/api/messages?channel=general')).json.messages.find(item => item.content === 'who am i');
    assert.equal(seenByDev.author, 'Alice', 'the developer sees who it was');
    await devon.post('/api/server-events/blackout/end');
    assert.equal((await alice.get('/api/server-events')).json.blackout, null);

    // Outbreak: replying to Alice infects Bobby.
    const started = await devon.post('/api/server-events/outbreak', { username: 'Alice' });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.deepEqual(started.json.outbreak.infected, ['Alice']);
    const sick = await say(alice, 'general', 'achoo');
    await say(bobby, 'general', 'bless you', { replyToId: sick.json.message.id });
    const view = (await bobby.get('/api/server-events')).json.outbreak;
    assert.deepEqual(view.infected.sort(), ['Alice', 'Bobby']);
    state.accounts.get('bobby').xp = 1000;
    const cured = await bobby.post('/api/server-events/antidote');
    assert.equal(cured.status, 200, JSON.stringify(cured.json));
    assert.deepEqual(cured.json.outbreak.infected, ['Alice']);
    const ended = await devon.post('/api/server-events/outbreak/end');
    assert.equal(ended.json.outbreak, null);
    assert.equal(ended.json.lastOutbreak.survivors, 1, 'Bobby chatted and ended up healthy');
});

test('device bans: the ban grows to catch evasion and sweeps in known alts', async t => {
    const { baseUrl, state } = await startServer(t);
    const LOCAL_A = 'a'.repeat(32), PRINT_A = 'b'.repeat(64);
    const LOCAL_B = '1'.repeat(32), PRINT_B = '2'.repeat(64);
    const device = (local, print, ip) => ({ 'X-Orbit-Local': local, 'X-Orbit-Print': print, 'X-Forwarded-For': ip });
    const register = (username, headers) => fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    const seenOn = async (cookie, headers) => { await fetch(`${baseUrl}/api/fun`, { headers: { Cookie: cookie, ...headers } }); };
    const signedIn = async (username, headers) => {
        const response = await register(username, headers);
        assert.equal(response.status, 201, `register ${username}`);
        const cookie = response.headers.get('set-cookie').split(';')[0];
        await seenOn(cookie, headers);
        return { client: client(baseUrl, cookie), cookie };
    };
    const dev = await signedIn('Devon', device('d'.repeat(32), 'd'.repeat(64), '10.0.0.9'));
    state.accounts.get('devon').role = 'developer';

    // Mallory on device A; her alt Mallory2 was seen on device A and also device B.
    await signedIn('Mallory', device(LOCAL_A, PRINT_A, '10.0.0.1'));
    const alt = await signedIn('Mallory2', device(LOCAL_A, PRINT_A, '10.0.0.1'));
    await seenOn(alt.cookie, device(LOCAL_B, PRINT_B, '10.0.0.2'));

    assert.equal((await dev.client.post('/api/admin/accounts/mallory', { action: 'ipban', reason: 'evasion' })).status, 200);

    // Device B was only ever Mallory2's, but the ban swept it in with her alt.
    assert.equal((await register('MalloryB', device(LOCAL_B, PRINT_B, '10.5.5.5'))).status, 403, 'alt device swept into the ban');

    // Evasion that slips in on one matching signal gets its new signals absorbed.
    const LOCAL_C = '3'.repeat(32), PRINT_C = '4'.repeat(64);
    // New saved ID but the same browser fingerprint: blocked, and LOCAL_C is now banned too.
    assert.equal((await register('MalloryC', device(LOCAL_C, PRINT_A, '10.6.6.6'))).status, 403);
    // Next time they also fake a new fingerprint but keep that saved ID: still blocked.
    assert.equal((await register('MalloryD', device(LOCAL_C, PRINT_C, '10.7.7.7'))).status, 403, 'ban grew to the absorbed signal');

    // A completely unrelated person is still fine.
    assert.equal((await register('Stranger', device('9'.repeat(32), '8'.repeat(64), '10.8.8.8'))).status, 201);
});

test('troll song blast: play a song for everyone, validated and troll-gated, with stop', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('devon').role = 'developer';

    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };

    const stream = 'https://api.audius.co/v1/tracks/abc123/stream?app_name=Orbit';
    const track = { source: 'audius', id: 'abc123', stream, title: 'Night Drive', artist: 'DJ Orbit', artwork: 'https://example.com/a.jpg', url: 'https://audius.co/x', duration: 215 };

    // No troll access: refused.
    assert.equal((await alice.post('/api/fun/song/play', track)).status, 403);

    // Developer blasts a song to everyone.
    assert.equal((await dev.post('/api/fun/song/play', track)).status, 200);
    let forced = sent.filter(item => item.event === 'forceSong');
    assert.equal(forced.length, 1);
    assert.equal(forced[0].ids, null, 'goes to everyone');
    assert.equal(forced[0].data.source, 'audius');
    assert.equal(forced[0].data.stream, stream);
    assert.equal(forced[0].data.title, 'Night Drive');
    assert.equal(forced[0].data.by, 'Devon');

    // A bad stream URL is refused.
    await sleep(1600);
    assert.equal((await dev.post('/api/fun/song/play', { source: 'audius', id: 'abc123', stream: 'https://evil.example.com/x', title: 'x' })).status, 400);

    // Give Alice troll access; now she can blast a SoundCloud link.
    assert.equal((await dev.post('/api/fun/troll/access', { username: 'alice' })).status, 200);
    await sleep(1600);
    assert.equal((await alice.post('/api/fun/song/play', { source: 'soundcloud', url: 'not a link', title: 'x' })).status, 400);
    assert.equal((await alice.post('/api/fun/song/play', { source: 'soundcloud', url: 'https://soundcloud.com/artist/track', title: 'Cool Song' })).status, 200);
    forced = sent.filter(item => item.event === 'forceSong');
    assert.equal(forced.at(-1).data.source, 'soundcloud');
    assert.equal(forced.at(-1).data.url, 'https://soundcloud.com/artist/track');
    assert.equal(forced.at(-1).data.by, 'Alice');

    // Stop clears it for everyone.
    assert.equal((await alice.post('/api/fun/song/stop', {})).status, 200);
    const stopped = sent.filter(item => item.event === 'forceSong' && item.data.stop);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].ids, null);
    assert.equal(stopped[0].data.by, 'Alice');
});

test('netrunner quickhacks: dev/co-dev only, validated, broadcast to the target', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const codev = await join(baseUrl, 'Cody');
    const alice = await join(baseUrl, 'Alice');
    const mia = await join(baseUrl, 'Mia');
    state.accounts.get('devon').role = 'developer';
    state.accounts.get('cody').role = 'codev';
    // The target has to be online (live stream open) to be hacked.
    state.live.clients.set('mia', new Set([{ write() {}, end() {} }]));

    const sent = [];
    const original = state.funDeps.liveSend;
    state.funDeps.liveSend = (current, ids, event, data) => { sent.push({ ids, event, data }); return original(current, ids, event, data); };

    // A regular member can't quickhack, even with troll access granted.
    assert.equal((await dev.post('/api/fun/troll/access', { username: 'alice' })).status, 200);
    assert.equal((await alice.post('/api/fun/hack', { username: 'mia', hack: 'glitch' })).status, 403);

    // Developer fires a quickhack at Mia.
    assert.equal((await dev.post('/api/fun/hack', { username: 'mia', hack: 'overheat' })).status, 200);
    let hacks = sent.filter(item => item.event === 'hack');
    assert.equal(hacks.length, 1);
    assert.deepEqual(hacks[0].ids, ['mia']);
    assert.equal(hacks[0].data.kind, 'overheat');
    assert.equal(hacks[0].data.by, 'Devon');

    // Co-dev can too (after cooldown).
    await sleep(5200);
    assert.equal((await codev.post('/api/fun/hack', { username: 'mia', hack: 'matrix' })).status, 200);
    hacks = sent.filter(item => item.event === 'hack');
    assert.equal(hacks.at(-1).data.by, 'Cody');

    // The newer heavy + interactive hacks are accepted too.
    await sleep(5200);
    assert.equal((await dev.post('/api/fun/hack', { username: 'mia', hack: 'blackhole' })).status, 200);
    await sleep(5200);
    assert.equal((await dev.post('/api/fun/hack', { username: 'mia', hack: 'captcha' })).status, 200);

    // Unknown hack and offline/unknown target are refused.
    await sleep(5200);
    assert.equal((await dev.post('/api/fun/hack', { username: 'mia', hack: 'nuke' })).status, 400);
    assert.equal((await dev.post('/api/fun/hack', { username: 'ghost', hack: 'glitch' })).status, 404);
});
