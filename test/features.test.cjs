const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer, runScheduledWork } = require('../bot.js');
const features = require('../features.js');

const PASSWORD = 'safe-password-123';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer(t, options = {}) {
    const directory = options.directory || await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-features-'));
    const userStorePath = path.join(directory, 'users.json');
    if (!options.directory) t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = options.state || createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath, state, supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    // Keep message XP exact: no automatic daily/weekly events (like Double XP Day) in these tests.
    state.extras ||= {};
    state.extras.plus ||= {};
    state.extras.plus.calendar = { ...(state.extras.plus.calendar || {}), paused: true };
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state, directory, userStorePath, server };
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
        return { status: response.status, json, headers: response.headers };
    };
    return {
        get: url => call('GET', url),
        post: (url, body = {}) => call('POST', url, body),
        put: (url, body = {}) => call('PUT', url, body),
        patch: (url, body = {}) => call('PATCH', url, body),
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
    const cookie = response.headers.get('set-cookie').split(';')[0];
    return client(baseUrl, cookie);
}

async function say(api, channel, content, extra = {}) {
    await sleep(320);
    return api.post('/api/messages', { channel, content, ...extra });
}

test('awards XP with a cooldown, tracks streaks, and ranks the leaderboard', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');

    const first = await say(alice, 'general', 'hello');
    assert.equal(first.status, 201);
    assert.ok(first.json.progress.gained >= 15 && first.json.progress.gained <= 25);
    const second = await say(alice, 'general', 'again right away');
    assert.equal(second.json.progress.gained, 0, 'second message within a minute earns nothing');

    const account = state.accounts.get('alice');
    assert.equal(account.streak.count, 1);
    account.streak.lastDay = features.dayKey(Date.now() - 86400000, 'UTC');
    account.lastXpAt = 0;
    await say(alice, 'general', 'next day');
    assert.equal(account.streak.count, 2, 'consecutive day extends the streak');

    await say(bob, 'general', 'hi');
    const board = await alice.get('/api/leaderboard');
    assert.equal(board.status, 200);
    assert.equal(board.json.weekly[0].username, 'Alice');
    assert.equal(board.json.me.weeklyRank, 1);
    assert.equal(board.json.weekly.length, 2);

    const profile = await bob.get('/api/profile/alice');
    assert.equal(profile.json.profile.progress.streak, 2);
    assert.ok(profile.json.profile.progress.xp > 15);
});

test('level-up is reported when XP crosses a level threshold', () => {
    const account = { xp: 95 };
    const result = features.addXp(account, 10);
    assert.equal(result.levelUp, 1);
    assert.equal(features.levelForXp(99), 0);
    assert.equal(features.levelForXp(100), 1);
    assert.equal(features.levelForXp(300), 2);
});

test('runs chat commands with server-side randomness', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');

    const roll = await say(alice, 'general', '/roll 2d6');
    assert.equal(roll.status, 201);
    assert.match(roll.json.message.content, /^🎲 rolled 2d6: \d \+ \d = \d+$/);
    assert.equal(roll.json.message.game.rolls.length, 2);
    assert.ok(roll.json.message.game.rolls.every(value => value >= 1 && value <= 6));

    const flip = await say(alice, 'general', '/coinflip');
    assert.match(flip.json.message.content, /^🪙 flipped a coin: (Heads|Tails)$/);

    const badBall = await say(alice, 'general', '/8ball');
    assert.equal(badBall.status, 400);
    const ball = await say(alice, 'general', '/8ball will it work?');
    assert.match(ball.json.message.content, /^🎱 will it work\? — /);

    const me = await say(alice, 'general', '/me waves');
    assert.equal(me.json.message.action, true);
    assert.equal(me.json.message.content, 'waves');

    const shrug = await say(alice, 'general', '/shrug oh well');
    assert.equal(shrug.json.message.content, 'oh well ¯\\_(ツ)_/¯');

    const badRoll = await say(alice, 'general', '/roll 99d9999');
    assert.equal(badRoll.status, 400);

    const unknown = await say(alice, 'general', '/notacommand hi');
    assert.equal(unknown.status, 201);
    assert.equal(unknown.json.message.content, '/notacommand hi', 'unknown commands are sent as text');
});

test('trivia hides the answer until the round ends and rewards the winner', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');

    const started = await say(alice, 'general', '/trivia');
    assert.equal(started.status, 201);
    const round = started.json.message;
    assert.equal(round.kind, 'trivia');
    assert.equal(round.trivia.answer, null, 'answer is hidden from the API');
    const secondRound = await say(bob, 'general', '/trivia');
    assert.equal(secondRound.status, 409, 'only one round per channel');

    const stored = state.messages.get('general').find(message => message.id === round.id);
    const correct = stored.trivia.answer;
    const wrong = (correct + 1) % stored.trivia.options.length;

    const listed = await bob.get('/api/messages?channel=general');
    const listedRound = listed.json.messages.find(message => message.id === round.id);
    assert.equal(listedRound.trivia.answer, null);
    assert.equal(JSON.stringify(listed.json).includes('"answers"'), false, 'individual answers never leak');

    const bobWrong = await bob.post(`/api/messages/${round.id}/trivia`, { channel: 'general', option: wrong });
    assert.equal(bobWrong.status, 200);
    assert.equal(bobWrong.json.correct, false);
    assert.equal(bobWrong.json.message.trivia.myAnswer, wrong);
    const bobAgain = await bob.post(`/api/messages/${round.id}/trivia`, { channel: 'general', option: correct });
    assert.equal(bobAgain.status, 409, 'one answer per person');

    assert.equal((await alice.post(`/api/messages/${round.id}/trivia`, { channel: 'general', option: correct })).status, 403,
        'the starter cannot answer their own round');
    const carol = await join(baseUrl, 'Carol');
    const xpBefore = state.accounts.get('carol').xp;
    const carolRight = await carol.post(`/api/messages/${round.id}/trivia`, { channel: 'general', option: correct });
    assert.equal(carolRight.json.correct, true);
    assert.equal(carolRight.json.message.trivia.closed, true);
    assert.equal(carolRight.json.message.trivia.winner, 'Carol');
    assert.equal(carolRight.json.message.trivia.answer, correct, 'answer is revealed once closed');
    assert.equal(state.accounts.get('carol').xp, xpBefore + features.TRIVIA_WIN_XP);
    assert.equal((await say(bob, 'general', '/trivia')).status, 429, 'rounds have a cooldown');
});

test('game results and voice clips cannot be edited, and deleting removes the audio', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const roll = await say(alice, 'general', '/roll 20');
    assert.equal((await alice.patch(`/api/messages/${roll.json.message.id}?channel=general`, { content: '🎲 rolled 1d20: 20' })).status, 400);
    const clip = `data:audio/webm;base64,${Buffer.from('voice').toString('base64')}`;
    const voice = await say(alice, 'general', '', { audio: clip, audioDuration: 2 });
    assert.equal((await alice.del(`/api/messages/${voice.json.message.id}?channel=general`)).status, 200);
    const stored = state.messages.get('general').find(message => message.id === voice.json.message.id);
    assert.equal(stored.deleted, true);
    assert.equal(stored.audio, null, 'deleted voice messages drop their audio');

    const dev = await join(baseUrl, 'solosinned');
    const trivia = await say(alice, 'general', '/trivia');
    assert.equal((await dev.del(`/api/messages/${trivia.json.message.id}?channel=general`)).status, 200, 'staff can remove a trivia round');
    assert.equal(state.messages.get('general').find(message => message.id === trivia.json.message.id).trivia.closed, true);
});

test('anonymous and hidden-result polls never reveal voters or early counts', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');

    const badHidden = await dev.post('/api/polls', { channel: 'general', question: 'Q?', options: ['A', 'B'], hideResults: true });
    assert.equal(badHidden.status, 400, 'hidden results need an end time');

    const created = await dev.post('/api/polls', {
        channel: 'general', question: 'Pizza?', options: ['Yes', 'No'], anonymous: true, hideResults: true, durationMinutes: 60
    });
    assert.equal(created.status, 201);
    const pollId = created.json.message.id;
    assert.ok(created.json.message.poll.endsAt);

    await alice.post(`/api/messages/${pollId}/votes`, { channel: 'general', option: 0 });
    const bobVote = await bob.post(`/api/messages/${pollId}/votes`, { channel: 'general', option: 1 });
    assert.equal(bobVote.status, 200);
    assert.equal(bobVote.json.message.poll.resultsHidden, true);
    assert.deepEqual(bobVote.json.message.poll.options.map(option => option.votes), [[], ['Bob']], 'only your own vote is visible');
    assert.equal(bobVote.json.message.poll.totalVotes, 2);

    const pollMessage = state.messages.get('general').find(message => message.id === pollId);
    await runScheduledWork(state, Date.parse(pollMessage.poll.endsAt) + 1000);
    assert.equal(pollMessage.poll.closed, true, 'scheduler closes ended polls');

    const after = await bob.get('/api/messages?channel=general');
    const poll = after.json.messages.find(message => message.id === pollId).poll;
    assert.equal(poll.resultsHidden, false);
    assert.deepEqual(poll.options.map(option => option.votes), [['anonymous'], ['Bob']]);
    assert.equal(JSON.stringify(after.json).includes('Alice'), false, 'anonymous voter names never leak');

    const late = await alice.post(`/api/messages/${pollId}/votes`, { channel: 'general', option: 1 });
    assert.equal(late.status, 400);
});

test('events take RSVPs and post one reminder 15 minutes before', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const startsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const created = await dev.post('/api/events', { channel: 'general', title: 'Game night', startsAt, details: '' });
    assert.equal(created.status, 201);
    const eventId = created.json.message.id;
    assert.deepEqual(created.json.message.event.going, ['solosinned']);

    const rsvp = await alice.post(`/api/messages/${eventId}/rsvp`, { channel: 'general', going: true });
    assert.equal(rsvp.status, 200);
    assert.deepEqual(rsvp.json.message.event.going, ['solosinned', 'Alice']);
    const undo = await alice.post(`/api/messages/${eventId}/rsvp`, { channel: 'general', going: false });
    assert.deepEqual(undo.json.message.event.going, ['solosinned']);
    await alice.post(`/api/messages/${eventId}/rsvp`, { channel: 'general', going: true });

    await runScheduledWork(state, Date.parse(startsAt) - 60 * 60 * 1000);
    assert.equal(state.messages.get('general').filter(message => message.reminderFor === eventId).length, 0, 'no reminder an hour before');

    await runScheduledWork(state, Date.parse(startsAt) - 10 * 60 * 1000);
    await runScheduledWork(state, Date.parse(startsAt) - 5 * 60 * 1000);
    const reminders = state.messages.get('general').filter(message => message.reminderFor === eventId);
    assert.equal(reminders.length, 1, 'exactly one reminder');
    assert.match(reminders[0].content, /"Game night" starts in 10 minutes\. @solosinned @Alice/);
});

test('scheduled messages send on time and can be cancelled', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    await join(baseUrl, 'Bob');
    const soon = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    const tooSoon = await alice.post('/api/scheduled', { channel: 'general', content: 'x', sendAt: new Date().toISOString() });
    assert.equal(tooSoon.status, 400);
    const toChannel = await alice.post('/api/scheduled', { channel: 'general', content: 'Good morning!', sendAt: soon });
    assert.equal(toChannel.status, 201);
    const toDm = await alice.post('/api/scheduled', { recipient: 'Bob', content: 'Happy Friday', sendAt: soon });
    assert.equal(toDm.status, 201);
    const cancelled = await alice.post('/api/scheduled', { channel: 'general', content: 'never', sendAt: soon });
    assert.equal((await alice.del(`/api/scheduled/${cancelled.json.scheduled.id}`)).status, 200);

    const listed = await alice.get('/api/scheduled');
    assert.equal(listed.json.scheduled.length, 2);
    assert.equal(listed.json.scheduled[0].channelName, 'general');

    await runScheduledWork(state, Date.parse(soon) + 1000);
    const general = state.messages.get('general');
    assert.ok(general.some(message => message.content === 'Good morning!' && message.author === 'Alice' && message.scheduled));
    assert.equal(general.some(message => message.content === 'never'), false);
    const dm = state.directMessages.get('alice:bob');
    assert.equal(dm.at(-1).content, 'Happy Friday');
    assert.equal((await alice.get('/api/scheduled')).json.scheduled.length, 0);
});

test('kudos have a daily cooldown and show on profiles', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    await join(baseUrl, 'Bob');

    assert.equal((await alice.post('/api/kudos', { username: 'Alice' })).status, 400);
    const given = await alice.post('/api/kudos', { username: 'Bob', note: 'Thanks for the help!' });
    assert.equal(given.status, 201);
    assert.equal(given.json.kudos.count, 1);
    assert.equal((await alice.post('/api/kudos', { username: 'Bob' })).status, 429);

    const profile = (await alice.get('/api/profile/bob')).json.profile;
    assert.equal(profile.kudos.count, 1);
    assert.deepEqual(profile.kudos.recent.map(item => [item.from, item.note]), [['Alice', 'Thanks for the help!']]);
});

test('validates nicknames, time zones, birthdays and showcase messages', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');

    assert.equal((await alice.put('/api/profile/me', { nickname: 'bob' })).status, 409, 'nickname cannot copy a username');
    assert.equal((await alice.put('/api/profile/me', { timezone: 'Mars/Olympus' })).status, 400);
    assert.equal((await alice.put('/api/profile/me', { birthday: '02-30' })).status, 400);
    const saved = await alice.put('/api/profile/me', {
        nickname: 'Ali ✨', timezone: 'Europe/London', birthday: '02-29', nowListening: 'Lo-fi beats'
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.profile.nickname, 'Ali ✨');
    assert.equal(saved.json.profile.bio, '', 'omitting bio keeps it');
    assert.equal((await bob.put('/api/profile/me', { nickname: 'ali ✨' })).status, 409, 'nicknames are unique');

    const own = await say(alice, 'general', 'My favourite message');
    const other = await say(bob, 'general', 'Bob says hi');
    assert.equal((await alice.put('/api/profile/me', { showcase: { channelId: 'general', messageId: other.json.message.id } })).status, 400);
    const showcased = await alice.put('/api/profile/me', { showcase: { channelId: 'general', messageId: own.json.message.id } });
    assert.equal(showcased.status, 200);
    assert.equal(showcased.json.profile.showcase.content, 'My favourite message');

    const directory = (await bob.get('/api/users')).json;
    const listed = [...directory.users, ...directory.offlineUsers].find(user => user.username === 'Alice');
    assert.equal(listed.nickname, 'Ali ✨');
    assert.equal(listed.birthday, undefined, 'birthdays stay off the member directory');
});

test('posts birthday wishes once per day', async t => {
    const { baseUrl, state } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const now = Date.UTC(2027, 2, 14, 12);
    await alice.put('/api/profile/me', { birthday: '03-14' });
    await runScheduledWork(state, now);
    await runScheduledWork(state, now + 60000);
    const wishes = state.messages.get('general').filter(message => message.birthday);
    assert.equal(wishes.length, 1);
    assert.equal(wishes[0].content, '🎂 Happy birthday @Alice! 🎉');
});

test('shows read receipts only when both people allow them', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bob');
    const sent = await alice.post('/api/dms', { recipient: 'Bob', content: 'hey' });
    assert.equal(sent.status, 201);

    assert.equal((await alice.get('/api/dms/bob')).json.seenId, 0, 'not seen yet');
    await bob.get('/api/dms/alice');
    await sleep(50);
    assert.equal((await alice.get('/api/dms/bob')).json.seenId, sent.json.message.id);

    await bob.put('/api/profile/me', { readReceipts: false });
    assert.equal((await alice.get('/api/dms/bob')).json.seenId, null);
    assert.equal((await bob.get('/api/profile/me')).json.settings.readReceipts, false);
});

test('maintenance mode shows a banner and can make chat read-only for members', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const anonymous = client(baseUrl);

    assert.equal((await alice.put('/api/community/settings', { maintenance: { enabled: true } })).status, 403);
    const enabled = await dev.put('/api/community/settings', { maintenance: { enabled: true, message: 'Back in 5 min', lockChat: true } });
    assert.equal(enabled.status, 200);
    const status = await anonymous.get('/api/status');
    assert.deepEqual({ ...status.json.maintenance, startedAt: undefined }, { enabled: true, message: 'Back in 5 min', lockChat: true, startedAt: undefined });

    assert.equal((await say(alice, 'general', 'hello?')).status, 403);
    assert.equal((await alice.post('/api/dms', { recipient: 'solosinned', content: 'hi' })).status, 403);
    assert.equal((await say(dev, 'general', 'staff can still post')).status, 201);

    await dev.put('/api/community/settings', { maintenance: { enabled: false } });
    assert.equal((await anonymous.get('/api/status')).json.maintenance.enabled, false);
    assert.equal((await say(alice, 'general', 'back!')).status, 201);
});

test('banned members can appeal and an accepted appeal unbans them', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    await join(baseUrl, 'Spammer');
    await dev.post('/api/admin/accounts/spammer', { action: 'ban' });
    const anonymous = client(baseUrl);

    const wrongPassword = await anonymous.post('/api/auth/login', { identifier: 'Spammer', password: 'wrong-password-1' });
    assert.equal(wrongPassword.status, 401);
    assert.equal(wrongPassword.json.appealToken, undefined, 'no appeal without the right password');

    const login = await anonymous.post('/api/auth/login', { identifier: 'Spammer', password: PASSWORD });
    assert.equal(login.status, 403);
    assert.equal(login.json.banned, true);
    assert.ok(login.json.appealToken);

    assert.equal((await anonymous.post('/api/appeals', { token: 'bogus', message: 'Please let me back in' })).status, 401);
    assert.equal((await anonymous.post('/api/appeals', { token: login.json.appealToken, message: 'short' })).status, 400);
    const appeal = await anonymous.post('/api/appeals', { token: login.json.appealToken, message: 'I am sorry, it will not happen again.' });
    assert.equal(appeal.status, 201);
    const relogin = await anonymous.post('/api/auth/login', { identifier: 'Spammer', password: PASSWORD });
    assert.equal(relogin.json.appeal.status, 'open');
    assert.equal((await anonymous.post('/api/appeals', { token: relogin.json.appealToken, message: 'Another appeal please' })).status, 409);

    const listed = await dev.get('/api/community/appeals');
    assert.equal(listed.json.appeals.length, 1);
    assert.equal(listed.json.appeals[0].stillBanned, true);
    const decided = await dev.post(`/api/community/appeals/${appeal.json.appeal.id}`, { decision: 'accepted', note: 'Welcome back' });
    assert.equal(decided.status, 200);
    assert.equal((await dev.post(`/api/community/appeals/${appeal.json.appeal.id}`, { decision: 'denied' })).status, 409);

    const afterUnban = await anonymous.post('/api/auth/login', { identifier: 'Spammer', password: PASSWORD });
    assert.equal(afterUnban.status, 200);
});

test('backups are developer-only, downloadable, and never include passwords', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    await say(alice, 'general', 'backup me');

    assert.equal((await alice.get('/api/community/backup')).status, 403);
    const backup = await dev.get('/api/community/backup?media=0');
    assert.equal(backup.status, 200);
    assert.match(backup.headers.get('content-disposition'), /^attachment; filename="orbit-backup-/);
    assert.equal(backup.json.format, 'orbit-backup');
    assert.equal(backup.json.accounts.length, 2);
    const text = JSON.stringify(backup.json);
    assert.equal(text.includes('passwordHash'), false);
    assert.equal(text.includes('"salt"'), false);
    assert.ok(backup.json.messages.general.some(message => message.content === 'backup me'));
});

test('analytics count messages, DMs, sign-ups and active members', async t => {
    const { baseUrl } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    await say(alice, 'general', 'one');
    await say(alice, 'ai-lab', 'two');
    await alice.post('/api/dms', { recipient: 'solosinned', content: 'dm' });

    assert.equal((await alice.get('/api/community/analytics')).status, 403);
    const result = await dev.get('/api/community/analytics?days=7');
    assert.equal(result.status, 200);
    const today = result.json.analytics.days.at(-1);
    assert.equal(result.json.analytics.days.length, 7);
    assert.equal(today.messages, 2);
    assert.equal(today.dms, 1);
    assert.equal(today.signups, 2);
    assert.equal(today.activeUsers, 2);
    assert.deepEqual(result.json.analytics.channels.map(channel => channel.name).sort(), ['general', 'ideas']);
    assert.equal(result.json.analytics.hours.reduce((sum, value) => sum + value, 0), 3);
});

test('publishes scheduled announcements and hides expired ones', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const alice = await join(baseUrl, 'Alice');
    const publishAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const expiresAt = new Date(Date.now() + 70 * 60 * 1000).toISOString();

    const scheduled = await dev.post('/api/developer/announcements', { title: 'Later', body: 'Scheduled news', category: 'update', publishAt, expiresAt });
    assert.equal(scheduled.status, 201);
    assert.equal((await alice.get('/api/notifications')).json.notifications.length, 0);
    assert.equal((await dev.get('/api/developer/announcements/scheduled')).json.scheduled.length, 1);

    await runScheduledWork(state, Date.parse(publishAt) + 1000);
    const published = (await alice.get('/api/notifications')).json.notifications;
    assert.equal(published.length, 1);
    assert.equal(published[0].title, 'Later');
    assert.equal(published[0].expiresAt, expiresAt);

    state.announcements[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    assert.equal((await alice.get('/api/notifications')).json.notifications.length, 0, 'expired announcements disappear');
});

test('per-channel notification levels are saved and "nothing" mutes the channel', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    assert.equal((await alice.patch('/api/preferences', { channel: 'general', notify: 'loud' })).status, 400);
    assert.equal((await alice.patch('/api/preferences', { channel: 'general', notify: 'mentions' })).status, 200);
    assert.equal((await alice.patch('/api/preferences', { channel: 'ai-lab', notify: 'none' })).status, 200);
    const unread = (await alice.get('/api/unread')).json.channels;
    const byId = Object.fromEntries(unread.map(channel => [channel.id, channel]));
    assert.equal(byId.general.notify, 'mentions');
    assert.equal(byId.general.muted, false);
    assert.equal(byId['ai-lab'].notify, 'none');
    assert.equal(byId['ai-lab'].muted, true);
    assert.equal(byId['off-topic'].notify, 'default');
});

test('question of the day posts, pins the new question, and unpins the old one', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'solosinned');
    const set = await dev.put('/api/community/settings', { qotd: { enabled: true, channelId: 'off-topic', hourUtc: 0, addQuestion: 'What are you building this week?' } });
    assert.equal(set.status, 200);

    const first = await dev.post('/api/community/qotd/post');
    assert.equal(first.status, 201);
    assert.equal(first.json.message.content, 'What are you building this week?', 'custom questions go first');
    assert.equal(first.json.message.pinned, true);
    const second = await dev.post('/api/community/qotd/post');
    assert.equal(second.json.message.content, features.QUESTIONS_OF_THE_DAY[0]);
    const offTopic = state.messages.get('off-topic');
    assert.equal(offTopic.find(message => message.id === first.json.message.id).pinned, false);

    // The daily scheduler skips a day it already posted.
    const count = offTopic.length;
    await runScheduledWork(state);
    assert.equal(state.messages.get('off-topic').length, count);
});

test('accepts small voice messages and rejects other audio data', async t => {
    const { baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const clip = `data:audio/webm;codecs=opus;base64,${Buffer.from('fake-opus-data').toString('base64')}`;
    const sent = await say(alice, 'general', '', { audio: clip, audioDuration: 3.2 });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.message.audioDuration, 3.2);
    assert.equal((await say(alice, 'general', '', { audio: 'data:text/html;base64,PGgxPg==', audioDuration: 1 })).status, 400);
    assert.equal((await say(alice, 'general', '', { audio: clip, audioDuration: 500 })).status, 400);
    const tooBig = `data:audio/webm;base64,${Buffer.alloc(features.MAX_VOICE_BYTES + 10).toString('base64')}`;
    assert.equal((await say(alice, 'general', '', { audio: tooBig, audioDuration: 5 })).status, 400);
});

test('community data survives a restart', async t => {
    const first = await startServer(t);
    const alice = await join(first.baseUrl, 'Alice');
    const sendAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    assert.equal((await alice.post('/api/scheduled', { channel: 'general', content: 'later', sendAt })).status, 201);
    await say(alice, 'general', 'earn some xp');
    await new Promise(resolve => first.server.close(resolve));
    const xp = first.state.accounts.get('alice').xp;
    assert.ok(xp > 0);

    const second = await startServer(t, { directory: first.directory });
    t.after(() => fs.rm(first.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const login = await client(second.baseUrl).post('/api/auth/login', { identifier: 'Alice', password: PASSWORD });
    const again = client(second.baseUrl, login.headers.get('set-cookie').split(';')[0]);
    assert.equal((await again.get('/api/scheduled')).json.scheduled.length, 1);
    assert.equal(second.state.accounts.get('alice').xp, xp);
});

test('developers can read who is in calls and peek at DMs (read-only), others cannot', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';

    // Alice and Bob exchange DMs.
    await alice.post('/api/dms', { recipient: 'Bobby', content: 'secret hello' });
    await bob.post('/api/dms', { recipient: 'Alice', content: 'secret reply' });

    // Non-developers are refused.
    assert.equal((await alice.get('/api/admin/dms')).status, 403);
    assert.equal((await alice.get('/api/admin/calls')).status, 403);

    // The developer sees the conversation and can read it.
    const convos = await dev.get('/api/admin/dms');
    assert.equal(convos.status, 200);
    const convo = convos.json.conversations.find(entry => entry.users.includes('Alice') && entry.users.includes('Bobby'));
    assert.ok(convo, 'conversation listed');
    assert.equal(convo.count, 2);
    // The client encodes the key, turning the colon into %3A — the route must still match.
    const thread = await dev.get(`/api/admin/dms/${encodeURIComponent(convo.key)}`);
    assert.equal(thread.status, 200);
    assert.deepEqual(thread.json.messages.map(message => message.text), ['secret hello', 'secret reply']);
    assert.equal(thread.json.total, 2);
    assert.equal(thread.json.hasMore, false);

    // With more than 200 messages, the peek caps at the last 200 but can load the full history on request.
    const bulk = state.directMessages.get(convo.key);
    for (let i = 0; i < 260; i += 1) {
        bulk.push({ id: state.nextDirectMessageId++, author: 'Alice', content: `bulk ${i}`, kind: 'user', createdAt: new Date().toISOString(), senderId: 'alice', recipientId: 'bobby' });
    }
    const capped = await dev.get(`/api/admin/dms/${encodeURIComponent(convo.key)}`);
    assert.equal(capped.json.messages.length, 200);
    assert.equal(capped.json.total, 262);
    assert.equal(capped.json.hasMore, true);
    const everything = await dev.get(`/api/admin/dms/${encodeURIComponent(convo.key)}?full=1`);
    assert.equal(everything.json.messages.length, 262);
    assert.equal(everything.json.hasMore, false);
    assert.equal(everything.json.messages[0].text, 'secret hello');

    // There is no write endpoint: posting to the peek route is not allowed.
    assert.equal((await dev.post(`/api/admin/dms/${convo.key}`, { text: 'hi' })).status, 404);

    // A live call shows up for the developer.
    state.voiceRooms.set('general-voice', new Map([
        ['alice', { username: 'Alice', muted: true, joinedAt: Date.now() }],
        ['bobby', { username: 'Bobby', joinedAt: Date.now() }]
    ]));
    const calls = await dev.get('/api/admin/calls');
    assert.equal(calls.status, 200);
    const call = calls.json.calls.find(entry => entry.id === 'general-voice');
    assert.ok(call, 'call listed');
    assert.equal(call.members.length, 2);

    // An image sent in a DM is viewable by the developer in the read-only tool.
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const conversation = state.directMessages.get(convo.key);
    conversation.push({
        id: state.nextDirectMessageId++, author: 'Alice', content: '', image: pngDataUrl,
        kind: 'user', createdAt: new Date().toISOString(), senderId: 'alice', recipientId: 'bobby'
    });
    const withImage = await dev.get(`/api/admin/dms/${encodeURIComponent(convo.key)}`);
    const imageMsg = withImage.json.messages.find(message => message.image);
    assert.ok(imageMsg && imageMsg.image, 'image URL returned to developer');
    // The developer (not a participant) can fetch the image bytes.
    const devFetch = await dev.get(imageMsg.image);
    assert.equal(devFetch.status, 200);
    assert.match(devFetch.headers.get('content-type') || '', /^image\//);
    // A participant can still fetch it.
    assert.equal((await alice.get(imageMsg.image)).status, 200);
    // A non-participant, non-developer cannot.
    const carol = await join(baseUrl, 'Carol');
    assert.equal((await carol.get(imageMsg.image)).status, 404);
});

test('a finished call is recorded in the developer call history with a start time and duration', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Devon');
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    state.accounts.get('devon').role = 'developer';

    // Alice and Bob have a call in a voice channel, then both leave.
    assert.equal((await alice.post('/api/voice/join', { channel: 'voice-lounge' })).status, 200);
    assert.equal((await bob.post('/api/voice/join', { channel: 'voice-lounge' })).status, 200);
    await alice.post('/api/voice/leave', { channel: 'voice-lounge' });
    await bob.post('/api/voice/leave', { channel: 'voice-lounge' });

    const calls = await dev.get('/api/admin/calls');
    assert.equal(calls.status, 200);
    assert.equal(calls.json.calls.length, 0, 'no live calls remain');
    assert.equal(calls.json.history.length, 1, 'one past call recorded');
    const past = calls.json.history[0];
    assert.equal(past.name, 'Lounge');
    assert.deepEqual(past.participants.sort(), ['Alice', 'Bobby']);
    assert.equal(typeof past.startedAt, 'number');
    assert.ok(past.startedAt > 0, 'has a start time');
    assert.ok(Number.isFinite(past.durationMs) && past.durationMs >= 0, 'has a duration');
});

test('staff can join a call only after someone in it reports it, and only while the report is open', async t => {
    const { state, baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const mod = await join(baseUrl, 'Modder');
    const nosy = await join(baseUrl, 'Nosy');
    state.accounts.get('modder').role = 'moderator';
    const room = 'dm:alice:bobby';

    // A private call between Alice and Bobby.
    assert.equal((await alice.post('/api/voice/join', { channel: room })).status, 200);
    assert.equal((await bob.post('/api/voice/join', { channel: room })).status, 200);

    // With no report, staff cannot get in.
    assert.equal((await mod.post('/api/voice/join', { channel: room })).status, 404);
    // Someone outside the call can't report it.
    assert.equal((await nosy.post('/api/reports/call', { room, reason: 'let me in' })).status, 400);

    // Alice reports the call.
    const report = await alice.post('/api/reports/call', { room, reason: 'Bobby is being mean' });
    assert.equal(report.status, 201);
    assert.equal(report.json.report.kind, 'call');
    assert.deepEqual(report.json.report.participants.sort(), ['Alice', 'Bobby']);
    // Reporting the same call twice is refused.
    assert.equal((await alice.post('/api/reports/call', { room, reason: 'again' })).status, 409);

    // Staff see it as a live call report.
    const list = await mod.get('/api/reports');
    const listed = list.json.reports.find(item => item.id === report.json.report.id);
    assert.equal(listed.kind, 'call');
    assert.equal(listed.live, true);

    // A regular member still can't use the report to get in.
    assert.equal((await nosy.post('/api/voice/join', { channel: room })).status, 404);

    // Staff can now join that call, muted and marked as reviewing; the others see it.
    assert.equal((await mod.post('/api/voice/join', { channel: room, muted: false })).status, 200);
    const reviewer = state.voiceRooms.get(room).get('modder');
    assert.equal(reviewer.reviewing, true);
    assert.equal(reviewer.muted, true);
    const seen = await alice.get(`/api/voice?channel=${encodeURIComponent(room)}&after=0`);
    const shown = seen.json.members.find(member => member.username === 'Modder');
    assert.ok(shown && shown.reviewing, 'participants see staff joined to review');

    // It only unlocks that call: another private call stays closed.
    const carol = await join(baseUrl, 'Carol');
    assert.equal((await carol.post('/api/voice/join', { channel: 'dm:carol:nosy' })).status, 200);
    assert.equal((await mod.post('/api/voice/join', { channel: 'dm:carol:nosy' })).status, 404);

    // Closing the report removes the reviewer from the call straight away.
    assert.equal((await mod.post('/api/voice/join', { channel: room })).status, 200);
    assert.equal((await mod.patch(`/api/reports/${report.json.report.id}`, { status: 'resolved' })).status, 200);
    assert.equal(state.voiceRooms.get(room).has('modder'), false);
    assert.equal(state.voiceRooms.get(room).size, 2, 'Alice and Bobby are still in their call');
    assert.equal((await mod.post('/api/voice/join', { channel: room })).status, 404);

    // A call report survives a restart of the saved reports (older code shapes still load).
    assert.equal(typeof report.json.report.channelId, 'string');
    assert.equal(Number.isSafeInteger(report.json.report.messageId), true);
});

test('staff cannot use a report to start or join a call that has ended', async t => {
    const { state, baseUrl } = await startServer(t);
    const alice = await join(baseUrl, 'Alice');
    const bob = await join(baseUrl, 'Bobby');
    const mod = await join(baseUrl, 'Modder');
    state.accounts.get('modder').role = 'moderator';
    const room = 'dm:alice:bobby';
    await alice.post('/api/voice/join', { channel: room });
    await bob.post('/api/voice/join', { channel: room });
    await alice.post('/api/reports/call', { room, reason: 'something bad' });
    await alice.post('/api/voice/leave', { channel: room });
    await bob.post('/api/voice/leave', { channel: room });
    assert.equal(state.voiceRooms.has(room), false);
    assert.equal((await mod.post('/api/voice/join', { channel: room })).status, 404);
    assert.equal(state.voiceRooms.has(room), false, 'no call was started');
});

test('profile music visualizer: members pick a style and colors, bad picks are refused', async t => {
    const { baseUrl } = await startServer(t);
    const api = await join(baseUrl, 'BeatFan');
    const ok = await api.put('/api/profile/me', { musicViz: { style: 'bars', palette: 'custom', colors: ['#FF2A6D', '#05d9e8'] } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.profile.musicViz, { style: 'bars', palette: 'custom', placement: 'avatar', intensity: 'medium', beatFx: true, sync: true, colors: ['#ff2a6d', '#05d9e8'] });
    const preset = await api.put('/api/profile/me', { musicViz: { style: 'aurora', palette: 'vapor', placement: 'card', intensity: 'high', beatFx: false, sync: false, colors: ['#000000', '#ffffff'] } });
    assert.deepEqual(preset.json.profile.musicViz, { style: 'aurora', palette: 'vapor', placement: 'card', intensity: 'high', beatFx: false, sync: false, colors: null });
    assert.equal((await api.put('/api/profile/me', { musicViz: { style: 'bars', palette: 'fire', sync: 'yes' } })).status, 400);
    assert.equal((await api.put('/api/profile/me', { musicViz: { style: 'neon', palette: 'fire', intensity: 'max' } })).status, 400);
    assert.equal((await api.put('/api/profile/me', { musicViz: { style: 'flame', palette: 'fire', placement: 'everywhere' } })).status, 400);
    assert.equal((await api.put('/api/profile/me', { musicViz: { style: 'laser', palette: 'fire' } })).status, 400);
    assert.equal((await api.put('/api/profile/me', { musicViz: { style: 'wave', palette: 'custom', colors: ['red', '#000000'] } })).status, 400);
    const cleared = await api.put('/api/profile/me', { musicViz: null });
    assert.equal(cleared.json.profile.musicViz, null);
    // Saving other profile fields leaves the visualizer alone.
    await api.put('/api/profile/me', { musicViz: { style: 'pulse', palette: 'neon' } });
    const kept = await api.put('/api/profile/me', { bio: 'hello' });
    assert.equal(kept.json.profile.musicViz.style, 'pulse');
});
