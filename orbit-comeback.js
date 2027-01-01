'use strict';

// ---- Back Online --------------------------------------------------------------------------------
// Orbit's database was locked from December 26 until early January, so nobody could sign in or chat.
// This is the make-good, and it starts itself the first time the site runs again:
//   Repairs: streaks carry on, overdue loans get a fresh start, pets are fed, clocks restart
//   The crate: one each, for everybody who had an account before the site came back
//   Daily gifts: seven of them, one a day, with a few spare days to miss
//   The grid: everyone's activity adds watts to one shared total, and each district that lights up
//     pays everyone who helped
// Stored in extras.plus.comeback. A site with no members from before the outage never starts it.

const arena = require('./orbit-arena.js');
const cyber = require('./orbit-cyber.js');
const features = require('./features.js');
const style = require('./orbit-style.js');

const HOUR = 3600000, DAY = 24 * HOUR;
// The last moment the site was known to be saving normally, and the last day anyone could start late.
const OUTAGE_FROM = Date.UTC(2026, 11, 26, 20, 30);
const LAST_START = Date.UTC(2027, 2, 1);
const LENGTH = 10 * DAY;
// The crate can be opened for a while after the event, for people who take longer to notice we're back.
const CRATE_LENGTH = 45 * DAY;

const BALL = 'outage';
const BADGE = 'badge-survivor';
const CRATE_EDDIES = 5000;
const STYLE_LIMIT = 3000;   // the most a random style from a gift can be worth in the shop
const STYLE_CASH = 1500;    // what you get instead once you own all of those

const GIFTS = [
    { eddies: 750 },
    { style: true },
    { eddies: 1000 },
    { style: true },
    { eddies: 1500 },
    { eddies: 2000 },
    { eddies: 2500, key: 'hat:hardhat' }
];

// What puts watts into the grid. One person can only add so much a day, so it stays a group effort.
const WATTS = { chat: 2, fight: 8, tournament: 12, race: 6, trip: 8, gig: 6, contract: 8, breach: 6, gift: 15, crate: 25 };
const DAILY_WATTS = 300;
const MIN_WATTS = 25;
const DISTRICTS = [
    { id: 'streets', name: 'Street lights', at: 0.25, eddies: 750 },
    { id: 'arcade', name: 'The arcade', at: 0.5, eddies: 1000 },
    { id: 'towers', name: 'The towers', at: 0.75, style: true },
    { id: 'city', name: 'The whole city', at: 1, eddies: 2500, key: 'entrance:poweron' }
];

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();
const made = account => Date.parse(account?.createdAt || '') || 0;

const stored = state => (plainObject(state.extras?.plus?.comeback) ? state.extras.plus.comeback : null);
const running = (event, now = Date.now()) => Boolean(event) && now < event.endsAt;

// A streak that was alive when the site went down can't be broken by it, or while people find their way back.
function holdStreaks(event) {
    features.setStreakPause(event ? { from: '2026-12-25', to: features.dayKey(event.endsAt, 'UTC') } : null);
}

function begin(state, now = Date.now()) {
    if (!plainObject(state.extras?.plus)) return null;
    const existing = stored(state);
    if (existing) { holdStreaks(existing); return existing; }
    if (now < OUTAGE_FROM || now > LAST_START) return null;
    const old = [...state.accounts.values()].filter(account => made(account) && made(account) < OUTAGE_FROM);
    if (!old.length) return null;
    // A target this group can actually reach: based on who was around in the week before.
    const active = old.filter(account => !account.banned && (account.streak?.lastDay || '') >= '2026-12-19').length;
    const event = state.extras.plus.comeback = {
        startedAt: now, endsAt: now + LENGTH, crateUntil: now + CRATE_LENGTH,
        crates: {}, gifts: {}, repaired: null,
        grid: { watts: 0, target: Math.max(2500, Math.min(40000, active * 250)), by: {}, today: { day: '', by: {} }, lit: [], claimed: {} }
    };
    holdStreaks(event);
    state.extrasDirty = true;
    return event;
}

// Everything that kept counting down while nobody could do anything about it.
async function repair(state, d, event, now) {
    const changed = new Set(), done = { loans: 0, pets: 0, games: 0, contracts: 0 };
    const bounties = state.extras.plus.bounties?.items;
    for (const account of state.accounts.values()) {
        const loan = account.loan;
        if (plainObject(loan) && loan.dueAt > OUTAGE_FROM - DAY && (loan.dueAt < now + 3 * DAY || loan.defaulted)) {
            // Anyone the debt collectors already went after gets let off: no bounty, no jail.
            if (loan.defaulted) {
                const poster = Array.isArray(bounties) ? bounties.find(item => item.status === 'open' && item.bank && item.target === userId(account)) : null;
                if (poster) poster.status = 'cancelled';
                if (/loan/i.test(account.jailReason || '')) Object.assign(account, { jailedUntil: 0, jailReason: '', jailbreakTried: false });
            }
            loan.defaulted = false;
            delete loan.defaultedAt;
            loan.dueAt = now + 3 * DAY;
            changed.add(userId(account)); done.loans++;
        }
        const pet = account.dock?.pet;
        if (plainObject(pet)) { pet.full = 100; pet.fedAt = now; changed.add(userId(account)); done.pets++; }
    }
    for (const game of state.extras.plus.tables?.games || []) {
        if (game.status === 'on' && game.movedAt < now) { game.movedAt = now; done.games++; }
        else if (game.status === 'invite' && game.createdAt < now) game.createdAt = now;
    }
    // Contracts get back the days they lost.
    for (const item of state.extras.plus.contracts?.items || []) {
        if (!['open', 'claimed', 'submitted'].includes(item.status)) continue;
        const lost = now - Math.max(OUTAGE_FROM, Date.parse(item.createdAt) || 0);
        if (lost <= 0) continue;
        item.createdAt = new Date(Date.parse(item.createdAt) + lost).toISOString();
        if (item.submittedAt) item.submittedAt = new Date(now).toISOString();
        done.contracts++;
    }
    event.repaired = { at: now, ...done };
    try {
        await d.saveExtras(state);
        if (changed.size) await d.saveAccountsNow([...changed]);
    } catch (error) {
        event.repaired = null;
        throw error;
    }
    state.usersCache = null;
}

async function tick(state, d, now = Date.now()) {
    const event = begin(state, now);
    if (!event || event.repaired || !running(event, now)) return;
    await repair(state, d, event, now);
    if (d.getChannel(state, 'general')) {
        await d.postChannelMessage(state, 'general', 'System',
            '🔌 **Orbit is back online!** Sorry it was gone for so long. Everyone who was here before has a comeback crate waiting, plus a gift every day. Open **Back Online** in the sidebar.', 'system').catch(() => {});
    }
    d.liveSend(state, null, 'comeback', { kind: 'started' });
}

// ============================================================================
// Rewards
// ============================================================================
const STYLE_KEYS = Object.keys(style.CATALOG).filter(key => style.CATALOG[key].price > 0 && style.CATALOG[key].price <= STYLE_LIMIT && style.CATALOG[key].kind !== 'taunt');

// Hands over a reward and says what it was. undo() puts the eddies back if saving fails.
function give(state, account, reward) {
    const got = [];
    let eddies = reward.eddies || 0;
    if (reward.style) {
        const left = STYLE_KEYS.filter(key => !style.has(state, account, key));
        if (left.length) {
            const key = left[Math.floor(Math.random() * left.length)];
            style.grant(state, account, key);
            got.push({ kind: 'style', key, name: style.CATALOG[key].name, type: style.CATALOG[key].kind });
        } else eddies += STYLE_CASH;
    }
    if (reward.key) {
        style.grant(state, account, reward.key);
        const entry = style.CATALOG[reward.key];
        got.push({ kind: 'style', key: reward.key, name: entry.name, type: entry.kind, only: true });
    }
    if (eddies) { cyber.grantEddies(account, eddies); got.unshift({ kind: 'eddies', amount: eddies }); }
    return got;
}

// Runs a change to the shared event and this member, and undoes both if it can't be saved.
async function commit(ctx, change) {
    const { state, account, deps: d } = ctx;
    const plus = state.extras.plus, id = userId(account);
    const before = { event: structuredClone(plus.comeback), styles: structuredClone(plus.ballStyles?.[id]), eddies: account.eddies, owned: account.owned && [...account.owned], balls: account.devBalls && [...account.devBalls] };
    try {
        const result = change(plus.comeback);
        await d.saveExtras(state);
        await d.saveAccountsNow([id]);
        state.usersCache = null;
        return result;
    } catch (error) {
        // Only this member's part goes back, so nobody else's watts or claims are lost with it.
        const event = plus.comeback;
        for (const part of ['crates', 'gifts']) { if (before.event[part][id] === undefined) delete event[part][id]; else event[part][id] = before.event[part][id]; }
        if (before.event.grid.claimed[id] === undefined) delete event.grid.claimed[id]; else event.grid.claimed[id] = before.event.grid.claimed[id];
        if (plus.ballStyles) { if (before.styles === undefined) delete plus.ballStyles[id]; else plus.ballStyles[id] = before.styles; }
        if (before.eddies === undefined) delete account.eddies; else account.eddies = before.eddies;
        if (before.owned) account.owned = before.owned;
        if (before.balls) account.devBalls = before.balls; else delete account.devBalls;
        throw error;
    }
}

// ============================================================================
// The grid
// ============================================================================
// Called for anything that keeps the site busy. Never throws: it runs in the middle of other features.
function power(state, who, source, now = Date.now()) {
    try {
        const event = stored(state);
        const base = WATTS[source];
        if (!base || !running(event, now)) return 0;
        const account = typeof who === 'string' ? state.accounts.get(who.toLowerCase()) : who;
        if (!account || account.banned) return 0;
        const grid = event.grid, id = userId(account);
        if (grid.watts >= grid.target) { light(state, grid); if (source === 'chat') return 0; }
        const memory = state.comebackMemory ||= { chat: new Map(), timer: null };
        if (source === 'chat') {
            // One message a minute counts, so flooding the chat does nothing.
            if (now - (memory.chat.get(id) || 0) < 60000) return 0;
            memory.chat.set(id, now);
        }
        const today = features.dayKey(now, 'UTC');
        if (grid.today.day !== today) grid.today = { day: today, by: {} };
        const amount = Math.min(base, DAILY_WATTS - (grid.today.by[id] || 0));
        if (amount <= 0) return 0;
        grid.today.by[id] = (grid.today.by[id] || 0) + amount;
        grid.by[id] = (grid.by[id] || 0) + amount;
        grid.watts = Math.min(grid.target, grid.watts + amount);
        state.extrasDirty = true;
        light(state, grid);
        if (!memory.timer) {
            memory.timer = setTimeout(() => { memory.timer = null; state.funDeps?.liveSend?.(state, null, 'comeback', { kind: 'grid', watts: grid.watts, target: grid.target, lit: grid.lit }); }, 2500);
            memory.timer.unref?.();
        }
        return amount;
    } catch (error) {
        console.error(`Grid power failed: ${error.message}`);
        return 0;
    }
}
function light(state, grid) {
    for (const district of DISTRICTS) {
        if (grid.lit.includes(district.id) || grid.watts < grid.target * district.at) continue;
        grid.lit.push(district.id);
        state.extrasDirty = true;
        const d = state.funDeps;
        if (!d) continue;
        const last = district.at === 1;
        d.liveSend?.(state, null, 'comeback', { kind: 'lit', id: district.id, name: district.name, watts: grid.watts, target: grid.target, lit: [...grid.lit] });
        d.postChannelMessage?.(state, 'general', 'System', last
            ? '🌃 **The whole city is lit!** Everyone who helped can collect the last reward in **Back Online**.'
            : `💡 **${district.name}** just came back on. Everyone who helped can collect a reward in **Back Online**.`, 'system')?.catch?.(() => {});
    }
}

// ============================================================================
// Routes
// ============================================================================
const canOpenCrate = (event, account, now) => now < event.crateUntil && made(account) < event.startedAt && !event.crates[userId(account)];
function giftState(event, account, now) {
    const mine = event.gifts[userId(account)] || { count: 0, day: '' };
    const today = features.dayKey(now, account.timezone || 'UTC');
    return { count: mine.count, today, ready: running(event, now) && mine.count < GIFTS.length && mine.day !== today };
}
const describe = reward => ({
    eddies: reward.eddies || 0, style: Boolean(reward.style),
    only: reward.key ? { key: reward.key, name: style.CATALOG[reward.key].name, type: style.CATALOG[reward.key].kind } : null
});
function view(state, account, now = Date.now()) {
    const event = stored(state);
    if (!event) return { active: false };
    const id = userId(account), grid = event.grid, gift = giftState(event, account, now);
    const claimed = grid.claimed[id] || [], mine = grid.by[id] || 0;
    const ball = arena.BALLS[BALL];
    return {
        active: true,
        running: running(event, now),
        startedAt: event.startedAt, endsAt: event.endsAt, from: OUTAGE_FROM,
        crate: {
            ready: canOpenCrate(event, account, now), opened: Boolean(event.crates[id]), until: event.crateUntil,
            // Someone who joined after we came back didn't miss anything.
            late: made(account) >= event.startedAt
        },
        gifts: { count: gift.count, ready: gift.ready, list: GIFTS.map(describe) },
        grid: {
            watts: grid.watts, target: grid.target, mine, min: MIN_WATTS,
            today: grid.today.day === features.dayKey(now, 'UTC') ? grid.today.by[id] || 0 : 0, daily: DAILY_WATTS,
            people: Object.keys(grid.by).length,
            top: Object.entries(grid.by).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([who, watts]) => ({ username: state.accounts.get(who)?.username || who, watts })),
            districts: DISTRICTS.map(item => ({
                id: item.id, name: item.name, at: item.at, lit: grid.lit.includes(item.id), claimed: claimed.includes(item.id),
                ready: grid.lit.includes(item.id) && !claimed.includes(item.id) && mine >= MIN_WATTS, reward: describe(item)
            }))
        },
        ball: { id: BALL, name: ball.name, icon: ball.icon, color: ball.color, blurb: ball.blurb },
        repaired: event.repaired ? { loans: event.repaired.loans, pets: event.repaired.pets, games: event.repaired.games } : null,
        eddies: cyber.eddies(account),
        manage: account.role === 'developer'
    };
}

const ROUTES = {
    'GET ': async ({ state, account }) => view(state, account),
    'POST crate': async ctx => {
        const { state, account } = ctx, now = Date.now(), id = userId(account), event = stored(state);
        if (event.crates[id]) throw httpError(409, 'You already opened your crate.');
        if (made(account) >= event.startedAt) throw httpError(403, 'The crate is for people who were here before the outage.');
        if (now >= event.crateUntil) throw httpError(409, 'The crates are gone. They were only around for a while.');
        const rewards = await commit(ctx, current => {
            current.crates[id] = now;
            account.devBalls = [...new Set([...(account.devBalls || []), BALL])];
            account.owned = [...new Set([...(account.owned || []), BADGE])];
            const got = give(state, account, { eddies: CRATE_EDDIES, key: 'trail:static' });
            const ball = arena.BALLS[BALL];
            return [got[0], { kind: 'ball', id: BALL, name: ball.name, icon: ball.icon, color: ball.color, blurb: ball.blurb, only: true }, got[1], { kind: 'badge', id: BADGE, name: 'Survivor badge', only: true }];
        });
        power(state, account, 'crate');
        return { rewards, ...view(state, account) };
    },
    'POST gift': async ctx => {
        const { state, account } = ctx, event = stored(state), gift = giftState(event, account, Date.now());
        if (!running(event)) throw httpError(409, 'The daily gifts are over.');
        if (gift.count >= GIFTS.length) throw httpError(409, 'You’ve opened all seven gifts.');
        if (!gift.ready) throw httpError(409, 'You already opened today’s gift. Come back tomorrow.');
        const rewards = await commit(ctx, current => {
            current.gifts[userId(account)] = { count: gift.count + 1, day: gift.today };
            return give(state, account, GIFTS[gift.count]);
        });
        power(state, account, 'gift');
        return { rewards, ...view(state, account) };
    },
    'POST district': async ctx => {
        const { state, account, body } = ctx, event = stored(state), id = userId(account);
        const district = DISTRICTS.find(item => item.id === body.id);
        if (!district || !event.grid.lit.includes(district.id)) throw httpError(409, 'That part of the city is still dark.');
        if ((event.grid.claimed[id] || []).includes(district.id)) throw httpError(409, 'You already collected that one.');
        if ((event.grid.by[id] || 0) < MIN_WATTS) throw httpError(403, `Add at least ${MIN_WATTS} watts first. Chatting, fights, races and trips all count.`);
        const rewards = await commit(ctx, current => {
            current.grid.claimed[id] = [...(current.grid.claimed[id] || []), district.id];
            return give(state, account, district);
        });
        return { rewards, ...view(state, account) };
    },
    // Developer only: a bit longer, or wrap it up.
    'POST manage': async ({ state, account, deps: d, body }) => {
        if (account.role !== 'developer') throw httpError(403, 'Only the developer can change the event.');
        const event = stored(state), before = event.endsAt, now = Date.now();
        if (body.action === 'extend') event.endsAt = Math.max(now, event.endsAt) + DAY;
        else if (body.action === 'end') event.endsAt = Math.min(now, event.endsAt);
        else throw httpError(400, 'Pick what to change.');
        try { await d.saveExtras(state); } catch (error) { event.endsAt = before; throw error; }
        holdStreaks(event);
        d.recordAudit?.(state, { actor: account.username, action: `comeback.${body.action}`, target: 'Back Online' });
        d.liveSend(state, null, 'comeback', { kind: 'changed' });
        return view(state, account);
    }
};

async function handle(ctx) {
    const { pathname, request, response, state, account, deps: d } = ctx;
    const match = /^\/api\/comeback(?:\/([a-z]+))?$/.exec(pathname);
    if (!match) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    const route = ROUTES[`${request.method} ${match[1] || ''}`];
    if (!route) { d.sendJson(response, 404, { error: 'Not found.' }); return true; }
    try {
        if (request.method === 'POST' && !stored(state)) throw httpError(409, 'Nothing is going on right now.');
        const body = request.method === 'POST' ? await d.readJson(request) : {};
        d.sendJson(response, 200, await route({ ...ctx, body }));
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

// For the small badge in the sidebar: is there anything to open right now?
function waiting(state, account, now = Date.now()) {
    const event = stored(state);
    if (!event) return null;
    const mine = event.grid.by[userId(account)] || 0, claimed = event.grid.claimed[userId(account)] || [];
    return { crate: canOpenCrate(event, account, now), gift: giftState(event, account, now).ready, grid: mine >= MIN_WATTS ? event.grid.lit.filter(id => !claimed.includes(id)).length : 0, running: running(event, now) };
}

module.exports = { handle, tick, begin, power, view, waiting, OUTAGE_FROM, GIFTS, DISTRICTS, WATTS, DAILY_WATTS, MIN_WATTS, CRATE_EDDIES, BALL, BADGE };
