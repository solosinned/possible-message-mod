const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer, runScheduledWork } = require('../bot.js');
const parlor = require('../orbit-parlor.js');
const toolkit = require('../orbit-toolkit.js');
const features = require('../features.js');

const PASSWORD = 'safe-password-123';
const DAY_MS = 86400000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-parlor-'));
        t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    }
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    let closed = false;
    const close = () => closed ? Promise.resolve() : new Promise(resolve => { closed = true; server.close(() => resolve()); });
    t.after(close);
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state, directory, close };
}
async function sign(baseUrl, username, action = 'register') {
    const response = await fetch(`${baseUrl}/api/auth/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, identifier: username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.ok(response.ok, `${action} ${username}: ${response.status}`);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const call = async (method, url, body) => {
        const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, json: await res.json() };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body), del: url => call('DELETE', url) };
}

test('wall: only one account paints without a limit', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), dev = await sign(baseUrl, 'Devon'), solo = await sign(baseUrl, 'Placeholder');
    for (const role of ['developer', 'owner']) {
        state.accounts.get('devon').role = role;
        const all = Array.from({ length: 300 }, (_, i) => [i % 96, Math.floor(i / 96), 4]);
        const view = (await dev.post('/api/kit/wall', { pixels: all })).json;
        assert.ok(view.placed.length <= toolkit.WALL_BANK);
        assert.equal(view.bank.endless, undefined);
        state.accounts.get('devon').wallBank = null;
    }
    // The name is reserved, so the account is renamed from the inside.
    state.accounts.get('placeholder').username = 'Solosinned';
    const wall = Array.from({ length: 96 * 60 }, (_, i) => [i % 96, Math.floor(i / 96), i % 24]);
    const full = (await solo.post('/api/kit/wall', { pixels: wall })).json;
    // Everything except the few squares that already had that color.
    assert.ok(full.placed.length > 5500, `placed ${full.placed.length}`);
    assert.equal(full.bank.endless, true);
    // And again right away, with nothing spent.
    const again = (await solo.post('/api/kit/wall', { pixels: wall.map(([x, y, c]) => [x, y, (c + 1) % 24]) })).json;
    assert.equal(again.placed.length, 96 * 60);
    assert.equal((await solo.get('/api/kit/wall')).json.bank.endless, true);
    assert.equal((await ana.get('/api/kit/wall')).json.bank.endless, undefined);
    assert.equal((await ana.post('/api/kit/wall', { pixels: wall, endless: true })).json.placed.length <= toolkit.WALL_BANK, true);
});

test('this or that: one vote a day, the split stays hidden until you pick, streaks and history', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    assert.equal((await ana.get('/api/parlor')).json.voted, false);
    const before = state.accounts.get('ana').xp || 0;
    const voted = (await ana.post('/api/parlor/vote', { side: 'a' })).json;
    assert.deepEqual([voted.vote, voted.counts, voted.a, voted.streak, voted.gained], ['a', [1, 0], ['Ana'], 1, parlor.VOTE_XP]);
    assert.equal(state.accounts.get('ana').xp - before, parlor.VOTE_XP);
    assert.equal((await ana.post('/api/parlor/vote', { side: 'b' })).status, 409);
    const peek = (await ben.get('/api/parlor/vote')).json;
    assert.equal(peek.total, 1);
    assert.deepEqual([peek.counts, peek.a, peek.b], [undefined, undefined, undefined]);
    assert.equal((await ben.post('/api/parlor/vote', { side: 'c' })).status, 400);
    assert.deepEqual((await ben.post('/api/parlor/vote', { side: 'b' })).json.counts, [1, 1]);
    // Tomorrow: a new question, yesterday in the history, and the streak goes on.
    state.extras.plus.thisOrThat.day -= 1;
    state.accounts.get('ana').parlor.vote.day -= 1;
    state.accounts.get('ben').parlor.vote.day -= 2;
    const next = (await ana.get('/api/parlor/vote')).json;
    assert.deepEqual([next.vote, next.total, next.streak, next.past[0].counts], [null, 0, 1, [1, 1]]);
    assert.equal((await ana.post('/api/parlor/vote', { side: 'a' })).json.streak, 2);
    assert.equal((await ben.post('/api/parlor/vote', { side: 'a' })).json.streak, 1);
    // Every question comes up once before any repeats.
    const today = Math.floor(Date.now() / DAY_MS);
    assert.equal(new Set(parlor.QUESTIONS.map((_, i) => parlor.questionFor(today + i))).size, parlor.QUESTIONS.length);
});

test('minefield: same solvable board for everyone, three lives, one win a day', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    const view = (await ana.get('/api/parlor/field')).json;
    const board = state.extras.plus.minefield;
    assert.equal(board.mines.length, parlor.FIELD_MINES);
    assert.ok(parlor.solvable(new Set(board.mines), board.start));
    assert.equal((await ben.get('/api/parlor/field')).json.cells, view.cells);
    // Where the mines are never leaves the server while you're playing.
    assert.match(view.cells, /^[.0-8]{120}$/);
    assert.equal(JSON.stringify(view).includes(JSON.stringify(board.mines)), false);
    const { day } = view;
    const mines = board.mines, safe = Array.from({ length: 120 }, (_, i) => i).filter(i => !mines.includes(i));
    // Ana: one mistake, then clears it.
    const oops = (await ana.post('/api/parlor/field', { day, cells: [mines[0]] })).json;
    assert.deepEqual([oops.hit, oops.lives, oops.cells[mines[0]], oops.over], [true, 2, '*', null]);
    const xp = state.accounts.get('ana').xp || 0;
    let last;
    for (let i = 0; i < safe.length; i += 8) {
        const next = await ana.post('/api/parlor/field', { day, cells: safe.slice(i, i + 8) });
        if (next.status === 409) break;
        last = next.json;
    }
    assert.deepEqual([last.over, last.place, last.ranking[0].username, last.ranking[0].hits, last.streak], ['won', 1, 'Ana', 1, 1]);
    assert.equal(state.accounts.get('ana').xp - xp, 50);
    assert.equal((await ana.post('/api/parlor/field', { day, cells: [mines[1]] })).status, 409);
    // Ben: three mines and out, and only then sees the rest.
    let lost;
    for (const cell of mines.slice(0, 3)) lost = (await ben.post('/api/parlor/field', { day, cells: [cell] })).json;
    assert.deepEqual([lost.over, lost.lives, lost.cells.split('!').length - 1, lost.place], ['lost', 0, parlor.FIELD_MINES - 3, 0]);
    assert.equal((await ben.post('/api/parlor/field', { day: day - 1, cells: [0] })).status, 409);
    // A new day, a new board, and only winners keep a streak.
    board.day -= 1;
    state.accounts.get('ana').parlor.field.day -= 1;
    state.accounts.get('ben').parlor.field.day -= 1;
    const fresh = (await ana.get('/api/parlor/field')).json;
    assert.deepEqual([fresh.over, fresh.lives, fresh.streak, fresh.ranking.length], [null, 3, 1, 0]);
    assert.equal((await ben.get('/api/parlor/field')).json.streak, 0);
});

test('type race: shared lobby, no reading ahead, no impossible speeds, and the winner is first', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), cat = await sign(baseUrl, 'Cat');
    const { race } = (await ana.post('/api/parlor/race/join')).json;
    assert.equal(race.status, 'waiting');
    assert.equal(race.text, undefined);
    assert.deepEqual((await ben.get('/api/parlor/race')).json.open.players, ['Ana']);
    assert.equal((await ben.post('/api/parlor/race/join')).json.race.id, race.id);
    assert.equal((await cat.post('/api/parlor/race/start', { id: race.id })).status, 404);
    const inside = state.parlor.races.get(race.id);
    assert.ok((await ben.post('/api/parlor/race/start', { id: race.id })).json.race.startsIn <= 4000);
    await pause(4150);
    const running = (await ana.get('/api/parlor/race')).json.race;
    assert.equal(running.status, 'running');
    assert.ok(parlor.PASSAGES.includes(running.text));
    // A new arrival opens the next race instead of dropping into this one.
    const second = (await cat.post('/api/parlor/race/join')).json.race;
    assert.notEqual(second.id, race.id);
    await cat.post('/api/parlor/race/leave', { id: second.id });
    assert.equal(state.parlor.races.has(second.id), false);
    const finish = (who, body = {}) => who.post('/api/parlor/race/finish', { id: race.id, typed: running.text, errors: 0, ...body });
    assert.equal((await finish(ana)).status, 400, 'done the moment it started');
    // Claimed progress is held to what's humanly possible.
    await ana.post('/api/parlor/race/progress', { id: race.id, done: running.text.length });
    assert.ok(inside.players.get('ana').done < running.text.length * 0.6);
    inside.startedAt -= 20000;
    assert.equal((await finish(ana, { typed: `${running.text} ` })).status, 400);
    const first = (await finish(ana, { errors: 5 })).json.race;
    const me = first.players.find(player => player.username === 'Ana');
    assert.deepEqual([me.place, me.xp, me.record, first.status], [1, 40, true, 'running']);
    assert.ok(me.wpm > 40 && me.wpm < 90 && me.accuracy < 100);
    assert.equal((await finish(ana)).status, 409);
    const done = (await finish(ben)).json.race;
    assert.deepEqual([done.status, done.players.find(player => player.username === 'Ben').place], ['done', 2]);
    const info = (await ana.get('/api/parlor/race')).json;
    assert.deepEqual([info.race, info.races, info.wins, info.best, info.ranking.length], [null, 1, 1, me.wpm, 2]);
});

test('type race: leaving ends it for the last one out, and racing alone never counts as a win', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    await ana.get('/api/parlor/race');
    const { race } = (await ana.post('/api/parlor/race/join')).json;
    const inside = state.parlor.races.get(race.id);
    inside.startsAt = Date.now() + 300;
    await ana.post('/api/parlor/race/start', { id: race.id });
    clearTimeout(inside.timer);
    inside.status = 'running';
    inside.startedAt = Date.now() - 30000;
    // Daily limit: the last bit is paid, then nothing.
    Object.assign(state.accounts.get('ana').parlor.race, { day: Math.floor(Date.now() / DAY_MS), xp: parlor.RACE_XP_DAY - 2 });
    const done = (await ana.post('/api/parlor/race/finish', { id: race.id, typed: inside.text, errors: 0 })).json.race;
    assert.deepEqual([done.status, done.players[0].xp], ['done', 2]);
    assert.equal((await ana.get('/api/parlor/race')).json.wins, 0);
    const next = (await ben.post('/api/parlor/race/join')).json.race;
    const other = state.parlor.races.get(next.id);
    clearTimeout(other.timer);
    other.status = 'running';
    other.startedAt = Date.now();
    await ben.post('/api/parlor/race/leave', { id: next.id });
    assert.equal(other.status, 'done');
    assert.equal((await ben.get('/api/parlor/race')).json.race, null);
});

test('wheel: lands on one of the choices, spins for people, and follows the word filter', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    const send = (who, content) => who.post('/api/messages', { channel: 'general', content });
    const { message } = (await send(ana, '/wheel pizza, tacos,  Tacos , ramen')).json;
    assert.equal(message.game.type, 'wheel');
    assert.deepEqual(message.game.options, ['pizza', 'Tacos', 'ramen']);
    assert.equal(message.content, `🎡 spun the wheel: ${message.game.options[message.game.index]}`);
    assert.equal((await send(ben, '/wheel just one')).status, 400);
    assert.equal((await send(ben, '/wheel people')).status, 400);
    await send(ben, 'hello');
    await pause(320);
    const people = (await send(ben, '/wheel people')).json.message.game;
    assert.deepEqual([...people.options].sort(), ['Ana', 'Ben']);
    const many = features.runCommand(`/wheel ${Array.from({ length: 30 }, (_, i) => `n${i}`).join(',')}`);
    assert.equal(many.game.options.length, 12);
    state.extras.plus.automod = { ...state.extras.plus.automod, enabled: true, blockedWords: ['zorp'] };
    await pause(320);
    assert.notEqual((await send(ana, '/wheel zorp, tacos')).status, 201);
});

test('undo send: only yours, only for a moment, and it leaves no trace', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    state.accounts.get('ben').role = 'developer';
    const sent = async content => { await pause(320); return (await ana.post('/api/messages', { channel: 'general', content })).json.message; };
    const first = await sent('oops wrong chat');
    assert.equal((await ben.del(`/api/messages/${first.id}?channel=general&undo=1`)).status, 409);
    const undone = (await ana.del(`/api/messages/${first.id}?channel=general&undo=1`)).json.message;
    assert.deepEqual([undone.deleted, undone.unsent, undone.content], [true, true, '']);
    const seen = (await ben.get('/api/messages?channel=general&after=0&changesAfter=0')).json;
    assert.equal(JSON.stringify(seen).includes('oops wrong chat'), false);
    const second = await sent('an older one');
    state.messages.get('general').at(-1).createdAt = new Date(Date.now() - 60000).toISOString();
    assert.equal((await ana.del(`/api/messages/${second.id}?channel=general&undo=1`)).status, 409);
    // A normal delete still says so.
    const gone = (await ana.del(`/api/messages/${second.id}?channel=general`)).json.message;
    assert.deepEqual([gone.deleted, gone.unsent], [true, undefined]);
});

test('search: has, dates and everywhere, without leaking private channels', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    // Links are for accounts older than a day.
    for (const account of state.accounts.values()) account.createdAt = new Date(Date.now() - 9 * DAY_MS).toISOString();
    const say = async (who, channel, content) => { await pause(320); return (await who.post('/api/messages', { channel, content })).json.message; };
    const link = await say(ana, 'general', 'look https://example.com/a');
    const plain = await say(ana, 'general', 'look at this');
    const search = async (who, query) => { const result = await who.get(`/api/search?${query}`); return result.status === 200 ? result.json.messages.map(item => item.id) : result.status; };
    assert.deepEqual(await search(ben, 'q=look'), [plain.id, link.id]);
    assert.deepEqual(await search(ben, 'q=look&has=link'), [link.id]);
    assert.deepEqual(await search(ben, 'has=link&channel=general'), [link.id]);
    assert.equal(await search(ben, 'has=toString'), 400);
    assert.equal(await search(ben, 'channel=general'), 400);
    state.messages.get('general').find(item => item.id === link.id).createdAt = new Date(Date.now() - 3 * DAY_MS).toISOString();
    assert.deepEqual(await search(ben, `q=look&since=${Date.now() - DAY_MS}`), [plain.id]);
    assert.deepEqual(await search(ben, `until=${Date.now() - DAY_MS}&channel=general`), [link.id]);
    const made = await ana.post('/api/channels', { name: 'secret-club' });
    const id = made.json.channel?.id;
    assert.ok(id, JSON.stringify(made.json));
    const hidden = await say(ana, id, 'look, a secret https://example.com/b');
    assert.ok((await search(ana, 'has=link')).includes(hidden.id));
    assert.equal((await search(ben, 'has=link')).includes(hidden.id), false);
});

test('quick games: scores survive a restart', async t => {
    const first = await startServer(t);
    const ana = await sign(first.baseUrl, 'Ana');
    await ana.post('/api/parlor/vote', { side: 'b' });
    const field = (await ana.get('/api/parlor/field')).json;
    const mine = first.state.extras.plus.minefield.mines[0];
    await ana.post('/api/parlor/field', { day: field.day, cells: [mine] });
    await runScheduledWork(first.state);
    await first.close();
    const second = await startServer(t, first.directory);
    const back = await sign(second.baseUrl, 'Ana', 'login');
    assert.deepEqual((await back.get('/api/parlor/vote')).json.b, ['Ana']);
    const again = (await back.get('/api/parlor/field')).json;
    assert.deepEqual([again.lives, again.cells[mine]], [2, '*']);
});
