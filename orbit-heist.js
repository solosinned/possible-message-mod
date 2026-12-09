'use strict';

// ---- Heists ------------------------------------------------------------------------------
// The Vault slowly fills with XP. Someone plans a heist, a crew of 2 to 5 joins (each pays
// an entry fee), and the heist plays out stage by stage in chat. If it works, the crew splits
// the Vault. If it fails, their fees go into the Vault and the crew is jailed for an hour.

const crypto = require('node:crypto');
const features = require('./features.js');

const ENTRY_FEE = 100;
const MIN_CREW = 2;
const MAX_CREW = 5;
const LOBBY_MS = 60 * 1000;
const STAGE_MS = 3000;
const COOLDOWN_MS = 20 * 60 * 1000;
const JAIL_MS = 60 * 60 * 1000;
const VAULT_START = 1000;
const VAULT_RESET = 500;
const VAULT_GROWTH_PER_HOUR = 40;
const VAULT_MAX = 20000;
const ROLES = ['Mastermind', 'Hacker', 'Muscle', 'Driver', 'Lookout'];

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function successChance(crewSize) {
    return Math.min(80, 25 + 12 * crewSize);
}

function heistStore(state, now = Date.now()) {
    const plus = state.extras.plus;
    if (!plainObject(plus.heist)) plus.heist = {};
    const store = plus.heist;
    if (!Number.isFinite(store.vault)) store.vault = VAULT_START;
    if (!Number.isFinite(store.grewAt)) store.grewAt = now;
    if (!Number.isFinite(store.cooldownUntil)) store.cooldownUntil = 0;
    if (!Array.isArray(store.history)) store.history = [];
    // The Vault fills up a little every hour.
    const hours = Math.floor((now - store.grewAt) / 3600000);
    if (hours > 0) {
        store.vault = Math.min(VAULT_MAX, store.vault + hours * VAULT_GROWTH_PER_HOUR);
        store.grewAt += hours * 3600000;
    }
    return store;
}

function jailedUntil(account) {
    const until = Number(account.jailedUntil) || 0;
    return until > Date.now() ? until : 0;
}

function lobbyView(state) {
    const lobby = state.heistLobby;
    if (!lobby) return null;
    return {
        id: lobby.id,
        host: state.accounts.get(lobby.host)?.username || lobby.host,
        crew: lobby.crew.map(member => ({ username: state.accounts.get(member.id)?.username || member.id, role: member.role })),
        closesAt: lobby.closesAt,
        running: Boolean(lobby.running),
        chance: successChance(lobby.crew.length)
    };
}

function view(state, account) {
    const store = heistStore(state);
    return {
        vault: store.vault,
        fee: ENTRY_FEE,
        minCrew: MIN_CREW,
        maxCrew: MAX_CREW,
        cooldownUntil: store.cooldownUntil > Date.now() ? store.cooldownUntil : 0,
        jailedUntil: jailedUntil(account),
        lobby: lobbyView(state),
        history: store.history.slice(-8).reverse()
    };
}

async function chargeFee(state, d, account) {
    if (d.hasUnlimitedXp(account)) return 0;
    if (d.spendableXp(account) < ENTRY_FEE) throw httpError(400, `You need ${ENTRY_FEE} XP to join a heist.`);
    account.spentXp = (Number(account.spentXp) || 0) + ENTRY_FEE;
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        account.spentXp -= ENTRY_FEE;
        throw error;
    }
    state.usersCache = null;
    return ENTRY_FEE;
}

function checkCanJoin(state, account) {
    const until = jailedUntil(account);
    if (until) throw httpError(403, `You’re in jail for ${Math.ceil((until - Date.now()) / 60000)} more minutes.`);
    const store = heistStore(state);
    if (store.cooldownUntil > Date.now()) throw httpError(409, `The Vault is on lockdown for ${Math.ceil((store.cooldownUntil - Date.now()) / 60000)} more minutes.`);
}

function post(state, channel, text, fields) {
    if (!channel) return;
    state.funDeps.postChannelMessage(state, channel, 'System', text, 'system', fields).catch(() => {});
}

function stagesFor(lobby, state, success, failAt) {
    const name = role => {
        const member = lobby.crew.find(entry => entry.role === role) || lobby.crew[0];
        return state.accounts.get(member.id)?.username || member.id;
    };
    const steps = [
        { ok: `🕶️ The crew slips into the Vault building. **${name('Lookout')}** keeps watch.`, fail: '' },
        { ok: `💻 **${name('Hacker')}** cracks the keypad.`, fail: `🚨 **${name('Hacker')}** types the wrong code. The alarm goes off!` },
        { ok: `💪 **${name('Muscle')}** forces the vault door open.`, fail: `🚨 **${name('Muscle')}** can’t budge the door, and the guards show up!` },
        { ok: `🚗 **${name('Driver')}** floors it out of there with the loot!`, fail: `🚨 The getaway car stalls. **${name('Driver')}** and the crew get caught!` }
    ];
    const stages = [];
    for (const [index, step] of steps.entries()) {
        if (!success && index === failAt) {
            stages.push({ text: step.fail, ok: false });
            break;
        }
        stages.push({ text: step.ok, ok: true });
    }
    return stages;
}

async function runHeist(state) {
    const lobby = state.heistLobby;
    if (!lobby || lobby.running) return;
    lobby.running = true;
    clearTimeout(lobby.timer);
    const d = state.funDeps;
    const store = heistStore(state);
    const crew = lobby.crew.map(member => ({ ...member, account: state.accounts.get(member.id) })).filter(member => member.account);
    if (crew.length < MIN_CREW) {
        for (const member of crew) {
            if (member.paid) member.account.spentXp = Math.max(0, (Number(member.account.spentXp) || 0) - member.paid);
        }
        await d.saveAccountsNow(crew.map(member => member.id)).catch(() => {});
        state.usersCache = null;
        state.heistLobby = null;
        post(state, lobby.channel, '💤 Not enough crew showed up. The heist is called off and the entry fee is refunded.');
        d.liveSend(state, null, 'heistLobby', { lobby: null });
        return;
    }
    const chance = successChance(crew.length);
    const success = crypto.randomInt(100) < chance;
    const failAt = success ? -1 : 1 + crypto.randomInt(3);
    const stages = stagesFor(lobby, state, success, failAt);
    const pot = store.vault;
    const fees = crew.reduce((sum, member) => sum + (member.paid || 0), 0);
    const share = success ? Math.floor(pot / crew.length) : 0;
    const now = Date.now();
    const jail = success ? 0 : now + stages.length * STAGE_MS + JAIL_MS;
    for (const member of crew) {
        if (success) features.addXp(member.account, share);
        else member.account.jailedUntil = jail;
    }
    store.vault = success ? VAULT_RESET : Math.min(VAULT_MAX, pot + fees);
    store.cooldownUntil = now + stages.length * STAGE_MS + COOLDOWN_MS;
    store.history = [...store.history, {
        at: new Date(now).toISOString(),
        crew: crew.map(member => member.account.username),
        success,
        pot,
        share
    }].slice(-20);
    await d.saveAccountsNow(crew.map(member => member.id)).catch(error => console.error(`Could not save heist crew: ${error.message}`));
    await d.saveExtras(state).catch(error => console.error(`Could not save heist: ${error.message}`));
    state.usersCache = null;
    d.recordAudit?.(state, { actor: crew[0].account.username, action: 'heist.run', target: 'Vault', details: `${crew.map(member => member.account.username).join(', ')}: ${success ? `took ${pot} XP` : 'caught'}` });

    const run = { id: lobby.id, crew: crew.map(member => ({ username: member.account.username, role: member.role })), stages, success, pot, share, jailedUntil: jail, stageMs: STAGE_MS };
    d.liveSend(state, crew.map(member => member.id), 'heistRun', run);
    d.liveSend(state, null, 'heistLobby', { lobby: null });
    state.heistLobby = null;
    const names = crew.map(member => `**${member.account.username}**`).join(', ');
    post(state, lobby.channel, `💰 The heist is on! ${names} head for the Vault (${pot.toLocaleString()} XP inside).`);
    stages.forEach((stage, index) => {
        const timer = setTimeout(() => post(state, lobby.channel, stage.text), (index + 1) * STAGE_MS);
        timer.unref?.();
    });
    const ending = setTimeout(() => post(state, lobby.channel, success
        ? `🎉 The heist worked! ${names} split **${pot.toLocaleString()} XP** (${share.toLocaleString()} each).`
        : `🚔 Busted! ${names} are in jail for an hour, and their entry fees went into the Vault.`
    ), (stages.length + 1) * STAGE_MS);
    ending.unref?.();
}

async function planRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t plan heists while muted.');
    if (state.heistLobby) throw httpError(409, 'A heist is already being planned. Join it instead.');
    checkCanJoin(state, account);
    const body = await d.readJson(request);
    const channel = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, userId(account))
        ? body.channel : '';
    const paid = await chargeFee(state, d, account);
    const lobby = {
        id: crypto.randomBytes(6).toString('hex'),
        host: userId(account),
        crew: [{ id: userId(account), role: ROLES[0], paid }],
        channel,
        closesAt: Date.now() + LOBBY_MS
    };
    lobby.timer = setTimeout(() => runHeist(state).catch(error => console.error(`Heist failed: ${error.message}`)), LOBBY_MS);
    lobby.timer.unref?.();
    state.heistLobby = lobby;
    const store = heistStore(state);
    post(state, channel, `💰 **${account.username}** is planning a heist on the Vault (**${store.vault.toLocaleString()} XP** inside)! It costs ${ENTRY_FEE} XP to join, and the crew leaves in 60 seconds.`, { heistId: lobby.id });
    d.liveSend(state, null, 'heistLobby', { lobby: lobbyView(state) });
    d.sendJson(ctx.response, 200, view(state, account));
    return true;
}

async function joinRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const lobby = state.heistLobby;
    if (!lobby || lobby.running) throw httpError(404, 'No heist is being planned right now.');
    if (lobby.crew.some(member => member.id === userId(account))) throw httpError(409, 'You’re already in the crew.');
    if (lobby.crew.length >= MAX_CREW) throw httpError(409, 'The crew is full.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t join heists while muted.');
    checkCanJoin(state, account);
    const paid = await chargeFee(state, d, account);
    if (state.heistLobby !== lobby || lobby.running) {
        account.spentXp = Math.max(0, (Number(account.spentXp) || 0) - paid);
        await d.saveAccountsNow([userId(account)]).catch(() => {});
        throw httpError(409, 'The crew already left.');
    }
    lobby.crew.push({ id: userId(account), role: ROLES[lobby.crew.length], paid });
    d.liveSend(state, null, 'heistLobby', { lobby: lobbyView(state) });
    if (lobby.crew.length >= MAX_CREW) await runHeist(state);
    d.sendJson(ctx.response, 200, view(state, account));
    return true;
}

async function goRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const lobby = state.heistLobby;
    if (!lobby || lobby.running) throw httpError(404, 'No heist is being planned right now.');
    if (lobby.host !== userId(account)) throw httpError(403, 'Only the Mastermind can start early.');
    if (lobby.crew.length < MIN_CREW) throw httpError(409, `You need at least ${MIN_CREW} people.`);
    await runHeist(state);
    d.sendJson(ctx.response, 200, view(state, account));
    return true;
}

async function overviewRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    d.sendJson(ctx.response, 200, view(state, account));
    return true;
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/heist')) return false;
    const routes = [
        [/^\/api\/heist$/, overviewRoute],
        [/^\/api\/heist\/plan$/, planRoute],
        [/^\/api\/heist\/join$/, joinRoute],
        [/^\/api\/heist\/go$/, goRoute]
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
    ENTRY_FEE,
    MIN_CREW,
    MAX_CREW,
    successChance,
    heistStore,
    runHeist,
    handle
};
