'use strict';

// ---- Arenas people build ------------------------------------------------------------------------
// A map is a 12 by 12 grid. Walls and lava fill squares; bumpers and portals sit where four squares
// meet and take up all four. Everything is stored in grid units, so the same map works in the normal
// arena and the bigger 2v2 one. This file knows what a map is, how balls move around on one, and
// which one is up today. Saving, voting and the rest of the routes live in orbit-builder.js.

const GRID = 12;
const LIMITS = { walls: 36, lava: 20, bumpers: 6, portals: 2 };
const EMPTY = '.', WALL = '#', LAVA = '~';
// Two squares wide and six tall on each side. Balls start in here, so nothing can be built on it.
const START = { left: [2, 3], right: [8, 9], top: 3, bottom: 8 };
const PORTAL_GAP = 4;
// A ball is two squares wide. A hair less than that counts as fitting, so it slides through a gap its own size.
const FIT = 0.965;
const BUMPER = 17 / 30;
const DAY = 86400000;
// Votes a map needs before it can be picked, and how many of the best ones take turns.
const VOTES_NEEDED = 3;
const ROTATION = 6;

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const userId = account => account.username.toLowerCase();
const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });
const inStart = (column, row) => row >= START.top && row <= START.bottom && (START.left.includes(column) || START.right.includes(column));
const squaresOf = ([column, row]) => [[column - 1, row - 1], [column, row - 1], [column - 1, row], [column, row]];

// ---- Checking a map ---------------------------------------------------------------------------

// Turns whatever a browser sent into a map, or says what's wrong with it.
function clean(body) {
    const bad = () => { throw httpError(400, 'That arena couldn’t be read. Try again.'); };
    const cells = body?.cells;
    if (typeof cells !== 'string' || cells.length !== GRID * GRID || /[^.#~]/.test(cells)) bad();
    const whole = (list, length, max) => {
        if (!Array.isArray(list) || list.length > max * 4) bad();
        return list.map(item => {
            if (!Array.isArray(item) || item.length !== length || item.some(n => !Number.isInteger(n) || n < 1 || n > GRID - 1)) bad();
            return [...item];
        });
    };
    const bumpers = whole(body.bumpers ?? [], 2, LIMITS.bumpers);
    const portals = whole(body.portals ?? [], 4, LIMITS.portals);
    const count = mark => cells.split(mark).length - 1;
    if (count(WALL) > LIMITS.walls) throw httpError(400, `That’s too many walls. ${LIMITS.walls} is the most.`);
    if (count(LAVA) > LIMITS.lava) throw httpError(400, `That’s too much lava. ${LIMITS.lava} squares is the most.`);
    if (bumpers.length > LIMITS.bumpers) throw httpError(400, `That’s too many bumpers. ${LIMITS.bumpers} is the most.`);
    if (portals.length > LIMITS.portals) throw httpError(400, `That’s too many portals. ${LIMITS.portals} pairs is the most.`);
    const taken = new Set();
    for (let index = 0; index < cells.length; index++) {
        if (cells[index] === EMPTY) continue;
        if (inStart(index % GRID, Math.floor(index / GRID))) throw httpError(400, 'Keep the start areas clear. That’s where the balls come in.');
        taken.add(index);
    }
    for (const spot of [...bumpers, ...portals.flatMap(([a, b, c, d]) => [[a, b], [c, d]])]) {
        for (const [column, row] of squaresOf(spot)) {
            if (inStart(column, row)) throw httpError(400, 'Keep the start areas clear. That’s where the balls come in.');
            if (taken.has(row * GRID + column)) throw httpError(400, 'Two things are on top of each other.');
            taken.add(row * GRID + column);
        }
    }
    if (portals.some(([a, b, c, d]) => Math.hypot(a - c, b - d) < PORTAL_GAP)) throw httpError(400, 'Put the two ends of a portal further apart.');
    if (!taken.size) throw httpError(400, 'It’s empty. Put something in it first.');
    const map = { cells, bumpers, portals };
    if (!reach(map).joined) throw httpError(400, 'The balls can’t get to each other. Leave a gap at least two squares wide, or use a portal.');
    return map;
}

// Every spot a ball can get to from where it starts, on a grid of half squares. Portals count as a way through.
const SPOTS = GRID * 2 + 1;
function reach(map) {
    const open = new Uint8Array(SPOTS * SPOTS), seen = new Uint8Array(SPOTS * SPOTS);
    for (let row = 0; row < SPOTS; row++) {
        for (let column = 0; column < SPOTS; column++) {
            const x = column / 2, y = row / 2;
            if (x < FIT || y < FIT || x > GRID - FIT || y > GRID - FIT) continue;
            if (deepest(map.cells, x, y, FIT)) continue;
            if (map.bumpers.some(([bx, by]) => Math.hypot(bx - x, by - y) < BUMPER + FIT)) continue;
            open[row * SPOTS + column] = 1;
        }
    }
    const at = (x, y) => Math.round(y * 2) * SPOTS + Math.round(x * 2);
    const links = new Map();
    for (const [a, b, c, d] of map.portals) { links.set(at(a, b), at(c, d)); links.set(at(c, d), at(a, b)); }
    const from = at(3, 6), to = at(9, 6), queue = [from];
    seen[from] = 1;
    while (queue.length) {
        const here = queue.pop();
        for (const next of [here - 1, here + 1, here - SPOTS, here + SPOTS, links.get(here)]) {
            if (next === undefined || !open[next] || seen[next]) continue;
            seen[next] = 1;
            queue.push(next);
        }
    }
    return { spots: seen, joined: Boolean(seen[to]) };
}

// The wall square a circle is furthest into, as the way out and how far. In grid units.
function deepest(cells, x, y, radius) {
    let best = null;
    for (let row = Math.max(0, Math.floor(y - radius)); row <= Math.min(GRID - 1, Math.floor(y + radius)); row++) {
        for (let column = Math.max(0, Math.floor(x - radius)); column <= Math.min(GRID - 1, Math.floor(x + radius)); column++) {
            if (cells[row * GRID + column] !== WALL) continue;
            const dx = x - Math.max(column, Math.min(column + 1, x)), dy = y - Math.max(row, Math.min(row + 1, y));
            const distance = Math.hypot(dx, dy);
            if (distance >= radius - 1e-6 || (best && radius - distance <= best.depth)) continue;
            best = distance < 1e-6 ? { inside: true, depth: radius } : { nx: dx / distance, ny: dy / distance, depth: radius - distance };
        }
    }
    return best;
}

const isSame = (a, b) => a.cells === b.cells && String(a.bumpers) === String(b.bumpers) && String(a.portals) === String(b.portals);
// The same map seen in a mirror: left becomes right.
function mirrored(map) {
    const rows = map.cells.match(new RegExp(`.{${GRID}}`, 'g'));
    return {
        ...map,
        cells: rows.map(row => [...row].reverse().join('')).join(''),
        bumpers: map.bumpers.map(([x, y]) => [GRID - x, y]),
        portals: map.portals.map(([a, b, c, d]) => [GRID - a, b, GRID - c, d])
    };
}

// ---- Fighting on one --------------------------------------------------------------------------

// Where the two (or four) balls start. The same spots in grid units whatever size the arena is.
const startX = (team, size) => (team === 0 ? size * 0.25 : size * 0.75);
const startY = (slot, size) => size * (slot === 0 ? 0.36 : 0.64);

// What the fight engine needs from a map, in arena units.
function terrain(map, size) {
    const cell = size / GRID, { spots } = reach(map);
    const wall = (x, y) => map.cells[Math.floor(y / cell) * GRID + Math.floor(x / cell)] === WALL;
    const inside = (x, y) => x >= 0 && y >= 0 && x < size && y < size;

    // Push a circle out of the walls. It reports what it bounced off, and whether it fits at all.
    function settle(x, y, radius) {
        const bounces = [];
        for (let turn = 0; turn < 5; turn++) {
            const hit = deepest(map.cells, x / cell, y / cell, radius / cell);
            if (!hit) return { x, y, bounces, fits: true };
            if (hit.inside) return { x, y, bounces, fits: false };
            x += hit.nx * hit.depth * cell;
            y += hit.ny * hit.depth * cell;
            bounces.push(hit);
        }
        const left = deepest(map.cells, x / cell, y / cell, radius / cell);
        return { x, y, bounces, fits: !left || left.depth * cell < 0.6 };
    }

    // The nearest place a ball can really be, for one that got thrown or teleported somewhere it can't.
    function rescue(ball) {
        let best = null, reachNow = Infinity;
        for (let index = 0; index < spots.length; index++) {
            if (!spots[index]) continue;
            const x = (index % SPOTS) * cell / 2, y = Math.floor(index / SPOTS) * cell / 2;
            const distance = (x - ball.x) ** 2 + (y - ball.y) ** 2;
            if (distance < reachNow) { best = [x, y]; reachNow = distance; }
        }
        if (best) [ball.x, ball.y] = best;
    }
    // Is it somewhere it could have rolled to? Looks at the few spots around it.
    function lost(ball) {
        const column = Math.floor(ball.x / cell * 2), row = Math.floor(ball.y / cell * 2);
        for (let r = row - 1; r <= row + 2; r++) {
            for (let c = column - 1; c <= column + 2; c++) {
                if (r >= 0 && c >= 0 && r < SPOTS && c < SPOTS && spots[r * SPOTS + c]) return false;
            }
        }
        return true;
    }

    return {
        cell, wall, inside,
        bumpers: map.bumpers.map(([x, y]) => ({ x: x * cell, y: y * cell, r: BUMPER * cell })),
        portals: map.portals.flatMap(([a, b, c, d]) => {
            const one = { x: a * cell, y: b * cell }, two = { x: c * cell, y: d * cell };
            one.to = two;
            two.to = one;
            return [one, two];
        }),
        // Keeps a ball out of the walls. Returns true when it bounced.
        walls(ball) {
            // Big balls bounce off a gap that's too small for them. One that's already in there (a Titan
            // that grew, say) gets to squeeze along it until it's out.
            let result = settle(ball.x, ball.y, ball.r);
            if (!result.fits && ball.r > FIT * cell) result = settle(ball.x, ball.y, FIT * cell);
            if (result.fits) { ball.x = result.x; ball.y = result.y; }
            if (!result.fits || lost(ball)) { rescue(ball); return false; }
            for (const { nx, ny } of result.bounces) {
                const along = ball.vx * nx + ball.vy * ny;
                if (along < 0) { ball.vx -= 2 * along * nx; ball.vy -= 2 * along * ny; }
            }
            return result.bounces.length > 0;
        },
        // Standing in lava counts from a little way outside the square, so a ball can't tiptoe past it.
        burning(ball) {
            const x = ball.x / cell, y = ball.y / cell, near = (ball.r / cell) * 0.3;
            for (let row = Math.max(0, Math.floor(y - near)); row <= Math.min(GRID - 1, Math.floor(y + near)); row++) {
                for (let column = Math.max(0, Math.floor(x - near)); column <= Math.min(GRID - 1, Math.floor(x + near)); column++) {
                    if (map.cells[row * GRID + column] !== LAVA) continue;
                    if (Math.hypot(x - Math.max(column, Math.min(column + 1, x)), y - Math.max(row, Math.min(row + 1, y))) <= near) return true;
                }
            }
            return false;
        }
    };
}

// ---- Which one is up today --------------------------------------------------------------------

function mapStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.arenas)) plus.arenas = {};
    const store = plus.arenas;
    if (!Array.isArray(store.items)) store.items = [];
    return store;
}
const makerName = (state, item) => state.accounts.get(item.by)?.username || item.by;
// Just the map and who made it: what a fight, a card or a saved replay needs.
const snapshot = (state, item) => ({ id: item.id, name: item.name, by: makerName(state, item), cells: item.cells, bumpers: item.bumpers, portals: item.portals });

const makerGone = (state, item) => { const maker = state.accounts.get(item.by); return !maker || Boolean(maker.banned); };
function best(state) {
    return mapStore(state).items
        .filter(item => !item.ghost && !makerGone(state, item) && item.votes.length >= VOTES_NEEDED)
        .sort((a, b) => b.votes.length - a.votes.length || a.at - b.at)
        .slice(0, ROTATION);
}
// Every other day the arena of the day is one somebody built. It's picked once and kept, so votes
// and edits during the day don't change it. If nothing had enough votes yet, the first that gets there goes up.
const buildersDay = now => Math.floor(now / DAY) % 2 === 0;
function mapOfDay(state, now = Date.now()) {
    if (!state?.extras?.plus || !buildersDay(now)) return null;
    const store = mapStore(state), day = Math.floor(now / DAY);
    if (store.day === day && store.today) {
        const up = store.items.find(item => item.id === store.today.id);
        if (up && !makerGone(state, up)) return store.today;
    }
    if (!store.items.length) return null;
    const pick = best(state).sort((a, b) => (a.lastDay || 0) - (b.lastDay || 0) || b.votes.length - a.votes.length)[0];
    if (!pick) return null;
    pick.lastDay = day;
    store.day = day;
    store.today = { ...snapshot(state, pick), votes: pick.votes.length };
    return store.today;
}
// Taken down: it can't stay up as today's either.
function forget(state, id) {
    const store = mapStore(state);
    store.items = store.items.filter(item => item.id !== id);
    if (store.today?.id === id) store.today = null;
}

// Something made while ghosted only ever shows up for the person who made it.
const canSee = (item, account) => !item.ghost || item.by === userId(account);
// The short list for "where should this fight happen": yours, then the best of everyone else's.
function choices(state, account) {
    const store = mapStore(state), me = userId(account);
    const mine = store.items.filter(item => item.by === me);
    const others = store.items.filter(item => item.by !== me && canSee(item, account) && !makerGone(state, item) && !account.blockedUsers?.includes(item.by))
        .sort((a, b) => b.votes.length - a.votes.length || b.at - a.at).slice(0, 20);
    return [...mine, ...others].map(item => ({ id: item.id, name: item.name, by: makerName(state, item), mine: item.by === me }));
}
// The arena someone picked for a fight. In a fight others will see, one made while ghosted is left out.
function pick(state, account, id, { open = true } = {}) {
    if (!id) return null;
    const item = mapStore(state).items.find(entry => entry.id === String(id));
    if (!item || !canSee(item, account)) throw httpError(404, 'That arena is gone. Pick another one.');
    return item.ghost && open ? null : snapshot(state, item);
}

module.exports = { GRID, LIMITS, START, PORTAL_GAP, VOTES_NEEDED, ROTATION, DAY, clean, reach, mirrored, isSame, terrain, startX, startY, mapStore, snapshot, makerName, makerGone, best, canSee, choices, pick, buildersDay, mapOfDay, forget };
