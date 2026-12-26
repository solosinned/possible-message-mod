'use strict';

// ---- 2v2 fights ---------------------------------------------------------------------------------
// Someone opens a 2v2, a card goes in chat with four seats, and people take them. Once it's full
// everyone else gets a few seconds to bet, then the fight starts. Empty seats can go to bots, in
// which case it's just for fun: no bets, and nobody's record changes. The combo moves themselves
// live in orbit-duo.js.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const duo = require('./orbit-duo.js');
const style = require('./orbit-style.js');
const powers = require('./orbit-powers.js');
const maps = require('./orbit-maps.js');

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const userId = account => account.username.toLowerCase();

const LOBBY_MS = 3 * 60 * 1000;
const BET_MS = 10 * 1000;
const SIZE = 460;
const MAX_SECONDS = 75;
// Four balls get through each other fast, so everyone starts with a bit more health.
const HEALTH = 1.35;

function lobbies(state) {
    state.duoLobbies ||= new Map();
    return state.duoLobbies;
}
const seated = lobby => lobby.seats.flat().filter(seat => seat && !seat.bot).map(seat => seat.id);

function lobbyView(state, lobby) {
    const seat = entry => {
        if (!entry) return null;
        if (entry.bot) return { username: arena.BOT_NAME, ball: entry.ball, bot: true };
        const account = state.accounts.get(entry.id);
        return account ? { username: account.username, ball: arena.ballOf(account), avatar: lobby.deps.mediaUrl(account, 'avatar') } : null;
    };
    const seats = lobby.seats.map(side => side.map(seat));
    return {
        id: lobby.id,
        leader: state.accounts.get(lobby.leader)?.username || lobby.leader,
        invited: lobby.invited ? state.accounts.get(lobby.invited)?.username || null : null,
        seats,
        arena: lobby.map?.name,
        // What each pair would pull off together, as soon as both seats are taken.
        combos: seats.map(side => (side[0] && side[1] ? duo.COMBOS[duo.comboFor(side[0].ball, side[1].ball, arena.BALLS)] : null))
            .map(combo => combo && { name: combo.name, icon: combo.icon, blurb: combo.blurb }),
        status: lobby.status,
        expires: lobby.expires,
        startsIn: lobby.startsAt ? Math.max(0, lobby.startsAt - Date.now()) : null,
        battleId: lobby.battleId || null
    };
}
const publish = (state, lobby) => lobby.deps.liveSend(state, null, 'duoLobby', lobbyView(state, lobby));

function close(state, lobby, status) {
    clearTimeout(lobby.timer);
    lobby.status = status;
    publish(state, lobby);
    // Kept a little while, so a card further up the chat still says how it ended.
    const timer = setTimeout(() => lobbies(state).delete(lobby.id), 10 * 60 * 1000);
    timer.unref?.();
}

function checkBall(account) {
    if (arena.BALLS[arena.ballOf(account)].devOnly) throw httpError(400, 'Dev balls are too strong for 2v2. Equip an ordinary ball or hybrid first.');
}
function checkCanFight(state, d, account) {
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t fight while muted.');
    arena.checkFighter(state, account, 'You’re');
    checkBall(account);
    for (const lobby of lobbies(state).values()) {
        if (['open', 'betting'].includes(lobby.status) && seated(lobby).includes(userId(account))) throw httpError(409, 'You’re already in a 2v2. Leave that one first.');
    }
}
const randomBall = () => { const ids = arena.NORMAL_BALLS(); return ids[crypto.randomInt(ids.length)]; };

async function createRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    checkCanFight(state, d, account);
    const bots = body.bots === true;
    // A ghosted member can't start something the whole site would see. With bots it's only for them.
    if (!bots && d.accountIsGhosted?.(account)) throw httpError(409, 'Couldn’t start one right now. Try again later.');
    let partner = null;
    const wanted = String(body.partner || '').trim().replace(/^@/, '').toLowerCase();
    if (wanted && !bots) {
        partner = state.accounts.get(wanted);
        if (!partner || partner.banned) throw httpError(404, 'No member has that username.');
        if (partner === account) throw httpError(400, 'You can’t be your own partner.');
        arena.checkFighter(state, partner, `${partner.username} is`);
    }
    const channel = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, userId(account)) ? body.channel : '';
    if (!bots && !channel) throw httpError(400, 'Open a channel first, so people can join from chat.');
    const map = maps.pick(state, account, body.arena, { open: !bots });
    const lobby = {
        map, id: crypto.randomBytes(6).toString('hex'), leader: userId(account), invited: partner ? userId(partner) : null, channel: bots ? '' : channel,
        seats: [[{ id: userId(account) }, null], [null, null]], status: 'open', expires: Date.now() + LOBBY_MS, deps: d
    };
    lobbies(state).set(lobby.id, lobby);
    if (bots) {
        const battle = await fillWithBots(ctx, lobby);
        d.sendJson(ctx.response, 200, { lobby: lobbyView(state, lobby), battle: arena.battleSummary(battle) });
        return true;
    }
    lobby.timer = setTimeout(() => { if (lobby.status === 'open') close(state, lobby, 'expired'); }, LOBBY_MS);
    lobby.timer.unref?.();
    publish(state, lobby);
    await d.postChannelMessage(state, channel, 'System',
        partner ? `🤝 **${account.username}** and **${partner.username}** want a 2v2${map ? ` on **${map.name}**` : ''}! Who’s going to take them on?` : `🤝 **${account.username}** wants a 2v2${map ? ` on **${map.name}**` : ''}! Take a seat below.`,
        'system', { duoId: lobby.id }).catch(() => {});
    if (partner) d.liveSend(state, [userId(partner)], 'duoInvite', lobbyView(state, lobby));
    d.sendJson(ctx.response, 201, { lobby: lobbyView(state, lobby) });
    return true;
}

async function lobbyRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const lobby = lobbies(state).get(match[1]);
    if (!lobby) throw httpError(404, 'That 2v2 is over.');
    const me = userId(account), action = match[2];
    if (request.method === 'GET' && !action) {
        d.sendJson(ctx.response, 200, { lobby: lobbyView(state, lobby) });
        return true;
    }
    if (request.method !== 'POST' || !action) return false;
    if (lobby.status !== 'open') throw httpError(409, lobby.status === 'betting' ? 'It’s full. The fight is about to start.' : 'That 2v2 is over.');
    if (action === 'join') {
        const body = await d.readJson(request);
        const side = body.side === 1 ? 1 : 0;
        checkCanFight(state, d, account);
        // Nobody else would see a ghosted member sitting there.
        if (d.accountIsGhosted?.(account)) throw httpError(409, 'Someone just took that seat.');
        const seat = lobby.seats[side].indexOf(null);
        if (seat < 0) throw httpError(409, 'That side is full.');
        if (side === 0 && lobby.invited && lobby.invited !== me) throw httpError(403, `That seat is saved for ${state.accounts.get(lobby.invited)?.username || 'someone'}.`);
        lobby.seats[side][seat] = { id: me };
        if (lobby.seats.flat().every(Boolean)) startBetting(ctx, lobby);
        publish(state, lobby);
    } else if (action === 'leave') {
        if (!seated(lobby).includes(me)) throw httpError(409, 'You aren’t in this 2v2.');
        if (lobby.leader === me) close(state, lobby, 'cancelled');
        else {
            lobby.seats = lobby.seats.map(side => side.map(seat => (seat?.id === me ? null : seat)));
            publish(state, lobby);
        }
    } else {
        if (lobby.leader !== me) throw httpError(403, 'Only the person who opened it can do that.');
        const battle = await fillWithBots(ctx, lobby);
        d.sendJson(ctx.response, 200, { lobby: lobbyView(state, lobby), battle: battle ? arena.battleSummary(battle) : null });
        return true;
    }
    d.sendJson(ctx.response, 200, { lobby: lobbyView(state, lobby) });
    return true;
}

async function fillWithBots(ctx, lobby) {
    lobby.seats = lobby.seats.map(side => side.map(seat => seat || { bot: true, ball: randomBall() }));
    lobby.bots = true;
    return launch(ctx, lobby);
}

function startBetting(ctx, lobby) {
    const { state, deps: d } = ctx;
    const store = arena.bountyStore(state);
    const sides = lobby.seats.map(side => side.map(seat => seat.id));
    const names = sides.map(side => side.map(id => state.accounts.get(id)?.username || id).join(' & '));
    clearTimeout(lobby.timer);
    lobby.status = 'betting';
    lobby.startsAt = Date.now() + BET_MS;
    const memory = arena.arenaMemory(state);
    lobby.book = { id: lobby.id, from: sides[0][0], to: sides[1][0], names: { from: names[0], to: names[1] }, members: sides.flat(), odds: arena.teamOdds(store, sides[0], sides[1]), bets: [], status: 'open' };
    memory.bets.set(lobby.id, lobby.book);
    lobby.timer = setTimeout(() => launch(ctx, lobby).catch(async error => {
        console.error(`2v2 failed: ${error.message}`);
        await arena.refundBets(state, d, lobby.book, 'the 2v2 couldn’t start.').catch(() => {});
        close(state, lobby, 'cancelled');
    }), BET_MS);
    lobby.timer.unref?.();
}

async function launch(ctx, lobby) {
    const { state, deps: d } = ctx;
    clearTimeout(lobby.timer);
    const memory = arena.arenaMemory(state), store = arena.bountyStore(state), now = Date.now();
    const accounts = lobby.seats.map(side => side.map(seat => (seat.bot ? null : state.accounts.get(seat.id))));
    // Someone wandered into another fight, got banned or put a dev ball on since they sat down.
    const missing = lobby.seats.flat().find((seat, index) => {
        const account = accounts.flat()[index];
        return !seat.bot && (!account || account.banned || (memory.busy.get(seat.id) || 0) > now || arena.BALLS[arena.ballOf(account)].devOnly);
    });
    if (missing) {
        await arena.refundBets(state, d, lobby.book, 'someone dropped out.');
        close(state, lobby, 'cancelled');
        return null;
    }
    const fighters = lobby.seats.map((side, team) => side.map((seat, slot) => {
        const account = accounts[team][slot];
        if (!account) return { username: arena.BOT_NAME, ball: seat.ball, avatar: null, bot: true };
        const player = arena.fighter(account, d, state);
        return { ...player, level: arena.ballLevel(store, userId(account), player.ball) };
    }));
    const sides = fighters.map((side, team) => side.map((player, slot) => {
        const hp = Math.round((arena.BALLS[player.ball].hp || 80) * HEALTH);
        const account = accounts[team][slot];
        return { type: player.ball, ...(account ? arena.withChrome(account, player.ball, arena.levelBoost(player.level, player.ball, { hp })) : { hp }) };
    }));
    const book = lobby.book;
    if (book?.status === 'open') { book.status = 'locked'; d.liveSend(state, null, 'arenaBets', arena.betView(state, book)); }
    const people = accounts.flat().filter(Boolean), ids = people.map(userId);
    const fixed = book?.bets.find(bet => !ids.includes(bet.user) && powers.on(state.accounts.get(bet.user), 'bets'));
    const stage = arena.stageFor(state, now, lobby.map);
    if (stage.map && !lobby.bots) stage.map = arena.fairMap(stage.map);
    if (stage.hazard === 'calm') delete stage.hazard;
    const { fight, seed, sides: used, options } = arena.runFight(sides, { size: SIZE, maxSeconds: MAX_SECONDS, duo: true, ...stage }, fixed ? (fixed.side === 'from' ? 0 : 1) : null);
    // Enough to play the exact same fight again later without keeping every frame.
    Object.defineProperty(fight, 'recipe', { value: { sides: used, seed, options }, enumerable: false });
    const walkouts = accounts.map((side, team) => (side.some(Boolean) ? style.walkout(state, side.filter(Boolean), fighters[team], d, store.records) : null));
    const duration = Math.ceil((fight.frames.length / fight.fps) * 1000) + walkouts.filter(Boolean).length * style.WALKOUT_MS;
    const combos = fight.combos.map(id => ({ id, name: duo.COMBOS[id].name, icon: duo.COMBOS[id].icon }));
    const battle = {
        id: crypto.randomBytes(6).toString('hex'), players: [fighters[0][0], fighters[1][0]], fighters: fighters.flat(), duo: { combos, bots: Boolean(lobby.bots) },
        winner: fight.winner, fight, walkouts, at: now, endsAt: now + duration + 2500, bounty: null, channel: lobby.channel,
        ...(lobby.bots && !lobby.channel ? { practice: true, owner: lobby.leader } : {})
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > arena.MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    for (const id of ids) memory.busy.set(id, battle.endsAt);
    lobby.battleId = battle.id;
    close(state, lobby, 'started');
    const names = fighters.map(side => side.map(player => `**${player.username}**`).join(' and '));
    // With bots in it nothing counts.
    if (!lobby.bots) {
        accounts.forEach((side, team) => side.forEach((account, slot) => {
            const won = fight.winner === team;
            arena.record(store, userId(account))[won ? 'wins' : 'losses'] += 1;
            if (won) { arena.countBallWin(store, userId(account), fighters[team][slot].ball); d.addTurf?.(state, account, 'fight'); }
        }));
        if (book?.status === 'locked') {
            const timer = setTimeout(() => arena.settleBets(state, d, book, fight.winner === 0 ? 'from' : 'to').catch(error => console.error(`Bet payout failed: ${error.message}`)), duration + 2500);
            timer.unref?.();
        }
        await arena.chipBoss(state, d, ids);
        await d.saveExtras(state);
        d.recordAudit?.(state, { actor: state.accounts.get(lobby.leader)?.username, action: 'arena.duo', target: people[2]?.username, details: `${fighters.map(side => side.map(player => player.username).join(' & ')).join(' vs ')}: side ${fight.winner + 1} won` });
    }
    d.liveSend(state, ids, 'arenaBattle', arena.battleSummary(battle));
    if (lobby.channel) {
        await d.postChannelMessage(state, lobby.channel, 'System', `🤝 ${names[0]} vs ${names[1]}! ${combos[0].icon} ${combos[0].name} against ${combos[1].icon} ${combos[1].name}. Watch the fight below.`, 'system', { battleId: battle.id }).catch(() => {});
        const timer = setTimeout(() => {
            d.postChannelMessage(state, lobby.channel, 'System', `🏆 ${names[fight.winner]} won the 2v2${fight.timeout ? ' on health when time ran out' : ''}!`, 'system').catch(() => {});
        }, duration + 500);
        timer.unref?.();
    }
    return battle;
}

async function handle(ctx) {
    const { pathname, deps: d } = ctx;
    if (!pathname.startsWith('/api/duos')) return false;
    if (!ctx.account) { d.sendJson(ctx.response, 401, { error: 'Sign in first.' }); return true; }
    arena.ensureHybrids(ctx.state);
    try {
        const match = /^\/api\/duos\/([a-f0-9]{12})(?:\/(join|leave|bots))?$/.exec(pathname);
        const done = pathname === '/api/duos' ? await createRoute(ctx) : match ? await lobbyRoute(ctx, match) : null;
        if (done === null) d.sendJson(ctx.response, 404, { error: 'Not found.' });
        else if (done === false) d.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

module.exports = { handle, BET_MS };
