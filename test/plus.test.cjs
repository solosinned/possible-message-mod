const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createChatState, createChatServer } = require('../bot.js');
const plus = require('../orbit-plus.js');
const features = require('../features.js');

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
        del: url => call('DELETE', url)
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

test('invite links credit the inviter once the new member has talked', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const invite = await alice.get('/api/invites');
    assert.equal(invite.status, 200);
    assert.match(invite.json.code, /^[a-f0-9]{10}$/);
    assert.equal(invite.json.path, `/?invite=${invite.json.code}`);

    const bob = await join(baseUrl, 'Bob', { invite: invite.json.code });
    assert.equal(state.accounts.get('bob').invitedBy, 'alice');
    const xpBefore = state.accounts.get('alice').xp || 0;
    await say(bob, 'general', 'one');
    await say(bob, 'general', 'two');
    assert.equal(state.accounts.get('alice').invitesCount, 0, 'not credited before the third message');
    await say(bob, 'general', 'three');
    assert.equal(state.accounts.get('alice').invitesCount, 1);
    assert.equal(state.accounts.get('alice').xp, xpBefore + plus.INVITE_XP);
    assert.ok(state.accounts.get('alice').achievements.recruiter, 'Recruiter badge unlocked');
    await say(bob, 'general', 'four');
    assert.equal(state.accounts.get('alice').invitesCount, 1, 'credited only once');

    const joined = await alice.get('/api/invites');
    assert.deepEqual(joined.json.joined.map(item => item.username), ['Bob']);
    const profile = await bob.get('/api/profile/alice');
    assert.ok(profile.json.profile.achievements.some(item => item.id === 'recruiter'));

    const nobody = await join(baseUrl, 'Carol', { invite: 'zzzzzzzzzz' });
    assert.ok(nobody, 'an unknown invite code does not block sign-up');
    assert.equal(state.accounts.get('carol').invitedBy, null);
});

test('daily reward, achievements and the XP shop', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const first = await say(alice, 'general', 'hello');
    assert.ok(first.json.achievements.some(item => item.id === 'first-words'));

    const claim = await alice.post('/api/daily');
    assert.equal(claim.status, 200);
    assert.equal(claim.json.reward, 25);
    assert.equal(claim.json.streak, 1);
    assert.equal(claim.json.daily.available, false);
    assert.equal((await alice.post('/api/daily')).status, 409);

    const account = state.accounts.get('alice');
    account.daily.lastDay = features.previousDayKey(features.dayKey(Date.now(), 'UTC'));
    const second = await alice.post('/api/daily');
    assert.equal(second.json.streak, 2);
    assert.equal(second.json.reward, 30);

    const tooPoor = await alice.post('/api/shop/buy', { item: 'ring-neon' });
    assert.equal(tooPoor.status, 400);
    account.xp = 2000;
    const bought = await alice.post('/api/shop/buy', { item: 'name-rose' });
    assert.equal(bought.status, 200);
    assert.equal(bought.json.balance, 2000 - 300);
    assert.equal(bought.json.equipped.nameColor, 'name-rose');
    assert.ok(bought.json.achievements.some(item => item.id === 'collector'));
    assert.equal((await alice.post('/api/shop/buy', { item: 'name-rose' })).status, 409);
    assert.equal(features.levelForXp(account.xp), features.levelForXp(2000), 'spending does not lower your level');

    assert.equal((await alice.post('/api/shop/equip', { slot: 'ring', item: 'ring-frost' })).status, 400, 'must own it');
    assert.equal((await alice.post('/api/shop/equip', { slot: 'nameColor', item: null })).json.equipped.nameColor, undefined);
    await alice.post('/api/shop/equip', { slot: 'nameColor', item: 'name-rose' });
    const users = await alice.get('/api/users');
    assert.equal(users.json.users[0].equipped.nameColor, 'name-rose');
    assert.equal(users.json.users[0].achievements, undefined, 'directory stays small');
});

test('interest roles can be @mentioned and managed by owners', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const roles = await bob.get('/api/roles');
    assert.deepEqual(roles.json.roles.map(role => role.id), ['gamers', 'artists', 'music', 'coders']);
    assert.equal((await bob.put('/api/roles/me', { roles: ['gamers', 'nope'] })).status, 400);
    assert.equal((await bob.put('/api/roles/me', { roles: ['gamers'] })).status, 200);

    await say(alice, 'general', 'anyone up for a match @gamers?');
    const unread = await bob.get('/api/unread');
    assert.equal(unread.json.channels.find(channel => channel.id === 'general').mentions, 1);

    assert.equal((await alice.put('/api/community/roles', { roles: [] })).status, 403);
    const clash = await dev.put('/api/community/roles', { roles: [{ name: 'alice' }] });
    assert.equal(clash.status, 400, 'role names cannot shadow a username');
    const saved = await dev.put('/api/community/roles', { roles: [{ name: 'Gamers', color: '#112233' }, { name: 'Night owls' }] });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json.roles.map(role => role.id), ['gamers', 'night-owls']);
    assert.equal(state.extras.audit.items.at(-1).action, 'roles.update');
});

test('owners make custom roles with icons and give them to members', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    await join(baseUrl, 'Bob');

    assert.equal((await alice.put('/api/community/custom-roles', { roles: [{ name: 'VIP' }] })).status, 403);
    assert.equal((await dev.put('/api/community/custom-roles', { roles: [{ name: 'VIP', icon: 'data:text/html;base64,PGI+' }] })).status, 400, 'icon must be an image');
    const saved = await dev.put('/api/community/custom-roles', { roles: [{ name: 'VIP', color: '#FFAA00', icon: PNG }, { name: 'Artist' }] });
    assert.equal(saved.status, 200);
    const [vip, artist] = saved.json.roles;
    assert.equal(vip.name, 'VIP');
    assert.equal(vip.color, '#ffaa00');
    assert.match(vip.icon, /^\/role-icons\/role-[a-f0-9]{12}\?v=[a-f0-9]{10}$/);
    assert.equal(artist.icon, null);

    const iconResponse = await fetch(`${baseUrl}${vip.icon}`);
    assert.equal(iconResponse.status, 200);
    assert.equal(iconResponse.headers.get('content-type'), 'image/png');

    assert.equal((await alice.put('/api/community/custom-roles/members/bob', { roles: [vip.id] })).status, 403, 'members cannot hand out roles');
    assert.equal((await dev.put('/api/community/custom-roles/members/bob', { roles: ['role-000000000000'] })).status, 400);
    const given = await dev.put('/api/community/custom-roles/members/bob', { roles: [vip.id, artist.id] });
    assert.equal(given.status, 200);
    assert.deepEqual((await alice.get('/api/profile/bob')).json.profile.customRoles, [vip.id, artist.id]);
    const bobEntry = (await alice.get('/api/users')).json.users.find(user => user.username === 'Bob');
    assert.deepEqual(bobEntry.customRoles, [vip.id, artist.id], 'shown next to names in chat');
    assert.equal((await alice.get('/api/me/plus')).json.customRoles.length, 2);
    assert.equal(state.extras.audit.items.at(-1).action, 'member.customRoles');

    // Saving again with the icon link keeps the icon; deleting a role takes it off profiles.
    const resaved = await dev.put('/api/community/custom-roles', { roles: [{ id: vip.id, name: 'VIP+', color: vip.color, icon: vip.icon }] });
    assert.equal(resaved.json.roles[0].icon, vip.icon);
    assert.equal(resaved.json.roles[0].id, vip.id);
    assert.deepEqual((await alice.get('/api/profile/bob')).json.profile.customRoles, [vip.id]);
    const cleared = await dev.put('/api/community/custom-roles', { roles: [{ id: vip.id, name: 'VIP+', icon: null }] });
    assert.equal(cleared.json.roles[0].icon, null);
    assert.equal((await fetch(`${baseUrl}${vip.icon}`)).status, 404);
});

test('group DMs are private to their members and capped at ten people', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const carol = await join(baseUrl, 'Carol');
    const dave = await join(baseUrl, 'Dave');
    assert.equal((await alice.post('/api/groups', { members: ['Bob'] })).status, 400, 'two people is a DM');
    const created = await alice.post('/api/groups', { members: ['Bob', 'Carol'] });
    assert.equal(created.status, 201);
    const group = created.json.channel;
    assert.equal(group.group, true);
    assert.deepEqual(group.members, ['Alice', 'Bob', 'Carol']);
    assert.equal(group.name, 'Alice, Bob, Carol');
    assert.equal(group.canInvite, false);

    assert.equal((await say(bob, group.id, 'hi group')).status, 201);
    assert.equal((await dave.get(`/api/messages?channel=${group.id}`)).status, 404);
    assert.ok((await bob.get('/api/channels')).json.channels.some(channel => channel.id === group.id));

    const added = await bob.post(`/api/groups/${group.id}/members`, { username: 'Dave' });
    assert.equal(added.status, 200);
    assert.equal((await dave.get(`/api/messages?channel=${group.id}`)).status, 200);
    const renamed = await carol.post(`/api/groups/${group.id}/rename`, { name: 'Weekend plans' });
    assert.equal(renamed.json.channel.name, 'Weekend plans');
    const left = await alice.post(`/api/groups/${group.id}/leave`);
    assert.equal(left.json.channel, null);
    assert.equal(state.privateChannels.get(group.id).owner, 'bob', 'ownership passes on');
    assert.equal((await alice.get(`/api/messages?channel=${group.id}`)).status, 404);
    assert.equal((await alice.post(`/api/channels/${group.id}/invite`)).status, 404);

    for (let index = 0; index < 7; index += 1) await join(baseUrl, `Extra${index}`);
    const big = await alice.post('/api/groups', { members: ['Bob', 'Carol', 'Dave', ...Array.from({ length: 7 }, (_, i) => `Extra${i}`)] });
    assert.equal(big.status, 400);
});

test('developers see every private channel; invites can be custom; members can leave', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const carol = await join(baseUrl, 'Carol');
    const created = await alice.post('/api/channels', { name: 'secret-club', topic: '' });
    assert.equal(created.status, 201);
    const id = created.json.channel.id;
    assert.equal(created.json.channel.member, true);
    assert.deepEqual(created.json.channel.members, ['Alice']);

    const devChannel = (await dev.get('/api/channels')).json.channels.find(channel => channel.id === id);
    assert.ok(devChannel, 'developers see private channels they are not in');
    assert.equal(devChannel.devView, true);
    assert.equal(devChannel.owner, 'Alice');
    assert.equal(devChannel.canInvite, true);
    assert.equal((await dev.get(`/api/messages?channel=${id}`)).status, 200);
    assert.equal((await bob.get('/api/channels')).json.channels.some(channel => channel.id === id), false);
    assert.equal((await bob.get(`/api/messages?channel=${id}`)).status, 404);

    assert.equal((await bob.get(`/api/channels/${id}/invite`)).status, 404, 'only the owner or a developer manages invites');
    assert.equal((await alice.post(`/api/channels/${id}/invite`, { code: 'no spaces!' })).status, 400);
    const custom = await alice.post(`/api/channels/${id}/invite`, { code: 'Club-2026' });
    assert.equal(custom.status, 200);
    assert.equal(custom.json.inviteCode, 'club-2026');
    assert.equal((await alice.get(`/api/channels/${id}/invite`)).json.inviteCode, 'club-2026', 'viewing the invite does not change it');
    const other = await carol.post('/api/channels', { name: 'other-room', topic: '' });
    assert.equal((await carol.post(`/api/channels/${other.json.channel.id}/invite`, { code: 'club-2026' })).status, 409, 'codes are unique');
    assert.equal((await dev.post(`/api/channels/${id}/invite`, { code: 'dev-set' })).status, 200, 'developers can edit any invite');
    assert.equal((await bob.post('/api/channels/join', { inviteCode: 'club-2026' })).status, 404, 'the old code stops working');
    const joined = await bob.post('/api/channels/join', { inviteCode: 'DEV-SET' });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.json.channel.members, ['Alice', 'Bob']);

    assert.equal((await dev.post(`/api/channels/${id}/leave`)).status, 404, 'a developer just viewing has nothing to leave');
    const left = await alice.post(`/api/channels/${id}/leave`);
    assert.equal(left.status, 200);
    assert.equal(state.privateChannels.get(id).owner, 'bob', 'ownership passes on');
    assert.equal((await alice.get(`/api/messages?channel=${id}`)).status, 404);
    assert.equal((await bob.post(`/api/channels/${id}/leave`)).status, 200);
    assert.equal(state.privateChannels.get(id).owner, null);
    assert.ok((await dev.get('/api/channels')).json.channels.some(channel => channel.id === id), 'an empty channel stays visible to developers');

    const group = await alice.post('/api/groups', { members: ['Bob', 'Carol'] });
    assert.equal((await dev.get('/api/channels')).json.channels.some(channel => channel.id === group.json.channel.id), false, 'group DMs stay private');
});

async function upload(api, bytes, name) {
    const response = await fetch(`${api.baseUrl}/api/uploads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), Cookie: api.cookie },
        body: bytes
    });
    return { status: response.status, json: await response.json() };
}

test('videos and files upload, unlock at 1,500 XP and only reach people who can see them', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = Object.assign(await join(baseUrl, 'Alice'), { baseUrl });
    const bob = Object.assign(await join(baseUrl, 'Bob'), { baseUrl });
    const carol = Object.assign(await join(baseUrl, 'Carol'), { baseUrl });
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200, 7)]);

    const locked = await upload(alice, mp4, 'clip.mp4');
    assert.equal(locked.status, 403);
    assert.equal(locked.json.code, 'MEDIA_LOCKED');
    assert.equal((await say(alice, 'general', 'pic', { image: PNG })).status, 403, 'images are locked too');

    state.accounts.get('alice').xp = 1500;
    const video = await upload(alice, mp4, 'my clip.mp4');
    assert.equal(video.status, 201);
    assert.equal(video.json.upload.kind, 'video');
    assert.equal(video.json.upload.type, 'video/mp4');
    assert.equal(video.json.upload.name, 'my clip.mp4');
    assert.equal((await fetch(`${baseUrl}/files/${video.json.upload.id}`, { headers: { Cookie: bob.cookie } })).status, 404, 'not visible until sent');
    assert.equal((await say(bob, 'general', 'steal', { attachment: video.json.upload.id })).status, 400, 'only the uploader can send it');

    const sent = await say(alice, 'general', 'watch this', { attachment: video.json.upload.id });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.json.message.attachment, video.json.upload);
    assert.equal((await say(alice, 'general', 'again', { attachment: video.json.upload.id })).status, 400, 'an upload is used once');
    const full = await fetch(`${baseUrl}/files/${video.json.upload.id}`, { headers: { Cookie: bob.cookie } });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), mp4);
    const ranged = await fetch(`${baseUrl}/files/${video.json.upload.id}`, { headers: { Cookie: bob.cookie, Range: 'bytes=4-11' } });
    assert.equal(ranged.status, 206, 'videos can seek');
    assert.equal(Buffer.from(await ranged.arrayBuffer()).toString('ascii'), 'ftypisom');
    assert.equal((await fetch(`${baseUrl}/files/${video.json.upload.id}`)).status, 404, 'signed-out visitors get nothing');

    // A file in a private channel stays inside it, and always downloads.
    const room = await alice.post('/api/channels', { name: 'files-room', topic: '' });
    const doc = await upload(alice, Buffer.from('<script>alert(1)</script>'), 'notes.html');
    assert.equal(doc.json.upload.kind, 'file');
    assert.equal((await say(alice, room.json.channel.id, 'notes', { attachment: doc.json.upload.id })).status, 201);
    assert.equal((await fetch(`${baseUrl}/files/${doc.json.upload.id}`, { headers: { Cookie: bob.cookie } })).status, 404);
    const download = await fetch(`${baseUrl}/files/${doc.json.upload.id}`, { headers: { Cookie: alice.cookie } });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.match(download.headers.get('content-disposition'), /^attachment;/);

    // DMs: only the two people in the conversation.
    const dmFile = await upload(alice, mp4, 'dm.mp4');
    await sleep(320);
    const dm = await alice.post('/api/dms', { recipient: 'Bob', content: '', attachment: dmFile.json.upload.id });
    assert.equal(dm.status, 201);
    assert.equal((await fetch(`${baseUrl}/files/${dmFile.json.upload.id}`, { headers: { Cookie: bob.cookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/files/${dmFile.json.upload.id}`, { headers: { Cookie: carol.cookie } })).status, 404);

    // Deleting the message removes access.
    assert.equal((await alice.del(`/api/messages/${sent.json.message.id}?channel=general`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/files/${video.json.upload.id}`, { headers: { Cookie: bob.cookie } })).status, 404);

    // Staff skip the XP requirement.
    const dev = Object.assign(await join(baseUrl, 'solosinned'), { baseUrl });
    assert.equal((await upload(dev, mp4, 'dev.mp4')).status, 201);
});

test('the XP shop has name animations, fonts and rings that show in the member list', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const shop = (await alice.get('/api/shop')).json;
    const slots = new Map();
    for (const item of shop.items) slots.set(item.slot, (slots.get(item.slot) || 0) + 1);
    assert.ok(shop.items.length >= 50, 'lots of items');
    assert.ok(slots.get('nameEffect') >= 15, 'lots of name animations');
    assert.ok(slots.get('nameFont') >= 5);
    assert.equal(new Set(shop.items.map(item => item.id)).size, shop.items.length, 'ids are unique');
    state.accounts.get('alice').xp = 20000;
    assert.equal((await alice.post('/api/shop/buy', { item: 'effect-rainbow' })).status, 200);
    assert.equal((await alice.post('/api/shop/buy', { item: 'font-script' })).status, 200);
    assert.equal((await alice.post('/api/shop/buy', { item: 'ring-galaxy' })).status, 200);
    const me = (await alice.get('/api/users')).json.users.find(user => user.username === 'Alice');
    assert.deepEqual(me.equipped, { nameEffect: 'effect-rainbow', nameFont: 'font-script', ring: 'ring-galaxy' });
});

test('developers have unlimited XP, stay off leaderboards and can gift XP', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    await join(baseUrl, 'Owner2');
    state.accounts.get('owner2').role = 'owner';
    const owner = client(baseUrl, (await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Owner2', password: PASSWORD })
    })).headers.get('set-cookie').split(';')[0]);

    const shop = (await dev.get('/api/shop')).json;
    assert.equal(shop.unlimited, true);
    assert.equal((await dev.post('/api/shop/buy', { item: 'effect-golden' })).status, 200, 'developers can buy anything');
    assert.equal(state.accounts.get('solosinned').spentXp || 0, 0, 'and it costs nothing');
    assert.equal((await alice.get('/api/shop')).json.unlimited, false);

    await say(dev, 'general', 'hi');
    await say(alice, 'general', 'hi');
    const board = (await alice.get('/api/leaderboard')).json;
    assert.equal(board.allTime.some(entry => entry.username === 'solosinned'), false, 'developers are not ranked');
    assert.ok(board.allTime.some(entry => entry.username === 'Alice'));

    assert.equal((await owner.post('/api/admin/accounts/alice', { action: 'giftXp', amount: 500 })).status, 403, 'only developers gift XP');
    assert.equal((await dev.post('/api/admin/accounts/alice', { action: 'giftXp', amount: 0 })).status, 400);
    assert.equal((await dev.post('/api/admin/accounts/solosinned', { action: 'giftXp', amount: 5 })).status, 400);
    const before = state.accounts.get('alice').xp;
    const gift = await dev.post('/api/admin/accounts/alice', { action: 'giftXp', amount: 1500, note: 'Welcome!' });
    assert.equal(gift.status, 200);
    assert.equal(state.accounts.get('alice').xp, before, 'gifted XP waits until it is claimed');
    assert.equal(state.extras.audit.items.at(-1).action, 'member.giftXp');
    const plusInfo = (await alice.get('/api/me/plus')).json;
    assert.deepEqual(plusInfo.gifts.map(item => [item.amount, item.from, item.note]), [[1500, 'solosinned', 'Welcome!']]);
    const giftId = plusInfo.gifts[0].id;
    assert.match(giftId, /^[a-f0-9]{12}$/);
    const claim = await alice.post(`/api/me/gifts/${giftId}/claim`);
    assert.equal(claim.status, 200);
    assert.equal(claim.json.gained, 1500);
    assert.equal(state.accounts.get('alice').xp, before + 1500);
    assert.equal((await alice.post(`/api/me/gifts/${giftId}/claim`)).status, 404, 'a gift is claimed only once');
    assert.equal(state.accounts.get('alice').xp, before + 1500);
    assert.deepEqual((await alice.get('/api/me/plus')).json.gifts, []);
    const pending = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16)]);
    const upload = await fetch(`${baseUrl}/api/uploads`, { method: 'POST', headers: { Cookie: alice.cookie, 'X-File-Name': 'a.mp4' }, body: pending });
    assert.equal(upload.status, 201, 'a 1,500 XP gift unlocks media');
});

test('kudos pop up for the receiver until they close them', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    assert.equal((await alice.post('/api/kudos', { username: 'Bob', note: 'Great help!' })).status, 201);
    const inbox = (await bob.get('/api/me/plus')).json.kudos;
    assert.deepEqual(inbox.map(item => [item.from, item.note]), [['Alice', 'Great help!']]);
    assert.deepEqual((await alice.get('/api/me/plus')).json.kudos, [], 'the giver gets no pop-up');
    assert.equal((await bob.post(`/api/me/kudos/${inbox[0].id}/seen`)).status, 200);
    assert.deepEqual((await bob.get('/api/me/plus')).json.kudos, []);
});

test('moods show in the member list and on profiles, and can clear themselves', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    assert.equal((await alice.put('/api/profile/me', { mood: { emoji: 'abc', text: 'hi' } })).status, 400, 'the emoji must be an emoji');
    assert.equal((await alice.put('/api/profile/me', { mood: { emoji: '😊', text: 'x'.repeat(61) } })).status, 400);
    assert.equal((await alice.put('/api/profile/me', { mood: { emoji: '😊', text: 'Happy', clearAfter: 7 } })).status, 400);
    const saved = await alice.put('/api/profile/me', { mood: { emoji: '🎮', text: 'Gaming', clearAfter: 60 } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.profile.mood.text, 'Gaming');
    const list = (await bob.get('/api/users')).json;
    const entry = list.users.find(user => user.username === 'Alice');
    assert.deepEqual([entry.mood.emoji, entry.mood.text], ['🎮', 'Gaming']);
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.mood.emoji, '🎮');
    state.accounts.get('alice').mood.expiresAt = new Date(Date.now() - 1000).toISOString();
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.mood, null, 'an expired mood is gone');
    await alice.put('/api/profile/me', { mood: { emoji: '😴', text: '' } });
    assert.equal(state.accounts.get('alice').mood.expiresAt, null);
    await alice.put('/api/profile/me', { mood: null });
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.mood, null);
});

test('Last.fm now playing shows for online members who link their username', async t => {
    const { LastfmTracker } = require('../lastfm.js');
    const calls = [];
    let playing = true;
    const fakeFetch = async url => {
        const params = new URL(url).searchParams;
        calls.push(Object.fromEntries(params));
        if (params.get('method') === 'user.getinfo') {
            return params.get('user') === 'nobody_here'
                ? new Response(JSON.stringify({ error: 6, message: 'User not found' }), { status: 404 })
                : new Response(JSON.stringify({ user: { name: params.get('user') } }));
        }
        return new Response(JSON.stringify({ recenttracks: { track: [{
            name: 'Blinding Lights', artist: { '#text': 'The Weeknd' }, url: 'https://www.last.fm/music/The+Weeknd/_/Blinding+Lights',
            ...(playing ? { '@attr': { nowplaying: 'true' } } : {})
        }] } }));
    };
    let clock = Date.now();
    const lastfm = new LastfmTracker({ apiKey: 'test-key', fetchImpl: fakeFetch, now: () => clock });
    const { baseUrl } = await startServer(t, () => {}, { lastfm });
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    assert.equal((await alice.put('/api/profile/me', { lastfm: 'bad name!' })).status, 400);
    assert.equal((await alice.put('/api/profile/me', { lastfm: 'nobody_here' })).status, 400, 'unknown Last.fm accounts are refused');
    assert.equal((await alice.put('/api/profile/me', { lastfm: 'AliceMusic' })).status, 200);
    assert.equal(calls.at(-1)?.api_key, 'test-key');
    await sleep(50);
    let list = (await bob.get('/api/users')).json;
    assert.equal(list.lastfmEnabled, true);
    let entry = list.users.find(user => user.username === 'Alice');
    assert.deepEqual(entry.nowPlaying, { track: 'Blinding Lights', artist: 'The Weeknd', url: 'https://www.last.fm/music/The+Weeknd/_/Blinding+Lights', source: 'lastfm' });
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.nowPlaying.track, 'Blinding Lights');
    const lookups = calls.filter(call => call.method === 'user.getrecenttracks').length;
    await bob.get('/api/users');
    await sleep(20);
    assert.equal(calls.filter(call => call.method === 'user.getrecenttracks').length, lookups, 'lookups are rate limited');
    playing = false;
    clock += 31000;
    await bob.get('/api/users');
    await sleep(50);
    entry = (await bob.get('/api/users')).json.users.find(user => user.username === 'Alice');
    assert.equal(entry.nowPlaying, null, 'it disappears when they stop playing');
    await alice.put('/api/profile/me', { lastfm: '' });
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.lastfm, '');
});

test('the site SoundCloud player shares what members are playing', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const page = await fetch(baseUrl);
    assert.match(page.headers.get('content-security-policy'), /frame-src [^;]*https:\/\/w\.soundcloud\.com/);
    assert.equal((await alice.post('/api/me/playing', { playing: true, track: 'Song', artist: 'Band', url: 'https://evil.example/x' })).status, 400, 'only SoundCloud links');
    assert.equal((await alice.post('/api/me/playing', { playing: true, track: '', artist: 'Band', url: 'https://soundcloud.com/band/song' })).status, 400);
    assert.equal((await alice.post('/api/me/playing', { playing: true, track: 'Late Night Drive', artist: 'lofi girl', url: 'https://soundcloud.com/lofi/late-night-drive' })).status, 200);
    const entry = (await bob.get('/api/users')).json.users.find(user => user.username === 'Alice');
    assert.deepEqual(entry.nowPlaying, { track: 'Late Night Drive', artist: 'lofi girl', url: 'https://soundcloud.com/lofi/late-night-drive', source: 'soundcloud' });
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.nowPlaying.source, 'soundcloud');
    assert.equal((await alice.post('/api/me/playing', { playing: false })).status, 200);
    assert.equal((await bob.get('/api/profile/Alice')).json.profile.nowPlaying, null, 'it clears when they stop');
});

test('music search finds Audius songs and shares them as now playing', async t => {
    const { AudiusSearch } = require('../audius.js');
    const calls = [];
    const fakeFetch = async url => {
        calls.push(url);
        const parsed = new URL(url);
        assert.equal(parsed.origin + parsed.pathname, 'https://api.audius.co/v1/tracks/search');
        assert.equal(parsed.searchParams.get('app_name'), 'Orbit');
        return new Response(JSON.stringify({ data: [
            { id: 'D7KyD', title: 'Late Night Drive', user: { name: 'lofi girl', handle: 'lofigirl' }, permalink: '/lofigirl/late-night-drive',
                artwork: { '150x150': 'https://creatornode.audius.co/content/abc/150x150.jpg' }, duration: 185, is_streamable: true },
            { id: 'Gated1', title: 'Members only', user: { name: 'x' }, permalink: '/x/y', is_stream_gated: true },
            { id: 'bad id!', title: 'Broken', user: { name: 'y' } },
            { id: 'Q2w3e', title: 'Odd art', user: { handle: 'oddone' }, permalink: 'javascript:alert(1)', artwork: { '150x150': 'http://insecure/a.jpg' } }
        ] }));
    };
    const musicSearch = new AudiusSearch({ fetchImpl: fakeFetch });
    const { baseUrl } = await startServer(t, () => {}, { musicSearch });
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const page = await fetch(baseUrl);
    assert.match(page.headers.get('content-security-policy'), /media-src [^;]*https:/);
    assert.equal((await alice.get('/api/music')).json.searchEnabled, true);
    const found = await alice.get('/api/music/search?q=late%20night');
    assert.equal(found.status, 200);
    assert.deepEqual(found.json.results, [
        { id: 'D7KyD', title: 'Late Night Drive', artist: 'lofi girl', url: 'https://audius.co/lofigirl/late-night-drive',
            artwork: 'https://creatornode.audius.co/content/abc/150x150.jpg', duration: 185, stream: 'https://api.audius.co/v1/tracks/D7KyD/stream?app_name=Orbit' },
        { id: 'Q2w3e', title: 'Odd art', artist: 'oddone', url: null, artwork: null, duration: null, stream: 'https://api.audius.co/v1/tracks/Q2w3e/stream?app_name=Orbit' }
    ], 'gated songs and bad ids are dropped, links and art are checked');
    assert.equal(new URL(calls.at(-1)).searchParams.get('query'), 'late night');
    await alice.get('/api/music/search?q=Late%20Night');
    assert.equal(calls.length, 1, 'repeat searches come from the cache');
    assert.deepEqual((await alice.get('/api/music/search?q=a')).json.results, [], 'one letter is too short to search');

    assert.equal((await alice.post('/api/me/playing', { playing: true, source: 'audius', id: 'bad id!', track: 'x', artist: 'y' })).status, 400);
    assert.equal((await alice.post('/api/me/playing', { playing: true, source: 'audius', id: 'D7KyD', track: 'Late Night Drive', artist: 'lofi girl', url: 'https://evil.example/x' })).status, 400);
    assert.equal((await alice.post('/api/me/playing', { playing: true, source: 'audius', id: 'D7KyD', track: 'Late Night Drive', artist: 'lofi girl', url: 'https://audius.co/lofigirl/late-night-drive' })).status, 200);
    const entry = (await bob.get('/api/users')).json.users.find(user => user.username === 'Alice');
    assert.deepEqual(entry.nowPlaying, {
        track: 'Late Night Drive', artist: 'lofi girl', url: 'https://audius.co/lofigirl/late-night-drive', source: 'audius',
        id: 'D7KyD', stream: 'https://api.audius.co/v1/tracks/D7KyD/stream?app_name=Orbit'
    });
});

test('two-factor sign-in, recovery codes and signed-in sessions', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const setup = await alice.post('/api/security/totp/setup');
    assert.equal(setup.status, 200);
    assert.match(setup.json.uri, /^otpauth:\/\/totp\/Orbit%3AAlice\?secret=/);
    assert.match(setup.json.qr, /^data:image\/svg\+xml;base64,/);
    const secret = setup.json.secret.replace(/\s/g, '');
    assert.equal((await alice.post('/api/security/totp/enable', { code: '000000' })).status, 400);
    const enabled = await alice.post('/api/security/totp/enable', { code: plus.totpCode(secret) });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json.recoveryCodes.length, 8);
    assert.equal(state.accounts.get('alice').totp.secret, secret);
    assert.equal((await alice.get('/api/profile/alice')).json.profile.totp, undefined, 'secret never leaves the server');

    const login = async () => (await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1' },
        body: JSON.stringify({ identifier: 'alice', password: PASSWORD })
    }));
    const first = await login();
    const firstBody = await first.json();
    assert.equal(first.headers.get('set-cookie'), null, 'no session before the second step');
    assert.equal(firstBody.needsTotp, true);
    const step = (token, code) => fetch(`${baseUrl}/api/auth/totp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1' },
        body: JSON.stringify({ token, code })
    });
    assert.equal((await step(firstBody.totpToken, '123456')).status, 401);
    // Enabling consumed the current step, so the next login needs a later code.
    const nextCode = plus.totpCode(secret, Date.now() + 30000);
    const ok = await step(firstBody.totpToken, nextCode);
    assert.equal(ok.status, 200);
    const phone = client(baseUrl, ok.headers.get('set-cookie').split(';')[0]);
    assert.equal((await phone.get('/api/profile/me')).status, 200);
    assert.equal((await step(firstBody.totpToken, nextCode)).status, 401, 'the token is single use');

    const second = await (await login()).json();
    assert.equal((await step(second.totpToken, nextCode)).status, 401, 'a used code cannot be replayed');
    const recovery = await step(second.totpToken, enabled.json.recoveryCodes[0]);
    assert.equal(recovery.status, 200);
    assert.equal((await recovery.json()).recoveryCodesLeft, 7);

    const sessions = await alice.get('/api/security/sessions');
    assert.equal(sessions.json.sessions.length, 3);
    assert.equal(sessions.json.sessions[0].current, true);
    assert.ok(sessions.json.sessions.some(item => item.device === 'Safari on iOS'));
    const other = sessions.json.sessions.find(item => !item.current);
    assert.equal((await alice.del(`/api/security/sessions/${other.id}`)).status, 200);
    const revoked = await alice.post('/api/security/sessions/revoke-others');
    assert.equal(revoked.json.revoked, 1);
    assert.equal((await phone.get('/api/profile/me')).status, 401);

    assert.equal((await alice.post('/api/security/totp/disable', { code: 'bad' })).status, 400);
    assert.equal((await alice.post('/api/security/totp/disable', { code: enabled.json.recoveryCodes[1] })).status, 200);
    assert.equal(state.accounts.get('alice').totp, null);
    const plain = await login();
    assert.ok(plain.headers.get('set-cookie'), 'normal sign-in again');
});

test('TOTP matches the RFC 6238 test vector', () => {
    const secret = plus.base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(plus.totpCode(secret, 59 * 1000), '287082');
    assert.equal(plus.totpCode(secret, 1111111109 * 1000), '081804');
    assert.equal(plus.verifyTotp(secret, '081804', 1111111109 * 1000), Math.floor(1111111109 / 30));
    assert.equal(plus.verifyTotp(secret, '081804', 1111111109 * 1000, Math.floor(1111111109 / 30)), null);
    assert.deepEqual(plus.base32Decode(secret), Buffer.from('12345678901234567890'));
});

test('auto-moderation blocks words, new-account links and spam, and logs it', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    assert.equal((await alice.get('/api/community/automod')).status, 403);
    const saved = await dev.put('/api/community/automod', { blockedWords: ['Badword'], spamMessages: 3, spamWindowSeconds: 10 });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json.automod.blockedWords, ['badword']);
    assert.equal((await dev.put('/api/community/automod', { spamMessages: 1 })).status, 400);

    const blocked = await say(alice, 'general', 'this has a BADWORD in it');
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.code, 'AUTOMOD');
    assert.equal((await say(alice, 'general', 'badwordish is fine')).status, 201, 'whole words only');
    assert.equal((await alice.post('/api/dms', { recipient: 'solosinned', content: 'badword' })).status, 400, 'DMs are checked too');

    const link = await say(alice, 'general', 'see https://example.com');
    assert.equal(link.status, 403);
    age(state, 'alice');
    assert.equal((await say(alice, 'general', 'see https://example.com')).status, 201);
    assert.equal((await say(dev, 'general', 'staff can say badword')).status, 201, 'staff are exempt');

    state.spamTracker.clear();
    let last;
    for (let index = 0; index < 4; index += 1) last = await say(alice, 'general', `spam ${index}`);
    assert.equal(last.status, 429);
    assert.ok(state.accounts.get('alice').muteUntil > Date.now());
    assert.equal((await say(alice, 'general', 'still here?')).status, 403);
    assert.ok(state.messages.get('general').some(message => message.kind === 'system' && /muted for 10 minutes/.test(message.content)));

    const audit = await dev.get('/api/community/audit');
    assert.equal(audit.status, 200);
    const actions = audit.json.items.map(item => item.action);
    assert.ok(actions.includes('automod.spam'));
    assert.ok(actions.includes('automod.blocked-word'));
    assert.ok(actions.includes('automod.update'));
    assert.equal((await dev.get('/api/community/audit?action=automod.spam')).json.items.length, 1);
});

test('staff actions and moderator deletes land in the audit log', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const posted = await say(alice, 'general', 'delete me');
    assert.equal((await dev.post('/api/admin/accounts/alice', { action: 'warn', reason: 'Be nice' })).status, 200);
    assert.equal((await dev.del(`/api/messages/${posted.json.message.id}?channel=general`)).status, 200);
    const audit = await dev.get('/api/community/audit');
    const [deleted, warned] = audit.json.items;
    assert.equal(deleted.action, 'message.delete');
    assert.equal(deleted.target, 'Alice');
    assert.match(deleted.details, /delete me/);
    assert.equal(warned.action, 'member.warn');
    assert.equal(warned.details, 'Be nice');
});

test('custom emoji and stickers are uploaded by staff and served as images', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    assert.equal((await alice.post('/api/community/emoji', { name: 'wave', image: PNG })).status, 403);
    assert.equal((await dev.post('/api/community/emoji', { name: 'Bad Name', image: PNG })).status, 400);
    assert.equal((await dev.post('/api/community/emoji', { name: 'wave', image: 'data:image/png;base64,AAAA' })).status, 400);
    const added = await dev.post('/api/community/emoji', { name: 'wave', image: PNG });
    assert.equal(added.status, 201);
    assert.match(added.json.emoji[0].url, /^\/emoji\/wave\?v=\d+$/);
    assert.equal((await dev.post('/api/community/emoji', { name: 'wave', image: PNG })).status, 409);

    const image = await fetch(`${baseUrl}/emoji/wave`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${baseUrl}/emoji/missing`)).status, 404);

    const sticker = await dev.post('/api/community/stickers', { name: 'Party cat', image: PNG });
    const stickerId = sticker.json.stickers[0].id;
    const sent = await alice.post('/api/messages', { channel: 'general', content: '', sticker: stickerId });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.json.message.sticker, { id: stickerId, name: 'Party cat' });
    assert.equal((await say(alice, 'general', '', { sticker: 999 })).status, 400);
    const dm = await say(alice, 'general', '');
    assert.equal(dm.status, 400, 'empty messages still fail');
    assert.equal((await alice.post('/api/dms', { recipient: 'solosinned', content: '', sticker: stickerId })).status, 201);
    assert.equal((await fetch(`${baseUrl}/stickers/${stickerId}`)).status, 200);
    assert.equal((await dev.del('/api/community/emoji/wave')).status, 200);
    assert.equal((await fetch(`${baseUrl}/emoji/wave`)).status, 404);
});

test('link previews only reach public addresses', async t => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
        '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', 'not-an-ip']) {
        assert.equal(plus.isPrivateAddress(address), true, address);
    }
    for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8']) {
        assert.equal(plus.isPrivateAddress(address), false, address);
    }
    const lookupLocal = async () => [{ address: '127.0.0.1', family: 4 }];
    await assert.rejects(plus.fetchLinkPreview('http://sneaky.example/', { lookup: lookupLocal }), /Blocked/);
    await assert.rejects(plus.fetchLinkPreview('http://localhost:3000/'), /Unsupported|Blocked/);
    await assert.rejects(plus.fetchLinkPreview('http://user:pw@example.com/'), /Unsupported/);

    // A real local server proves the fetch path refuses loopback even when asked directly.
    const local = http.createServer((req, res) => res.end('<title>secret</title>'));
    await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
    t.after(() => local.close());
    await assert.rejects(plus.fetchLinkPreview(`http://127.0.0.1:${local.address().port}/`));

    const parsed = plus.parsePreview(`<html><head><meta property="og:title" content="Hello &amp; welcome">
        <meta name="description" content="A page"><meta property="og:image" content="/cover.png">
        <meta property="og:site_name" content="Example"></head></html>`, 'https://example.com/post');
    assert.deepEqual(parsed, { url: 'https://example.com/post', title: 'Hello & welcome', description: 'A page', image: 'https://example.com/cover.png', site: 'Example' });
    assert.equal(plus.parsePreview('<p>nothing</p>', 'https://example.com/'), null);

    const calls = [];
    const { baseUrl } = await startServer(t, state => {
        state.linkPreviewFetcher = async url => {
            calls.push(url);
            return { url, title: 'Example', description: '', image: null, site: 'example.com' };
        };
    });
    const alice = await join(baseUrl, 'Alice');
    const preview = await alice.get(`/api/link-preview?url=${encodeURIComponent('https://example.com/a#frag')}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.preview.title, 'Example');
    await alice.get(`/api/link-preview?url=${encodeURIComponent('https://example.com/a')}`);
    assert.deepEqual(calls, ['https://example.com/a'], 'cached and fragment-insensitive');
    assert.equal((await alice.get('/api/link-preview?url=javascript:alert(1)')).status, 400);
});

test('forum posts need a title and known tags; media gallery lists images', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    state.accounts.get('alice').xp = 1500;
    const bob = await join(baseUrl, 'Bob');
    const channels = await alice.get('/api/channels');
    assert.equal(channels.json.channels.find(channel => channel.id === 'forum').forum, true);
    assert.equal((await say(alice, 'forum', 'no title')).status, 400);
    assert.equal((await say(alice, 'forum', 'body', { forumPost: { title: 'Hi there', tags: ['made-up'] } })).status, 400);
    const post = await say(alice, 'forum', 'What should we build next?', { forumPost: { title: 'Next project', tags: ['idea', 'discussion'] } });
    assert.equal(post.status, 201);
    assert.deepEqual(post.json.message.forum, { title: 'Next project', tags: ['idea', 'discussion'] });
    const reply = await say(bob, 'forum', 'A game!', { replyToId: post.json.message.id });
    assert.equal(reply.status, 201, 'replies do not need a title');
    assert.equal(reply.json.message.forum, undefined);

    await say(alice, 'general', 'look', { image: PNG });
    await say(alice, 'general', 'text only');
    const media = await bob.get('/api/media?channel=general');
    assert.equal(media.status, 200);
    assert.equal(media.json.items.length, 1);
    assert.match(media.json.items[0].image, /^\/media\/msg\/c\/general\/\d+\?v=\w+$/);
    assert.equal((await bob.get('/api/media?channel=private-000000000000')).status, 404);
});

test('watch parties sync a YouTube video and only the host or staff can control them', async t => {
    assert.equal(plus.youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'dQw4w9WgXcQ');
    assert.equal(plus.youtubeId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(plus.youtubeId('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(plus.youtubeId('https://evil.example/watch?v=dQw4w9WgXcQ'), null);
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    assert.equal((await alice.post('/api/watch', { channel: 'general', action: 'start', url: 'https://example.com' })).status, 400);
    const started = await alice.post('/api/watch', { channel: 'general', action: 'start', url: 'https://youtu.be/dQw4w9WgXcQ' });
    assert.equal(started.status, 200);
    assert.equal(started.json.watch.videoId, 'dQw4w9WgXcQ');
    assert.equal((await bob.post('/api/watch', { channel: 'general', action: 'pause' })).status, 403);
    assert.equal((await bob.post('/api/watch', { channel: 'general', action: 'start', url: 'dQw4w9WgXcQ' })).status, 409);
    const seek = await alice.post('/api/watch', { channel: 'general', action: 'seek', position: 42 });
    assert.equal(seek.json.watch.position, 42);
    const paused = await alice.post('/api/watch', { channel: 'general', action: 'pause' });
    assert.equal(paused.json.watch.paused, true);
    const seen = await bob.get('/api/watch?channel=general&viewing=1');
    assert.equal(seen.json.watch.viewers, 2);
    assert.ok(seen.json.watch.position >= 42 && seen.json.watch.position < 43);
    assert.equal((await alice.post('/api/watch', { channel: 'vortex-global', action: 'start', url: 'dQw4w9WgXcQ' })).status, 400);
    assert.equal((await alice.post('/api/watch', { channel: 'general', action: 'stop' })).json.watch, null);
});

test('live events stream message, DM and typing pings', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(`${baseUrl}/api/live`, { headers: { Cookie: bob.cookie }, signal: controller.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const waitFor = async pattern => {
        const deadline = Date.now() + 3000;
        while (!pattern.test(buffer)) {
            if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern}: ${buffer}`);
            const { value } = await reader.read();
            buffer += decoder.decode(value, { stream: true });
        }
    };
    await waitFor(/event: ready/);
    await say(alice, 'general', 'ping');
    await waitFor(/event: messages\ndata: {"channel":"general"}/);
    await alice.post('/api/dms', { recipient: 'Bob', content: 'psst' });
    await waitFor(/event: dm\ndata: {"from":"Alice"}/);
    await alice.post('/api/typing', { channel: 'general', typing: true });
    await waitFor(/event: typing\ndata: {"channel":"general","users":\["Alice"\]}/);
    assert.equal((await fetch(`${baseUrl}/api/live`)).status, 401);
});

test('push notifications go to saved devices for DMs and mentions when Orbit is closed', async t => {
    const sent = [];
    const { baseUrl } = await startServer(t, state => {
        state.pushSender = async (_state, subscription, payload) => sent.push({ endpoint: subscription.endpoint, payload });
    });
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    assert.equal((await bob.get('/api/push/key')).json.publicKey, 'test-key');
    const keys = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
    assert.equal((await bob.post('/api/push/subscribe', { subscription: { endpoint: 'https://127.0.0.1/push', keys } })).status, 400, 'only real push services');
    assert.equal((await bob.post('/api/push/subscribe', { subscription: { endpoint: 'https://evil.example/push', keys } })).status, 400);
    const ok = await bob.post('/api/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys } });
    assert.equal(ok.json.devices, 1);

    await alice.post('/api/dms', { recipient: 'Bob', content: 'are you around?' });
    await say(alice, 'general', 'hey @bob look at this');
    await say(alice, 'general', 'no mention here');
    await sleep(20);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].payload, { title: 'Alice', body: 'are you around?', url: '/?dm=Alice', tag: 'dm-alice' });
    assert.equal(sent[1].payload.title, 'Alice in #general');
    assert.match(sent[1].payload.url, /^\/\?channel=general&message=\d+$/);

    const controller = new AbortController();
    const live = await fetch(`${baseUrl}/api/live`, { headers: { Cookie: bob.cookie }, signal: controller.signal });
    assert.equal(live.status, 200);
    await alice.post('/api/dms', { recipient: 'Bob', content: 'you are online now' });
    await sleep(20);
    assert.equal(sent.length, 2, 'no push while Orbit is open');
    controller.abort();

    await bob.post('/api/push/unsubscribe', {});
    await sleep(320);
    await alice.post('/api/dms', { recipient: 'Bob', content: 'one more' });
    await sleep(20);
    assert.equal(sent.length, 2);
});

test('installable app files are served and the page allows YouTube embeds', async t => {
    const { baseUrl } = await startServer(t);
    const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    const body = await manifest.json();
    assert.equal(body.display, 'standalone');
    assert.equal(body.icons.length, 3);
    for (const icon of body.icons) assert.equal((await fetch(`${baseUrl}${icon.src}`)).headers.get('content-type'), 'image/png');
    const worker = await fetch(`${baseUrl}/sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type'), /javascript/);
    assert.match(await worker.text(), /addEventListener\('push'/);
    const page = await fetch(`${baseUrl}/`);
    assert.match(page.headers.get('content-security-policy'), /frame-src https:\/\/www\.youtube-nocookie\.com/);
});

test('backups leave out 2FA secrets and push keys', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    state.accounts.get('solosinned').totp = { enabled: true, secret: 'SECRET', recoveryHashes: [] };
    state.extras.plus.vapid = { publicKey: 'pub-key-value', privateKey: 'priv-key-value' };
    const backup = await dev.get('/api/community/backup');
    const text = JSON.stringify(backup.json);
    assert.ok(!text.includes('SECRET'));
    assert.ok(!text.includes('priv-key-value'));
    assert.equal(backup.json.accounts[0].totpEnabled, true);
});

test('sign-ins survive a restart and a rank change, and are stored only as hashes', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-sessions-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const userStorePath = path.join(directory, 'users.json');
    const open = async () => {
        const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
        return { server, base: `http://127.0.0.1:${server.address().port}` };
    };
    const close = server => new Promise(resolve => server.close(resolve));
    const register = async (base, username) => {
        const response = await fetch(`${base}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, email: `${username}@example.com`, password: PASSWORD })
        });
        assert.equal(response.status, 201);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const who = async (base, cookie) => (await (await fetch(`${base}/api/session`, { headers: { cookie } })).json()).user?.name || null;

    let { server, base } = await open();
    const developer = await register(base, 'solosinned');
    const member = await register(base, 'memberone');
    const other = await register(base, 'membertwo');
    const change = await fetch(`${base}/api/admin/accounts/memberone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: developer },
        body: JSON.stringify({ action: 'role', role: 'moderator' })
    });
    assert.equal(change.status, 200);
    assert.deepEqual([await who(base, developer), await who(base, member), await who(base, other)], ['solosinned', 'memberone', 'membertwo']);
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: other }, body: '{}' });
    await close(server);

    const saved = await fs.readFile(`${userStorePath}.sessions.json`, 'utf8');
    for (const cookie of [developer, member, other]) assert.ok(!saved.includes(cookie.split('=')[1]), 'raw session tokens are never written');
    assert.equal(Object.keys(JSON.parse(saved)).length, 2);

    ({ server, base } = await open());
    t.after(() => close(server));
    assert.equal(await who(base, developer), 'solosinned');
    assert.equal(await who(base, member), 'memberone');
    assert.equal(await who(base, other), null, 'signing out stays signed out after a restart');
    assert.equal(await who(base, 'chat_session=not-a-real-token'), null);
});

test('the page and member list are compressed and revalidated so polling stays cheap', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const page = await fetch(baseUrl, { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(page.headers.get('content-encoding'), 'br');
    assert.match(await page.text(), /<html/);
    const etag = page.headers.get('etag');
    assert.ok(etag);
    assert.equal((await fetch(baseUrl, { headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag } })).status, 304);

    const first = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: alice.cookie } });
    const usersEtag = first.headers.get('etag');
    assert.ok(usersEtag);
    assert.equal((await first.json()).users[0].username, 'Alice');
    const again = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: alice.cookie, 'If-None-Match': usersEtag } });
    assert.equal(again.status, 304, 'an unchanged member list is not sent again');
    await alice.put('/api/profile/me', { bio: 'hello there' });
    const changed = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: alice.cookie, 'If-None-Match': usersEtag } });
    assert.equal(changed.status, 200, 'a profile change shows right away');
    assert.notEqual(changed.headers.get('etag'), usersEtag);
});

test('new staff ranks each get their own powers and only act on lower ranks', async t => {
    const { baseUrl, state } = await startServer(t);
    const names = ['Cora', 'Manny', 'Hedda', 'Senna', 'Trina', 'Moss', 'Patty', 'Quinn'];
    const api = {};
    for (const name of names) api[name] = await join(baseUrl, name);
    const setRole = (name, role) => { state.accounts.get(name.toLowerCase()).role = role; };
    setRole('Cora', 'coowner'); setRole('Manny', 'manager'); setRole('Hedda', 'headmod');
    setRole('Senna', 'seniormod'); setRole('Trina', 'trialmod'); setRole('Moss', 'moderator');
    const act = (who, target, body) => api[who].post(`/api/staff/members/${target}`, body);
    const mute = minutes => ({ action: 'mute', minutes, reason: 'Please calm down.', channel: 'general' });

    // Trial mods: warn and short mutes only.
    assert.equal((await act('Trina', 'Patty', { action: 'warn', reason: 'First warning.' })).status, 200);
    assert.equal((await act('Trina', 'Patty', mute(1440))).status, 403, 'trial mods mute for an hour at most');
    assert.equal((await act('Trina', 'Patty', mute(60))).status, 200);
    assert.equal((await act('Trina', 'Patty', { action: 'unmute' })).status, 403);
    assert.equal((await act('Trina', 'Moss', { action: 'warn', reason: 'Nope.' })).status, 403, 'not on higher ranks');
    // Moderators unmute; senior mods time out; head mods ghost.
    assert.equal((await act('Moss', 'Patty', { action: 'unmute' })).status, 200);
    assert.equal((await act('Moss', 'Patty', { action: 'timeout', minutes: 10, reason: 'Break time.', channel: 'general' })).status, 403);
    assert.equal((await act('Senna', 'Patty', { action: 'timeout', minutes: 10, reason: 'Break time.', channel: 'general' })).status, 200);
    assert.equal((await act('Senna', 'Patty', { action: 'ghost', minutes: 10, reason: 'Hidden.', channel: 'general' })).status, 403);
    assert.equal((await act('Hedda', 'Patty', { action: 'ghost', minutes: 10, reason: 'Hidden.', channel: 'general' })).status, 200);
    assert.equal((await act('Hedda', 'Patty', { action: 'ban' })).status, 403);
    assert.equal((await act('Hedda', 'Senna', { action: 'warn', reason: 'Staff can be warned.' })).status, 200);
    // Managers ban and hand out ranks below their own.
    assert.equal((await act('Manny', 'Quinn', { action: 'role', role: 'trialmod' })).status, 200);
    assert.equal(state.accounts.get('quinn').role, 'trialmod');
    assert.equal((await act('Manny', 'Quinn', { action: 'role', role: 'manager' })).status, 400, 'not up to their own rank');
    assert.equal((await act('Manny', 'Patty', { action: 'ban' })).status, 200);
    assert.equal(state.accounts.get('patty').banned, true);
    assert.equal((await act('Manny', 'Cora', { action: 'warn', reason: 'Nope.' })).status, 403);
    // Co-owners use owner tools but can't touch owners or make co-owners.
    assert.equal((await api.Cora.get('/api/admin/accounts')).status, 200);
    assert.equal((await api.Cora.post('/api/admin/accounts/quinn', { action: 'role', role: 'manager' })).status, 200);
    assert.equal((await api.Cora.post('/api/admin/accounts/quinn', { action: 'role', role: 'coowner' })).status, 400);
    assert.equal((await api.Manny.get('/api/admin/accounts')).status, 403);
    // Every staff rank can see reports; members can't.
    assert.equal((await api.Trina.get('/api/reports')).status, 200);
    const member = await join(baseUrl, 'Regular');
    assert.equal((await member.get('/api/reports')).status, 403);
    // The member list carries the new rank names.
    const users = (await api.Trina.get('/api/users')).json;
    const roles = Object.fromEntries([...users.users, ...users.offlineUsers].map(user => [user.username, user.role]));
    assert.equal(roles.Hedda, 'headmod');
});

test('developers can reset a member password without seeing the old one', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devin');
    const owner = await join(baseUrl, 'Olive');
    const alice = await join(baseUrl, 'Alice');
    const other = await join(baseUrl, 'Otherdev');
    state.accounts.get('devin').role = 'developer';
    state.accounts.get('olive').role = 'owner';
    state.accounts.get('otherdev').role = 'developer';
    const oldHash = state.accounts.get('alice').passwordHash;
    // The admin account list never includes password data.
    const listed = (await dev.get('/api/admin/accounts')).json.accounts.find(account => account.username === 'Alice');
    assert.equal(listed.passwordHash, undefined);
    assert.equal(listed.salt, undefined);
    assert.equal((await owner.post('/api/admin/accounts/alice', { action: 'password' })).status, 403);
    assert.equal((await dev.post('/api/admin/accounts/otherdev', { action: 'password' })).status, 403);
    assert.equal((await dev.post('/api/admin/accounts/devin', { action: 'password' })).status, 403);
    assert.equal((await dev.post('/api/admin/accounts/alice', { action: 'password', password: 'short' })).status, 400);
    const generated = await dev.post('/api/admin/accounts/alice', { action: 'password' });
    assert.equal(generated.status, 200);
    assert.equal(generated.json.generated, true);
    assert.match(generated.json.password, /^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
    assert.notEqual(state.accounts.get('alice').passwordHash, oldHash);
    // Alice was signed out, and only the new password works.
    assert.equal((await alice.get('/api/me')).status, 401);
    const login = password => fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Alice', username: 'Alice', password })
    });
    assert.equal((await login(PASSWORD)).status, 401);
    assert.equal((await login(generated.json.password)).status, 200);
    const chosen = await dev.post('/api/admin/accounts/alice', { action: 'password', password: 'brand-new-pass-1' });
    assert.equal(chosen.status, 200);
    assert.equal(chosen.json.generated, false);
    assert.equal((await login('brand-new-pass-1')).status, 200);
    // Staff panel can't do it either.
    assert.equal((await owner.post('/api/staff/members/alice', { action: 'password' })).status, 403);
});

test('developers can see possible alt accounts by shared device or network', async t => {
    const { baseUrl, state } = await startServer(t);
    const reg = async (username, { device, ip }) => {
        const response = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `orbit_device=${device}`, 'X-Forwarded-For': ip },
            body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
        });
        assert.equal(response.status, 201, username);
        const cookie = `${response.headers.get('set-cookie').split(';')[0]}; orbit_device=${device}`;
        const get = url => fetch(`${baseUrl}${url}`, { headers: { Cookie: cookie, 'X-Forwarded-For': ip } });
        await get('/api/me');
        return { get };
    };
    const deviceA = 'a'.repeat(32);
    const dev = await reg('Devin', { device: 'd'.repeat(32), ip: '10.0.0.1' });
    state.accounts.get('devin').role = 'developer';
    await reg('Mainacct', { device: deviceA, ip: '10.0.0.2' });
    await reg('Altacct', { device: deviceA, ip: '10.0.0.3' });
    const sibling = await reg('Sibling', { device: 'b'.repeat(32), ip: '10.0.0.2' });
    // A busy network (like a school) doesn't link anyone.
    for (let i = 0; i < 7; i++) await reg(`Student${i}`, { device: require('node:crypto').randomBytes(16).toString('hex'), ip: '10.9.9.9' });
    // Let the batched save run so it doesn't race test cleanup.
    await new Promise(resolve => setTimeout(resolve, 5300));
    // The page load hands out a device cookie.
    const page = await fetch(`${baseUrl}/`);
    assert.match(page.headers.get('set-cookie') || '', /orbit_device=[a-f0-9]{32}/);

    const result = await (await dev.get('/api/admin/alts')).json();
    const main = result.alts.Mainacct;
    assert.ok(main.find(alt => alt.username === 'Altacct' && alt.device && !alt.network));
    assert.ok(main.find(alt => alt.username === 'Sibling' && alt.network && !alt.device));
    assert.ok(result.alts.Altacct.find(alt => alt.username === 'Mainacct'));
    assert.equal(result.alts.Student0, undefined);
    assert.equal(result.alts.Devin, undefined);
    // Raw IPs are never stored, only keyed hashes.
    assert.ok(!JSON.stringify(state.accounts.get('mainacct').altSignals).includes('10.0.0.2'));
    // Only developers can look, and alt data never shows up publicly.
    assert.equal((await sibling.get('/api/admin/alts')).status, 403);
    const users = await (await sibling.get('/api/users')).text();
    assert.ok(!users.includes('altSignals'));
    const profile = await (await sibling.get('/api/users/Mainacct')).text();
    assert.ok(!profile.includes('altSignals'));
});

test('the staff channel is only for staff', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const mod = await join(baseUrl, 'Modder');
    age(state, 'alice');
    age(state, 'modder');
    state.accounts.get('modder').role = 'trialmod';
    const memberChannels = (await alice.get('/api/channels')).json.channels.map(item => item.id);
    assert.ok(!memberChannels.includes('staff'));
    const staffChannels = (await mod.get('/api/channels')).json.channels;
    assert.ok(staffChannels.find(item => item.id === 'staff')?.staffOnly);
    assert.equal((await say(mod, 'staff', 'secret staff plans')).status, 201);
    assert.equal((await say(alice, 'staff', 'let me in')).status === 201, false);
    assert.notEqual((await alice.get('/api/messages?channel=staff')).status, 200);
    const modView = await mod.get('/api/messages?channel=staff');
    assert.ok(modView.json.messages.some(item => item.content === 'secret staff plans'));
    const search = JSON.stringify((await alice.get('/api/search?q=secret')).json);
    assert.ok(!search.includes('secret staff plans'));
    const unread = JSON.stringify((await alice.get('/api/unread')).json || {});
    assert.ok(!unread.includes('"staff"'));
});

test('shop decorations must be bought before wearing them', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const dev = await join(baseUrl, 'Devon');
    state.accounts.get('devon').role = 'developer';
    // Free decorations still work.
    assert.equal((await alice.put('/api/profile/me', { decoration: 'discord-decoration-2' })).status, 200);
    const shop = (await alice.get('/api/shop')).json;
    const web = shop.items.find(item => item.id === 'deco-8');
    assert.equal(web.decoration, 'discord-decoration-8');
    const locked = await alice.put('/api/profile/me', { decoration: 'discord-decoration-8' });
    assert.equal(locked.status, 403);
    assert.equal((await dev.put('/api/profile/me', { decoration: 'discord-decoration-8' })).status, 200, 'developers wear anything');
    state.accounts.get('alice').xp = web.cost + 100;
    const bought = await alice.post('/api/shop/buy', { item: 'deco-8' });
    assert.equal(bought.status, 200);
    assert.equal(bought.json.equipped.decoration, 'deco-8');
    assert.equal(state.accounts.get('alice').decoration, 'discord-decoration-8');
    assert.equal((await alice.put('/api/profile/me', { decoration: 'none' })).status, 200);
    assert.equal((await alice.put('/api/profile/me', { decoration: 'discord-decoration-8' })).status, 200);
    assert.equal((await alice.post('/api/shop/equip', { slot: 'decoration', item: null })).status, 200);
    assert.equal(state.accounts.get('alice').decoration, 'none');
});

test('every staff rank deletes messages from lower ranks only, and replies count as mentions', async t => {
    const { baseUrl, state } = await startServer(t);
    const trina = await join(baseUrl, 'Trina');
    const tess = await join(baseUrl, 'Tess');
    const moss = await join(baseUrl, 'Moss');
    const patty = await join(baseUrl, 'Patty');
    state.accounts.get('trina').role = 'trialmod';
    state.accounts.get('tess').role = 'trialmod';
    state.accounts.get('moss').role = 'moderator';
    const pause = () => new Promise(resolve => setTimeout(resolve, 1100));
    const memberMessage = (await say(patty, 'general', 'member message')).json.message;
    const peerMessage = (await say(tess, 'general', 'peer message')).json.message;
    const higherMessage = (await say(moss, 'general', 'moderator message')).json.message;
    const remove = (api, message) => api.del(`/api/messages/${message.id}?channel=general`);
    assert.equal((await remove(trina, memberMessage)).status, 200, 'trial mods delete member messages');
    assert.equal((await remove(trina, peerMessage)).status, 403, 'not the same rank');
    assert.equal((await remove(trina, higherMessage)).status, 403, 'not higher ranks');
    assert.equal((await remove(moss, peerMessage)).status, 200, 'moderators delete trial mod messages');
    assert.equal((await remove(patty, higherMessage)).status, 403, 'members cannot delete others');

    // A reply to your message counts toward your unread mentions.
    await pause();
    const mine = (await say(patty, 'general', 'hello everyone')).json.message;
    await pause();
    await say(moss, 'general', 'hi back', { replyToId: mine.id });
    const unread = await patty.get('/api/unread');
    assert.equal(unread.json.channels.find(channel => channel.id === 'general').mentions, 1);
});

test('staff warnings pop up for the warned member until they acknowledge them', async t => {
    const { baseUrl, state } = await startServer(t);
    const moss = await join(baseUrl, 'Moss');
    const patty = await join(baseUrl, 'Patty');
    state.accounts.get('moss').role = 'moderator';
    assert.equal((await moss.post('/api/staff/members/patty', { action: 'warn', reason: 'Please stop spamming.' })).status, 200);
    const pending = (await patty.get('/api/me/plus')).json.warnings;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].reason, 'Please stop spamming.');
    assert.equal(pending[0].by, 'Moss');
    assert.equal((await moss.post(`/api/me/warnings/${pending[0].id}/seen`, {})).status, 200, 'others cannot clear it');
    assert.equal((await patty.get('/api/me/plus')).json.warnings.length, 1);
    assert.equal((await patty.post(`/api/me/warnings/${pending[0].id}/seen`, {})).status, 200);
    assert.equal((await patty.get('/api/me/plus')).json.warnings.length, 0);
    assert.equal(state.accounts.get('patty').warnings.length, 1, 'the staff record keeps the warning');
});

test('members pick a username glow effect and color for the member list', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    assert.equal((await alice.put('/api/profile/me', { memberGlow: { effect: 'sparkle', color: '#ff0000' } })).status, 400);
    assert.equal((await alice.put('/api/profile/me', { memberGlow: { effect: 'neon', color: 'red' } })).status, 400);
    const saved = await alice.put('/api/profile/me', { memberGlow: { effect: 'neon', color: '#FF00AA' } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json.profile.memberGlow, { effect: 'neon', color: '#ff00aa' });
    const users = (await alice.get('/api/users')).json;
    const me = [...users.users, ...users.offlineUsers].find(user => user.username === 'Alice');
    assert.deepEqual(me.memberGlow, { effect: 'neon', color: '#ff00aa' });
    assert.equal((await alice.put('/api/profile/me', { bio: 'unchanged glow' })).json.profile.memberGlow.effect, 'neon');
    assert.equal((await alice.put('/api/profile/me', { memberGlow: null })).json.profile.memberGlow, null);
});

test('members rearrange and hide the custom roles they were given', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const bob = await join(baseUrl, 'Bob');
    const saved = await dev.put('/api/community/custom-roles', { roles: [{ name: 'VIP' }, { name: 'Artist' }, { name: 'Helper' }] });
    const [vip, artist, helper] = saved.json.roles;
    await dev.put('/api/community/custom-roles/members/bob', { roles: [vip.id, artist.id, helper.id] });
    const put = body => bob.put('/api/me/custom-roles', body);
    assert.equal((await put({ order: [vip.id, artist.id], hidden: [] })).status, 400, 'must list every role');
    assert.equal((await put({ order: [vip.id, artist.id, 'role-000000000000'], hidden: [] })).status, 400);
    assert.equal((await put({ order: [helper.id, vip.id, artist.id], hidden: ['role-000000000000'] })).status, 400);
    assert.equal((await put({ order: [helper.id, vip.id, artist.id], hidden: [artist.id] })).status, 200);
    const profile = (await bob.get('/api/profile/bob')).json;
    assert.deepEqual((profile.profile || profile).customRoles, [helper.id, vip.id], 'own order, hidden role left out');
    assert.deepEqual((await bob.get('/api/me/plus')).json.myCustomRoles, { order: [helper.id, vip.id, artist.id], hidden: [artist.id] });
    // Owners still see every role, and changing them keeps the member's order.
    const listed = (await dev.get('/api/admin/accounts')).json.accounts.find(account => account.username === 'Bob');
    assert.deepEqual(listed.customRoles, [helper.id, vip.id, artist.id]);
    await dev.put('/api/community/custom-roles/members/bob', { roles: [vip.id, helper.id] });
    assert.deepEqual((await bob.get('/api/me/plus')).json.myCustomRoles, { order: [helper.id, vip.id], hidden: [] });
});

test('voice channels list who is in each call with their mic and screen-share state', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const rooms = (await alice.get('/api/voice/rooms')).json.rooms;
    assert.deepEqual(rooms.map(room => room.id), ['voice-lounge', 'voice-gaming', 'voice-chill']);
    assert.equal(rooms[0].limit, 25);
    assert.equal((await alice.post('/api/voice/join', { channel: 'voice-nope' })).status, 404);
    assert.equal((await alice.post('/api/voice/join', { channel: 'voice-lounge' })).status, 200);
    const bobJoin = await bob.post('/api/voice/join', { channel: 'voice-lounge', muted: true });
    assert.deepEqual(bobJoin.json.participants, ['Alice']);
    assert.equal((await alice.post('/api/voice/state', { channel: 'voice-lounge', sharing: true })).status, 200);
    const polled = (await bob.get('/api/voice?channel=voice-lounge&after=0')).json;
    assert.equal(polled.members[0].username, 'Alice');
    assert.equal(polled.members[0].sharing, true);
    const listed = (await bob.get('/api/voice/rooms')).json.rooms[0].members;
    assert.deepEqual(listed.map(member => [member.username, member.muted]), [['Alice', false], ['Bob', true]]);
    // Joining another call leaves the first one.
    assert.equal((await bob.post('/api/voice/join', { channel: 'voice-gaming' })).status, 200);
    const after = (await alice.get('/api/voice/rooms')).json.rooms;
    assert.deepEqual(after[0].members.map(member => member.username), ['Alice']);
    assert.deepEqual(after[1].members.map(member => member.username), ['Bob']);
    assert.equal((await bob.post('/api/voice/state', { channel: 'voice-lounge', muted: true })).status, 404);
});

test('DM and group calls ring the other people and tell the caller when declined', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const cara = await join(baseUrl, 'Cara');
    const sent = [];
    const original = plus.liveSend;
    plus.liveSend = (st, ids, event, data) => { sent.push({ ids, event, data }); return original(st, ids, event, data); };
    t.after(() => { plus.liveSend = original; });
    const room = 'dm:alice:bob';
    assert.equal((await cara.post('/api/voice/join', { channel: room })).status, 404, 'outsiders cannot join a DM call');
    assert.equal((await alice.post('/api/voice/join', { channel: 'dm:bob:alice' })).status, 404, 'room names are sorted');
    assert.equal((await alice.post('/api/voice/ring', { channel: room })).status, 400, 'join before ringing');
    assert.equal((await alice.post('/api/voice/join', { channel: room })).status, 200);
    const ring = await alice.post('/api/voice/ring', { channel: room });
    assert.equal(ring.json.ringing, 1);
    const call = sent.find(item => item.event === 'call');
    assert.deepEqual(call.ids, ['bob']);
    assert.equal(call.data.kind, 'dm');
    assert.equal(call.data.from, 'Alice');
    assert.equal((await bob.post('/api/voice/decline', { channel: room })).status, 200);
    assert.deepEqual(sent.find(item => item.event === 'callDeclined').ids, ['alice']);
    // Blocking stops calls.
    state.accounts.get('bob').blockedUsers = ['alice'];
    assert.equal((await bob.post('/api/voice/join', { channel: room })).status, 404);
    state.accounts.get('bob').blockedUsers = [];
    // Leaving an unanswered call stops the ringing.
    await alice.post('/api/voice/ring', { channel: room });
    await alice.post('/api/voice/leave', { channel: room });
    assert.deepEqual(sent.filter(item => item.event === 'callEnded').at(-1).ids, ['bob']);

    // Group calls ring every member who isn't already in the call.
    const group = await alice.post('/api/groups', { name: 'Trio', members: ['Bob', 'Cara'] });
    const groupId = (group.json.channel || group.json.group || group.json).id;
    assert.ok(groupId, `group created: ${JSON.stringify(group.json)}`);
    assert.equal((await alice.post('/api/voice/join', { channel: groupId })).status, 200);
    assert.equal((await bob.post('/api/voice/join', { channel: groupId })).status, 200);
    sent.length = 0;
    await alice.post('/api/voice/ring', { channel: groupId });
    const groupCall = sent.find(item => item.event === 'call');
    assert.deepEqual(groupCall.ids, ['cara']);
    assert.equal(groupCall.data.kind, 'group');
    assert.equal(groupCall.data.title, 'Trio');
});

test('senior mods and up give custom roles to lower ranks; senior mods pin; admins ban', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const senna = await join(baseUrl, 'Senna');
    const moss = await join(baseUrl, 'Moss');
    const hedda = await join(baseUrl, 'Hedda');
    const adam = await join(baseUrl, 'Adam');
    await join(baseUrl, 'Patty');
    const setRole = (name, role) => { state.accounts.get(name).role = role; };
    setRole('senna', 'seniormod'); setRole('moss', 'moderator'); setRole('hedda', 'headmod'); setRole('adam', 'admin');
    const [vip] = (await dev.put('/api/community/custom-roles', { roles: [{ name: 'VIP' }] })).json.roles;
    const give = (api, who) => api.put(`/api/community/custom-roles/members/${who}`, { roles: [vip.id] });
    assert.equal((await give(moss, 'patty')).status, 403, 'moderators cannot');
    assert.equal((await give(senna, 'patty')).status, 200, 'senior mods can give to members');
    assert.deepEqual(state.accounts.get('patty').customRoles, [vip.id]);
    assert.equal((await give(senna, 'moss')).status, 200, 'and to lower staff');
    assert.equal((await give(senna, 'hedda')).status, 403, 'not to higher ranks');
    assert.equal((await senna.put('/api/community/custom-roles', { roles: [{ name: 'Nope' }] })).status, 403, 'only owners make roles');
    const staffList = (await senna.get('/api/staff/members')).json;
    const patty = (staffList.members || staffList.accounts || []).find(account => account.username === 'Patty');
    assert.deepEqual(patty.customRoles, [vip.id], 'staff panel shows their roles');
    // Pins: senior mods yes, moderators no.
    const posted = await say(moss, 'general', 'pin me');
    const pin = api => api.post(`/api/messages/${posted.json.message.id}/pin`, { channel: 'general' });
    assert.equal((await pin(moss)).status, 403);
    assert.equal((await pin(senna)).status, 200);
    assert.equal(state.messages.get('general').find(message => message.id === posted.json.message.id).pinned, true);
    // Admins can ban; head mods still can't.
    assert.equal((await hedda.post('/api/staff/members/patty', { action: 'ban' })).status, 403);
    assert.equal((await adam.post('/api/staff/members/patty', { action: 'ban' })).status, 200);
    assert.equal(state.accounts.get('patty').banned, true);
});
