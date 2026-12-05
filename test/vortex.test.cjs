const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createChatState, createChatServer } = require('../bot.js');

const CHANNEL = 'a'.repeat(24);
const OTHER_GUILD = 'b'.repeat(24);
const VORTEX_ALICE = 'c'.repeat(24);
const VORTEX_ZED = 'd'.repeat(24);
const PASSWORD = 'safe-password-123';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let nextId = 1;
const newId = () => String(nextId++).padStart(24, 'e');

// Mirrors the SDK's normalized Message.
function vortexMessage({ id = newId(), content, author, guildId = null, attachments = [], gif = null, mentions = [], replyTo = null, system = false, kind = '', source = 'vortex' }) {
    return {
        id, channelId: CHANNEL, content,
        author: { id: author.id, username: author.username, avatar: `https://vtx.chat/img/${author.username}.png`, rank: '', color: '#ff4f8b', premium: 0 },
        color: null, system, kind, source, createdAt: new Date(), editedAt: null, replyTo,
        attachments, gif, mentions: { users: mentions, everyone: false, here: false }, raw: { guildId }
    };
}

class FakeVortex {
    constructor() {
        this.realtime = new EventEmitter();
        this.realtime.socket = new EventEmitter();
        this.realtime.close = () => {};
        this.history = [];
        this.calls = [];
        this.rulesAccepted = false;
        this.failSend = null;
    }

    asset(p) { return !p ? '' : /^https?:/.test(p) ? p : `https://vtx.chat${p}`; }

    app() {
        const fake = this;
        return {
            guild: async () => ({ guild: { name: 'Orbit', tag: 'ORB', icon: '' }, channels: [{ id: CHANNEL, name: 'global', type: 'global', slowmodeSeconds: 0, canSend: true }] }),
            connect: async () => { setImmediate(() => fake.realtime.emit('ready')); return fake.realtime; },
            messages: async () => ({ messages: fake.history, hasMore: false }),
            emotes: async () => ({ wave: { name: 'wave', src: '/e/wave.png', inPack: true } }),
            request: async (method, route) => {
                if (route.startsWith('/guild-tags')) return { guilds: { [OTHER_GUILD]: { name: 'Other Guild', tag: 'OTH', icon: '/img/oth.png' } } };
                if (route.startsWith('/guild/users')) return { users: { [VORTEX_ZED]: { username: 'zed' } } };
                if (route.startsWith('/guild-card')) return { guild: { id: OTHER_GUILD, name: 'Other Guild', tag: 'OTH', members: 10, online: 2 } };
                return {};
            }
        };
    }

    forUser(tokens) {
        const fake = this;
        const me = { id: tokens.vortexIdForTest, username: 'alice_vx' };
        return {
            normalize: message => message,
            request: async (method, route, body) => {
                fake.calls.push({ method, route, body });
                if (route === '/guild') return { channels: [{ id: CHANNEL, canSend: true, slowmodeSeconds: 5 }], rules: { accepted: fake.rulesAccepted, items: [{ id: '1', title: 'Be kind', description: 'No harassment.' }] }, standing: { muted: false } };
                if (route === '/guild/rules/accept') { fake.rulesAccepted = true; return { ok: true }; }
                if (route.endsWith('/messages') && body.content.startsWith('/')) return { command: true, ok: true, message: 'Timed out zed for 10 minutes.' };
                return {};
            },
            send: async (channelId, content, options) => {
                fake.calls.push({ method: 'send', channelId, content, options });
                if (fake.failSend) throw fake.failSend;
                const sent = vortexMessage({ content, author: me });
                // The live echo arrives before the send call returns.
                fake.realtime.emit('message', sent);
                await sleep(20);
                return sent;
            },
            edit: async (channelId, messageId, content) => { fake.calls.push({ method: 'edit', messageId, content }); return {}; },
            delete: async (channelId, messageId) => { fake.calls.push({ method: 'delete', messageId }); return true; },
            report: async (channelId, messageId, reason, note) => { fake.calls.push({ method: 'report', messageId, reason, note }); return true; }
        };
    }
}

async function startServer(t, fake, channelId = CHANNEL) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-vortex-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state,
        supabaseClients: null, vortexClient: fake, vortexBridgeChannelId: channelId
    });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    await sleep(60);
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const call = async (method, route, body) => {
        const res = await fetch(`${baseUrl}${route}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    return { get: route => call('GET', route), post: (route, body = {}) => call('POST', route, body), patch: (route, body) => call('PATCH', route, body), del: route => call('DELETE', route) };
}

function link(state, username, vortexId, scopes = ['identify', 'chat.read', 'chat.write']) {
    const account = state.accounts.get(username);
    account.vortex = { linked: true, userId: vortexId, username: `${username}_vx`, tokens: { accessToken: 'token', scopes, vortexIdForTest: vortexId } };
    state.vortexUserIdToAccount.set(vortexId, username);
}

const bridged = state => state.messages.get('vortex-global');

test('loads recent Vortex history and relays live messages, edits and deletes', async t => {
    const fake = new FakeVortex();
    fake.history = [vortexMessage({ content: 'hi from vortex :wave:', author: { id: VORTEX_ZED, username: 'zed' }, guildId: OTHER_GUILD })];
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');

    assert.equal(bridged(state).length, 1, 'history is backfilled on connect');
    const first = bridged(state)[0];
    assert.equal(first.author, 'Vortex:zed');
    assert.equal(first.vortexAuthor.username, 'zed');
    assert.equal(first.vortexGuild.tag, 'OTH', 'shared-channel messages carry the sender guild tag');
    assert.equal(first.vortexEmotes.wave, 'https://vtx.chat/e/wave.png');

    const live = vortexMessage({ content: `hey <@${VORTEX_ZED}> look`, author: { id: VORTEX_ZED, username: 'zed' }, attachments: ['https://vtx.chat/img/uploads/cat.png'], mentions: [VORTEX_ZED] });
    fake.realtime.emit('message', live);
    fake.realtime.emit('message', live);
    await sleep(60);
    assert.equal(bridged(state).length, 2, 'duplicates are ignored');
    const relayed = bridged(state)[1];
    assert.equal(relayed.content, 'hey @zed look', 'mention IDs become names');
    assert.deepEqual(relayed.vortexAttachments, ['https://vtx.chat/img/uploads/cat.png']);

    fake.realtime.emit('edit', { ...live, content: 'edited text' });
    await sleep(40);
    assert.equal(relayed.content, 'edited text');
    assert.ok(relayed.editedAt);

    fake.realtime.socket.emit('chatMessagesPurged', { channelId: CHANNEL, messageIds: [live.id] });
    await sleep(40);
    assert.equal(relayed.deleted, true, 'purged messages show as deleted');

    const listed = await alice.get('/api/messages?channel=vortex-global');
    assert.equal(listed.status, 200);
    assert.equal(listed.json.messages.length, 2);
});

test('sending needs a linked account and accepted rules, then posts once', async t => {
    const fake = new FakeVortex();
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');

    const unlinked = await alice.post('/api/messages', { channel: 'vortex-global', content: 'hello' });
    assert.equal(unlinked.status, 403);
    assert.equal(unlinked.json.code, 'VORTEX_NOT_LINKED');

    link(state, 'alice', VORTEX_ALICE);
    fake.failSend = Object.assign(new Error('rules'), { status: 403, body: { message: 'Accept the channel rules first.' } });
    await sleep(320);
    const beforeRules = await alice.post('/api/messages', { channel: 'vortex-global', content: 'hello' });
    assert.equal(beforeRules.status, 428, 'Vortex refusing for rules becomes a rules prompt');
    assert.equal(beforeRules.json.code, 'VORTEX_RULES');
    fake.failSend = null;

    const channel = await alice.get('/api/vortex/channel');
    assert.equal(channel.json.linked, true);
    assert.equal(channel.json.member.rules.accepted, false);
    assert.equal(channel.json.member.rules.items[0].title, 'Be kind');
    assert.equal(channel.json.member.slowmodeSeconds, 5);
    assert.equal(channel.json.bridge.channel.shared, true);
    assert.equal((await alice.post('/api/vortex/rules/accept')).status, 200);

    await sleep(320);
    const sent = await alice.post('/api/messages', { channel: 'vortex-global', content: 'hello vortex' });
    assert.equal(sent.status, 201);
    assert.ok(sent.json.message.vortexMessageId);
    await sleep(60);
    const mine = bridged(state).filter(message => message.content === 'hello vortex');
    assert.equal(mine.length, 1, 'the live echo of your own message is not added twice');
    assert.equal(mine[0].author, 'Alice');

    await sleep(320);
    const reply = await alice.post('/api/messages', { channel: 'vortex-global', content: 'replying', replyToId: sent.json.message.id });
    assert.equal(reply.status, 201);
    assert.deepEqual(fake.calls.filter(call => call.method === 'send').at(-1).options, { replyTo: sent.json.message.vortexMessageId });
});

test('Vortex errors become clear messages, and slash text runs Vortex commands', async t => {
    const fake = new FakeVortex();
    fake.rulesAccepted = true;
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');
    link(state, 'alice', VORTEX_ALICE);

    fake.failSend = Object.assign(new Error('slowmode'), { status: 429, body: { message: 'Slowmode: wait 5 seconds.' } });
    await sleep(320);
    const slow = await alice.post('/api/messages', { channel: 'vortex-global', content: 'too fast' });
    assert.equal(slow.status, 429);
    assert.equal(slow.json.error, 'Slowmode: wait 5 seconds.');
    assert.equal(bridged(state).length, 0, 'a failed send leaves nothing behind');
    fake.failSend = null;

    await sleep(320);
    const command = await alice.post('/api/messages', { channel: 'vortex-global', content: '/timeout @zed 10m spam' });
    assert.equal(command.status, 200);
    assert.deepEqual(command.json.vortexCommand, { ok: true, message: 'Timed out zed for 10 minutes.' });

    await sleep(320);
    const roll = await alice.post('/api/messages', { channel: 'vortex-global', content: '/roll' });
    assert.equal(roll.status, 400, 'Orbit games stay out of the bridged channel');

    const poll = await alice.post('/api/polls', { channel: 'vortex-global', question: 'Q?', options: ['A', 'B'] });
    assert.equal(poll.status, 400);
});

test('old tokens without chat scope ask the person to reconnect', async t => {
    const fake = new FakeVortex();
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');
    link(state, 'alice', VORTEX_ALICE, ['identify']);
    await sleep(320);
    const result = await alice.post('/api/messages', { channel: 'vortex-global', content: 'hello' });
    assert.equal(result.status, 403);
    assert.equal(result.json.code, 'VORTEX_RECONNECT');
});

test('edits, deletes and reports on bridged messages go to Vortex', async t => {
    const fake = new FakeVortex();
    fake.rulesAccepted = true;
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    link(state, 'alice', VORTEX_ALICE);
    link(state, 'bob', 'f'.repeat(24));

    await sleep(320);
    const sent = await alice.post('/api/messages', { channel: 'vortex-global', content: 'first version' });
    const id = sent.json.message.id;
    const vortexId = sent.json.message.vortexMessageId;

    assert.equal((await alice.patch(`/api/messages/${id}?channel=vortex-global`, { content: 'second version' })).status, 200);
    assert.deepEqual(fake.calls.find(call => call.method === 'edit'), { method: 'edit', messageId: vortexId, content: 'second version' });

    const report = await bob.post('/api/reports', { channel: 'vortex-global', messageId: id, reason: 'This is spam' });
    assert.equal(report.status, 201);
    assert.deepEqual(fake.calls.find(call => call.method === 'report'), { method: 'report', messageId: vortexId, reason: 'other', note: 'This is spam' });

    assert.equal((await alice.del(`/api/messages/${id}?channel=vortex-global`)).status, 200);
    assert.deepEqual(fake.calls.find(call => call.method === 'delete'), { method: 'delete', messageId: vortexId });
});

test('a rules status Vortex does not report is treated as unknown, not refused', async t => {
    const fake = new FakeVortex();
    const original = fake.forUser.bind(fake);
    fake.forUser = tokens => {
        const session = original(tokens);
        const request = session.request;
        session.request = async (method, route, body) => route === '/guild'
            ? { channels: [{ id: CHANNEL, canSend: true, slowmodeSeconds: 0 }], standing: {} }
            : request(method, route, body);
        return session;
    };
    const { baseUrl, state } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');
    link(state, 'alice', VORTEX_ALICE);
    const channel = await alice.get('/api/vortex/channel');
    assert.equal(channel.json.member.rules.accepted, null);
    await sleep(320);
    assert.equal((await alice.post('/api/messages', { channel: 'vortex-global', content: 'hi' })).status, 201);
});

test('guild cards are fetched through the server', async t => {
    const fake = new FakeVortex();
    const { baseUrl } = await startServer(t, fake);
    const alice = await join(baseUrl, 'Alice');
    const card = await alice.get(`/api/vortex/guild-card/${OTHER_GUILD}`);
    assert.equal(card.status, 200);
    assert.equal(card.json.guild.tag, 'OTH');
    assert.equal((await alice.get('/api/vortex/guild-card/not-an-id')).status, 405);
});

test('finds the shared channel by itself when no channel ID is set', async t => {
    const fake = new FakeVortex();
    fake.history = [vortexMessage({ content: 'hello from the shared channel', author: { id: VORTEX_ZED, username: 'zed' } })];
    const { baseUrl, state } = await startServer(t, fake, '');
    assert.equal(state.vortexBridge.channelId, CHANNEL);
    assert.equal(bridged(state).length, 1);
    const alice = await join(baseUrl, 'Alice');
    const channel = await alice.get('/api/vortex/channel');
    assert.equal(channel.json.bridge.configured, true);
    assert.equal(channel.json.bridge.channel.shared, true);
});
