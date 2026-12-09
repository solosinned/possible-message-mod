'use strict';

// ---- Clubs and profile showcase ------------------------------------------------------
// Clubs are small groups with their own tag. A club's XP is the sum of its members' XP,
// and clubs race on a weekly and an all-time board. The profile showcase lets anyone pin
// up to three things to their profile: their own messages, achievement badges or songs.

const crypto = require('node:crypto');
const features = require('./features.js');

const CLUB_CREATE_COST = 500;
const MAX_CLUBS = 100;
const MAX_CLUB_MEMBERS = 25;
const MAX_CLUB_REQUESTS = 50;
const CLUB_COLORS = ['#e5484d', '#f59e0b', '#f2c35b', '#4cc38a', '#2ec4b6', '#4fb3c6', '#6aa8f0', '#8b7cf6', '#c084fc', '#e5839f', '#cfd6e0'];
const MAX_PINS = 3;
const SONG_URL = /^https:\/\/(?:(?:www\.|m\.|on\.)?soundcloud\.com|audius\.co|open\.spotify\.com|(?:www\.|m\.|music\.)?youtube\.com|youtu\.be|music\.apple\.com)\/[^\s"'<>]{1,400}$/;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function cleanLine(value, max) {
    return features.cleanDisplayText(typeof value === 'string' ? value : '', max);
}

function deps(state) {
    return state.funDeps;
}

// ---- Clubs --------------------------------------------------------------------------

function clubStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.clubs)) plus.clubs = {};
    const store = plus.clubs;
    if (!Array.isArray(store.list)) store.list = [];
    store.list = store.list.filter(club => plainObject(club) && typeof club.id === 'string' && Array.isArray(club.members));
    for (const club of store.list) if (!Array.isArray(club.requests)) club.requests = [];
    return store;
}

function clubIndex(state) {
    const store = clubStore(state);
    if (state.clubIndexFor === store.list && state.clubIndexVersion === store.version) return state.clubIndex;
    const index = new Map();
    for (const club of store.list) for (const id of club.members) index.set(id, club);
    state.clubIndex = index;
    state.clubIndexFor = store.list;
    state.clubIndexVersion = store.version;
    return index;
}

function touch(state) {
    const store = clubStore(state);
    store.version = (Number(store.version) || 0) + 1;
    state.usersCache = null;
}

function clubFor(state, account) {
    if (!account || !state.extras?.plus) return null;
    return clubIndex(state).get(userId(account)) || null;
}

function clubTag(club) {
    return club ? { id: club.id, name: club.name, tag: club.tag, color: club.color, emoji: club.emoji || '' } : null;
}

function clubTotals(state, club) {
    let total = 0;
    let weekly = 0;
    const week = features.weekKey(Date.now());
    for (const id of club.members) {
        const member = state.accounts.get(id);
        if (!member || deps(state)?.hasUnlimitedXp(member)) continue;
        total += Math.max(0, Math.floor(Number(member.xp) || 0));
        if (member.weeklyXpWeek === week) weekly += Math.max(0, Math.floor(Number(member.weeklyXp) || 0));
    }
    return { total, weekly };
}

function clubSummary(state, club, viewer) {
    const totals = clubTotals(state, club);
    const viewerId = viewer ? userId(viewer) : null;
    return {
        ...clubTag(club),
        description: club.description || '',
        open: club.open !== false,
        memberCount: club.members.length,
        leader: state.accounts.get(club.leaderId)?.username || club.leaderName || '',
        createdAt: club.createdAt,
        xp: totals.total,
        weeklyXp: totals.weekly,
        requested: Boolean(viewerId && club.requests.includes(viewerId)),
        full: club.members.length >= MAX_CLUB_MEMBERS
    };
}

function clubDetail(state, club, viewer) {
    const isLeader = viewer && userId(viewer) === club.leaderId;
    const week = features.weekKey(Date.now());
    return {
        ...clubSummary(state, club, viewer),
        isLeader,
        members: club.members.map(id => state.accounts.get(id)).filter(Boolean).map(member => ({
            username: member.username,
            leader: userId(member) === club.leaderId,
            xp: Math.max(0, Math.floor(Number(member.xp) || 0)),
            weeklyXp: member.weeklyXpWeek === week ? Math.max(0, Math.floor(Number(member.weeklyXp) || 0)) : 0
        })).sort((a, b) => Number(b.leader) - Number(a.leader) || b.weeklyXp - a.weeklyXp),
        requests: isLeader ? club.requests.map(id => state.accounts.get(id)?.username).filter(Boolean) : []
    };
}

function validClubFields(body, partial = false) {
    const out = {};
    if (!partial || body.name !== undefined) {
        const name = cleanLine(body.name, 24);
        if (!name || name.length < 3) throw httpError(400, 'Give your club a name of 3 to 24 characters.');
        out.name = name;
    }
    if (!partial || body.tag !== undefined) {
        const tag = typeof body.tag === 'string' ? body.tag.trim().toUpperCase() : '';
        if (!/^[A-Z0-9]{2,5}$/.test(tag)) throw httpError(400, 'The tag is 2 to 5 letters or numbers.');
        out.tag = tag;
    }
    if (!partial || body.color !== undefined) {
        out.color = CLUB_COLORS.includes(body.color) ? body.color : CLUB_COLORS[7];
    }
    if (!partial || body.emoji !== undefined) {
        const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
        if (emoji && (emoji.length > 16 || !/\p{Extended_Pictographic}/u.test(emoji) || /[\p{L}\p{N}<>]/u.test(emoji))) {
            throw httpError(400, 'Pick one emoji for your club.');
        }
        out.emoji = emoji;
    }
    if (!partial || body.description !== undefined) {
        const description = cleanLine(body.description || '', 160);
        if (description === null) throw httpError(400, 'Keep the description under 160 characters.');
        out.description = description;
    }
    if (!partial || body.open !== undefined) out.open = body.open !== false;
    return out;
}

function checkUnique(store, fields, exceptId = null) {
    for (const club of store.list) {
        if (club.id === exceptId) continue;
        if (fields.name && club.name.toLowerCase() === fields.name.toLowerCase()) throw httpError(409, 'A club already has that name.');
        if (fields.tag && club.tag === fields.tag) throw httpError(409, 'A club already uses that tag.');
    }
}

function blockedWordsCheck(state, ...texts) {
    const words = state.extras?.plus?.automod?.blockedWords || [];
    const joined = texts.join(' ').toLowerCase();
    if (words.some(word => word && joined.includes(String(word).toLowerCase()))) throw httpError(400, 'That name isn’t allowed here.');
}

async function saveClubs(state, before) {
    touch(state);
    try {
        await deps(state).saveExtras(state);
    } catch (error) {
        clubStore(state).list = before;
        touch(state);
        throw error;
    }
}

function snapshot(state) {
    return structuredClone(clubStore(state).list);
}

function broadcastClubs(state) {
    deps(state).liveSend(state, null, 'clubs', {});
}

async function clubsRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const store = clubStore(state);
    const id = match[1];
    const action = match[2];
    const viewerId = userId(account);
    const mine = clubFor(state, account);
    const ownerTools = d.ownerToolRoles.has(account.role);

    if (!id && request.method === 'GET') {
        const list = store.list.map(club => clubSummary(state, club, account));
        d.sendJson(ctx.response, 200, {
            clubs: [...list].sort((a, b) => b.weeklyXp - a.weeklyXp || b.xp - a.xp),
            allTime: [...list].sort((a, b) => b.xp - a.xp).slice(0, 10).map(club => club.id),
            mine: mine ? clubDetail(state, mine, account) : null,
            createCost: d.hasUnlimitedXp(account) ? 0 : CLUB_CREATE_COST,
            colors: CLUB_COLORS,
            maxMembers: MAX_CLUB_MEMBERS,
            ownerTools
        });
        return true;
    }

    if (!id && request.method === 'POST') {
        if (mine) throw httpError(409, 'Leave your club before starting a new one.');
        if (store.list.length >= MAX_CLUBS) throw httpError(409, 'There are too many clubs right now.');
        if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start a club while muted.');
        const body = await d.readJson(request);
        const fields = validClubFields(body);
        blockedWordsCheck(state, fields.name, fields.tag, fields.description);
        checkUnique(store, fields);
        const cost = d.hasUnlimitedXp(account) ? 0 : CLUB_CREATE_COST;
        if (cost && d.spendableXp(account) < cost) throw httpError(400, `Starting a club costs ${CLUB_CREATE_COST} XP. You need ${cost - d.spendableXp(account)} more.`);
        const before = snapshot(state);
        const club = {
            id: crypto.randomBytes(6).toString('hex'), ...fields, leaderId: viewerId, leaderName: account.username,
            members: [viewerId], requests: [], createdAt: new Date().toISOString()
        };
        store.list.push(club);
        const spentBefore = account.spentXp;
        if (cost) account.spentXp = (Number(account.spentXp) || 0) + cost;
        // Asking to join other clubs ends once you have one.
        for (const other of store.list) other.requests = other.requests.filter(item => item !== viewerId);
        try {
            await saveClubs(state, before);
            if (cost) await d.saveAccountsNow([viewerId]);
        } catch (error) {
            account.spentXp = spentBefore;
            throw error;
        }
        d.recordAudit?.(state, { actor: account.username, action: 'club.create', target: club.name, details: `[${club.tag}]` });
        broadcastClubs(state);
        d.sendJson(ctx.response, 201, { club: clubDetail(state, club, account) });
        return true;
    }

    const club = store.list.find(item => item.id === id);
    if (!club) throw httpError(404, 'That club is gone.');
    const isLeader = club.leaderId === viewerId;
    const body = request.method === 'GET' ? {} : await d.readJson(request).catch(() => ({}));

    if (!action && request.method === 'GET') {
        d.sendJson(ctx.response, 200, { club: clubDetail(state, club, account) });
        return true;
    }

    const before = snapshot(state);
    const live = () => store.list.find(item => item.id === id);
    let message = '';

    if (!action && request.method === 'PATCH') {
        if (!isLeader && !ownerTools) throw httpError(403, 'Only the club leader can change the club.');
        const fields = validClubFields(body, true);
        blockedWordsCheck(state, fields.name || '', fields.tag || '', fields.description || '');
        checkUnique(store, fields, club.id);
        Object.assign(club, fields);
        message = 'Club updated.';
    } else if (!action && request.method === 'DELETE') {
        if (!isLeader && !ownerTools) throw httpError(403, 'Only the club leader can close the club.');
        store.list = store.list.filter(item => item.id !== club.id);
        await saveClubs(state, before);
        d.recordAudit?.(state, { actor: account.username, action: 'club.delete', target: club.name, details: `[${club.tag}]` });
        broadcastClubs(state);
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    } else if (action === 'join' && request.method === 'POST') {
        if (mine) throw httpError(409, mine.id === club.id ? 'You’re already in this club.' : 'Leave your club first.');
        if (club.members.length >= MAX_CLUB_MEMBERS) throw httpError(409, 'That club is full.');
        if (club.open !== false) {
            club.members.push(viewerId);
            for (const other of store.list) other.requests = other.requests.filter(item => item !== viewerId);
            message = `You joined ${club.name}!`;
        } else {
            if (club.requests.includes(viewerId)) {
                club.requests = club.requests.filter(item => item !== viewerId);
                message = 'Request cancelled.';
            } else {
                if (club.requests.length >= MAX_CLUB_REQUESTS) throw httpError(409, 'That club has too many requests waiting.');
                club.requests.push(viewerId);
                message = 'Request sent. The leader will let you in.';
                d.liveSend(state, [club.leaderId], 'clubRequest', { club: club.name, from: account.username });
            }
        }
    } else if (action === 'leave' && request.method === 'POST') {
        if (!club.members.includes(viewerId)) throw httpError(409, 'You’re not in this club.');
        club.members = club.members.filter(item => item !== viewerId);
        if (!club.members.length) {
            store.list = store.list.filter(item => item.id !== club.id);
            message = 'You left, and the club closed because it was empty.';
        } else {
            if (isLeader) {
                club.leaderId = club.members[0];
                club.leaderName = state.accounts.get(club.leaderId)?.username || '';
            }
            message = `You left ${club.name}.`;
        }
    } else if ((action === 'accept' || action === 'decline') && request.method === 'POST') {
        if (!isLeader) throw httpError(403, 'Only the club leader can answer requests.');
        const target = state.accounts.get(String(body.username || '').toLowerCase());
        if (!target || !club.requests.includes(userId(target))) throw httpError(404, 'That request is gone.');
        club.requests = club.requests.filter(item => item !== userId(target));
        if (action === 'accept') {
            if (clubFor(state, target)) throw httpError(409, `${target.username} joined another club.`);
            if (club.members.length >= MAX_CLUB_MEMBERS) throw httpError(409, 'Your club is full.');
            club.members.push(userId(target));
            for (const other of store.list) other.requests = other.requests.filter(item => item !== userId(target));
            d.liveSend(state, [userId(target)], 'clubJoined', { club: club.name });
            message = `${target.username} is in.`;
        } else {
            message = 'Request declined.';
        }
    } else if (action === 'kick' && request.method === 'POST') {
        if (!isLeader && !ownerTools) throw httpError(403, 'Only the club leader can remove members.');
        const target = state.accounts.get(String(body.username || '').toLowerCase());
        if (!target || !club.members.includes(userId(target))) throw httpError(404, 'They’re not in this club.');
        if (userId(target) === club.leaderId) throw httpError(400, 'Hand over leadership before removing the leader.');
        club.members = club.members.filter(item => item !== userId(target));
        message = `${target.username} was removed.`;
    } else if (action === 'transfer' && request.method === 'POST') {
        if (!isLeader) throw httpError(403, 'Only the club leader can hand over the club.');
        const target = state.accounts.get(String(body.username || '').toLowerCase());
        if (!target || !club.members.includes(userId(target))) throw httpError(404, 'They’re not in this club.');
        club.leaderId = userId(target);
        club.leaderName = target.username;
        message = `${target.username} leads the club now.`;
    } else {
        return false;
    }
    await saveClubs(state, before);
    broadcastClubs(state);
    const now = live();
    d.sendJson(ctx.response, 200, { ok: true, message, club: now ? clubDetail(state, now, account) : null });
    return true;
}

// ---- Profile showcase -----------------------------------------------------------------

function storedPins(account) {
    if (Array.isArray(account.showcasePins)) return account.showcasePins.filter(plainObject).slice(0, MAX_PINS);
    // The old single-message showcase becomes the first pin.
    return plainObject(account.showcase) ? [{ type: 'message', ...account.showcase }] : [];
}

function pinView(pin, achievements) {
    if (pin.type === 'message') {
        return { type: 'message', content: pin.content, channelName: pin.channelName, createdAt: pin.createdAt, messageId: pin.messageId, channelId: pin.channelId };
    }
    if (pin.type === 'badge') {
        const badge = achievements.find(item => item.id === pin.id);
        return badge ? { type: 'badge', id: badge.id, name: badge.name, description: badge.description, icon: badge.icon } : null;
    }
    if (pin.type === 'song') return { type: 'song', url: pin.url, title: pin.title };
    return null;
}

function showcasePins(account, achievements = []) {
    return storedPins(account).map(pin => pinView(pin, achievements)).filter(Boolean);
}

async function showcaseRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const pins = storedPins(account);
    const achievements = d.profileAchievements(account);
    const save = async next => {
        await d.updateAccountFields(account, { showcasePins: next, showcase: null });
        state.usersCache = null;
        d.sendJson(ctx.response, 200, { pins: showcasePins(account, achievements) });
    };
    if (match[1] !== undefined) {
        if (request.method !== 'DELETE') return false;
        const index = Number(match[1]);
        if (!pins[index]) throw httpError(404, 'That pin is gone.');
        await save(pins.filter((_, position) => position !== index));
        return true;
    }
    if (request.method === 'PUT') {
        // Reorder: { order: [2, 0, 1] }
        const body = await d.readJson(request);
        const order = Array.isArray(body.order) ? body.order.map(Number) : [];
        if (order.length !== pins.length || new Set(order).size !== order.length || order.some(index => !pins[index])) {
            throw httpError(400, 'Send every pin once.');
        }
        await save(order.map(index => pins[index]));
        return true;
    }
    if (request.method !== 'POST') return false;
    if (pins.length >= MAX_PINS) throw httpError(409, `You can pin ${MAX_PINS} things. Remove one first.`);
    const body = await d.readJson(request);
    let pin;
    if (body.type === 'message') {
        pin = { type: 'message', ...d.showcaseMessage(state, account, body.channelId, body.messageId) };
        if (pins.some(item => item.type === 'message' && item.messageId === pin.messageId && item.channelId === pin.channelId)) {
            throw httpError(409, 'That message is already pinned.');
        }
    } else if (body.type === 'badge') {
        if (!achievements.some(item => item.id === body.id)) throw httpError(400, 'Pin a badge you’ve unlocked.');
        if (pins.some(item => item.type === 'badge' && item.id === body.id)) throw httpError(409, 'That badge is already pinned.');
        pin = { type: 'badge', id: body.id };
    } else if (body.type === 'song') {
        const url = typeof body.url === 'string' ? body.url.trim() : '';
        const title = cleanLine(body.title || '', 80);
        if (!SONG_URL.test(url)) throw httpError(400, 'Paste a SoundCloud, Spotify, YouTube, Apple Music or Audius link.');
        if (!title) throw httpError(400, 'Give the song a title (up to 80 characters).');
        pin = { type: 'song', url, title };
    } else {
        throw httpError(400, 'Pin a message, a badge or a song.');
    }
    await save([...pins, pin]);
    return true;
}

// ---- Wiring ---------------------------------------------------------------------------

function profileFields(state, account, achievements) {
    return { club: clubTag(clubFor(state, account)), showcasePins: showcasePins(account, achievements) };
}

function directoryFields(state, account) {
    return { club: clubTag(clubFor(state, account)) };
}

async function handle(ctx) {
    const { pathname } = ctx;
    const routes = [
        [/^\/api\/clubs(?:\/([a-f0-9]{12})(?:\/(join|leave|accept|decline|kick|transfer))?)?$/, clubsRoute],
        [/^\/api\/me\/showcase(?:\/([0-2]))?$/, showcaseRoute]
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
    return false;
}

module.exports = {
    CLUB_CREATE_COST,
    MAX_CLUB_MEMBERS,
    MAX_PINS,
    clubFor,
    clubTag,
    profileFields,
    directoryFields,
    showcasePins,
    handle
};
