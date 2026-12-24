'use strict';

// Community fun: XP events, giveaways, server quests, mystery boxes, XP tips,
// birthday gifts, update-log pop-ups, gifting XP to everyone online, profile
// guestbooks and anthems, listening parties and online-member history.
//
// Shared state lives in extras.plus.fun (saved with the other extras);
// per-member state lives on the account. Listening parties are kept in memory.

const crypto = require('node:crypto');
const features = require('./features.js');
const chrome = require('./orbit-chrome.js');
const powers = require('./orbit-powers.js');

const XP_EVENT_MULTIPLIERS = new Set([2, 3]);
const XP_EVENT_MAX_MINUTES = 7 * 24 * 60;
const MAX_GIVEAWAYS_OPEN = 10;
const MAX_GIVEAWAY_PRIZE = 10000;
const MAX_GIVEAWAY_WINNERS = 10;
const ENDED_GIVEAWAYS_KEPT = 10;
const MAX_QUEST_GOAL = 100000;
const MAX_QUEST_REWARD = 5000;
const MYSTERY_BOX_COST = 200;
const MYSTERY_BOX_DAILY_LIMIT = 10;
const TIP_MIN = 5;
const TIP_MAX = 100;
const TIP_DAILY_LIMIT = 1000;
const TIP_MIN_ACCOUNT_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const BIRTHDAY_GIFT_XP = 250;
const MAX_GIFT_ONLINE = 5000;
const UPDATE_LOGS_KEPT = 20;
const MAX_UPDATE_ITEMS = 20;
const GUESTBOOK_LIMIT = 50;
const GUESTBOOK_TEXT_LENGTH = 200;
const ONLINE_SAMPLE_MS = 15 * 60 * 1000;
const ONLINE_SAMPLES_KEPT = 7 * 24 * 4;
const LISTEN_REPORT_CAP_S = 150;
const PARTY_QUEUE_LIMIT = 30;
const PARTY_IDLE_MS = 10 * 60 * 1000;
const STAFF_APPS_KEPT = 200;
const STAFF_APP_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const STAFF_APP_MIN_ACCOUNT_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const STAFF_APP_REVIEW_ROLES = new Set(['developer', 'owner', 'coowner', 'manager']);
const STAFF_APP_NOTE_LENGTH = 300;

// The staff application questionnaire. Members answer every question that
// isn't marked optional; 'agree' questions must be ticked.
const STAFF_APP_QUESTIONS = [
    { id: 'age', label: 'How old are you?', type: 'short', max: 20 },
    { id: 'timezone', label: 'What’s your timezone, and when are you usually online?', type: 'short', max: 120 },
    { id: 'activity', label: 'How active are you on Orbit?', type: 'choice', options: ['A few times a week', 'Every day', 'Several hours a day'] },
    { id: 'why', label: 'Why do you want to be staff?', type: 'long', max: 800 },
    { id: 'experience', label: 'Have you moderated anywhere before? Tell us about it.', type: 'long', max: 800 },
    { id: 'spam', label: 'Someone keeps spamming #general and ignores a warning. What do you do?', type: 'long', max: 800 },
    { id: 'argument', label: 'Two members are arguing and it’s getting personal. How do you handle it?', type: 'long', max: 800 },
    { id: 'friend', label: 'A friend of yours breaks the rules. What do you do?', type: 'long', max: 800 },
    { id: 'extra', label: 'Anything else we should know?', type: 'long', max: 800, optional: true },
    { id: 'agree', label: 'I’ve read #rules and understand staff are held to a higher standard.', type: 'agree' }
];

// Mystery box odds: [weight, reward]. Item rewards fall back to XP when the
// member already owns everything they could win.
const MYSTERY_TABLE = [
    [40, { xp: 50 }],
    [25, { xp: 120 }],
    [15, { xp: 250 }],
    [5, { xp: 600, jackpot: true }],
    [15, { item: true }]
];

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function newId() {
    return crypto.randomBytes(6).toString('hex');
}

function cleanLine(value, max) {
    const text = features.cleanDisplayText(typeof value === 'string' ? value : '', max);
    return text === null ? null : text;
}

function userId(account) {
    return account.username.toLowerCase();
}

// ---- Shared state -----------------------------------------------------------------

function funState(state) {
    const fun = state.extras.plus.fun ||= {};
    if (fun.xpEvent !== null && !plainObject(fun.xpEvent)) fun.xpEvent = null;
    if (!Array.isArray(fun.giveaways)) fun.giveaways = [];
    if (fun.quest !== null && !plainObject(fun.quest)) fun.quest = null;
    if (!Array.isArray(fun.updateLogs)) fun.updateLogs = [];
    if (!Array.isArray(fun.onlineSamples)) fun.onlineSamples = [];
    if (!Array.isArray(fun.staffApps)) fun.staffApps = [];
    if (typeof fun.staffAppsOpen !== 'boolean') fun.staffAppsOpen = true;
    if (!plainObject(fun.spotlights)) fun.spotlights = {};
    if (!Array.isArray(fun.sounds)) fun.sounds = [];
    // People a developer has let use the troll menu (user ids).
    if (!Array.isArray(fun.trollers)) fun.trollers = [];
    // People a developer has let use the Invisible status (user ids).
    if (!Array.isArray(fun.invisibles)) fun.invisibles = [];
    return fun;
}

function activeXpEvent(state, now = Date.now()) {
    const event = funState(state).xpEvent;
    return event && Date.parse(event.endsAt) > now ? event : null;
}

// Message XP is multiplied while an XP event runs.
function messageXpMultiplier(state, now = Date.now()) {
    return activeXpEvent(state, now)?.multiplier || 1;
}

function ensureFunAccount(account) {
    if (!Array.isArray(account.guestbook)) account.guestbook = [];
    if (account.anthem !== null && !plainObject(account.anthem)) account.anthem = null;
    if (!plainObject(account.tips)) account.tips = { day: null, sent: 0 };
    if (!plainObject(account.mysteryBoxes)) account.mysteryBoxes = { day: null, opened: 0, total: 0 };
    if (!plainObject(account.listening)) account.listening = { seconds: 0, week: null, weekSeconds: 0 };
    for (const key of ['friends', 'friendRequestsIn', 'friendRequestsOut']) {
        if (!Array.isArray(account[key])) account[key] = [];
    }
    return account;
}

// ---- Attach / hooks ---------------------------------------------------------------

function attach(state, deps) {
    state.funDeps = deps;
    state.parties ||= new Map();
    state.guestbookRate ||= new Map();
}

function deps(state) {
    return state.funDeps;
}

function broadcast(state, what) {
    deps(state).liveSend(state, null, 'fun', { what });
}

function save(state) {
    return deps(state).saveExtras(state);
}

function giftXp(state, account, amount, from, note) {
    const gift = deps(state).queueXpGift(state, account, { amount, from, note });
    deps(state).liveSend(state, [userId(account)], 'xpGift', gift);
    return gift;
}

// Saying hi or bye in chat plays a greeting sound for everyone who can see the channel.
// Checked in this order; the first match picks the sound. Whole words only.
const GREETING_PATTERNS = [
    ['huss', /(?:^|[^a-z])hu+s+(?:[\s,.!]+hu+s+){2,}(?![a-z])/i],
    ['bye', /(?:^|[^a-z])(?:good ?)?by+e+(?: ?by+e+)*(?![a-z])/i],
    ['hi', /(?:^|[^a-z])(?:hi+|hel+o+|hii+ya)(?![a-z])/i],
    ['evil', /(?:^|[^a-z])(?:evil|m[uw]+a+h+a+(?:h+a+)*|😈)(?![a-z])/i],
    ['scared', /(?:^|[^a-z])(?:a+h{2,}|a{3,}h*|scared|scary|😱|😨)(?![a-z])/i],
    ['cry', /(?:^|[^a-z])(?:cry(?:ing)?|cri+|sob+|wa{2,}h+|😭|😢)(?![a-z])/i],
    ['woah', /(?:^|[^a-z])(?:wo+a+h*|who+a+|wo+w+|😮|🤯)(?![a-z])/i],
    ['grr', /(?:^|[^a-z])(?:gr{2,}|😠|😡)(?![a-z])/i]
];

function greetingSound(state, account, message, channel) {
    if (!message || message.kind !== 'user' || typeof message.content !== 'string' || !channel) return null;
    const text = message.content.slice(0, 200);
    const match = GREETING_PATTERNS.find(([, pattern]) => pattern.test(text));
    if (!match) return null;
    const sound = match[0];
    deps(state).liveSend(state, deps(state).channelAudience?.(state, channel.id) || null, 'sfx', { url: `/sound-assets/${sound}.mp3` });
    return sound;
}

// Counts a channel message toward the server quest, and plays greeting sounds.
function afterChannelMessage(state, account, message = null, channel = null) {
    greetingSound(state, account, message, channel);
    const quest = funState(state).quest;
    if (!quest || quest.status !== 'active' || Date.parse(quest.endsAt) <= Date.now()) return;
    const id = userId(account);
    quest.contributors ||= {};
    quest.contributors[id] = (quest.contributors[id] || 0) + 1;
    quest.progress = (quest.progress || 0) + 1;
    state.extrasDirty = true;
    if (quest.progress >= quest.goal) completeQuest(state, quest);
    else if (quest.progress % Math.max(1, Math.floor(quest.goal / 50)) === 0) broadcast(state, 'quest');
}

function completeQuest(state, quest) {
    quest.status = 'complete';
    quest.completedAt = new Date().toISOString();
    const rewarded = [];
    for (const id of Object.keys(quest.contributors || {})) {
        const member = state.accounts.get(id);
        if (!member || member.banned) continue;
        giftXp(state, member, quest.reward, 'Server quest', `Quest complete: ${quest.title}`);
        rewarded.push(id);
    }
    quest.rewardedCount = rewarded.length;
    if (rewarded.length) deps(state).saveAccountsNow(rewarded).catch(error => console.error(`Could not save quest rewards: ${error.message}`));
    save(state).catch(error => console.error(`Could not save quest: ${error.message}`));
    deps(state).postChannelMessage(state, 'general', 'System',
        `🏁 Server quest complete: **${quest.title}**! ${rewarded.length} member${rewarded.length === 1 ? '' : 's'} earned ${quest.reward} XP.`, 'system')
        .catch(() => {});
    broadcast(state, 'quest');
}

// Seconds of music played in the site player, for the "top listeners" board.
function recordListening(state, account, seconds, now = Date.now()) {
    ensureFunAccount(account);
    // Reports come every minute while playing; a longer gap means the tab was closed.
    if (!(seconds > 0) || seconds > LISTEN_REPORT_CAP_S) return;
    const add = Math.floor(seconds);
    if (!add) return;
    const week = features.weekKey(now);
    const listening = account.listening;
    if (listening.week !== week) Object.assign(listening, { week, weekSeconds: 0 });
    listening.seconds = (listening.seconds || 0) + add;
    listening.weekSeconds += add;
    state.activityDirty = true;
    state.activityDirtyAccounts?.add(userId(account));
}

function weeklyListenSeconds(account, now = Date.now()) {
    const listening = account.listening;
    return listening && listening.week === features.weekKey(now) ? listening.weekSeconds || 0 : 0;
}

// Fields shown on profiles and in the member list.
function profileFields(state, account, now = Date.now()) {
    ensureFunAccount(account);
    return {
        anthem: account.anthem ? { ...account.anthem, stream: deps(state)?.audiusStreamUrl(account.anthem.id) || null } : null,
        guestbookCount: account.guestbook.filter(entry => !entry.ghost).length,
        birthdayToday: Boolean(deps(state)?.birthdayMatches(account.birthday, now)),
        spotlight: spotlighted(state, account, now)
    };
}

function directoryFields(state, account, now = Date.now()) {
    return { birthdayToday: Boolean(deps(state)?.birthdayMatches(account.birthday, now)), spotlight: spotlighted(state, account, now) };
}

function spotlighted(state, account, now = Date.now()) {
    const until = state.extras?.plus?.fun?.spotlights?.[userId(account)];
    return Number.isFinite(until) && until > now;
}

// Time-based work, run by the scheduler every ~20 seconds.
async function tick(state, now = Date.now()) {
    const fun = funState(state);
    let changed = false;
    if (fun.xpEvent && Date.parse(fun.xpEvent.endsAt) <= now) {
        fun.xpEvent = null;
        changed = true;
        broadcast(state, 'xpEvent');
    }
    for (const giveaway of fun.giveaways) {
        if (giveaway.status === 'open' && Date.parse(giveaway.endsAt) <= now) {
            await endGiveaway(state, giveaway);
            changed = true;
        }
    }
    const quest = fun.quest;
    if (quest?.status === 'active' && Date.parse(quest.endsAt) <= now) {
        quest.status = 'expired';
        changed = true;
        broadcast(state, 'quest');
    }
    // Birthday gifts go out once a day.
    const today = features.dayKey(now, 'UTC');
    if (fun.birthdayDay !== today) {
        fun.birthdayDay = today;
        changed = true;
        const year = today.slice(0, 4);
        const gifted = [];
        for (const account of state.accounts.values()) {
            if (account.banned || account.birthdayGiftYear === year || !deps(state).birthdayMatches(account.birthday, now)) continue;
            account.birthdayGiftYear = year;
            giftXp(state, account, BIRTHDAY_GIFT_XP, 'Orbit', 'Happy birthday! 🎂');
            gifted.push(userId(account));
        }
        if (gifted.length) await deps(state).saveAccountsNow(gifted).catch(error => console.error(`Could not save birthday gifts: ${error.message}`));
    }
    const last = fun.onlineSamples.at(-1);
    if (!last || now - last[0] >= ONLINE_SAMPLE_MS) {
        fun.onlineSamples.push([now, deps(state).onlineUserIds(state).size]);
        fun.onlineSamples = fun.onlineSamples.slice(-ONLINE_SAMPLES_KEPT);
        changed = true;
    }
    for (const [channelId, party] of state.parties) {
        advanceParty(party, now);
        if (!party.current && now - party.updatedAt > PARTY_IDLE_MS) {
            state.parties.delete(channelId);
            partyChanged(state, channelId);
        }
    }
    if (changed) state.extrasDirty = true;
}

// ---- Giveaways --------------------------------------------------------------------

function pickWinners(entrants, count) {
    const pool = [...entrants];
    const winners = [];
    while (pool.length && winners.length < count) winners.push(pool.splice(crypto.randomInt(pool.length), 1)[0]);
    return winners;
}

async function endGiveaway(state, giveaway) {
    const entrants = giveaway.entrants.filter(id => {
        const member = state.accounts.get(id);
        return member && !member.banned;
    });
    const winners = pickWinners(entrants, giveaway.winners);
    giveaway.status = 'ended';
    giveaway.endedAt = new Date().toISOString();
    giveaway.winnerNames = winners.map(id => state.accounts.get(id).username);
    for (const id of winners) giftXp(state, state.accounts.get(id), giveaway.prize, 'Giveaway', `You won: ${giveaway.title}`);
    if (winners.length) await deps(state).saveAccountsNow(winners).catch(error => console.error(`Could not save giveaway prizes: ${error.message}`));
    const fun = funState(state);
    const ended = fun.giveaways.filter(item => item.status !== 'open');
    if (ended.length > ENDED_GIVEAWAYS_KEPT) {
        const drop = new Set(ended.slice(0, ended.length - ENDED_GIVEAWAYS_KEPT).map(item => item.id));
        fun.giveaways = fun.giveaways.filter(item => !drop.has(item.id));
    }
    const text = winners.length
        ? `🎉 Giveaway **${giveaway.title}** ended! Winner${winners.length === 1 ? '' : 's'}: ${giveaway.winnerNames.map(name => `@${name}`).join(', ')} (${giveaway.prize} XP each)`
        : `Giveaway **${giveaway.title}** ended with no entries.`;
    await deps(state).postChannelMessage(state, giveaway.channelId, 'System', text, 'system').catch(() => {});
    broadcast(state, 'giveaways');
}

function giveawayView(giveaway, viewerId) {
    const { entrants, ...rest } = giveaway;
    return { ...rest, entrantCount: entrants.length, entered: entrants.includes(viewerId) };
}

// ---- Listening parties ------------------------------------------------------------

function validTrack(state, value) {
    if (!plainObject(value) || !deps(state).validAudiusId(value.id)) return null;
    const title = cleanLine(String(value.title || '').slice(0, 120), 120);
    const artist = cleanLine(String(value.artist || '').slice(0, 80), 80);
    const duration = Math.round(Number(value.duration));
    const artwork = typeof value.artwork === 'string' && /^https:\/\/[^\s"'<>]{1,400}$/.test(value.artwork) ? value.artwork : null;
    if (!title || artist === null || !Number.isInteger(duration) || duration < 1 || duration > 3 * 60 * 60) return null;
    return { id: value.id, title, artist, duration, artwork };
}

// Moves the party along when songs finish.
function advanceParty(party, now = Date.now()) {
    while (party.current && now >= party.current.startedAt + party.current.duration * 1000 + 1500) {
        const endedAt = party.current.startedAt + party.current.duration * 1000;
        const next = party.queue.shift();
        party.current = next ? { ...next, startedAt: Math.max(endedAt, now - 1000) } : null;
        party.updatedAt = now;
    }
}

function partyView(state, party, now = Date.now()) {
    advanceParty(party, now);
    const nameOf = id => state.accounts.get(id)?.username || id;
    return {
        channelId: party.channelId,
        host: nameOf(party.host),
        current: party.current ? { ...party.current, stream: deps(state).audiusStreamUrl(party.current.id) } : null,
        queue: party.queue.map(track => ({ ...track, addedBy: nameOf(track.addedBy) })),
        listeners: [...party.listeners].map(nameOf),
        now
    };
}

function partyChanged(state, channelId) {
    const party = state.parties.get(channelId);
    const audience = party ? [...party.listeners] : null;
    deps(state).liveSend(state, null, 'party', { channelId, active: Boolean(party), listeners: audience?.length || 0 });
}

// ---- Routes ------------------------------------------------------------------------

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/fun')) return false;
    const routes = [
        [/^\/api\/fun$/, overviewRoute],
        [/^\/api\/fun\/xp-event$/, xpEventRoute],
        [/^\/api\/fun\/giveaways(?:\/([a-f0-9]{12})\/(enter|end|cancel))?$/, giveawaysRoute],
        [/^\/api\/fun\/giveaways\/([a-f0-9]{12})$/, giveawayDeleteRoute],
        [/^\/api\/fun\/quest$/, questRoute],
        [/^\/api\/fun\/mystery-box$/, mysteryBoxRoute],
        [/^\/api\/fun\/tip$/, tipRoute],
        [/^\/api\/fun\/gift-online$/, giftOnlineRoute],
        [/^\/api\/fun\/weekly-reset$/, weeklyResetRoute],
        [/^\/api\/fun\/dev\/(sudo|effect|rain|spotlight)$/, devCommandRoute],
        [/^\/api\/fun\/sounds(?:\/([a-f0-9]{24}|builtin-[a-z]+)(?:\/(play))?)?$/, soundboardRoute],
        [/^\/api\/fun\/song\/(play|stop)$/, songBlastRoute],
        [/^\/api\/fun\/troll\/access(?:\/([^/]{1,64}))?$/, trollAccessRoute],
        [/^\/api\/fun\/invisible\/access(?:\/([^/]{1,64}))?$/, invisibleAccessRoute],
        [/^\/api\/fun\/friends(?:\/(request|accept|decline|cancel|remove))?$/, friendsRoute],
        [/^\/api\/fun\/instants\/(search|play)$/, instantsRoute],
        [/^\/api\/fun\/sounds-stop$/, soundStopRoute],
        [/^\/api\/fun\/instants\/audio\/([A-Za-z0-9_.%-]{1,160}\.mp3)$/, instantAudioRoute],
        [/^\/api\/fun\/troll\/gift$/, trollGiftRoute],
        [/^\/api\/fun\/troll\/prank$/, trollPrankRoute],
        [/^\/api\/fun\/hack$/, hackRoute],
        [/^\/api\/fun\/update-log(?:\/(seen))?$/, updateLogRoute],
        [/^\/api\/fun\/guestbook\/([^/]{1,64})(?:\/([a-f0-9]{12}))?$/, guestbookRoute],
        [/^\/api\/fun\/anthem$/, anthemRoute],
        [/^\/api\/fun\/online-history$/, onlineHistoryRoute],
        [/^\/api\/fun\/staff-apps(?:\/(settings))?$/, staffAppsRoute],
        [/^\/api\/fun\/staff-apps\/([a-f0-9]{12})(?:\/(review))?$/, staffAppRoute],
        [/^\/api\/fun\/party\/([^/]{1,80})(?:\/(queue|skip|join|leave))?$/, partyRoute]
    ];
    for (const [pattern, route] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            const handled = await route(ctx, match);
            if (handled !== false) return true;
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            ctx.deps.sendJson(ctx.response, error.statusCode || 500, {
                error: error.statusCode ? error.message : 'Something went wrong. Please try again.'
            });
            return true;
        }
    }
    ctx.deps.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

// ---- Friends ----------------------------------------------------------------------

const MAX_FRIENDS = 200;
const MAX_FRIEND_REQUESTS = 100;

function friendEntry(state, id, online) {
    const other = state.accounts.get(id);
    if (!other) return null;
    const status = other.status === 'invisible' ? 'online' : (other.status || 'online');
    return {
        username: other.username,
        nickname: other.nickname || '',
        avatar: deps(state).mediaUrl ? deps(state).mediaUrl(other, 'avatar') : null,
        online: online.has(id) && other.status !== 'invisible',
        status
    };
}

function friendsView(state, account) {
    ensureFunAccount(account);
    const online = deps(state).onlineUserIds(state);
    const list = ids => ids.map(id => friendEntry(state, id, online)).filter(Boolean);
    return {
        friends: list(account.friends).sort((a, b) => Number(b.online) - Number(a.online) || a.username.localeCompare(b.username)),
        incoming: list(account.friendRequestsIn),
        outgoing: list(account.friendRequestsOut)
    };
}

async function friendsRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    ensureFunAccount(account);
    const me = userId(account);
    if (request.method === 'GET' && !match[1]) {
        d.sendJson(ctx.response, 200, friendsView(state, account));
        return true;
    }
    if (request.method !== 'POST' || !match[1]) return false;
    const body = await d.readJson(request);
    const target = findMember(state, body.username);
    if (!target || target.banned) throw httpError(404, 'That member could not be found.');
    ensureFunAccount(target);
    const them = userId(target);
    if (them === me) throw httpError(400, 'You can’t friend yourself.');
    const without = (list, id) => list.filter(item => item !== id);
    const action = match[1];
    let mine = {};
    let theirs = {};
    let notify = null;
    if (action === 'request') {
        if (account.friends.includes(them)) throw httpError(409, 'You’re already friends.');
        if (account.blockedUsers?.includes(them) || target.blockedUsers?.includes(me)) throw httpError(403, 'You can’t send that person a friend request.');
        if (account.friendRequestsIn.includes(them)) {
            // They already asked you, so this just accepts.
            mine = { friends: [...account.friends, them], friendRequestsIn: without(account.friendRequestsIn, them) };
            theirs = { friends: [...target.friends, me], friendRequestsOut: without(target.friendRequestsOut, me) };
            notify = { type: 'accepted' };
        } else {
            if (account.friendRequestsOut.includes(them)) throw httpError(409, 'You already sent a request.');
            if (account.friends.length >= MAX_FRIENDS) throw httpError(400, `You can have up to ${MAX_FRIENDS} friends.`);
            if (account.friendRequestsOut.length >= MAX_FRIEND_REQUESTS || target.friendRequestsIn.length >= MAX_FRIEND_REQUESTS) {
                throw httpError(429, 'Too many pending friend requests.');
            }
            mine = { friendRequestsOut: [...account.friendRequestsOut, them] };
            theirs = { friendRequestsIn: [...target.friendRequestsIn, me] };
            notify = { type: 'request' };
        }
    } else if (action === 'accept') {
        if (!account.friendRequestsIn.includes(them)) throw httpError(404, 'There’s no request from that person.');
        mine = { friends: [...new Set([...account.friends, them])], friendRequestsIn: without(account.friendRequestsIn, them) };
        theirs = { friends: [...new Set([...target.friends, me])], friendRequestsOut: without(target.friendRequestsOut, me) };
        notify = { type: 'accepted' };
    } else if (action === 'decline') {
        mine = { friendRequestsIn: without(account.friendRequestsIn, them) };
        theirs = { friendRequestsOut: without(target.friendRequestsOut, me) };
    } else if (action === 'cancel') {
        mine = { friendRequestsOut: without(account.friendRequestsOut, them) };
        theirs = { friendRequestsIn: without(target.friendRequestsIn, me) };
    } else {
        mine = { friends: without(account.friends, them) };
        theirs = { friends: without(target.friends, me) };
    }
    Object.assign(account, mine);
    Object.assign(target, theirs);
    await d.saveAccountsNow([me, them]);
    d.liveSend(state, [them], 'friends', { from: account.username, ...(notify || { type: 'changed' }) });
    d.sendJson(ctx.response, 200, friendsView(state, account));
    return true;
}

function requireOwnerTools(ctx) {
    if (!ctx.deps.ownerToolRoles.has(ctx.account.role)) throw httpError(403, 'Owner tools are needed for that.');
}

function requireDeveloper(ctx) {
    if (ctx.account.role !== 'developer') throw httpError(403, 'Only developers can do that.');
}

// Co-Devs get the developer fun stuff (troll menu, invisible, dev commands) but not
// the XP, rank or moderation powers.
const DEV_FUN_ROLES = new Set(['developer', 'codev']);

// Developers and Co-Devs always have the troll menu; anyone else only while a developer allows it.
function canTroll(state, account) {
    return Boolean(account) && (DEV_FUN_ROLES.has(account.role) || funState(state).trollers.includes(userId(account)));
}

// Developers can always go invisible; anyone else only while a developer allows it.
function canGoInvisible(state, account) {
    return Boolean(account) && (DEV_FUN_ROLES.has(account.role) || funState(state).invisibles.includes(userId(account)));
}

function requireTroll(ctx) {
    if (!canTroll(ctx.state, ctx.account)) throw httpError(403, 'You don’t have access to the troll menu.');
}

function overviewRoute(ctx) {
    if (ctx.request.method !== 'GET') return false;
    const { state, account, deps: d } = ctx;
    ensureFunAccount(account);
    const fun = funState(state);
    const viewer = userId(account);
    const now = Date.now();
    const latest = fun.updateLogs.at(-1) || null;
    const quest = fun.quest;
    const today = features.dayKey(now, 'UTC');
    const parties = [...state.parties.values()]
        .filter(party => d.canAccessChannel(state, party.channelId, viewer))
        .map(party => {
            advanceParty(party, now);
            return { channelId: party.channelId, host: state.accounts.get(party.host)?.username || party.host, listeners: party.listeners.size, current: party.current ? { title: party.current.title, artist: party.current.artist } : null };
        });
    d.sendJson(ctx.response, 200, {
        xpEvent: activeXpEvent(state, now),
        giveaways: fun.giveaways.filter(item => d.canAccessChannel(state, item.channelId, viewer)).map(item => giveawayView(item, viewer)).reverse(),
        quest: quest ? { ...quest, contributors: undefined, contributorCount: Object.keys(quest.contributors || {}).length, mine: quest.contributors?.[viewer] || 0 } : null,
        updateLog: latest && account.seenUpdateLog !== latest.id ? latest : null,
        latestUpdateLog: latest,
        mysteryBox: { cost: MYSTERY_BOX_COST, openedToday: account.mysteryBoxes.day === today && !powers.on(account, 'boxes') ? account.mysteryBoxes.opened : 0, dailyLimit: MYSTERY_BOX_DAILY_LIMIT },
        tips: { sentToday: account.tips.day === today ? account.tips.sent : 0, dailyLimit: TIP_DAILY_LIMIT, min: TIP_MIN, max: TIP_MAX },
        parties,
        trollAccess: canTroll(state, account),
        invisibleAccess: canGoInvisible(state, account),
        now
    });
    return true;
}

async function xpEventRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    requireOwnerTools(ctx);
    const fun = funState(state);
    const previous = fun.xpEvent;
    if (request.method === 'DELETE') {
        fun.xpEvent = null;
    } else if (request.method === 'POST') {
        const body = await d.readJson(request);
        const multiplier = Number(body.multiplier);
        const minutes = Number(body.minutes);
        const title = cleanLine(body.title || '', 60);
        if (!XP_EVENT_MULTIPLIERS.has(multiplier)) throw httpError(400, 'Choose double (2×) or triple (3×) XP.');
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > XP_EVENT_MAX_MINUTES) throw httpError(400, 'Run it for 5 minutes to 7 days.');
        if (title === null) throw httpError(400, 'Keep the event name under 60 characters.');
        fun.xpEvent = {
            multiplier,
            title: title || (multiplier === 3 ? 'Triple XP' : 'Double XP'),
            startedAt: new Date().toISOString(),
            endsAt: new Date(Date.now() + minutes * 60000).toISOString(),
            by: account.username
        };
    } else {
        return false;
    }
    try {
        await save(state);
    } catch (error) {
        fun.xpEvent = previous;
        throw error;
    }
    if (fun.xpEvent) {
        d.postChannelMessage(state, 'general', 'System', `⚡ **${fun.xpEvent.title}** is on! Messages earn ${fun.xpEvent.multiplier}× XP for a limited time.`, 'system').catch(() => {});
    }
    broadcast(state, 'xpEvent');
    d.sendJson(ctx.response, 200, { xpEvent: activeXpEvent(state) });
    return true;
}

async function giveawaysRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const fun = funState(state);
    const viewer = userId(account);
    if (request.method !== 'POST') return false;
    if (!match[1]) {
        requireOwnerTools(ctx);
        const body = await d.readJson(request);
        const title = cleanLine(body.title || '', 80);
        const prize = Number(body.prize);
        const winners = Number(body.winners ?? 1);
        const minutes = Number(body.minutes);
        const channelId = typeof body.channel === 'string' ? body.channel : 'general';
        if (!title) throw httpError(400, 'Give the giveaway a name (up to 80 characters).');
        if (!Number.isInteger(prize) || prize < 1 || prize > MAX_GIVEAWAY_PRIZE) throw httpError(400, `The prize can be 1 to ${MAX_GIVEAWAY_PRIZE.toLocaleString()} XP.`);
        if (!Number.isInteger(winners) || winners < 1 || winners > MAX_GIVEAWAY_WINNERS) throw httpError(400, `Pick 1 to ${MAX_GIVEAWAY_WINNERS} winners.`);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw httpError(400, 'Run it for 1 minute to 7 days.');
        if (!d.getChannel(state, channelId) || !d.canAccessChannel(state, channelId, viewer)) throw httpError(400, 'Choose a channel to announce it in.');
        if (fun.giveaways.filter(item => item.status === 'open').length >= MAX_GIVEAWAYS_OPEN) throw httpError(409, 'Too many giveaways are running. End one first.');
        const giveaway = {
            id: newId(), title, prize, winners, channelId, entrants: [], status: 'open',
            endsAt: new Date(Date.now() + minutes * 60000).toISOString(), createdAt: new Date().toISOString(), by: account.username, winnerNames: []
        };
        fun.giveaways.push(giveaway);
        try {
            await save(state);
        } catch (error) {
            fun.giveaways = fun.giveaways.filter(item => item !== giveaway);
            throw error;
        }
        d.postChannelMessage(state, channelId, 'System', `🎁 Giveaway: **${title}**! ${winners} winner${winners === 1 ? '' : 's'} get${winners === 1 ? 's' : ''} ${prize} XP. Hit **Join giveaway** below to enter!`, 'system', { giveawayId: giveaway.id }).catch(() => {});
        broadcast(state, 'giveaways');
        d.sendJson(ctx.response, 201, { giveaway: giveawayView(giveaway, viewer) });
        return true;
    }
    const giveaway = fun.giveaways.find(item => item.id === match[1]);
    if (!giveaway || !d.canAccessChannel(state, giveaway.channelId, viewer)) throw httpError(404, 'That giveaway is gone.');
    if (match[2] === 'end') {
        requireOwnerTools(ctx);
        if (giveaway.status !== 'open') throw httpError(409, 'That giveaway already ended.');
        await endGiveaway(state, giveaway);
        await save(state);
        d.sendJson(ctx.response, 200, { giveaway: giveawayView(giveaway, viewer) });
        return true;
    }
    if (match[2] === 'cancel') {
        requireOwnerTools(ctx);
        if (giveaway.status !== 'open') throw httpError(409, 'That giveaway already ended.');
        const before = { status: giveaway.status, endedAt: giveaway.endedAt, cancelledBy: giveaway.cancelledBy };
        giveaway.status = 'cancelled';
        giveaway.endedAt = new Date().toISOString();
        giveaway.cancelledBy = account.username;
        try {
            await save(state);
        } catch (error) {
            Object.assign(giveaway, before);
            throw error;
        }
        d.recordAudit?.(state, { actor: account.username, action: 'giveaway.cancel', target: giveaway.title, details: `${giveaway.prize} XP` });
        d.postChannelMessage(state, giveaway.channelId, 'System', `Giveaway **${giveaway.title}** was cancelled. No one won.`, 'system').catch(() => {});
        broadcast(state, 'giveaways');
        d.sendJson(ctx.response, 200, { giveaway: giveawayView(giveaway, viewer) });
        return true;
    }
    if (giveaway.status !== 'open' || Date.parse(giveaway.endsAt) <= Date.now()) throw httpError(409, 'That giveaway has ended.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t enter giveaways while muted.');
    const entered = giveaway.entrants.includes(viewer);
    giveaway.entrants = entered ? giveaway.entrants.filter(id => id !== viewer) : [...giveaway.entrants, viewer];
    try {
        await save(state);
    } catch (error) {
        giveaway.entrants = entered ? [...giveaway.entrants, viewer] : giveaway.entrants.filter(id => id !== viewer);
        throw error;
    }
    d.sendJson(ctx.response, 200, { giveaway: giveawayView(giveaway, viewer) });
    return true;
}

async function giveawayDeleteRoute(ctx, match) {
    if (ctx.request.method !== 'DELETE') return false;
    requireOwnerTools(ctx);
    const fun = funState(ctx.state);
    const previous = fun.giveaways;
    if (!previous.some(item => item.id === match[1])) throw httpError(404, 'That giveaway is gone.');
    fun.giveaways = previous.filter(item => item.id !== match[1]);
    try {
        await save(ctx.state);
    } catch (error) {
        fun.giveaways = previous;
        throw error;
    }
    broadcast(ctx.state, 'giveaways');
    ctx.deps.sendJson(ctx.response, 200, { ok: true });
    return true;
}

async function questRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    requireOwnerTools(ctx);
    const fun = funState(state);
    const previous = fun.quest;
    if (request.method === 'DELETE') {
        fun.quest = null;
    } else if (request.method === 'POST') {
        const body = await d.readJson(request);
        const title = cleanLine(body.title || '', 80);
        const goal = Number(body.goal);
        const reward = Number(body.reward);
        const hours = Number(body.hours);
        if (!title) throw httpError(400, 'Give the quest a name (up to 80 characters).');
        if (!Number.isInteger(goal) || goal < 10 || goal > MAX_QUEST_GOAL) throw httpError(400, `Set a goal of 10 to ${MAX_QUEST_GOAL.toLocaleString()} messages.`);
        if (!Number.isInteger(reward) || reward < 10 || reward > MAX_QUEST_REWARD) throw httpError(400, `Rewards can be 10 to ${MAX_QUEST_REWARD.toLocaleString()} XP.`);
        if (!Number.isInteger(hours) || hours < 1 || hours > 14 * 24) throw httpError(400, 'Run it for 1 hour to 14 days.');
        if (previous?.status === 'active') throw httpError(409, 'A quest is already running. End it first.');
        fun.quest = {
            id: newId(), title, goal, reward, progress: 0, contributors: {}, status: 'active',
            startedAt: new Date().toISOString(), endsAt: new Date(Date.now() + hours * 3600000).toISOString(), by: account.username
        };
    } else {
        return false;
    }
    try {
        await save(state);
    } catch (error) {
        fun.quest = previous;
        throw error;
    }
    if (fun.quest) {
        d.postChannelMessage(state, 'general', 'System', `🗺️ New server quest: **${fun.quest.title}**. Send ${fun.quest.goal.toLocaleString()} messages together and everyone who helps gets ${fun.quest.reward} XP!`, 'system').catch(() => {});
    }
    broadcast(state, 'quest');
    d.sendJson(ctx.response, 200, { quest: fun.quest });
    return true;
}

function rollMysteryBox() {
    const total = MYSTERY_TABLE.reduce((sum, [weight]) => sum + weight, 0);
    let roll = crypto.randomInt(total);
    for (const [weight, reward] of MYSTERY_TABLE) {
        if (roll < weight) return reward;
        roll -= weight;
    }
    return MYSTERY_TABLE[0][1];
}

async function mysteryBoxRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    ensureFunAccount(account);
    const today = features.dayKey(Date.now(), 'UTC');
    const opened = account.mysteryBoxes.day === today ? account.mysteryBoxes.opened : 0;
    const lucky = powers.on(account, 'boxes');
    if (opened >= MYSTERY_BOX_DAILY_LIMIT && !lucky) throw httpError(429, `You can open ${MYSTERY_BOX_DAILY_LIMIT} boxes a day. Come back tomorrow.`);
    const unlimited = d.hasUnlimitedXp(account);
    if (!unlimited && d.spendableXp(account) < MYSTERY_BOX_COST) throw httpError(400, `You need ${MYSTERY_BOX_COST - d.spendableXp(account)} more XP to open a box.`);
    const before = structuredClone({ spentXp: account.spentXp, xp: account.xp, weeklyXp: account.weeklyXp, weeklyXpWeek: account.weeklyXpWeek, owned: account.owned, mysteryBoxes: account.mysteryBoxes });
    if (!unlimited) account.spentXp = (Number(account.spentXp) || 0) + MYSTERY_BOX_COST;
    let reward = lucky ? { item: true } : rollMysteryBox();
    let prize;
    if (reward.item) {
        const choices = d.shopItems.filter(item => !account.owned.includes(item.id) && item.cost <= 1500 && !item.season && !item.exclusive);
        if (choices.length) {
            const item = lucky ? choices.reduce((best, option) => option.cost > best.cost ? option : best) : choices[crypto.randomInt(choices.length)];
            account.owned = [...account.owned, item.id];
            prize = { kind: 'item', item: { id: item.id, name: item.name, slot: item.slot, description: item.description } };
        } else {
            reward = lucky ? { xp: 600, jackpot: true } : { xp: 300 };
        }
    }
    if (!prize) {
        features.addXp(account, reward.xp);
        prize = { kind: 'xp', xp: reward.xp, jackpot: Boolean(reward.jackpot) };
    }
    account.mysteryBoxes = { day: today, opened: opened + 1, total: (account.mysteryBoxes.total || 0) + 1 };
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    d.sendJson(ctx.response, 200, { prize, balance: d.spendableXp(account), openedToday: lucky ? 0 : account.mysteryBoxes.opened });
    return true;
}

async function tipRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    ensureFunAccount(account);
    const body = await d.readJson(request);
    const targetId = String(body.username || '').trim().toLowerCase();
    const target = state.accounts.get(targetId);
    const amount = Number(body.amount);
    const note = cleanLine(body.note || '', 100);
    if (!target || target.banned) throw httpError(404, 'That member could not be found.');
    if (targetId === userId(account)) throw httpError(400, 'You can’t tip yourself.');
    if (!Number.isInteger(amount) || amount < TIP_MIN || amount > TIP_MAX) throw httpError(400, `Tips can be ${TIP_MIN} to ${TIP_MAX} XP.`);
    if (note === null) throw httpError(400, 'Keep the note under 100 characters.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t send tips while muted.');
    if (account.role !== 'developer' && Date.now() - Date.parse(account.createdAt || 0) < TIP_MIN_ACCOUNT_AGE_MS) {
        throw httpError(403, 'Accounts can send tips once they’re 3 days old.');
    }
    if (target.blockedUsers?.includes(userId(account))) throw httpError(403, 'You can’t tip that member.');
    const today = features.dayKey(Date.now(), 'UTC');
    const sentToday = account.tips.day === today ? account.tips.sent : 0;
    if (sentToday + amount > TIP_DAILY_LIMIT) throw httpError(429, `You can tip ${TIP_DAILY_LIMIT} XP a day. ${Math.max(0, TIP_DAILY_LIMIT - sentToday)} XP left today.`);
    const unlimited = d.hasUnlimitedXp(account);
    if (!unlimited && d.spendableXp(account) < amount) throw httpError(400, 'You don’t have enough XP for that tip.');
    const before = { spentXp: account.spentXp, tips: { ...account.tips } };
    const targetGifts = target.xpGifts ? [...target.xpGifts] : [];
    if (!unlimited) account.spentXp = (Number(account.spentXp) || 0) + amount;
    account.tips = { day: today, sent: sentToday + amount };
    const gift = d.queueXpGift(state, target, { amount, from: account.username, note: (!d.accountIsGhosted(account) && note) || 'Sent you a tip!' });
    try {
        await d.saveAccountsNow([userId(account), targetId]);
    } catch (error) {
        Object.assign(account, before);
        target.xpGifts = targetGifts;
        throw error;
    }
    d.liveSend(state, [targetId], 'xpGift', gift);
    d.sendJson(ctx.response, 200, { ok: true, balance: d.spendableXp(account), sentToday: account.tips.sent, dailyLimit: TIP_DAILY_LIMIT });
    return true;
}

async function giftOnlineRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireDeveloper(ctx);
    const body = await d.readJson(request);
    const amount = Number(body.amount);
    const note = cleanLine(body.note || '', 120);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_GIFT_ONLINE) throw httpError(400, `Gift 1 to ${MAX_GIFT_ONLINE.toLocaleString()} XP.`);
    if (note === null) throw httpError(400, 'Keep the note under 120 characters.');
    const ids = [...d.onlineUserIds(state)].filter(id => {
        const member = state.accounts.get(id);
        return id !== userId(account) && member && !member.banned && (member.xpGifts?.length || 0) < 50;
    });
    const gifts = ids.map(id => [id, d.queueXpGift(state, state.accounts.get(id), { amount, from: account.username, note: note || 'A gift for everyone online!' })]);
    try {
        if (ids.length) await d.saveAccountsNow(ids);
    } catch (error) {
        for (const [id, gift] of gifts) {
            const member = state.accounts.get(id);
            member.xpGifts = member.xpGifts.filter(item => item.id !== gift.id);
        }
        throw error;
    }
    for (const [id, gift] of gifts) d.liveSend(state, [id], 'xpGift', gift);
    d.sendJson(ctx.response, 200, { ok: true, gifted: ids.length });
    return true;
}

// Puts everyone's weekly XP back to 0. Levels, total XP and balances stay as they are.
async function weeklyResetRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireDeveloper(ctx);
    const before = [...state.accounts].filter(([, member]) => member.weeklyXp > 0).map(([id, member]) => [id, member.weeklyXp]);
    for (const [id] of before) state.accounts.get(id).weeklyXp = 0;
    try {
        if (before.length) await d.saveAccountsNow(before.map(([id]) => id));
    } catch (error) {
        // Add back rather than overwrite, so XP earned while saving isn't lost.
        for (const [id, xp] of before) state.accounts.get(id).weeklyXp += xp;
        throw error;
    }
    state.usersCache = null;
    d.recordAudit?.(state, { actor: account.username, action: 'xp.weeklyReset', target: 'Weekly XP', details: `${before.length} member${before.length === 1 ? '' : 's'}` });
    d.sendJson(ctx.response, 200, { ok: true, reset: before.length });
    return true;
}

// ---- Developer fun commands ---------------------------------------------------------
// /sudo, /confetti, /emojirain, /shake, /flip, /rain and /spotlight. Developers only.

const DEV_EFFECTS = new Set(['confetti', 'emojirain', 'shake', 'flip']);
const DEV_EFFECT_COOLDOWN_MS = 3000;
const MAX_RAIN_XP = 50000;
const RAIN_PEOPLE = 10;
const SPOTLIGHT_MAX_MINUTES = 60;

function findMember(state, name) {
    const key = String(name || '').trim().replace(/^@/, '').toLowerCase();
    return key ? state.accounts.get(key) || null : null;
}

function devChannel(ctx, channelId) {
    const { state, account, deps: d } = ctx;
    const channel = typeof channelId === 'string' ? d.getChannel(state, channelId) : null;
    if (!channel || !d.canAccessChannel(state, channelId, userId(account))) throw httpError(404, 'Channel not found.');
    if (channel.forum || channelId === 'vortex-global') throw httpError(400, 'That doesn’t work in this channel.');
    return channel;
}

async function devCommandRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const action = match[1];
    // Co-Devs get the fun commands; making XP rain stays developer-only.
    if (!DEV_FUN_ROLES.has(account.role) || (action === 'rain' && account.role !== 'developer')) {
        throw httpError(403, action === 'rain' ? 'Only developers can make it rain XP.' : 'Only developers and Co-Devs can do that.');
    }
    const body = await d.readJson(request);
    const fun = funState(state);

    if (action === 'sudo') {
        const channel = devChannel(ctx, body.channel);
        const target = findMember(state, body.username);
        if (!target) throw httpError(404, 'No member has that username.');
        if (target.role === 'developer' && account.role !== 'developer') throw httpError(403, 'You can’t sudo a developer.');
        if (!d.canAccessChannel(state, channel.id, userId(target))) throw httpError(400, `${target.username} can’t see this channel.`);
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!content || content.length > 1000) throw httpError(400, 'Write a message of up to 1000 characters.');
        // The member it's pinned on, and staff, can see who really sent it.
        const message = await d.postChannelMessage(state, channel.id, target.username, content, 'user', { forcedBy: account.username });
        d.recordAudit(state, { actor: account.username, action: 'dev.sudo', target: target.username, details: `#${channel.name}: ${content}` });
        d.sendJson(ctx.response, 201, { ok: true, id: message.id });
        return true;
    }

    if (action === 'effect') {
        const effect = String(body.effect || '');
        if (!DEV_EFFECTS.has(effect)) throw httpError(400, 'Unknown effect.');
        const now = Date.now();
        if (now - (fun.lastDevEffectAt || 0) < DEV_EFFECT_COOLDOWN_MS) throw httpError(429, 'Give the last effect a few seconds.');
        fun.lastDevEffectAt = now;
        let emoji = '🎉';
        if (effect === 'emojirain') {
            emoji = cleanLine(body.emoji || '🎉', 16) || '🎉';
            if (/[<>]/.test(emoji)) throw httpError(400, 'Pick an emoji.');
        }
        d.liveSend(state, null, 'devEffect', { effect, emoji, by: account.username });
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }

    if (action === 'rain') {
        const channel = devChannel(ctx, body.channel);
        const amount = Number(body.amount);
        if (!Number.isInteger(amount) || amount < 10 || amount > MAX_RAIN_XP) throw httpError(400, `Make it rain 10 to ${MAX_RAIN_XP.toLocaleString()} XP.`);
        const pool = [...d.onlineUserIds(state)].filter(id => {
            const member = state.accounts.get(id);
            return id !== userId(account) && member && !member.banned && (member.xpGifts?.length || 0) < 50
                && d.canAccessChannel(state, channel.id, id);
        });
        for (let index = pool.length - 1; index > 0; index -= 1) {
            const swap = Math.floor(Math.random() * (index + 1));
            [pool[index], pool[swap]] = [pool[swap], pool[index]];
        }
        const lucky = pool.slice(0, RAIN_PEOPLE);
        if (!lucky.length) throw httpError(400, 'Nobody else is online to catch it.');
        const each = Math.max(1, Math.floor(amount / lucky.length));
        const gifts = lucky.map(id => [id, d.queueXpGift(state, state.accounts.get(id), { amount: each, from: account.username, note: '💸 Caught some XP in the rain!' })]);
        try {
            await d.saveAccountsNow(lucky);
        } catch (error) {
            for (const [id, gift] of gifts) {
                const member = state.accounts.get(id);
                member.xpGifts = member.xpGifts.filter(item => item.id !== gift.id);
            }
            throw error;
        }
        for (const [id, gift] of gifts) d.liveSend(state, [id], 'xpGift', gift);
        const names = lucky.map(id => state.accounts.get(id).username);
        d.postChannelMessage(state, channel.id, 'System', `💸 **${account.username}** made it rain! ${names.join(', ')} caught ${each.toLocaleString()} XP each.`, 'system').catch(() => {});
        d.liveSend(state, null, 'devEffect', { effect: 'emojirain', emoji: '💸', by: account.username });
        d.recordAudit(state, { actor: account.username, action: 'dev.rain', details: `${each} XP to ${names.join(', ')}` });
        d.sendJson(ctx.response, 200, { ok: true, each, names });
        return true;
    }

    // spotlight
    const target = findMember(state, body.username);
    if (!target) throw httpError(404, 'No member has that username.');
    const minutes = body.minutes === undefined ? 10 : Number(body.minutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > SPOTLIGHT_MAX_MINUTES) throw httpError(400, `Spotlight for 0 to ${SPOTLIGHT_MAX_MINUTES} minutes.`);
    const before = { ...fun.spotlights };
    const now = Date.now();
    for (const [id, until] of Object.entries(fun.spotlights)) if (!(until > now)) delete fun.spotlights[id];
    if (minutes === 0) delete fun.spotlights[userId(target)];
    else fun.spotlights[userId(target)] = now + minutes * 60000;
    try {
        await d.saveExtras(state);
    } catch (error) {
        fun.spotlights = before;
        throw error;
    }
    if (minutes && typeof body.channel === 'string' && d.canAccessChannel(state, body.channel, userId(account))) {
        d.postChannelMessage(state, body.channel, 'System', `🌟 **${target.username}** is in the spotlight!`, 'system').catch(() => {});
    }
    state.usersCache = null;
    d.liveSend(state, null, 'presence', {});
    d.sendJson(ctx.response, 200, { ok: true, username: target.username, until: minutes ? new Date(fun.spotlights[userId(target)]).toISOString() : null });
    return true;
}

// ---- Soundboard ----------------------------------------------------------------------
// Developers play clips for everyone online. Listeners only get the sound, never who
// played it. Uploaded clips live in file storage; only their details are kept here.

const BUILTIN_SOUNDS = ['ding', 'boing', 'laser', 'alarm', 'drum', 'fanfare', 'airhorn', 'fart'];
const MAX_SOUNDS = 40;
const SOUND_COOLDOWN_MS = 800;

// ---- Myinstants search -------------------------------------------------------------
// Search their catalog from the troll menu. The server fetches the mp3s and hands
// them on, so they still play where myinstants itself is blocked.
const INSTANTS_ORIGIN = 'https://www.myinstants.com';
const INSTANTS_SEARCH_TTL_MS = 10 * 60 * 1000;
const INSTANTS_MAX_FILE = 3 * 1024 * 1024;
const INSTANTS_CACHE_BYTES = 40 * 1024 * 1024;
const INSTANT_FILE = /^[A-Za-z0-9_.%-]{1,160}\.mp3$/;

function instantsFetch(state) {
    return deps(state)?.fetchInstants || ((url, options) => fetch(url, options));
}

function decodeEntities(text) {
    return String(text)
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function parseInstants(html) {
    const results = [];
    const seen = new Set();
    const pattern = /play\('\/media\/sounds\/([^']+?\.mp3)'[\s\S]{0,600}?class="instant-link[^"]*"[^>]*>([^<]{1,120})</g;
    let match;
    while ((match = pattern.exec(html)) && results.length < 60) {
        const file = match[1];
        if (!INSTANT_FILE.test(file) || seen.has(file)) continue;
        seen.add(file);
        results.push({ file, name: cleanLine(decodeEntities(match[2]), 80) || file.replace(/\.mp3$/, '') });
    }
    return results;
}

async function searchInstants(state, query, page) {
    state.instantsSearchCache ||= new Map();
    const key = `${query.toLowerCase()}|${page}`;
    const cached = state.instantsSearchCache.get(key);
    if (cached && Date.now() - cached.at < INSTANTS_SEARCH_TTL_MS) return cached.results;
    const url = query
        ? `${INSTANTS_ORIGIN}/en/search/?name=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ''}`
        : `${INSTANTS_ORIGIN}/en/index/us/${page > 1 ? `?page=${page}` : ''}`;
    let html;
    try {
        const response = await instantsFetch(state)(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OrbitChat)', Accept: 'text/html' }, signal: AbortSignal.timeout(8000) });
        if (response.status === 404) return [];
        if (!response.ok) throw new Error(`status ${response.status}`);
        html = await response.text();
    } catch (error) {
        console.warn(`Myinstants search failed: ${error.message}`);
        throw httpError(502, 'Couldn’t reach Myinstants. Try again in a moment.');
    }
    const results = parseInstants(html);
    if (state.instantsSearchCache.size > 300) state.instantsSearchCache.clear();
    state.instantsSearchCache.set(key, { at: Date.now(), results });
    return results;
}

// Pressing a playing sound again stops it for everyone who heard it.
async function soundStopRoute(ctx) {
    const { state, request, deps: d } = ctx;
    requireTroll(ctx);
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request).catch(() => ({}));
    let listeners = null;
    if (typeof body?.username === 'string' && body.username.trim()) listeners = [userId(trollTarget(ctx, body.username))];
    d.liveSend(state, listeners, 'sfxStop', {});
    d.sendJson(ctx.response, 200, { ok: true });
    return true;
}

async function instantsRoute(ctx, match) {
    const { state, request, deps: d } = ctx;
    requireTroll(ctx);
    if (match[1] === 'search') {
        if (request.method !== 'GET') return false;
        const url = new URL(request.url || '/', 'http://localhost');
        const query = cleanLine(url.searchParams.get('q') || '', 60);
        const page = Math.max(1, Math.min(20, Number(url.searchParams.get('page')) || 1));
        const results = await searchInstants(state, query, page);
        d.sendJson(ctx.response, 200, {
            query,
            page,
            results: results.map(item => ({ ...item, preview: `/api/fun/instants/audio/${item.file}` })),
            more: results.length >= 20
        });
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request).catch(() => ({}));
    const file = typeof body?.file === 'string' ? body.file : '';
    if (!INSTANT_FILE.test(file)) throw httpError(400, 'Pick a sound from the search.');
    let listeners = null;
    if (typeof body.username === 'string' && body.username.trim()) listeners = [userId(trollTarget(ctx, body.username))];
    const fun = funState(state);
    const now = Date.now();
    if (now - (fun.lastSoundAt || 0) < SOUND_COOLDOWN_MS) throw httpError(429, 'One sound at a time.');
    fun.lastSoundAt = now;
    d.liveSend(state, listeners, 'sfx', { url: `/api/fun/instants/audio/${file}` });
    d.sendJson(ctx.response, 200, { ok: true, listeners: listeners ? 1 : state.live?.clients?.size || 0 });
    return true;
}

// Any signed-in person can load a clip (they're the ones hearing it); kept in a small memory cache.
async function instantAudioRoute(ctx, match) {
    const { state, request, response } = ctx;
    if (request.method !== 'GET') return false;
    const file = match[1];
    state.instantsAudioCache ||= { map: new Map(), bytes: 0 };
    const cache = state.instantsAudioCache;
    let data = cache.map.get(file);
    if (data) {
        cache.map.delete(file);
        cache.map.set(file, data);
    } else {
        try {
            const upstream = await instantsFetch(state)(`${INSTANTS_ORIGIN}/media/sounds/${file}`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OrbitChat)' }, signal: AbortSignal.timeout(10000) });
            if (upstream.status === 404) throw httpError(404, 'Sound not found.');
            if (!upstream.ok) throw new Error(`status ${upstream.status}`);
            if (Number(upstream.headers.get('content-length') || 0) > INSTANTS_MAX_FILE) throw httpError(413, 'That sound is too long.');
            data = Buffer.from(await upstream.arrayBuffer());
        } catch (error) {
            if (error.statusCode) throw error;
            console.warn(`Myinstants audio failed: ${error.message}`);
            throw httpError(502, 'Couldn’t load that sound.');
        }
        if (data.length > INSTANTS_MAX_FILE) throw httpError(413, 'That sound is too long.');
        cache.map.set(file, data);
        cache.bytes += data.length;
        for (const [key, value] of cache.map) {
            if (cache.bytes <= INSTANTS_CACHE_BYTES) break;
            cache.map.delete(key);
            cache.bytes -= value.length;
        }
    }
    response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400' });
    response.end(data);
    return true;
}

function soundView(sound) {
    return { id: sound.id, name: sound.name, emoji: sound.emoji || '🔊', size: sound.size, createdAt: sound.createdAt };
}

// Used by the /sounds/<id> file route: any signed-in member may fetch a clip.
function findSound(state, id) {
    const sound = (state.extras?.plus?.fun?.sounds || []).find(item => item.id === id);
    return sound ? { id: sound.id, name: 'sound', size: sound.size, type: sound.type, kind: 'audio' } : null;
}

async function soundboardRoute(ctx, match) {
    const { state, request, deps: d } = ctx;
    const fun = funState(state);
    const [, id, action] = match;
    // Anyone with the troll menu can play sounds; only developers add or delete them.
    if (request.method === 'GET' || action === 'play') requireTroll(ctx);
    else requireDeveloper(ctx);

    if (!id && request.method === 'GET') {
        d.sendJson(ctx.response, 200, { builtin: BUILTIN_SOUNDS, sounds: fun.sounds.map(soundView), max: MAX_SOUNDS });
        return true;
    }

    if (!id && request.method === 'POST') {
        if (fun.sounds.length >= MAX_SOUNDS) {
            request.resume();
            throw httpError(400, `You can keep ${MAX_SOUNDS} sounds. Delete one first.`);
        }
        let name = '';
        try { name = decodeURIComponent(String(request.headers['x-sound-name'] || '')); } catch { name = ''; }
        name = cleanLine(name, 40) || 'Sound';
        let emoji = '';
        try { emoji = decodeURIComponent(String(request.headers['x-sound-emoji'] || '')); } catch { emoji = ''; }
        emoji = cleanLine(emoji, 8) || '🔊';
        const meta = await state.uploads.acceptSound(request);
        const sound = { id: meta.id, name, emoji, size: meta.size, type: meta.type, createdAt: new Date().toISOString() };
        fun.sounds.push(sound);
        try {
            await d.saveExtras(state);
        } catch (error) {
            fun.sounds = fun.sounds.filter(item => item !== sound);
            state.uploads.remove(meta.id);
            throw error;
        }
        d.sendJson(ctx.response, 201, { sound: soundView(sound) });
        return true;
    }

    if (id && !action && request.method === 'DELETE') {
        const sound = fun.sounds.find(item => item.id === id);
        if (!sound) throw httpError(404, 'Sound not found.');
        fun.sounds = fun.sounds.filter(item => item !== sound);
        try {
            await d.saveExtras(state);
        } catch (error) {
            fun.sounds.push(sound);
            throw error;
        }
        state.uploads.remove(sound.id);
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }

    if (id && action === 'play' && request.method === 'POST') {
        // With a username, only that person hears it.
        const body = await d.readJson(request).catch(() => ({}));
        let listeners = null;
        if (typeof body?.username === 'string' && body.username.trim()) {
            const target = trollTarget(ctx, body.username);
            listeners = [userId(target)];
        }
        let payload;
        if (id.startsWith('builtin-')) {
            const name = id.slice('builtin-'.length);
            if (!BUILTIN_SOUNDS.includes(name)) throw httpError(404, 'Sound not found.');
            payload = { builtin: name };
        } else {
            const sound = fun.sounds.find(item => item.id === id);
            if (!sound) throw httpError(404, 'Sound not found.');
            payload = { url: `/sounds/${sound.id}` };
        }
        const now = Date.now();
        if (now - (fun.lastSoundAt || 0) < SOUND_COOLDOWN_MS) throw httpError(429, 'One sound at a time.');
        fun.lastSoundAt = now;
        // No sender on purpose: it just plays.
        d.liveSend(state, listeners, 'sfx', payload);
        d.sendJson(ctx.response, 200, { ok: true, listeners: listeners ? 1 : state.live?.clients?.size || 0 });
        return true;
    }
    return false;
}

// Play a song for everyone who is online. Anyone with the troll menu can do it;
// the song opens and autoplays in each person's music player.
const SONG_BLAST_COOLDOWN_MS = 1500;
const AUDIUS_ID = /^[A-Za-z0-9]{1,24}$/;
const AUDIUS_STREAM_URL = /^https:\/\/api\.audius\.co\/v1\/tracks\/[A-Za-z0-9]{1,24}\/stream\?app_name=Orbit$/;
const SOUNDCLOUD_BLAST = /^https:\/\/(?:(?:www\.|m\.|on\.)?soundcloud\.com)\/[^\s"'<>]{1,400}$/;
const HTTPS_IMAGE = /^https:\/\/[^\s"'<>]{1,400}$/;

async function songBlastRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    requireTroll(ctx);
    const fun = funState(state);
    const [, action] = match;

    if (action === 'stop' && request.method === 'POST') {
        fun.songBlast = null;
        d.liveSend(state, null, 'forceSong', { stop: true, by: account.username });
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }

    if (action === 'play' && request.method === 'POST') {
        const now = Date.now();
        if (now - (fun.lastSongBlastAt || 0) < SONG_BLAST_COOLDOWN_MS) throw httpError(429, 'Give the last song a moment.');
        const body = await d.readJson(request).catch(() => ({}));
        const title = cleanLine(typeof body.title === 'string' ? body.title : '', 120) || 'A song';
        const artist = cleanLine(typeof body.artist === 'string' ? body.artist : '', 80);
        const artwork = HTTPS_IMAGE.test(String(body.artwork || '')) ? body.artwork : null;
        let payload;
        if (body.source === 'audius') {
            if (!AUDIUS_ID.test(String(body.id || '')) || !AUDIUS_STREAM_URL.test(String(body.stream || ''))) {
                throw httpError(400, 'That song can’t be played.');
            }
            payload = {
                source: 'audius', id: body.id, stream: body.stream, title, artist, artwork,
                url: SOUNDCLOUD_BLAST.test(String(body.url || '')) || /^https:\/\/audius\.co\//.test(String(body.url || '')) ? body.url : null,
                duration: Number.isFinite(body.duration) ? Math.round(body.duration) : null
            };
        } else if (body.source === 'soundcloud') {
            if (!SOUNDCLOUD_BLAST.test(String(body.url || ''))) throw httpError(400, 'Paste a soundcloud.com track link.');
            payload = { source: 'soundcloud', url: body.url, title, artist, artwork };
        } else {
            throw httpError(400, 'Pick a song first.');
        }
        fun.lastSongBlastAt = now;
        fun.songBlast = { ...payload, by: account.username, at: now };
        d.liveSend(state, null, 'forceSong', { ...payload, by: account.username });
        d.sendJson(ctx.response, 200, { ok: true, listeners: state.live?.clients?.size || 0 });
        return true;
    }
    return false;
}

// ---- Troll menu --------------------------------------------------------------------
// Developers choose who else gets the troll menu (soundboard and troll gifts).

const TROLL_GIFT_COOLDOWN_MS = 5000;
const BACKWARDS_MS = 2 * 60000;
const FAKE_PROMOTION_RANKS = ['trialmod', 'moderator', 'seniormod', 'headmod', 'admin', 'manager', 'coowner', 'owner'];

// Someone who is online right now and fair game for this troller.
function trollTarget(ctx, name) {
    const { state, account } = ctx;
    const target = findMember(state, name);
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    if (userId(target) !== userId(account) && target.role === 'developer' && account.role !== 'developer') throw httpError(403, 'You can’t troll a developer.');
    if (!state.live?.clients?.get(userId(target))?.size) throw httpError(400, `${target.username} isn’t online right now.`);
    return target;
}

function trollCooldown(ctx) {
    const cooldowns = ctx.state.trollGiftCooldowns ||= new Map();
    const now = Date.now();
    if (now - (cooldowns.get(userId(ctx.account)) || 0) < TROLL_GIFT_COOLDOWN_MS) throw httpError(429, 'Wait a few seconds before the next one.');
    cooldowns.set(userId(ctx.account), now);
}

// Fake ban screens and fake promotions. Nothing real changes: it's a pop-up on
// their screen that reveals the joke.
async function trollPrankRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireTroll(ctx);
    const body = await d.readJson(request);
    const kind = body.kind;
    if (!['ban', 'promote', 'demote', 'crash', 'gravity', 'quake', 'backwards'].includes(kind)) throw httpError(400, 'Pick a prank.');
    const target = trollTarget(ctx, body.username);
    let payload;
    if (kind === 'demote') {
        // Only works on staff: it "takes away" the rank they really have.
        if (!target.role || target.role === 'member') throw httpError(400, `${target.username} isn’t staff, so there’s nothing to demote.`);
        payload = { kind, rank: target.role };
    } else if (kind === 'crash' || kind === 'gravity' || kind === 'quake') {
        payload = { kind };
    } else if (kind === 'backwards') {
        const before = target.backwardsUntil;
        target.backwardsUntil = Date.now() + BACKWARDS_MS;
        try {
            await d.saveAccountsNow([userId(target)]);
        } catch (error) {
            target.backwardsUntil = before;
            throw error;
        }
        payload = { kind, until: target.backwardsUntil };
    } else if (kind === 'ban') {
        payload = { kind, reason: cleanLine(body.reason || '', 160) || 'Breaking the community rules.' };
    } else {
        const rank = String(body.rank || '');
        if (!FAKE_PROMOTION_RANKS.includes(rank)) throw httpError(400, 'Pick a rank.');
        payload = { kind, rank };
    }
    trollCooldown(ctx);
    d.recordAudit?.(state, { actor: account.username, action: `troll.${kind}`, target: target.username, details: payload.reason || payload.rank || '' });
    d.liveSend(state, [userId(target)], 'troll', { ...payload, by: account.username });
    d.sendJson(ctx.response, 200, { ok: true, username: target.username });
    return true;
}

// Netrunner "quickhacks": stealth screen trolls aimed at one person from the
// Alt hack menu. Developers and co-devs only. Each one is a harmless, self-
// reverting effect on the target's screen — nothing on the account changes.
const QUICKHACKS = new Set([
    'glitch', 'overheat', 'static', 'invert', 'flip', 'blur', 'spin', 'shrink',
    'rainbow', 'matrix', 'ghosts', 'drunk', 'bsod', 'redacted', 'frost',
    'lag', 'tremor', 'gravity',
    // Big dramatic effects.
    'meltdown', 'blackhole', 'shutdown', 'siren',
    // The target has to do something to clear these.
    'captcha', 'bugs', 'popups', 'reboot'
]);

async function hackRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireTroll(ctx);
    // Quickhacks are a developer / co-dev tool, even if troll access is wider.
    if (!['developer', 'codev'].includes(account.role)) throw httpError(403, 'Only developers and co-devs can run quickhacks.');
    const body = await d.readJson(request);
    const kind = String(body.hack || '');
    if (!QUICKHACKS.has(kind)) throw httpError(400, 'Unknown quickhack.');
    const target = trollTarget(ctx, body.username);
    trollCooldown(ctx);
    // Defensive ICE: the target's Firewall / Black ICE implant can bounce the
    // quickhack back onto the netrunner who fired it.
    const reflected = Math.random() < chrome.firewallChance(target);
    if (reflected) {
        d.recordAudit?.(state, { actor: account.username, action: `hack.${kind}.reflected`, target: target.username, details: 'ICE bounced it back' });
        d.liveSend(state, [userId(account)], 'hack', { kind, by: target.username, reflected: true });
        d.liveSend(state, [userId(target)], 'hackBlocked', { kind, by: account.username });
        d.sendJson(ctx.response, 200, { ok: true, username: target.username, reflected: true });
        return true;
    }
    d.recordAudit?.(state, { actor: account.username, action: `hack.${kind}`, target: target.username, details: '' });
    d.liveSend(state, [userId(target)], 'hack', { kind, by: account.username });
    d.sendJson(ctx.response, 200, { ok: true, username: target.username });
    return true;
}
const MAX_TROLL_GIFT_XP = 100000;

async function trollAccessRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    requireDeveloper(ctx);
    const fun = funState(state);
    const list = () => fun.trollers
        .map(id => state.accounts.get(id))
        .filter(Boolean)
        .map(member => ({ username: member.username, role: member.role || 'member' }));

    if (request.method === 'GET' && !match[1]) {
        d.sendJson(ctx.response, 200, { people: list() });
        return true;
    }
    let target = null;
    if (request.method === 'POST' && !match[1]) {
        const body = await d.readJson(request);
        target = findMember(state, body.username);
    } else if (request.method === 'DELETE' && match[1]) {
        let name = '';
        try { name = decodeURIComponent(match[1]); } catch { name = ''; }
        target = findMember(state, name);
    } else {
        return false;
    }
    if (!target) throw httpError(404, 'No member has that username.');
    if (DEV_FUN_ROLES.has(target.role)) throw httpError(400, 'Developers and Co-Devs always have the troll menu.');
    const id = userId(target);
    const before = fun.trollers.slice();
    const granting = request.method === 'POST';
    fun.trollers = granting ? [...new Set([...fun.trollers, id])] : fun.trollers.filter(item => item !== id);
    try {
        await d.saveExtras(state);
    } catch (error) {
        fun.trollers = before;
        throw error;
    }
    d.recordAudit?.(state, { actor: account.username, action: granting ? 'troll.grant' : 'troll.revoke', target: target.username, details: '' });
    d.liveSend(state, [id], 'trollAccess', { enabled: granting });
    d.sendJson(ctx.response, 200, { ok: true, people: list() });
    return true;
}

// Who may use the Invisible status. Taking it away makes them visible again.
async function invisibleAccessRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    requireDeveloper(ctx);
    const fun = funState(state);
    const list = () => fun.invisibles
        .map(id => state.accounts.get(id))
        .filter(Boolean)
        .map(member => ({ username: member.username, role: member.role || 'member', invisible: member.status === 'invisible' }));
    if (request.method === 'GET' && !match[1]) {
        d.sendJson(ctx.response, 200, { people: list() });
        return true;
    }
    let target = null;
    if (request.method === 'POST' && !match[1]) {
        target = findMember(state, (await d.readJson(request)).username);
    } else if (request.method === 'DELETE' && match[1]) {
        let name = '';
        try { name = decodeURIComponent(match[1]); } catch { name = ''; }
        target = findMember(state, name);
    } else {
        return false;
    }
    if (!target) throw httpError(404, 'No member has that username.');
    if (DEV_FUN_ROLES.has(target.role)) throw httpError(400, 'Developers and Co-Devs can always go invisible.');
    const id = userId(target);
    const granting = request.method === 'POST';
    const before = fun.invisibles.slice();
    fun.invisibles = granting ? [...new Set([...fun.invisibles, id])] : fun.invisibles.filter(item => item !== id);
    try {
        await d.saveExtras(state);
    } catch (error) {
        fun.invisibles = before;
        throw error;
    }
    if (!granting && target.status === 'invisible') {
        await d.updateAccountFields(target, { status: 'online' }).catch(() => { target.status = 'online'; });
        state.usersCache = null;
        d.liveSend(state, null, 'presence', {});
    }
    d.recordAudit?.(state, { actor: account.username, action: granting ? 'invisible.grant' : 'invisible.revoke', target: target.username, details: '' });
    d.liveSend(state, [id], 'invisibleAccess', { enabled: granting });
    d.sendJson(ctx.response, 200, { ok: true, people: list() });
    return true;
}

// A troll gift pops up exactly like a real XP gift. Claiming it gives no XP and
// plays the jumpscare instead. You can send one to yourself to try it.
async function trollGiftRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireTroll(ctx);
    const body = await d.readJson(request);
    const target = findMember(state, body.username);
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    const self = userId(target) === userId(account);
    if (!self && target.role === 'developer' && account.role !== 'developer') throw httpError(403, 'You can’t troll a developer.');
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_TROLL_GIFT_XP) throw httpError(400, `Pick a fake amount from 1 to ${MAX_TROLL_GIFT_XP.toLocaleString()} XP.`);
    const note = cleanLine(body.note || '', 120);
    if ((target.xpGifts?.length || 0) >= 50) throw httpError(400, `${target.username} has too many gifts waiting.`);
    const cooldowns = state.trollGiftCooldowns ||= new Map();
    const now = Date.now();
    if (now - (cooldowns.get(userId(account)) || 0) < TROLL_GIFT_COOLDOWN_MS) throw httpError(429, 'Wait a few seconds before the next one.');
    const gift = d.queueXpGift(state, target, { amount, from: account.username, note, troll: true });
    try {
        await d.saveAccountsNow([userId(target)]);
    } catch (error) {
        target.xpGifts = target.xpGifts.filter(item => item.id !== gift.id);
        throw error;
    }
    cooldowns.set(userId(account), now);
    d.recordAudit?.(state, { actor: account.username, action: 'troll.gift', target: target.username, details: `${amount} XP` });
    d.liveSend(state, [userId(target)], 'xpGift', d.giftView(gift));
    d.sendJson(ctx.response, 200, { ok: true, username: target.username });
    return true;
}

async function updateLogRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const fun = funState(state);
    if (match[1] === 'seen') {
        const body = await d.readJson(request);
        const latest = fun.updateLogs.at(-1);
        if (latest && body.id === latest.id && account.seenUpdateLog !== latest.id) {
            await d.updateAccountFields(account, { seenUpdateLog: latest.id });
        }
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }
    requireDeveloper(ctx);
    const body = await d.readJson(request);
    const title = cleanLine(body.title || '', 80);
    const items = (Array.isArray(body.items) ? body.items : String(body.items || '').split(/\r?\n/))
        .map(item => cleanLine(String(item).replace(/^\s*[-•*]\s*/, ''), 200))
        .filter(Boolean)
        .slice(0, MAX_UPDATE_ITEMS);
    if (!title) throw httpError(400, 'Give the update a title (up to 80 characters).');
    if (!items.length) throw httpError(400, 'List at least one change, one per line.');
    const log = { id: newId(), title, items, at: new Date().toISOString(), by: account.username };
    const previous = fun.updateLogs;
    fun.updateLogs = [...previous, log].slice(-UPDATE_LOGS_KEPT);
    try {
        await save(state);
    } catch (error) {
        fun.updateLogs = previous;
        throw error;
    }
    // The author has obviously seen it.
    await d.updateAccountFields(account, { seenUpdateLog: log.id }).catch(() => {});
    broadcast(state, 'updateLog');
    d.sendJson(ctx.response, 201, { updateLog: log });
    return true;
}

async function guestbookRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    let ownerId;
    try {
        ownerId = decodeURIComponent(match[1]).toLowerCase();
    } catch {
        throw httpError(400, 'Invalid member name.');
    }
    const owner = state.accounts.get(ownerId);
    if (!owner || owner.banned) throw httpError(404, 'That member could not be found.');
    ensureFunAccount(owner);
    const viewer = userId(account);
    // What someone wrote while ghosted only shows up for them.
    const view = () => owner.guestbook.filter(entry => !entry.ghost || entry.fromId === viewer).reverse().map(({ ghost, ...entry }) => ({
        ...entry,
        canDelete: entry.fromId === viewer || ownerId === viewer || d.isStaff(account.role)
    }));
    if (request.method === 'GET' && !match[2]) {
        const hidden = new Set(account.blockedUsers || []);
        d.sendJson(ctx.response, 200, { entries: view().filter(entry => !hidden.has(entry.fromId)) });
        return true;
    }
    if (request.method === 'POST' && !match[2]) {
        if (ownerId === viewer) throw httpError(400, 'Ask friends to sign your guestbook.');
        if (d.accountIsMuted(account)) throw httpError(403, 'You can’t sign guestbooks while muted.');
        if (owner.blockedUsers?.includes(viewer)) throw httpError(403, 'You can’t sign that guestbook.');
        const body = await d.readJson(request);
        const text = cleanLine(body.text || '', GUESTBOOK_TEXT_LENGTH);
        if (!text) throw httpError(400, `Write a message of up to ${GUESTBOOK_TEXT_LENGTH} characters.`);
        const now = Date.now();
        const recent = (state.guestbookRate.get(viewer) || []).filter(time => now - time < 60000);
        if (recent.length >= 3) throw httpError(429, 'Slow down a little before signing again.');
        if (owner.guestbook.some(entry => entry.fromId === viewer && now - Date.parse(entry.at) < 10 * 60000)) {
            throw httpError(429, 'You signed this guestbook a moment ago.');
        }
        state.guestbookRate.set(viewer, [...recent, now]);
        const entry = { id: newId(), fromId: viewer, from: account.username, text, at: new Date(now).toISOString(), ...(d.accountIsGhosted(account) ? { ghost: true } : {}) };
        await d.updateAccountFields(owner, { guestbook: [...owner.guestbook, entry].slice(-GUESTBOOK_LIMIT) });
        if (!entry.ghost) d.liveSend(state, [ownerId], 'guestbook', { from: account.username });
        d.sendJson(ctx.response, 201, { entries: view() });
        return true;
    }
    if (request.method === 'DELETE' && match[2]) {
        const entry = owner.guestbook.find(item => item.id === match[2]);
        if (!entry) throw httpError(404, 'That message is already gone.');
        if (entry.fromId !== viewer && ownerId !== viewer && !d.isStaff(account.role)) throw httpError(403, 'You can’t remove that message.');
        await d.updateAccountFields(owner, { guestbook: owner.guestbook.filter(item => item.id !== entry.id) });
        d.sendJson(ctx.response, 200, { entries: view() });
        return true;
    }
    return false;
}

async function anthemRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'PUT') return false;
    const body = await d.readJson(request);
    let anthem = null;
    if (body.track !== null) {
        anthem = validTrack(state, body.track);
        if (!anthem) throw httpError(400, 'Pick a song from the music search.');
    }
    await d.updateAccountFields(account, { anthem });
    d.sendJson(ctx.response, 200, { anthem: profileFields(state, account).anthem });
    return true;
}

function onlineHistoryRoute(ctx) {
    if (ctx.request.method !== 'GET') return false;
    requireOwnerTools(ctx);
    const samples = funState(ctx.state).onlineSamples;
    const cutoff = Date.now() - 7 * 24 * 3600000;
    ctx.deps.sendJson(ctx.response, 200, { samples: samples.filter(([time]) => time >= cutoff) });
    return true;
}

// ---- Staff applications ------------------------------------------------------------

function canReviewStaffApps(role) {
    return STAFF_APP_REVIEW_ROLES.has(role);
}

function staffAppView(app) {
    return { ...app, answers: { ...app.answers } };
}

function cleanStaffAnswers(body) {
    const raw = plainObject(body.answers) ? body.answers : {};
    const answers = {};
    for (const question of STAFF_APP_QUESTIONS) {
        const value = raw[question.id];
        if (question.type === 'agree') {
            if (value !== true) throw httpError(400, 'Tick the box to confirm you’ve read the rules.');
            answers[question.id] = true;
            continue;
        }
        if (question.type === 'choice') {
            if (!question.options.includes(value)) throw httpError(400, `Answer: ${question.label}`);
            answers[question.id] = value;
            continue;
        }
        const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim() : '';
        if (text.length > question.max) throw httpError(400, `Keep “${question.label}” under ${question.max} characters.`);
        if (!text && !question.optional) throw httpError(400, `Answer: ${question.label}`);
        answers[question.id] = text;
    }
    return answers;
}

async function staffAppsRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const fun = funState(state);
    const viewer = userId(account);
    const staff = d.isStaff(account.role);
    if (match[1] === 'settings') {
        if (request.method !== 'PUT') return false;
        requireOwnerTools(ctx);
        const body = await d.readJson(request);
        if (typeof body.open !== 'boolean') throw httpError(400, 'Say whether applications are open.');
        const previous = fun.staffAppsOpen;
        fun.staffAppsOpen = body.open;
        try {
            await save(state);
        } catch (error) {
            fun.staffAppsOpen = previous;
            throw error;
        }
        broadcast(state, 'staffApps');
        d.sendJson(ctx.response, 200, { open: fun.staffAppsOpen });
        return true;
    }
    if (request.method === 'GET') {
        if (staff) {
            const apps = fun.staffApps.slice().reverse().map(staffAppView);
            d.sendJson(ctx.response, 200, {
                staff: true,
                canReview: canReviewStaffApps(account.role),
                canToggle: d.ownerToolRoles.has(account.role),
                open: fun.staffAppsOpen,
                questions: STAFF_APP_QUESTIONS,
                pending: apps.filter(app => app.status === 'pending').length,
                apps
            });
        } else {
            const mine = fun.staffApps.filter(app => app.userId === viewer).at(-1) || null;
            d.sendJson(ctx.response, 200, {
                staff: false,
                open: fun.staffAppsOpen,
                questions: STAFF_APP_QUESTIONS,
                mine: mine ? { id: mine.id, status: mine.status, submittedAt: mine.submittedAt, reviewedAt: mine.reviewedAt || null, note: mine.status === 'pending' ? '' : mine.note || '' } : null
            });
        }
        return true;
    }
    if (request.method !== 'POST') return false;
    if (staff) throw httpError(400, 'You’re already on the staff team.');
    if (!fun.staffAppsOpen) throw httpError(403, 'Staff applications are closed right now.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t apply while muted.');
    const created = Date.parse(account.createdAt || '');
    if (Number.isFinite(created) && Date.now() - created < STAFF_APP_MIN_ACCOUNT_AGE_MS) {
        throw httpError(403, 'Your account needs to be at least 3 days old to apply.');
    }
    const mine = fun.staffApps.filter(app => app.userId === viewer);
    if (mine.some(app => app.status === 'pending')) throw httpError(409, 'Your application is still being reviewed.');
    const lastDenied = mine.filter(app => app.status === 'denied').at(-1);
    if (lastDenied && Date.now() - Date.parse(lastDenied.reviewedAt) < STAFF_APP_COOLDOWN_MS) {
        throw httpError(429, 'You can apply again 7 days after your last application was reviewed.');
    }
    const body = await d.readJson(request);
    const answers = cleanStaffAnswers(body);
    const app = {
        id: newId(),
        userId: viewer,
        username: account.username,
        answers,
        status: 'pending',
        submittedAt: new Date().toISOString()
    };
    const previous = fun.staffApps;
    fun.staffApps = [...previous, app].slice(-STAFF_APPS_KEPT);
    try {
        await save(state);
    } catch (error) {
        fun.staffApps = previous;
        throw error;
    }
    const staffIds = [...state.accounts.values()].filter(member => d.isStaff(member.role)).map(userId);
    if (staffIds.length) d.liveSend(state, staffIds, 'fun', { what: 'staffApps' });
    d.sendJson(ctx.response, 201, { mine: { id: app.id, status: app.status, submittedAt: app.submittedAt, reviewedAt: null, note: '' } });
    return true;
}

async function staffAppRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (!canReviewStaffApps(account.role)) throw httpError(403, 'Managers and owners review staff applications.');
    const fun = funState(state);
    const app = fun.staffApps.find(item => item.id === match[1]);
    if (!app) throw httpError(404, 'That application could not be found.');
    const previous = fun.staffApps;
    if (request.method === 'POST' && match[2] === 'review') {
        const body = await d.readJson(request);
        if (body.status !== 'accepted' && body.status !== 'denied') throw httpError(400, 'Accept or deny the application.');
        const note = cleanLine(body.note || '', STAFF_APP_NOTE_LENGTH);
        if (note === null) throw httpError(400, `Keep the note under ${STAFF_APP_NOTE_LENGTH} characters.`);
        fun.staffApps = previous.map(item => item.id === app.id ? {
            ...item, status: body.status, note, reviewedBy: account.username, reviewedAt: new Date().toISOString()
        } : item);
    } else if (request.method === 'DELETE' && !match[2]) {
        fun.staffApps = previous.filter(item => item.id !== app.id);
    } else {
        return false;
    }
    try {
        await save(state);
    } catch (error) {
        fun.staffApps = previous;
        throw error;
    }
    const updated = fun.staffApps.find(item => item.id === app.id);
    if (updated) {
        d.liveSend(state, [app.userId], 'fun', { what: 'staffApps', status: updated.status });
    }
    const staffIds = [...state.accounts.values()].filter(member => d.isStaff(member.role)).map(userId);
    if (staffIds.length) d.liveSend(state, staffIds, 'fun', { what: 'staffApps' });
    d.sendJson(ctx.response, 200, { app: updated ? staffAppView(updated) : null });
    return true;
}

async function partyRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    let channelId;
    try {
        channelId = decodeURIComponent(match[1]);
    } catch {
        throw httpError(400, 'Invalid channel.');
    }
    const viewer = userId(account);
    if (!d.getChannel(state, channelId) || !d.canAccessChannel(state, channelId, viewer)) throw httpError(404, 'Channel not found.');
    const action = match[2] || null;
    let party = state.parties.get(channelId);
    const send = (status = 200) => d.sendJson(ctx.response, status, { party: party ? partyView(state, party) : null });
    const canControl = () => party && (party.host === viewer || d.isStaff(account.role));
    if (request.method === 'GET' && !action) {
        send();
        return true;
    }
    if (request.method === 'DELETE' && !action) {
        if (!party) throw httpError(404, 'No party is running here.');
        if (!canControl()) throw httpError(403, 'Only the host or staff can end the party.');
        state.parties.delete(channelId);
        party = null;
        partyChanged(state, channelId);
        send();
        return true;
    }
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t do that while muted.');
    if (!action) {
        if (party) throw httpError(409, 'A listening party is already running here. Join it instead.');
        const body = await d.readJson(request);
        const track = validTrack(state, body.track);
        if (!track) throw httpError(400, 'Pick a song from the music search to start the party.');
        const now = Date.now();
        party = { channelId, host: viewer, queue: [], current: { ...track, addedBy: viewer, startedAt: now }, listeners: new Set([viewer]), updatedAt: now };
        state.parties.set(channelId, party);
        const channel = d.getChannel(state, channelId);
        d.postChannelMessage(state, channelId, 'System', `🎧 @${account.username} started a listening party in #${channel.name}! Hit Join on the banner above the chat to listen along.`, 'system').catch(() => {});
        partyChanged(state, channelId);
        send(201);
        return true;
    }
    if (!party) throw httpError(404, 'No party is running here.');
    if (action === 'join') party.listeners.add(viewer);
    if (action === 'leave') {
        party.listeners.delete(viewer);
        if (party.host === viewer) {
            const next = party.listeners.values().next().value;
            if (next) party.host = next;
            else {
                state.parties.delete(channelId);
                party = null;
            }
        }
    }
    if (action === 'queue') {
        if (!party.listeners.has(viewer)) throw httpError(403, 'Join the party to add songs.');
        if (party.queue.length >= PARTY_QUEUE_LIMIT) throw httpError(409, 'The queue is full.');
        if (party.queue.filter(item => item.addedBy === viewer).length >= 5 && party.host !== viewer) throw httpError(409, 'You have 5 songs queued already.');
        const body = await d.readJson(request);
        const track = validTrack(state, body.track);
        if (!track) throw httpError(400, 'Pick a song from the music search.');
        advanceParty(party);
        if (party.current) party.queue.push({ ...track, addedBy: viewer });
        else party.current = { ...track, addedBy: viewer, startedAt: Date.now() };
    }
    if (action === 'skip') {
        if (!canControl()) throw httpError(403, 'Only the host or staff can skip.');
        const next = party.queue.shift();
        party.current = next ? { ...next, startedAt: Date.now() } : null;
    }
    if (party) party.updatedAt = Date.now();
    partyChanged(state, channelId);
    send();
    return true;
}

module.exports = {
    MYSTERY_BOX_COST,
    TIP_DAILY_LIMIT,
    BIRTHDAY_GIFT_XP,
    attach,
    handle,
    tick,
    afterChannelMessage,
    messageXpMultiplier,
    activeXpEvent,
    recordListening,
    weeklyListenSeconds,
    profileFields,
    findSound,
    greetingSound,
    directoryFields,
    ensureFunAccount,
    funState,
    canGoInvisible,
    advanceParty,
    STAFF_APP_QUESTIONS
};
