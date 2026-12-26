'use strict';

// ---- 2v2 combo moves --------------------------------------------------------------------------
// In a 2v2, each pair shares a combo meter. It fills over time and faster when they land hits.
// Once it's full and both are up, they pull off a move together. Which one depends on how the two
// balls fight: brawlers get in close, shooters keep their distance, tricksters mess with people.
//
// Kinds of object it adds to a fight (fight-extras.js draws each one):
//   140 link between partners   141 crossfire beam   142 impact ring   143 cage
//   144 falling star   145 the move's name   146 wheel

const STYLE = {
    brawler: ['blade', 'thorn', 'titan', 'comet', 'leech', 'gambler', 'eightball', 'drummer', 'shark', 'bull', 'bandit', 'snowball', 'hedgehog', 'phoenix', 'medic', 'wrecker', 'guardian', 'turtle'],
    shooter: ['archer', 'bomber', 'boomerang', 'volcano', 'sniper', 'firework', 'sunflower', 'buzzsaw', 'splitter', 'hive', 'sapper'],
    trickster: ['magnet', 'frost', 'grappler', 'tar', 'spider', 'twister', 'mirage', 'parrot', 'frog']
};
const STYLE_OF = Object.fromEntries(Object.entries(STYLE).flatMap(([style, ids]) => ids.map(id => [id, style])));

const COMBOS = {
    slingshot: { name: 'Slingshot', icon: '🌀', pair: ['brawler', 'brawler'], blurb: 'They grab each other, spin up and launch themselves at the enemy.' },
    crossfire: { name: 'Crossfire', icon: '⚡', pair: ['shooter', 'shooter'], blurb: 'They take opposite sides and sweep a beam between them.' },
    lockdown: { name: 'Lockdown', icon: '⛓️', pair: ['trickster', 'trickster'], blurb: 'They trap an enemy in a cage and close in on it.' },
    fastball: { name: 'Fastball', icon: '💥', pair: ['brawler', 'shooter'], blurb: 'The shooter throws the brawler like a cannonball.' },
    wheel: { name: 'Death Wheel', icon: '🛞', pair: ['brawler', 'trickster'], blurb: 'They lock together and roll through everyone.' },
    starfall: { name: 'Starfall', icon: '🌠', pair: ['shooter', 'trickster'], blurb: 'They go back to back and call stars down on the enemy.' }
};
const COMBO_IDS = Object.keys(COMBOS);

// A hybrid fights like the first ball that went into it.
const styleOf = (type, BALLS) => STYLE_OF[BALLS?.[type]?.hybrid?.[0] || type] || 'brawler';
function comboFor(first, second, BALLS) {
    const pair = [styleOf(first, BALLS), styleOf(second, BALLS)].sort().join('+');
    return COMBO_IDS.find(id => [...COMBOS[id].pair].sort().join('+') === pair);
}

function segmentGap(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

function createKit(api) {
    const { STEP, SIZE, BALLS, balls, objects, random, time, damage, alive, spark, inset } = api;
    const teams = [0, 1].map(team => {
        const pair = balls.filter(ball => ball.team === team);
        const id = comboFor(pair[0].type, (pair[1] || pair[0]).type, BALLS);
        return { team, pair, id, meter: 0, move: null, count: 0 };
    });
    const foesOf = team => balls.filter(ball => ball.team !== team && alive(ball));
    const inside = (value, r = 30) => Math.max(r + inset(), Math.min(SIZE - r - inset(), value));
    const ring = (x, y, radius, team) => objects.push({ kind: 142, x, y, radius, team, life: 0.5 });
    const away = (from, to, seconds) => {
        const d = Math.hypot(to.x - from.x, to.y - from.y) || 1;
        to.vx = (to.x - from.x) / d; to.vy = (to.y - from.y) / d;
        to.yankUntil = Math.max(to.yankUntil || 0, time() + seconds);
    };
    const slide = (ball, x, y, share) => { ball.x += (inside(x, ball.r) - ball.x) * share; ball.y += (inside(y, ball.r) - ball.y) * share; };
    const closest = (from, list) => list.reduce((best, ball) => (!best || Math.hypot(ball.x - from.x, ball.y - from.y) < Math.hypot(best.x - from.x, best.y - from.y) ? ball : best), null);
    const middle = list => ({ x: list.reduce((sum, ball) => sum + ball.x, 0) / list.length, y: list.reduce((sum, ball) => sum + ball.y, 0) / list.length });

    const begin = side => {
        const [a, b] = side.pair;
        side.meter = 0;
        side.count++;
        // The brawler (or, failing that, the first one) goes first in the moves where it matters.
        const order = side.id === 'fastball' && styleOf(a.type, BALLS) !== 'brawler' ? [b, a] : [a, b];
        side.move = { t: 0, a: order[0], b: order[1], data: {} };
        objects.push({ kind: 145, x: SIZE / 2, y: SIZE / 2, team: side.team, combo: COMBO_IDS.indexOf(side.id), life: 1.5 });
        side.move.link = { kind: 140, x: a.x, y: a.y, x2: b.x, y2: b.y, team: side.team, life: 1 };
        objects.push(side.move.link);
    };
    const finish = side => {
        const { a, b, link } = side.move;
        link.life = 0;
        side.move = null;
        for (const ball of [a, b]) {
            ball.comboUntil = 0;
            const turn = random() * Math.PI * 2;
            ball.vx = Math.cos(turn); ball.vy = Math.sin(turn);
        }
    };

    const MOVES = {
        // Two brawlers: spin up, then both fly at an enemy.
        slingshot(side, m, foes) {
            const { a, b, data } = m;
            if (m.t < 0.85) {
                data.mid ||= middle([a, b]);
                data.mid.x = inside(data.mid.x, 66); data.mid.y = inside(data.mid.y, 66);
                data.turn = (data.turn ?? Math.atan2(a.y - b.y, a.x - b.x)) + (4 + m.t * 26) * STEP;
                const share = Math.min(1, m.t * 6);
                slide(a, data.mid.x + Math.cos(data.turn) * 34, data.mid.y + Math.sin(data.turn) * 34, share);
                slide(b, data.mid.x - Math.cos(data.turn) * 34, data.mid.y - Math.sin(data.turn) * 34, share);
                return false;
            }
            data.shots ||= [a, b].map((ball, n) => ({ ball, prey: foes[n % foes.length], done: false }));
            for (const shot of data.shots) {
                if (shot.done || !alive(shot.ball)) continue;
                if (!alive(shot.prey)) shot.prey = closest(shot.ball, foes);
                if (!shot.prey) { shot.done = true; continue; }
                const d = Math.hypot(shot.prey.x - shot.ball.x, shot.prey.y - shot.ball.y) || 1;
                shot.ball.x += ((shot.prey.x - shot.ball.x) / d) * 780 * STEP;
                shot.ball.y += ((shot.prey.y - shot.ball.y) / d) * 780 * STEP;
                if (d < shot.ball.r + shot.prey.r + 14) {
                    shot.done = true;
                    damage(shot.prey, 11, shot.ball, 'combo');
                    away(shot.ball, shot.prey, 0.28);
                    ring((shot.ball.x + shot.prey.x) / 2, (shot.ball.y + shot.prey.y) / 2, 54, side.team);
                }
            }
            return data.shots.every(shot => shot.done) || m.t > 1.9;
        },
        // Two shooters: opposite sides, one beam, sweeping round.
        crossfire(side, m, foes) {
            const { a, b, data } = m;
            const target = middle(foes);
            data.x = data.x === undefined ? target.x : data.x + (target.x - data.x) * 1.6 * STEP;
            data.y = data.y === undefined ? target.y : data.y + (target.y - data.y) * 1.6 * STEP;
            data.turn = (data.turn ?? Math.atan2(a.y - target.y, a.x - target.x)) + (m.t > 0.5 ? 1.5 : 0) * STEP;
            const reach = 150, share = Math.min(1, m.t * 3);
            slide(a, data.x + Math.cos(data.turn) * reach, data.y + Math.sin(data.turn) * reach, share);
            slide(b, data.x - Math.cos(data.turn) * reach, data.y - Math.sin(data.turn) * reach, share);
            if (m.t < 0.55) return false;
            if (!data.beam) { data.beam = { kind: 141, team: side.team, life: 1 }; objects.push(data.beam); data.tick = 0; }
            Object.assign(data.beam, { x: a.x, y: a.y, x2: b.x, y2: b.y });
            data.tick += STEP;
            if (data.tick >= 0.16) {
                data.tick = 0;
                for (const foe of foes) {
                    if (segmentGap(foe.x, foe.y, a.x, a.y, b.x, b.y) > foe.r + 9) continue;
                    damage(foe, 5.2, random() < 0.5 ? a : b, 'combo');
                    spark(foe.x, foe.y);
                }
            }
            if (m.t < 2.1) return false;
            data.beam.life = 0;
            return true;
        },
        // Two tricksters: cage one, then squeeze.
        lockdown(side, m, foes) {
            const { a, b, data } = m;
            data.prey ||= closest(middle([a, b]), foes);
            if (!data.prey || !alive(data.prey)) { if (data.cage) data.cage.life = 0; return true; }
            data.turn = (data.turn ?? 0) + 3.4 * STEP;
            const reach = 74 - Math.min(16, m.t * 8), share = Math.min(1, m.t * 4);
            slide(a, data.prey.x + Math.cos(data.turn) * reach, data.prey.y + Math.sin(data.turn) * reach, share);
            slide(b, data.prey.x - Math.cos(data.turn) * reach, data.prey.y - Math.sin(data.turn) * reach, share);
            if (m.t < 0.4) return false;
            if (!data.cage) { data.cage = { kind: 143, x: data.prey.x, y: data.prey.y, team: side.team, life: 1.7 }; objects.push(data.cage); data.tick = 0; }
            data.prey.stunnedUntil = Math.max(data.prey.stunnedUntil, time() + 0.1);
            data.tick += STEP;
            if (data.tick >= 0.27) { data.tick = 0; damage(data.prey, 3.6, a, 'combo'); }
            if (m.t < 2.05) return false;
            data.cage.life = 0;
            ring(data.prey.x, data.prey.y, 60, side.team);
            return true;
        },
        // A brawler and a shooter: wind up, throw.
        fastball(side, m, foes) {
            const { a, b, data } = m;
            data.prey = data.prey && alive(data.prey) ? data.prey : closest(b, foes);
            if (!data.prey) return true;
            const aim = Math.atan2(data.prey.y - b.y, data.prey.x - b.x);
            if (m.t < 0.8) {
                // Pulled back like an arrow on a string.
                const pull = m.t < 0.45 ? 44 : 44 - (m.t - 0.45) * 60;
                slide(a, b.x + Math.cos(aim) * (pull + 12), b.y + Math.sin(aim) * (pull + 12), Math.min(1, m.t * 5));
                return false;
            }
            const d = Math.hypot(data.prey.x - a.x, data.prey.y - a.y) || 1;
            a.x += ((data.prey.x - a.x) / d) * 980 * STEP;
            a.y += ((data.prey.y - a.y) / d) * 980 * STEP;
            if (d < a.r + data.prey.r + 16) {
                damage(data.prey, 19, a, 'combo');
                away(a, data.prey, 0.4);
                ring(a.x, a.y, 88, side.team);
                for (const foe of foes) if (foe !== data.prey && Math.hypot(foe.x - a.x, foe.y - a.y) < 88 + foe.r * 0.5) { damage(foe, 8, a, 'combo'); away(a, foe, 0.25); }
                return true;
            }
            return m.t > 1.8;
        },
        // A brawler and a trickster: one big wheel.
        wheel(side, m, foes) {
            const { a, b, data } = m;
            data.mid ||= middle([a, b]);
            data.turn = (data.turn ?? 0) + 11 * STEP;
            const share = Math.min(1, m.t * 5);
            if (m.t > 0.4) {
                const prey = closest(data.mid, foes);
                const d = Math.hypot(prey.x - data.mid.x, prey.y - data.mid.y) || 1;
                data.vx = (data.vx || 0) + ((prey.x - data.mid.x) / d * 330 - (data.vx || 0)) * 3.2 * STEP;
                data.vy = (data.vy || 0) + ((prey.y - data.mid.y) / d * 330 - (data.vy || 0)) * 3.2 * STEP;
                data.mid.x += data.vx * STEP; data.mid.y += data.vy * STEP;
            }
            data.mid.x = inside(data.mid.x, 60); data.mid.y = inside(data.mid.y, 60);
            slide(a, data.mid.x + Math.cos(data.turn) * 30, data.mid.y + Math.sin(data.turn) * 30, share);
            slide(b, data.mid.x - Math.cos(data.turn) * 30, data.mid.y - Math.sin(data.turn) * 30, share);
            if (!data.look) { data.look = { kind: 146, team: side.team, life: 1 }; objects.push(data.look); }
            Object.assign(data.look, { x: data.mid.x, y: data.mid.y, turn: data.turn });
            data.ready ||= {};
            if (m.t > 0.4) {
                for (const foe of foes) {
                    if ((data.ready[foe.index] || 0) > time() || Math.hypot(foe.x - data.mid.x, foe.y - data.mid.y) > 58 + foe.r) continue;
                    data.ready[foe.index] = time() + 0.34;
                    damage(foe, 5.4, a, 'combo');
                    away(data.mid, foe, 0.16);
                    spark(foe.x, foe.y);
                }
            }
            if (m.t < 2.5) return false;
            data.look.life = 0;
            return true;
        },
        // A shooter and a trickster: stars.
        starfall(side, m, foes) {
            const { a, b, data } = m;
            data.mid ||= middle([a, b]);
            data.mid.x = inside(data.mid.x, 66); data.mid.y = inside(data.mid.y, 66);
            const share = Math.min(1, m.t * 5);
            slide(a, data.mid.x - 27, data.mid.y, share);
            slide(b, data.mid.x + 27, data.mid.y, share);
            data.next ??= 0.45;
            data.sent ??= 0;
            if (m.t >= data.next && data.sent < 9) {
                data.next += 0.16;
                data.sent++;
                const prey = foes[data.sent % foes.length];
                const lead = 0.55, wide = data.sent % 3 ? 14 : 44, turn = random() * Math.PI * 2;
                objects.push({ kind: 144, owner: (data.sent % 2 ? a : b).index, team: side.team, x: inside(prey.x + prey.vx * lead + Math.cos(turn) * wide), y: inside(prey.y + prey.vy * lead + Math.sin(turn) * wide), age: 0, life: 1 });
            }
            return m.t > 2.4;
        }
    };

    // Once a step, before the balls move.
    const step = () => {
        for (const side of teams) {
            const [a, b] = side.pair;
            const foes = foesOf(side.team);
            if (side.move) {
                const m = side.move;
                m.t += STEP;
                if (!alive(m.a) || !alive(m.b) || !foes.length) {
                    for (const key of ['beam', 'cage', 'look']) if (m.data[key]) m.data[key].life = 0;
                    finish(side);
                    continue;
                }
                for (const ball of [m.a, m.b]) ball.comboUntil = time() + STEP * 1.5;
                const over = MOVES[side.id](side, m, foes);
                Object.assign(m.link, { x: m.a.x, y: m.a.y, x2: m.b.x, y2: m.b.y });
                if (over) finish(side);
                continue;
            }
            if (!b || !alive(a) || !alive(b)) continue;
            side.meter = Math.min(1, side.meter + STEP / 7.5);
            const stuck = [a, b].some(ball => ball.stunnedUntil > time() || ball.frozenUntil > time() || ball.airUntil > time());
            if (side.meter >= 1 && !stuck && foes.length && !teams[1 - side.team].move) begin(side);
        }
    };
    // Mid-move they shrug off most hits, or every combo would end in a trade.
    const before = (target, amount) => (target.comboUntil > time() ? amount * 0.45 : amount);
    const after = (target, amount, source, kind) => {
        if (!source || source.team === target.team || kind === 'combo') return;
        teams[source.team].meter = Math.min(1, teams[source.team].meter + amount * 0.005);
    };
    const move = (object, owner) => {
        if (object.kind === 144) {
            object.age += STEP;
            if (object.age >= 0.55 && !object.landed) {
                object.landed = true;
                for (const foe of foesOf(object.team)) {
                    if (Math.hypot(foe.x - object.x, foe.y - object.y) < 26 + foe.r) damage(foe, 3.6, owner, 'combo');
                }
            }
            object.life = object.age >= 0.85 ? 0 : 1;
        } else if (object.kind === 142 || object.kind === 143 || object.kind === 145) object.life -= STEP;
        // The link, the beam and the wheel last as long as the move does.
    };
    const encode = object => {
        const x = Math.round(object.x), y = Math.round(object.y), life = Math.round(Math.max(0, object.life) * 100);
        switch (object.kind) {
            case 140: case 141: return [object.kind, x, y, Math.round(object.x2), Math.round(object.y2), object.team];
            case 142: return [142, x, y, life, Math.round(object.radius), object.team];
            case 143: return [143, x, y, life, object.team];
            case 144: return [144, x, y, Math.round(object.age * 100), object.team];
            case 145: return [145, x, y, life, object.combo, object.team];
            default: return [146, x, y, Math.round(object.turn * 100), object.team];
        }
    };
    const meters = () => teams.map(side => Math.round((side.move ? 1 : side.meter) * 100));
    return { step, before, after, move, encode, meters, combos: teams.map(side => side.id), counts: () => teams.map(side => side.count) };
}

module.exports = { COMBOS, COMBO_IDS, STYLE_OF, styleOf, comboFor, createKit };
