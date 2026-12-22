const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer, runScheduledWork } = require('../bot.js');
const toolkit = require('../orbit-toolkit.js');
const cyber = require('../orbit-cyber.js');

const PASSWORD = 'safe-password-123';
const MINUTE = 60000;

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-toolkit-'));
        t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    }
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    let closed = false;
    const close = () => closed ? Promise.resolve() : new Promise(resolve => { closed = true; server.close(() => resolve()); });
    t.after(close);
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state, directory, close };
}

function client(baseUrl, cookie) {
    const call = async (method, url, body) => {
        const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, json: await res.json() };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
}

async function sign(baseUrl, username, action = 'register') {
    const response = await fetch(`${baseUrl}/api/auth/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, identifier: username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.ok(response.ok, `${action} ${username}: ${response.status}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}

// Chat allows about three messages a second from one person.
async function say(who, content, channel = 'general') {
    await new Promise(resolve => setTimeout(resolve, 350));
    const sent = await who.post('/api/messages', { channel, content });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    return sent.json.message;
}

test('toolkit: saved messages point at the message and vanish with it', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), cat = await sign(baseUrl, 'Cat');
    const message = await say(ben, 'the door code is 4821');
    assert.equal((await ana.post('/api/kit/saved', { channel: 'general', id: message.id })).json.saved, true);
    const listed = (await ana.get('/api/kit/saved')).json.saved;
    assert.equal(listed[0].text, 'the door code is 4821');
    assert.equal(listed[0].author, 'Ben');
    // Saved lists are private to each member.
    assert.equal((await ben.get('/api/kit/saved')).json.saved.length, 0);
    // DMs work for the two people in them, and for nobody else.
    await ben.post('/api/dms', { recipient: 'Ana', content: 'secret plan' });
    const dm = [...state.directMessages.values()][0][0];
    assert.equal((await ana.post('/api/kit/saved', { dm: 'Ben', id: dm.id })).json.saved, true);
    assert.equal((await cat.post('/api/kit/saved', { dm: 'Ben', id: dm.id })).status, 404);
    // A deleted message isn't kept as a copy.
    state.messages.get('general').find(item => item.id === message.id).deleted = true;
    const after = (await ana.get('/api/kit/saved')).json.saved.find(item => item.channel === 'general');
    assert.equal(after.gone, true);
    assert.equal(after.text, undefined);
    // Saving again takes it back off, even when the message is gone.
    assert.equal((await ana.post('/api/kit/saved', { channel: 'general', id: message.id })).json.saved, false);
});

test('toolkit: messages in private channels can only be saved by members', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    const message = await say(ana, 'hidden');
    // Move it somewhere Ben can't see.
    state.messages.get('general').find(item => item.id === message.id).recipientUserId = 'ana';
    assert.equal((await ben.post('/api/kit/saved', { channel: 'general', id: message.id })).status, 404);
    assert.equal((await ben.post('/api/kit/reminders', { channel: 'general', id: message.id, minutes: 5 })).status, 404);
});

test('toolkit: reminders fire once, wait until dismissed, and can be snoozed', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    const message = await say(ana, 'read this later');
    await ana.post('/api/kit/reminders', { text: 'stretch', minutes: 10 });
    const set = await ana.post('/api/kit/reminders', { channel: 'general', id: message.id, minutes: 30 });
    assert.equal(set.json.reminders.length, 2);
    assert.equal((await ana.post('/api/kit/reminders', { text: '', minutes: 5 })).status, 400);
    assert.equal((await ana.post('/api/kit/reminders', { text: 'x', minutes: 60 * 24 * 900 })).status, 400);
    await toolkit.tick(state, state.nexusDeps, Date.now() + 11 * MINUTE);
    let list = (await ana.get('/api/kit')).json.reminders;
    assert.deepEqual(list.map(item => item.due), [true, false]);
    const snoozed = await ana.post(`/api/kit/reminders/${list[0].id}/snooze`, { minutes: 60 });
    assert.equal(snoozed.json.reminders.find(item => item.text === 'stretch').due, false);
    await toolkit.tick(state, state.nexusDeps, Date.now() + 31 * MINUTE);
    list = (await ana.get('/api/kit')).json.reminders;
    const due = list.filter(item => item.due);
    assert.equal(due.length, 1);
    assert.equal(due[0].message.text, 'read this later');
    assert.equal((await ana.post(`/api/kit/reminders/${due[0].id}/done`)).json.reminders.length, 1);
    assert.equal((await ana.post(`/api/kit/reminders/${due[0].id}/done`)).status, 404);
});

test('toolkit: notes, sidebar and the wall survive a restart, and notes follow a rename', async t => {
    const first = await startServer(t);
    const ana = await sign(first.baseUrl, 'Ana');
    await sign(first.baseUrl, 'Ben');
    assert.equal((await ana.post('/api/kit/notes', { username: 'Ben', text: 'likes frogs' })).status, 200);
    assert.equal((await ana.post('/api/kit/notes', { username: 'Nobody', text: 'x' })).status, 404);
    const sidebar = (await ana.post('/api/kit/sidebar', { pinned: ['wall-open', 'wall-open', '<script>'], hidden: ['casino-open', 'wall-open'] })).json.sidebar;
    assert.deepEqual(sidebar, { pinned: ['wall-open'], hidden: ['casino-open'] });
    await ana.post('/api/kit/wall', { pixels: [[3, 4, 5]] });
    require('../orbit-rename.js').renameAccount?.(first.state, first.state.accounts.get('ben'), 'Benny');
    await first.state.nexusDeps.saveAccountsNow(null);
    first.state.extrasDirty = true;
    await runScheduledWork(first.state);
    await first.close();

    const second = await startServer(t, first.directory);
    const again = await sign(second.baseUrl, 'Ana', 'login');
    const kit = (await again.get('/api/kit')).json;
    assert.deepEqual(kit.notes, { benny: 'likes frogs' });
    assert.deepEqual(kit.sidebar.pinned, ['wall-open']);
    const wall = (await again.get('/api/kit/wall')).json;
    assert.equal(wall.cells[4 * toolkit.WALL_W + 3], 'f');
});

test('toolkit: the pixel wall spends a refilling bank and staff can clear someone', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    state.accounts.get('ben').role = 'developer';
    const row = y => Array.from({ length: 40 }, (_, x) => [x, y, 7]);
    const placed = await ana.post('/api/kit/wall', { pixels: row(0) });
    assert.equal(placed.json.placed.length, 40);
    // Painting the same colour again costs nothing.
    assert.equal((await ana.post('/api/kit/wall', { pixels: row(0) })).json.placed.length, 0);
    const second = await ana.post('/api/kit/wall', { pixels: row(1) });
    assert.ok(second.json.placed.length >= 20 && second.json.placed.length <= 22, `placed ${second.json.placed.length}`);
    // Off the wall, bad colours and nonsense are ignored.
    assert.equal((await ben.post('/api/kit/wall', { pixels: [[-1, 0, 1], [0, 999, 1], [0, 0, 99], 'x'] })).status, 400);
    const account = { wallBank: { left: 0, at: 1000 } };
    assert.equal(toolkit.wallBank(account, 1000 + 2000 * 7).left, 7);
    assert.equal(toolkit.wallBank(account, 1000 + 2000 * 500).left, toolkit.WALL_BANK);
    await ben.post('/api/kit/wall', { pixels: [[50, 50, 3]] });
    const view = (await ben.get('/api/kit/wall')).json;
    assert.deepEqual(view.names, ['', 'Ana', 'Ben']);
    assert.equal((await ana.post('/api/kit/wall/clear', { username: 'Ben' })).status, 403);
    const cleared = await ben.post('/api/kit/wall/clear', { username: 'Ana' });
    assert.equal(cleared.json.cleared, 40 + second.json.placed.length);
    assert.equal(cleared.json.cells[50 * toolkit.WALL_W + 50], 'd');
    assert.equal(cleared.json.cells.replace(/\./g, '').length, 1);
    // Muted members can look but not draw.
    state.accounts.get('ana').muted = true;
    assert.equal((await ana.post('/api/kit/wall', { pixels: [[1, 1, 1]] })).status, 403);
});

test('toolkit: a new month archives the wall and starts clean', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    await ana.post('/api/kit/wall', { pixels: [[0, 0, 1], [1, 0, 2]] });
    const wall = toolkit.wallStore(state, Date.now() + 32 * 86400000);
    assert.equal(wall.placed, 0);
    assert.equal(wall.gallery.length, 1);
    assert.equal(wall.gallery[0].placed, 2);
    assert.ok(wall.gallery[0].cells.startsWith('bc'));
});

test('toolkit: the Exchange charges, pays and never pays more than a stake is worth', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    const account = state.accounts.get('ana');
    cyber.grantEddies(account, 30000);
    const start = cyber.eddies(account);
    const trade = body => ana.post('/api/kit/exchange/trade', body);
    assert.equal((await trade({ stock: 'NOPE', side: 'buy', amount: 100 })).status, 400);
    assert.equal((await trade({ stock: 'HALC', side: 'buy', amount: 5 })).status, 400);
    assert.equal((await trade({ stock: 'HALC', side: 'buy', amount: -500 })).status, 400);
    assert.equal((await trade({ stock: 'HALC', side: 'buy', amount: 1e9 })).status, 400);
    assert.equal((await trade({ stock: 'HALC', side: 'sell', percent: 100 })).status, 400);
    const bought = await trade({ stock: 'HALC', side: 'buy', amount: 1000 });
    assert.equal(bought.json.eddies, start - 1000);
    assert.equal(bought.json.stocks.find(item => item.id === 'HALC').held.cost, 1000);
    for (const percent of [0, -50, 101, 'x']) assert.equal((await trade({ stock: 'HALC', side: 'sell', percent })).status, 400);
    // Straight back out costs the two 1% fees and nothing more.
    const sold = await trade({ stock: 'HALC', side: 'sell', percent: 100 });
    assert.equal(sold.json.eddies, start - 20);
    assert.equal(sold.json.stocks.find(item => item.id === 'HALC').held, null);
    // One company can only hold so much of your money.
    assert.equal((await trade({ stock: 'MOON', side: 'buy', amount: toolkit.EXCHANGE_MAX_COST })).status, 200);
    assert.equal((await trade({ stock: 'MOON', side: 'buy', amount: 10 })).status, 400);
});

test('toolkit: Exchange prices are fair, and share splits don’t change what you own', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    let sum = 0;
    for (let i = 0; i < 40000; i++) {
        let price = 1;
        for (let step = 0; step < 20; step++) price = toolkit.stepPrice(price, 0.2).price;
        sum += price;
    }
    assert.ok(Math.abs(sum / 40000 - 1) < 0.01, `average ${sum / 40000}`);
    cyber.grantEddies(state.accounts.get('ana'), 5000);
    await ana.post('/api/kit/exchange/trade', { stock: 'MOON', side: 'buy', amount: 1000 });
    const line = state.extras.plus.exchange.stocks.MOON;
    const units = state.accounts.get('ana').stocks.held.MOON.units;
    line.price = 0.5;
    state.extras.plus.exchange.at = Date.now() - toolkit.EXCHANGE_TICK_MS - 1000;
    const view = (await ana.get('/api/kit/exchange')).json.stocks.find(item => item.id === 'MOON');
    assert.ok(view.price >= 2, `shown price ${view.price}`);
    assert.equal(state.accounts.get('ana').stocks.held.MOON.units, units);
    assert.equal(view.held.value, Math.floor(units * line.price));
});

test('toolkit: the Decoder marks letters, hides the answer and pays once', async t => {
    assert.deepEqual(toolkit.markGuess('SPEED', 'ERASE'), [1, 0, 1, 1, 0]);
    assert.deepEqual(toolkit.markGuess('LEVEL', 'HOTEL'), [0, 0, 0, 2, 2]);
    assert.deepEqual(toolkit.markGuess('ORBIT', 'ORBIT'), [2, 2, 2, 2, 2]);
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    const view = (await ana.get('/api/kit/decoder')).json;
    assert.equal(view.answer, null);
    const answer = toolkit.wordFor(state, view.day);
    assert.ok(toolkit.WORDS.includes(answer));
    assert.equal((await ana.post('/api/kit/decoder', { guess: 'abc' })).status, 400);
    const wrong = toolkit.WORDS.filter(word => word !== answer);
    const miss = await ana.post('/api/kit/decoder', { guess: wrong[0].toLowerCase() });
    assert.equal(miss.json.answer, null);
    assert.equal((await ana.post('/api/kit/decoder', { guess: wrong[0] })).status, 400);
    const before = state.accounts.get('ana').xp;
    const win = await ana.post('/api/kit/decoder', { guess: answer });
    assert.equal(win.json.won, true);
    assert.equal(win.json.answer, answer);
    assert.equal(state.accounts.get('ana').xp - before, 70);
    assert.equal(win.json.stats.streak, 1);
    assert.equal((await ana.post('/api/kit/decoder', { guess: wrong[1] })).status, 409);
    for (const guess of wrong.slice(0, 6)) await ben.post('/api/kit/decoder', { guess });
    const lost = (await ben.get('/api/kit/decoder')).json;
    assert.equal(lost.done, true);
    assert.equal(lost.won, false);
    assert.deepEqual(lost.board, [{ username: 'Ana', tries: 2 }]);
});

test('toolkit: Best of Orbit keeps the messages people reacted to, and respects deletes and blocks', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), cat = await sign(baseUrl, 'Cat'), dan = await sign(baseUrl, 'Dan');
    const one = await say(ana, 'an okay joke');
    const two = await say(ana, 'a great joke');
    const three = await say(ben, 'the best joke');
    const react = async (who, message, emoji) => assert.equal((await who.post(`/api/messages/${message.id}/reactions`, { channel: 'general', emoji })).status, 200);
    await react(ben, one, '👍');
    await react(ana, one, '🎉'); // your own reaction doesn't count
    await react(ben, two, '😂');
    await react(cat, two, '🎉');
    for (const who of [ana, cat, dan]) await react(who, three, '❤️');
    const list = async who => (await who.get('/api/kit/best?range=week')).json.messages;
    assert.deepEqual((await list(cat)).map(item => [item.text, item.score]), [['the best joke', 3], ['a great joke', 2]]);

    const recap = (await ana.get('/api/kit/recap')).json;
    assert.equal(recap.messages, 2);
    assert.equal(recap.received, 3);
    assert.equal(recap.given, 1);
    assert.equal(recap.rank, 1);
    assert.equal(recap.top.text, 'a great joke');
    assert.equal(recap.channel.count, 2);
    assert.equal(recap.hours.reduce((a, b) => a + b, 0), 2);

    // Taking a reaction back drops it below the line.
    await react(cat, two, '🎉');
    assert.deepEqual((await list(cat)).map(item => item.text), ['the best joke']);
    assert.equal((await ana.get('/api/kit/recap')).json.received, 2);
    // Someone you blocked doesn't show up in your list, but others still see them.
    state.accounts.get('cat').blockedUsers.push('ben');
    assert.equal((await list(cat)).length, 0);
    assert.equal((await list(dan)).length, 1);
    // It outlives the channel's history, but the author can still take it down.
    const history = state.messages.get('general');
    history.splice(0, history.length, { ...history.at(-1), id: three.id + 500, reactions: [] });
    assert.equal((await list(dan))[0].canOpen, false);
    assert.equal((await dan.post('/api/kit/best/remove', { channel: 'general', id: three.id })).status, 403);
    assert.equal((await ben.post('/api/kit/best/remove', { channel: 'general', id: three.id })).json.removed, true);
    assert.equal((await list(dan)).length, 0);
});

test('toolkit: a deleted message leaves Best of Orbit, and private channels never get in', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), cat = await sign(baseUrl, 'Cat');
    const message = await say(ana, 'oops');
    for (const who of [ben, cat]) await who.post(`/api/messages/${message.id}/reactions`, { channel: 'general', emoji: '👍' });
    assert.equal((await cat.get('/api/kit/best')).json.messages.length, 1);
    state.messages.get('general').find(item => item.id === message.id).deleted = true;
    assert.equal((await cat.get('/api/kit/best')).json.messages.length, 0);
    state.privateChannels.set('secret', { id: 'secret', name: 'secret', members: ['ana', 'ben'] });
    const hidden = { id: 999, channelId: 'secret', author: 'Ana', content: 'psst', kind: 'user', createdAt: new Date().toISOString(), reactions: [{ emoji: '👍', users: ['Ben', 'Cat'] }] };
    state.messages.set('secret', [hidden]);
    toolkit.countReaction(state, 'secret', hidden, 'ben', true);
    assert.equal(state.extras.plus.hall.items.length, 0);
});

test('toolkit: jump to a date finds the first message of that day', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    const old = await say(ana, 'old'), fresh = await say(ana, 'new');
    state.messages.get('general').find(item => item.id === old.id).createdAt = '2026-01-05T10:00:00.000Z';
    const hit = await ana.get(`/api/kit/date?channel=general&from=${Date.parse('2026-01-06T00:00:00Z')}`);
    assert.equal(hit.json.id, fresh.id);
    assert.equal((await ana.get('/api/kit/date?channel=nope&from=1')).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/kit`)).status, 401);
});

test('toolkit: mark everything read clears unread in every channel you can open', async t => {
    const { baseUrl } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    await say(ana, 'one');
    await say(ana, 'two', 'off-topic');
    const unread = async () => (await ben.get('/api/unread')).json.channels.reduce((sum, channel) => sum + channel.count, 0);
    assert.ok(await unread() >= 2);
    assert.equal((await ben.post('/api/kit/read-all')).status, 200);
    assert.equal(await unread(), 0);
});
