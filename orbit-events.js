'use strict';

// ---- Server events: blackouts and outbreaks ------------------------------------------------
// Blackout: the developer kills the lights. For a few minutes chat goes dark (a flashlight
// follows your cursor) and every message is posted anonymously. Names come back afterwards
// for staff only.
// Outbreak: one member is infected. Reply to an infected person and you catch it too; infected
// names glow green. An antidote costs XP. When the outbreak ends, everyone who chatted during it
// and stayed healthy gets a reward.

const crypto = require('node:crypto');
const features = require('./features.js');
const swap = require('./orbit-swap.js');

const BLACKOUT_MIN = 1;
const BLACKOUT_MAX = 15;
const OUTBREAK_MS = 30 * 60 * 1000;
const ANTIDOTE_COST = 250;
const SURVIVOR_REWARD = 150;
const DARK_NAME = 'Someone in the dark';

function httpError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function userId(account) {
    return String(account.username).toLowerCase();
}

function isDeveloper(account) {
    return account?.role === 'developer';
}

function eventStore(state) {
    const plus = state.extras.plus;
    if (!plus.serverEvents || typeof plus.serverEvents !== 'object') plus.serverEvents = {};
    const store = plus.serverEvents;
    if (!store.blackout || typeof store.blackout !== 'object') store.blackout = { until: 0 };
    if (!store.outbreak || typeof store.outbreak !== 'object') store.outbreak = { active: false };
    return store;
}

function blackoutActive(state, now = Date.now()) {
    return Number(eventStore(state).blackout.until) > now;
}

function outbreak(state) {
    return eventStore(state).outbreak;
}

function publicView(state, now = Date.now()) {
    const store = eventStore(state);
    const item = store.outbreak;
    return {
        blackout: blackoutActive(state, now) ? { until: store.blackout.until } : null,
        outbreak: item.active ? {
            endsAt: item.endsAt,
            infected: Object.keys(item.infected || {}).map(id => state.accounts.get(id)?.username || id),
            patientZero: state.accounts.get(item.patientZero)?.username || null,
            cured: Number(item.cured) || 0,
            antidoteCost: ANTIDOTE_COST
        } : null,
        lastOutbreak: !item.active && item.result ? item.result : null
    };
}

function broadcast(state, d) {
    d.liveSend(state, null, 'serverEvents', publicView(state));
}

// Called on every new channel message before it's saved.
function beforeMessage(state, account, message, original) {
    const now = Date.now();
    if (blackoutActive(state, now) && !message.recipientUserId) message.blackout = true;
    if (message.replyTo && original?.blackout) message.replyTo = { ...message.replyTo, author: DARK_NAME };
    const item = outbreak(state);
    if (!item.active) return null;
    const id = userId(account);
    item.chatted ||= {};
    item.chatted[id] = true;
    item.infected ||= {};
    const sourceId = original ? String(original.author || '').toLowerCase() : '';
    if (!item.infected[id] && sourceId && sourceId !== id && item.infected[sourceId]) {
        item.infected[id] = now;
        return { infected: swap.shownName(state, message), by: swap.shownName(state, original) };
    }
    return null;
}

// Hide blackout authors from everyone but the developer and the author.
function maskMessages(state, viewerId, messages) {
    const viewer = state.accounts.get(viewerId);
    if (isDeveloper(viewer)) return messages;
    let changed = false;
    const masked = messages.map(message => {
        if (!message.blackout || String(message.author).toLowerCase() === viewerId) return message;
        changed = true;
        return { ...message, author: DARK_NAME, avatar: undefined };
    });
    return changed ? masked : messages;
}

async function startBlackout(ctx, body) {
    const { state, account, deps: d } = ctx;
    const minutes = Math.round(Number(body.minutes) || 5);
    if (minutes < BLACKOUT_MIN || minutes > BLACKOUT_MAX) throw httpError(400, `Blackouts last ${BLACKOUT_MIN} to ${BLACKOUT_MAX} minutes.`);
    const store = eventStore(state);
    store.blackout = { until: Date.now() + minutes * 60000, by: account.username };
    await d.saveExtras(state);
    d.recordAudit(state, { actor: account.username, action: 'event.blackout', target: '', details: `${minutes} min` });
    broadcast(state, d);
    const timer = setTimeout(() => broadcast(state, d), minutes * 60000 + 500);
    timer.unref?.();
    return publicView(state);
}

async function endBlackout(ctx) {
    const { state, deps: d } = ctx;
    eventStore(state).blackout = { until: 0 };
    await d.saveExtras(state);
    broadcast(state, d);
    return publicView(state);
}

async function startOutbreak(ctx, body) {
    const { state, account, deps: d } = ctx;
    const item = outbreak(state);
    if (item.active) throw httpError(409, 'An outbreak is already spreading.');
    let zero = null;
    const wanted = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    if (wanted) {
        zero = state.accounts.get(wanted);
        if (!zero || zero.banned) throw httpError(404, 'No member has that username.');
    } else {
        const online = [...(state.live?.clients?.keys() || [])].filter(id => id !== userId(account) && state.accounts.get(id) && !state.accounts.get(id).banned);
        if (!online.length) throw httpError(400, 'Nobody else is online to infect. Pick someone by name.');
        zero = state.accounts.get(online[crypto.randomInt(online.length)]);
    }
    const now = Date.now();
    eventStore(state).outbreak = {
        active: true,
        startedAt: now,
        endsAt: now + OUTBREAK_MS,
        patientZero: userId(zero),
        infected: { [userId(zero)]: now },
        chatted: {},
        cured: 0
    };
    await d.saveExtras(state);
    d.recordAudit(state, { actor: account.username, action: 'event.outbreak', target: zero.username, details: 'patient zero' });
    if (d.getChannel(state, 'general')) {
        await d.postChannelMessage(state, 'general', 'System',
            '🧟 **Outbreak!** Someone in Orbit is infected. Reply to an infected person and you catch it too (their names glow green). Antidotes are going for XP. Stay healthy for 30 minutes and you win.',
            'system').catch(() => {});
    }
    broadcast(state, d);
    scheduleOutbreakEnd(state, d);
    return publicView(state);
}

function scheduleOutbreakEnd(state, d) {
    const item = outbreak(state);
    if (!item.active) return;
    clearTimeout(state.outbreakTimer);
    state.outbreakTimer = setTimeout(() => endOutbreak(state, d).catch(error => console.error(`Outbreak end failed: ${error.message}`)), Math.max(1000, item.endsAt - Date.now()));
    state.outbreakTimer.unref?.();
}

async function endOutbreak(state, d, by = null) {
    const item = outbreak(state);
    if (!item.active) return publicView(state);
    clearTimeout(state.outbreakTimer);
    const infected = Object.keys(item.infected || {});
    const survivors = Object.keys(item.chatted || {}).filter(id => !item.infected?.[id]);
    const paid = [];
    for (const id of survivors) {
        const member = state.accounts.get(id);
        if (!member) continue;
        if (!d.hasUnlimitedXp(member)) features.addXp(member, SURVIVOR_REWARD);
        paid.push(id);
    }
    item.active = false;
    item.result = { infected: infected.length, survivors: survivors.length, endedAt: Date.now(), stopped: Boolean(by) };
    if (paid.length) {
        await d.saveAccountsNow(paid).catch(() => {});
        state.usersCache = null;
        d.liveSend(state, paid, 'outbreakSurvived', { reward: SURVIVOR_REWARD });
    }
    await d.saveExtras(state);
    if (d.getChannel(state, 'general')) {
        const text = by
            ? `💉 The outbreak was contained early. ${infected.length} got infected, ${survivors.length} stayed healthy${survivors.length ? ` and earned ${SURVIVOR_REWARD} XP` : ''}.`
            : `💉 The outbreak is over! ${infected.length} got infected and ${survivors.length} survivor${survivors.length === 1 ? '' : 's'} stayed healthy${survivors.length ? ` (+${SURVIVOR_REWARD} XP each)` : ''}.`;
        await d.postChannelMessage(state, 'general', 'System', text, 'system').catch(() => {});
    }
    broadcast(state, d);
    return publicView(state);
}

async function buyAntidote(ctx) {
    const { state, account, deps: d } = ctx;
    const item = outbreak(state);
    const id = userId(account);
    if (!item.active) throw httpError(409, 'There’s no outbreak right now.');
    if (!item.infected?.[id]) throw httpError(400, 'You’re not infected.');
    if (!d.hasUnlimitedXp(account)) {
        if (d.spendableXp(account) < ANTIDOTE_COST) throw httpError(400, `An antidote costs ${ANTIDOTE_COST} XP.`);
        account.spentXp = (Number(account.spentXp) || 0) + ANTIDOTE_COST;
        try {
            await d.saveAccountsNow([id]);
        } catch (error) {
            account.spentXp -= ANTIDOTE_COST;
            throw error;
        }
        state.usersCache = null;
    }
    delete item.infected[id];
    item.cured = (Number(item.cured) || 0) + 1;
    // Cured people can still win: they count as survivors unless they catch it again.
    await d.saveExtras(state);
    broadcast(state, d);
    return publicView(state);
}

async function handle(ctx) {
    const { request, pathname, deps: d, account, state } = ctx;
    if (!pathname.startsWith('/api/server-events')) return false;
    try {
        if (request.method === 'GET' && pathname === '/api/server-events') {
            d.sendJson(ctx.response, 200, publicView(state));
            return true;
        }
        if (request.method !== 'POST') return false;
        if (pathname === '/api/server-events/antidote') {
            d.sendJson(ctx.response, 200, await buyAntidote(ctx));
            return true;
        }
        if (!isDeveloper(account)) throw httpError(403, 'Only the developer can start server events.');
        const body = await d.readJson(request);
        let result;
        if (pathname === '/api/server-events/blackout') result = await startBlackout(ctx, body);
        else if (pathname === '/api/server-events/blackout/end') result = await endBlackout(ctx);
        else if (pathname === '/api/server-events/outbreak') result = await startOutbreak(ctx, body);
        else if (pathname === '/api/server-events/outbreak/end') result = await endOutbreak(state, d, account.username);
        else return false;
        d.sendJson(ctx.response, 200, result);
        return true;
    } catch (error) {
        d.sendJson(ctx.response, error.statusCode || 400, { error: error.message });
        return true;
    }
}

// After a restart, pick an unfinished outbreak back up.
function resume(state, d) {
    if (outbreak(state).active) scheduleOutbreakEnd(state, d);
}

module.exports = { handle, beforeMessage, maskMessages, publicView, resume, eventStore, DARK_NAME, ANTIDOTE_COST, SURVIVOR_REWARD };
