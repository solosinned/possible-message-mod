'use strict';

// Nexus: the newer social and Night City features.
//   Chat:       sound reactions, time capsules, braindance clips
//   Night City: player contracts (escrowed eddies), districts + weekly turf war, netrunner duels
//   Music:      song of the week
//   Owners:     the event director timeline and member analytics
// Everything is original (no copyrighted names or assets). Each feature keeps its own
// top-level key in extras.plus so Supabase saves only the row that changed.

const crypto = require('node:crypto');
const features = require('./features.js');
const cyber = require('./orbit-cyber.js');
const powers = require('./orbit-powers.js');
const swap = require('./orbit-swap.js');

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function userId(account) {
    return account.username.toLowerCase();
}
function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
}
function memory(state) {
    state.nexus ||= { soundCooldowns: new Map(), duels: new Map(), duelLocks: new Map(), analytics: null, timers: new Set() };
    return state.nexus;
}
function store(state, key, make) {
    const plus = state.extras.plus;
    if (!plainObject(plus[key])) plus[key] = make();
    return plus[key];
}
// Monday-based UTC week, e.g. "2026-W51".
function weekKey(now = Date.now()) {
    const date = new Date(now);
    const day = (date.getUTCDay() + 6) % 7;
    const monday = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day);
    const thursday = new Date(monday + 3 * 86400000);
    const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
    const week = Math.floor((thursday - yearStart) / (7 * 86400000)) + 1;
    return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function weekEndsAt(now = Date.now()) {
    const date = new Date(now);
    const day = (date.getUTCDay() + 6) % 7;
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day + 7);
}
function isOwner(d, account) {
    return Boolean(account && d.isFixer?.(account));
}
function isStaff(d, account) {
    return Boolean(account && d.isStaff?.(account.role));
}

// ============================================================================
// Chat: sound reactions
// ============================================================================
// The first eight are the site's own clips in /sound-assets; the rest are synthesised
// in the browser, so nothing copyrighted is shipped.
const SOUNDS = ['hi', 'bye', 'woah', 'grr', 'cry', 'scared', 'evil', 'huss', 'horn', 'boom', 'pew', 'womp', 'clap', 'ding', 'drumroll', 'scratch'];
const SOUND_COOLDOWN_MS = 2500;
const MAX_SOUND_COUNT = 9999;

async function soundRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const channelId = typeof body.channel === 'string' ? body.channel : '';
    const sound = typeof body.sound === 'string' ? body.sound : '';
    if (!SOUNDS.includes(sound)) throw httpError(400, 'Pick one of the sounds.');
    const message = d.getChannelMessage(state, channelId, Number(match[1]));
    if (!message || message.deleted || !d.canSeeMessage(state, channelId, message, userId(account))) throw httpError(404, 'Message not found.');
    if (message.kind === 'capsule' && !message.capsule?.opened) throw httpError(400, 'That capsule is still sealed.');
    const mem = memory(state);
    const now = Date.now();
    const last = mem.soundCooldowns.get(userId(account)) || 0;
    if (now - last < SOUND_COOLDOWN_MS) throw httpError(429, 'Easy on the soundboard. Try again in a second.');
    mem.soundCooldowns.set(userId(account), now);
    if (mem.soundCooldowns.size > 5000) mem.soundCooldowns.clear();
    const previous = plainObject(message.sounds) ? { ...message.sounds } : null;
    message.sounds = { ...(previous || {}) };
    message.sounds[sound] = Math.min(MAX_SOUND_COUNT, (message.sounds[sound] || 0) + 1);
    d.touchMessage(state, message);
    try {
        await d.saveMessages(state, { messages: [message] });
    } catch (error) {
        if (previous) message.sounds = previous; else delete message.sounds;
        throw error;
    }
    d.liveSend(state, d.channelAudience(state, channelId), 'soundReaction', { channel: channelId, id: message.id, sound, by: account.username });
    d.notifyChannelChanged(state, channelId);
    d.sendJson(ctx.response, 200, { sounds: message.sounds });
    return true;
}

// ============================================================================
// Chat: time capsules
// ============================================================================
// A sealed message that nobody (not even the author) can read until it unlocks.
// The sealed text lives in message.capsule.sealed, which bot.js strips from every reply.
const CAPSULE_MIN_MS = 60 * 1000;
const CAPSULE_MAX_MS = 366 * 86400000;
const CAPSULE_MAX_LENGTH = 1000;
const CAPSULES_PER_DAY = 5;

async function capsuleRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const channelId = typeof body.channel === 'string' ? body.channel : '';
    const blocked = d.postBlockReason(state, account, channelId);
    if (blocked) throw httpError(403, blocked);
    const content = cleanText(body.content, CAPSULE_MAX_LENGTH + 1);
    if (!content || content.length > CAPSULE_MAX_LENGTH) throw httpError(400, `Write 1 to ${CAPSULE_MAX_LENGTH} characters for the capsule.`);
    const unlockAt = Date.parse(body.unlockAt);
    const now = Date.now();
    if (!Number.isFinite(unlockAt) || unlockAt - now < CAPSULE_MIN_MS || unlockAt - now > CAPSULE_MAX_MS) {
        throw httpError(400, 'Pick an unlock time between 1 minute and 1 year from now.');
    }
    const today = features.dayKey(now, 'UTC');
    if (account.capsuleDay !== today) { account.capsuleDay = today; account.capsuleCount = 0; }
    if ((account.capsuleCount || 0) >= CAPSULES_PER_DAY) throw httpError(429, `You can seal ${CAPSULES_PER_DAY} capsules a day.`);
    const title = cleanText(body.title, 60);
    const message = await d.postChannelMessage(state, channelId, account.username, '', 'capsule', {
        capsule: { sealed: content, title, unlockAt: new Date(unlockAt).toISOString(), sealedAt: new Date(now).toISOString(), opened: false }
    });
    account.capsuleCount = (account.capsuleCount || 0) + 1;
    d.saveAccountsNow([userId(account)]).catch(() => {});
    d.notifyChannelChanged(state, channelId);
    d.recordAudit?.(state, { actor: account.username, action: 'capsule.seal', target: channelId, details: `unlocks ${new Date(unlockAt).toISOString()}` });
    d.sendJson(ctx.response, 201, { message });
    return true;
}

// Called from the scheduler: opens every capsule whose time has come.
async function openDueCapsules(state, d, now = Date.now()) {
    for (const [channelId, messages] of state.messages) {
        for (const message of messages) {
            if (message.kind !== 'capsule' || message.deleted || !message.capsule || message.capsule.opened) continue;
            if (Date.parse(message.capsule.unlockAt) > now) continue;
            const sealed = message.capsule.sealed || '';
            message.content = sealed;
            message.capsule = { ...message.capsule, opened: true, openedAt: new Date(now).toISOString() };
            delete message.capsule.sealed;
            try {
                await d.saveTouchedMessage(state, message);
            } catch (error) {
                message.content = '';
                message.capsule = { ...message.capsule, opened: false, sealed };
                console.error(`Could not open time capsule ${message.id}: ${error.message}`);
                continue;
            }
            // One buried by a ghosted member only opens for them.
            const audience = message.ghost ? [message.recipientUserId] : d.channelAudience(state, channelId);
            d.liveSend(state, audience, 'capsuleOpened', { channel: channelId, id: message.id, author: message.author });
            d.notifyChannelChanged(state, channelId);
        }
    }
}

// ============================================================================
// Chat: braindance clips
// ============================================================================
// A snapshot of a chat moment (the message plus a few around it) that anyone in the
// channel can replay later as a little cinematic.
const BRAINDANCE_KEEP = 60;
const BRAINDANCE_BEFORE = 6;
const BRAINDANCE_AFTER = 6;
const BRAINDANCE_PER_DAY = 10;
const BRAINDANCE_TEXT = 300;

function braindanceStore(state) {
    const s = store(state, 'braindance', () => ({ items: [], nextId: 1 }));
    if (!Array.isArray(s.items)) s.items = [];
    if (!Number.isSafeInteger(s.nextId)) s.nextId = Math.max(1, ...s.items.map(item => (item.id || 0) + 1));
    return s;
}
// A clip by a ghosted member, or of something said while ghosted, is only there for whoever
// recorded it and the site's owner.
function canSeeClip(clip, uid) {
    return !clip.ghost || clip.by.toLowerCase() === uid || features.readsGhosts(uid);
}
// The saved features as other developers get them in a backup.
function withoutGhosts(extras) {
    const clips = extras.plus?.braindance;
    if (!Array.isArray(clips?.items)) return extras;
    return { ...extras, plus: { ...extras.plus, braindance: { ...clips, items: clips.items.filter(clip => !clip.ghost) } } };
}
function braindanceSummary(clip) {
    return { id: clip.id, by: clip.by, title: clip.title, channel: clip.channel, channelName: clip.channelName, createdAt: clip.createdAt, count: clip.messages.length, views: clip.views || 0 };
}

async function braindanceRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const s = braindanceStore(state);
    const uid = userId(account);
    if (!match[1] && request.method === 'GET') {
        const items = s.items.filter(clip => canSeeClip(clip, uid) && d.canAccessChannel(state, clip.channel, uid)).slice(-30).reverse().map(braindanceSummary);
        d.sendJson(ctx.response, 200, { clips: items });
        return true;
    }
    if (!match[1] && request.method === 'POST') {
        const body = await d.readJson(request);
        const channelId = typeof body.channel === 'string' ? body.channel : '';
        if (!d.canAccessChannel(state, channelId, uid)) throw httpError(404, 'Message not found.');
        const history = d.visibleHistory(state, channelId, uid);
        const index = history.findIndex(item => item.id === Number(body.messageId));
        if (index < 0 || history[index].deleted) throw httpError(404, 'Message not found.');
        const now = Date.now();
        const today = features.dayKey(now, 'UTC');
        if (account.braindanceDay !== today) { account.braindanceDay = today; account.braindanceCount = 0; }
        if ((account.braindanceCount || 0) >= BRAINDANCE_PER_DAY) throw httpError(429, `You can record ${BRAINDANCE_PER_DAY} braindances a day.`);
        const secret = d.accountIsGhosted(account) || Boolean(history[index].ghost);
        const picked = history.slice(Math.max(0, index - BRAINDANCE_BEFORE), index + BRAINDANCE_AFTER + 1)
            .filter(item => !item.deleted && (secret || !item.ghost) && (item.content || item.image) && ['user', 'system', 'capsule'].includes(item.kind)
                && !(item.kind === 'capsule' && !item.capsule?.opened) && !item.braindanceId);
        if (!picked.length) throw httpError(400, 'There’s nothing to record around that message.');
        const title = cleanText(body.title, 60) || `A moment in #${d.channelDisplayName(state, channelId)}`;
        const clip = {
            id: s.nextId++,
            by: account.username,
            ...(secret ? { ghost: true } : {}),
            title,
            channel: channelId,
            channelName: d.channelDisplayName(state, channelId),
            focusId: history[index].id,
            createdAt: new Date(now).toISOString(),
            views: 0,
            messages: picked.map(item => ({
                id: item.id,
                author: item.blackout ? 'Unknown' : swap.shownName(state, item),
                kind: item.kind === 'system' ? 'system' : 'user',
                content: String(item.content || '').slice(0, BRAINDANCE_TEXT),
                image: Boolean(item.image),
                createdAt: item.createdAt
            }))
        };
        s.items.push(clip);
        while (s.items.length > BRAINDANCE_KEEP) s.items.shift();
        account.braindanceCount = (account.braindanceCount || 0) + 1;
        try {
            await d.saveExtras(state);
        } catch (error) {
            s.items = s.items.filter(item => item !== clip);
            throw error;
        }
        d.saveAccountsNow([uid]).catch(() => {});
        await d.postChannelMessage(state, channelId, 'System', `🧠 **${account.username}** recorded a braindance: “${title}”`, 'system', {
            braindanceId: clip.id,
            ...(secret ? { recipientUserId: uid, ghost: true } : {})
        }).catch(() => {});
        d.notifyChannelChanged(state, channelId);
        d.sendJson(ctx.response, 201, { clip: braindanceSummary(clip) });
        return true;
    }
    const clip = s.items.find(item => item.id === Number(match[1]));
    if (!clip || !canSeeClip(clip, uid) || !d.canAccessChannel(state, clip.channel, uid)) throw httpError(404, 'That braindance has faded.');
    if (request.method === 'GET') {
        clip.views = (clip.views || 0) + 1;
        state.extrasDirty = true;
        const avatars = {};
        for (const item of clip.messages) {
            const key = item.author.toLowerCase();
            if (key in avatars) continue;
            const author = state.accounts.get(key);
            avatars[key] = author ? d.mediaUrl(author, 'avatar') : null;
        }
        d.sendJson(ctx.response, 200, { clip: { ...braindanceSummary(clip), focusId: clip.focusId, messages: clip.messages, avatars } });
        return true;
    }
    if (request.method === 'DELETE') {
        if (clip.by.toLowerCase() !== uid && !isStaff(d, account)) throw httpError(403, 'Only the recorder or staff can erase it.');
        s.items = s.items.filter(item => item !== clip);
        await d.saveExtras(state);
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }
    return false;
}

// ============================================================================
// Night City: districts and the weekly turf war
// ============================================================================
const DISTRICTS = [
    { id: 'neon', name: 'Neon Row', icon: '🌃', color: '#ff2a6d', motto: 'Never sleeps, never dims.' },
    { id: 'docks', name: 'Rust Docks', icon: '⚓', color: '#f5a623', motto: 'Built on scrap and grudges.' },
    { id: 'heights', name: 'Chrome Heights', icon: '🏙️', color: '#05d9e8', motto: 'Money talks up here.' },
    { id: 'gardens', name: 'Static Gardens', icon: '🌿', color: '#7cff6b', motto: 'Green screens, quiet knives.' }
];
const DISTRICT_IDS = new Set(DISTRICTS.map(item => item.id));
const DISTRICT_SWITCH_MS = 7 * 86400000;
const TURF_WIN_EDDIES = 250;
const TURF_MESSAGE_EVERY = 10; // 1 turf per 10 chat messages
const TURF_MESSAGE_DAILY_CAP = 12;
const TURF_SOURCES = { fight: 3, gig: 5, breach: 4, duel: 3, contract: 4, contractPost: 1, chat: 1, tournament: 8 };

function districtStore(state, now = Date.now()) {
    const s = store(state, 'districts', () => ({}));
    const week = weekKey(now);
    if (!plainObject(s.points)) s.points = {};
    if (!plainObject(s.contributors)) s.contributors = {};
    if (!Array.isArray(s.history)) s.history = [];
    if (typeof s.week !== 'string') s.week = week;
    if (!Number.isFinite(s.surgeUntil)) s.surgeUntil = 0;
    return s;
}
function districtOf(account) {
    return DISTRICT_IDS.has(account?.district) ? account.district : null;
}
function turfMultiplier(state, now = Date.now()) {
    return districtStore(state, now).surgeUntil > now ? 2 : 1;
}
// The hook other modules call. Never throws: turf is a side effect.
function addTurf(state, who, source, extra = 1) {
    try {
        const account = typeof who === 'string' ? state.accounts.get(who.toLowerCase()) : who;
        const district = districtOf(account);
        const base = TURF_SOURCES[source];
        if (!district || !base) return 0;
        const s = districtStore(state);
        const amount = Math.max(0, Math.round(base * extra * turfMultiplier(state)));
        if (!amount) return 0;
        s.points[district] = (s.points[district] || 0) + amount;
        const id = userId(account);
        s.contributors[id] = (s.contributors[id] || 0) + amount;
        state.extrasDirty = true;
        const mem = memory(state);
        if (!mem.turfBroadcast) {
            mem.turfBroadcast = setTimeout(() => {
                mem.turfBroadcast = null;
                state.funDeps?.liveSend?.(state, null, 'turf', { points: districtStore(state).points });
            }, 1500);
            mem.turfBroadcast.unref?.();
        }
        return amount;
    } catch {
        return 0;
    }
}
// Chat turf, called for every public message.
function recordMessage(state, account, now = Date.now()) {
    if (!districtOf(account)) return;
    const today = features.dayKey(now, 'UTC');
    if (account.turfChatDay !== today) { account.turfChatDay = today; account.turfChatMessages = 0; account.turfChatEarned = 0; }
    account.turfChatMessages = (account.turfChatMessages || 0) + 1;
    if (account.turfChatMessages % TURF_MESSAGE_EVERY === 0 && (account.turfChatEarned || 0) < TURF_MESSAGE_DAILY_CAP) {
        account.turfChatEarned = (account.turfChatEarned || 0) + 1;
        addTurf(state, account, 'chat');
    }
}
function districtView(state, account, d, now = Date.now()) {
    const s = districtStore(state, now);
    const members = {};
    for (const item of state.accounts.values()) {
        const id = districtOf(item);
        if (id && !item.banned) members[id] = (members[id] || 0) + 1;
    }
    const top = Object.entries(s.contributors).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, points]) => {
        const member = state.accounts.get(id);
        return member ? { username: member.username, avatar: d.mediaUrl(member, 'avatar'), district: districtOf(member), points } : null;
    }).filter(Boolean);
    const mine = districtOf(account);
    return {
        week: s.week,
        endsAt: new Date(weekEndsAt(now)).toISOString(),
        surge: s.surgeUntil > now ? new Date(s.surgeUntil).toISOString() : null,
        districts: DISTRICTS.map(item => ({ ...item, points: s.points[item.id] || 0, members: members[item.id] || 0 })),
        mine,
        myPoints: s.contributors[userId(account)] || 0,
        canSwitchAt: mine && account.districtJoinedAt ? new Date(account.districtJoinedAt + DISTRICT_SWITCH_MS).toISOString() : null,
        top,
        history: s.history.slice(-6).reverse(),
        sources: TURF_SOURCES,
        prize: TURF_WIN_EDDIES
    };
}
async function districtsRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, districtView(state, account, d));
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const wanted = typeof body.district === 'string' ? body.district : '';
    if (!DISTRICT_IDS.has(wanted)) throw httpError(400, 'Pick one of the four districts.');
    const now = Date.now();
    const current = districtOf(account);
    if (current === wanted) throw httpError(400, 'You already rep that district.');
    if (current && account.districtJoinedAt && now - account.districtJoinedAt < DISTRICT_SWITCH_MS && !isOwner(d, account)) {
        throw httpError(429, `You can switch districts ${new Date(account.districtJoinedAt + DISTRICT_SWITCH_MS).toUTCString()}.`);
    }
    const before = { district: account.district, districtJoinedAt: account.districtJoinedAt };
    account.district = wanted;
    account.districtJoinedAt = now;
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    state.usersCache = null;
    d.sendJson(ctx.response, 200, districtView(state, account, d));
    return true;
}
// Weekly: crown the district with the most turf and pay its members.
async function resolveTurfWeek(state, d, now = Date.now()) {
    const s = districtStore(state, now);
    const week = weekKey(now);
    if (s.week === week) return;
    const ranked = DISTRICTS.map(item => ({ id: item.id, points: s.points[item.id] || 0 })).sort((a, b) => b.points - a.points);
    const winner = ranked[0].points > 0 && ranked[0].points !== ranked[1].points ? ranked[0].id : null;
    const paid = [];
    if (winner) {
        for (const member of state.accounts.values()) {
            if (districtOf(member) !== winner || member.banned) continue;
            cyber.grantEddies(member, TURF_WIN_EDDIES);
            member.turfCrowns = (member.turfCrowns || 0) + 1;
            paid.push(userId(member));
        }
    }
    s.history.push({ week: s.week, winner, points: { ...s.points } });
    while (s.history.length > 12) s.history.shift();
    s.week = week;
    s.points = {};
    s.contributors = {};
    await d.saveExtras(state);
    if (paid.length) await d.saveAccountsNow(paid).catch(() => {});
    const name = winner ? DISTRICTS.find(item => item.id === winner) : null;
    await d.postChannelMessage(state, 'general', 'System', name
        ? `🏙️ **${name.icon} ${name.name}** won the turf war! Every member gets **€$${TURF_WIN_EDDIES}**. A new week starts now.`
        : '🏙️ The turf war ended in a stalemate. A new week starts now.', 'system').catch(() => {});
    d.liveSend(state, null, 'turf', { points: {}, resolved: winner });
}

// ============================================================================
// Night City: player contracts (escrowed eddies)
// ============================================================================
const CONTRACT_MIN = 25;
const CONTRACT_MAX = 50000;
const CONTRACTS_OPEN_PER_POSTER = 3;
const CONTRACT_CLAIMS_PER_WORKER = 2;
const CONTRACT_EXPIRE_MS = 7 * 86400000;
const CONTRACT_AUTO_APPROVE_MS = 72 * 3600000;
const CONTRACT_KEEP = 150;

function contractStore(state) {
    const s = store(state, 'contracts', () => ({ items: [], nextId: 1 }));
    if (!Array.isArray(s.items)) s.items = [];
    if (!Number.isSafeInteger(s.nextId)) s.nextId = Math.max(1, ...s.items.map(item => (item.id || 0) + 1));
    return s;
}
function contractView(state, item, d) {
    const poster = state.accounts.get(item.poster);
    const worker = item.worker ? state.accounts.get(item.worker) : null;
    return {
        id: item.id,
        title: item.title,
        details: item.details,
        reward: item.reward,
        status: item.status,
        poster: poster?.username || item.poster,
        posterAvatar: poster ? d.mediaUrl(poster, 'avatar') : null,
        worker: worker?.username || item.worker || null,
        workerAvatar: worker ? d.mediaUrl(worker, 'avatar') : null,
        note: item.note || '',
        createdAt: item.createdAt,
        claimedAt: item.claimedAt || null,
        submittedAt: item.submittedAt || null,
        closedAt: item.closedAt || null,
        expiresAt: new Date(Date.parse(item.createdAt) + CONTRACT_EXPIRE_MS).toISOString()
    };
}
function contractsBroadcast(state, d) {
    d.liveSend(state, null, 'contracts', { changed: true });
}
async function payContract(state, d, item, reason) {
    const worker = state.accounts.get(item.worker);
    if (!worker) return refundContract(state, d, item, 'worker gone');
    cyber.grantEddies(worker, item.reward);
    cyber.addCred(worker, Math.min(60, 8 + Math.floor(item.reward / 250)));
    item.status = 'paid';
    item.closedAt = new Date().toISOString();
    addTurf(state, worker, 'contract');
    addTurf(state, item.poster, 'contractPost');
    await d.saveAccountsNow([item.worker]);
    d.liveSend(state, [item.worker], 'contractPaid', { title: item.title, eddies: item.reward, reason });
}
async function refundContract(state, d, item, reason) {
    const poster = state.accounts.get(item.poster);
    if (poster) cyber.grantEddies(poster, item.reward);
    item.status = 'cancelled';
    item.closedAt = new Date().toISOString();
    item.note = item.note || reason;
    if (poster) await d.saveAccountsNow([item.poster]);
}
async function contractsRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const s = contractStore(state);
    const uid = userId(account);
    if (!match[1]) {
        if (request.method === 'GET') {
            const visible = s.items.filter(item => item.status === 'open' || item.status === 'claimed' || item.status === 'submitted'
                || item.poster === uid || item.worker === uid).slice(-80).reverse();
            d.sendJson(ctx.response, 200, { contracts: visible.map(item => contractView(state, item, d)), eddies: cyber.eddies(account), limits: { min: CONTRACT_MIN, max: CONTRACT_MAX } });
            return true;
        }
        if (request.method !== 'POST') return false;
        const body = await d.readJson(request);
        const title = cleanText(body.title, 81);
        const details = cleanText(body.details, 301);
        const reward = Math.floor(Number(body.reward));
        if (title.length < 4 || title.length > 80) throw httpError(400, 'Give the contract a title of 4 to 80 characters.');
        if (details.length > 300) throw httpError(400, 'Keep the details under 300 characters.');
        if (!Number.isFinite(reward) || reward < CONTRACT_MIN || reward > CONTRACT_MAX) throw httpError(400, `Rewards are €$${CONTRACT_MIN} to €$${CONTRACT_MAX.toLocaleString()}.`);
        if (s.items.filter(item => item.poster === uid && ['open', 'claimed', 'submitted'].includes(item.status)).length >= CONTRACTS_OPEN_PER_POSTER) {
            throw httpError(429, `You can have ${CONTRACTS_OPEN_PER_POSTER} contracts out at once.`);
        }
        if (!cyber.chargeEddies(account, reward)) throw httpError(400, `You need €$${reward.toLocaleString()} to put that up. It’s held until the job is done.`);
        const item = { id: s.nextId++, poster: uid, title, details, reward, status: 'open', createdAt: new Date().toISOString() };
        s.items.push(item);
        while (s.items.length > CONTRACT_KEEP) {
            const index = s.items.findIndex(entry => !['open', 'claimed', 'submitted'].includes(entry.status));
            if (index < 0) break;
            s.items.splice(index, 1);
        }
        try {
            await d.saveAccountsNow([uid]);
            await d.saveExtras(state);
        } catch (error) {
            cyber.grantEddies(account, reward);
            s.items = s.items.filter(entry => entry !== item);
            throw error;
        }
        d.recordAudit?.(state, { actor: account.username, action: 'contract.post', target: '', details: `${title} (€$${reward})` });
        contractsBroadcast(state, d);
        d.sendJson(ctx.response, 201, { contract: contractView(state, item, d), eddies: cyber.eddies(account) });
        return true;
    }
    const item = s.items.find(entry => entry.id === Number(match[1]));
    if (!item) throw httpError(404, 'That contract is gone.');
    if (request.method !== 'POST') return false;
    const action = match[2];
    const body = await d.readJson(request).catch(() => ({}));
    const owner = item.poster === uid;
    if (action === 'claim') {
        if (item.status !== 'open') throw httpError(400, 'Someone already took that job.');
        if (owner) throw httpError(400, 'You can’t take your own contract.');
        if (s.items.filter(entry => entry.worker === uid && ['claimed', 'submitted'].includes(entry.status)).length >= CONTRACT_CLAIMS_PER_WORKER) {
            throw httpError(429, `Finish one of your ${CONTRACT_CLAIMS_PER_WORKER} jobs first.`);
        }
        item.status = 'claimed';
        item.worker = uid;
        item.claimedAt = new Date().toISOString();
        item.note = '';
        d.liveSend(state, [item.poster], 'contractUpdate', { id: item.id, title: item.title, status: 'claimed', by: account.username });
    } else if (action === 'abandon') {
        if (item.worker !== uid || !['claimed', 'submitted'].includes(item.status)) throw httpError(400, 'That isn’t your job.');
        item.status = 'open';
        item.worker = null;
        item.claimedAt = null;
        item.submittedAt = null;
    } else if (action === 'submit') {
        if (item.worker !== uid || item.status !== 'claimed') throw httpError(400, 'Claim the job before turning it in.');
        item.status = 'submitted';
        item.note = cleanText(body.note, 300);
        item.submittedAt = new Date().toISOString();
        d.liveSend(state, [item.poster], 'contractUpdate', { id: item.id, title: item.title, status: 'submitted', by: account.username });
    } else if (action === 'approve') {
        if (!owner && !isOwner(d, account)) throw httpError(403, 'Only the client can sign off.');
        if (item.status !== 'submitted' && item.status !== 'claimed') throw httpError(400, 'Nothing to approve yet.');
        await payContract(state, d, item, 'approved');
        d.recordAudit?.(state, { actor: account.username, action: 'contract.pay', target: item.worker, details: `${item.title} (€$${item.reward})` });
    } else if (action === 'reject') {
        if (!owner) throw httpError(403, 'Only the client can send it back.');
        if (item.status !== 'submitted') throw httpError(400, 'Nothing has been turned in.');
        d.liveSend(state, [item.worker], 'contractUpdate', { id: item.id, title: item.title, status: 'rejected', by: account.username });
        item.status = 'claimed';
        item.note = cleanText(body.note, 300) || 'Sent back. Try again.';
        item.submittedAt = null;
    } else if (action === 'cancel') {
        if (!owner && !isStaff(d, account)) throw httpError(403, 'Only the client or staff can pull it.');
        if (!['open', 'claimed'].includes(item.status)) throw httpError(400, 'It can only be pulled before work is turned in.');
        if (item.worker) d.liveSend(state, [item.worker], 'contractUpdate', { id: item.id, title: item.title, status: 'cancelled', by: account.username });
        await refundContract(state, d, item, owner ? 'Pulled by the client.' : `Pulled by ${account.username}.`);
    } else {
        return false;
    }
    await d.saveExtras(state);
    contractsBroadcast(state, d);
    d.sendJson(ctx.response, 200, { contract: contractView(state, item, d), eddies: cyber.eddies(state.accounts.get(uid)) });
    return true;
}
async function contractsTick(state, d, now = Date.now()) {
    const s = contractStore(state);
    let changed = false;
    for (const item of s.items) {
        if (item.status === 'submitted' && item.submittedAt && now - Date.parse(item.submittedAt) > CONTRACT_AUTO_APPROVE_MS) {
            await payContract(state, d, item, 'auto-approved after 72 hours').catch(() => {});
            changed = true;
        } else if (['open', 'claimed'].includes(item.status) && now - Date.parse(item.createdAt) > CONTRACT_EXPIRE_MS) {
            if (item.worker) d.liveSend(state, [item.worker], 'contractUpdate', { id: item.id, title: item.title, status: 'expired' });
            await refundContract(state, d, item, 'Expired after 7 days.').catch(() => {});
            changed = true;
        }
    }
    if (changed) {
        await d.saveExtras(state);
        contractsBroadcast(state, d);
    }
}

// ============================================================================
// Night City: netrunner duels
// ============================================================================
// Both runners get the same 6x6 breach grid at the same moment. First to trace the
// 5-byte sequence wins the pot. A wrong trace locks you out for 3 seconds.
const DUEL_SIZE = 6;
const DUEL_TARGET = 5;
const DUEL_INVITE_MS = 60000;
const DUEL_COUNTDOWN_MS = 4000;
const DUEL_RUN_MS = 75000;
const DUEL_LOCK_MS = 3000;
const DUEL_MAX_STAKE = 5000;
const HEX = ['1C', '55', '7A', 'BD', 'E9', 'FF'];

function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function buildDuelGrid(seed) {
    const rand = seededRandom(seed);
    const grid = Array.from({ length: DUEL_SIZE * DUEL_SIZE }, () => HEX[Math.floor(rand() * HEX.length)]);
    const path = [];
    let row = 0;
    let col = Math.floor(rand() * DUEL_SIZE);
    path.push(col);
    for (let step = 1; step < DUEL_TARGET; step++) {
        let next;
        let guard = 0;
        do {
            if (step % 2 === 1) {
                let r = Math.floor(rand() * DUEL_SIZE);
                if (r === row) r = (r + 1) % DUEL_SIZE;
                next = r * DUEL_SIZE + col;
                if (!path.includes(next)) row = r;
            } else {
                let c = Math.floor(rand() * DUEL_SIZE);
                if (c === col) c = (c + 1) % DUEL_SIZE;
                next = row * DUEL_SIZE + c;
                if (!path.includes(next)) col = c;
            }
        } while (path.includes(next) && ++guard < 20);
        path.push(next);
    }
    const target = path.map(index => grid[index]);
    path.forEach((index, i) => { grid[index] = target[i]; });
    return { grid, target, size: DUEL_SIZE };
}
function duelPathValid(grid, target, cells, size = DUEL_SIZE) {
    if (!Array.isArray(cells) || cells.length !== target.length) return false;
    const seen = new Set();
    for (let i = 0; i < cells.length; i++) {
        const index = cells[i];
        if (!Number.isInteger(index) || index < 0 || index >= size * size || seen.has(index)) return false;
        seen.add(index);
        if (grid[index] !== target[i]) return false;
        if (i === 0) {
            if (Math.floor(index / size) !== 0) return false;
        } else {
            const prev = cells[i - 1];
            const sameRow = Math.floor(index / size) === Math.floor(prev / size);
            const sameCol = index % size === prev % size;
            if (i % 2 === 1 ? !sameCol : !sameRow) return false;
        }
    }
    return true;
}
function duelView(state, duel, d, viewer = null) {
    const person = id => {
        const account = state.accounts.get(id);
        return { username: account?.username || id, avatar: account ? d.mediaUrl(account, 'avatar') : null };
    };
    const started = duel.status !== 'pending' && duel.status !== 'declined' && duel.status !== 'expired';
    return {
        id: duel.id,
        from: person(duel.from),
        to: person(duel.to),
        stake: duel.stake,
        status: duel.status,
        createdAt: duel.createdAt,
        startsAt: duel.startsAt || null,
        endsAt: duel.endsAt || null,
        // The grid is only sent once the countdown is over, so nobody gets a head start.
        puzzle: started && Date.now() >= (duel.startsAt || 0) - 150 ? {
            grid: duel.grid, target: duel.target, size: DUEL_SIZE,
            ...(viewer && duel.status === 'live' && powers.on(state.accounts.get(viewer), 'breach') ? { peek: powers.breachPath(duel.grid, duel.target, DUEL_SIZE) } : {})
        } : null,
        winner: duel.winner ? person(duel.winner).username : null,
        time: duel.time || null,
        lockedUntil: viewer ? memory(state).duelLocks.get(`${duel.id}:${viewer}`) || 0 : 0
    };
}
function duelSend(state, d, duel, event) {
    for (const id of [duel.from, duel.to]) d.liveSend(state, [id], event, duelView(state, duel, d, id));
}
async function finishDuel(state, d, duel, winner, now = Date.now()) {
    if (duel.status !== 'live') return;
    duel.status = 'done';
    duel.winner = winner;
    duel.time = winner ? now - duel.startsAt : null;
    const players = [duel.from, duel.to].map(id => state.accounts.get(id)).filter(Boolean);
    if (winner) {
        const champ = state.accounts.get(winner);
        if (champ) {
            cyber.grantEddies(champ, duel.stake * 2);
            cyber.addCred(champ, 12);
            champ.duelWins = (champ.duelWins || 0) + 1;
            addTurf(state, champ, 'duel');
        }
        const loser = players.find(item => userId(item) !== winner);
        if (loser) loser.duelLosses = (loser.duelLosses || 0) + 1;
    } else {
        for (const player of players) cyber.grantEddies(player, duel.stake);
    }
    await d.saveAccountsNow(players.map(userId)).catch(() => {});
    duelSend(state, d, duel, 'duelEnd');
    if (winner && duel.stake >= 100) {
        const champ = state.accounts.get(winner);
        const loser = players.find(item => userId(item) !== winner);
        d.postChannelMessage(state, 'general', 'System', `💻 **${champ?.username}** out-hacked **${loser?.username}** in ${(duel.time / 1000).toFixed(1)}s and took the **€$${(duel.stake * 2).toLocaleString()}** pot.`, 'system').catch(() => {});
    }
}
function scheduleDuel(state, d, duel) {
    const mem = memory(state);
    const timer = setTimeout(() => {
        mem.timers.delete(timer);
        finishDuel(state, d, duel, null).catch(error => console.error(`Duel timeout failed: ${error.message}`));
    }, duel.endsAt - Date.now() + 200);
    timer.unref?.();
    mem.timers.add(timer);
    const reveal = setTimeout(() => { mem.timers.delete(reveal); duelSend(state, d, duel, 'duelUpdate'); }, Math.max(0, duel.startsAt - Date.now()));
    reveal.unref?.();
    mem.timers.add(reveal);
}
async function duelsRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const mem = memory(state);
    const uid = userId(account);
    const now = Date.now();
    for (const [id, duel] of mem.duels) {
        if (duel.status === 'pending' && now - Date.parse(duel.createdAt) > DUEL_INVITE_MS) duel.status = 'expired';
        if (['done', 'declined', 'expired'].includes(duel.status) && now - Date.parse(duel.createdAt) > 10 * 60000) mem.duels.delete(id);
    }
    if (!match[1]) {
        if (request.method === 'GET') {
            const mine = [...mem.duels.values()].filter(duel => duel.from === uid || duel.to === uid).map(duel => duelView(state, duel, d, uid));
            d.sendJson(ctx.response, 200, { duels: mine.reverse(), record: { wins: account.duelWins || 0, losses: account.duelLosses || 0 }, eddies: cyber.eddies(account) });
            return true;
        }
        if (request.method !== 'POST') return false;
        const body = await d.readJson(request);
        const target = state.accounts.get(String(body.target || '').toLowerCase());
        const stake = Math.floor(Number(body.stake) || 0);
        if (!target || target.banned) throw httpError(404, 'Pick someone to duel.');
        if (userId(target) === uid) throw httpError(400, 'You can’t duel yourself.');
        if (stake < 0 || stake > DUEL_MAX_STAKE) throw httpError(400, `Stakes are €$0 to €$${DUEL_MAX_STAKE.toLocaleString()}.`);
        if (cyber.eddies(account) < stake) throw httpError(400, 'You don’t have that many eddies.');
        const busy = [...mem.duels.values()].some(duel => ['pending', 'live'].includes(duel.status) && [duel.from, duel.to].some(id => id === uid || id === userId(target)));
        if (busy) throw httpError(409, 'One of you is already in a duel.');
        const duel = { id: crypto.randomBytes(6).toString('hex'), from: uid, to: userId(target), stake, status: 'pending', createdAt: new Date(now).toISOString() };
        mem.duels.set(duel.id, duel);
        d.liveSend(state, [duel.to], 'duelInvite', duelView(state, duel, d, duel.to));
        d.sendJson(ctx.response, 201, { duel: duelView(state, duel, d, uid) });
        return true;
    }
    const duel = mem.duels.get(match[1]);
    if (!duel || (duel.from !== uid && duel.to !== uid)) throw httpError(404, 'That duel is over.');
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, { duel: duelView(state, duel, d, uid) });
        return true;
    }
    if (request.method !== 'POST') return false;
    const action = match[2];
    if (action === 'decline') {
        if (duel.status !== 'pending') throw httpError(400, 'Too late for that.');
        duel.status = 'declined';
        duelSend(state, d, duel, 'duelUpdate');
    } else if (action === 'accept') {
        if (duel.to !== uid || duel.status !== 'pending') throw httpError(400, 'That invite is gone.');
        const from = state.accounts.get(duel.from);
        if (!from || cyber.eddies(from) < duel.stake) { duel.status = 'expired'; throw httpError(400, `${from?.username || 'They'} can’t cover the stake anymore.`); }
        if (cyber.eddies(account) < duel.stake) throw httpError(400, 'You can’t cover the stake.');
        cyber.chargeEddies(from, duel.stake);
        cyber.chargeEddies(account, duel.stake);
        await d.saveAccountsNow([duel.from, duel.to]);
        Object.assign(duel, buildDuelGrid(crypto.randomInt(2 ** 31)));
        duel.status = 'live';
        duel.startsAt = now + DUEL_COUNTDOWN_MS;
        duel.endsAt = duel.startsAt + DUEL_RUN_MS;
        scheduleDuel(state, d, duel);
        duelSend(state, d, duel, 'duelStart');
    } else if (action === 'solve') {
        if (duel.status !== 'live') throw httpError(400, 'This duel isn’t running.');
        if (now < duel.startsAt) throw httpError(400, 'Wait for the countdown.');
        const lockKey = `${duel.id}:${uid}`;
        if ((mem.duelLocks.get(lockKey) || 0) > now) throw httpError(429, 'Your deck is rebooting.');
        const body = await d.readJson(request);
        if (!duelPathValid(duel.grid, duel.target, body.cells)) {
            mem.duelLocks.set(lockKey, now + DUEL_LOCK_MS);
            d.sendJson(ctx.response, 200, { ok: false, lockedUntil: now + DUEL_LOCK_MS });
            return true;
        }
        await finishDuel(state, d, duel, uid, now);
    } else {
        return false;
    }
    d.sendJson(ctx.response, 200, { ok: true, duel: duelView(state, duel, d, uid) });
    return true;
}

// ============================================================================
// Music: song of the week
// ============================================================================
const SONG_WEEK_PRIZE_XP = 300;
function songStore(state, now = Date.now()) {
    const s = store(state, 'songweek', () => ({}));
    if (typeof s.week !== 'string') s.week = weekKey(now);
    if (!plainObject(s.votes)) s.votes = {};
    if (!Array.isArray(s.history)) s.history = [];
    return s;
}
function songCandidates(state) {
    return [...state.accounts.values()].filter(account => account.music && !account.banned);
}
function songView(state, account, d, now = Date.now()) {
    const s = songStore(state, now);
    const tally = {};
    for (const target of Object.values(s.votes)) tally[target] = (tally[target] || 0) + 1;
    const entries = songCandidates(state).map(item => ({
        username: item.username,
        avatar: d.mediaUrl(item, 'avatar'),
        music: d.mediaUrl(item, 'music'),
        votes: tally[userId(item)] || 0,
        wins: item.songWeekWins || 0
    })).sort((a, b) => b.votes - a.votes || b.wins - a.wins || a.username.localeCompare(b.username)).slice(0, 60);
    const last = s.history.at(-1) || null;
    const lastWinner = last?.winner ? state.accounts.get(last.winner) : null;
    return {
        week: s.week,
        endsAt: new Date(weekEndsAt(now)).toISOString(),
        entries,
        myVote: s.votes[userId(account)] || null,
        featured: lastWinner ? {
            username: lastWinner.username,
            avatar: d.mediaUrl(lastWinner, 'avatar'),
            music: lastWinner.music ? d.mediaUrl(lastWinner, 'music') : null,
            votes: last.votes,
            week: last.week
        } : null,
        prize: SONG_WEEK_PRIZE_XP
    };
}
async function songRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, songView(state, account, d));
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const target = state.accounts.get(String(body.username || '').toLowerCase());
    if (!target || !target.music || target.banned) throw httpError(404, 'They don’t have a profile song.');
    if (userId(target) === userId(account)) throw httpError(400, 'Vote for someone else’s song.');
    const s = songStore(state);
    const previous = s.votes[userId(account)];
    s.votes[userId(account)] = userId(target);
    try {
        await d.saveExtras(state);
    } catch (error) {
        if (previous) s.votes[userId(account)] = previous; else delete s.votes[userId(account)];
        throw error;
    }
    d.liveSend(state, null, 'songWeek', { changed: true });
    d.sendJson(ctx.response, 200, songView(state, account, d));
    return true;
}
async function resolveSongWeek(state, d, now = Date.now()) {
    const s = songStore(state, now);
    const week = weekKey(now);
    if (s.week === week) return;
    const tally = {};
    for (const target of Object.values(s.votes)) tally[target] = (tally[target] || 0) + 1;
    const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]);
    const winner = ranked.length && (!ranked[1] || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : null;
    const account = winner ? state.accounts.get(winner) : null;
    if (account) {
        account.songWeekWins = (account.songWeekWins || 0) + 1;
        account.songOfWeek = s.week;
        features.addXp(account, SONG_WEEK_PRIZE_XP);
        await d.saveAccountsNow([winner]).catch(() => {});
        state.usersCache = null;
    }
    s.history.push({ week: s.week, winner: account ? winner : null, votes: account ? ranked[0][1] : 0 });
    while (s.history.length > 12) s.history.shift();
    s.week = week;
    s.votes = {};
    await d.saveExtras(state);
    if (account) {
        await d.postChannelMessage(state, 'general', 'System', `🎵 **${account.username}**’s profile song is the **Song of the Week** with ${ranked[0][1]} vote${ranked[0][1] === 1 ? '' : 's'}! (+${SONG_WEEK_PRIZE_XP} XP)`, 'system').catch(() => {});
    }
    d.liveSend(state, null, 'songWeek', { changed: true, winner: account?.username || null });
}

// ============================================================================
// Owners: the event director
// ============================================================================
const DIRECTOR_TYPES = {
    announce: 'Announcement',
    blackout: 'Blackout',
    xpEvent: 'XP event',
    eddiesRain: 'Eddies rain',
    xpRain: 'XP rain',
    turfSurge: 'Turf surge (2× turf)',
    hazard: 'Arena hazard'
};
const DIRECTOR_MAX_QUEUED = 40;
function directorStore(state) {
    const s = store(state, 'director', () => ({ items: [], nextId: 1 }));
    if (!Array.isArray(s.items)) s.items = [];
    if (!Number.isSafeInteger(s.nextId)) s.nextId = Math.max(1, ...s.items.map(item => (item.id || 0) + 1));
    return s;
}
function directorParams(type, body, d, state) {
    const minutes = Math.round(Number(body.minutes) || 0);
    const amount = Math.floor(Number(body.amount) || 0);
    if (type === 'announce') {
        const text = cleanText(body.text, 500);
        const channel = typeof body.channel === 'string' && state.messages.has(body.channel) ? body.channel : 'general';
        if (!text) throw httpError(400, 'Write the announcement.');
        return { text, channel };
    }
    if (type === 'blackout') {
        if (minutes < 1 || minutes > 30) throw httpError(400, 'Blackouts last 1 to 30 minutes.');
        return { minutes };
    }
    if (type === 'xpEvent') {
        const multiplier = Number(body.multiplier) === 3 ? 3 : 2;
        if (minutes < 5 || minutes > 1440) throw httpError(400, 'XP events run 5 minutes to a day.');
        return { minutes, multiplier, title: cleanText(body.title, 60) };
    }
    if (type === 'eddiesRain' || type === 'xpRain') {
        const cap = type === 'eddiesRain' ? 5000 : 2000;
        if (amount < 1 || amount > cap) throw httpError(400, `Rain 1 to ${cap.toLocaleString()} per person.`);
        return { amount };
    }
    if (type === 'turfSurge') {
        if (minutes < 5 || minutes > 720) throw httpError(400, 'Surges run 5 minutes to 12 hours.');
        return { minutes };
    }
    if (type === 'hazard') {
        const ids = d.arenaHazards?.() || [];
        if (!ids.includes(body.hazard)) throw httpError(400, 'Pick an arena hazard.');
        if (minutes < 5 || minutes > 1440) throw httpError(400, 'Hazards run 5 minutes to a day.');
        return { hazard: body.hazard, minutes };
    }
    throw httpError(400, 'Pick an event type.');
}
async function fireDirectorItem(state, d, item, now = Date.now()) {
    const p = item.params;
    if (item.type === 'announce') {
        await d.postChannelMessage(state, p.channel, 'System', `📣 ${p.text}`, 'system');
        d.notifyChannelChanged(state, p.channel);
    } else if (item.type === 'blackout') {
        d.startBlackout(state, p.minutes, 'Event Director');
    } else if (item.type === 'xpEvent') {
        await d.startXpEvent(state, { multiplier: p.multiplier, minutes: p.minutes, title: p.title, by: 'Event Director' });
    } else if (item.type === 'eddiesRain' || item.type === 'xpRain') {
        const online = [...d.onlineUserIds(state)].map(id => state.accounts.get(id)).filter(account => account && !account.banned);
        for (const account of online) {
            if (item.type === 'eddiesRain') cyber.grantEddies(account, p.amount);
            else features.addXp(account, p.amount);
        }
        if (online.length) await d.saveAccountsNow(online.map(userId));
        state.usersCache = null;
        for (const account of online) d.liveSend(state, [userId(account)], 'rain', { kind: item.type === 'eddiesRain' ? 'eddies' : 'xp', amount: p.amount });
        await d.postChannelMessage(state, 'general', 'System', item.type === 'eddiesRain'
            ? `💸 It’s raining eddies! Everyone online got **€$${p.amount.toLocaleString()}**.`
            : `✨ XP rain! Everyone online got **${p.amount.toLocaleString()} XP**.`, 'system').catch(() => {});
    } else if (item.type === 'turfSurge') {
        districtStore(state, now).surgeUntil = now + p.minutes * 60000;
        await d.postChannelMessage(state, 'general', 'System', `🏙️ **Turf surge!** Every turf point counts double for ${p.minutes} minutes.`, 'system').catch(() => {});
        d.liveSend(state, null, 'turf', { surge: new Date(now + p.minutes * 60000).toISOString() });
    } else if (item.type === 'hazard') {
        d.setArenaHazard?.(state, p.hazard, now + p.minutes * 60000);
        const info = (d.arenaHazardList?.() || []).find(entry => entry.id === p.hazard);
        await d.postChannelMessage(state, 'general', 'System', p.hazard === 'calm'
            ? `🏟️ The arena is calm again for the next ${p.minutes} minutes. No hazards.`
            : `⚠️ The arena changed: **${info ? `${info.icon} ${info.name}` : p.hazard}** for the next ${p.minutes} minutes. Every fight and tournament match gets it.`, 'system').catch(() => {});
    }
}
function directorView(state) {
    const s = directorStore(state);
    return { items: s.items.slice(-60).reverse(), types: DIRECTOR_TYPES, hazards: [] };
}
async function directorRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (!isOwner(d, account)) throw httpError(403, 'Only developers and owners can use the director.');
    const s = directorStore(state);
    if (!match[1]) {
        if (request.method === 'GET') {
            d.sendJson(ctx.response, 200, { ...directorView(state), hazards: d.arenaHazardList?.() || [] });
            return true;
        }
        if (request.method !== 'POST') return false;
        const body = await d.readJson(request);
        const type = typeof body.type === 'string' ? body.type : '';
        if (!DIRECTOR_TYPES[type]) throw httpError(400, 'Pick an event type.');
        const at = body.now ? Date.now() : Date.parse(body.at);
        if (!Number.isFinite(at) || at < Date.now() - 60000 || at > Date.now() + 30 * 86400000) throw httpError(400, 'Pick a time within the next 30 days.');
        if (s.items.filter(item => item.status === 'queued').length >= DIRECTOR_MAX_QUEUED) throw httpError(429, 'The timeline is full.');
        const item = { id: s.nextId++, type, params: directorParams(type, body, d, state), at: new Date(at).toISOString(), status: 'queued', by: account.username };
        s.items.push(item);
        while (s.items.length > 120) {
            const index = s.items.findIndex(entry => entry.status !== 'queued');
            if (index < 0) break;
            s.items.splice(index, 1);
        }
        await d.saveExtras(state);
        d.recordAudit?.(state, { actor: account.username, action: 'director.queue', target: type, details: item.at });
        if (body.now) await directorTick(state, d);
        d.sendJson(ctx.response, 201, { ...directorView(state), hazards: d.arenaHazardList?.() || [] });
        return true;
    }
    const item = s.items.find(entry => entry.id === Number(match[1]));
    if (!item) throw httpError(404, 'That event is gone.');
    if (request.method === 'DELETE') {
        s.items = s.items.filter(entry => entry !== item);
    } else if (request.method === 'POST' && match[2] === 'fire') {
        if (item.status !== 'queued') throw httpError(400, 'It already ran.');
        item.at = new Date().toISOString();
        await d.saveExtras(state);
        await directorTick(state, d);
    } else {
        return false;
    }
    await d.saveExtras(state);
    d.sendJson(ctx.response, 200, { ...directorView(state), hazards: d.arenaHazardList?.() || [] });
    return true;
}
async function directorTick(state, d, now = Date.now()) {
    const s = directorStore(state);
    let fired = false;
    for (const item of s.items) {
        if (item.status !== 'queued' || Date.parse(item.at) > now) continue;
        try {
            await fireDirectorItem(state, d, item, now);
            item.status = 'done';
        } catch (error) {
            item.status = 'failed';
            item.error = String(error.message || error).slice(0, 120);
        }
        item.firedAt = new Date(now).toISOString();
        fired = true;
    }
    if (fired) {
        await d.saveExtras(state);
        const owners = [...state.accounts.values()].filter(account => d.isFixer?.(account)).map(userId);
        d.liveSend(state, owners, 'director', { changed: true });
    }
}

// ============================================================================
// Owners: member analytics
// ============================================================================
function analytics(state, d, now = Date.now()) {
    const mem = memory(state);
    if (mem.analytics && now - mem.analytics.at < 60000) return mem.analytics.data;
    const days = state.extras.stats?.days || {};
    const keyFor = offset => features.dayKey(now - offset * 86400000, 'UTC');
    const activeIn = (from, to) => {
        const ids = new Set();
        for (let offset = from; offset < to; offset++) for (const id of days[keyFor(offset)]?.active || []) ids.add(id);
        return ids;
    };
    const dau = activeIn(0, 1);
    const wau = activeIn(0, 7);
    const mau = activeIn(0, 30);
    const lastWeek = activeIn(7, 14);
    const retained = [...lastWeek].filter(id => wau.has(id)).length;
    const series = [];
    const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (let offset = 29; offset >= 0; offset--) {
        const key = keyFor(offset);
        const day = days[key];
        series.push({ day: key, messages: day?.messages || 0, dms: day?.dms || 0, signups: day?.signups || 0, active: day?.active?.length || 0 });
        if (day && offset < 28) {
            const weekday = (new Date(`${key}T00:00:00Z`).getUTCDay() + 6) % 7;
            (Array.isArray(day.hours) ? day.hours : []).forEach((count, hour) => { heat[weekday][hour] += Number(count) || 0; });
        }
    }
    const channels = {};
    for (let offset = 0; offset < 7; offset++) for (const [id, count] of Object.entries(days[keyFor(offset)]?.channels || {})) channels[id] = (channels[id] || 0) + count;
    const accounts = [...state.accounts.values()].filter(account => !account.banned);
    const board = (score, label) => accounts.map(account => ({ username: account.username, avatar: d.mediaUrl(account, 'avatar'), value: score(account) }))
        .filter(item => item.value > 0).sort((a, b) => b.value - a.value).slice(0, 10).map(item => ({ ...item, label }));
    const records = state.extras.plus?.bounties?.records || {};
    const newMembers = accounts.filter(account => Date.parse(account.createdAt) > now - 7 * 86400000).length;
    const data = {
        generatedAt: new Date(now).toISOString(),
        totals: {
            members: accounts.length,
            banned: state.accounts.size - accounts.length,
            dau: dau.size, wau: wau.size, mau: mau.size,
            stickiness: mau.size ? Math.round((dau.size / mau.size) * 100) : 0,
            retention: lastWeek.size ? Math.round((retained / lastWeek.size) * 100) : 0,
            newThisWeek: newMembers,
            messages7d: series.slice(-7).reduce((sum, item) => sum + item.messages, 0),
            online: d.onlineUserIds ? d.onlineUserIds(state).size : 0
        },
        series,
        heat,
        channels: Object.entries(channels).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, count]) => ({ id, name: d.channelDisplayName(state, id), count })),
        leaders: {
            chatters: board(account => account.messageCount || 0, 'messages'),
            xp: board(account => Number(account.xp) || 0, 'XP'),
            eddies: board(account => cyber.eddies(account), '€$'),
            cred: board(account => cyber.cred(account), 'cred'),
            fighters: board(account => records[userId(account)]?.wins || 0, 'wins'),
            duelists: board(account => account.duelWins || 0, 'duel wins'),
            time: board(account => Math.round((account.activeSeconds || 0) / 3600), 'hours')
        },
        districts: DISTRICTS.map(item => ({ id: item.id, name: item.name, color: item.color, members: accounts.filter(account => districtOf(account) === item.id).length }))
    };
    mem.analytics = { at: now, data };
    return data;
}
async function analyticsRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    if (!isOwner(d, account)) throw httpError(403, 'Only developers and owners can see analytics.');
    d.sendJson(ctx.response, 200, analytics(state, d));
    return true;
}

// ============================================================================
// Routing and the scheduler
// ============================================================================
async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/nexus/')) return false;
    const routes = [
        [/^\/api\/nexus\/messages\/(\d{1,15})\/sound$/, soundRoute],
        [/^\/api\/nexus\/capsules$/, capsuleRoute],
        [/^\/api\/nexus\/braindance(?:\/(\d{1,9}))?$/, braindanceRoute],
        [/^\/api\/nexus\/districts$/, districtsRoute],
        [/^\/api\/nexus\/contracts(?:\/(\d{1,9})\/(claim|abandon|submit|approve|reject|cancel))?$/, contractsRoute],
        [/^\/api\/nexus\/duels(?:\/([a-f0-9]{12})(?:\/(accept|decline|solve))?)?$/, duelsRoute],
        [/^\/api\/nexus\/song-week$/, songRoute],
        [/^\/api\/nexus\/director(?:\/(\d{1,9})(?:\/(fire))?)?$/, directorRoute],
        [/^\/api\/nexus\/analytics$/, analyticsRoute]
    ];
    for (const [pattern, route] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            ctx.deps.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            ctx.deps.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    ctx.deps.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

async function tick(state, d, now = Date.now()) {
    const steps = [
        () => openDueCapsules(state, d, now),
        () => resolveTurfWeek(state, d, now),
        () => resolveSongWeek(state, d, now),
        () => contractsTick(state, d, now),
        () => directorTick(state, d, now)
    ];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            console.error(`Nexus tick failed: ${error.message}`);
        }
    }
}

// Public profile bits other screens show (district tag, song of the week badge, duel record).
function profileFields(account, state) {
    const district = districtOf(account);
    const info = district ? DISTRICTS.find(item => item.id === district) : null;
    const songWeek = state ? songStore(state).history.at(-1) : null;
    return {
        district: info ? { id: info.id, name: info.name, icon: info.icon, color: info.color } : null,
        turfCrowns: account.turfCrowns || 0,
        songOfWeek: Boolean(songWeek && songWeek.winner === userId(account) && account.songOfWeek === songWeek.week),
        songWeekWins: account.songWeekWins || 0,
        duel: { wins: account.duelWins || 0, losses: account.duelLosses || 0 }
    };
}

module.exports = {
    handle,
    tick,
    withoutGhosts,
    addTurf,
    recordMessage,
    profileFields,
    weekKey,
    buildDuelGrid,
    duelPathValid,
    SOUNDS,
    DISTRICTS,
    TURF_SOURCES,
    DIRECTOR_TYPES,
    CAPSULE_MAX_LENGTH
};
