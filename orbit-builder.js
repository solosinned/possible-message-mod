'use strict';

// ---- Building arenas ----------------------------------------------------------------------------
// Saving, test fights, votes, and putting the best ones up as the arena of the day. What a map is
// and how balls move on one is in orbit-maps.js.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const maps = require('./orbit-maps.js');
const plus = require('./orbit-plus.js');

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const userId = account => account.username.toLowerCase();

const MAX_EACH = 5;
const MAX_ALL = 400;
const SHOWN = 60;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} '’!?&.-]{1,22}[\p{L}\p{N}!?.]$/u;

const votesFor = (item, me) => item.votes.length + (item.quiet?.includes(me) ? 1 : 0);

function mapView(state, item, account, d) {
    const me = userId(account), mine = item.by === me;
    return {
        ...maps.snapshot(state, item),
        at: item.at,
        votes: votesFor(item, me),
        voted: item.votes.includes(me) || Boolean(item.quiet?.includes(me)),
        mine,
        canRemove: mine || Boolean(d.isStaff?.(account.role)),
        today: maps.mapOfDay(state)?.id === item.id
    };
}
function galleryView(state, account, d) {
    const store = maps.mapStore(state), me = userId(account);
    const mine = store.items.filter(item => item.by === me).sort((a, b) => b.at - a.at);
    const others = store.items
        .filter(item => item.by !== me && maps.canSee(item, account) && !maps.makerGone(state, item) && !account.blockedUsers?.includes(item.by))
        .sort((a, b) => votesFor(b, me) - votesFor(a, me) || b.at - a.at);
    return {
        mine: mine.map(item => mapView(state, item, account, d)),
        others: others.slice(0, SHOWN).map(item => mapView(state, item, account, d)),
        today: arena.hazardView(state),
        limits: maps.LIMITS,
        max: account.role === 'developer' ? null : MAX_EACH,
        votesNeeded: maps.VOTES_NEEDED,
        rotation: maps.ROTATION
    };
}
async function saveOr(state, d, undo) {
    try { await d.saveExtras(state); } catch (error) { undo(); throw error; }
}
function checkName(state, value) {
    const name = String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
    if (!NAME.test(name)) throw httpError(400, 'Name it 3 to 24 letters or numbers.');
    if (plus.containsBlockedWord(name, state.extras?.plus?.automod?.blockedWords || [])) throw httpError(400, 'That includes a word that isn’t allowed here.');
    return name;
}

async function galleryRoute(ctx) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method === 'GET') { d.sendJson(response, 200, galleryView(state, account, d)); return true; }
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t save an arena while muted.');
    const body = await d.readJson(request), me = userId(account), now = Date.now();
    const store = maps.mapStore(state), before = structuredClone(store);
    const name = checkName(state, body.name), map = maps.clean(body);
    const ghost = Boolean(d.accountIsGhosted?.(account));
    let item;
    if (body.id) {
        item = store.items.find(entry => entry.id === String(body.id) && entry.by === me);
        if (!item) throw httpError(404, 'That arena is gone. Save it as a new one.');
        // People voted for the map they saw, so a different one starts from zero.
        if (!maps.isSame(item, map)) { item.votes = []; delete item.quiet; }
        Object.assign(item, map, { name });
    } else {
        const count = store.items.filter(entry => entry.by === me).length;
        if (account.role !== 'developer' && count >= MAX_EACH) throw httpError(409, `You can keep ${MAX_EACH} arenas. Delete one first.`);
        if (store.items.length >= MAX_ALL) {
            // Full up: the oldest one nobody voted for makes room.
            const spare = store.items.filter(entry => !entry.votes.length && entry.by !== me).sort((a, b) => a.at - b.at)[0];
            if (!spare) throw httpError(409, 'There’s no room for more arenas right now.');
            maps.forget(state, spare.id);
        }
        item = { id: crypto.randomBytes(5).toString('hex'), by: me, name, ...map, votes: [], at: now };
        store.items.push(item);
    }
    if (ghost) item.ghost = true; else delete item.ghost;
    await saveOr(state, d, () => { state.extras.plus.arenas = before; });
    d.sendJson(response, body.id ? 200 : 201, { saved: item.id, ...galleryView(state, account, d) });
    return true;
}

// A fight against Orbit on a map that may not be saved yet, so you can see how it plays.
async function testRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const map = { id: null, name: 'Your arena', by: account.username, ...maps.clean(body) };
    d.sendJson(ctx.response, 200, { battle: arena.battleSummary(arena.practiceBattle(ctx, account, body.botBall, false, false, map)) });
    return true;
}

async function mapRoute(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    const store = maps.mapStore(state), me = userId(account);
    const item = store.items.find(entry => entry.id === match[1]);
    if (!item || !maps.canSee(item, account)) throw httpError(404, 'That arena is gone.');
    if (match[2] && request.method === 'POST') {
        if (item.by === me) throw httpError(400, 'You can’t vote for your own arena.');
        const { on } = await d.readJson(request);
        const before = [item.votes, item.quiet];
        item.votes = item.votes.filter(id => id !== me);
        const quiet = (item.quiet || []).filter(id => id !== me);
        // A ghosted member sees their vote go in, and nobody else does.
        if (on === true) (d.accountIsGhosted?.(account) ? quiet : item.votes).push(me);
        if (quiet.length) item.quiet = quiet; else delete item.quiet;
        await saveOr(state, d, () => { [item.votes, item.quiet] = before; });
        d.sendJson(response, 200, { arena: mapView(state, item, account, d) });
        return true;
    }
    if (!match[2] && request.method === 'DELETE') {
        const staff = Boolean(d.isStaff?.(account.role));
        if (item.by !== me && !staff) throw httpError(403, 'Only the person who built it can delete it.');
        const before = structuredClone(store);
        maps.forget(state, item.id);
        await saveOr(state, d, () => { state.extras.plus.arenas = before; });
        if (item.by !== me) d.recordAudit?.(state, { actor: account.username, action: 'arena.remove', target: maps.makerName(state, item), details: item.name });
        d.sendJson(response, 200, galleryView(state, account, d));
        return true;
    }
    return false;
}

async function handle(ctx) {
    const { pathname, deps: d } = ctx;
    if (!pathname.startsWith('/api/arenas')) return false;
    if (!ctx.account) { d.sendJson(ctx.response, 401, { error: 'Sign in first.' }); return true; }
    arena.ensureHybrids(ctx.state);
    try {
        const match = /^\/api\/arenas\/([a-f0-9]{10})(\/vote)?$/.exec(pathname);
        const done = pathname === '/api/arenas' ? await galleryRoute(ctx) : pathname === '/api/arenas/test' ? await testRoute(ctx) : match ? await mapRoute(ctx, match) : null;
        if (done === null) d.sendJson(ctx.response, 404, { error: 'Not found.' });
        else if (done === false) d.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

// Says so in chat, once, when somebody's arena becomes the arena of the day.
async function tick(state, d, now = Date.now()) {
    if (!state.extras?.plus) return;
    const store = maps.mapStore(state), today = maps.mapOfDay(state, now);
    if (!today || store.told === store.day) return;
    store.told = store.day;
    await d.saveExtras(state);
    // A developer's own pick for today comes first, so don't promise something people won't see.
    if (arena.currentHazard(state, now).map?.id !== today.id) return;
    await d.postChannelMessage(state, 'general', 'System', `🏗️ Today’s arena is **${today.name}**, built by **${today.by}** and voted in by ${today.votes} members. 1v1s and 2v2s are fought there today.`, 'system').catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
}

module.exports = { handle, tick, MAX_EACH };
