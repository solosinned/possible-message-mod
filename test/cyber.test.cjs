const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const cyber = require('../orbit-cyber.js');

const PASSWORD = 'safe-password-123';

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-cyber-'));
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
        return { status: response.status, json };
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

test('street cred ranks climb with the thresholds', () => {
    assert.equal(cyber.credRank({ cred: 0 }).name, 'Nobody');
    assert.equal(cyber.credRank({ cred: 300 }).name, 'Runner');
    assert.equal(cyber.credRank({ cred: 99999 }).name, 'Legend of Night City');
    assert.equal(cyber.credRank({ cred: 0 }).next.at, 60);
});

test('breach: the generated path solves and pays once a day; a wrong path fails', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');

    const puzzle = cyber.buildBreach(account, cyber.breachDayKey(Date.now()));
    // A wrong path (reversed) is rejected and doesn't pay.
    let res = await mia.post('/api/cyber/breach', { cells: [...puzzle.path].reverse() });
    assert.equal(res.status, 400, 'wrong path rejected');
    assert.equal(cyber.eddies(account), 0, 'no reward for a failed breach');

    // The valid path solves and pays eddies + cred.
    res = await mia.post('/api/cyber/breach', { cells: puzzle.path });
    assert.equal(res.status, 200, 'valid path solves');
    assert.ok(cyber.eddies(account) > 0, 'eddies paid');
    assert.ok(cyber.cred(account) > 0, 'cred paid');

    // Only once a day.
    res = await mia.post('/api/cyber/breach', { cells: puzzle.path });
    assert.equal(res.status, 409, 'second solve blocked');
});

test('fixer gigs: dev posts, member works, dev pays out eddies + cred', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned'); // developer / fixer by name
    const mia = await join(baseUrl, 'Mia');
    const worker = state.accounts.get('mia');

    // Members can't post gigs.
    assert.equal((await mia.post('/api/cyber/gig', { title: 'hack it', reward: 100 })).status, 403);

    // The fixer posts a gig.
    let res = await dev.post('/api/cyber/gig', { title: 'Scout the mall', desc: 'eyes on', reward: 120, cred: 15 });
    assert.equal(res.status, 200);
    const gig = res.json.gigs[0];
    assert.equal(gig.title, 'Scout the mall');

    // Mia claims and turns it in.
    assert.equal((await mia.post('/api/cyber/gig/claim', { id: gig.id })).status, 200);
    assert.equal((await mia.post('/api/cyber/gig/submit', { id: gig.id })).status, 200);

    // A member can't settle it; the fixer approves and pays.
    assert.equal((await mia.post('/api/cyber/gig/resolve', { id: gig.id, action: 'approve' })).status, 403);
    res = await dev.post('/api/cyber/gig/resolve', { id: gig.id, action: 'approve' });
    assert.equal(res.status, 200);
    assert.equal(res.json.gigs.length, 0, 'paid gig leaves the board');
    assert.equal(cyber.eddies(worker), 120, 'eddies paid');
    assert.equal(cyber.cred(worker), 15, 'cred paid');
});

test('roulette solo vs the House: ante is charged, a winner takes the pot', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');
    account.xp = 100000;

    const created = await mia.post('/api/cyber/roulette/create', { ante: 50 });
    assert.equal(created.status, 200);
    const id = created.json.table.id;

    const started = await mia.post('/api/cyber/roulette/start', { id });
    assert.equal(started.status, 200);
    assert.equal(account.spentXp, 50, 'ante charged');
    assert.equal(started.json.table.houseGame, true, 'solo faces the House');
    assert.equal(started.json.table.pot, 100, 'House matched the ante');

    let table = started.json.table;
    let guard = 0;
    while (table.status === 'playing' && guard++ < 20) {
        const res = await mia.post('/api/cyber/roulette/pull', { id });
        assert.equal(res.status, 200, 'pull ok');
        table = res.json.table;
    }
    assert.equal(table.status, 'over', 'game finishes');
    if (table.winner === 'Mia') {
        assert.equal(account.xp - account.spentXp, 100000 - 50 + 100, 'winner can spend the pot');
        assert.equal(account.xp, 100000, 'but their level XP stays put');
        assert.equal(cyber.eddies(account), 30, 'winner eddie bonus');
    } else {
        assert.equal(table.winner, 'The House', 'otherwise the House wins');
    }
});

test('roulette multiplayer: last one standing takes the whole pot', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');
    const bob = await join(baseUrl, 'Bob');
    const miaAcct = state.accounts.get('mia');
    const bobAcct = state.accounts.get('bob');
    miaAcct.xp = 100000; bobAcct.xp = 100000;
    const clients = { Mia: mia, Bob: bob };

    const created = await mia.post('/api/cyber/roulette/create', { ante: 50 });
    const id = created.json.table.id;
    assert.equal((await bob.post('/api/cyber/roulette/join', { id })).status, 200);
    const started = await mia.post('/api/cyber/roulette/start', { id });
    assert.equal(started.status, 200);
    assert.equal(started.json.table.pot, 100, 'two antes in the pot');
    assert.equal(miaAcct.spentXp, 50);
    assert.equal(bobAcct.spentXp, 50);

    let table = started.json.table;
    let guard = 0;
    while (table.status === 'playing' && guard++ < 40) {
        const turn = table.turn;
        const res = await clients[turn].post('/api/cyber/roulette/pull', { id });
        assert.equal(res.status, 200, `pull by ${turn}`);
        table = res.json.table;
    }
    assert.equal(table.status, 'over');
    assert.ok(table.winner === 'Mia' || table.winner === 'Bob', 'a human wins');
    const winner = table.winner === 'Mia' ? miaAcct : bobAcct;
    assert.equal(winner.xp - winner.spentXp, 100050, 'winner can spend the 100 XP pot');
    assert.equal(winner.xp, 100000, 'swapping antes never raises a level');
    assert.ok(!winner.weeklyXp, 'or the weekly board');
    assert.equal(cyber.eddies(winner), 30, 'winner got the eddie bonus');
});

test('you cannot pull when it is not your turn', async t => {
    const { baseUrl, state } = await startServer(t);
    const mia = await join(baseUrl, 'Mia');
    const bob = await join(baseUrl, 'Bob');
    state.accounts.get('mia').xp = 100000;
    state.accounts.get('bob').xp = 100000;
    const created = await mia.post('/api/cyber/roulette/create', { ante: 50 });
    const id = created.json.table.id;
    await bob.post('/api/cyber/roulette/join', { id });
    const started = await mia.post('/api/cyber/roulette/start', { id });
    const offTurn = started.json.table.turn === 'Mia' ? bob : mia;
    assert.equal((await offTurn.post('/api/cyber/roulette/pull', { id })).status, 409, 'off-turn pull blocked');
});

test('developers can give and take eddies; members cannot', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const mia = await join(baseUrl, 'Mia');
    state.accounts.get('devon').role = 'developer';

    const give = await dev.post('/api/cyber/grant', { username: 'Mia', amount: 500 });
    assert.equal(give.status, 200);
    assert.equal(give.json.eddies, 500);
    assert.equal(cyber.eddies(state.accounts.get('mia')), 500);

    const take = await dev.post('/api/cyber/grant', { username: 'Mia', amount: -200 });
    assert.equal(take.status, 200);
    assert.equal(cyber.eddies(state.accounts.get('mia')), 300);

    // A regular member can't hand out eddies.
    assert.equal((await mia.post('/api/cyber/grant', { username: 'Devon', amount: 100 })).status, 403);
    // Unknown target and zero amount are rejected.
    assert.equal((await dev.post('/api/cyber/grant', { username: 'Ghost', amount: 100 })).status, 404);
    assert.equal((await dev.post('/api/cyber/grant', { username: 'Mia', amount: 0 })).status, 400);
    // Taking more than they hold floors at zero, never negative.
    await dev.post('/api/cyber/grant', { username: 'Mia', amount: -100000 });
    assert.equal(cyber.eddies(state.accounts.get('mia')), 0);
});
