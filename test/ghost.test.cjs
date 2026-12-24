'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatServer, createChatState } = require('../bot.js');

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-ghost-'));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, state, userStorePath: path.join(directory, 'users.json'), supabaseClients: null });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(directory, { recursive: true, force: true });
    });
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

async function join(baseUrl, username, state, role) {
    const registered = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: 'password123' })
    });
    assert.equal(registered.status, 201);
    const cookie = registered.headers.get('set-cookie').split(';', 1)[0];
    const call = method => async (url, body) => {
        const response = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        return { status: response.status, text, json: text ? JSON.parse(text) : null };
    };
    if (role) state.accounts.get(username.toLowerCase()).role = role;
    const status = async url => (await fetch(`${baseUrl}${url}`, { headers: { Cookie: cookie } })).status;
    return { get: call('GET'), post: call('POST'), put: call('PUT'), status };
}

const ghost = (who, name, extra = {}) => who.post(`/api/admin/accounts/${name}`, { action: 'ghost', minutes: 60, ...extra });
const SDP = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0', 'a=sendrecv', 'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:1', 'a=sendonly',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:2', ''].join('\r\n');

test('ghosting is secret: no announcement, no court, and only the person who did it can tell', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const owner = await join(baseUrl, 'Olive', state, 'owner');
    const headmod = await join(baseUrl, 'Hedda', state, 'headmod');
    // Even someone on staff can't find out about their own ghost.
    const gary = await join(baseUrl, 'Gary', state, 'trialmod');
    const ben = await join(baseUrl, 'Ben');

    const done = await ghost(dev, 'Gary', { reason: 'Trolling' });
    assert.equal(done.status, 200);
    assert.equal(done.json.account.ghosted, true);
    assert.equal(done.json.message, undefined);
    assert.equal((await ghost(dev, 'Ben', { minutes: 0 })).status, 400);

    // Nothing in any channel, and no court case offered to them.
    assert.ok(![...state.messages.values()].flat().some(message => /ghost/i.test(message.content)));
    const court = await gary.get('/api/court');
    assert.ok(!/ghost|trolling/i.test(court.text), court.text.slice(0, 200));

    // Other staff see an ordinary member, and the logs leave it out for them.
    const find = (result, name) => result.json.accounts.find(account => account.username === name);
    assert.equal(find(await dev.get('/api/admin/accounts'), 'Gary').ghosted, true);
    assert.equal(find(await owner.get('/api/admin/accounts'), 'Gary').ghosted, false);
    assert.equal(find(await headmod.get('/api/staff/members'), 'Gary').ghosted, false);
    assert.ok((await dev.get('/api/community/audit')).json.items.some(item => item.action === 'member.ghost'));
    for (const url of ['/api/community/audit', '/api/court/log']) {
        assert.ok(!(await owner.get(url)).json.items.some(item => item.action === 'member.ghost'), url);
    }
    for (const viewer of [headmod, gary]) {
        assert.ok(!(await viewer.get('/api/court/log')).json.items.some(item => item.action === 'member.ghost'));
    }

    // They stay in the member list, for everyone and for themselves.
    for (const viewer of [ben, gary, owner]) {
        assert.ok((await viewer.get('/api/users')).json.users.some(user => user.username === 'Gary'));
    }

    // Their messages and polls look posted to them. Nobody else gets them, other staff included.
    const posted = await gary.post('/api/messages', { channel: 'general', content: 'hello everyone' });
    assert.equal(posted.status, 201);
    assert.ok(!/ghost|recipientUserId/.test(posted.text), 'the reply says nothing');
    const poll = await gary.post('/api/polls', { channel: 'general', question: 'Anyone here?', options: ['Yes', 'No'] });
    assert.equal(poll.status, 201, poll.text);
    const ids = [posted.json.message.id, poll.json.message.id];
    const seen = async who => (await who.get('/api/messages?channel=general')).json.messages.filter(message => ids.includes(message.id));
    assert.equal((await seen(gary)).length, 2);
    assert.ok((await seen(gary)).every(message => !('ghost' in message) && !('ghostedBy' in message)));
    for (const viewer of [ben, owner, headmod]) assert.equal((await seen(viewer)).length, 0);
    assert.ok((await seen(dev)).every(message => message.ghost === true && !('ghostedBy' in message)));
    assert.equal((await seen(dev)).length, 2);

    // Someone else's un-ghost quietly does nothing; the developer's lifts it.
    assert.equal((await headmod.post('/api/staff/members/Gary', { action: 'unghost' })).status, 200);
    assert.equal(state.accounts.get('gary').ghosted, true);
    const lifted = await dev.post('/api/admin/accounts/Gary', { action: 'unghost' });
    assert.equal(lifted.json.account.ghosted, false);
    assert.equal(state.accounts.get('gary').ghosted, false);

    // Quoting an old hidden message doesn't drag it into the open.
    state.sessions.forEach(session => { session.lastMessageAt = 0; });
    const reply = await gary.post('/api/messages', { channel: 'general', content: 'as I said', replyToId: ids[0] });
    assert.equal(reply.status, 201);
    assert.ok(!reply.json.message.replyTo);
    assert.ok(!(await ben.get('/api/messages?channel=general')).text.includes('hello everyone'));
});

test('a head mod’s ghost is known to them and the developer, and two ghosts don’t reveal each other', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const headmod = await join(baseUrl, 'Hedda', state, 'headmod');
    const other = await join(baseUrl, 'Hugo', state, 'headmod');
    await join(baseUrl, 'Gary');
    const row = async (who, url) => (await who.get(url)).json.accounts.find(account => account.username === 'Gary').ghosted;
    assert.equal((await headmod.post('/api/staff/members/Gary', { action: 'ghost', minutes: 5 })).status, 200);
    assert.equal(await row(headmod, '/api/staff/members'), true);
    assert.equal(await row(other, '/api/staff/members'), false);
    assert.equal(await row(dev, '/api/admin/accounts'), true);
    assert.ok((await dev.get('/api/community/audit')).json.items.some(item => item.action === 'member.ghost'));

    // The developer adds a longer one. The head mod lifts theirs and it looks lifted, but it isn't.
    assert.equal((await ghost(dev, 'Gary')).status, 200);
    assert.ok(state.accounts.get('gary').ghostedUntil > Date.now() + 50 * 60000);
    const lifted = await headmod.post('/api/staff/members/Gary', { action: 'unghost' });
    assert.equal(lifted.json.account.ghosted, false);
    assert.equal(state.accounts.get('gary').ghosted, true);
    assert.equal(await row(dev, '/api/admin/accounts'), true);
    assert.equal((await dev.post('/api/admin/accounts/Gary', { action: 'unghost' })).status, 200);
    assert.equal(state.accounts.get('gary').ghosted, false);
    assert.deepEqual(state.accounts.get('gary').ghostedBy, []);
});

test('a ghosted member’s DMs look sent and never arrive, even after the ghost is over', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const gary = await join(baseUrl, 'Gary');
    const ben = await join(baseUrl, 'Ben');
    const cara = await join(baseUrl, 'Cara');
    const send = async (who, recipient, content) => {
        state.sessions.forEach(session => { session.lastDirectMessageAt = 0; });
        return who.post('/api/dms', { recipient, content });
    };
    assert.equal((await send(gary, 'Ben', 'before')).status, 201);
    await ghost(dev, 'Gary');

    // Other people can still write to them, and they get it.
    assert.equal((await send(ben, 'Gary', 'you there?')).status, 201);
    assert.ok((await gary.get('/api/dms/Ben')).text.includes('you there?'));
    const answer = await send(gary, 'Ben', 'secret answer');
    assert.equal(answer.status, 201);
    assert.ok(!/ghost/.test(answer.text));
    assert.equal((await send(gary, 'Cara', 'hi cara')).status, 201);

    assert.deepEqual((await gary.get('/api/dms/Ben')).json.messages.map(message => message.content), ['before', 'you there?', 'secret answer']);
    assert.ok(!/ghost/.test((await gary.get('/api/dms/Ben')).text));
    const check = async () => {
        assert.deepEqual((await ben.get('/api/dms/Gary')).json.messages.map(message => message.content), ['before', 'you there?']);
        const listed = (await ben.get('/api/dms')).json.conversations[0];
        assert.equal(listed.latestMessage.content, 'you there?');
        assert.equal((await cara.get('/api/dms')).json.conversations.length, 0, 'no empty conversation gives it away');
    };
    await check();
    assert.equal((await gary.get('/api/dms/Ben')).json.seenId, 1, 'opening the chat doesn’t mark the hidden one as seen');

    // The developer's read-only viewer marks what never arrived.
    const peek = (await dev.get('/api/admin/dms/ben%3Agary')).json.messages;
    assert.deepEqual(peek.map(message => message.hidden), [false, false, true]);

    await dev.post('/api/admin/accounts/Gary', { action: 'unghost' });
    await check();
    assert.equal((await send(gary, 'Ben', 'after')).status, 201);
    assert.ok((await ben.get('/api/dms/Gary')).text.includes('after'));
});

test('only the site’s owner can read what a ghosted member writes', async t => {
    const { baseUrl, state } = await startServer(t);
    const me = await join(baseUrl, 'Solosinned');
    const otherDev = await join(baseUrl, 'Devon', state, 'developer');
    const headmod = await join(baseUrl, 'Hedda', state, 'headmod');
    const gary = await join(baseUrl, 'Gary', state, 'trialmod');
    const ben = await join(baseUrl, 'Ben');
    const cool = () => state.sessions.forEach(session => { session.lastMessageAt = 0; session.lastDirectMessageAt = 0; });
    // Hedda does the ghosting, and still can't read any of it.
    assert.equal((await headmod.post('/api/staff/members/Gary', { action: 'ghost', minutes: 60 })).status, 200);
    const first = await ben.post('/api/messages', { channel: 'general', content: 'normal chat' });
    const PIC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const hidden = await gary.post('/api/messages', { channel: 'general', content: 'psst hidden words' });
    const poll = await gary.post('/api/polls', { channel: 'general', question: 'psst hidden poll', options: ['Yes', 'No'] });
    assert.equal(poll.status, 201, poll.text);
    cool();
    assert.equal((await gary.post('/api/dms', { recipient: 'Ben', content: 'psst hidden dm', image: PIC })).status, 201);
    const id = hidden.json.message.id;
    const others = [otherDev, headmod, ben];
    const today = new Date().toISOString().slice(0, 10);
    const pages = ['/api/messages?channel=general', '/api/search?q=psst', `/api/devtools/time-machine?channel=general&date=${today}`,
        '/api/admin/dms', '/api/admin/dms/ben%3Agary', '/api/community/backup', '/api/reports', '/api/community/audit', '/api/admin/accounts'];
    for (const who of others) {
        for (const url of pages) assert.ok(!(await who.get(url)).text.includes('psst'), url);
    }
    // It really is all there for the owner.
    const chat = (await me.get('/api/messages?channel=general')).json.messages.filter(message => /psst/.test(message.content) || message.poll);
    assert.equal(chat.length, 2);
    assert.ok(chat.every(message => message.ghost));
    for (const url of pages.slice(1, 6)) {
        assert.ok((await me.get(url)).text.includes('psst'), url);
    }
    const picture = (await me.get('/api/admin/dms/ben%3Agary')).json.messages.at(-1).image;
    assert.ok(picture);
    assert.equal(await me.status(picture), 200);
    assert.equal(await gary.status(picture), 200);
    assert.equal(await otherDev.status(picture), 404);
    assert.equal(await ben.status(picture), 404);

    // The other developer's backup doesn't mention the ghost either.
    const backup = (await otherDev.get('/api/community/backup')).json;
    assert.ok(!/"ghosted|member\.ghost/.test(JSON.stringify(backup)));
    assert.ok(JSON.stringify(backup).includes('normal chat'));

    // Guessing its number doesn't get anyone in.
    for (const who of others) {
        assert.equal((await who.post('/api/reports', { channel: 'general', messageId: id, reason: 'let me see it' })).status, 400);
        assert.equal((await who.post(`/api/messages/${poll.json.message.id}/votes`, { channel: 'general', option: 0 })).status, 404);
        assert.equal((await who.post('/api/nexus/braindance', { channel: 'general', messageId: id })).status, 404);
    }
    // If the owner reports it, staff see a report without the words.
    assert.equal((await me.post('/api/reports', { channel: 'general', messageId: id, reason: 'keeping a note' })).status, 201);
    assert.ok(!(await headmod.get('/api/reports')).text.includes('psst'));

    // Clips: a normal one skips hidden messages, and one of a hidden message stays private.
    const clip = async (who, messageId) => (await who.post('/api/nexus/braindance', { channel: 'general', messageId, title: 'Clip' })).json.clip.id;
    const open = await clip(me, first.json.message.id);
    assert.ok(!(await ben.get(`/api/nexus/braindance/${open}`)).text.includes('psst'));
    for (const secret of [await clip(gary, id), await clip(me, id)]) {
        for (const who of others) {
            assert.equal((await who.get(`/api/nexus/braindance/${secret}`)).status, 404);
            assert.ok(!(await who.get('/api/nexus/braindance')).json.clips.some(item => item.id === secret));
            assert.ok(!(await who.get('/api/messages?channel=general')).json.messages.some(message => message.braindanceId === secret));
        }
        assert.ok((await me.get(`/api/nexus/braindance/${secret}`)).text.includes('psst'));
    }
    assert.ok(!(await otherDev.get('/api/community/backup')).text.includes('psst'));
    // Gary can't tell: their own clip and messages look normal to them.
    assert.ok(!/ghost/.test((await gary.get('/api/messages?channel=general')).text));
    assert.equal((await gary.get('/api/nexus/braindance')).json.clips.length, 2);

    // Hedda can still see that they did it, and lift it. The other developer can't tell.
    const row = async (who, url) => (await who.get(url)).json.accounts.find(account => account.username === 'Gary').ghosted;
    assert.equal(await row(otherDev, '/api/admin/accounts'), false);
    assert.equal(await row(headmod, '/api/staff/members'), true);
    assert.equal((await headmod.post('/api/staff/members/Gary', { action: 'unghost' })).json.account.ghosted, false);
    assert.equal(state.accounts.get('gary').ghosted, false);
    assert.ok(!(await headmod.get('/api/messages?channel=general')).text.includes('psst'), 'still hidden afterwards');

    // The owner can lift one another developer placed.
    assert.equal((await ghost(otherDev, 'Gary')).status, 200);
    assert.equal(await row(me, '/api/admin/accounts'), true);
    assert.equal((await me.post('/api/admin/accounts/Gary', { action: 'unghost' })).json.account.ghosted, false);
});

test('a ghosted member can join calls, stays on the list, hears people and is never heard', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    const gary = await join(baseUrl, 'Gary');
    const ben = await join(baseUrl, 'Ben');
    const channel = 'voice-lounge';
    assert.equal((await gary.post('/api/voice/join', { channel })).status, 200);
    assert.equal((await ben.post('/api/voice/join', { channel })).status, 200);
    const signal = async (who, to, type, data) => assert.equal((await who.post('/api/voice/signal', { channel, to, type, data })).status, 201);
    const heard = async (who, from) => (await who.get(`/api/voice?channel=${channel}&after=0`)).json.signals.filter(item => item.from === from).at(-1);

    await signal(gary, 'Ben', 'answer', { type: 'answer', sdp: SDP });
    assert.equal((await heard(ben, 'gary')).data.sdp, SDP, 'untouched before the ghost');
    assert.equal((await ben.get(`/api/voice?channel=${channel}&after=0`)).json.members[0].link, 0);

    // Ghosted in the middle of the call: the others are told to reconnect.
    await ghost(dev, 'Gary');
    assert.equal((await gary.post('/api/voice/state', { channel, sharing: true, camera: true })).status, 200);
    let view = (await ben.get(`/api/voice?channel=${channel}&after=0`)).json;
    assert.deepEqual(view.participants, ['Gary'], 'still on the list, so nobody listens in unseen');
    assert.equal(view.members[0].link, 1);
    assert.equal(view.members[0].sharing, false);
    assert.equal(view.members[0].camera, false);
    assert.ok(!/ghost|hush/i.test(JSON.stringify(view)));
    const own = await gary.get(`/api/voice?channel=${channel}&after=0`);
    assert.equal(own.json.link, 1);
    assert.ok(!/ghost|hush/i.test(own.text));

    for (const type of ['offer', 'answer']) {
        await signal(gary, 'Ben', type, { type, sdp: SDP });
        const { sdp } = (await heard(ben, 'gary')).data;
        assert.ok(!/a=(sendrecv|sendonly)/.test(sdp), sdp);
        assert.equal(sdp.match(/a=(recvonly|inactive)/g).length, 3, 'mic, camera and shared sound');
        assert.match(sdp, /a=rtpmap:111 opus\/48000\/2\r\n/);
    }
    await signal(gary, 'Ben', 'candidate', { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host' });
    // They're told the others only send, so their browser never starts sending. They still hear people.
    await signal(ben, 'Gary', 'offer', { type: 'offer', sdp: SDP });
    const offered = (await heard(gary, 'ben')).data.sdp;
    assert.equal(offered.match(/a=sendonly/g).length, 3);
    assert.ok(!/a=(sendrecv|recvonly|inactive)/.test(offered));

    // When it runs out the next check-in reconnects them with sound.
    state.accounts.get('gary').ghostedUntil = Date.now() - 1;
    assert.equal((await gary.get(`/api/voice?channel=${channel}&after=0`)).json.link, 2);
    view = (await ben.get(`/api/voice?channel=${channel}&after=0`)).json;
    assert.equal(view.members[0].link, 2);
    assert.equal(view.members[0].sharing, true);
    await signal(gary, 'Ben', 'answer', { type: 'answer', sdp: SDP });
    assert.equal((await heard(ben, 'gary')).data.sdp, SDP);

    // Calling someone while ghosted never rings them.
    await ghost(dev, 'Gary');
    assert.equal((await gary.post('/api/voice/join', { channel: 'dm:ben:gary' })).status, 200);
    assert.equal((await gary.post('/api/voice/ring', { channel: 'dm:ben:gary' })).json.ringing, 1);
    assert.ok(!state.voiceRings?.has('dm:ben:gary'));
});

test('nobody can block staff, and joining staff lifts existing blocks', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Solosinned');
    await join(baseUrl, 'Mona', state, 'moderator');
    const ana = await join(baseUrl, 'Ana');
    await join(baseUrl, 'Ben');
    for (const username of ['Solosinned', 'Mona']) {
        const refused = await ana.post('/api/blocks', { username, block: true });
        assert.equal(refused.status, 403);
        assert.match(refused.json.error, /Staff can’t be blocked/);
    }
    assert.deepEqual((await ana.post('/api/blocks', { username: 'Ben', block: true })).json.users, ['ben']);
    assert.equal((await dev.post('/api/dms', { recipient: 'Ana', content: 'hi' })).status, 201);
    assert.equal((await dev.post('/api/admin/accounts/Ben', { action: 'role', role: 'trialmod' })).status, 200);
    assert.deepEqual((await ana.get('/api/blocks')).json.users, []);
});

test('profiles and DMs show people as offline once they’ve left', async t => {
    const { baseUrl, state } = await startServer(t);
    const ana = await join(baseUrl, 'Ana');
    const ben = await join(baseUrl, 'Ben');
    const status = async () => (await ana.get('/api/profile/Ben')).json.profile.status;
    assert.equal(await status(), 'online');
    state.accounts.get('ben').status = 'busy';
    assert.equal(await status(), 'busy');
    await ben.post('/api/dms', { recipient: 'Ana', content: 'hey' });
    for (const session of state.sessions.values()) if (session.userId === 'ben') session.lastSeenAt = Date.now() - 60000;
    assert.equal(await status(), 'offline');
    assert.equal((await ana.get('/api/dms')).json.conversations[0].status, 'offline');
    // Invisible looks the same as offline, except to yourself.
    state.accounts.get('ben').status = 'invisible';
    assert.equal((await ben.get('/api/profile/me')).json.profile.status, 'invisible');
    assert.equal(await status(), 'offline');
});
