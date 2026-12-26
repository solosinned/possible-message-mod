'use strict';

// Developer toys: talk as the Orbit bot, look at a channel as it was on a past day,
// and keep a highlight reel of the best ball fights.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const features = require('./features.js');

const BOT_NAME = 'Orbit';
const MAX_HIGHLIGHTS = 25;
const MAX_POSSESS_LENGTH = 2000;
const MAX_TIME_MACHINE = 150;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function requireDeveloper(account) {
    if (account?.role !== 'developer') throw httpError(403, 'Only the developer can do that.');
}

function highlightStore(state) {
    const plus = state.extras.plus;
    if (!plus.highlights || !Array.isArray(plus.highlights.items)) plus.highlights = { items: [] };
    return plus.highlights;
}

async function possessRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireDeveloper(account);
    const body = await d.readJson(request);
    const channel = String(body.channel || '');
    const content = String(body.content || '').trim();
    if (!state.messages.has(channel)) throw httpError(404, 'That channel doesn’t exist.');
    if (!content || content.length > MAX_POSSESS_LENGTH) throw httpError(400, `Say something (up to ${MAX_POSSESS_LENGTH} characters).`);
    const message = await d.postChannelMessage(state, channel, BOT_NAME, content, 'user', {});
    d.recordAudit?.(state, { actor: account.username, action: 'orbit.possess', target: BOT_NAME, details: content.slice(0, 120) });
    d.sendJson(ctx.response, 201, { message: { id: message.id, channel } });
    return true;
}

// The channel as it looked on one day: that day's messages, or the last ones before it.
async function timeMachineRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    requireDeveloper(account);
    const url = new URL(request.url, 'http://local');
    const channel = url.searchParams.get('channel') || 'general';
    const date = url.searchParams.get('date') || '';
    const offset = Math.max(-840, Math.min(840, Number(url.searchParams.get('offset')) || 0));
    if (!state.messages.has(channel)) throw httpError(404, 'That channel doesn’t exist.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, 'Pick a date.');
    // offset is the page's getTimezoneOffset(), so the day lines up with the viewer's own calendar.
    const start = Date.parse(`${date}T00:00:00Z`) + offset * 60000;
    if (!Number.isFinite(start)) throw httpError(400, 'Pick a date.');
    const end = start + 86400000;
    const hidden = !features.readsGhosts(account.username.toLowerCase());
    const all = state.messages.get(channel).filter(message => !message.deleted && !(hidden && message.ghost));
    let messages = all.filter(message => {
        const at = Date.parse(message.createdAt);
        return at >= start && at < end;
    });
    const exact = messages.length > 0;
    if (!exact) messages = all.filter(message => Date.parse(message.createdAt) < start).slice(-30);
    const oldest = all.length ? all[0].createdAt : null;
    d.sendJson(ctx.response, 200, {
        channel,
        date,
        exact,
        oldest,
        messages: messages.slice(-MAX_TIME_MACHINE).map(message => ({
            id: message.id,
            author: message.author,
            content: message.content || '',
            kind: message.kind,
            createdAt: message.createdAt,
            image: Boolean(message.image),
            attachment: Boolean(message.attachment),
            edited: Boolean(message.editedAt)
        }))
    });
    return true;
}

function highlightView(item) {
    return { id: item.id, title: item.title, savedBy: item.savedBy, at: item.at, fightAt: item.battle.at, players: item.battle.players, squad: item.battle.squad, winner: item.battle.winner, hazard: item.battle.hazard || null, arena: item.battle.arena, tournament: item.battle.tournament || null };
}

async function highlightsRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    const store = highlightStore(state);
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, { highlights: store.items.map(highlightView), canSave: account?.role === 'developer' });
        return true;
    }
    if (request.method !== 'POST') return false;
    requireDeveloper(account);
    const body = await d.readJson(request);
    const battle = arena.arenaMemory(state).battles.get(String(body.battleId || ''));
    if (!battle) throw httpError(404, 'That fight is too old to save. Save it right after it plays.');
    if (store.items.some(item => item.battleId === battle.id)) throw httpError(409, 'That fight is already in the highlight reel.');
    const recipe = battle.fight.recipe;
    if (!recipe) throw httpError(400, 'Only fights between members can be saved for now.');
    const summary = arena.battleSummary(battle);
    const title = String(body.title || '').trim().slice(0, 80)
        || `${summary.squad ? summary.squad.map(member => member.username).join(', ') : summary.players[0].username} vs ${summary.players[1].username}`;
    store.items.unshift({ id: crypto.randomBytes(5).toString('hex'), battleId: battle.id, title, savedBy: account.username, at: Date.now(), battle: summary, recipe });
    store.items.splice(MAX_HIGHLIGHTS);
    await d.saveExtras(state);
    d.sendJson(ctx.response, 201, { highlights: store.items.map(highlightView), canSave: true });
    return true;
}

async function highlightRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const store = highlightStore(state);
    const index = store.items.findIndex(item => item.id === match[1]);
    if (index < 0) throw httpError(404, 'That highlight is gone.');
    const item = store.items[index];
    if (request.method === 'DELETE') {
        requireDeveloper(account);
        store.items.splice(index, 1);
        await d.saveExtras(state);
        d.sendJson(ctx.response, 200, { highlights: store.items.map(highlightView), canSave: true });
        return true;
    }
    if (request.method !== 'GET') return false;
    // The fight engine is deterministic, so the same recipe plays out the exact same fight.
    arena.ensureHybrids(state);
    const fight = arena.simulateFight(item.recipe.sides, item.recipe.seed, item.recipe.options);
    const balls = new Set([...(item.battle.fighters || []), ...(item.battle.squad || []), ...(item.battle.players || [])].map(player => player?.ball));
    d.sendJson(ctx.response, 200, { battle: { ...item.battle, id: `hl-${item.id}`, replay: true, replayKind: 'highlight', title: item.title, fight, balls: arena.roster(null, true, balls) } });
    return true;
}

async function handle(ctx) {
    const { pathname, deps: d } = ctx;
    if (!pathname.startsWith('/api/devtools')) return false;
    const routes = [
        [/^\/api\/devtools\/possess$/, possessRoute],
        [/^\/api\/devtools\/time-machine$/, timeMachineRoute],
        [/^\/api\/devtools\/highlights$/, highlightsRoute],
        [/^\/api\/devtools\/highlights\/([a-f0-9]{10})$/, highlightRoute]
    ];
    for (const [pattern, route] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            d.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            d.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    d.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

module.exports = { BOT_NAME, handle };
