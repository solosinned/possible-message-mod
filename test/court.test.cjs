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


function tap(state, names) {
    const got = Object.fromEntries(names.map(name => [name, []]));
    for (const name of names) {
        state.live.clients.set(name, new Set([{ end() {}, write: payload => {
            const [, event, data] = payload.match(/^event: (\S+)\ndata: (.*)\n/);
            got[name].push({ event, data: JSON.parse(data) });
        } }]));
    }
    return got;
}
const last = (list, event) => list.filter(item => item.event === event).at(-1)?.data;

test('judges see staff chat and the staff log but have no staff tools', async t => {
    const { baseUrl, state } = await startServer(t);
    const judy = await join(baseUrl, 'Judy');
    const alice = await join(baseUrl, 'Alice');
    const tina = await join(baseUrl, 'Tina');
    const mod = await join(baseUrl, 'Moss');
    state.accounts.get('judy').role = 'judge';
    state.accounts.get('tina').role = 'trialmod';
    state.accounts.get('moss').role = 'moderator';
    const channelsOf = async api => (await api.get('/api/channels')).json.channels.map(channel => channel.id);
    assert.ok((await channelsOf(judy)).includes('staff'), 'judges get #staff-general');
    assert.ok(!(await channelsOf(judy)).includes('staff-private'));
    assert.ok(!(await channelsOf(alice)).includes('staff'));
    aged(state, 'Judy');
    assert.equal((await say(judy, 'staff', 'order in the court')).status, 201);
    assert.equal((await judy.get('/api/staff/members')).status, 403, 'no staff panel');
    assert.equal((await judy.post('/api/staff/members/alice', { action: 'warn', reason: 'nope nope' })).status, 403);
    // Above Trial Mods: a Trial Mod can't act on a Judge.
    assert.equal((await tina.post('/api/staff/members/judy', { action: 'warn', reason: 'testing rank' })).status, 403);
    assert.equal((await mod.post('/api/staff/members/judy', { action: 'warn', reason: 'testing rank' })).status, 200);
    // The staff action log.
    const log = (await judy.get('/api/court/log')).json.items;
    assert.ok(log.some(item => item.action === 'member.warn' && item.target === 'Judy'));
    assert.equal((await alice.get('/api/court/log')).status, 403);
});

test('court: offer, hearing, join, ruling overturns a mute', async t => {
    const { baseUrl, state } = await startServer(t);
    const mod = await join(baseUrl, 'Moss');
    const judy = await join(baseUrl, 'Judy');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('moss').role = 'moderator';
    state.accounts.get('judy').role = 'judge';
    for (const name of ['Moss', 'Judy', 'Alice', 'Bobby']) aged(state, name);
    const got = tap(state, ['moss', 'judy', 'alice', 'bobby']);

    assert.equal((await mod.post('/api/staff/members/alice', { action: 'mute', minutes: 60, reason: 'spamming caps', channel: 'general' })).status, 200);
    const offer = last(got.alice, 'courtOffer');
    assert.equal(offer.defendant, 'Alice');
    assert.equal(offer.action, 'mute');
    assert.equal(offer.minutes, 60);
    assert.equal((await alice.get('/api/court')).json.offer.id, offer.id);
    assert.equal((await say(alice, 'general', 'let me talk')).status, 403, 'muted');
    assert.equal((await bob.post(`/api/court/${offer.id}/accept`)).status, 403, 'only the defendant answers');

    const accepted = await alice.post(`/api/court/${offer.id}/accept`);
    assert.equal(accepted.status, 200);
    const room = accepted.json.channel;
    assert.match(room, /^private-[a-f0-9]{12}$/);
    assert.equal(last(got.judy, 'courtCall').id, offer.id, 'judges get called');
    assert.equal(last(got.moss, 'courtCall').id, offer.id, 'staff get called');
    assert.equal(last(got.bobby, 'courtCall'), undefined, 'members don’t');
    assert.equal((await alice.post(`/api/court/${offer.id}/accept`)).status, 409);
    // Muted, but can speak at their own hearing.
    assert.equal((await say(alice, room, 'I was only excited')).status, 201);
    assert.equal((await say(alice, 'general', 'still muted here')).status, 403);
    const listed = (await alice.get('/api/channels')).json.channels.find(channel => channel.id === room);
    assert.deepEqual(listed.court, { caseId: offer.id, closed: false });
    assert.equal((await bob.get('/api/channels')).json.channels.some(channel => channel.id === room), false);
    assert.equal((await bob.post(`/api/court/${offer.id}/join`)).status, 403);

    assert.equal((await alice.post(`/api/court/${offer.id}/start`)).status, 403, 'the defendant can’t start court');
    assert.equal((await judy.post(`/api/court/${offer.id}/join`)).json.channel, room);
    assert.equal(last(got.alice, 'courtUpdate').waitingOn, 1, 'still waiting on Moss');
    assert.equal(last(got.alice, 'courtSession'), undefined);
    assert.equal((await mod.post(`/api/court/${offer.id}/join`)).status, 200);
    // Everyone who was called answered: court is in session for everyone inside.
    for (const name of ['alice', 'judy', 'moss']) assert.equal(last(got[name], 'courtSession')?.id, offer.id, `${name} sees the opening`);
    assert.equal(last(got.bobby, 'courtSession'), undefined);
    assert.equal((await say(judy, room, 'Let us hear it')).status, 201);
    assert.equal((await judy.get('/api/court')).json.cases[0].canRule, true);
    assert.equal((await mod.post(`/api/court/${offer.id}/rule`, { verdict: 'upheld' })).status, 403, 'the mod who acted can’t rule');
    assert.equal((await alice.post(`/api/court/${offer.id}/rule`, { verdict: 'overturned' })).status, 403);
    assert.equal((await judy.post(`/api/court/${offer.id}/rule`, { verdict: 'maybe' })).status, 400);

    const ruled = await judy.post(`/api/court/${offer.id}/rule`, { verdict: 'overturned', note: 'Fair enough' });
    assert.equal(ruled.status, 200);
    assert.equal(ruled.json.case.verdict, 'overturned');
    assert.equal(state.accounts.get('alice').muteUntil, null, 'mute removed');
    assert.equal(last(got.alice, 'courtVerdict').verdict, 'overturned');
    assert.equal((await say(alice, 'general', 'free')).status, 201);
    assert.equal((await say(alice, room, 'thanks')).status, 403, 'courtroom is read-only after');
    assert.equal((await judy.post(`/api/court/${offer.id}/rule`, { verdict: 'upheld' })).status, 403);
    const log = (await judy.get('/api/court/log')).json.items.map(item => item.action);
    assert.ok(log.includes('court.overturned') && log.includes('court.open') && log.includes('member.mute'));
});

test('court: declining, upheld warnings, overturned warnings, one case at a time', async t => {
    const { baseUrl, state } = await startServer(t);
    const mod = await join(baseUrl, 'Moss');
    const head = await join(baseUrl, 'Hank');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('moss').role = 'moderator';
    state.accounts.get('hank').role = 'headmod';
    tap(state, ['moss', 'hank', 'alice']);

    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'rude to people' });
    const first = (await alice.get('/api/court')).json.offer;
    assert.equal(first.action, 'warn');
    assert.equal((await alice.post(`/api/court/${first.id}/decline`)).status, 200);
    assert.equal((await alice.get('/api/court')).json.offer, null);
    // A declined case is kept so it can be contested later.
    assert.equal((await alice.get('/api/court')).json.declined.id, first.id);

    // A newer action replaces an unanswered offer.
    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'rude again' });
    const second = (await alice.get('/api/court')).json.offer;
    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'rude a third time' });
    const third = (await alice.get('/api/court')).json.offer;
    assert.notEqual(second.id, third.id);
    assert.equal((await alice.post(`/api/court/${second.id}/accept`)).status, 409, 'old offer expired');
    assert.equal(state.accounts.get('alice').warnings.length, 3);
    await alice.post(`/api/court/${third.id}/accept`);
    // While a case is open, more actions don't open another one.
    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'rude a fourth time' });
    assert.equal((await alice.get('/api/court')).json.offer, null);
    assert.equal((await alice.get('/api/court')).json.myCase.id, third.id);
    // Staff who didn't act can rule without joining a Judge.
    assert.equal((await head.post(`/api/court/${third.id}/rule`, { verdict: 'overturned' })).status, 200);
    const reasons = state.accounts.get('alice').warnings.map(warning => warning.reason);
    assert.deepEqual(reasons, ['rude to people', 'rude again', 'rude a fourth time'], 'only that warning is removed');

    // Offers run out.
    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'rude a fifth time' });
    const late = (await alice.get('/api/court')).json.offer;
    state.extras.plus.court.cases.find(item => item.id === late.id).createdAt = new Date(Date.now() - 11 * 60000).toISOString();
    assert.equal((await alice.get('/api/court')).json.offer, null);
    assert.equal((await alice.post(`/api/court/${late.id}/accept`)).status, 409);

    // The case declined at the start can still be accepted now.
    assert.equal((await alice.get('/api/court')).json.declined.id, first.id);
    assert.equal((await alice.post(`/api/court/${first.id}/accept`)).status, 200);
    assert.equal((await alice.get('/api/court')).json.myCase.id, first.id);
    assert.equal((await alice.get('/api/court')).json.declined, null, 'no longer declined once accepted');
});

test('court: passing on the call, Start now, and the one-minute fallback', async t => {
    const { baseUrl, state } = await startServer(t);
    const mod = await join(baseUrl, 'Moss');
    const judy = await join(baseUrl, 'Judy');
    const jake = await join(baseUrl, 'Jake');
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('moss').role = 'moderator';
    state.accounts.get('judy').role = 'judge';
    state.accounts.get('jake').role = 'judge';
    const got = tap(state, ['moss', 'judy', 'jake', 'alice']);

    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'spamming links' });
    let item = (await alice.get('/api/court')).json.offer;
    await alice.post(`/api/court/${item.id}/accept`);
    assert.equal((await judy.post(`/api/court/${item.id}/start`)).status, 403, 'must be in the courtroom');
    await judy.post(`/api/court/${item.id}/join`);
    await mod.post(`/api/court/${item.id}/pass`);
    assert.equal(last(got.alice, 'courtSession'), undefined, 'Jake hasn’t answered');
    assert.equal((await judy.post(`/api/court/${item.id}/start`)).json.case.inSession, true, 'Start now');
    assert.equal(last(got.alice, 'courtSession').id, item.id);
    await jake.post(`/api/court/${item.id}/join`);
    assert.equal(last(got.jake, 'courtSession').id, item.id, 'late joiners see it too');
    await judy.post(`/api/court/${item.id}/rule`, { verdict: 'upheld' });

    // Nobody else answers: it starts a minute after the first join.
    state.courtJoinWindowMs = 300;
    await mod.post('/api/staff/members/alice', { action: 'warn', reason: 'spamming again' });
    item = (await alice.get('/api/court')).json.offer;
    await alice.post(`/api/court/${item.id}/accept`);
    await judy.post(`/api/court/${item.id}/join`);
    assert.equal((await alice.get('/api/court')).json.myCase.inSession, false);
    await sleep(500);
    assert.equal((await alice.get('/api/court')).json.myCase.inSession, true);
});
