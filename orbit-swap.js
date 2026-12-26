'use strict';

// Body swap hour. Whoever signs up is dealt someone else's name and picture for an hour.
// The swap only shows on messages in public channels, every swapped message carries a tag so
// nobody mistakes it for the real person, and staff always see who actually wrote it.
//   The round is in extras.plus.bodySwap. A swapped message keeps its real author and gets
//   `swap: { r: round, as: username }`; view() is what decides who sees which name.
// Nothing here loads another feature at startup, so anything can use these helpers.

const crypto = require('node:crypto');

const JOIN_MS = 5 * 60000;
const LIVE_MS = 60 * 60000;
const REST_MS = 3 * 60 * 60000;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 40;
const GUESS_REWARD = 60;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
const userId = account => account.username.toLowerCase();

function round(state) {
    const plus = state?.extras?.plus;
    if (!plus) return {};
    if (!plus.bodySwap || typeof plus.bodySwap !== 'object') plus.bodySwap = {};
    return plus.bodySwap;
}
const isLive = (state, now = Date.now()) => {
    const item = state?.extras?.plus?.bodySwap;
    return Boolean(item && item.phase === 'live' && item.endsAt > now);
};
const nameOf = (state, id) => state.accounts.get(id)?.username || id;

// Whether a stored message is still being passed off as someone else's.
function hidden(state, message) {
    return Boolean(message?.swap?.as) && isLive(state) && state.extras.plus.bodySwap.id === message.swap.r;
}
const isStaff = (d, account) => Boolean(d?.isStaff?.(account?.role));

// A message (or a reply preview) as one person sees it.
function view(state, message, viewerId, staff = false) {
    const { swap, ...rest } = message;
    if (!hidden(state, message)) return { ...rest, swap: { as: swap.as, over: true } };
    if (String(message.author).toLowerCase() === viewerId) return { ...rest, swap: { as: swap.as, mine: true } };
    if (staff) return { ...rest, swap: { as: swap.as, staff: true } };
    return { ...rest, author: swap.as, swap: { on: true } };
}
// The name to print for a message somewhere that isn't tied to one viewer (a notification, a copy).
function shownName(state, message) {
    return hidden(state, message) ? message.swap.as : message.author;
}
function shownNameFor(state, message, viewerId, staff = false) {
    return hidden(state, message) && !staff && String(message.author).toLowerCase() !== viewerId ? message.swap.as : message.author;
}
// The account whose name goes on a notification about this message.
function faceOf(state, message, account) {
    return hidden(state, message) ? state.accounts.get(String(message.swap.as).toLowerCase()) || account : account;
}
// Who to show as typing in a public channel.
function typingName(state, id, publicChannel) {
    const player = publicChannel && isLive(state) ? round(state).players?.[id] : null;
    return player ? nameOf(state, player.as) : state.accounts.get(id)?.username;
}

// Called on every new channel message before it's saved.
function stamp(state, account, message, original, publicChannel) {
    if (message.replyTo && original?.swap && hidden(state, original)) message.replyTo = { ...message.replyTo, swap: { ...original.swap } };
    if (!publicChannel || message.kind !== 'user' || !isLive(state)) return;
    const item = round(state);
    const player = item.players?.[userId(account)];
    if (player) message.swap = { r: item.id, as: nameOf(state, player.as) };
}

function publicView(state, account, d, now = Date.now()) {
    const item = round(state);
    const me = account ? userId(account) : '';
    const mine = item.players?.[me];
    const listed = Object.entries(item.players || {}).filter(([id, player]) => !player.quiet || id === me).map(([id]) => nameOf(state, id));
    const open = item.phase === 'open' || item.phase === 'live';
    return {
        phase: open ? item.phase : 'off',
        id: item.id || null,
        by: open ? item.by : null,
        startsAt: item.startsAt || null,
        endsAt: item.endsAt || null,
        players: open ? listed.sort((a, b) => a.localeCompare(b)) : [],
        joined: open && Boolean(mine),
        as: item.phase === 'live' && mine ? nameOf(state, mine.as) : null,
        guesses: item.phase === 'live' ? Object.fromEntries(Object.entries(item.guesses?.[me] || {}).map(([as, guess]) => [as, { who: nameOf(state, guess.who), right: guess.right }])) : {},
        canGuess: !isStaff(d, account),
        reward: GUESS_REWARD,
        min: MIN_PLAYERS,
        nextAt: open || !item.restUntil || item.restUntil <= now ? null : item.restUntil,
        last: open ? null : item.last || null
    };
}
function broadcast(state, d) {
    d.liveSend(state, null, 'bodySwap', { phase: round(state).phase || 'off', id: round(state).id || null });
}
function later(state, d, at) {
    const timer = setTimeout(() => tick(state, d).catch(error => console.error(`Body swap failed: ${error.message}`)), Math.max(50, at - Date.now() + 200));
    timer.unref?.();
}

async function openRound(ctx) {
    const { state, account, deps: d } = ctx;
    const item = round(state), now = Date.now();
    if (item.phase === 'open' || item.phase === 'live') throw httpError(409, 'A body swap is already on.');
    const boss = ['developer', 'owner', 'coowner'].includes(account.role);
    if (item.restUntil > now && !boss) throw httpError(429, `Everyone just got their bodies back. Next one in ${Math.ceil((item.restUntil - now) / 60000)} min.`);
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start one while muted.');
    // A ghosted member can't start something the whole site would see.
    if (d.accountIsGhosted?.(account)) throw httpError(409, 'Couldn’t start one right now. Try again later.');
    const before = { ...item };
    state.extras.plus.bodySwap = {
        id: crypto.randomBytes(4).toString('hex'), phase: 'open', by: account.username, startsAt: now + JOIN_MS, endsAt: null,
        players: { [userId(account)]: { as: null } }, guesses: {}, last: before.last || null
    };
    try { await d.saveExtras(state); } catch (error) { state.extras.plus.bodySwap = before; throw error; }
    broadcast(state, d);
    later(state, d, now + JOIN_MS);
    await d.postChannelMessage(state, 'general', 'System', `🔀 **${account.username}** is starting a **body swap hour**! Join in the next 5 minutes and you’ll get someone else’s name and picture until it ends.`, 'system', { swapRound: state.extras.plus.bodySwap.id }).catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
}

async function joinRound(ctx, leaving) {
    const { state, account, deps: d } = ctx;
    const item = round(state), me = userId(account);
    if (item.phase !== 'open') throw httpError(409, item.phase === 'live' ? 'This one has already started. Catch the next one!' : 'There’s no body swap to join right now.');
    const had = item.players[me];
    if (leaving) delete item.players[me];
    else {
        if (had) return;
        if (d.accountIsMuted(account)) throw httpError(403, 'You can’t join while muted.');
        if (Object.keys(item.players).length >= MAX_PLAYERS) throw httpError(409, 'That’s everyone who fits this time.');
        item.players[me] = { as: null, ...(d.accountIsGhosted?.(account) ? { quiet: true } : {}) };
    }
    try { await d.saveExtras(state); } catch (error) {
        if (had) item.players[me] = had; else delete item.players[me];
        throw error;
    }
    if (!(had || item.players[me])?.quiet) broadcast(state, d);
}

// One big circle: everyone gets somebody else, and nobody gets themselves.
function deal(ids, random = crypto.randomInt) {
    const order = [...ids];
    for (let i = order.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
    }
    return Object.fromEntries(order.map((id, i) => [id, order[(i + 1) % order.length]]));
}

async function startRound(state, d, now) {
    const item = round(state);
    const there = id => state.accounts.get(id) && !state.accounts.get(id).banned;
    // Someone who was ghosted after joining plays along on their own screen only.
    for (const [id, player] of Object.entries(item.players)) {
        if (!there(id)) delete item.players[id];
        else if (d.accountIsGhosted?.(state.accounts.get(id))) player.quiet = true;
    }
    const playing = Object.keys(item.players).filter(id => !item.players[id].quiet);
    if (playing.length < MIN_PLAYERS) {
        state.extras.plus.bodySwap = { phase: null, last: item.last || null };
        await d.saveExtras(state);
        broadcast(state, d);
        await d.postChannelMessage(state, 'general', 'System', `🔀 The body swap needed at least ${MIN_PLAYERS} people, so everyone stays themselves. Anyone can start another.`, 'system').catch(() => {});
        d.notifyChannelChanged?.(state, 'general');
        return;
    }
    const dealt = deal(playing);
    for (const id of playing) item.players[id].as = dealt[id];
    for (const [id, player] of Object.entries(item.players)) if (player.quiet) player.as = playing.filter(other => other !== id)[crypto.randomInt(playing.length)];
    item.phase = 'live';
    item.startsAt = now;
    item.endsAt = now + LIVE_MS;
    await d.saveExtras(state);
    broadcast(state, d);
    later(state, d, item.endsAt);
    await d.postChannelMessage(state, 'general', 'System', `🔀 **Body swap hour has begun!** ${playing.length} people just swapped names and pictures. Tap the 🔀 tag on a message to guess who it really is. €$${GUESS_REWARD} for every one you get right.`, 'system').catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
}

async function endRound(state, d, now) {
    const item = round(state);
    const pairs = Object.entries(item.players).filter(([, player]) => !player.quiet && player.as).map(([id, player]) => ({ who: nameOf(state, id), as: nameOf(state, player.as) }));
    const scores = Object.entries(item.guesses || {}).filter(([id]) => !d.accountIsGhosted?.(state.accounts.get(id)))
        .map(([id, guesses]) => ({ who: nameOf(state, id), right: Object.values(guesses).filter(guess => guess.right).length })).filter(entry => entry.right).sort((a, b) => b.right - a.right);
    const ended = item.id;
    state.extras.plus.bodySwap = { phase: null, restUntil: now + REST_MS, last: { at: now, pairs, best: scores[0] || null } };
    // Everyone's screen gets the real names back on the messages from this round.
    const touched = [], channels = new Set();
    for (const [channelId, list] of state.messages) {
        for (const message of list) {
            if (message.swap?.r !== ended && message.replyTo?.swap?.r !== ended) continue;
            d.touchMessage(state, message);
            touched.push(message);
            channels.add(channelId);
        }
    }
    await d.saveExtras(state);
    if (touched.length) await d.saveMessages(state, { messages: touched }).catch(error => console.error(`Saving swapped messages failed: ${error.message}`));
    for (const channelId of channels) d.notifyChannelChanged?.(state, channelId);
    broadcast(state, d);
    const shown = pairs.slice(0, 12).map(pair => `**${pair.who}** was **${pair.as}**`).join(', ');
    const best = scores[0] ? ` Best detective: **${scores[0].who}** with ${scores[0].right} right.` : '';
    await d.postChannelMessage(state, 'general', 'System', `🔀 Everyone has their own body back! ${shown}${pairs.length > 12 ? ` and ${pairs.length - 12} more` : ''}.${best}`, 'system').catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
}

// The developer or owner can end one early: a live swap goes back to normal exactly as if the hour
// was up, and one that's still filling is called off.
const canEnd = account => ['developer', 'owner'].includes(account?.role);
async function endEarly(ctx) {
    const { state, account, deps: d } = ctx;
    if (!canEnd(account)) throw httpError(403, 'Only the developer or owner can end a body swap early.');
    const item = round(state);
    if (item.busy || !['open', 'live'].includes(item.phase)) throw httpError(409, 'There’s no body swap to end.');
    const live = item.phase === 'live';
    Object.defineProperty(item, 'busy', { value: true, configurable: true, enumerable: false });
    d.recordAudit?.(state, { actor: account.username, action: 'swap.end', details: live ? 'ended early' : 'called off before it started' });
    if (live) return endRound(state, d, Date.now());
    state.extras.plus.bodySwap = { phase: null, last: item.last || null };
    try { await d.saveExtras(state); } catch (error) { delete item.busy; state.extras.plus.bodySwap = item; throw error; }
    broadcast(state, d);
    await d.postChannelMessage(state, 'general', 'System', '🔀 The body swap was called off, so everyone stays themselves.', 'system').catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
}

async function guess(ctx, body) {
    const { state, account, deps: d } = ctx;
    if (!isLive(state)) throw httpError(409, 'The body swap is over.');
    if (isStaff(d, account)) throw httpError(403, 'Staff can already see who’s who, so no guessing for you.');
    const item = round(state), me = userId(account);
    const as = String(body.as || '').toLowerCase(), who = String(body.who || '').toLowerCase();
    const real = Object.keys(item.players).find(id => !item.players[id].quiet && item.players[id].as === as);
    if (!real) throw httpError(404, 'Nobody is posing as them.');
    if (real === me) throw httpError(400, 'That’s you!');
    if (!item.players[who] || item.players[who].quiet || who === as) throw httpError(400, 'Pick someone who’s in the swap.');
    const mine = (item.guesses[me] ||= {});
    if (mine[as]) throw httpError(409, 'You already guessed that one.');
    const right = real === who;
    mine[as] = { who, right };
    const cyber = require('./orbit-cyber.js');
    if (right) cyber.grantEddies(account, GUESS_REWARD);
    try {
        await d.saveExtras(state);
        if (right) await d.saveAccountsNow([me]);
    } catch (error) {
        delete mine[as];
        if (right) cyber.chargeEddies(account, GUESS_REWARD);
        throw error;
    }
    return { right, reward: right ? GUESS_REWARD : 0, eddies: cyber.eddies(account) };
}

async function route(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method === 'GET' && !match[1]) {
        d.sendJson(response, 200, publicView(state, account, d));
        return true;
    }
    if (request.method !== 'POST') return false;
    let extra = {};
    if (!match[1]) await openRound(ctx);
    else if (match[1] === 'guess') extra = await guess(ctx, await d.readJson(request));
    else if (match[1] === 'end') await endEarly(ctx);
    else if (match[1] === 'start') {
        // Whoever opened it (or an owner) can start early once there are enough people.
        const item = round(state);
        if (item.phase !== 'open') throw httpError(409, 'There’s nothing to start.');
        if (item.by !== account.username && !['developer', 'owner', 'coowner'].includes(account.role)) throw httpError(403, `Only ${item.by} can start it early.`);
        if (Object.values(item.players).filter(player => !player.quiet).length < MIN_PLAYERS) throw httpError(400, `You need at least ${MIN_PLAYERS} people.`);
        await startRound(state, d, Date.now());
    } else await joinRound(ctx, match[1] === 'leave');
    d.sendJson(response, 200, { ...publicView(state, account, d), ...extra });
    return true;
}

async function tick(state, d, now = Date.now()) {
    const item = round(state);
    if (item.busy) return;
    if (item.phase === 'open' && item.startsAt <= now) {
        Object.defineProperty(item, 'busy', { value: true, configurable: true, enumerable: false });
        try { await startRound(state, d, now); } finally { delete item.busy; }
    } else if (item.phase === 'live' && item.endsAt <= now) {
        Object.defineProperty(item, 'busy', { value: true, configurable: true, enumerable: false });
        await endRound(state, d, now);
    }
}

module.exports = {
    route, tick, stamp, view, hidden, isLive, shownName, shownNameFor, faceOf, typingName, publicView, deal, JOIN_MS, LIVE_MS, REST_MS, GUESS_REWARD, MIN_PLAYERS
};
