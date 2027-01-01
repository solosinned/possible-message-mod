'use strict';

// ---- Holiday events ------------------------------------------------------------------
// Running from December 1 to January 6 (UTC), or January 13 in 2027, when the site was down for a while:
// - Advent calendar: open one door a day (missed doors can be opened later) for XP.
//   Opening all 25 unlocks the Advent star badge, which can't be bought.
// - Secret Santa: sign up until December 19. On December 20 everyone is matched with
//   someone to gift XP to. Gifts are revealed on Christmas Day.
// - Snowball fight: throw snowballs at people. Hits count toward a weekly board.

const crypto = require('node:crypto');
const features = require('./features.js');
const powers = require('./orbit-powers.js');
const { lastHoliday } = require('./orbit-plus.js');

const SANTA_MATCH_DAY = 20;
const SANTA_REVEAL_DAY = 25;
const SANTA_MIN_PLAYERS = 3;
const SANTA_MIN_GIFT = 25;
const SANTA_MAX_GIFT = 5000;
const SANTA_FALLBACK_GIFT = 100;
const SNOWBALL_COOLDOWN_MS = 15000;
const SNOWBALL_INBOX_MS = 2 * 60 * 1000;
const SNOWBALL_HIT_CHANCE = 0.75;
const ADVENT_DOORS = 25;
const ADVENT_BADGE = 'badge-advent';

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function deps(state) {
    return state.funDeps;
}

// The holiday a date belongs to: December of that year, or the December before for Jan 1-6.
function seasonOf(now = Date.now()) {
    const date = new Date(now);
    const month = date.getUTCMonth();
    const day = date.getUTCDate();
    if (month === 11) return { active: true, year: date.getUTCFullYear(), december: day };
    if (month === 0 && day <= lastHoliday(date.getUTCFullYear())) return { active: true, year: date.getUTCFullYear() - 1, december: 32 };
    return { active: false, year: month === 0 ? date.getUTCFullYear() - 1 : date.getUTCFullYear(), december: 0 };
}

function holidayStore(state, now = Date.now()) {
    const plus = state.extras.plus;
    if (!plainObject(plus.holiday)) plus.holiday = {};
    const store = plus.holiday;
    const { year } = seasonOf(now);
    if (store.year !== year) {
        store.year = year;
        store.santa = null;
        store.snowballs = null;
    }
    if (!plainObject(store.santa)) store.santa = { status: 'signup', signups: [], pairs: {}, gifts: {} };
    if (!Array.isArray(store.santa.signups)) store.santa.signups = [];
    if (!plainObject(store.santa.pairs)) store.santa.pairs = {};
    if (!plainObject(store.santa.gifts)) store.santa.gifts = {};
    if (!plainObject(store.snowballs)) store.snowballs = { week: null, hits: {}, thrown: {} };
    const week = features.weekKey(now);
    if (store.snowballs.week !== week) store.snowballs = { week, hits: {}, thrown: {} };
    return store;
}

function save(state) {
    return deps(state).saveExtras(state);
}

function requireSeason(now = Date.now()) {
    const season = seasonOf(now);
    if (!season.active) throw httpError(409, `The holiday events run from December 1 to January ${lastHoliday(new Date(now).getUTCFullYear())}.`);
    return season;
}

// ---- Advent calendar ---------------------------------------------------------------------

function adventReward(day) {
    const milestones = { 7: 150, 14: 200, 21: 250, 24: 300, 25: 500 };
    return milestones[day] || 40 + ((day * 37) % 7) * 10;
}

function adventState(account, now = Date.now()) {
    const season = seasonOf(now);
    const advent = plainObject(account.advent) && account.advent.year === season.year ? account.advent : { year: season.year, opened: [] };
    // Doors open by the member's own calendar day, so midnight is their midnight.
    const local = features.dayKey(now, account.timezone || 'UTC');
    const [, month, day] = local.split('-').map(Number);
    const today = !season.active ? 0 : month === 12 ? day : month === 1 ? 32 : 0;
    return {
        opened: Array.isArray(advent.opened) ? advent.opened.filter(Number.isInteger) : [],
        unlockedThrough: Math.min(ADVENT_DOORS, today),
        today: today >= 1 && today <= ADVENT_DOORS ? today : null,
        doors: Array.from({ length: ADVENT_DOORS }, (_, index) => ({ day: index + 1, xp: adventReward(index + 1) })),
        year: season.year
    };
}

async function adventRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireSeason();
    const day = Number(match[1]);
    const advent = adventState(account);
    if (!Number.isInteger(day) || day < 1 || day > ADVENT_DOORS) throw httpError(404, 'That door doesn’t exist.');
    if (day > advent.unlockedThrough) throw httpError(409, `Door ${day} opens on December ${day}.`);
    if (advent.opened.includes(day)) throw httpError(409, 'You already opened that door.');
    const xp = adventReward(day);
    const opened = [...advent.opened, day].sort((a, b) => a - b);
    const before = { advent: account.advent, xp: account.xp, weeklyXp: account.weeklyXp, weeklyXpWeek: account.weeklyXpWeek, owned: account.owned };
    account.advent = { year: advent.year, opened };
    const result = features.addXp(account, xp);
    const complete = opened.length === ADVENT_DOORS && !(account.owned || []).includes(ADVENT_BADGE);
    if (complete) account.owned = [...(account.owned || []), ADVENT_BADGE];
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    state.usersCache = null;
    d.sendJson(ctx.response, 200, { day, xp, levelUp: result.levelUp, badge: complete ? 'Advent star' : null, advent: adventState(account) });
    return true;
}

// ---- Secret Santa ------------------------------------------------------------------------

// Everyone gives to the next person in a shuffled circle, so nobody gets themselves.
function matchSanta(state, now = Date.now()) {
    const santa = holidayStore(state, now).santa;
    const players = santa.signups.filter(id => {
        const member = state.accounts.get(id);
        return member && !member.banned;
    });
    if (players.length < SANTA_MIN_PLAYERS) {
        santa.status = 'cancelled';
        santa.signups = players;
        return false;
    }
    for (let index = players.length - 1; index > 0; index -= 1) {
        const swap = crypto.randomInt(index + 1);
        [players[index], players[swap]] = [players[swap], players[index]];
    }
    santa.pairs = Object.fromEntries(players.map((id, index) => [id, players[(index + 1) % players.length]]));
    santa.signups = players;
    santa.status = 'matched';
    santa.matchedAt = new Date(now).toISOString();
    for (const id of players) {
        deps(state).liveSend(state, [id], 'santa', { matched: true, recipient: state.accounts.get(santa.pairs[id])?.username || '' });
    }
    return true;
}

async function revealSanta(state, now = Date.now()) {
    const santa = holidayStore(state, now).santa;
    if (santa.status !== 'matched') return false;
    const changed = [];
    for (const [giverId, receiverId] of Object.entries(santa.pairs)) {
        const receiver = state.accounts.get(receiverId);
        if (!receiver || receiver.banned) continue;
        const gift = santa.gifts[giverId];
        const giver = state.accounts.get(giverId);
        const amount = gift ? gift.amount : SANTA_FALLBACK_GIFT;
        const from = gift && giver ? `Secret Santa: ${giver.username}` : 'Secret Santa: an Orbit elf';
        const note = gift?.note || (gift ? '' : 'Your Santa got stuck in the snow, so the elves covered for them.');
        const item = deps(state).queueXpGift(state, receiver, { amount, from, note });
        deps(state).liveSend(state, [receiverId], 'xpGift', deps(state).giftView(item));
        changed.push(receiverId);
    }
    santa.status = 'revealed';
    santa.revealedAt = new Date(now).toISOString();
    if (changed.length) await deps(state).saveAccountsNow(changed).catch(error => console.error(`Could not save Secret Santa gifts: ${error.message}`));
    await deps(state).postChannelMessage(state, 'general', 'System',
        `🎅 Merry Christmas! Secret Santa gifts have been delivered to ${changed.length} ${changed.length === 1 ? 'person' : 'people'}. Check your gifts to see who your Santa was!`, 'system').catch(() => {});
    return true;
}

function santaView(state, account, now = Date.now()) {
    const santa = holidayStore(state, now).santa;
    const id = userId(account);
    const recipientId = santa.pairs[id];
    const gift = santa.gifts[id];
    const year = holidayStore(state, now).year;
    return {
        status: santa.status,
        signedUp: santa.signups.includes(id),
        players: santa.signups.length,
        minPlayers: SANTA_MIN_PLAYERS,
        matchAt: new Date(Date.UTC(year, 11, SANTA_MATCH_DAY)).toISOString(),
        revealAt: new Date(Date.UTC(year, 11, SANTA_REVEAL_DAY)).toISOString(),
        recipient: santa.status === 'matched' || santa.status === 'revealed' ? state.accounts.get(recipientId)?.username || null : null,
        gift: gift ? { amount: gift.amount, note: gift.note } : null,
        minGift: SANTA_MIN_GIFT,
        maxGift: SANTA_MAX_GIFT
    };
}

async function santaRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const season = requireSeason();
    const store = holidayStore(state);
    const santa = store.santa;
    const id = userId(account);
    const action = match[1];
    const before = structuredClone(santa);
    let accountChanged = false;
    const spentBefore = account.spentXp;
    if (action === 'join' || action === 'leave') {
        if (santa.status !== 'signup' || season.december >= SANTA_MATCH_DAY) throw httpError(409, 'Sign-ups for Secret Santa are closed.');
        if (action === 'join') {
            if (d.accountIsMuted(account)) throw httpError(403, 'You can’t join while muted.');
            if (!santa.signups.includes(id)) santa.signups.push(id);
        } else {
            santa.signups = santa.signups.filter(item => item !== id);
        }
    } else if (action === 'gift') {
        if (santa.status !== 'matched' || !santa.pairs[id]) throw httpError(409, 'You can send your gift once you’ve been matched.');
        const body = await d.readJson(request);
        const amount = Number(body.amount);
        const note = features.cleanDisplayText(typeof body.note === 'string' ? body.note : '', 200);
        if (!Number.isInteger(amount) || amount < SANTA_MIN_GIFT || amount > SANTA_MAX_GIFT) {
            throw httpError(400, `Gift ${SANTA_MIN_GIFT} to ${SANTA_MAX_GIFT.toLocaleString()} XP.`);
        }
        if (note === null) throw httpError(400, 'Keep the note under 200 characters.');
        const previous = santa.gifts[id]?.amount || 0;
        if (!d.hasUnlimitedXp(account)) {
            const available = d.spendableXp(account) + previous;
            if (available < amount) throw httpError(400, `You only have ${available.toLocaleString()} XP to give.`);
            account.spentXp = (Number(account.spentXp) || 0) - previous + amount;
            accountChanged = true;
        }
        santa.gifts[id] = { amount, note, at: new Date().toISOString() };
    } else if ((action === 'match' || action === 'reveal') && d.ownerToolRoles.has(account.role)) {
        if (action === 'match') {
            if (santa.status !== 'signup') throw httpError(409, 'Secret Santa is already matched.');
            matchSanta(state);
        } else {
            if (santa.status !== 'matched') throw httpError(409, 'Match everyone first.');
            await revealSanta(state);
        }
    } else {
        throw httpError(403, 'You can’t do that.');
    }
    try {
        await save(state);
        if (accountChanged) await d.saveAccountsNow([id]);
    } catch (error) {
        store.santa = before;
        account.spentXp = spentBefore;
        throw error;
    }
    d.sendJson(ctx.response, 200, { santa: santaView(state, account) });
    return true;
}

// ---- Snowballs ---------------------------------------------------------------------------

function snowballBoard(state, now = Date.now()) {
    const snowballs = holidayStore(state, now).snowballs;
    return Object.entries(snowballs.hits)
        .map(([id, hits]) => ({ username: state.accounts.get(id)?.username, hits, thrown: snowballs.thrown[id] || hits }))
        .filter(entry => entry.username)
        .sort((a, b) => b.hits - a.hits || a.thrown - b.thrown)
        .slice(0, 10);
}

async function snowballRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    requireSeason();
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t throw snowballs while muted.');
    const body = await d.readJson(request);
    const target = state.accounts.get(String(body.username || '').trim().replace(/^@/, '').toLowerCase());
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    if (userId(target) === userId(account)) throw httpError(400, 'You can’t hit yourself. Well, you could, but it would be sad.');
    const cooldowns = state.snowballCooldowns ||= new Map();
    const now = Date.now();
    const sure = powers.on(account, 'snowballs');
    const wait = (sure ? 1000 : SNOWBALL_COOLDOWN_MS) - (now - (cooldowns.get(userId(account)) || 0));
    if (wait > 0) throw httpError(429, `Packing the next snowball… ${Math.ceil(wait / 1000)}s.`);
    cooldowns.set(userId(account), now);
    const snowballs = holidayStore(state).snowballs;
    const hit = sure || crypto.randomInt(1000) < SNOWBALL_HIT_CHANCE * 1000;
    const id = userId(account);
    snowballs.thrown[id] = (snowballs.thrown[id] || 0) + 1;
    if (hit) snowballs.hits[id] = (snowballs.hits[id] || 0) + 1;
    save(state).catch(error => console.error(`Could not save snowballs: ${error.message}`));
    // Also kept briefly in an inbox, so a hit isn't lost when the live
    // connection dropped or the page was reloading.
    const throwItem = { id: crypto.randomBytes(6).toString('hex'), from: account.username, hit, at: now };
    const inbox = state.snowballInbox ||= new Map();
    const pending = (inbox.get(userId(target)) || []).filter(item => now - item.at < SNOWBALL_INBOX_MS);
    inbox.set(userId(target), [...pending, throwItem].slice(-5));
    d.liveSend(state, [userId(target)], 'snowball', throwItem);
    const channelId = typeof body.channel === 'string' ? body.channel : '';
    if (channelId && d.getChannel(state, channelId) && d.canAccessChannel(state, channelId, id)) {
        const text = hit
            ? `❄️ **${account.username}** hit **${target.username}** with a snowball!`
            : `❄️ **${account.username}** threw a snowball at **${target.username}** and missed!`;
        await d.postChannelMessage(state, channelId, 'System', text, 'system').catch(() => {});
    }
    d.sendJson(ctx.response, 200, { hit, target: target.username, hits: snowballs.hits[id] || 0 });
    return true;
}

// ---- Overview and wiring -------------------------------------------------------------------

// Hits that came in recently; the browser plays any it hasn't shown yet.
async function snowballInboxRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const inbox = state.snowballInbox || new Map();
    const now = Date.now();
    const items = (inbox.get(userId(account)) || []).filter(item => now - item.at < SNOWBALL_INBOX_MS);
    inbox.delete(userId(account));
    d.sendJson(ctx.response, 200, { throws: items });
    return true;
}

async function overviewRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const season = seasonOf();
    d.sendJson(ctx.response, 200, {
        active: season.active,
        year: season.year,
        advent: adventState(account),
        santa: season.active ? santaView(state, account) : null,
        snowballs: season.active ? { board: snowballBoard(state), mine: holidayStore(state).snowballs.hits[userId(account)] || 0, cooldownMs: SNOWBALL_COOLDOWN_MS } : null,
        ownerTools: d.ownerToolRoles.has(account.role)
    });
    return true;
}

async function tick(state, now = Date.now()) {
    if (!state.extras?.plus || !deps(state)) return;
    const season = seasonOf(now);
    if (!season.active) return;
    const santa = holidayStore(state, now).santa;
    let changed = false;
    if (santa.status === 'signup' && season.december >= SANTA_MATCH_DAY) {
        matchSanta(state, now);
        changed = true;
    }
    if (santa.status === 'matched' && season.december >= SANTA_REVEAL_DAY) {
        await revealSanta(state, now);
        changed = true;
    }
    if (changed) await save(state).catch(error => console.error(`Could not save Secret Santa: ${error.message}`));
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/holiday')) return false;
    const routes = [
        [/^\/api\/holiday$/, overviewRoute],
        [/^\/api\/holiday\/advent\/(\d{1,2})$/, adventRoute],
        [/^\/api\/holiday\/santa\/(join|leave|gift|match|reveal)$/, santaRoute],
        [/^\/api\/holiday\/snowball$/, snowballRoute],
        [/^\/api\/holiday\/snowballs$/, snowballInboxRoute]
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

module.exports = {
    ADVENT_BADGE,
    SANTA_MIN_PLAYERS,
    SNOWBALL_COOLDOWN_MS,
    seasonOf,
    adventReward,
    matchSanta,
    revealSanta,
    tick,
    handle
};
