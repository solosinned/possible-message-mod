'use strict';

// ---- Crime: the Orbit Bank, prison and the black market -------------------------------------
// The bank lends XP with interest. Miss the due date and the debt collectors put a bounty on
// you and lock you up. Prisoners can only talk in #jail until a friend pays their bail, they
// break out, or their time runs out. Every so often a black market opens for ten minutes and
// sells things the normal shop never will.

const arena = require('./orbit-arena.js');
const powers = require('./orbit-powers.js');

const JAIL_CHANNEL_ID = 'jail';

const LOAN_MIN = 100;
const LOAN_MAX = 5000;
const LOAN_FLOOR = 200;
const LOAN_INTEREST = 0.2;
const LOAN_TERM_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_JAIL_MS = 2 * 60 * 60 * 1000;

const BAIL_PER_MINUTE = 5;
const BAIL_MIN = 50;
const JAILBREAK_BASE = 0.15;
const JAILBREAK_PER_HIT = 0.2;
const JAILBREAK_FAIL_MS = 20 * 60 * 1000;
const ESCAPE_BOUNTY = 250;
const MAX_JAIL_MINUTES = 24 * 60;

const MARKET_OPEN_MS = 10 * 60 * 1000;
const MARKET_GAP_MIN_MS = 90 * 60 * 1000;
const MARKET_GAP_MAX_MS = 4 * 60 * 60 * 1000;
const JAIL_KEY = { id: 'jail-key', name: 'Jail key', description: 'Walk out of jail instantly, once.', cost: 900, consumable: true };

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function findMember(state, name) {
    return state.accounts.get(String(name || '').trim().replace(/^@/, '').toLowerCase()) || null;
}

function marketItems(d) {
    return d.shopItems.filter(item => item.market);
}

// ---- Prison ------------------------------------------------------------------------------

function jailedUntil(account, now = Date.now()) {
    const until = Number(account?.jailedUntil) || 0;
    return until > now ? until : 0;
}

function bailCost(account, now = Date.now()) {
    const until = jailedUntil(account, now);
    if (!until) return 0;
    return Math.max(BAIL_MIN, Math.ceil((until - now) / 60000) * BAIL_PER_MINUTE);
}

// Developers are never locked up: they run the place.
function canBeJailed(account) {
    return Boolean(account) && !account.banned && account.role !== 'developer';
}

function jail(state, account, ms, reason, d, now = Date.now()) {
    if (!canBeJailed(account)) return false;
    account.jailedUntil = Math.max(jailedUntil(account, now), now) + ms;
    account.jailReason = String(reason || '').slice(0, 120);
    account.jailbreakTried = false;
    d.liveSend(state, [userId(account)], 'jailed', { until: account.jailedUntil, reason: account.jailReason });
    return true;
}

function release(state, account, d, why) {
    account.jailedUntil = 0;
    account.jailReason = '';
    account.jailbreakTried = false;
    d.liveSend(state, [userId(account)], 'released', { why });
}

// Prisoners can only post in #jail (and a courtroom they've been called to).
function blocksChannel(account, channelId, now = Date.now()) {
    if (!jailedUntil(account, now) || channelId === JAIL_CHANNEL_ID) return null;
    const minutes = Math.ceil((account.jailedUntil - now) / 60000);
    return `🚔 You’re in jail for ${minutes} more minute${minutes === 1 ? '' : 's'}. You can only talk in #jail until a friend pays your bail or you break out.`;
}

function prisoners(state, now = Date.now()) {
    return [...state.accounts.values()]
        .filter(account => jailedUntil(account, now))
        .sort((a, b) => a.jailedUntil - b.jailedUntil)
        .slice(0, 50)
        .map(account => ({
            username: account.username,
            until: account.jailedUntil,
            reason: account.jailReason || '',
            bail: bailCost(account, now),
            triedJailbreak: Boolean(account.jailbreakTried)
        }));
}

function post(state, channelId, text) {
    state.funDeps.postChannelMessage(state, channelId, 'System', text, 'system', {}).catch(() => {});
}

// ---- Bank --------------------------------------------------------------------------------

function loanLimit(account) {
    return Math.max(LOAN_FLOOR, Math.min(LOAN_MAX, Math.floor((Number(account.xp) || 0) * 0.5)));
}

function loanView(account) {
    const loan = plainObject(account.loan) ? account.loan : null;
    return loan ? { principal: loan.principal, owed: loan.owed, takenAt: loan.takenAt, dueAt: loan.dueAt, defaulted: Boolean(loan.defaulted) } : null;
}

function bankBounty(state, account, amount) {
    arena.openBounty(state, userId(account));
    const store = state.extras.plus.bounties;
    let item = store.items.find(entry => entry.status === 'open' && entry.target === userId(account));
    if (item) {
        item.amount = Math.min(100000, item.amount + amount);
        item.reason = 'Owes the Orbit Bank';
    } else {
        item = { id: store.nextId++, target: userId(account), amount, reason: 'Owes the Orbit Bank', by: 'Orbit Bank', at: new Date().toISOString(), status: 'open', escapes: 0, bank: true };
        store.items.push(item);
        store.items = store.items.slice(-200);
    }
    return item;
}

function bountyPoster(state, item, d) {
    const target = state.accounts.get(item.target);
    return { id: item.id, username: target?.username || item.target, avatar: target ? d.mediaUrl(target, 'avatar') : null, amount: item.amount, reason: item.reason || '', by: item.by, at: item.at, escapes: item.escapes || 0, status: item.status };
}

// Overdue loans go to the debt collectors: a bounty for what's owed and two hours in jail.
async function collectDebts(state, d, now = Date.now()) {
    const defaulted = [];
    for (const account of state.accounts.values()) {
        const loan = account.loan;
        if (!plainObject(loan) || loan.defaulted || !(loan.dueAt <= now)) continue;
        loan.defaulted = true;
        loan.defaultedAt = now;
        defaulted.push(account);
    }
    if (!defaulted.length) return 0;
    const posters = [];
    for (const account of defaulted) {
        posters.push(bankBounty(state, account, account.loan.owed));
        jail(state, account, DEFAULT_JAIL_MS, 'Didn’t pay back a loan', d, now);
    }
    await d.saveAccountsNow(defaulted.map(userId));
    await d.saveExtras(state);
    state.usersCache = null;
    for (const [index, account] of defaulted.entries()) {
        d.liveSend(state, null, 'wanted', bountyPoster(state, posters[index], d));
        post(state, 'general', `🏦 The debt collectors are after **${account.username}**. They owe the Orbit Bank **${account.loan.owed.toLocaleString()} XP** and are in jail for 2 hours. Beat them in a fight to claim the bounty!`);
        d.recordAudit?.(state, { actor: 'Orbit Bank', action: 'bank.default', target: account.username, details: `${account.loan.owed} XP owed` });
    }
    return defaulted.length;
}

// ---- Black market ------------------------------------------------------------------------

function marketStore(state, now = Date.now()) {
    const plus = state.extras.plus;
    if (!plainObject(plus.blackMarket)) plus.blackMarket = {};
    const store = plus.blackMarket;
    if (!Number.isFinite(store.openUntil)) store.openUntil = 0;
    if (!Number.isFinite(store.nextAt)) store.nextAt = now + randomGap();
    if (!plainObject(store.stock)) store.stock = {};
    return store;
}

function randomGap() {
    return MARKET_GAP_MIN_MS + Math.floor(Math.random() * (MARKET_GAP_MAX_MS - MARKET_GAP_MIN_MS));
}

function marketOpen(state, now = Date.now()) {
    return marketStore(state, now).openUntil > now;
}

function openMarket(state, d, now = Date.now()) {
    const store = marketStore(state, now);
    const pool = [...marketItems(d)];
    for (let index = pool.length - 1; index > 0; index--) {
        const swap = Math.floor(Math.random() * (index + 1));
        [pool[index], pool[swap]] = [pool[swap], pool[index]];
    }
    store.stock = { [JAIL_KEY.id]: 5 };
    for (const item of pool.slice(0, 4)) store.stock[item.id] = 1 + Math.floor(Math.random() * 3);
    store.openUntil = now + MARKET_OPEN_MS;
    store.nextAt = store.openUntil + randomGap();
    d.liveSend(state, null, 'blackMarket', { openUntil: store.openUntil });
}

function marketView(state, account, d, now = Date.now()) {
    const store = marketStore(state, now);
    const open = store.openUntil > now;
    const items = !open ? [] : Object.entries(store.stock).map(([id, left]) => {
        const item = id === JAIL_KEY.id ? JAIL_KEY : marketItems(d).find(entry => entry.id === id);
        if (!item) return null;
        return { id, name: item.name, description: item.description, cost: item.cost, slot: item.slot || null, left, owned: !item.consumable && (account.owned || []).includes(id), consumable: Boolean(item.consumable) };
    }).filter(Boolean);
    return { open, openUntil: open ? store.openUntil : 0, items, jailKeys: Number(account.jailKeys) || 0 };
}

async function tick(state, now = Date.now()) {
    const d = state.arenaDeps;
    if (!d || !state.extras?.plus) return;
    const store = marketStore(state, now);
    let changed = false;
    if (store.openUntil <= now && store.nextAt <= now) {
        openMarket(state, d, now);
        changed = true;
    }
    if (changed) await d.saveExtras(state).catch(() => {});
    await collectDebts(state, d, now).catch(error => console.error(`Debt collection failed: ${error.message}`));
}

// ---- Routes ------------------------------------------------------------------------------

function overview(state, account, d) {
    return {
        loan: loanView(account),
        loanLimit: loanLimit(account),
        interest: LOAN_INTEREST,
        termDays: LOAN_TERM_MS / 86400000,
        balance: d.spendableXp(account),
        unlimited: d.hasUnlimitedXp(account),
        jailedUntil: jailedUntil(account),
        jailReason: jailedUntil(account) ? account.jailReason || '' : '',
        jailbreakTried: Boolean(account.jailbreakTried) && !powers.on(account, 'jail'),
        bail: bailCost(account),
        prisoners: prisoners(state),
        market: marketView(state, account, d)
    };
}

async function spend(state, d, account, amount) {
    if (d.hasUnlimitedXp(account)) return;
    if (d.spendableXp(account) < amount) throw httpError(400, `You need ${(amount - d.spendableXp(account)).toLocaleString()} more XP for that.`);
    account.spentXp = (Number(account.spentXp) || 0) + amount;
}

async function saveAccounts(state, d, accounts, rollback) {
    try {
        await d.saveAccountsNow(accounts.map(userId));
    } catch (error) {
        rollback();
        throw error;
    }
    state.usersCache = null;
}

async function borrowRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (d.hasUnlimitedXp(account)) throw httpError(400, 'You already have unlimited XP. The bank has nothing to lend you.');
    if (plainObject(account.loan)) throw httpError(409, 'Pay back your current loan before taking another.');
    const body = await d.readJson(request);
    const amount = Math.floor(Number(body.amount));
    const limit = loanLimit(account);
    if (!Number.isFinite(amount) || amount < LOAN_MIN || amount > limit) throw httpError(400, `You can borrow ${LOAN_MIN}–${limit.toLocaleString()} XP.`);
    const before = { spentXp: account.spentXp, loan: account.loan };
    const now = Date.now();
    account.loan = { principal: amount, owed: Math.ceil(amount * (1 + LOAN_INTEREST)), takenAt: now, dueAt: now + LOAN_TERM_MS, defaulted: false };
    account.spentXp = (Number(account.spentXp) || 0) - amount;
    await saveAccounts(state, d, [account], () => Object.assign(account, before));
    d.recordAudit?.(state, { actor: account.username, action: 'bank.borrow', target: account.username, details: `${amount} XP` });
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function repayRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const loan = account.loan;
    if (!plainObject(loan)) throw httpError(400, 'You don’t have a loan.');
    const body = await d.readJson(request);
    const amount = body.amount === undefined || body.amount === 'all' ? loan.owed : Math.floor(Number(body.amount));
    if (!Number.isFinite(amount) || amount < 1) throw httpError(400, 'Choose how much to pay back.');
    const pay = Math.min(amount, loan.owed);
    const before = { spentXp: account.spentXp, loan: { ...loan } };
    await spend(state, d, account, pay);
    loan.owed -= pay;
    let clearedBounty = null;
    if (loan.owed <= 0) {
        account.loan = null;
        // Paid in full: the bank calls off its debt collectors.
        const store = state.extras.plus.bounties;
        clearedBounty = store?.items?.find(item => item.status === 'open' && item.target === userId(account) && item.bank) || null;
        if (clearedBounty) clearedBounty.status = 'cancelled';
    }
    await saveAccounts(state, d, [account], () => {
        account.spentXp = before.spentXp;
        account.loan = before.loan;
        if (clearedBounty) clearedBounty.status = 'open';
    });
    if (clearedBounty) await d.saveExtras(state).catch(() => {});
    d.recordAudit?.(state, { actor: account.username, action: 'bank.repay', target: account.username, details: `${pay} XP${account.loan ? '' : ' (paid off)'}` });
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function bailRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const target = findMember(state, body.username);
    if (!target) throw httpError(404, 'No member has that username.');
    if (!jailedUntil(target)) throw httpError(400, `${target.username} isn’t in jail.`);
    if (target === account) throw httpError(400, 'You can’t bail yourself out. Ask a friend, or try a jailbreak.');
    const cost = bailCost(target);
    const before = { payer: account.spentXp, until: target.jailedUntil, reason: target.jailReason, tried: target.jailbreakTried };
    await spend(state, d, account, cost);
    target.jailedUntil = 0;
    await saveAccounts(state, d, [account, target], () => {
        account.spentXp = before.payer;
        Object.assign(target, { jailedUntil: before.until, jailReason: before.reason, jailbreakTried: before.tried });
    });
    release(state, target, d, `${account.username} paid your bail`);
    post(state, JAIL_CHANNEL_ID, `🔓 **${account.username}** paid **${cost.toLocaleString()} XP** to bail out **${target.username}**.`);
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function jailbreakRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (!jailedUntil(account)) throw httpError(400, 'You’re not in jail.');
    const body = await d.readJson(request);
    const before = { until: account.jailedUntil, reason: account.jailReason, tried: account.jailbreakTried, keys: account.jailKeys };
    if (body.key) {
        if (!(Number(account.jailKeys) > 0)) throw httpError(400, 'You don’t have a jail key. The black market sometimes sells them.');
        account.jailKeys = Number(account.jailKeys) - 1;
        account.jailedUntil = 0;
        await saveAccounts(state, d, [account], () => Object.assign(account, { jailedUntil: before.until, jailKeys: before.keys }));
        release(state, account, d, 'You used a jail key');
        post(state, JAIL_CHANNEL_ID, `🗝️ **${account.username}** pulled out a jail key and walked right out.`);
        d.sendJson(ctx.response, 200, { ...overview(state, account, d), escaped: true, key: true });
        return true;
    }
    const sure = powers.on(account, 'jail');
    if (account.jailbreakTried && !sure) throw httpError(409, 'You already tried breaking out this time. The guards are watching you now.');
    const hits = Math.max(0, Math.min(3, Math.floor(Number(body.hits) || 0)));
    const chance = Math.min(0.75, JAILBREAK_BASE + hits * JAILBREAK_PER_HIT);
    const escaped = sure || Math.random() < chance;
    account.jailbreakTried = true;
    let poster = null;
    if (escaped) {
        account.jailedUntil = 0;
        // Escapees become wanted.
        arena.openBounty(state, userId(account));
        const store = state.extras.plus.bounties;
        let item = store.items.find(entry => entry.status === 'open' && entry.target === userId(account));
        if (item) item.amount += ESCAPE_BOUNTY;
        else {
            item = { id: store.nextId++, target: userId(account), amount: ESCAPE_BOUNTY, reason: 'Broke out of jail', by: 'Orbit Police', at: new Date().toISOString(), status: 'open', escapes: 0 };
            store.items.push(item);
            store.items = store.items.slice(-200);
        }
        poster = item;
    } else {
        account.jailedUntil += JAILBREAK_FAIL_MS;
    }
    await saveAccounts(state, d, [account], () => Object.assign(account, { jailedUntil: before.until, jailbreakTried: before.tried }));
    if (escaped) {
        await d.saveExtras(state).catch(() => {});
        release(state, account, d, 'You broke out');
        d.liveSend(state, null, 'wanted', bountyPoster(state, poster, d));
        post(state, JAIL_CHANNEL_ID, `🧨 **${account.username}** broke out of jail! The Orbit Police put a **${poster.amount.toLocaleString()} XP** bounty on them.`);
    } else {
        post(state, JAIL_CHANNEL_ID, `🚨 **${account.username}** got caught trying to break out. +20 minutes.`);
    }
    d.sendJson(ctx.response, 200, { ...overview(state, account, d), escaped, chance });
    return true;
}

async function jailRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can send people to jail.');
    const body = await d.readJson(request);
    const target = findMember(state, body.username);
    if (!target) throw httpError(404, 'No member has that username.');
    if (!canBeJailed(target)) throw httpError(400, 'Developers can’t be jailed.');
    const minutes = Math.floor(Number(body.minutes));
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_JAIL_MINUTES) throw httpError(400, `Jail time is 1–${MAX_JAIL_MINUTES} minutes.`);
    const reason = String(body.reason || '').trim().replace(/\s+/g, ' ').slice(0, 120) || 'Orders from the developer';
    const before = { until: target.jailedUntil, reason: target.jailReason, tried: target.jailbreakTried };
    target.jailedUntil = 0;
    jail(state, target, minutes * 60000, reason, d);
    await saveAccounts(state, d, [target], () => Object.assign(target, { jailedUntil: before.until, jailReason: before.reason, jailbreakTried: before.tried }));
    post(state, JAIL_CHANNEL_ID, `🚔 **${target.username}** was locked up for ${minutes} minute${minutes === 1 ? '' : 's'}: ${reason}`);
    d.recordAudit?.(state, { actor: account.username, action: 'jail', target: target.username, details: `${minutes} min: ${reason}` });
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function releaseRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can let people out early.');
    const body = await d.readJson(request);
    const target = findMember(state, body.username);
    if (!target || !jailedUntil(target)) throw httpError(400, 'They aren’t in jail.');
    const before = { until: target.jailedUntil, reason: target.jailReason };
    target.jailedUntil = 0;
    await saveAccounts(state, d, [target], () => Object.assign(target, before));
    release(state, target, d, `${account.username} let you out`);
    post(state, JAIL_CHANNEL_ID, `🔓 **${target.username}** was released early.`);
    d.recordAudit?.(state, { actor: account.username, action: 'jail.release', target: target.username });
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function marketOpenRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can open the black market.');
    openMarket(state, d);
    await d.saveExtras(state);
    d.recordAudit?.(state, { actor: account.username, action: 'market.open', target: 'black market' });
    d.sendJson(ctx.response, 200, overview(state, account, d));
    return true;
}

async function marketBuyRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const store = marketStore(state);
    if (!marketOpen(state)) throw httpError(409, 'The black market is closed. Watch for it to open again.');
    const body = await d.readJson(request);
    const id = String(body.item || '');
    const item = id === JAIL_KEY.id ? JAIL_KEY : marketItems(d).find(entry => entry.id === id);
    if (!item || !(store.stock[id] > 0)) throw httpError(404, 'That’s sold out.');
    account.owned = Array.isArray(account.owned) ? account.owned : [];
    if (!item.consumable && account.owned.includes(id)) throw httpError(409, 'You already own that.');
    const before = { spentXp: account.spentXp, owned: [...account.owned], equipped: { ...(account.equipped || {}) }, keys: account.jailKeys };
    await spend(state, d, account, item.cost);
    if (item.consumable) account.jailKeys = (Number(account.jailKeys) || 0) + 1;
    else {
        account.owned = [...account.owned, id];
        account.equipped = { ...(account.equipped || {}), [item.slot]: id };
    }
    store.stock[id] -= 1;
    await saveAccounts(state, d, [account], () => {
        Object.assign(account, { spentXp: before.spentXp, owned: before.owned, equipped: before.equipped, jailKeys: before.keys });
        store.stock[id] += 1;
    });
    await d.saveExtras(state).catch(() => {});
    d.recordAudit?.(state, { actor: account.username, action: 'market.buy', target: account.username, details: item.name });
    d.sendJson(ctx.response, 200, { ...overview(state, account, d), bought: item.name });
    return true;
}

async function overviewRoute(ctx) {
    if (ctx.request.method !== 'GET') return false;
    ctx.deps.sendJson(ctx.response, 200, overview(ctx.state, ctx.account, ctx.deps));
    return true;
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/crime')) return false;
    const routes = [
        [/^\/api\/crime$/, overviewRoute],
        [/^\/api\/crime\/borrow$/, borrowRoute],
        [/^\/api\/crime\/repay$/, repayRoute],
        [/^\/api\/crime\/bail$/, bailRoute],
        [/^\/api\/crime\/jailbreak$/, jailbreakRoute],
        [/^\/api\/crime\/jail$/, jailRoute],
        [/^\/api\/crime\/release$/, releaseRoute],
        [/^\/api\/crime\/market\/open$/, marketOpenRoute],
        [/^\/api\/crime\/market\/buy$/, marketBuyRoute]
    ];
    for (const [pattern, route] of routes) {
        if (!pattern.test(pathname)) continue;
        try {
            if (await route(ctx) !== false) return true;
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
    JAIL_CHANNEL_ID,
    LOAN_INTEREST,
    JAIL_KEY,
    jailedUntil,
    bailCost,
    blocksChannel,
    collectDebts,
    openMarket,
    tick,
    handle
};
