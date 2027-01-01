'use strict';

// ---- Ball races ---------------------------------------------------------------------------------
// Someone opens a race and a card goes in chat. Eight lanes, all taken by house balls to start with;
// anyone can take one over with their own ball, and anyone can bet on any lane until it starts.
// orbit-track.js works out the race. Which ball you bring only changes how it looks.
// Bets and prizes are paid when the race is over on screen. Until then they're also written to
// extras.plus.races.open, so a restart halfway gives everyone their money back.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const comeback = require('./orbit-comeback.js');
const cyber = require('./orbit-cyber.js');
const features = require('./features.js');
const powers = require('./orbit-powers.js');
const track = require('./orbit-track.js');

const LANES = 8;
const WAIT_MS = 45 * 1000;
const COOLDOWN_MS = 60 * 1000;
const PAYS = 7;
const MIN_BET = 50;
const MAX_BET = 2000;
const PRIZES = [400, 200, 100];
const PAID_RACES = 10;      // how many of your races a day can win a prize
const KEEP = 12;
const KEEP_MS = 15 * 60 * 1000;

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();
const money = amount => `€$${amount.toLocaleString('en-US')}`;

function store(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.races)) plus.races = {};
    const saved = plus.races;
    for (const key of ['wins', 'open']) if (!plainObject(saved[key])) saved[key] = {};
    if (!plainObject(saved.paid) || typeof saved.paid.day !== 'string') saved.paid = { day: '', by: {} };
    return saved;
}
function races(state) {
    state.ballRaces ||= new Map();
    return state.ballRaces;
}

function racer(state, lane, d) {
    const account = lane.user ? state.accounts.get(lane.user) : null;
    const ball = arena.BALLS[lane.ball] || arena.BALLS[arena.DEFAULT_BALL];
    return { username: account?.username || null, avatar: account ? d.mediaUrl(account, 'avatar') : null, ball: lane.ball, name: ball.name, icon: ball.icon, color: ball.color };
}
function view(state, race, account = null) {
    const me = account ? userId(account) : null, bet = me ? race.bets.find(item => item.user === me) : null;
    const over = race.status === 'over';
    return {
        id: race.id, status: race.status, by: state.accounts.get(race.by)?.username || race.by,
        lanes: race.lanes.map(lane => racer(state, lane, race.deps)),
        // What's riding on each lane, so people can see who the crowd likes.
        backing: race.lanes.map((_, lane) => race.bets.filter(item => item.lane === lane).reduce((sum, item) => sum + item.amount, 0)),
        startsIn: race.status === 'open' ? Math.max(0, race.startsAt - Date.now()) : null,
        started: race.runAt ? Date.now() - race.runAt : null,
        seconds: race.result?.seconds || null,
        order: over ? race.result.order : null,
        pays: PAYS, min: MIN_BET, max: MAX_BET, prizes: PRIZES,
        ...(account ? { bet: bet ? { lane: bet.lane, amount: bet.amount } : null } : {})
    };
}
const publish = (state, race) => race.deps.liveSend(state, race.audience, 'race', view(state, race));

function checkAllowed(ctx, channel) {
    const { state, account, deps: d } = ctx;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t race while muted.');
    const reason = channel ? d.postBlockReason?.(state, account, channel) : null;
    if (reason) throw httpError(403, reason);
}
function forget(state, race) {
    const timer = setTimeout(() => races(state).delete(race.id), KEEP_MS);
    timer.unref?.();
    const done = [...races(state).values()].filter(item => item.status === 'over');
    for (const old of done.slice(0, Math.max(0, done.length - KEEP))) races(state).delete(old.id);
}

async function createRoute(ctx) {
    const { state, account, deps: d, body } = ctx, me = userId(account);
    const channel = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, me) ? body.channel : '';
    if (!channel) throw httpError(400, 'Open a channel first, so people can see the race.');
    checkAllowed(ctx, channel);
    if (d.accountIsGhosted?.(account)) throw httpError(409, 'Couldn’t open a race right now. Try again later.');
    const going = [...races(state).values()].find(race => race.channel === channel && race.status !== 'over');
    if (going) throw httpError(409, 'There’s already a race on in this channel. Scroll up to join it.');
    const wait = COOLDOWN_MS - (Date.now() - (state.raceCooldowns?.get(me) || 0));
    if (wait > 0 && account.role !== 'developer') throw httpError(429, `Give the track a moment. You can open another in ${Math.ceil(wait / 1000)}s.`);
    (state.raceCooldowns ||= new Map()).set(me, Date.now());
    const balls = arena.NORMAL_BALLS().filter(ball => ball !== arena.ballOf(account));
    for (let n = balls.length - 1; n > 0; n--) { const k = crypto.randomInt(n + 1); [balls[n], balls[k]] = [balls[k], balls[n]]; }
    const race = {
        id: crypto.randomBytes(6).toString('hex'), by: me, channel, status: 'open', deps: d,
        lanes: Array.from({ length: LANES }, (_, n) => ({ user: null, ball: balls[n] })), bets: [], startsAt: Date.now() + WAIT_MS
    };
    race.lanes[0] = { user: me, ball: arena.ballOf(account) };
    // A race in a private channel is only news to the people in it.
    const allowed = [...state.accounts.keys()].filter(id => d.canAccessChannel(state, channel, id));
    race.audience = allowed.length === state.accounts.size ? null : allowed;
    races(state).set(race.id, race);
    race.timer = setTimeout(() => start(state, race).catch(error => fail(state, race, error)), WAIT_MS);
    race.timer.unref?.();
    publish(state, race);
    await d.postChannelMessage(state, channel, 'System', `🏁 **${account.username}** opened a ball race! Take a lane or bet on one. It starts in ${WAIT_MS / 1000} seconds.`, 'system', { raceId: race.id }).catch(() => {});
    return { race: view(state, race, account) };
}

function joinRoute(ctx, race) {
    const { state, account, deps: d } = ctx, me = userId(account);
    checkAllowed(ctx, race.channel);
    if (race.lanes.some(lane => lane.user === me)) throw httpError(409, 'You’re already in this race.');
    // A ghosted member would show up to everyone.
    const free = race.lanes.map((lane, n) => ({ lane, n })).filter(({ lane }) => !lane.user);
    if (!free.length || d.accountIsGhosted?.(account)) throw httpError(409, 'Every lane is taken.');
    // Lanes nobody has bet on go first, so bets don't suddenly land on someone else's ball.
    const pick = free.find(({ n }) => !race.bets.some(bet => bet.lane === n)) || free[0];
    const ball = arena.ballOf(account);
    race.lanes[pick.n] = { user: me, ball };
    // A house ball that looks just like theirs gets swapped out, unless someone already bet on it.
    const twin = race.lanes.findIndex((lane, n) => !lane.user && lane.ball === ball && !race.bets.some(bet => bet.lane === n));
    if (twin >= 0) {
        const spare = arena.NORMAL_BALLS().filter(id => !race.lanes.some(lane => lane.ball === id));
        if (spare.length) race.lanes[twin] = { user: null, ball: spare[crypto.randomInt(spare.length)] };
    }
    publish(state, race);
    return { race: view(state, race, account) };
}

async function betRoute(ctx, race) {
    const { state, account, body, deps: d } = ctx, me = userId(account);
    const lane = Number(body.lane), amount = Math.floor(Number(body.amount));
    if (!Number.isInteger(lane) || lane < 0 || lane >= LANES) throw httpError(400, 'Pick a lane.');
    if (!(amount >= MIN_BET && amount <= MAX_BET)) throw httpError(400, `Bets go from ${money(MIN_BET)} to ${money(MAX_BET)}.`);
    if (race.bets.some(bet => bet.user === me)) throw httpError(409, 'You already have a bet on this race.');
    if (!cyber.chargeEddies(account, amount)) throw httpError(400, `You only have ${money(cyber.eddies(account))}.`);
    const bet = { user: me, lane, amount }, open = store(state).open;
    race.bets.push(bet);
    (open[race.id] ||= []).push(bet);
    try {
        await d.saveExtras(state);
        await d.saveAccountsNow([me]);
    } catch (error) {
        race.bets.splice(race.bets.indexOf(bet), 1);
        open[race.id] = (open[race.id] || []).filter(item => item !== bet);
        cyber.grantEddies(account, amount);
        throw error;
    }
    state.usersCache = null;
    publish(state, race);
    return { race: view(state, race, account), eddies: cyber.eddies(account) };
}

async function start(state, race) {
    clearTimeout(race.timer);
    const sure = race.bets.find(bet => race.lanes[bet.lane].user !== bet.user && powers.on(state.accounts.get(bet.user), 'bets'));
    let result;
    for (let tries = 0; tries < 60; tries++) {
        result = track.race(crypto.randomInt(2 ** 31), LANES);
        if (!sure || result.order[0] === sure.lane) break;
        // Let the site breathe between tries.
        await new Promise(resolve => setImmediate(resolve));
    }
    race.result = result;
    race.status = 'running';
    race.runAt = Date.now();
    race.json = JSON.stringify({ track: result.track, fps: result.fps, frames: result.frames, order: result.order, times: result.times });
    const names = race.lanes.filter(lane => lane.user);
    for (const lane of names) comeback.power(state, lane.user, 'race');
    publish(state, race);
    const timer = setTimeout(() => finish(state, race).catch(error => fail(state, race, error)), result.seconds * 1000);
    timer.unref?.();
}

async function finish(state, race) {
    if (race.status !== 'running') return;
    race.status = 'over';
    const d = race.deps, saved = store(state), { order } = race.result, changed = new Set();
    const today = features.dayKey(Date.now(), 'UTC');
    if (saved.paid.day !== today) saved.paid = { day: today, by: {} };
    const pay = (id, amount) => {
        const account = state.accounts.get(id);
        if (!account || !amount) return;
        cyber.grantEddies(account, amount); changed.add(id);
    };
    for (const bet of race.bets) if (bet.lane === order[0]) pay(bet.user, bet.amount * PAYS);
    const prizes = {};
    order.slice(0, PRIZES.length).forEach((lane, place) => {
        const id = race.lanes[lane].user;
        if (!id || (saved.paid.by[id] || 0) >= PAID_RACES) return;
        prizes[id] = PRIZES[place]; pay(id, PRIZES[place]);
    });
    for (const lane of race.lanes) if (lane.user) saved.paid.by[lane.user] = (saved.paid.by[lane.user] || 0) + 1;
    const winner = race.lanes[order[0]];
    if (winner.user) saved.wins[winner.user] = (saved.wins[winner.user] || 0) + 1;
    delete saved.open[race.id];
    await d.saveExtras(state);
    if (changed.size) await d.saveAccountsNow([...changed]);
    state.usersCache = null;
    publish(state, race);
    for (const bet of race.bets) d.liveSend(state, [bet.user], 'raceResult', { id: race.id, bet: bet.amount, won: bet.lane === order[0] ? bet.amount * PAYS : 0, prize: prizes[bet.user] || 0 });
    for (const [id, prize] of Object.entries(prizes)) if (!race.bets.some(bet => bet.user === id)) d.liveSend(state, [id], 'raceResult', { id: race.id, bet: 0, won: 0, prize });
    const face = racer(state, winner, d), lucky = race.bets.filter(bet => bet.lane === order[0]).length;
    await d.postChannelMessage(state, race.channel, 'System', `🏆 ${face.username ? `**${face.username}**’s ${face.name}` : `The house’s **${face.name}**`} won the race!${lucky ? ` ${lucky} ${lucky === 1 ? 'person' : 'people'} called it.` : ''}`, 'system').catch(() => {});
    forget(state, race);
}

async function giveBack(state, d, id, bets) {
    const back = new Set();
    for (const bet of bets) {
        const account = state.accounts.get(bet.user);
        if (account) { cyber.grantEddies(account, bet.amount); back.add(bet.user); }
    }
    delete store(state).open[id];
    await d.saveExtras(state);
    if (back.size) await d.saveAccountsNow([...back]);
}
async function fail(state, race, error) {
    console.error(`Ball race failed: ${error.stack || error.message}`);
    if (race.status === 'over') return;
    race.status = 'over';
    race.result ||= { order: [], seconds: 0 };
    await giveBack(state, race.deps, race.id, race.bets).catch(problem => console.error(`Race refund failed: ${problem.message}`));
    publish(state, race);
    forget(state, race);
}

// Bets left over from a race that a restart cut short.
async function tick(state, d) {
    const saved = state.extras?.plus?.races?.open;
    if (!saved) return;
    for (const [id, bets] of Object.entries(saved)) if (!races(state).has(id)) await giveBack(state, d, id, bets);
}

function board(state, account) {
    const saved = store(state), me = userId(account);
    const today = features.dayKey(Date.now(), 'UTC');
    return {
        top: Object.entries(saved.wins).map(([id, wins]) => ({ username: state.accounts.get(id)?.username, wins })).filter(entry => entry.username).sort((a, b) => b.wins - a.wins).slice(0, 8),
        wins: saved.wins[me] || 0,
        paidLeft: Math.max(0, PAID_RACES - (saved.paid.day === today ? saved.paid.by[me] || 0 : 0)),
        races: [...races(state).values()].filter(race => race.deps.canAccessChannel(state, race.channel, me)).reverse().slice(0, 6).map(race => ({ ...view(state, race, account), channel: race.channel })),
        prizes: PRIZES, pays: PAYS, eddies: cyber.eddies(account), lanes: LANES, seconds: WAIT_MS / 1000
    };
}

async function handle(ctx) {
    const { pathname, request, response, state, account, deps: d } = ctx;
    const match = /^\/api\/races(?:\/([a-f0-9]{12})(?:\/(join|bet|run))?)?$/.exec(pathname);
    if (!match) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    arena.ensureHybrids(state);
    try {
        const [, id, action] = match, post = request.method === 'POST';
        const body = post ? await d.readJson(request) : {};
        const full = { ...ctx, body };
        if (!id) { d.sendJson(response, 200, post ? await createRoute(full) : board(state, account)); return true; }
        const race = races(state).get(id);
        // Races in channels they can't see don't exist for them.
        if (!race || !d.canAccessChannel(state, race.channel, userId(account))) throw httpError(404, 'That race is over.');
        if (!post && !action) d.sendJson(response, 200, { race: view(state, race, account), eddies: cyber.eddies(account) });
        else if (!post && action === 'run') {
            if (!race.json) throw httpError(409, 'The race hasn’t started yet.');
            // Everyone watching gets the same race, so it's only compressed once.
            d.sendSharedJson ? d.sendSharedJson(response, race, () => race.json) : d.sendJson(response, 200, JSON.parse(race.json));
        } else if (post && (action === 'join' || action === 'bet')) {
            if (race.status !== 'open') throw httpError(409, 'Too late, the race already started.');
            d.sendJson(response, 200, await (action === 'join' ? joinRoute : betRoute)(full, race));
        } else d.sendJson(response, 405, { error: 'Method not allowed.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

module.exports = { handle, tick, start, finish, races, WAIT_MS, PAYS, PRIZES, MAX_BET, MIN_BET, PAID_RACES, LANES };
