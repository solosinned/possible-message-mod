const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer, runScheduledWork } = require('../bot.js');
const playroom = require('../orbit-playroom.js');
const tables = require('../orbit-tables.js');
const toolkit = require('../orbit-toolkit.js');
const plus = require('../orbit-plus.js');
const cyber = require('../orbit-cyber.js');
const hints = require('../orbit-hints.js');

const PASSWORD = 'safe-password-123';

async function startServer(t, directory = null) {
    if (!directory) {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-playroom-'));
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
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
}

test('dock: casting uses bait, timing matters, and the catch goes in the log', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    const me = state.accounts.get('ana');
    const start = (await ana.get('/api/play/dock')).json;
    assert.equal(start.bait.left, playroom.BAIT_MAX);
    assert.equal(start.fish.length, playroom.FISH.length);
    // A fish you haven't caught keeps its name to itself.
    assert.equal(start.fish[0].name, undefined);

    const land = async move => {
        const { cast } = (await ana.post('/api/play/dock/cast', { hour: 12 })).json;
        const open = state.playroom.casts.get('ana');
        const shift = move(open);
        open.biteAt += shift; open.until += shift;
        return (await ana.post('/api/play/dock/reel', { id: cast.id })).json;
    };
    const now = () => Date.now();
    assert.equal((await land(() => 0)).missed, 'early');
    assert.equal((await land(open => now() - open.until - 50)).missed, 'late');
    const hit = await land(open => now() - open.biteAt - 200);
    assert.ok(hit.caught.name);
    assert.equal(hit.caught.fresh, true);
    assert.equal(hit.caught.record, true);
    assert.equal(hit.caught.xp, 25);
    assert.equal(hit.bait.left, playroom.BAIT_MAX - 3);
    const logged = hit.fish.find(fish => fish.id === hit.caught.id);
    assert.deepEqual([logged.caught, logged.held, logged.best, logged.record.username], [1, 1, hit.caught.cm, 'Ana']);
    // One line at a time, and only your own cast counts.
    await ana.post('/api/play/dock/cast', {});
    assert.equal((await ana.post('/api/play/dock/cast', {})).status, 409);
    assert.equal((await ana.post('/api/play/dock/reel', { id: 'nope' })).status, 409);

    // Bait runs out, then comes back over time.
    state.playroom.casts.clear();
    me.dock.bait = 0; me.dock.baitAt = now();
    assert.equal((await ana.post('/api/play/dock/cast', {})).status, 429);
    me.dock.baitAt = now() - playroom.BAIT_MS * 2 - 1000;
    assert.equal((await ana.get('/api/play/dock')).json.bait.left, 2);

    // Selling pays the listed price once.
    me.dock.bag = { mudskip: 3, cometkoi: 1 };
    const before = cyber.eddies(me);
    assert.equal((await ana.post('/api/play/dock/sell', { id: 'mudskip' })).json.sold.total, 4);
    assert.equal((await ana.post('/api/play/dock/sell', { id: 'all' })).json.sold.total, 68);
    assert.equal(cyber.eddies(me), before + 72);
    assert.equal((await ana.post('/api/play/dock/sell', { id: 'all' })).status, 400);
    assert.equal((await ana.post('/api/play/dock/sell', { id: '__proto__' })).status, 400);
});

test('dock: day and night fish, sizes, and odds', () => {
    const counts = {};
    for (let i = 0; i < 6000; i++) {
        const day = playroom.rollFish(12), night = playroom.rollFish(23);
        assert.notEqual(day.when, 'night');
        assert.notEqual(night.when, 'day');
        counts[day.rarity] = (counts[day.rarity] || 0) + 1;
        const cm = playroom.rollSize(day);
        assert.ok(cm >= day.min && cm <= day.max);
    }
    assert.ok(counts.common > 3300 && counts.common < 3900, `common ${counts.common}`);
    assert.ok((counts.legendary || 0) < 90);
});

test('pet: adopt, feed, hats by level, and one pat a day from others', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    const me = state.accounts.get('ana');
    assert.equal((await ana.post('/api/play/dock/feed', { id: 'mudskip' })).status, 409);
    assert.equal((await ana.post('/api/play/dock/adopt', { name: 'x', kind: 'blip' })).status, 400);
    assert.equal((await ana.post('/api/play/dock/adopt', { name: 'Mochi', kind: 'dragon' })).status, 400);
    const adopted = (await ana.post('/api/play/dock/adopt', { name: 'Mochi', kind: 'ember', tint: 'mint' })).json.pet;
    assert.deepEqual([adopted.name, adopted.level, adopted.tint], ['Mochi', 1, 'mint']);
    assert.equal((await ana.post('/api/play/dock/adopt', { name: 'Two', kind: 'blip' })).status, 409);

    (await ana.get('/api/play/dock'));
    me.dock.bag = { mudskip: 2, cometkoi: 1 };
    me.dock.pet.full = 10; me.dock.pet.fedAt = Date.now();
    const fed = (await ana.post('/api/play/dock/feed', { id: 'cometkoi' })).json;
    assert.equal(fed.pet.full, 70);
    assert.equal(fed.levelUp, true);
    assert.equal((await ana.post('/api/play/dock/feed', { id: 'cometkoi' })).status, 400);
    me.dock.pet.full = 100;
    assert.equal((await ana.post('/api/play/dock/feed', { id: 'mudskip' })).status, 409);
    // Two days without food and it's asleep, but never gone.
    me.dock.pet.fedAt = Date.now() - 5 * 86400000;
    assert.equal((await ana.get('/api/play/dock')).json.pet.mood, 'sleepy');

    assert.equal((await ana.post('/api/play/dock/style', { hat: 'crown' })).status, 403);
    me.dock.pet.xp = 12 * 14 ** 2;
    assert.equal((await ana.post('/api/play/dock/style', { hat: 'crown', name: 'Sir Mochi' })).json.pet.hat, 'crown');
    // Level 15 carries three more bait.
    assert.equal((await ana.get('/api/play/dock')).json.bait.max, playroom.BAIT_MAX + 3);

    me.eddies = 100;
    assert.equal((await ana.post('/api/play/dock/swap', { kind: 'owlet' })).status, 400);
    me.eddies = 300;
    assert.equal((await ana.post('/api/play/dock/swap', { kind: 'owlet' })).json.eddies, 50);

    assert.equal((await ben.get('/api/play/pet?user=ana')).json.pet.name, 'Sir Mochi');
    assert.equal((await ben.get('/api/play/pet?user=ben')).json.pet, null);
    assert.equal((await ben.post('/api/play/pet/pat', { username: 'Ana' })).json.pet.pats, 1);
    assert.equal((await ben.post('/api/play/pet/pat', { username: 'Ana' })).status, 409);
    assert.equal((await ana.post('/api/play/pet/pat', { username: 'Ana' })).status, 400);
});

test('sketchy: only the artist sees the word, guesses score, and the game ends with a winner', async t => {
    const { baseUrl, state } = await startServer(t);
    const people = { Ana: await sign(baseUrl, 'Ana'), Ben: await sign(baseUrl, 'Ben'), Cat: await sign(baseUrl, 'Cat') };
    const { Ana: ana, Ben: ben, Cat: cat } = people;
    const made = (await ana.post('/api/play/sketch/create', { rounds: 1 })).json.room;
    assert.equal(made.phase, 'lobby');
    assert.equal((await ana.post('/api/play/sketch/start')).status, 409);
    assert.equal((await ben.get('/api/play/sketch')).json.rooms[0].host, 'Ana');
    await ben.post('/api/play/sketch/join', { room: made.id });
    await cat.post('/api/play/sketch/join', { room: made.id });
    assert.equal((await ben.post('/api/play/sketch/start')).status, 403);
    assert.equal((await ana.post('/api/play/sketch/start')).json.room.phase, 'pick');

    const room = playroom.roomOf(state, 'ana');
    t.after(() => { clearTimeout(room.timer); room.timers.forEach(clearTimeout); });
    const nameOf = uid => state.accounts.get(uid).username;
    const artist = people[nameOf(room.drawer)];
    const guessers = Object.entries(people).filter(([name]) => name.toLowerCase() !== room.drawer).map(([, person]) => person);
    assert.equal((await guessers[0].get('/api/play/sketch')).json.room.choices, null);
    assert.equal((await guessers[0].post('/api/play/sketch/pick', { word: room.choices[0] })).status, 409);
    assert.equal((await artist.post('/api/play/sketch/pick', { word: 'nonsense' })).status, 400);
    room.choices[0] = 'rocket';
    assert.equal((await artist.post('/api/play/sketch/pick', { word: 'rocket' })).json.room.word, 'rocket');
    const seen = (await guessers[0].get('/api/play/sketch')).json.room;
    assert.equal(seen.word, '______');
    assert.ok(!JSON.stringify(seen).includes('rocket'));

    // Drawing: the artist only, with sane numbers.
    const stroke = { s: 1, color: 2, size: 6, pts: [10, 10, 60, 60] };
    assert.equal((await guessers[0].post('/api/play/sketch/draw', stroke)).status, 409);
    assert.equal((await artist.post('/api/play/sketch/draw', stroke)).status, 200);
    assert.equal((await artist.post('/api/play/sketch/draw', { ...stroke, pts: [10, 9999] })).status, 400);
    assert.equal((await artist.post('/api/play/sketch/draw', { ...stroke, color: 99 })).status, 400);
    await artist.post('/api/play/sketch/draw', { ...stroke, s: 2 });
    await artist.post('/api/play/sketch/draw', { op: 'undo' });
    assert.deepEqual((await guessers[1].get('/api/play/sketch')).json.strokes, [stroke]);

    assert.equal((await guessers[0].post('/api/play/sketch/guess', { text: 'rockat' })).json.close, true);
    assert.equal((await artist.post('/api/play/sketch/guess', { text: 'its a rocket' })).status, 400);
    const right = (await guessers[0].post('/api/play/sketch/guess', { text: ' ROCKET! ' })).json;
    assert.ok(right.got && right.gained >= 95);
    assert.equal((await guessers[0].post('/api/play/sketch/guess', { text: 'rocket' })).status, 400);
    await guessers[1].post('/api/play/sketch/guess', { text: 'rocket' });
    assert.equal(room.phase, 'reveal');
    assert.equal(room.players.get(room.drawer).score, 50);

    // Leaving mid-game: two are enough to keep going, one isn't.
    await cat.post('/api/play/sketch/leave');
    assert.equal(playroom.roomOf(state, 'ana'), room);
    const xpBefore = state.accounts.get('ana').xp;
    await ben.post('/api/play/sketch/leave');
    assert.equal(room.phase, 'over');
    assert.equal(state.accounts.get('ana').xp, xpBefore);
    await ana.post('/api/play/sketch/leave');
    assert.equal(state.playroom.rooms.size, 0);
});

test('sketchy: a full game pays XP a limited number of times, and staff can close rooms', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), mod = await sign(baseUrl, 'Mod');
    state.accounts.get('mod').role = 'moderator';
    const made = (await ana.post('/api/play/sketch/create', { rounds: 1 })).json.room;
    await ben.post('/api/play/sketch/join', { room: made.id });
    await ana.post('/api/play/sketch/start');
    const room = playroom.roomOf(state, 'ana');
    t.after(() => { clearTimeout(room.timer); room.timers.forEach(clearTimeout); });
    const people = { ana, ben };
    const xp = { ana: state.accounts.get('ana').xp, ben: state.accounts.get('ben').xp };
    for (let turn = 0; turn < 2; turn++) {
        const drawer = room.drawer, other = drawer === 'ana' ? 'ben' : 'ana';
        await people[drawer].post('/api/play/sketch/pick', { word: room.choices[0] });
        await people[other].post('/api/play/sketch/guess', { text: room.word });
        assert.equal(room.phase, 'reveal');
        // Skip the six second pause between turns.
        room.timer._onTimeout(); clearTimeout(room.timer);
    }
    assert.equal(room.phase, 'over');
    const gains = ['ana', 'ben'].map(uid => state.accounts.get(uid).xp - xp[uid]);
    assert.ok(gains.every(gain => gain === 40 || gain === 15) && gains.includes(40), JSON.stringify(gains));
    assert.equal((await ana.post('/api/play/sketch/start')).json.room.phase, 'pick');
    assert.equal((await ben.post('/api/play/sketch/close', { room: made.id })).status, 403);
    assert.equal((await mod.post('/api/play/sketch/close', { room: made.id })).status, 200);
    assert.equal(playroom.roomOf(state, 'ana'), null);
    state.accounts.get('ben').muted = true;
    assert.equal((await ben.post('/api/play/sketch/create')).status, 403);
});

test('sketchy: near misses', () => {
    for (const [guess, word, expected] of [['rockt', 'rocket', true], ['rockett', 'rocket', true], ['rokcet', 'rocket', true], ['rackets', 'rocket', false], ['cot', 'cat', false], ['rocket', 'rocket', false], ['ocket', 'rocket', true]]) {
        assert.equal(playroom.almost(guess, word), expected, guess);
    }
    assert.equal(new Set(playroom.DRAWABLE).size, playroom.DRAWABLE.length);
});

test('chess: move generation matches the published counts', () => {
    const perft = (position, depth) => {
        const moves = tables.chessMoves(position);
        return depth === 1 ? moves.length : moves.reduce((sum, move) => sum + perft(tables.applyChess(position, move), depth - 1), 0);
    };
    const fen = text => {
        const [board, side, castle, ep] = text.split(' ');
        return { board: board.replaceAll('/', '').replace(/\d/g, digit => '.'.repeat(digit)), white: side === 'w', castle: castle === '-' ? '' : castle, ep: ep === '-' ? -1 : tables.squareIndex(ep), half: 0, seen: [] };
    };
    assert.equal(perft(tables.newChess(), 3), 8902);
    assert.equal(perft(fen('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -'), 2), 2039);
    assert.equal(perft(fen('8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -'), 3), 2812);
    assert.equal(perft(fen('rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ -'), 2), 1486);
    // Ways a game ends without a winner.
    assert.equal(tables.chessEnd(fen('7k/5Q2/6K1/8/8/8/8/8 b - -')).reason, 'stalemate');
    assert.match(tables.chessEnd(fen('7k/8/6K1/8/8/8/8/6N1 w - -')).reason, /not enough/);
});

test('hints: the engine follows the same rules and finds forced mates', () => {
    const fen = text => {
        const [rows, turn, castle, ep] = text.split(' ');
        return { board: rows.replace(/\//g, '').replace(/\d/g, count => '.'.repeat(Number(count))), white: turn === 'w', castle: castle === '-' ? '' : castle, ep: ep === '-' ? -1 : tables.squareIndex(ep), half: 0, seen: [] };
    };
    const engine = hints.createEngine(16);
    assert.equal(engine.count(tables.newChess(), 4), 197281);
    assert.equal(engine.count(fen('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -'), 3), 97862);
    assert.equal(engine.count(fen('8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -'), 4), 43238);
    assert.equal(engine.count(fen('r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq -'), 3), 9467);
    assert.equal(engine.count(fen('rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ -'), 3), 62379);

    // Limited by depth, not time, so a busy machine gets the same answers.
    const best = (text, maxDepth = 6) => engine.think(fen(text), { ms: 60000, maxDepth }).moves[0];
    assert.deepEqual(best('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - -'), { move: 'a1a8', score: null, mate: 1 });
    assert.deepEqual(best('r2qkb1r/pp2nppp/3p4/2pNN1B1/2BnP3/3P4/PPP2PPP/R2bK2R w KQkq -'), { move: 'd5f6', score: null, mate: 2 });
    assert.deepEqual(best('1k1r4/pp1b1R2/3q2pp/4p3/2B5/4Q3/PPP2B2/2K5 b - -'), { move: 'd6d1', score: null, mate: 3 });
    assert.equal(best('8/P6k/8/8/8/8/8/K7 w - -', 5).move, 'a7a8q');
    assert.equal(engine.think(fen('7k/5Q2/8/8/8/8/8/K7 b - -'), { ms: 1000 }).moves.length, 0);
});

test('hints: only one account can ask for the best moves', async t => {
    const { baseUrl, state } = await startServer(t);
    const [me, ben, other] = [await sign(baseUrl, 'solosinned'), await sign(baseUrl, 'Ben'), await sign(baseUrl, 'Dev')];
    state.accounts.get('dev').role = 'developer';
    const { game } = (await me.post('/api/play/tables/challenge', { username: 'Ben', game: 'chess', stake: 0, first: 'me' })).json;
    const at = `/api/play/tables/${game.id}`;
    assert.equal((await me.get(`${at}/hint`)).status, 409);
    await ben.post(`${at}/accept`);

    const mine = (await me.get(at)).json.game;
    assert.equal(mine.hints, true);
    assert.equal((await ben.get(at)).json.game.hints, undefined);
    assert.equal((await other.get(at)).json.game.hints, undefined);
    // To anyone else it looks exactly like an address that doesn't exist.
    const missing = await ben.get('/api/play/nothing-here');
    assert.deepEqual(await ben.get(`${at}/hint`), missing);
    assert.deepEqual(await other.get(`${at}/hint`), missing);

    const [first, again] = await Promise.all([me.get(`${at}/hint`), me.get(`${at}/hint`)]);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, again.json);
    assert.equal(first.json.moves.length, 3);
    for (const item of first.json.moves) {
        assert.ok(mine.legal.includes(item.move));
        assert.match(item.text, /^[a-hNBRQKO]/);
    }
    assert.equal((await me.post(`${at}/move`, { move: first.json.moves[0].move })).status, 200);
    assert.equal((await me.get(`${at}/hint`)).status, 409);
    // Nothing about it is saved with the game or shown in it.
    assert.doesNotMatch(JSON.stringify(tables.tablesStore(state).games), /hint/i);
    assert.equal((await me.get('/api/play/tables/ffffffffffff/hint')).status, 404);
    const four = (await me.post('/api/play/tables/challenge', { cpu: true, game: 'four' })).json.game;
    assert.equal(four.hints, undefined);
    assert.equal((await me.get(`/api/play/tables/${four.id}/hint`)).status, 404);
});

test('tables: a chess game with a stake, start to checkmate', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben'), cat = await sign(baseUrl, 'Cat');
    state.accounts.get('ana').eddies = 500;
    state.accounts.get('ben').eddies = 100;
    assert.equal((await ana.post('/api/play/tables/challenge', { username: 'Ben', game: 'chess', stake: 9999 })).status, 400);
    assert.equal((await ana.post('/api/play/tables/challenge', { username: 'Ana', game: 'chess' })).status, 400);
    assert.equal((await ana.post('/api/play/tables/challenge', { username: 'Ben', game: '__proto__' })).status, 400);
    const { game } = (await ana.post('/api/play/tables/challenge', { username: 'Ben', game: 'chess', stake: 200, first: 'me' })).json;
    assert.equal((await ana.post('/api/play/tables/challenge', { username: 'Ben', game: 'chess' })).status, 409);
    const url = `/api/play/tables/${game.id}`;
    assert.equal((await ben.get('/api/play')).json.tables.invites, 1);
    assert.equal((await ana.post(`${url}/accept`)).status, 400);
    assert.equal((await cat.get(url)).status, 404);
    // Both need to cover the stake, and nothing is taken until both can.
    assert.equal((await ben.post(`${url}/accept`)).status, 400);
    assert.equal(state.accounts.get('ana').eddies, 500);
    state.accounts.get('ben').eddies = 250;
    assert.equal((await ben.post(`${url}/accept`)).json.game.status, 'on');
    assert.deepEqual([state.accounts.get('ana').eddies, state.accounts.get('ben').eddies], [300, 50]);
    assert.equal((await ben.post(`${url}/move`, { move: 'e7e5' })).status, 409);
    assert.equal((await ana.post(`${url}/move`, { move: 'e2e5' })).status, 400);
    assert.equal((await cat.post(`${url}/move`, { move: 'e2e4' })).status, 403);
    const xp = state.accounts.get('ana').xp;
    let last;
    for (const [who, move] of [[ana, 'e2e4'], [ben, 'e7e5'], [ana, 'd1h5'], [ben, 'b8c6'], [ana, 'f1c4'], [ben, 'h7h6'], [ana, 'a2a3'], [ben, 'g8f6'], [ana, 'h5f7']]) {
        last = await who.post(`${url}/move`, { move });
        assert.equal(last.status, 200, `${move}: ${JSON.stringify(last.json)}`);
    }
    assert.deepEqual([last.json.game.status, last.json.game.winner, last.json.game.reason], ['over', 0, 'checkmate']);
    assert.deepEqual(last.json.game.moves, ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'h6', 'a3', 'Nf6', 'Qxf7#']);
    assert.deepEqual([state.accounts.get('ana').eddies, state.accounts.get('ben').eddies], [700, 50]);
    assert.equal(state.accounts.get('ana').xp, xp + tables.WIN_XP);
    assert.equal((await ben.post(`${url}/resign`)).status, 409);
    const lobby = (await ana.get('/api/play/tables')).json;
    assert.deepEqual(lobby.stats.chess, { w: 1, l: 0, d: 0 });
    assert.equal(lobby.best.chess[0].username, 'Ana');
});

test('tables: four in a row, draws, timeouts, practice and blocked invites', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    for (const uid of ['ana', 'ben']) state.accounts.get(uid).eddies = 1000;
    const start = async (options = {}) => {
        const { game } = (await ana.post('/api/play/tables/challenge', { username: 'Ben', game: 'four', first: 'me', ...options })).json;
        await ben.post(`/api/play/tables/${game.id}/accept`);
        return `/api/play/tables/${game.id}`;
    };
    let url = await start();
    let last;
    for (const [who, move] of [[ana, 0], [ben, 1], [ana, 0], [ben, 1], [ana, 0], [ben, 1], [ana, 0]]) last = await who.post(`${url}/move`, { move });
    assert.deepEqual([last.json.game.winner, last.json.game.line.length], [0, 4]);
    // Seven quick moves is under the minimum for XP, so there's nothing to farm.
    assert.equal(last.json.game.xp, 0);

    // A draw needs both people, and gives the stake back.
    url = await start({ stake: 100 });
    await ana.post(`${url}/move`, { move: 3 });
    await ben.post(`${url}/move`, { move: 3 });
    assert.equal((await ana.post(`${url}/draw`)).json.game.offer, 'mine');
    assert.equal((await ana.post(`${url}/draw`)).json.game.status, 'on');
    assert.equal((await ben.post(`${url}/draw`)).json.game.reason, 'agreement');
    assert.deepEqual(['ana', 'ben'].map(uid => state.accounts.get(uid).eddies), [1000, 1000]);

    // Walking away for two days loses it.
    url = await start({ stake: 100 });
    await ana.post(`${url}/move`, { move: 3 });
    await ben.post(`${url}/move`, { move: 3 });
    tables.tablesStore(state).games.at(-1).movedAt = Date.now() - tables.TURN_MS - 1000;
    await runScheduledWork(state, Date.now());
    const timedOut = (await ben.get(url)).json.game;
    assert.deepEqual([timedOut.winner, timedOut.reason], [1, 'time ran out']);
    assert.deepEqual(['ana', 'ben'].map(uid => state.accounts.get(uid).eddies), [900, 1100]);
    await runScheduledWork(state, Date.now());
    assert.equal(state.accounts.get('ben').eddies, 1100);

    // Calling it off before it starts costs nobody anything.
    url = await start({ stake: 100 });
    assert.equal((await ana.post(`${url}/resign`)).json.game.reason, 'called off');
    assert.equal(state.accounts.get('ana').eddies, 900);

    // Practice: Orbit answers right away.
    for (const kind of ['four', 'chess']) {
        const { game } = (await ana.post('/api/play/tables/challenge', { cpu: true, game: kind, first: 'me' })).json;
        const played = (await ana.post(`/api/play/tables/${game.id}/move`, { move: kind === 'four' ? 3 : 'e2e4' })).json.game;
        assert.equal(played.moves.length, 2);
        assert.equal(played.yours, true);
        assert.equal((await ben.get(`/api/play/tables/${game.id}`)).status, 404);
    }

    // Someone who blocked you never sees the invite.
    state.accounts.get('ben').blockedUsers = ['ana'];
    const hidden = (await ana.post('/api/play/tables/challenge', { username: 'Ben', game: 'chess' })).json.game;
    assert.equal(hidden.status, 'invite');
    assert.equal((await ben.get('/api/play')).json.tables.invites, 0);
    assert.ok(!(await ben.get('/api/play/tables')).json.games.some(game => game.id === hidden.id));
    assert.equal((await ben.get(`/api/play/tables/${hidden.id}`)).status, 404);
});

test('tables: the computer takes a win and blocks a loss', () => {
    assert.equal(tables.fourCpu('...................................000.11.'.replace('.11.', '.11.'), 0), 3);
    assert.equal(tables.fourCpu('...................................000....', 1), 3);
    const mateInOne = { board: '......k......ppp........................................R.....K.', white: true, castle: '', ep: -1, half: 0, seen: [] };
    assert.equal(tables.moveCode(tables.chessCpu(mateInOne)), 'a1a8');
});

test('reactions: any single emoji works, text does not', async t => {
    const { baseUrl } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana');
    const { message } = (await ana.post('/api/messages', { channel: 'general', content: 'react to this' })).json;
    const react = emoji => ana.post(`/api/messages/${message.id}/reactions`, { channel: 'general', emoji });
    for (const emoji of ['🦊', '❤️', '👩‍🚀', '🏳️‍🌈', '👍🏽', '🇳🇿']) assert.equal((await react(emoji)).status, 200, emoji);
    for (const junk of ['lol', '🦊🦊', '', '<b>', 'a', '1', { a: 1 }]) assert.equal((await react(junk)).status, 400, String(junk));
    const last = (await react('🦊')).json.message.reactions;
    assert.equal(last.length, 5);
    for (const emoji of ['😀', '😁', '😂', '🤣', '😃', '😄', '😅', '😆', '😉', '😊', '😋', '😎', '😍', '😘', '🥰']) assert.equal((await react(emoji)).status, 200);
    assert.equal((await react('🐙')).status, 400);
    assert.equal((await react('😀')).status, 200);
});

test('alerts: words match whole words, quiet hours hold pushes, reminders still come through', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await sign(baseUrl, 'Ana'), ben = await sign(baseUrl, 'Ben');
    assert.equal(toolkit.alertWordIn(['cat', 'free fish'], 'the category is closed'), null);
    assert.equal(toolkit.alertWordIn(['cat', 'free fish'], 'My CAT!'), 'cat');
    assert.equal(toolkit.alertWordIn(['cat', 'free fish'], 'who wants free fish?'), 'free fish');
    assert.deepEqual((await ana.post('/api/kit/alerts', { words: [' Heist ', 'heist', 'raid night'] })).json.words, ['heist', 'raid night']);
    assert.equal((await ana.post('/api/kit/alerts', { words: ['x'] })).status, 400);
    assert.equal((await ana.post('/api/kit/alerts', { quiet: { from: '25:00' } })).status, 400);
    assert.equal((await ana.post('/api/kit/alerts', { quiet: { tz: 'Mars/Base' } })).status, 400);

    const pushed = [];
    state.pushSender = async (_state, _subscription, payload) => { pushed.push(payload); };
    state.accounts.get('ana').pushSubscriptions = [{ endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } }];
    const say = async content => { await new Promise(resolve => setTimeout(resolve, 350)); assert.equal((await ben.post('/api/messages', { channel: 'general', content })).status, 201); await new Promise(resolve => setTimeout(resolve, 30)); };
    await say('anyone up for a heist?');
    assert.deepEqual(pushed.map(payload => payload.title), ['“heist” in #general']);
    await say('@Ana heist time');
    assert.equal(pushed.length, 2);
    await ana.post('/api/kit/alerts', { quiet: { minutes: 60 } });
    await say('another heist');
    await say('@Ana hello?');
    assert.equal(pushed.length, 2);
    // A reminder is something you asked for, so it still arrives.
    const me = state.accounts.get('ana');
    toolkit.kitOf(me).reminders.push({ id: 'aaaaaaaaaaaa', at: 1, text: 'pizza' });
    await toolkit.tick(state, state.nexusDeps);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(pushed.at(-1).body, 'pizza');

    // The nightly window wraps past midnight, in the member's own time zone.
    const at = time => Date.parse(`2026-06-10T${time}:00Z`);
    me.kit.quiet = { on: true, from: '23:00', to: '08:00', tz: 'UTC', until: 0 };
    assert.deepEqual(['22:59', '23:00', '03:00', '07:59', '08:00'].map(time => plus.quietNow(me, at(time))), [false, true, true, true, false]);
    me.kit.quiet.tz = 'America/New_York';
    assert.deepEqual(['03:30', '12:30'].map(time => plus.quietNow(me, at(time))), [true, false]);
});

test('playroom: fish, pets and games survive a restart', async t => {
    const first = await startServer(t);
    const ana = await sign(first.baseUrl, 'Ana');
    await sign(first.baseUrl, 'Ben');
    await ana.post('/api/play/dock/adopt', { name: 'Mochi', kind: 'blip' });
    const { game } = (await ana.post('/api/play/tables/challenge', { cpu: true, game: 'chess', first: 'me' })).json;
    await ana.post(`/api/play/tables/${game.id}/move`, { move: 'e2e4' });
    await runScheduledWork(first.state, Date.now());
    await first.close();
    const second = await startServer(t, first.directory);
    const again = await sign(second.baseUrl, 'Ana', 'login');
    assert.equal((await again.get('/api/play/dock')).json.pet.name, 'Mochi');
    const saved = (await again.get(`/api/play/tables/${game.id}`)).json.game;
    assert.equal(saved.moves[0], 'e4');
    assert.equal(saved.legal.length > 10, true);
});
