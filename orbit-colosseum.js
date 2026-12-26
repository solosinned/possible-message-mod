'use strict';

// The Colosseum, three things built on the ball arena:
//   Replay theater: save any fight, rewatch it in slow motion, share it in chat.
//   Tournaments: 4, 8 or 16 fighters, an auto-run bracket everyone can watch live, and an
//     eddies prize pool built from entry fees (plus an optional bonus).
//   Fusion lab: fuse two to five ordinary balls into a hybrid that keeps one ability from each.
// Fights are deterministic, so a replay or a tournament match only keeps its recipe (the
// sides and the seed) and plays out the exact same fight again when someone watches.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const fusions = require('./orbit-fusions.js');
const cyber = require('./orbit-cyber.js');
const features = require('./features.js');

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();
const cleanText = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ---- Replay theater ---------------------------------------------------------------------

const MAX_REPLAYS_EACH = 12;
const MAX_REPLAYS = 300;
const SHARE_COOLDOWN_MS = 20000;
const REPLAY_ID = /^[a-f0-9]{10}$/;

function replayStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.replays)) plus.replays = {};
    const store = plus.replays;
    if (!Array.isArray(store.items)) store.items = [];
    store.items = store.items.filter(item => plainObject(item) && REPLAY_ID.test(item.id) && plainObject(item.recipe) && plainObject(item.battle));
    return store;
}

// Everyone in a fight, in the order the fight records them.
// "Ada", or "Ada & Bo" for a pair in a 2v2.
const sideName = (summary, team) => (summary.duo ? summary.fighters.slice(team * 2, team * 2 + 2).map(player => player.username).join(' & ') : summary.players[team].username);
function battleBalls(summary) {
    return new Set([...(summary.fighters || []), ...(summary.squad || []), ...(summary.players || [])].map(player => player?.ball).filter(Boolean));
}

function replayView(state, item, d, viewer = null) {
    const owner = state.accounts.get(item.owner);
    return {
        id: item.id,
        title: item.title,
        owner: owner?.username || item.ownerName || item.owner,
        ownerAvatar: owner ? d.mediaUrl(owner, 'avatar') : null,
        at: item.at,
        fightAt: item.battle.at,
        players: item.battle.players,
        squad: item.battle.squad || null,
        winner: item.battle.winner,
        hazard: item.battle.hazard || null,
        arena: item.battle.arena,
        tournament: item.battle.tournament || null,
        seconds: item.seconds || null,
        views: item.views || 0,
        mine: Boolean(viewer && item.owner === viewer)
    };
}

// Re-simulating a fight takes a few milliseconds, so the last few are kept ready.
const replayCaches = new WeakMap();
function replayFight(state, key, recipe) {
    let cache = replayCaches.get(state);
    if (!cache) { cache = new Map(); replayCaches.set(state, cache); }
    if (cache.has(key)) {
        const fight = cache.get(key);
        cache.delete(key);
        cache.set(key, fight);
        return fight;
    }
    arena.ensureHybrids(state);
    const sides = recipe.sides;
    if (!Array.isArray(sides) || sides.length !== 2 || !sides.every(side => Array.isArray(side) && side.every(member => arena.BALLS[member?.type]))) {
        throw httpError(410, 'This replay used a ball that doesn’t exist anymore, so it can’t be played.');
    }
    const fight = arena.simulateFight(sides, recipe.seed, recipe.options || {});
    cache.set(key, fight);
    while (cache.size > 8) cache.delete(cache.keys().next().value);
    return fight;
}

const viewedRecently = new Map(); // `${replayId}:${viewer}` -> time, so refreshing doesn't pad views
function countView(item, viewer, now = Date.now()) {
    if (!viewer || item.owner === viewer) return false;
    const key = `${item.id}:${viewer}`;
    if (now - (viewedRecently.get(key) || 0) < 3600000) return false;
    viewedRecently.set(key, now);
    if (viewedRecently.size > 5000) for (const [entry, at] of viewedRecently) if (now - at > 3600000) viewedRecently.delete(entry);
    item.views = (item.views || 0) + 1;
    return true;
}

async function replaysRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    const store = replayStore(state);
    const me = userId(account);
    if (request.method === 'GET') {
        const url = new URL(request.url, 'http://orbit.local');
        const tab = ['mine', 'top', 'recent'].includes(url.searchParams.get('tab')) ? url.searchParams.get('tab') : 'recent';
        let items = store.items;
        if (tab === 'mine') items = items.filter(item => item.owner === me);
        else if (tab === 'top') items = [...items].sort((a, b) => (b.views || 0) - (a.views || 0) || b.at - a.at);
        d.sendJson(ctx.response, 200, {
            tab,
            replays: items.slice(0, 40).map(item => replayView(state, item, d, me)),
            mineCount: store.items.filter(item => item.owner === me).length,
            limit: MAX_REPLAYS_EACH
        });
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const battle = arena.arenaMemory(state).battles.get(String(body.battleId || ''));
    if (!battle) throw httpError(404, 'That fight is too old to save now. Save it right after it plays.');
    if (battle.practice && battle.owner !== me) throw httpError(403, 'Only the person who fought it can save a practice fight.');
    const recipe = battle.fight?.recipe;
    if (!recipe) throw httpError(400, 'That fight can’t be saved.');
    if (store.items.some(item => item.owner === me && item.battleId === battle.id)) throw httpError(409, 'You already saved that fight.');
    if (store.items.filter(item => item.owner === me).length >= MAX_REPLAYS_EACH) {
        throw httpError(400, `You have ${MAX_REPLAYS_EACH} saved replays. Delete one to save another.`);
    }
    const summary = arena.battleSummary(battle);
    const fallback = `${summary.squad ? `Squad of ${summary.squad.length}` : sideName(summary, 0)} vs ${sideName(summary, 1)}`;
    const title = cleanText(body.title, 80) || fallback;
    const item = {
        id: crypto.randomBytes(5).toString('hex'),
        battleId: battle.id,
        owner: me,
        ownerName: account.username,
        title,
        at: Date.now(),
        seconds: Math.round((battle.fight.frames.length / battle.fight.fps) * 10) / 10,
        views: 0,
        battle: summary,
        recipe
    };
    store.items.unshift(item);
    // The site keeps the newest few hundred; the oldest go first.
    if (store.items.length > MAX_REPLAYS) store.items.splice(MAX_REPLAYS);
    try {
        await d.saveExtras(state);
    } catch (error) {
        store.items.splice(store.items.indexOf(item), 1);
        throw error;
    }
    d.sendJson(ctx.response, 201, { replay: replayView(state, item, d, me) });
    return true;
}

async function replayRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const store = replayStore(state);
    const item = store.items.find(entry => entry.id === match[1]);
    if (!item) throw httpError(404, 'That replay was deleted.');
    const me = userId(account);
    if (match[2] === 'share') {
        if (request.method !== 'POST') return false;
        const body = await d.readJson(request);
        const channelId = String(body.channelId || '');
        const blocked = d.postBlockReason?.(state, account, channelId);
        if (blocked) throw httpError(blocked === 'Channel not found.' ? 404 : 403, blocked);
        const memory = arena.arenaMemory(state);
        memory.replayShares ||= new Map();
        const last = memory.replayShares.get(me) || 0;
        if (Date.now() - last < SHARE_COOLDOWN_MS) throw httpError(429, 'Give it a few seconds before sharing another replay.');
        memory.replayShares.set(me, Date.now());
        const message = await d.postChannelMessage(state, channelId, 'System', `🎬 **${account.username}** shared a replay: “${item.title}”`, 'system', { replayId: item.id });
        d.sendJson(ctx.response, 201, { ok: true, messageId: message?.id || null });
        return true;
    }
    if (request.method === 'DELETE') {
        if (item.owner !== me && !d.isStaff?.(account.role)) throw httpError(403, 'You can only delete your own replays.');
        store.items.splice(store.items.indexOf(item), 1);
        await d.saveExtras(state);
        d.sendJson(ctx.response, 200, { ok: true });
        return true;
    }
    if (request.method !== 'GET') return false;
    const fight = replayFight(state, `rp-${item.id}`, item.recipe);
    if (countView(item, me)) state.extrasDirty = true;
    d.sendJson(ctx.response, 200, {
        battle: {
            ...item.battle,
            id: `rp-${item.id}`,
            replay: true,
            replayKind: 'replay',
            replayId: item.id,
            title: item.title,
            savedBy: item.ownerName || item.owner,
            views: item.views || 0,
            fight,
            balls: arena.roster(null, true, battleBalls(item.battle))
        }
    });
    return true;
}

// ---- Tournaments -----------------------------------------------------------------------

const T_SIZES = [4, 8, 16];
const T_FEE_MAX = 5000;
const T_BONUS_MAX = 50000;
const T_OPEN_MS = 30 * 60000;
const T_GAP_MS = 8000;
const T_KEEP_DONE = 12;
const T_MAX_ACTIVE = 2;
const T_XP_PRIZE = [300, 100];
const T_ID = /^[a-f0-9]{8}$/;

function tournamentStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.tournaments)) plus.tournaments = {};
    const store = plus.tournaments;
    if (!Array.isArray(store.items)) store.items = [];
    store.items = store.items.filter(item => plainObject(item) && T_ID.test(item.id) && Array.isArray(item.entrants));
    return store;
}
const activeTournaments = state => tournamentStore(state).items.filter(item => item.status === 'open' || item.status === 'running');
const findTournament = (state, id) => tournamentStore(state).items.find(item => item.id === id) || null;

function tournamentView(state, t, d) {
    const person = id => {
        if (!id) return null;
        const account = state.accounts.get(id);
        const ball = account ? arena.ballOf(account) : null;
        // Icon and colour ride along so a hybrid the viewer doesn't own still draws right.
        const info = ball ? arena.BALLS[ball] : null;
        return { username: account?.username || id, avatar: account ? d.mediaUrl(account, 'avatar') : null, ball, ballIcon: info?.icon || null, ballColor: info?.color || null };
    };
    const name = id => (id ? state.accounts.get(id)?.username || id : null);
    const fee = t.fee || 0;
    return {
        id: t.id,
        name: t.name,
        size: t.size,
        fee,
        bonus: t.bonus || 0,
        pot: fee * t.entrants.length + (t.bonus || 0),
        rules: t.rules || 'standard',
        status: t.status,
        host: name(t.host),
        hazard: t.hazard ? { id: t.hazard, ...arena.stageInfo(t.hazard, t.map) } : null,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        startedAt: t.startedAt || null,
        endedAt: t.endedAt || null,
        nextAt: t.nextAt || null,
        round: t.round || 0,
        entrants: t.entrants.map(person),
        rounds: (t.rounds || []).map(round => round.map(match => ({
            a: person(match.a),
            b: person(match.b),
            winner: name(match.winner),
            battleId: match.battleId || null,
            seconds: match.seconds || null,
            endsAt: match.endsAt || null,
            bye: Boolean(match.bye)
        }))),
        champion: name(t.champion),
        runnerUp: name(t.runnerUp),
        payouts: t.payouts || null,
        channel: t.channel || null
    };
}

function sendTournamentLive(state, d, t) {
    d.liveSend(state, null, 'tournament', { tournament: tournamentView(state, t, d) });
}

// Which ball someone brings to a tournament fight: the one they have equipped, if the rules allow it.
function tournamentBall(t, account) {
    const ball = arena.ballOf(account);
    if ((t.rules || 'standard') === 'standard' && arena.BALLS[ball]?.devOnly) {
        const entry = t.balls?.[userId(account)];
        return entry && arena.canUseBall(account, entry) && !arena.BALLS[entry].devOnly ? entry : arena.DEFAULT_BALL;
    }
    return ball;
}

function runMatch(state, d, t, roundIndex, matchIndex, now) {
    const match = t.rounds[roundIndex][matchIndex];
    const left = state.accounts.get(match.a);
    const right = state.accounts.get(match.b);
    // Someone who was banned or deleted mid-tournament forfeits.
    if (!left || left.banned || !right || right.banned) {
        match.winner = left && !left.banned ? match.a : right && !right.banned ? match.b : match.a;
        match.forfeit = true;
        return 0;
    }
    const store = arena.bountyStore(state);
    const players = [left, right].map(account => ({ ...arena.fighter(account, d, state), ball: tournamentBall(t, account) }));
    players.forEach((player, index) => { player.level = arena.ballLevel(store, userId([left, right][index]), player.ball); });
    const sides = [left, right].map((account, index) => arena.sideFor(players[index], arena.withChrome(account, players[index].ball, arena.levelBoost(players[index].level, players[index].ball))));
    const { fight, fighters, armies } = arena.fightSides(sides[0], sides[1], t.map ? { map: arena.fairMap(t.map) } : { hazard: t.hazard });
    const duration = Math.ceil((fight.frames.length / fight.fps) * 1000);
    const label = roundLabel(t, roundIndex);
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        fighters,
        armies,
        winner: fight.winner,
        fight,
        at: now,
        endsAt: now + duration + 2500,
        tournament: { id: t.id, name: t.name, round: roundIndex, label },
        channel: null
    };
    const memory = arena.arenaMemory(state);
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > arena.MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    match.battleId = battle.id;
    match.recipe = fight.recipe;
    match.summary = arena.battleSummary(battle);
    match.seconds = Math.round((fight.frames.length / fight.fps) * 10) / 10;
    match.endsAt = battle.endsAt;
    match.winner = fight.winner === 0 ? match.a : match.b;
    d.addTurf?.(state, fight.winner === 0 ? left : right, 'tournament');
    return duration;
}

function roundLabel(t, roundIndex) {
    const total = Math.log2(t.bracket || t.size);
    const left = total - roundIndex;
    return left === 1 ? 'Final' : left === 2 ? 'Semifinals' : left === 3 ? 'Quarterfinals' : `Round ${roundIndex + 1}`;
}

const timers = new WeakMap();
function scheduleNext(state, d, t) {
    let byId = timers.get(state);
    if (!byId) { byId = new Map(); timers.set(state, byId); }
    clearTimeout(byId.get(t.id));
    const delay = Math.max(50, (t.nextAt || Date.now()) - Date.now());
    const timer = setTimeout(() => {
        byId.delete(t.id);
        advanceTournament(state, d, t.id).catch(error => console.error(`Tournament ${t.id} failed: ${error.message}`));
    }, delay);
    timer.unref?.();
    byId.set(t.id, timer);
}

// Plays the next round (or crowns the winner). Safe to call more than once.
async function advanceTournament(state, d, id, now = Date.now()) {
    const t = findTournament(state, id);
    if (!t || t.status !== 'running' || t.advancing || now < (t.nextAt || 0) - 100) return;
    t.advancing = true;
    try {
        const last = t.rounds[t.rounds.length - 1];
        const winners = last.map(match => match.winner);
        if (winners.length === 1) {
            await finishTournament(state, d, t, now);
            return;
        }
        const next = [];
        for (let index = 0; index < winners.length; index += 2) next.push({ a: winners[index], b: winners[index + 1] });
        t.rounds.push(next);
        t.round = t.rounds.length - 1;
        let longest = 0;
        next.forEach((_, index) => { longest = Math.max(longest, runMatch(state, d, t, t.round, index, now)); });
        t.nextAt = now + longest + T_GAP_MS;
        await d.saveExtras(state);
        sendTournamentLive(state, d, t);
        scheduleNext(state, d, t);
    } finally {
        delete t.advancing;
    }
}

async function startTournament(state, d, t, now = Date.now()) {
    if (t.status !== 'open') return;
    const players = t.entrants.filter(id => state.accounts.get(id) && !state.accounts.get(id).banned);
    const bracket = Math.max(4, 2 ** Math.ceil(Math.log2(Math.max(2, players.length))));
    for (let index = players.length - 1; index > 0; index--) {
        const swap = crypto.randomInt(index + 1);
        [players[index], players[swap]] = [players[swap], players[index]];
    }
    // Byes go to the first few matches; nobody ever gets a bye against a bye.
    const byes = bracket - players.length;
    const half = bracket / 2;
    const first = [];
    for (let index = 0; index < half; index++) {
        const a = players[index];
        const b = index < byes ? null : players[half + index - byes];
        first.push(b ? { a, b } : { a, b: null, bye: true, winner: a });
    }
    t.status = 'running';
    t.bracket = bracket;
    t.startedAt = now;
    const stage = arena.currentHazard(state, now);
    t.hazard = stage.id;
    if (stage.map) t.map = stage.map; else delete t.map;
    t.rounds = [first];
    t.round = 0;
    let longest = 0;
    first.forEach((match, index) => { if (!match.bye) longest = Math.max(longest, runMatch(state, d, t, 0, index, now)); });
    t.nextAt = now + longest + T_GAP_MS;
    await d.saveExtras(state);
    sendTournamentLive(state, d, t);
    scheduleNext(state, d, t);
    const hazard = arena.stageInfo(t.hazard, t.map);
    d.postChannelMessage(state, t.channel || 'general', 'System',
        `🏆 The **${t.name}** tournament has begun! ${players.length} fighters, a **€$${(t.fee * t.entrants.length + (t.bonus || 0)).toLocaleString()}** prize pool${t.hazard !== 'calm' ? `, and today’s arena is **${hazard.icon} ${hazard.name}**` : ''}. Watch the bracket live.`,
        'system', { tournamentId: t.id }).catch(() => {});
}

async function finishTournament(state, d, t, now = Date.now()) {
    const final = t.rounds[t.rounds.length - 1][0];
    t.status = 'done';
    t.endedAt = now;
    t.champion = final.winner;
    t.runnerUp = final.winner === final.a ? final.b : final.a;
    const pot = (t.fee || 0) * t.entrants.length + (t.bonus || 0);
    const champion = state.accounts.get(t.champion);
    const runnerUp = t.runnerUp ? state.accounts.get(t.runnerUp) : null;
    const changed = [];
    if (pot > 0) {
        const first = runnerUp ? Math.floor(pot * 0.7) : pot;
        const second = pot - first;
        if (champion) { cyber.grantEddies(champion, first); changed.push(t.champion); }
        if (runnerUp && second) { cyber.grantEddies(runnerUp, second); changed.push(t.runnerUp); }
        t.payouts = { first, second, kind: 'eddies' };
    } else {
        if (champion) { features.addXp(champion, T_XP_PRIZE[0]); changed.push(t.champion); }
        if (runnerUp) { features.addXp(runnerUp, T_XP_PRIZE[1]); changed.push(t.runnerUp); }
        t.payouts = { first: T_XP_PRIZE[0], second: runnerUp ? T_XP_PRIZE[1] : 0, kind: 'xp' };
    }
    if (champion) champion.tourneyWins = (Number(champion.tourneyWins) || 0) + 1;
    const store = tournamentStore(state);
    store.wins = plainObject(store.wins) ? store.wins : {};
    store.wins[t.champion] = (Number(store.wins[t.champion]) || 0) + 1;
    // Old brackets drop off once there are more than a handful.
    const done = store.items.filter(item => item.status === 'done' || item.status === 'cancelled');
    for (const item of done.slice(0, Math.max(0, done.length - T_KEEP_DONE))) store.items.splice(store.items.indexOf(item), 1);
    if (changed.length) await d.saveAccountsNow([...new Set(changed)]);
    state.usersCache = null;
    await d.saveExtras(state);
    sendTournamentLive(state, d, t);
    const prize = t.payouts.kind === 'eddies' ? `€$${t.payouts.first.toLocaleString()}` : `${t.payouts.first} XP`;
    d.postChannelMessage(state, t.channel || 'general', 'System',
        `👑 **${champion?.username || t.champion}** won the **${t.name}** tournament and takes home **${prize}**!${runnerUp ? ` ${runnerUp.username} finished second.` : ''}`,
        'system', { tournamentId: t.id }).catch(() => {});
}

async function cancelTournament(state, d, t, reason) {
    const refunds = [];
    for (const id of t.entrants) {
        const account = state.accounts.get(id);
        if (account && t.fee) { cyber.grantEddies(account, t.fee); refunds.push(id); }
    }
    if (t.bonusPaidBy && t.bonus) {
        const sponsor = state.accounts.get(t.bonusPaidBy);
        if (sponsor) { cyber.grantEddies(sponsor, t.bonus); refunds.push(t.bonusPaidBy); }
    }
    t.status = 'cancelled';
    t.endedAt = Date.now();
    t.cancelReason = reason;
    if (refunds.length) await d.saveAccountsNow([...new Set(refunds)]);
    state.usersCache = null;
    await d.saveExtras(state);
    sendTournamentLive(state, d, t);
}

async function tournamentsRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    const store = tournamentStore(state);
    const me = userId(account);
    if (request.method === 'GET') {
        const active = store.items.filter(item => item.status === 'open' || item.status === 'running');
        const recent = store.items.filter(item => item.status === 'done').slice(-6).reverse();
        const wins = plainObject(store.wins) ? store.wins : {};
        d.sendJson(ctx.response, 200, {
            tournaments: [...active.reverse(), ...recent].map(item => tournamentView(state, item, d)),
            champions: Object.entries(wins).sort((a, b) => b[1] - a[1]).slice(0, 8)
                .map(([id, count]) => ({ username: state.accounts.get(id)?.username || id, avatar: state.accounts.get(id) ? d.mediaUrl(state.accounts.get(id), 'avatar') : null, wins: count })),
            eddies: cyber.eddies(account),
            canSponsor: Boolean(d.isFixer?.(account)),
            sizes: T_SIZES,
            limits: { fee: T_FEE_MAX, bonus: T_BONUS_MAX },
            hazard: arena.hazardView(state)
        });
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const name = cleanText(body.name, 40);
    if (name.length < 3) throw httpError(400, 'Give the tournament a name (3 to 40 characters).');
    const size = Number(body.size);
    if (!T_SIZES.includes(size)) throw httpError(400, 'Tournaments are 4, 8 or 16 fighters.');
    const fee = Math.floor(Number(body.fee) || 0);
    if (fee < 0 || fee > T_FEE_MAX) throw httpError(400, `Entry fees are €$0 to €$${T_FEE_MAX.toLocaleString()}.`);
    const bonus = Math.floor(Number(body.bonus) || 0);
    if (bonus < 0 || bonus > T_BONUS_MAX) throw httpError(400, `Bonuses are up to €$${T_BONUS_MAX.toLocaleString()}.`);
    const rules = body.rules === 'open' ? 'open' : 'standard';
    const active = activeTournaments(state);
    if (active.length >= T_MAX_ACTIVE) throw httpError(400, 'Two tournaments are already running. Wait for one to finish.');
    if (active.some(item => item.host === me)) throw httpError(400, 'You’re already hosting a tournament.');
    if (active.some(item => item.entrants.includes(me))) throw httpError(400, 'You’re already in a tournament.');
    const channelId = typeof body.channelId === 'string' && !d.postBlockReason?.(state, account, body.channelId) ? body.channelId : 'general';
    const house = Boolean(d.isFixer?.(account));
    const myBall = arena.ballOf(account);
    if (rules === 'standard' && arena.BALLS[myBall]?.devOnly) throw httpError(400, 'Standard tournaments are for normal balls (and hybrids). Switch balls in the Arena first, or pick open rules.');
    // The host's own entry fee, plus a bonus they pay for (the house covers it for owners).
    const cost = fee + (house ? 0 : bonus);
    if (cost > 0 && !cyber.chargeEddies(account, cost)) throw httpError(400, `You need €$${cost.toLocaleString()} for that (your entry${bonus && !house ? ' plus the bonus' : ''}).`);
    const now = Date.now();
    const t = {
        id: crypto.randomBytes(4).toString('hex'),
        name, size, fee, bonus, rules,
        bonusPaidBy: bonus && !house ? me : null,
        host: me,
        status: 'open',
        entrants: [me],
        balls: { [me]: myBall },
        createdAt: now,
        expiresAt: now + T_OPEN_MS,
        channel: channelId,
        rounds: []
    };
    store.items.push(t);
    try {
        await d.saveExtras(state);
        if (cost > 0) await d.saveAccountsNow([me]);
    } catch (error) {
        store.items.splice(store.items.indexOf(t), 1);
        if (cost > 0) cyber.grantEddies(account, cost);
        throw error;
    }
    state.usersCache = null;
    sendTournamentLive(state, d, t);
    d.postChannelMessage(state, channelId, 'System',
        `🏆 **${account.username}** is hosting **${name}**, a ${size}-fighter ball tournament${fee ? ` (entry €$${fee.toLocaleString()})` : ' (free entry)'}${bonus ? ` with a €$${bonus.toLocaleString()} bonus` : ''}. Join below!`,
        'system', { tournamentId: t.id }).catch(() => {});
    d.sendJson(ctx.response, 201, { tournament: tournamentView(state, t, d), eddies: cyber.eddies(account) });
    return true;
}

async function tournamentRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const t = findTournament(state, match[1]);
    if (!t) throw httpError(404, 'That tournament is gone.');
    const action = match[2] || null;
    const me = userId(account);
    if (!action) {
        if (request.method !== 'GET') return false;
        d.sendJson(ctx.response, 200, { tournament: tournamentView(state, t, d), eddies: cyber.eddies(account) });
        return true;
    }
    if (request.method !== 'POST') return false;
    const canRun = t.host === me || Boolean(d.isFixer?.(account));
    if (action === 'join') {
        if (t.status !== 'open') throw httpError(400, 'That tournament isn’t taking fighters anymore.');
        if (t.entrants.includes(me)) throw httpError(400, 'You’re already in.');
        if (t.entrants.length >= t.size) throw httpError(400, 'That tournament is full.');
        if (activeTournaments(state).some(item => item !== t && item.entrants.includes(me))) throw httpError(400, 'You’re already in another tournament.');
        const ball = arena.ballOf(account);
        if ((t.rules || 'standard') === 'standard' && arena.BALLS[ball]?.devOnly) throw httpError(400, 'This tournament is normal balls only (hybrids count). Switch balls in the Arena first.');
        if (t.fee && !cyber.chargeEddies(account, t.fee)) throw httpError(400, `The entry fee is €$${t.fee.toLocaleString()}.`);
        t.entrants.push(me);
        t.balls = plainObject(t.balls) ? t.balls : {};
        t.balls[me] = ball;
        try {
            await d.saveExtras(state);
            if (t.fee) await d.saveAccountsNow([me]);
        } catch (error) {
            t.entrants.splice(t.entrants.indexOf(me), 1);
            if (t.fee) cyber.grantEddies(account, t.fee);
            throw error;
        }
        state.usersCache = null;
        sendTournamentLive(state, d, t);
        // A full bracket starts by itself.
        if (t.entrants.length >= t.size) await startTournament(state, d, t);
    } else if (action === 'leave') {
        if (t.status !== 'open') throw httpError(400, 'The tournament already started.');
        if (!t.entrants.includes(me)) throw httpError(400, 'You’re not in it.');
        t.entrants.splice(t.entrants.indexOf(me), 1);
        if (t.fee) cyber.grantEddies(account, t.fee);
        await d.saveExtras(state);
        if (t.fee) await d.saveAccountsNow([me]);
        state.usersCache = null;
        sendTournamentLive(state, d, t);
    } else if (action === 'start') {
        if (!canRun) throw httpError(403, 'Only the host can start it early.');
        if (t.status !== 'open') throw httpError(400, 'It already started.');
        if (t.entrants.length < 3) throw httpError(400, 'You need at least 3 fighters to start.');
        await startTournament(state, d, t);
    } else if (action === 'cancel') {
        if (!canRun) throw httpError(403, 'Only the host can cancel it.');
        if (t.status !== 'open') throw httpError(400, 'A running tournament can’t be cancelled.');
        await cancelTournament(state, d, t, 'cancelled by the host');
    } else {
        return false;
    }
    d.sendJson(ctx.response, 200, { tournament: tournamentView(state, t, d), eddies: cyber.eddies(state.accounts.get(me)) });
    return true;
}

// Watch one match: straight from memory while it's fresh, or played again from its recipe.
async function matchRoute(ctx, match) {
    const { state, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const t = findTournament(state, match[1]);
    const entry = t?.rounds?.[Number(match[2])]?.[Number(match[3])];
    if (!entry || entry.bye || !entry.recipe) throw httpError(404, 'That match didn’t happen.');
    const live = entry.battleId ? arena.arenaMemory(state).battles.get(entry.battleId) : null;
    const summary = live ? arena.battleSummary(live) : entry.summary;
    const fight = live ? live.fight : replayFight(state, `tm-${t.id}-${match[2]}-${match[3]}`, entry.recipe);
    d.sendJson(ctx.response, 200, {
        battle: {
            ...summary,
            id: live ? live.id : `tm-${t.id}${match[2]}${match[3]}`,
            replay: !live,
            replayKind: 'tournament',
            title: `${t.name} · ${roundLabel(t, Number(match[2]))}`,
            fight,
            balls: arena.roster(null, true, battleBalls(summary))
        }
    });
    return true;
}

// ---- Fusion lab -------------------------------------------------------------------------

// Eddies for a hybrid of this many balls. Adding a ball to one you already have costs the difference.
const FUSE_EDDIES = { 2: 1000, 3: 3500, 4: 8000, 5: 15000 };
const FUSE_XP = 300;
// Scrapping gives back a quarter of what the hybrid cost. Babies from eggs give nothing back.
const scrapRefund = item => (item.egg ? 0 : Math.round(FUSE_EDDIES[arena.hybridParts(item).length] / 4));
const MAX_ACTIVE_HYBRIDS = 3;
const MAX_HYBRIDS_EVER = 20;
const HYBRID_NAME = /^[\p{L}\p{N} '’.!?&_-]{3,24}$/u;

// ---- Secret fusions. The exact mixes are this server's own (orbit-fusions.js) and never leave it,
// except to a developer who asks.
const secretCard = id => {
    const secret = fusions.SECRETS[id];
    return secret ? { id, name: secret.name, icon: secret.icon, color: secret.color, blurb: secret.blurb } : null;
};
function secretsView(state, account) {
    const store = fusions.secretStore(state.extras.plus), me = userId(account);
    const made = store.made?.[me] || [];
    return fusions.IDS.map((id, index) => {
        const found = store.found[id] || store.quiet?.[id]?.[me] || null;
        const known = found || made.includes(id);
        return {
            slot: index + 1, size: fusions.SECRETS[id].pools.length, riddle: fusions.SECRETS[id].riddle, made: made.includes(id),
            secret: known ? secretCard(id) : null, by: found?.by || null, at: found?.at || null
        };
    });
}
// Turns a hybrid into the secret its balls make, and gives whoever got there first the credit.
// Returns what to tell them, and how to take it back if saving fails.
function applySecret(state, account, item, parts, d, before = null) {
    const plus = state.extras.plus, store = fusions.secretStore(plus), me = userId(account);
    const id = fusions.secretFor(plus, parts);
    if (!id) {
        const kept = before && fusions.SECRETS[before.secret];
        if (kept) Object.assign(item, { secret: before.secret, color: before.color });
        return { secret: null, near: kept ? 0 : fusions.nearMiss(plus, parts, new Set(store.made?.[me] || [])), undo() {} };
    }
    const { icon, color } = fusions.SECRETS[id];
    Object.assign(item, { secret: id, icon, color });
    const made = store.made?.[me] || [];
    store.made ||= {};
    store.made[me] = [...new Set([...made, id])];
    let first = false;
    // Developers can look the recipes up, so they don't take the credit from everyone else.
    if (!store.found[id] && account.role !== 'developer') {
        const find = { by: account.username, at: Date.now() };
        first = true;
        // What someone finds while ghosted is only theirs: the real first is still open.
        if (d.accountIsGhosted?.(account)) { store.quiet ||= {}; (store.quiet[id] ||= {})[me] = find; } else store.found[id] = find;
    }
    return { secret: { ...secretCard(id), first }, near: 0, undo() {
        store.made[me] = made;
        if (!first) return;
        if (store.found[id]?.by === account.username) delete store.found[id];
        else if (store.quiet?.[id]) delete store.quiet[id][me];
    } };
}
function announceSecret(state, account, secret, d) {
    if (!secret?.first || d.accountIsGhosted?.(account)) return;
    const left = fusions.IDS.length - Object.keys(fusions.secretStore(state.extras.plus).found).length;
    d.liveSend(state, null, 'secretFusion', { by: account.username, name: secret.name, icon: secret.icon });
    d.postChannelMessage(state, 'general', 'System', `🧪 **${account.username}** found a secret fusion: ${secret.icon} **${secret.name}**! ${left ? `${left} still out there.` : 'That was the last one!'}`, 'system').catch(() => {});
}
async function recipesRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only the developer can see the recipes.');
    const store = fusions.secretStore(state.extras.plus);
    await d.saveExtras(state);
    d.sendJson(ctx.response, 200, { recipes: fusions.IDS.map(id => ({ ...secretCard(id), balls: store.recipes[id].map(ball => ({ id: ball, name: arena.BALLS[ball].name, icon: arena.BALLS[ball].icon })) })) });
    return true;
}

function hybridView(item, account) {
    const parent = id => ({ id, name: arena.BALLS[id]?.name || id, icon: arena.BALLS[id]?.icon || '⚪', color: arena.BALLS[id]?.color || '#888' });
    return {
        id: item.id,
        name: item.name,
        icon: item.icon,
        color: item.color,
        hp: item.hp,
        contact: item.contact,
        parents: arena.hybridParts(item).map(parent),
        abilities: arena.hybridParts(item),
        egg: item.egg || null,
        refund: scrapRefund(item),
        createdAt: item.createdAt,
        retired: Boolean(item.retired),
        dev: Boolean(arena.BALLS[item.id]?.devOnly),
        secret: secretCard(item.secret),
        // Made with dev balls its owner can't fuse (or doesn't have) anymore.
        locked: Boolean(account) && !item.retired && !arena.canUseBall(account, item.id),
        equipped: account?.arenaBall === item.id
    };
}

// Is anything saved still pointing at this hybrid? Then it stays (retired) so the replay plays.
function hybridInUse(state, id) {
    const uses = recipe => Array.isArray(recipe?.sides) && recipe.sides.some(side => Array.isArray(side) && side.some(member => member?.type === id));
    if (replayStore(state).items.some(item => uses(item.recipe))) return true;
    if ((state.extras.plus.highlights?.items || []).some(item => uses(item.recipe))) return true;
    return tournamentStore(state).items.some(t => (t.rounds || []).some(round => round.some(entry => uses(entry.recipe))));
}

// Mixes any number of colors evenly.
function mixColors(colors) {
    const parse = hex => [1, 3, 5].map(offset => parseInt(String(hex).slice(offset, offset + 2), 16) || 0);
    const parsed = colors.map(parse);
    return `#${[0, 1, 2].map(channel => Math.round(parsed.reduce((sum, color) => sum + color[channel], 0) / parsed.length).toString(16).padStart(2, '0')).join('')}`;
}

// Builds a hybrid's stats from the balls in it. Shared by the fusion lab and ball eggs.
function buildHybrid({ owner, name, parts, icon, egg = null, color = null }) {
    const balls = parts.map(id => arena.BALLS[id]);
    const stats = arena.FUSED_STATS[parts.length];
    // Dev balls have very different health, so a hybrid with any in it starts from their average
    // and pays the same share for every extra ball as an ordinary one does.
    const dev = balls.filter(ball => ball.devOnly);
    const hp = dev.length ? Math.round(dev.reduce((sum, ball) => sum + (ball.hp || 80), 0) / dev.length * stats.hp / 80) : stats.hp;
    return {
        id: `hy-${crypto.randomBytes(3).toString('hex')}`,
        owner: userId(owner),
        ownerName: owner.username,
        name,
        a: parts[0],
        b: parts[1] || parts[0],
        parts: [...parts],
        icon: parts.includes(icon) ? arena.BALLS[icon].icon : balls[0].icon,
        color: color || mixColors(balls.map(ball => ball.color)),
        contact: Math.round(balls.reduce((sum, ball) => sum + ball.contact, 0) / balls.length),
        hp,
        power: stats.power,
        ...(egg ? { egg } : {}),
        createdAt: Date.now()
    };
}

function checkHybridName(name, me) {
    if (!HYBRID_NAME.test(name)) throw httpError(400, 'Name it 3 to 24 letters, numbers or spaces.');
    if (Object.values(arena.BALLS).some(ball => ball.name.toLowerCase() === name.toLowerCase() && !(ball.hybridOf === me && ball.retired))) {
        throw httpError(409, 'A ball already has that name.');
    }
}

// Takes the price, saves, and puts everything back if saving fails.
async function payAndSave(ctx, { eddies, xp }, undo) {
    const { state, account, deps: d } = ctx;
    cyber.chargeEddies(account, eddies);
    if (xp) account.spentXp = (Number(account.spentXp) || 0) + xp;
    try {
        await d.saveExtras(state);
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        undo();
        cyber.grantEddies(account, eddies);
        if (xp) account.spentXp -= xp;
        throw error;
    }
    state.usersCache = null;
}

async function fusionRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    arena.ensureHybrids(state);
    const store = arena.hybridStore(state);
    const me = userId(account);
    const mine = () => store.items.filter(item => item.owner === me && !item.egg);
    const unlimitedXp = Boolean(d.hasUnlimitedXp?.(account));
    const freeEddies = account.role === 'developer';
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, {
            canFuseDev: arena.canFuseDev(account),
            balls: arena.fusableBalls(account).map(id => ({ id, ...(arena.BALLS[id].devOnly ? { dev: true, hp: arena.BALLS[id].hp || 80 } : {}), name: arena.BALLS[id].name, icon: arena.BALLS[id].icon, color: arena.BALLS[id].color, contact: arena.BALLS[id].contact, blurb: arena.BALLS[id].blurb })),
            hybrids: mine().filter(item => !item.retired).map(item => hybridView(item, account)),
            cost: { eddies: freeEddies ? 0 : FUSE_EDDIES[2], xp: unlimitedXp ? 0 : FUSE_XP },
            costs: Object.fromEntries(Object.entries(FUSE_EDDIES).map(([size, price]) => [size, freeEddies ? 0 : price])),
            stats: arena.FUSED_STATS,
            max: arena.MAX_FUSED,
            hp: arena.HYBRID_HP,
            limits: { active: MAX_ACTIVE_HYBRIDS },
            secrets: secretsView(state, account),
            canSeeRecipes: account.role === 'developer' || undefined,
            eddies: cyber.eddies(account),
            xp: d.spendableXp ? d.spendableXp(account) : null
        });
        return true;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const allowed = new Set(arena.fusableBalls(account));
    // Two to five balls. Older pages still send just a and b.
    const parts = (Array.isArray(body.balls) ? body.balls : [body.a, body.b]).slice(0, arena.MAX_FUSED + 1).map(id => String(id || ''));
    refuseDevParts(account, parts, allowed);
    if (parts.length < 2 || !parts.every(id => allowed.has(id))) throw httpError(400, 'Pick two of the ordinary balls to fuse.');
    if (parts.length > arena.MAX_FUSED) throw httpError(400, `You can fuse up to ${arena.MAX_FUSED} balls.`);
    if (new Set(parts).size !== parts.length) throw httpError(400, 'Pick different balls. Each one can only go in once.');
    const name = cleanText(body.name, 24);
    checkHybridName(name, me);
    const active = mine().filter(item => !item.retired);
    if (active.length >= MAX_ACTIVE_HYBRIDS) throw httpError(400, `You can keep ${MAX_ACTIVE_HYBRIDS} hybrids at once. Scrap one first.`);
    if (mine().length >= MAX_HYBRIDS_EVER) throw httpError(400, 'Your fusion lab is out of space (scrapped hybrids that still star in saved replays take a slot).');
    if (active.some(item => sameParts(arena.hybridParts(item), parts))) throw httpError(409, parts.length === 2 ? 'You already have a hybrid of those two.' : 'You already have a hybrid of those balls.');
    const eddiesCost = freeEddies ? 0 : FUSE_EDDIES[parts.length];
    const xpCost = unlimitedXp ? 0 : FUSE_XP;
    if (cyber.eddies(account) < eddiesCost) throw httpError(400, `Fusing ${parts.length} balls costs €$${eddiesCost.toLocaleString()}.`);
    if (xpCost && d.spendableXp && d.spendableXp(account) < xpCost) throw httpError(400, `Fusing costs ${FUSE_XP} XP.`);
    const icon = body.icon === 'b' ? parts[1] : body.icon === 'a' ? parts[0] : String(body.icon || '');
    const item = buildHybrid({ owner: account, name, parts, icon });
    if (arena.BALLS[item.id]) throw httpError(409, 'Try that again.');
    const find = applySecret(state, account, item, parts, d);
    store.items.push(item);
    arena.ensureHybrids(state);
    const before = account.arenaBall;
    if (body.equip) account.arenaBall = item.id;
    await payAndSave(ctx, { eddies: eddiesCost, xp: xpCost }, () => {
        store.items.splice(store.items.indexOf(item), 1);
        delete arena.BALLS[item.id];
        account.arenaBall = before;
        find.undo();
    });
    announceSecret(state, account, find.secret, d);
    d.recordAudit?.(state, { actor: account.username, action: 'arena.fuse', target: account.username, details: `${item.name}: ${parts.join(' + ')}` });
    d.sendJson(ctx.response, 201, { hybrid: hybridView(item, account), secret: find.secret, near: find.near, secrets: secretsView(state, account), eddies: cyber.eddies(account), xp: d.spendableXp ? d.spendableXp(account) : null });
    return true;
}

function refuseDevParts(account, parts, allowed) {
    const dev = parts.find(id => Object.hasOwn(arena.BALLS, id) && arena.BALLS[id].devOnly && !arena.BALLS[id].hybridOf && !allowed.has(id));
    if (!dev) return;
    throw httpError(403, arena.canFuseDev(account) ? `You don’t have ${arena.BALLS[dev].name}, so you can’t fuse it.` : 'Only people the developer picked can fuse dev balls.');
}

const sameParts = (first, second) => first.length === second.length && first.every(id => second.includes(id));

// Fuses one more ball into a hybrid you already have, up to five.
async function upgradeRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    arena.ensureHybrids(state);
    const store = arena.hybridStore(state);
    const me = userId(account);
    const old = store.items.find(entry => entry.id === match[1] && !entry.retired && !entry.egg);
    if (!old) throw httpError(404, 'That hybrid is gone.');
    if (old.owner !== me) throw httpError(403, 'That isn’t your hybrid.');
    const body = await d.readJson(request);
    const extra = String(body.ball || '');
    const had = arena.hybridParts(old);
    if (!arena.canUseBall(account, old.id)) throw httpError(403, `${old.name} has dev balls in it that you can’t fuse right now.`);
    const allowed = new Set(arena.fusableBalls(account));
    refuseDevParts(account, [extra], allowed);
    if (!allowed.has(extra)) throw httpError(400, 'Pick one of the ordinary balls to add.');
    if (had.includes(extra)) throw httpError(400, `${old.name} already has ${arena.BALLS[extra].name} in it.`);
    if (had.length >= arena.MAX_FUSED) throw httpError(400, `${old.name} is full. ${arena.MAX_FUSED} balls is the most you can fuse.`);
    const parts = [...had, extra];
    if (store.items.some(item => item !== old && item.owner === me && !item.retired && !item.egg && sameParts(arena.hybridParts(item), parts))) throw httpError(409, 'You already have a hybrid of those balls.');
    const eddiesCost = account.role === 'developer' ? 0 : FUSE_EDDIES[parts.length] - FUSE_EDDIES[had.length];
    if (cyber.eddies(account) < eddiesCost) throw httpError(400, `Adding ball number ${parts.length} costs €$${eddiesCost.toLocaleString()}.`);
    // Saved replays play the fight again from scratch, so the old version has to stay exactly as it was.
    const item = { ...buildHybrid({ owner: account, name: old.name, parts, icon: '' }), icon: old.icon, createdAt: old.createdAt };
    if (arena.BALLS[item.id]) throw httpError(409, 'Try that again.');
    const find = applySecret(state, account, item, parts, d, old);
    const keep = hybridInUse(state, old.id);
    const at = store.items.indexOf(old);
    const wasEquipped = account.arenaBall === old.id;
    if (keep) { old.retired = true; store.items.push(item); } else store.items.splice(at, 1, item);
    if (keep) arena.ensureHybrids(state);
    else delete arena.BALLS[old.id];
    arena.ensureHybrids(state);
    if (wasEquipped) account.arenaBall = item.id;
    await payAndSave(ctx, { eddies: eddiesCost, xp: 0 }, () => {
        if (keep) { delete old.retired; store.items.splice(store.items.indexOf(item), 1); } else store.items.splice(store.items.indexOf(item), 1, old);
        delete arena.BALLS[item.id];
        delete arena.BALLS[old.id];
        arena.ensureHybrids(state);
        if (wasEquipped) account.arenaBall = old.id;
        find.undo();
    });
    announceSecret(state, account, find.secret, d);
    d.recordAudit?.(state, { actor: account.username, action: 'arena.fuse', target: account.username, details: `${item.name}: added ${extra} (${parts.length} balls)` });
    d.sendJson(ctx.response, 200, { hybrid: hybridView(item, account), secret: find.secret, near: find.near, secrets: secretsView(state, account), replaced: old.id, eddies: cyber.eddies(account) });
    return true;
}

async function hybridRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'DELETE') return false;
    arena.ensureHybrids(state);
    const store = arena.hybridStore(state);
    const item = store.items.find(entry => entry.id === match[1] && !entry.retired);
    if (!item) throw httpError(404, 'That hybrid is gone.');
    if (item.owner !== userId(account)) throw httpError(403, 'That isn’t your hybrid.');
    const keep = hybridInUse(state, item.id);
    if (keep) item.retired = true;
    else store.items.splice(store.items.indexOf(item), 1);
    if (keep) arena.ensureHybrids(state);
    else delete arena.BALLS[item.id];
    if (account.arenaBall === item.id) account.arenaBall = arena.DEFAULT_BALL;
    const refund = scrapRefund(item);
    if (refund) cyber.grantEddies(account, refund);
    await d.saveExtras(state);
    await d.saveAccountsNow([userId(account)]);
    state.usersCache = null;
    d.sendJson(ctx.response, 200, { ok: true, eddies: cyber.eddies(account), ball: arena.ballOf(account) });
    return true;
}

// ---- Wiring -------------------------------------------------------------------------------

async function tick(state, d, now = Date.now()) {
    if (!state?.extras?.plus) return;
    arena.ensureHybrids(state);
    for (const t of activeTournaments(state)) {
        try {
            if (t.status === 'open' && now >= t.expiresAt) {
                if (t.entrants.length >= 3) await startTournament(state, d, t, now);
                else await cancelTournament(state, d, t, 'not enough fighters joined in time');
            } else if (t.status === 'running' && now >= (t.nextAt || 0)) {
                // The round timer normally does this; this catches it after a restart.
                if (now >= (t.nextAt || 0) + 4000) await advanceTournament(state, d, t.id, now);
                else scheduleNext(state, d, t);
            }
        } catch (error) {
            console.error(`Tournament ${t.id} tick failed: ${error.message}`);
        }
    }
}

async function handle(ctx) {
    const { pathname, deps: d } = ctx;
    if (!pathname.startsWith('/api/colosseum')) return false;
    if (!ctx.account) {
        d.sendJson(ctx.response, 401, { error: 'Sign in first.' });
        return true;
    }
    const routes = [
        [/^\/api\/colosseum\/replays$/, replaysRoute],
        [/^\/api\/colosseum\/replays\/([a-f0-9]{10})(?:\/(share))?$/, replayRoute],
        [/^\/api\/colosseum\/tournaments$/, tournamentsRoute],
        [/^\/api\/colosseum\/tournaments\/([a-f0-9]{8})(?:\/(join|leave|start|cancel))?$/, tournamentRoute],
        [/^\/api\/colosseum\/tournaments\/([a-f0-9]{8})\/matches\/(\d{1,2})\/(\d{1,2})$/, matchRoute],
        [/^\/api\/colosseum\/fusion$/, fusionRoute],
        [/^\/api\/colosseum\/fusion\/recipes$/, recipesRoute],
        [/^\/api\/colosseum\/fusion\/(hy-[a-f0-9]{6})$/, hybridRoute],
        [/^\/api\/colosseum\/fusion\/(hy-[a-f0-9]{6})\/add$/, upgradeRoute]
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

module.exports = {
    handle,
    tick,
    mixColors,
    buildHybrid,
    checkHybridName,
    hybridView,
    hybridInUse,
    replayStore,
    tournamentStore,
    advanceTournament,
    MAX_REPLAYS_EACH,
    FUSE_EDDIES,
    FUSE_XP,
    T_SIZES
};
