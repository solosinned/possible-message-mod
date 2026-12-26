'use strict';

// Four things that spill out of the arena and into the rest of the site:
//   Ball eggs: two members put a ball each into an egg. It hatches after half a day, sooner
//     if they chat, and both get the baby (a hybrid with an `egg` mark; see orbit-arena.js)
//   The Relic: there is exactly one. Beat whoever has it and it's yours
//   Graffiti: a tag on someone's profile that fades after three days
//   Body swap hour: in orbit-swap.js, but its routes are served from here
// Stored in extras.plus.eggs, .relic and .graffiti.

const crypto = require('node:crypto');
const arena = require('./orbit-arena.js');
const colosseum = require('./orbit-colosseum.js');
const cyber = require('./orbit-cyber.js');
const plus = require('./orbit-plus.js');
const swap = require('./orbit-swap.js');

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
const userId = account => account.username.toLowerCase();
function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const newId = () => crypto.randomBytes(6).toString('hex');
const free = account => account.role === 'developer';
function store(state, key, make) {
    const extras = state.extras.plus;
    if (!plainObject(extras[key])) extras[key] = make();
    return extras[key];
}
const nameOf = (state, id) => state.accounts.get(id)?.username || id;
function money(amount) { return `€$${amount.toLocaleString()}`; }

// Saves the shared data and any accounts that changed, and puts everything back if it fails.
async function save(state, d, accounts, undo) {
    try {
        await d.saveExtras(state);
        if (accounts.length) await d.saveAccountsNow(accounts.map(userId));
    } catch (error) {
        undo?.();
        throw error;
    }
    state.usersCache = null;
}
function charge(account, amount, what) {
    if (free(account) || !amount) return 0;
    if (!cyber.chargeEddies(account, amount)) throw httpError(400, `${what} costs ${money(amount)}.`);
    return amount;
}

// ============================================================================
// Ball eggs
// ============================================================================
const EGG_COST = 500;
const EGG_OFFER_MS = DAY;
const EGG_WARM_MS = 12 * HOUR;
// Every message either parent sends (at most one a minute each) is worth this much of the egg.
const EGG_CHAT_WARMTH = 1.25;
const MAX_BABIES = 4;
const MUTATION = 0.15;
const SHINY = 0.05;

function eggs(state) {
    const item = store(state, 'eggs', () => ({ items: [] }));
    if (!Array.isArray(item.items)) item.items = [];
    return item;
}
const babiesOf = (state, id) => arena.hybridStore(state).items.filter(item => item.egg && item.owner === id && !item.retired);
const eggOf = (state, id) => eggs(state).items.find(egg => egg.from === id || (egg.to === id && egg.status === 'warming'));
function warmth(egg, now = Date.now()) {
    if (egg.status !== 'warming') return 0;
    return Math.min(100, ((now - egg.startedAt) / EGG_WARM_MS) * 100 + (egg.chat || 0) * EGG_CHAT_WARMTH);
}
function ballFace(id) {
    const ball = arena.BALLS[id];
    return ball ? { id, name: ball.name, icon: ball.icon, color: ball.color } : null;
}
function eggView(state, egg, me, now) {
    const byMe = egg.from === me;
    const warm = warmth(egg, now);
    return {
        id: egg.id, status: egg.status, byMe, with: nameOf(state, byMe ? egg.to : egg.from),
        mine: ballFace(byMe ? egg.ballA : egg.ballB), theirs: ballFace(byMe ? egg.ballB : egg.ballA),
        warmth: Math.round(warm * 10) / 10,
        hatchesAt: egg.status === 'warming' ? Math.round(now + ((100 - warm) / 100) * EGG_WARM_MS) : null,
        expiresAt: egg.status === 'offered' ? egg.at + EGG_OFFER_MS : null
    };
}
function eggsView(state, account, now = Date.now()) {
    const me = userId(account);
    arena.ensureHybrids(state);
    return {
        eggs: eggs(state).items.filter(egg => egg.from === me || (egg.to === me && !egg.ghost && !account.blockedUsers?.includes(egg.from))).map(egg => eggView(state, egg, me, now)),
        babies: babiesOf(state, me).map(item => ({ ...colosseum.hybridView(item, account) })),
        balls: arena.NORMAL_BALLS().map(id => ({ ...ballFace(id), blurb: arena.BALLS[id].blurb })),
        ball: arena.NORMAL_BALLS().includes(arena.ballOf(account)) ? arena.ballOf(account) : null,
        equipped: arena.ballOf(account),
        cost: free(account) ? 0 : EGG_COST,
        eddies: cyber.eddies(account),
        max: MAX_BABIES,
        hours: EGG_WARM_MS / HOUR
    };
}
function pickBall(value) {
    if (!arena.NORMAL_BALLS().includes(value)) throw httpError(400, 'Pick one of the ordinary balls for the egg.');
    return value;
}
function roomForBaby(state, account, whose) {
    if (babiesOf(state, userId(account)).length >= MAX_BABIES) throw httpError(400, `${whose} already raising ${MAX_BABIES} babies. Release one first.`);
}

async function eggsRoute(ctx) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method === 'GET') { d.sendJson(response, 200, eggsView(state, account)); return true; }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const me = userId(account), now = Date.now();
    const other = state.accounts.get(cleanText(body.username, 40).replace(/^@/, '').toLowerCase());
    if (!other || other.banned) throw httpError(404, 'That member could not be found.');
    if (other === account) throw httpError(400, 'It takes two. Pick someone else.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t do that while muted.');
    if (other.blockedUsers?.includes(me) || account.blockedUsers?.includes(userId(other))) throw httpError(403, `You can’t make an egg with ${other.username}.`);
    const ball = pickBall(body.ball);
    if (eggOf(state, me)) throw httpError(409, 'You already have an egg. One at a time.');
    roomForBaby(state, account, 'You’re');
    roomForBaby(state, other, `${other.username} is`);
    const list = eggs(state).items;
    const paid = charge(account, EGG_COST, 'An egg');
    const egg = { id: newId(), from: me, to: userId(other), ballA: ball, ballB: null, status: 'offered', at: now, paidFrom: paid, ...(d.accountIsGhosted?.(account) ? { ghost: true } : {}) };
    list.push(egg);
    await save(state, d, [account], () => { list.splice(list.indexOf(egg), 1); cyber.grantEddies(account, paid); });
    if (!egg.ghost) {
        d.liveSend(state, [egg.to], 'egg', { kind: 'offer', from: account.username, ball: ballFace(ball) });
        plus.pushToAccount(state, other, { title: `${account.username} wants to make a ball egg with you`, body: `They’re putting in the ${arena.BALLS[ball].name}. Pick yours in the Arena.`, url: '/', tag: 'ball-egg' });
    }
    d.sendJson(response, 201, eggsView(state, account));
    return true;
}

async function eggActionRoute(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const me = userId(account), list = eggs(state).items;
    const egg = list.find(item => item.id === match[1]);
    if (!egg || (egg.from !== me && (egg.to !== me || egg.ghost))) throw httpError(404, 'That egg is gone.');
    const maker = state.accounts.get(egg.from);
    if (match[2] === 'accept') {
        const body = await d.readJson(request);
        if (egg.to !== me || egg.status !== 'offered') throw httpError(409, 'That egg is already being kept warm.');
        if (!maker || maker.banned) throw httpError(404, 'That member is gone.');
        const ball = pickBall(body.ball);
        if (eggOf(state, me)) throw httpError(409, 'You already have an egg. One at a time.');
        roomForBaby(state, account, 'You’re');
        const paid = charge(account, EGG_COST, 'An egg');
        const before = { ...egg };
        Object.assign(egg, { status: 'warming', ballB: ball, startedAt: Date.now(), paidTo: paid, chat: 0, warmed: {} });
        await save(state, d, [account], () => { for (const key of Object.keys(egg)) delete egg[key]; Object.assign(egg, before); cyber.grantEddies(account, paid); });
        d.liveSend(state, [egg.from], 'egg', { kind: 'accepted', from: account.username });
    } else {
        // Saying no, or taking an offer back. A warming egg can't be abandoned.
        if (egg.status !== 'offered') throw httpError(409, 'It’s already being kept warm. Give it time.');
        list.splice(list.indexOf(egg), 1);
        if (maker) cyber.grantEddies(maker, egg.paidFrom || 0);
        await save(state, d, maker ? [maker] : [], () => { list.push(egg); if (maker) cyber.chargeEddies(maker, egg.paidFrom || 0); });
        if (egg.to === me) d.liveSend(state, [egg.from], 'egg', { kind: 'declined', from: account.username });
        else if (!egg.ghost) d.liveSend(state, [egg.to], 'egg', { kind: 'gone' });
    }
    d.sendJson(response, 200, eggsView(state, account));
    return true;
}

// Blends two names: Frog + Spider = Froder.
function babyName(first, second) {
    const a = first.replace(/[^A-Za-z]/g, ''), b = second.replace(/[^A-Za-z]/g, '').toLowerCase();
    const name = first === second ? `Little ${first}` : a.slice(0, Math.ceil(a.length * 0.6)) + b.slice(Math.floor(b.length * 0.5));
    return cleanText(name, 24) || 'Little One';
}
function hatchParts(ballA, ballB, random = () => crypto.randomInt(1000000) / 1000000) {
    const parts = ballA === ballB ? [ballA] : [ballA, ballB];
    const mutated = random() < MUTATION;
    if (mutated) {
        const others = arena.NORMAL_BALLS().filter(id => !parts.includes(id));
        parts.push(others[Math.floor(random() * others.length)]);
    }
    return { parts, mutated, shiny: random() < SHINY };
}
async function hatch(state, d, egg) {
    const list = eggs(state).items, items = arena.hybridStore(state).items;
    const parents = [egg.from, egg.to].map(id => state.accounts.get(id)).filter(account => account && !account.banned);
    const { parts, mutated, shiny } = hatchParts(egg.ballA, egg.ballB);
    const icon = parts[crypto.randomInt(parts.length)];
    const names = [nameOf(state, egg.from), nameOf(state, egg.to)];
    const name = babyName(arena.BALLS[egg.ballA].name, arena.BALLS[egg.ballB].name);
    const born = parents.map(account => {
        const baby = colosseum.buildHybrid({ owner: account, name, parts, icon, egg: { parents: names, mutated, shiny }, color: shiny ? '#ffd54a' : null });
        if (shiny) baby.hp += 8;
        return baby;
    });
    list.splice(list.indexOf(egg), 1);
    items.push(...born);
    await save(state, d, [], () => { list.push(egg); for (const baby of born) items.splice(items.indexOf(baby), 1); });
    arena.ensureHybrids(state);
    parents.forEach((account, index) => {
        const other = names[userId(account) === egg.from ? 1 : 0];
        d.liveSend(state, [userId(account)], 'egg', { kind: 'hatched', with: other, baby: colosseum.hybridView(born[index], account) });
        plus.pushToAccount(state, account, { title: `Your egg hatched! It’s a ${name}`, body: `You and ${other} each get one.${shiny ? ' And it’s shiny!' : mutated ? ' It has an extra trait nobody expected.' : ''}`, url: '/', tag: 'ball-egg' });
    });
    const traits = parts.map(id => arena.BALLS[id].name).join(' + ');
    if (parents.length === 2 && !parents.some(account => d.accountIsGhosted?.(account))) {
        await d.postChannelMessage(state, 'general', 'System', `🐣 **${names[0]}** and **${names[1]}**’s egg hatched: a ${shiny ? '✨ shiny ' : ''}**${name}** (${traits})${mutated ? ', and that last one came out of nowhere' : ''}!`, 'system').catch(() => {});
        d.notifyChannelChanged?.(state, 'general');
    }
    return born;
}
async function babyRoute(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method !== 'PATCH') return false;
    const me = userId(account);
    const baby = babiesOf(state, me).find(item => item.id === match[1]);
    if (!baby) throw httpError(404, 'That baby isn’t yours.');
    const name = cleanText((await d.readJson(request)).name, 24);
    if (name !== baby.name) {
        colosseum.checkHybridName(name, me);
        checkWords(state, name);
        const before = baby.name;
        baby.name = name;
        await save(state, d, [], () => { baby.name = before; });
        arena.ensureHybrids(state);
    }
    d.sendJson(response, 200, eggsView(state, account));
    return true;
}
// A channel message from either parent keeps their egg warm.
function onMessage(state, account, now = Date.now()) {
    const list = state.extras?.plus?.eggs?.items;
    if (!list?.length) return;
    const me = userId(account);
    const egg = list.find(item => item.status === 'warming' && (item.from === me || item.to === me));
    if (!egg || now - (egg.warmed?.[me] || 0) < MINUTE) return;
    (egg.warmed ||= {})[me] = now;
    egg.chat = (egg.chat || 0) + 1;
    state.extrasDirty = true;
}

// ============================================================================
// The Relic
// ============================================================================
const KEEPER = 'The Keeper';
const RELIC_FEE = 100;
const RELIC_PAY = 25;
const RELIC_ANSWER_MS = 60000;
const RELIC_REST_MS = 10 * MINUTE;
const RELIC_COOLDOWN_MS = 30 * MINUTE;
const RELIC_AWAY_MS = 3 * DAY;
// Tuned so an ordinary ball beats it about one time in three.
const KEEPER_STATS = { hp: 86, power: 1 };
const RELIC_HISTORY = 30;

function relic(state) {
    const item = store(state, 'relic', () => ({ holder: null, since: Date.now(), defenses: 0, history: [], tries: {} }));
    if (!Array.isArray(item.history)) item.history = [];
    if (!plainObject(item.tries)) item.tries = {};
    return item;
}
function relicMemory(state) {
    state.relicMemory ||= { challenge: null, quiet: new Map() };
    return state.relicMemory;
}
const keeperBall = (now = Date.now()) => { const ids = arena.NORMAL_BALLS(); return ids[(Math.floor(now / DAY) * 7) % ids.length]; };
// Everyone fights with a plain ball: no developer balls, no implants, no levels.
const fairBall = id => Boolean(arena.BALLS[id]) && !arena.BALLS[id].devOnly && !arena.BALLS[id].retired && (!arena.BALLS[id].hidden || Boolean(arena.BALLS[id].hybridOf));
function relicBall(state, account) {
    const now = arena.ballOf(account), kept = relic(state).ball;
    if (fairBall(now)) return now;
    return kept && fairBall(kept) && arena.canUseBall(account, kept) ? kept : arena.DEFAULT_BALL;
}
function relicView(state, account, d, now = Date.now()) {
    const item = relic(state), memory = relicMemory(state), me = userId(account);
    arena.ensureHybrids(state);
    // While the deciding fight plays out, everyone still sees who had it.
    const secret = item.reveal && item.reveal.at > now ? item.reveal : null;
    const holder = secret ? secret.holder : item.holder;
    const account2 = holder ? state.accounts.get(holder) : null;
    const challenge = memory.quiet.get(me) || memory.challenge;
    const tried = item.tries[me] || 0;
    return {
        holder: account2 ? account2.username : null,
        keeper: KEEPER,
        ball: ballFace(account2 ? relicBall(state, account2) : keeperBall(now)),
        since: secret ? secret.since : item.since,
        defenses: secret ? secret.defenses : item.defenses,
        mine: Boolean(account2) && holder === me,
        restUntil: item.restUntil > now ? item.restUntil : null,
        againAt: tried + RELIC_COOLDOWN_MS > now ? tried + RELIC_COOLDOWN_MS : null,
        challenge: challenge ? { by: nameOf(state, challenge.by), mine: challenge.by === me, until: challenge.until } : null,
        fighting: secret ? secret.at : null,
        fairBall: fairBall(arena.ballOf(account)),
        fee: free(account) ? 0 : RELIC_FEE,
        pay: RELIC_PAY,
        history: item.history.slice(secret ? 1 : 0).slice(0, 12).map(entry => ({ who: entry.user ? nameOf(state, entry.user) : KEEPER, from: entry.from, to: entry.to, defenses: entry.defenses }))
    };
}
function tellRelic(state, d) {
    state.usersCache = null;
    const item = relic(state), now = Date.now();
    const holder = item.reveal && item.reveal.at > now ? item.reveal.holder : item.holder;
    d.liveSend(state, null, 'relic', { holder: holder ? nameOf(state, holder) : null });
}
function relicHolder(state, now = Date.now()) {
    const item = state.extras?.plus?.relic;
    if (!item) return null;
    const holder = item.reveal && item.reveal.at > now ? item.reveal.holder : item.holder;
    return holder ? state.accounts.get(holder)?.username || null : null;
}
function passRelic(item, holder, ball, now) {
    item.history.unshift({ user: item.holder, from: item.since, to: now, defenses: item.defenses });
    item.history.length = Math.min(item.history.length, RELIC_HISTORY);
    Object.assign(item, { holder, ball: ball || null, since: now, defenses: 0, paidAt: now, seen: now, restUntil: 0 });
}
function relicSides(state, challenger, holder, d) {
    const players = [arena.fighter(challenger, d, state), holder ? arena.fighter(holder, d, state) : { username: KEEPER, ball: keeperBall(), avatar: null, bot: true }];
    players[0].ball = relicBall(state, challenger);
    if (holder) players[1].ball = relicBall(state, holder);
    return { players, left: arena.sideFor(players[0]), right: holder ? arena.sideFor(players[1]) : { ...arena.sideFor(players[1]), members: [{ type: players[1].ball, ...KEEPER_STATS }] } };
}

// Runs the fight, moves the Relic if it's won, and announces it once the fight has played out.
async function relicFight(state, d, challenge) {
    const memory = relicMemory(state), item = relic(state);
    const challenger = state.accounts.get(challenge.by);
    const holder = item.holder ? state.accounts.get(item.holder) : null;
    if (challenge.quiet) memory.quiet.delete(challenge.by);
    else memory.challenge = null;
    if (!challenger || challenger.banned || holder === challenger) return null;
    arena.ensureHybrids(state);
    const now = Date.now(), fights = arena.arenaMemory(state);
    const { players, left, right } = relicSides(state, challenger, holder, d);
    // A ghosted member gets a fight like anyone else, but it can't be won: nobody would see them holding it.
    const { fight, fighters, armies } = arena.fightSides(left, right, { hazard: arena.currentHazard(state, now).id, favor: challenge.quiet ? 1 : null });
    const won = fight.winner === 0 && !challenge.quiet;
    const length = Math.ceil((fight.frames.length / fight.fps) * 1000) + 2500;
    const battle = { id: newId(), players, squad: null, fighters, armies, winner: fight.winner, fight, at: now, endsAt: now + length, bounty: null, relic: true, practice: Boolean(challenge.quiet), channel: challenge.quiet ? null : 'general' };
    fights.battles.set(battle.id, battle);
    while (fights.battles.size > arena.MAX_BATTLES_KEPT) fights.battles.delete(fights.battles.keys().next().value);
    fights.busy.set(challenge.by, battle.endsAt);
    if (holder && !challenge.quiet) fights.busy.set(userId(holder), battle.endsAt);
    if (!challenge.quiet) {
        const before = { holder: item.holder, since: item.since, defenses: item.defenses };
        const fee = challenge.paid || 0;
        if (won) {
            passRelic(item, challenge.by, players[0].ball, now);
            item.restUntil = battle.endsAt + RELIC_REST_MS;
        } else {
            item.defenses += 1;
            item.restUntil = holder ? battle.endsAt + RELIC_REST_MS : 0;
            if (holder) cyber.grantEddies(holder, fee);
        }
        item.reveal = { ...before, defenses: before.defenses, at: battle.endsAt };
        await save(state, d, holder && !won ? [holder] : []);
        d.recordAudit?.(state, { actor: challenger.username, action: 'relic.fight', target: holder ? holder.username : KEEPER, details: won ? 'won the Relic' : 'lost' });
    }
    const summary = arena.battleSummary(battle);
    d.liveSend(state, [challenge.by, ...(holder && !challenge.quiet ? [userId(holder)] : [])], 'arenaBattle', summary);
    if (challenge.quiet) return battle;
    tellRelic(state, d);
    const rival = holder ? holder.username : KEEPER;
    await d.postChannelMessage(state, 'general', 'System', `🏺 **${challenger.username}** is fighting **${rival}** for **the Relic**! Watch it below.`, 'system', { battleId: battle.id }).catch(() => {});
    d.notifyChannelChanged?.(state, 'general');
    const timer = setTimeout(async () => {
        tellRelic(state, d);
        const text = won ? `🏺 **${challenger.username}** beat **${rival}** and now holds **the Relic**! There’s only one. Go and take it.`
            : holder ? `🏺 **${rival}** held on to the Relic. That’s ${item.defenses} ${item.defenses === 1 ? 'defense' : 'defenses'}.` : `🏺 ${KEEPER} still has the Relic. **${challenger.username}** walks away with nothing.`;
        await d.postChannelMessage(state, 'general', 'System', text, 'system').catch(() => {});
        d.notifyChannelChanged?.(state, 'general');
    }, length + 200);
    timer.unref?.();
    return battle;
}

async function relicRoute(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    if (request.method === 'GET' && !match[1]) { d.sendJson(response, 200, relicView(state, account, d)); return true; }
    if (request.method !== 'POST' || !match[1]) return false;
    const item = relic(state), memory = relicMemory(state), fights = arena.arenaMemory(state), me = userId(account), now = Date.now();
    if (match[1] === 'answer') {
        if (item.holder !== me || !memory.challenge) throw httpError(404, 'Nobody is after the Relic right now.');
        const battle = await relicFight(state, d, memory.challenge);
        d.sendJson(response, 200, { ...relicView(state, account, d), battle: battle?.id || null });
        return true;
    }
    if (item.holder === me) throw httpError(400, 'You already have it. Your job is to keep it.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start fights while muted.');
    if (!fairBall(arena.ballOf(account))) throw httpError(403, 'No developer balls for the Relic. Pick an ordinary ball or a hybrid first.');
    if ((fights.busy.get(me) || 0) > now) throw httpError(409, 'You’re already in a fight.');
    if (memory.challenge || memory.quiet.has(me)) throw httpError(409, 'Someone is already going for it. Wait your turn.');
    if (item.reveal?.at > now) throw httpError(409, 'They’re fighting over it right now.');
    if (item.restUntil > now) throw httpError(429, `${nameOf(state, item.holder)} just fought for it. Try again in ${Math.ceil((item.restUntil - now) / MINUTE)} min.`);
    if ((item.tries[me] || 0) + RELIC_COOLDOWN_MS > now) throw httpError(429, `You get one try every ${RELIC_COOLDOWN_MS / MINUTE} minutes.`);
    const quiet = Boolean(d.accountIsGhosted?.(account));
    const paid = charge(account, RELIC_FEE, 'A try at the Relic');
    const challenge = { by: me, at: now, until: now + (item.holder ? RELIC_ANSWER_MS : 0), paid, quiet };
    const before = item.tries[me];
    for (const [id, at] of Object.entries(item.tries)) if (at + RELIC_COOLDOWN_MS < now) delete item.tries[id];
    item.tries[me] = now;
    if (quiet) memory.quiet.set(me, challenge); else memory.challenge = challenge;
    await save(state, d, [account], () => {
        if (before) item.tries[me] = before; else delete item.tries[me];
        cyber.grantEddies(account, paid);
        if (quiet) memory.quiet.delete(me); else memory.challenge = null;
    });
    let battle = null;
    if (!item.holder) battle = await relicFight(state, d, challenge);
    else {
        if (!quiet) {
            tellRelic(state, d);
            const holder = state.accounts.get(item.holder);
            d.liveSend(state, [item.holder], 'relicChallenge', { by: account.username, until: challenge.until });
            if (holder) plus.pushToAccount(state, holder, { title: `${account.username} is coming for the Relic`, body: 'The fight starts in a minute, ready or not.', url: '/', tag: 'relic' });
        }
        waitForFight(state, d, challenge);
    }
    d.sendJson(response, 200, { ...relicView(state, account, d), battle: battle?.id || null });
    return true;
}
// The holder has a minute to be ready. After that it happens anyway, once both are out of other fights.
function waitForFight(state, d, challenge) {
    const memory = relicMemory(state);
    const timer = setTimeout(() => {
        const live = challenge.quiet ? memory.quiet.get(challenge.by) : memory.challenge;
        if (live !== challenge) return;
        const busy = arena.arenaMemory(state).busy, now = Date.now();
        const holder = relic(state).holder;
        if (now < challenge.until + 3 * MINUTE && ((busy.get(challenge.by) || 0) > now || (holder && (busy.get(holder) || 0) > now))) return waitForFight(state, d, challenge);
        relicFight(state, d, challenge).catch(error => console.error(`Relic fight failed: ${error.message}`));
    }, Math.max(3000, challenge.until - Date.now()));
    timer.unref?.();
}
async function relicTick(state, d, now) {
    const item = state.extras.plus.relic;
    if (!item?.holder) return;
    const holder = state.accounts.get(item.holder);
    const seen = [...state.sessions.values()].reduce((latest, session) => (session.userId === item.holder ? Math.max(latest, session.lastSeenAt || 0) : latest), 0);
    if (seen > (item.seen || 0)) item.seen = seen;
    if (!holder || holder.banned || now - (item.seen || item.since) > RELIC_AWAY_MS) {
        const name = nameOf(state, item.holder);
        passRelic(item, null, null, now);
        await d.saveExtras(state);
        tellRelic(state, d);
        await d.postChannelMessage(state, 'general', 'System', `🏺 **${name}** left the Relic lying around, so ${KEEPER} took it back. Who wants it?`, 'system').catch(() => {});
        d.notifyChannelChanged?.(state, 'general');
        return;
    }
    const hours = Math.floor((now - (item.paidAt || now)) / HOUR);
    if (hours > 0) {
        item.paidAt += hours * HOUR;
        cyber.grantEddies(holder, Math.min(hours, 24) * RELIC_PAY);
        await save(state, d, [holder]);
    }
}

// ============================================================================
// Graffiti
// ============================================================================
const TAG_COST = 150;
const CLEAN_COST = 100;
const TAG_LENGTH = 24;
const TAG_MS = 3 * DAY;
const MAX_TAGS = 3;
const TAG_COLORS = ['pink', 'cyan', 'lime', 'orange', 'purple', 'white'];

function graffiti(state) {
    const item = store(state, 'graffiti', () => ({ walls: {}, off: {} }));
    if (!plainObject(item.walls)) item.walls = {};
    if (!plainObject(item.off)) item.off = {};
    return item;
}
function checkWords(state, text) {
    if (plus.containsBlockedWord(text, state.extras?.plus?.automod?.blockedWords || [])) throw httpError(400, 'That includes a word that isn’t allowed here.');
}
const freshTags = (item, owner, now) => (item.walls[owner] || []).filter(tag => now - tag.at < TAG_MS);
function graffitiView(state, account, owner, d, now = Date.now()) {
    const item = graffiti(state), me = userId(account), id = userId(owner), staff = Boolean(d.isStaff?.(account.role));
    const tags = freshTags(item, id, now);
    // What someone sprays while ghosted only shows up for them.
    const seen = tags.filter(tag => (!tag.ghost || tag.by === me) && !account.blockedUsers?.includes(tag.by));
    const last = tags.filter(tag => tag.by === me).at(-1);
    return {
        tags: seen.map(tag => ({ id: tag.id, by: nameOf(state, tag.by), text: tag.text, color: tag.color, spot: tag.spot, at: tag.at, fades: tag.at + TAG_MS, canClean: id === me || tag.by === me || staff })),
        mine: id === me,
        off: Boolean(item.off[id]),
        full: seen.length >= MAX_TAGS,
        againAt: last && now - last.at < DAY ? last.at + DAY : null,
        cost: free(account) ? 0 : TAG_COST,
        clean: free(account) || staff ? 0 : CLEAN_COST,
        max: TAG_LENGTH, colors: TAG_COLORS, eddies: cyber.eddies(account)
    };
}
async function graffitiRoute(ctx, match) {
    const { state, account, request, response, deps: d } = ctx;
    let ownerId;
    try { ownerId = decodeURIComponent(match[1]).toLowerCase(); } catch { throw httpError(400, 'Invalid member name.'); }
    const owner = state.accounts.get(ownerId), me = userId(account), item = graffiti(state), now = Date.now();
    if (!owner || owner.banned) throw httpError(404, 'That member could not be found.');
    if (request.method === 'GET' && !match[2]) { d.sendJson(response, 200, graffitiView(state, account, owner, d, now)); return true; }
    const before = item.walls[ownerId];
    const undo = () => { if (before) item.walls[ownerId] = before; else delete item.walls[ownerId]; };
    if (request.method === 'PUT' && !match[2]) {
        // Turning it off clears the wall too.
        if (ownerId !== me) throw httpError(403, 'That isn’t your profile.');
        const off = (await d.readJson(request)).off === true, had = item.off[me];
        if (off) { item.off[me] = true; delete item.walls[me]; } else delete item.off[me];
        await save(state, d, [], () => { undo(); if (had) item.off[me] = had; else delete item.off[me]; });
    } else if (request.method === 'POST' && !match[2]) {
        const body = await d.readJson(request);
        const text = cleanText(body.text, TAG_LENGTH);
        if (ownerId === me) throw httpError(400, 'Spray someone else’s wall. This one’s yours.');
        if (item.off[ownerId]) throw httpError(403, `${owner.username} doesn’t allow graffiti.`);
        if (d.accountIsMuted(account)) throw httpError(403, 'You can’t spray while muted.');
        if (owner.blockedUsers?.includes(me)) throw httpError(403, 'You can’t spray that profile.');
        if (!text) throw httpError(400, `Write up to ${TAG_LENGTH} characters.`);
        checkWords(state, text);
        const tags = freshTags(item, ownerId, now), ghost = Boolean(d.accountIsGhosted?.(account));
        if (tags.some(tag => tag.by === me && now - tag.at < DAY)) throw httpError(429, 'You already sprayed them today.');
        if (tags.filter(tag => !tag.ghost).length >= MAX_TAGS) throw httpError(409, 'That wall is full. Wait for one to fade.');
        const paid = charge(account, TAG_COST, 'A spray can');
        const taken = new Set(tags.map(tag => tag.spot));
        const tag = { id: newId(), by: me, text, color: TAG_COLORS.includes(body.color) ? body.color : TAG_COLORS[crypto.randomInt(TAG_COLORS.length)], spot: [0, 1, 2].find(spot => !taken.has(spot)) ?? 0, at: now, ...(ghost ? { ghost: true } : {}) };
        item.walls[ownerId] = [...tags, tag];
        await save(state, d, [account], () => { undo(); cyber.grantEddies(account, paid); });
        d.recordAudit?.(state, { actor: account.username, action: 'graffiti.spray', target: owner.username, details: text });
        if (!ghost) d.liveSend(state, [ownerId], 'graffiti', { by: account.username, text });
    } else if (request.method === 'DELETE' && match[2]) {
        const tags = freshTags(item, ownerId, now), tag = tags.find(entry => entry.id === match[2]);
        const staff = Boolean(d.isStaff?.(account.role));
        if (!tag || (tag.ghost && tag.by !== me)) throw httpError(404, 'That one has already faded.');
        if (ownerId !== me && tag.by !== me && !staff) throw httpError(403, 'You can’t clean that wall.');
        // Your own tags and staff clean-ups are free.
        const paid = tag.by === me || staff ? 0 : charge(account, CLEAN_COST, 'Cleaning it off');
        item.walls[ownerId] = tags.filter(entry => entry !== tag);
        await save(state, d, paid ? [account] : [], () => { undo(); cyber.grantEddies(account, paid); });
        if (staff && ownerId !== me && tag.by !== me) d.recordAudit?.(state, { actor: account.username, action: 'graffiti.remove', target: owner.username, details: `${nameOf(state, tag.by)}: ${tag.text}` });
    } else return false;
    d.sendJson(response, request.method === 'POST' ? 201 : 200, graffitiView(state, account, owner, d));
    return true;
}

// ============================================================================

async function tick(state, d, now = Date.now()) {
    if (!state.extras?.plus) return;
    await swap.tick(state, d, now);
    for (const egg of [...(state.extras.plus.eggs?.items || [])]) {
        if (egg.status === 'warming' && warmth(egg, now) >= 100) await hatch(state, d, egg);
        else if (egg.status === 'offered' && now - egg.at > EGG_OFFER_MS) {
            const list = eggs(state).items, maker = state.accounts.get(egg.from);
            list.splice(list.indexOf(egg), 1);
            if (maker) cyber.grantEddies(maker, egg.paidFrom || 0);
            await save(state, d, maker ? [maker] : []);
            if (maker) d.liveSend(state, [egg.from], 'egg', { kind: 'expired', from: nameOf(state, egg.to) });
        }
    }
    await relicTick(state, d, now);
    const walls = state.extras.plus.graffiti?.walls;
    if (walls) {
        for (const [owner, tags] of Object.entries(walls)) {
            const left = tags.filter(tag => now - tag.at < TAG_MS);
            if (left.length === tags.length) continue;
            if (left.length) walls[owner] = left; else delete walls[owner];
            state.extrasDirty = true;
        }
    }
}

const ROUTES = [
    [/^\/api\/wild\/eggs$/, eggsRoute],
    [/^\/api\/wild\/eggs\/([a-f0-9]{12})\/(accept|decline)$/, eggActionRoute],
    [/^\/api\/wild\/babies\/(hy-[a-f0-9]{6})$/, babyRoute],
    [/^\/api\/wild\/relic(?:\/(challenge|answer))?$/, relicRoute],
    [/^\/api\/wild\/swap(?:\/(join|leave|start|guess|end))?$/, swap.route],
    [/^\/api\/wild\/graffiti\/([^/]{1,120})(?:\/([a-f0-9]{12}))?$/, graffitiRoute]
];

async function handle(ctx) {
    const { pathname, response, account, deps: d } = ctx;
    if (!pathname.startsWith('/api/wild/')) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    for (const [pattern, route] of ROUTES) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            d.sendJson(response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    d.sendJson(response, 404, { error: 'Not found.' });
    return true;
}

module.exports = {
    handle, tick, onMessage, relicHolder, warmth, babyName, hatchParts, hatch, keeperBall, KEEPER, KEEPER_STATS,
    EGG_COST, EGG_WARM_MS, EGG_OFFER_MS, MAX_BABIES, RELIC_FEE, RELIC_PAY, RELIC_REST_MS, RELIC_COOLDOWN_MS, RELIC_AWAY_MS, TAG_COST, CLEAN_COST, TAG_MS, MAX_TAGS
};
