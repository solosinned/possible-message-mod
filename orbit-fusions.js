'use strict';

// ---- Secret fusions -------------------------------------------------------------------------
// Some mixes in the fusion lab make a ball with an ability nothing else has. This file holds what
// each secret is and what it does in a fight. It does NOT hold the recipes: the source is public,
// so each server picks its own exact mix at random (one ball from each pool below) and keeps it
// with its saved data. The riddles are all anyone gets to go on.
//
// Kinds of object they add to a fight (fight-extras.js draws each one):
//   120 geyser   121 totality   122 stampede   123 golden bullet   124 tentacle
//   125 superstorm   126 war gear   127 chimera breath   128 chimera venom   129 burst ring

const crypto = require('node:crypto');

const SECRETS = {
    geyser: {
        name: 'Geyser', icon: '♨️', color: '#3fb6c9', ability: 'x-geyser',
        riddle: 'Heat and cold were never meant to share a shell.',
        blurb: 'Boiling water bursts out of the floor under the enemy and throws them into the air.',
        pools: [['volcano', 'phoenix', 'firework'], ['frost', 'snowball']]
    },
    totality: {
        name: 'Totality', icon: '🌑', color: '#3a2f6b', ability: 'x-totality',
        riddle: 'Something that shines, swallowed by something that lives off others.',
        blurb: 'Blacks out the arena. Anyone caught in its corona is drained to heal it.',
        pools: [['sunflower', 'firework', 'comet'], ['leech', 'bandit', 'mirage']]
    },
    stampede: {
        name: 'Stampede', icon: '🐃', color: '#8d5a34', ability: 'x-stampede',
        riddle: 'An animal, and a beat for the herd to run to.',
        blurb: 'Calls a ghost herd that charges from wall to wall and tramples whoever is in the way.',
        pools: [['bull', 'hedgehog', 'turtle', 'frog'], ['drummer', 'titan']]
    },
    goldshot: {
        name: 'Golden Shot', icon: '🏆', color: '#d9a92b', ability: 'x-goldshot',
        riddle: 'Pure luck, held in a very steady hand.',
        blurb: 'Fires a golden bullet that bounces off the walls and hits harder with every bounce.',
        pools: [['gambler', 'eightball'], ['sniper', 'archer', 'boomerang']]
    },
    kraken: {
        name: 'Kraken', icon: '🐙', color: '#1f6f78', ability: 'x-kraken',
        riddle: 'Something from the water, and something that will not let go.',
        blurb: 'Tentacles come up through the floor, grab the enemy and squeeze.',
        pools: [['shark', 'turtle', 'frog'], ['grappler', 'spider', 'tar']]
    },
    superstorm: {
        name: 'Superstorm', icon: '⛈️', color: '#4f6fae', ability: 'x-superstorm',
        riddle: 'Wind to spin it, a pull to feed it, and thunder to finish it. Three go in.',
        blurb: 'Grows a hurricane that drags everyone around in circles while lightning strikes inside it.',
        pools: [['twister', 'snowball'], ['magnet', 'comet'], ['drummer', 'firework']]
    },
    warmachine: {
        name: 'War Machine', icon: '⚙️', color: '#7d7468', ability: 'x-warmachine',
        riddle: 'Teeth, a chain and black powder. Three go in.',
        blurb: 'Rolls out giant gears that bounce around the arena and grind through anything they touch.',
        pools: [['buzzsaw', 'blade'], ['wrecker', 'grappler'], ['bomber', 'sapper']]
    },
    chimera: {
        name: 'Chimera', icon: '🐲', color: '#a8324a', ability: 'x-chimera',
        riddle: 'Five beasts, one heart. Only animals will do.',
        blurb: 'Three heads take turns: one breathes fire, one spits venom and one rams.',
        pools: [['spider', 'hive'], ['bandit', 'bull'], ['hedgehog', 'turtle'], ['parrot', 'phoenix'], ['frog', 'shark']]
    }
};
const IDS = Object.keys(SECRETS);
const ABILITIES = new Set(IDS.map(id => SECRETS[id].ability));

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const keyOf = parts => [...parts].sort().join('+');

// This server's own recipes, picked the first time anyone needs them and never changed after that.
// Returns true in `made` when there is something new to save.
function secretStore(plus) {
    if (!plainObject(plus.secretFusions)) plus.secretFusions = {};
    const store = plus.secretFusions;
    if (!plainObject(store.recipes)) store.recipes = {};
    if (!plainObject(store.found)) store.found = {};
    for (const id of IDS) {
        const pools = SECRETS[id].pools;
        const kept = store.recipes[id];
        if (Array.isArray(kept) && kept.length === pools.length && kept.every((ball, slot) => pools[slot].includes(ball))) continue;
        const taken = new Set(IDS.filter(other => other !== id && Array.isArray(store.recipes[other])).map(other => keyOf(store.recipes[other])));
        for (let tries = 0; tries < 200; tries++) {
            const recipe = pools.map(pool => pool[crypto.randomInt(pool.length)]);
            if (new Set(recipe).size !== recipe.length || taken.has(keyOf(recipe))) continue;
            store.recipes[id] = recipe;
            break;
        }
    }
    return store;
}

// Which secret these exact balls make, if any.
function secretFor(plus, parts) {
    const store = secretStore(plus);
    const key = keyOf(parts);
    return IDS.find(id => store.recipes[id] && keyOf(store.recipes[id]) === key) || null;
}

// How close a mix came: the most balls it shares with any one secret nobody here has made yet,
// counting only secrets it could still grow into. It never says which balls, or which secret.
function nearMiss(plus, parts, known = new Set()) {
    const store = secretStore(plus);
    let best = 0;
    for (const id of IDS) {
        const recipe = store.recipes[id];
        if (!recipe || known.has(id) || recipe.length < parts.length) continue;
        best = Math.max(best, parts.filter(ball => recipe.includes(ball)).length);
    }
    return best;
}

// ---- What each one does in a fight ------------------------------------------------------------

function createKit(api) {
    const { STEP, SIZE, balls, objects, random, time, damage, enemiesOf, spark, inset } = api;
    const ready = (ball, key, seconds, first = seconds) => {
        const clocks = ball.secret;
        if (clocks[key] === undefined) clocks[key] = seconds - first;
        clocks[key] += STEP;
        if (clocks[key] < seconds) return false;
        clocks[key] = 0;
        return true;
    };
    const near = (a, b, reach) => Math.hypot(a.x - b.x, a.y - b.y) < reach;
    const away = (from, to, seconds) => {
        const d = Math.hypot(to.x - from.x, to.y - from.y) || 1;
        to.vx = (to.x - from.x) / d;
        to.vy = (to.y - from.y) / d;
        to.yankUntil = Math.max(to.yankUntil || 0, time() + seconds);
    };
    const stun = (ball, seconds) => { ball.stunnedUntil = Math.max(ball.stunnedUntil, time() + seconds); };
    const inside = value => Math.max(24 + inset(), Math.min(SIZE - 24 - inset(), value));
    const ring = (x, y, radius, look) => objects.push({ kind: 129, x, y, radius, look, life: 0.45 });
    const owned = (ball, kind) => objects.filter(object => object.kind === kind && object.owner === ball.index).length;
    for (const ball of balls) ball.secret = {};

    // Abilities on a clock, run once a step for each fighter that is up.
    const step = (ball, enemy) => {
        const has = ball.has;
        if (has.has('x-geyser') && ready(ball, 'geyser', 4.3, 2)) {
            // One right where the enemy is heading, two more around it.
            for (let vent = 0; vent < 3; vent++) {
                const turn = random() * Math.PI * 2, off = vent ? 46 + random() * 34 : 0;
                objects.push({ kind: 120, owner: ball.index, x: inside(enemy.x + enemy.vx * 0.45 + Math.cos(turn) * off), y: inside(enemy.y + enemy.vy * 0.45 + Math.sin(turn) * off), age: -0.12 * vent, life: 1, struck: new Set() });
            }
        }
        if (has.has('x-totality') && ready(ball, 'totality', 6.8, 3)) {
            objects.push({ kind: 121, owner: ball.index, x: ball.x, y: ball.y, life: 2.6, tick: 0 });
        }
        if (has.has('x-stampede') && ready(ball, 'stampede', 5.4, 2.4)) {
            // The herd comes from the wall behind the caller and runs at the enemy's side.
            const across = Math.abs(enemy.x - ball.x) >= Math.abs(enemy.y - ball.y);
            const way = (across ? enemy.x - ball.x : enemy.y - ball.y) >= 0 ? 1 : -1;
            const line = across ? enemy.y : enemy.x;
            for (let beast = 0; beast < 5; beast++) {
                const lane = inside(line + (beast - 2) * 44 + (random() - 0.5) * 14);
                const start = (way > 0 ? -20 : SIZE + 20) - way * (Math.abs(beast - 2) * 26 + random() * 18);
                objects.push({ kind: 122, owner: ball.index, x: across ? start : lane, y: across ? lane : start, vx: across ? way * 400 : 0, vy: across ? 0 : way * 400, life: 2, struck: new Set() });
            }
        }
        if (has.has('x-goldshot') && ready(ball, 'goldshot', 3.7, 1.8)) {
            const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.9;
            objects.push({ kind: 123, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 500, vy: Math.sin(aim) * 500, bounces: 0, life: 4 });
            ring(ball.x, ball.y, ball.r + 12, 1);
        }
        if (has.has('x-kraken') && ready(ball, 'kraken', 4.8, 2.2)) {
            for (const other of enemiesOf(ball).slice(0, 2)) {
                objects.push({ kind: 124, owner: ball.index, x: inside(other.x + other.vx * 0.4), y: inside(other.y + other.vy * 0.4), age: 0, life: 1, held: null, tick: 0 });
            }
        }
        if (has.has('x-superstorm') && ready(ball, 'superstorm', 7.6, 2.6)) {
            objects.push({ kind: 125, owner: ball.index, x: (ball.x + SIZE / 2) / 2, y: (ball.y + SIZE / 2) / 2, life: 3.4, tick: 0, bolt: 0 });
        }
        if (has.has('x-warmachine') && owned(ball, 126) < 3 && ready(ball, 'warmachine', 3.4, 1.2)) {
            const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.7;
            objects.push({ kind: 126, owner: ball.index, x: inside(ball.x), y: inside(ball.y), vx: Math.cos(aim) * 235, vy: Math.sin(aim) * 235, turn: 0, life: 4.4, grind: {} });
        }
        if (has.has('x-chimera')) {
            const heads = ball.secret;
            if (ready(ball, 'chimera', 3, 1.6)) {
                heads.head = ((heads.head ?? -1) + 1) % 3;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                if (heads.head === 0) objects.push({ kind: 127, owner: ball.index, x: ball.x, y: ball.y, angle: aim, life: 0.9, tick: 0 });
                else if (heads.head === 1) {
                    for (let glob = -1; glob <= 1; glob++) objects.push({ kind: 128, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim + glob * 0.24) * 300, vy: Math.sin(aim + glob * 0.24) * 300, life: 1.7 });
                } else {
                    ball.vx = Math.cos(aim); ball.vy = Math.sin(aim);
                    ball.dashUntil = time() + 0.5;
                    heads.ram = time() + 0.5;
                    ring(ball.x, ball.y, ball.r + 18, 2);
                }
            }
            if (heads.ram > time()) {
                const struck = enemiesOf(ball).find(other => near(ball, other, ball.r + other.r + 4));
                if (struck) {
                    heads.ram = 0;
                    damage(struck, 6, ball, 'ram');
                    away(ball, struck, 0.3);
                    ring((ball.x + struck.x) / 2, (ball.y + struck.y) / 2, 46, 2);
                }
            }
        }
    };

    // Moves one of these objects along by a step.
    const move = (object, owner) => {
        const up = owner && owner.hp > 0;
        const foes = owner ? enemiesOf(owner) : [];
        if (object.kind === 120) {
            object.age += STEP;
            object.life = object.age >= 1.25 ? 0 : 1;
            if (object.age >= 0.7 && object.age < 1.1) {
                for (const enemy of foes) {
                    if (object.struck.has(enemy.index) || !near(object, enemy, 24 + enemy.r)) continue;
                    object.struck.add(enemy.index);
                    if (damage(enemy, 2.1, owner, 'geyser') > 0) stun(enemy, 0.26);
                }
            }
        } else if (object.kind === 121) {
            object.life = up ? object.life - STEP : 0;
            object.x = owner.x;
            object.y = owner.y;
            object.tick += STEP;
            if (object.tick >= 0.25) {
                object.tick = 0;
                for (const enemy of foes) {
                    if (!near(object, enemy, 104 + enemy.r)) continue;
                    const taken = damage(enemy, 1.6, owner, 'totality');
                    if (taken > 0) owner.hp = Math.min(owner.maxHp, owner.hp + taken * 0.5);
                }
            }
        } else if (object.kind === 122) {
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            const gone = (object.vx > 0 && object.x > SIZE + 30) || (object.vx < 0 && object.x < -30) || (object.vy > 0 && object.y > SIZE + 30) || (object.vy < 0 && object.y < -30);
            object.life = gone ? 0 : 1;
            for (const enemy of foes) {
                if (object.struck.has(enemy.index) || !near(object, enemy, 15 + enemy.r)) continue;
                object.struck.add(enemy.index);
                if (damage(enemy, 3.2, owner, 'stampede') <= 0) continue;
                enemy.vx = object.vx; enemy.vy = object.vy;
                enemy.yankUntil = Math.max(enemy.yankUntil || 0, time() + 0.12);
                spark(enemy.x, enemy.y);
            }
        } else if (object.kind === 123) {
            object.life -= STEP;
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            const low = 5 + inset(), high = SIZE - 5 - inset();
            if (object.x < low || object.x > high || object.y < low || object.y > high) {
                object.x = Math.max(low, Math.min(high, object.x));
                object.y = Math.max(low, Math.min(high, object.y));
                object.bounces++;
                spark(object.x, object.y);
                // Each bounce turns it back towards an enemy, but never perfectly.
                const target = foes[0];
                const aim = target ? Math.atan2(target.y - object.y, target.x - object.x) + (random() - 0.5) * 0.85 : random() * Math.PI * 2;
                object.vx = Math.cos(aim) * 500; object.vy = Math.sin(aim) * 500;
                if (object.bounces > 5) object.life = 0;
            }
            const struck = foes.find(enemy => near(object, enemy, enemy.r + 4));
            if (struck && object.life > 0) {
                damage(struck, 3.4 + 1.3 * object.bounces, owner, 'goldshot');
                ring(object.x, object.y, 22 + 7 * object.bounces, 1);
                object.life = 0;
            }
        } else if (object.kind === 124) {
            object.age += STEP;
            if (!up) object.life = 0;
            if (object.age >= 0.6 && !object.held && object.age < 0.8) {
                const caught = foes.find(enemy => near(object, enemy, 26 + enemy.r));
                if (caught) { object.held = caught; stun(caught, 0.85); }
            }
            if (object.held) {
                object.tick += STEP;
                if (object.held.hp <= 0) object.held = null;
                else if (object.tick >= 0.33) { object.tick = 0; damage(object.held, 2.4, owner, 'kraken'); }
            }
            if (object.age >= (object.held ? 1.7 : 1.05)) object.life = 0;
        } else if (object.kind === 125) {
            object.life = up ? object.life - STEP : 0;
            object.tick += STEP;
            object.bolt += STEP;
            const reach = 150;
            for (const enemy of foes) {
                const dx = object.x - enemy.x, dy = object.y - enemy.y, d = Math.hypot(dx, dy) || 1;
                if (d > reach) continue;
                // Round and round, and slowly in.
                const speed = Math.hypot(enemy.vx, enemy.vy) || 1;
                enemy.vx += ((-dy / d) * 0.9 + (dx / d) * 0.5) * speed * 6 * STEP;
                enemy.vy += ((dx / d) * 0.9 + (dy / d) * 0.5) * speed * 6 * STEP;
                if (object.tick >= 0.35) damage(enemy, 1.25, owner, 'superstorm');
            }
            if (object.tick >= 0.35) object.tick = 0;
            if (object.bolt >= 0.85) {
                object.bolt = 0;
                const enemy = foes.find(other => near(object, other, reach));
                if (enemy) {
                    objects.push({ kind: 6, x: object.x, y: object.y, x2: enemy.x, y2: enemy.y, life: 0.2 });
                    damage(enemy, 2.2, owner, 'superstorm');
                }
            }
        } else if (object.kind === 126) {
            object.life -= STEP;
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            object.turn += 7 * STEP;
            const low = 22 + inset(), high = SIZE - 22 - inset();
            if (object.x < low || object.x > high) { object.x = Math.max(low, Math.min(high, object.x)); object.vx *= -1; }
            if (object.y < low || object.y > high) { object.y = Math.max(low, Math.min(high, object.y)); object.vy *= -1; }
            for (const enemy of foes) {
                if ((object.grind[enemy.index] || 0) > time() || !near(object, enemy, 22 + enemy.r)) continue;
                object.grind[enemy.index] = time() + 0.28;
                damage(enemy, 3.2, owner, 'warmachine');
                spark((object.x + enemy.x) / 2, (object.y + enemy.y) / 2);
            }
        } else if (object.kind === 127) {
            object.life = up ? object.life - STEP : 0;
            object.x = owner.x;
            object.y = owner.y;
            const prey = foes[0];
            if (prey) {
                // The head follows its prey, but only so fast.
                const want = Math.atan2(prey.y - owner.y, prey.x - owner.x);
                const off = Math.atan2(Math.sin(want - object.angle), Math.cos(want - object.angle));
                object.angle += Math.max(-1.6 * STEP, Math.min(1.6 * STEP, off));
            }
            object.tick += STEP;
            if (object.tick >= 0.15) {
                object.tick = 0;
                for (const enemy of foes) {
                    const d = Math.hypot(enemy.x - object.x, enemy.y - object.y);
                    const off = Math.abs(Math.atan2(Math.sin(Math.atan2(enemy.y - object.y, enemy.x - object.x) - object.angle), Math.cos(Math.atan2(enemy.y - object.y, enemy.x - object.x) - object.angle)));
                    if (d > 150 + enemy.r || off > 0.42 + enemy.r / Math.max(60, d)) continue;
                    if (damage(enemy, 1.1, owner, 'breath') > 0) { enemy.burnUntil = Math.max(enemy.burnUntil, time() + 1.2); enemy.burnBy = owner; }
                }
            }
        } else if (object.kind === 128) {
            object.life -= STEP;
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            if (object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE) object.life = 0;
            const struck = foes.find(enemy => near(object, enemy, enemy.r + 7));
            if (struck && object.life > 0) {
                object.life = 0;
                if (damage(struck, 1.9, owner, 'venom') > 0) { struck.poisonStacks = Math.min(5, (struck.poisonStacks || 0) + 1); struck.poisonUntil = time() + 3; struck.poisonBy = owner; }
            }
        } else object.life -= STEP;
    };

    const encode = object => {
        const x = Math.round(object.x), y = Math.round(object.y), life = Math.round(Math.max(0, object.life) * 100);
        switch (object.kind) {
            case 120: return [120, x, y, Math.round(object.age * 100)];
            case 121: return [121, x, y, life, object.owner];
            case 122: return [122, x, y, object.vx ? (object.vx > 0 ? 0 : 2) : object.vy > 0 ? 1 : 3];
            case 123: return [123, x, y, Math.round(Math.atan2(object.vy, object.vx) * 100), object.bounces];
            case 124: return [124, x, y, Math.round(object.age * 100), object.held ? 1 : 0];
            case 126: return [126, x, y, Math.round(object.turn * 100), life];
            case 127: return [127, x, y, Math.round(object.angle * 100), life];
            case 128: return [128, x, y, Math.round(Math.atan2(object.vy, object.vx) * 100)];
            case 129: return [129, x, y, life, Math.round(object.radius), object.look];
            default: return [object.kind, x, y, life];
        }
    };

    return { step, move, encode };
}

module.exports = { SECRETS, IDS, ABILITIES, secretStore, secretFor, nearMiss, createKit };
