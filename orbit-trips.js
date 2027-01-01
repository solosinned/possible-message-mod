'use strict';

// ---- Ball trips ---------------------------------------------------------------------------------
// Send a ball somewhere for a few hours. It comes back with eddies, a short story about what it got
// up to, and usually a souvenir. Each place has six; find all six for a bonus, and every one of them
// for a space helmet. One trip at a time, and the ball can still fight while it's away.
// A member's own trip and shelf live in extras.plus.trips[id].

const arena = require('./orbit-arena.js');
const comeback = require('./orbit-comeback.js');
const cyber = require('./orbit-cyber.js');
const style = require('./orbit-style.js');

const HOUR = 3600000;
const SET_BONUS = 1500;
const ALL_KEY = 'hat:astronaut';
// A souvenir you don't have yet is twice as likely as one you do.
const CHANCE = { common: 30, rare: 9, legendary: 3 };

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();
const thing = (id, icon, name, rarity = 'common') => ({ id, icon, name, rarity });

const PLACES = {
    arcade: {
        name: 'The Arcade', icon: '🕹️', hours: 1, eddies: [40, 90], find: 0.45, sky: ['#2b0f54', '#ff4fa3'], blurb: 'Loud, sticky floors, and somebody is always hogging the good machine.',
        items: [thing('token', '🪙', 'Bent token'), thing('ticket', '🎟️', 'Strip of 400 tickets'), thing('plush', '🧸', 'Claw machine plush'), thing('shades', '🕶️', 'Pixel shades'), thing('joystick', '🕹️', 'Snapped joystick', 'rare'), thing('highscore', '🏆', 'Somebody else’s high score', 'legendary')],
        story: ['{b} put nine tokens in the claw machine and won the tenth person’s hat.', '{b} found the cabinet with the stuck button and played for free.', 'A kid beat {b} at pinball. {b} is pinball.', '{b} got a high score and typed in a rude word.', '{b} rolled under the change machine and came out richer.', 'The dance machine asked {b} for feet. It managed.', '{b} ate something off the carpet. No regrets so far.']
    },
    market: {
        name: 'Night Market', icon: '🏮', hours: 2, eddies: [90, 180], find: 0.55, sky: ['#3d1020', '#ff9a35'], blurb: 'Everything is for sale, and most of it is real.',
        items: [thing('lantern', '🏮', 'Paper lantern'), thing('skewer', '🍢', 'Mystery skewer'), thing('fan', '🪭', 'Folding fan'), thing('bootleg', '💿', 'Bootleg album'), thing('mask', '👺', 'Market mask', 'rare'), thing('goldfish', '🐠', 'Goldfish that never sleeps', 'legendary')],
        story: ['{b} haggled for an hour and paid more than the sign said.', '{b} sold a stranger their own umbrella.', 'The noodle stall gave {b} extra because it “looked cold”.', '{b} got lost between two stalls that weren’t there on the way in.', '{b} won a staring contest with a lucky cat.', 'Someone tried to buy {b}. It asked how much.', '{b} bought a map of the market. It was a menu.']
    },
    harbour: {
        name: 'Old Harbour', icon: '⚓', hours: 4, eddies: [200, 360], find: 0.68, sky: ['#0c2740', '#4d8fb3'], blurb: 'Fog, bells, and boats nobody remembers owning.',
        items: [thing('rope', '🪢', 'Sailor’s knot'), thing('shell', '🐚', 'Shell with the sea in it'), thing('hook', '🪝', 'Rusty hook'), thing('bottle', '🍾', 'Empty bottle, still corked'), thing('compass', '🧭', 'Compass that points at snacks', 'rare'), thing('anchor', '⚓', 'Very small anchor', 'legendary')],
        story: ['{b} floated. Everyone was surprised, {b} most of all.', 'A seagull carried {b} to the far pier and wanted thanks.', '{b} rang the fog bell and a ship rang back.', '{b} helped unload crates and was nearly loaded itself.', 'The lighthouse keeper taught {b} a card game with no rules.', '{b} found a message in a bottle. It was a receipt.', '{b} spent an hour arguing with its reflection in the water.']
    },
    desert: {
        name: 'Glass Desert', icon: '🏜️', hours: 6, eddies: [320, 560], find: 0.78, sky: ['#5a2a12', '#ffcf70'], blurb: 'Lightning hit the sand here for a hundred years. Mind your step.',
        items: [thing('fulgurite', '⚡', 'Frozen lightning'), thing('cactus', '🌵', 'Pocket cactus'), thing('hourglass', '⏳', 'Hourglass that runs up'), thing('scarf', '🧣', 'Caravan scarf'), thing('lamp', '🪔', 'Lamp, no genie', 'rare'), thing('sunstone', '🌞', 'Sunstone', 'legendary')],
        story: ['{b} rolled down the same dune eleven times. On purpose.', 'A caravan let {b} ride up front and pick the music.', '{b} saw a lake, ran at it, and got a mouthful of sand.', '{b} left a track so straight that someone is building a road on it.', 'It rained for four seconds. {b} saw the whole thing.', '{b} found a door standing in the sand, knocked, and was told to come back later.', 'A scorpion and {b} agreed to ignore each other.']
    },
    station: {
        name: 'Frozen Station', icon: '🧊', hours: 8, eddies: [450, 760], find: 0.86, sky: ['#10304a', '#bfe9ff'], blurb: 'A weather station at the end of a very long road. The kettle still works.',
        items: [thing('icecube', '🧊', 'Ice cube that won’t melt'), thing('mitten', '🧤', 'One mitten'), thing('badge', '📛', 'Crew badge with your name on it'), thing('thermos', '☕', 'Thermos, still warm'), thing('radio', '📻', 'Radio that only gets one song', 'rare'), thing('aurora', '🌌', 'Jar of northern lights', 'legendary')],
        story: ['{b} slid the last two kilometres and called it travel.', 'The crew put {b} in charge of the kettle. There were promotions.', '{b} wrote “hello” in the snow. By morning something had written back.', 'A penguin followed {b} around all day, taking notes.', '{b} fixed the radio by being thrown at it.', 'The power went out for a minute. {b} didn’t want to talk about it.', '{b} won the station’s snowball league by being the snowball.']
    },
    edge: {
        name: 'The Edge of Orbit', icon: '🪐', hours: 12, eddies: [700, 1150], find: 1, sky: ['#05060f', '#7a5cff'], blurb: 'As far as the shuttle goes. Bring a jumper.',
        items: [thing('moonrock', '🌑', 'Moon rock'), thing('patch', '🎖️', 'Mission patch'), thing('bolt', '🔩', 'Bolt off something important'), thing('postcard', '📮', 'Postcard with no stamp'), thing('ring', '🪐', 'Piece of a ring', 'rare'), thing('star', '🌟', 'A star, a small one', 'legendary')],
        story: ['{b} did a full lap of the planet and waved every time.', 'The airlock asked {b} for a password. {b} guessed it. It was “password”.', '{b} floated past the window while everyone was having lunch.', 'Somebody let {b} steer. Nobody is saying who.', '{b} dropped a bolt and watched it leave for good.', '{b} saw the whole world at once and said “huh”.', 'Down stopped being a direction. {b} got used to it quickly.']
    }
};
const ITEMS = Object.fromEntries(Object.entries(PLACES).flatMap(([place, info]) => info.items.map(item => [`${place}.${item.id}`, { ...item, key: `${place}.${item.id}`, place }])));
const TOTAL = Object.keys(ITEMS).length;

function store(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.trips)) plus.trips = {};
    return plus.trips;
}
function mine(state, id) {
    const saved = store(state)[id];
    if (!plainObject(saved)) return { trip: null, shelf: {}, done: 0, sets: [] };
    return saved.trip && !Object.hasOwn(PLACES, saved.trip.place) ? { ...saved, trip: null } : saved;
}
const face = (id) => { const ball = arena.BALLS[id] || arena.BALLS[arena.DEFAULT_BALL]; return { id, name: ball.name, icon: ball.icon, color: ball.color }; };
const wait = (account, place) => PLACES[place].hours * HOUR;

// A souvenir for this trip, or null when it came back empty-handed.
function findItem(place, shelf, random = Math.random) {
    if (random() >= PLACES[place].find) return null;
    const pool = PLACES[place].items.map(item => ({ item, weight: CHANCE[item.rarity] * (shelf[`${place}.${item.id}`] ? 1 : 2) }));
    let roll = random() * pool.reduce((sum, entry) => sum + entry.weight, 0);
    for (const entry of pool) { roll -= entry.weight; if (roll <= 0) return `${place}.${entry.item.id}`; }
    return `${place}.${pool[0].item.id}`;
}
function tell(place, name, random = Math.random) {
    const lines = [...PLACES[place].story], told = [];
    while (told.length < 3) told.push(lines.splice(Math.floor(random() * lines.length), 1)[0].replaceAll('{b}', name));
    return told;
}

function view(state, account, now = Date.now()) {
    const id = userId(account), saved = mine(state, id), trip = saved.trip;
    const balls = arena.roster(account);
    return {
        trip: trip ? { place: trip.place, ball: face(trip.ball), startedAt: trip.startedAt, backIn: Math.max(0, trip.backAt - now), length: trip.backAt - trip.startedAt, ready: trip.backAt <= now } : null,
        places: Object.entries(PLACES).map(([key, place]) => ({
            id: key, name: place.name, icon: place.icon, blurb: place.blurb, hours: place.hours, eddies: place.eddies, find: Math.round(place.find * 100), sky: place.sky,
            // What you haven't found yet stays a mystery, apart from how rare it is.
            items: place.items.map(item => { const count = saved.shelf[`${key}.${item.id}`] || 0; return count ? { ...item, count } : { rarity: item.rarity, count: 0 }; }),
            complete: saved.sets.includes(key)
        })),
        found: Object.keys(saved.shelf).length, total: TOTAL, done: saved.done, setBonus: SET_BONUS,
        balls: balls.map(ball => ({ id: ball.id, name: ball.name, icon: ball.icon, color: ball.color })), ball: arena.ballOf(account),
        eddies: cyber.eddies(account)
    };
}

async function keep(ctx, before, undo) {
    const { state, account, deps: d } = ctx, id = userId(account);
    try {
        await d.saveExtras(state);
        await d.saveAccountsNow([id]);
    } catch (error) {
        if (before) store(state)[id] = before; else delete store(state)[id];
        undo?.();
        throw error;
    }
    state.usersCache = null;
}

const ROUTES = {
    'GET ': async ({ state, account }) => view(state, account),
    'POST send': async ctx => {
        const { state, account, body } = ctx, id = userId(account), now = Date.now();
        if (!Object.hasOwn(PLACES, String(body.place))) throw httpError(400, 'Pick somewhere to go.');
        const ball = String(body.ball || arena.ballOf(account));
        if (!arena.canUseBall(account, ball)) throw httpError(403, 'Pick one of your own balls.');
        const saved = mine(state, id), before = store(state)[id] && structuredClone(store(state)[id]);
        if (saved.trip) throw httpError(409, saved.trip.backAt <= now ? 'Your ball is back. Welcome it home first.' : 'You already have a ball out. One trip at a time.');
        store(state)[id] = { ...saved, trip: { place: body.place, ball, startedAt: now, backAt: now + wait(account, body.place), told: false } };
        await keep(ctx, before);
        return view(state, account);
    },
    'POST welcome': async ctx => {
        const { state, account } = ctx, id = userId(account), now = Date.now(), saved = mine(state, id), trip = saved.trip;
        if (!trip) throw httpError(409, 'Nobody is on a trip.');
        if (trip.backAt > now) throw httpError(409, 'It isn’t back yet.');
        const before = structuredClone(saved), styles = structuredClone(state.extras.plus.ballStyles?.[id]), had = account.eddies;
        const place = PLACES[trip.place], ball = face(trip.ball);
        const [low, high] = place.eddies, eddies = low + Math.floor(Math.random() * (high - low + 1));
        const key = findItem(trip.place, saved.shelf), isNew = Boolean(key) && !saved.shelf[key];
        const shelf = key ? { ...saved.shelf, [key]: (saved.shelf[key] || 0) + 1 } : saved.shelf;
        const finished = !saved.sets.includes(trip.place) && place.items.every(item => shelf[`${trip.place}.${item.id}`]);
        const sets = finished ? [...saved.sets, trip.place] : saved.sets;
        store(state)[id] = { ...saved, trip: null, shelf, sets, done: saved.done + 1 };
        cyber.grantEddies(account, eddies + (finished ? SET_BONUS : 0));
        const helmet = finished && sets.length === Object.keys(PLACES).length && style.grant(state, account, ALL_KEY);
        await keep(ctx, before, () => {
            if (had === undefined) delete account.eddies; else account.eddies = had;
            if (state.extras.plus.ballStyles) { if (styles === undefined) delete state.extras.plus.ballStyles[id]; else state.extras.plus.ballStyles[id] = styles; }
        });
        comeback.power(state, account, 'trip');
        return {
            result: {
                place: trip.place, name: place.name, icon: place.icon, sky: place.sky, ball, eddies, story: tell(trip.place, ball.name),
                item: key ? { ...ITEMS[key], isNew, count: shelf[key] } : null, set: finished ? { name: place.name, bonus: SET_BONUS } : null, helmet: Boolean(helmet)
            },
            ...view(state, account)
        };
    },
    // Changed their mind: the ball comes straight home with nothing.
    'POST recall': async ctx => {
        const { state, account } = ctx, id = userId(account), saved = mine(state, id);
        if (!saved.trip) throw httpError(409, 'Nobody is on a trip.');
        if (saved.trip.backAt <= Date.now()) throw httpError(409, 'It’s already back. Welcome it home.');
        const before = structuredClone(saved);
        store(state)[id] = { ...saved, trip: null };
        await keep(ctx, before);
        return view(state, account);
    }
};

// The best few things on someone's shelf, for their profile.
const RANK = { legendary: 0, rare: 1, common: 2 };
function shelfOf(state, username) {
    const saved = mine(state, username.toLowerCase()), keys = Object.keys(saved.shelf).filter(key => ITEMS[key]);
    if (!keys.length) return null;
    return {
        found: keys.length, total: TOTAL,
        best: keys.map(key => ITEMS[key]).sort((a, b) => RANK[a.rarity] - RANK[b.rarity]).slice(0, 6).map(({ icon, name, rarity, place }) => ({ icon, name, rarity, from: PLACES[place].name }))
    };
}

// Lets people know their ball is home.
async function tick(state, d, now = Date.now()) {
    const all = state.extras?.plus?.trips;
    if (!all) return;
    for (const [id, saved] of Object.entries(all)) {
        const trip = saved?.trip;
        if (!trip || trip.told || trip.backAt > now || !state.accounts.has(id)) continue;
        trip.told = true;
        state.extrasDirty = true;
        d.liveSend(state, [id], 'trip', { kind: 'back', place: PLACES[trip.place]?.name, ball: face(trip.ball) });
    }
}
const waiting = (state, account, now = Date.now()) => { const trip = mine(state, userId(account)).trip; return trip ? Math.max(0, trip.backAt - now) : null; };

async function handle(ctx) {
    const { pathname, request, response, state, account, deps: d } = ctx;
    const match = /^\/api\/trips(?:\/([a-z]+)(?:\/([^/]{1,120}))?)?$/.exec(pathname);
    if (!match) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    arena.ensureHybrids(state);
    try {
        if (match[1] === 'shelf' && match[2] && request.method === 'GET') {
            const who = state.accounts.get(decodeURIComponent(match[2]).toLowerCase());
            d.sendJson(response, 200, { shelf: who ? shelfOf(state, who.username) : null });
            return true;
        }
        const route = match[2] ? null : ROUTES[`${request.method} ${match[1] || ''}`];
        if (!route) { d.sendJson(response, 404, { error: 'Not found.' }); return true; }
        const body = request.method === 'POST' ? await d.readJson(request) : {};
        d.sendJson(response, 200, await route({ ...ctx, body }));
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

module.exports = { handle, tick, shelfOf, waiting, findItem, tell, PLACES, ITEMS, TOTAL, SET_BONUS };
