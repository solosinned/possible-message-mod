'use strict';

// ---- Ball styles and walkouts -------------------------------------------------------------------
// Trails, hats, victory poses, taunts and entrances, bought with eddies. They're looks only: none of
// this ever reaches the fight engine, so nobody can buy a win. fight-extras.js draws all of it.

const cyber = require('./orbit-cyber.js');

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();

// How long one walkout lasts. Both sides of a fight get one.
const WALKOUT_MS = 4500;
const MAX_SONG_AT = 60 * 60;
const NICKNAME = /^[\p{L}\p{N} '’.,!?&_-]{2,28}$/u;

const KINDS = {
    trail: { name: 'Trails', none: 'No trail' },
    hat: { name: 'Hats', none: 'No hat' },
    pose: { name: 'Victory poses', none: 'No pose' },
    taunt: { name: 'Taunts', none: 'No taunt' },
    entrance: { name: 'Walkouts', none: null }
};
const item = (kind, id, name, price, extra = {}) => [`${kind}:${id}`, { kind, id, name, price, ...extra }];
const CATALOG = Object.fromEntries([
    item('trail', 'smoke', 'Smoke', 600),
    item('trail', 'bubbles', 'Bubbles', 900),
    item('trail', 'hearts', 'Hearts', 1000),
    item('trail', 'flame', 'Flame', 1200),
    item('trail', 'frost', 'Frost', 1200),
    item('trail', 'petals', 'Petals', 1500),
    item('trail', 'pixels', 'Pixels', 1500),
    item('trail', 'neon', 'Neon', 2200),
    item('trail', 'stardust', 'Stardust', 2500),
    item('trail', 'rainbow', 'Rainbow', 3000),
    item('trail', 'lightning', 'Lightning', 3500),
    item('trail', 'cash', 'Eddies', 5000),
    item('trail', 'static', 'Static', null, { from: 'The comeback crate' }),
    item('hat', 'party', 'Party hat', 500),
    item('hat', 'propeller', 'Propeller cap', 800),
    item('hat', 'headphones', 'Headphones', 1000),
    item('hat', 'santa', 'Santa hat', 1200),
    item('hat', 'cowboy', 'Cowboy hat', 1500),
    item('hat', 'cat', 'Cat ears', 1500),
    item('hat', 'tophat', 'Top hat', 2000),
    item('hat', 'wizard', 'Wizard hat', 2500),
    item('hat', 'viking', 'Viking helmet', 2500),
    item('hat', 'halo', 'Halo', 3000),
    item('hat', 'horns', 'Horns', 3000),
    item('hat', 'crown', 'Crown', 6000),
    // No price: these only come from somewhere, and `from` says where.
    item('hat', 'hardhat', 'Hard hat', null, { from: 'The last Back Online gift' }),
    item('hat', 'astronaut', 'Space helmet', null, { from: 'Finding every souvenir on ball trips' }),
    item('pose', 'spin', 'Victory spin', 500),
    item('pose', 'bounce', 'Big bounce', 600),
    item('pose', 'dance', 'Shuffle', 1000),
    item('pose', 'backflip', 'Backflip', 1200),
    item('pose', 'giant', 'Giant', 2000),
    item('pose', 'fireworks', 'Fireworks', 3000),
    item('pose', 'disco', 'Disco', 4000),
    item('pose', 'throne', 'Throne', 6000),
    item('taunt', 'tooeasy', 'Too easy.', 300),
    item('taunt', 'next', 'Next!', 300),
    item('taunt', 'sitdown', 'Sit down.', 300),
    item('taunt', 'isthatall', 'Is that all?', 300),
    item('taunt', 'nicetry', 'Nice try!', 300),
    item('taunt', 'goodfight', 'Good fight!', 300),
    item('taunt', 'nottoday', 'Not today.', 300),
    item('taunt', 'feltthat', 'Felt that?', 300),
    item('taunt', 'staydown', 'Stay down.', 300),
    item('taunt', 'whosnext', 'Who’s next?', 300),
    item('entrance', 'spotlight', 'Spotlight', 0),
    item('entrance', 'fog', 'Out of the fog', 1500),
    item('entrance', 'inferno', 'Inferno', 2500),
    item('entrance', 'thunder', 'Thunder', 3000),
    item('entrance', 'glitch', 'Glitch', 3500),
    item('entrance', 'meteor', 'Meteor', 4000),
    item('entrance', 'royal', 'Royal', 5000),
    item('entrance', 'poweron', 'Power on', null, { from: 'Lighting up the whole city' })
]);

function styleStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.ballStyles)) plus.ballStyles = {};
    return plus.ballStyles;
}
function styleOf(state, id) {
    const saved = styleStore(state)[id];
    return plainObject(saved) ? saved : {};
}
const owns = (saved, key) => CATALOG[key]?.price === 0 || (Array.isArray(saved.owned) && saved.owned.includes(key));
// Styles can also be handed out (the comeback event, ball trips). The caller saves.
const has = (state, account, key) => owns(styleOf(state, userId(account)), key);
function grant(state, account, key) {
    const store = styleStore(state), id = userId(account), saved = styleOf(state, id);
    if (!Object.hasOwn(CATALOG, key) || owns(saved, key)) return false;
    store[id] = { ...saved, owned: [...(Array.isArray(saved.owned) ? saved.owned : []), key] };
    return true;
}
const wearing = (saved, kind) => (saved[kind] && owns(saved, `${kind}:${saved[kind]}`) ? saved[kind] : null);

// What a fighter has on, for the people watching. Nothing at all when they wear nothing.
function look(state, account) {
    if (!state?.extras?.plus) return undefined;
    const saved = styleOf(state, userId(account));
    const worn = {};
    for (const kind of ['trail', 'hat', 'pose']) if (wearing(saved, kind)) worn[kind] = wearing(saved, kind);
    const taunt = wearing(saved, 'taunt');
    if (taunt) worn.taunt = CATALOG[`taunt:${taunt}`].name;
    return Object.keys(worn).length ? worn : undefined;
}

// One side's walkout. A pair in a 2v2 walks out together, to the first of them that has a song.
function walkout(state, accounts, fighters, d, records = {}) {
    const styles = accounts.map(account => styleOf(state, userId(account)));
    const lead = styles[0] || {};
    const singer = accounts.findIndex((account, index) => styles[index].song !== false && d.mediaUrl(account, 'music'));
    const nicknames = styles.map(saved => (typeof saved.nickname === 'string' ? saved.nickname : '')).filter(Boolean);
    const won = accounts.reduce((sum, account) => sum + (Number(records[userId(account)]?.wins) || 0), 0);
    const lost = accounts.reduce((sum, account) => sum + (Number(records[userId(account)]?.losses) || 0), 0);
    return {
        fighters: fighters.map(({ username, ball, avatar, style, bot }) => ({ username, ball, avatar, style, bot })),
        entrance: wearing(lead, 'entrance') || 'spotlight',
        nickname: nicknames[0] || '',
        song: singer >= 0 ? { url: d.mediaUrl(accounts[singer], 'music'), at: Number(styles[singer].songAt) || 0 } : null,
        record: { wins: won, losses: lost }
    };
}

function view(state, account, d) {
    const saved = styleOf(state, userId(account));
    const free = account.role === 'developer';
    return {
        kinds: KINDS,
        catalog: Object.entries(CATALOG).map(([key, entry]) => ({ key, ...entry, price: free ? 0 : entry.price, owned: owns(saved, key) })),
        wearing: Object.fromEntries(Object.keys(KINDS).map(kind => [kind, wearing(saved, kind) || (kind === 'entrance' ? 'spotlight' : null)])),
        nickname: saved.nickname || '',
        songAt: Number(saved.songAt) || 0,
        song: saved.song !== false,
        music: d.mediaUrl(account, 'music'),
        avatar: d.mediaUrl(account, 'avatar'),
        seconds: WALKOUT_MS / 1000,
        eddies: cyber.eddies(account)
    };
}

// Changes this member's style, saves, and puts it back if saving fails.
async function change(ctx, edit, { charge = 0 } = {}) {
    const { state, account, deps: d } = ctx;
    const store = styleStore(state), id = userId(account);
    const before = store[id] ? structuredClone(store[id]) : undefined;
    const undo = () => { if (before) store[id] = before; else delete store[id]; };
    if (charge && !cyber.chargeEddies(account, charge)) throw httpError(400, 'You don’t have enough eddies for that.');
    store[id] = { owned: [], ...(before || {}) };
    edit(store[id]);
    try {
        await d.saveExtras(state);
        if (charge) await d.saveAccountsNow([id]);
    } catch (error) {
        undo();
        if (charge) cyber.grantEddies(account, charge);
        throw error;
    }
    if (charge) state.usersCache = null;
}

async function styleRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function buyRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const key = String(body.key || '');
    const entry = Object.hasOwn(CATALOG, key) ? CATALOG[key] : null;
    if (!entry) throw httpError(404, 'That isn’t in the shop.');
    if (entry.price === null && account.role !== 'developer') throw httpError(403, `${entry.name} can’t be bought. It comes from: ${entry.from}.`);
    if (owns(styleOf(state, userId(account)), key)) throw httpError(409, `You already have ${entry.name}.`);
    const price = account.role === 'developer' ? 0 : entry.price;
    if (cyber.eddies(account) < price) throw httpError(400, `${entry.name} costs €$${price.toLocaleString()}. You have €$${cyber.eddies(account).toLocaleString()}.`);
    await change(ctx, saved => {
        saved.owned = [...new Set([...(saved.owned || []), key])];
        saved[entry.kind] = entry.id;
    }, { charge: price });
    d.recordAudit?.(state, { actor: account.username, action: 'style.buy', target: account.username, details: `${entry.name} (€$${price})` });
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function wearRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const kind = String(body.kind || '');
    if (!Object.hasOwn(KINDS, kind)) throw httpError(400, 'Pick something to wear.');
    const id = body.id === null ? null : String(body.id || '');
    if (id !== null) {
        const key = `${kind}:${id}`;
        if (!Object.hasOwn(CATALOG, key)) throw httpError(404, 'That isn’t in the shop.');
        if (!owns(styleOf(state, userId(account)), key)) throw httpError(403, `Buy ${CATALOG[key].name} first.`);
    }
    await change(ctx, saved => { if (id === null) delete saved[kind]; else saved[kind] = id; });
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function walkoutRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const nickname = String(body.nickname ?? '').trim().replace(/\s+/g, ' ');
    if (nickname && !NICKNAME.test(nickname)) throw httpError(400, 'A nickname is 2 to 28 letters, numbers or spaces.');
    if (nickname && d.accountIsMuted(account)) throw httpError(403, 'You can’t change your nickname while muted.');
    const songAt = Math.max(0, Math.min(MAX_SONG_AT, Math.round((Number(body.songAt) || 0) * 10) / 10));
    await change(ctx, saved => {
        if (nickname) saved.nickname = nickname; else delete saved.nickname;
        saved.songAt = songAt;
        if (body.song === false) saved.song = false; else delete saved.song;
    });
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function handle(ctx) {
    const { pathname, deps: d } = ctx;
    if (!pathname.startsWith('/api/style')) return false;
    if (!ctx.account) { d.sendJson(ctx.response, 401, { error: 'Sign in first.' }); return true; }
    const route = { '/api/style': styleRoute, '/api/style/buy': buyRoute, '/api/style/wear': wearRoute, '/api/style/walkout': walkoutRoute }[pathname];
    if (!route) { d.sendJson(ctx.response, 404, { error: 'Not found.' }); return true; }
    try {
        if (await route(ctx) === false) d.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

module.exports = { CATALOG, KINDS, WALKOUT_MS, look, walkout, has, grant, handle };
