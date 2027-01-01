'use strict';

// ---- Twenty more ordinary balls -----------------------------------------------------------
// Each has one ability no other ball has. orbit-arena.js runs the fight; this file only
// holds what these balls do in it, so the engine stays readable. A fight with none of them
// never calls any of this, so older fights and saved replays play out exactly as before.
//
// Kinds of object they add to a fight (the viewer draws each one):
//   100 quill/seed/spark   101 wrecking ball   102 sniper aim   103 firework shell
//   104 bee   105 web strand   106 lava blob   107 lava puddle   108 tornado   109 mirror copy
//   110 wall saw   111 sunflower   112 ring (landing, crash, rebirth)   113 sniper shot   114 lights out

const BALLS = {
    spider: { name: 'Spider', icon: '🕷️', color: '#6b4e71', contact: 6, blurb: 'Strings a web between every wall it bounces off. Enemies that touch a strand get stuck and hurt.' },
    eightball: { name: 'Eight Ball', icon: '🎱', color: '#23232b', contact: 4, blurb: 'Every wall it bounces off charges it up. The next bump lets all of it go at once.' },
    hive: { name: 'Beehive', icon: '🐝', color: '#e6b422', contact: 5, blurb: 'Three bees circle it. Get close and they fly out and sting, then new ones grow.' },
    drummer: { name: 'Drummer', icon: '🥁', color: '#c2543a', contact: 8, blurb: 'Keeps a beat. Every third bump is a crash that hits more than twice as hard.' },
    volcano: { name: 'Volcano', icon: '🌋', color: '#b3391f', contact: 5, blurb: 'Lobs lava that splashes down around the enemy and leaves the floor burning.' },
    bandit: { name: 'Bandit', icon: '🦝', color: '#6f7480', contact: 8, blurb: 'Every bump steals a bit of the enemy’s speed and strength for the rest of the fight.' },
    snowball: { name: 'Snowball', icon: '⛄', color: '#a9c7dd', contact: 5, blurb: 'Gets bigger the longer it rolls. The bigger it is, the harder it smashes, then it starts over.' },
    twister: { name: 'Twister', icon: '🌪️', color: '#7f93a8', contact: 6, blurb: 'Lets loose little tornadoes that wander around and fling whatever they catch.' },
    mirage: { name: 'Mirage', icon: '🪞', color: '#74b3ce', contact: 6, blurb: 'Leaves mirror copies of itself behind. Bump the wrong one and it shatters in your face.' },
    hedgehog: { name: 'Hedgehog', icon: '🦔', color: '#8c6a4f', contact: 6, blurb: 'Getting hit makes it fire quills in every direction.' },
    wrecker: { name: 'Wrecker', icon: '⛓️', color: '#8a7f3c', contact: 5, blurb: 'Swings a wrecking ball on a chain. Slow, heavy, and it sends enemies flying.' },
    parrot: { name: 'Parrot', icon: '🦜', color: '#2aa84a', contact: 7, blurb: 'Copies the enemy’s ability at the start of the fight and uses it right back.' },
    phoenix: { name: 'Phoenix', icon: '🪶', color: '#ff8a1f', contact: 7, blurb: 'The first time it’s knocked out, it bursts back to life with a ring of fire.' },
    sniper: { name: 'Sniper', icon: '🎯', color: '#a11d33', contact: 4, blurb: 'Slows down, lines up a shot, and lands one huge hit from anywhere.' },
    frog: { name: 'Frog', icon: '🐸', color: '#4f9d2f', contact: 6, blurb: 'Leaps over everything and lands right on the enemy. Nothing can touch it in the air.' },
    shark: { name: 'Shark', icon: '🦈', color: '#4a6d8c', contact: 9, blurb: 'Smells blood. The lower the enemy’s health, the faster and harder it hits.' },
    buzzsaw: { name: 'Buzzsaw', icon: '🪚', color: '#9aa3ab', contact: 6, blurb: 'Sends saw blades racing around the walls. Stay off the edges.' },
    firework: { name: 'Firework', icon: '🎆', color: '#5a3fc0', contact: 4, blurb: 'Fires rockets that burst into a ring of sparks.' },
    sunflower: { name: 'Sunflower', icon: '🌻', color: '#d6a400', contact: 5, blurb: 'Plants sunflowers that shoot seeds at the enemy until they wilt.' },
    bull: { name: 'Bull', icon: '🐂', color: '#7a4a2b', contact: 6, blurb: 'Paws the ground, then charges. If it misses, it hits the wall and dizzies itself.' },
    // From the comeback crate (orbit-comeback.js). It can't be bought, hatched or fused.
    outage: { name: 'Outage', icon: '🔌', color: '#3b3f8f', contact: 6.5, exclusive: true, blurb: 'Cuts the power every few seconds. In the dark it’s faster, hard to hurt, and its next bump lands like a power surge.' }
};
const IDS = Object.keys(BALLS);
const NEW = new Set(IDS);
const OUTAGE_SECONDS = 2;

// Used by the engine to set up a fight that has at least one of these balls in it.
function createKit(api) {
    const { STEP, SIZE, balls, objects, random, time, damage, enemiesOf, nearestEnemy, alive, spark, inset, normalAbilities, relearn } = api;
    const copied = [];
    const every = (ball, key, seconds) => {
        const t = ball.kit.t;
        t[key] = (t[key] || 0) + STEP;
        if (t[key] < seconds) return false;
        t[key] = 0;
        return true;
    };
    const near = (a, b, reach) => Math.hypot(a.x - b.x, a.y - b.y) < reach;
    const away = (from, to, seconds) => {
        const d = Math.hypot(to.x - from.x, to.y - from.y) || 1;
        to.vx = (to.x - from.x) / d;
        to.vy = (to.y - from.y) / d;
        to.yankUntil = Math.max(to.yankUntil || 0, time() + seconds);
    };
    const mine = (ball, kind) => objects.filter(o => o.kind === kind && o.owner === ball.index);
    const quills = (ball, count, { speed, hurt, look, life, from = ball, turn = random() * Math.PI * 2 }) => {
        for (let n = 0; n < count; n++) {
            const a = turn + (n / count) * Math.PI * 2;
            objects.push({ kind: 100, owner: ball.index, x: from.x, y: from.y, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, hurt, look, life });
        }
    };
    const ring = (x, y, radius, look) => objects.push({ kind: 112, x, y, radius, look, life: 0.4 });
    // A point along the walls: 0 to 4 sides' worth of distance, clockwise from the top left.
    const wallPoint = s => {
        const low = 7 + inset(), side = SIZE - 2 * low;
        const at = ((s % (side * 4)) + side * 4) % (side * 4);
        const along = at % side;
        return at < side ? [low + along, low] : at < side * 2 ? [low + side, low + along]
            : at < side * 3 ? [low + side - along, low + side] : [low, low + side - along];
    };

    for (const ball of balls) ball.kit = { t: {}, r: ball.r, charge: 0, beat: 0, snow: 0, bees: 3, chain: random() * Math.PI * 2, stolen: 0, sent: false };

    // Abilities on a clock, run once a step for each fighter that is up.
    const step = (ball, enemy) => {
        const has = ball.has;
        const kit = ball.kit;
        let rush = 1;
        if (has.has('parrot') && !kit.copied) {
            const options = [...enemy.has].filter(id => normalAbilities.has(id) && id !== 'parrot' && !has.has(id));
            const pool = options.length ? options : [...normalAbilities].filter(id => id !== 'parrot' && !has.has(id));
            kit.copied = pool[Math.floor(random() * pool.length)];
            has.add(kit.copied);
            relearn(ball);
            copied.push([ball.index, kit.copied]);
        }
        if (has.has('spider') && ball.walled) {
            if (kit.corner) {
                objects.push({ kind: 105, owner: ball.index, x: kit.corner[0], y: kit.corner[1], x2: ball.x, y2: ball.y, life: 5, ready: {} });
                const strands = mine(ball, 105);
                if (strands.length > 3) strands[0].life = 0;
            }
            kit.corner = [ball.x, ball.y];
        }
        if (has.has('eightball') && ball.walled) kit.charge = Math.min(6, kit.charge + 1);
        if (has.has('hive')) {
            kit.spin = (kit.spin || 0) + 3.4 * STEP;
            if (kit.bees < 3 && every(ball, 'brood', 1.5)) kit.bees++;
            if (kit.bees > 0 && near(ball, enemy, 135 + enemy.r)) {
                if (every(ball, 'sting', 0.4)) {
                    kit.bees--;
                    const a = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    objects.push({ kind: 104, owner: ball.index, x: ball.x + Math.cos(a) * ball.r, y: ball.y + Math.sin(a) * ball.r, vx: Math.cos(a) * 240, vy: Math.sin(a) * 240, life: 2.4 });
                }
            }
        }
        if (has.has('volcano') && every(ball, 'volcano', 2.7)) {
            for (let n = 0; n < 4; n++) {
                const reach = n === 0 ? 0 : 30 + random() * 60, a = random() * Math.PI * 2;
                const clampTo = v => Math.max(18, Math.min(SIZE - 18, v));
                objects.push({ kind: 106, owner: ball.index, x: ball.x, y: ball.y, x0: ball.x, y0: ball.y, tx: clampTo(enemy.x + enemy.vx * 0.35 + Math.cos(a) * reach), ty: clampTo(enemy.y + enemy.vy * 0.35 + Math.sin(a) * reach), age: 0, flight: 0.75 + n * 0.08, life: 1 });
            }
        }
        if (has.has('snowball')) {
            kit.snow = Math.min(1, kit.snow + STEP / 3.2);
            // Grows on top of whatever size it already is (a Titan hybrid keeps its own growth).
            const size = kit.snow * 14;
            ball.r += size - (kit.snowSize || 0);
            kit.snowSize = size;
        }
        if (has.has('twister') && every(ball, 'twister', 2.8)) {
            const a = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.9;
            objects.push({ kind: 108, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(a) * 130, vy: Math.sin(a) * 130, life: 3.4, ready: {} });
        }
        if (has.has('mirage') && every(ball, 'mirage', 1.9) && mine(ball, 109).length < 3) {
            objects.push({ kind: 109, owner: ball.index, x: ball.x, y: ball.y, r: ball.r, age: 0, life: 6 });
        }
        if (has.has('wrecker')) {
            kit.chain += 3.1 * STEP;
            if (!kit.ball || kit.ball.life <= 0) objects.push(kit.ball = { kind: 101, owner: ball.index, x: ball.x, y: ball.y, life: 1, ready: {} });
        }
        if (has.has('sniper')) {
            if (kit.aim) {
                rush *= 0.35;
                kit.aim.left -= STEP;
                const o = kit.aim.line;
                o.x = ball.x; o.y = ball.y; o.life = 1;
                // It tracks the enemy, then holds its aim for the last moment, so it can miss.
                if (kit.aim.left > 0.16) kit.aim.angle = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                o.x2 = ball.x + Math.cos(kit.aim.angle) * SIZE * 1.5;
                o.y2 = ball.y + Math.sin(kit.aim.angle) * SIZE * 1.5;
                o.ready = kit.aim.left <= 0.16;
                if (kit.aim.left <= 0) {
                    o.life = 0;
                    const hit = enemiesOf(ball)
                        .map(other => {
                            const along = (other.x - ball.x) * Math.cos(kit.aim.angle) + (other.y - ball.y) * Math.sin(kit.aim.angle);
                            const off = Math.abs((other.x - ball.x) * Math.sin(kit.aim.angle) - (other.y - ball.y) * Math.cos(kit.aim.angle));
                            return along > 0 && off < other.r + 3 ? { other, along } : null;
                        })
                        .filter(Boolean).sort((a, b) => a.along - b.along)[0];
                    const reach = hit ? hit.along : SIZE * 1.5;
                    objects.push({ kind: 113, x: ball.x, y: ball.y, x2: ball.x + Math.cos(kit.aim.angle) * reach, y2: ball.y + Math.sin(kit.aim.angle) * reach, life: 0.28 });
                    if (hit) damage(hit.other, 9.6, ball, 'snipe');
                    kit.aim = null;
                }
            } else if (every(ball, 'sniper', 2.2)) {
                kit.aim = { left: 0.85, angle: 0, line: { kind: 102, owner: ball.index, x: ball.x, y: ball.y, x2: enemy.x, y2: enemy.y, life: 1 } };
                objects.push(kit.aim.line);
            }
        }
        if (has.has('frog')) {
            if (kit.jump) {
                const jump = kit.jump;
                jump.age += STEP;
                const k = Math.min(1, jump.age / jump.flight);
                ball.x = jump.x + (jump.tx - jump.x) * k;
                ball.y = jump.y + (jump.ty - jump.y) * k;
                ball.airUntil = time() + STEP * 1.5;
                if (k >= 1) {
                    kit.jump = null;
                    ball.airUntil = 0;
                    ring(ball.x, ball.y, 62, 0);
                    for (const other of enemiesOf(ball)) {
                        if (!near(ball, other, 62 + other.r * 0.6)) continue;
                        damage(other, 8.5, ball, 'land');
                        away(ball, other, 0.22);
                    }
                }
            } else if (every(ball, 'frog', 3.2) && !(ball.stunnedUntil > time())) {
                const clampTo = v => Math.max(ball.r + inset(), Math.min(SIZE - ball.r - inset(), v));
                const lead = 0.3;
                kit.jump = { x: ball.x, y: ball.y, tx: clampTo(enemy.x + enemy.vx * lead), ty: clampTo(enemy.y + enemy.vy * lead), age: 0, flight: 0.62 };
            }
        }
        if (has.has('outage')) {
            if (kit.dark > 0) {
                kit.dark = Math.max(0, kit.dark - STEP);
                rush *= 1.5;
            } else if (every(ball, 'outage', 3.2)) {
                kit.dark = OUTAGE_SECONDS;
                kit.cut = { kind: 114, owner: ball.index, x: ball.x, y: ball.y, life: OUTAGE_SECONDS };
                objects.push(kit.cut);
            }
        }
        if (has.has('shark')) {
            const weakest = Math.min(...enemiesOf(ball).map(other => other.hp / other.maxHp));
            kit.blood = 1 - weakest;
            rush *= 1 + 0.55 * kit.blood;
        }
        if (has.has('buzzsaw') && every(ball, 'buzzsaw', 1.9)) {
            const low = 7 + inset(), side = SIZE - 2 * low;
            // Starts on the wall nearest the ball and runs whichever way brings it to the enemy.
            const gaps = [ball.y, SIZE - ball.x, SIZE - ball.y, ball.x];
            const wall = gaps.indexOf(Math.min(...gaps));
            const along = v => Math.max(0, Math.min(side, v - low));
            const s = wall === 0 ? along(ball.x) : wall === 1 ? side + along(ball.y) : wall === 2 ? side * 2 + side - along(ball.x) : side * 3 + side - along(ball.y);
            for (const way of [1, -1]) objects.push({ kind: 110, owner: ball.index, s, way, x: wallPoint(s)[0], y: wallPoint(s)[1], life: 2.3, ready: {} });
        }
        if (has.has('firework') && every(ball, 'firework', 2.1)) {
            const a = Math.atan2(enemy.y + enemy.vy * 0.3 - ball.y, enemy.x + enemy.vx * 0.3 - ball.x) + (random() - 0.5) * 0.3;
            const reach = Math.max(60, Math.min(230, Math.hypot(enemy.x - ball.x, enemy.y - ball.y)));
            objects.push({ kind: 103, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(a) * 330, vy: Math.sin(a) * 330, fuse: reach / 330, look: Math.floor(random() * 5), life: 1 });
        }
        if (has.has('sunflower') && every(ball, 'sunflower', 3)) {
            const patch = mine(ball, 111);
            if (patch.length >= 3) patch[0].life = 0;
            objects.push({ kind: 111, owner: ball.index, x: ball.x, y: ball.y, gun: 0.4, life: 8 });
        }
        if (has.has('bull')) {
            if (kit.wind > 0) {
                kit.wind -= STEP;
                rush *= 0.05;
                if (kit.wind <= 0) {
                    const d = Math.hypot(enemy.x - ball.x, enemy.y - ball.y) || 1;
                    ball.vx = (enemy.x - ball.x) / d;
                    ball.vy = (enemy.y - ball.y) / d;
                    kit.run = 0.95;
                }
            } else if (kit.run > 0) {
                kit.run -= STEP;
                rush *= 2.9;
                if (ball.walled) {
                    kit.run = 0;
                    ball.stunnedUntil = Math.max(ball.stunnedUntil, time() + 0.55);
                    ring(ball.x, ball.y, 34, 0);
                }
            } else if (every(ball, 'bull', 1.9)) kit.wind = 0.4;
        }
        ball.rush = rush;
        ball.walled = false;
    };

    // Changes a hit before it lands. Returns the new amount (0 means it did nothing).
    const before = (target, amount, source, kind) => {
        if (target.airUntil > time()) return 0;
        if (target.kit?.dark > 0) amount *= 0.45;
        if (!source || source === target || !source.kit) return amount;
        const kit = source.kit;
        if (source.has.has('shark')) amount *= 1 + 0.65 * (kit.blood || 0);
        if (kind !== 'body') return amount;
        if (source.has.has('eightball') && kit.charge) {
            amount += kit.charge * 3.3 * source.power;
            if (kit.charge >= 3) ring(target.x, target.y, 30 + kit.charge * 5, 1);
            kit.charge = 0;
        }
        // Found someone in the dark: everything it was holding goes into one hit, and the lights come back.
        if (kit.dark > 0) {
            amount = amount * 1.6 + 7.5 * source.power;
            kit.dark = 0;
            if (kit.cut) kit.cut.life = Math.min(kit.cut.life, 0.25);
            ring(target.x, target.y, 62, 6);
            away(source, target, 0.22);
        }
        if (source.has.has('drummer')) {
            kit.beat = (kit.beat + 1) % 3;
            if (kit.beat === 0) {
                amount *= 2.5;
                ring(source.x, source.y, 74, 2);
                away(source, target, 0.16);
            }
        }
        if (source.has.has('snowball')) {
            amount += kit.snow * 13 * source.power;
            if (kit.snow > 0.5) ring(target.x, target.y, 44, 3);
            kit.snow = 0;
        }
        if (source.has.has('bull') && kit.run > 0) {
            amount *= 2.4;
            kit.run = 0;
            away(source, target, 0.3);
            ring(target.x, target.y, 46, 0);
        }
        return amount;
    };

    // What happens once a hit has landed.
    const after = (target, amount, source, kind) => {
        if (target.hp <= 0 && target.has.has('phoenix') && !target.kit.reborn) {
            target.kit.reborn = true;
            target.kit.rebornAt = time();
            target.hp = Math.round(target.maxHp * 0.34);
            target.shieldUntil = time() + 0.8;
            target.burnUntil = 0;
            target.poisonUntil = 0;
            ring(target.x, target.y, 105, 4);
            for (const other of enemiesOf(target)) {
                if (!near(target, other, 105 + other.r)) continue;
                damage(other, 7, target, 'blast');
                away(target, other, 0.3);
            }
        }
        if (source && source !== target && source.has.has('bandit') && kind === 'body' && source.kit.stolen < 8) {
            source.kit.stolen++;
            source.power *= 1.05;
            source.speed *= 1.035;
            target.power *= 0.95;
            target.speed *= 0.965;
        }
        if (target.has.has('hedgehog') && target.hp > 0 && !['burn', 'poison', 'tar', 'fire', 'sands'].includes(kind) && time() >= (target.kit.quillReady || 0)) {
            target.kit.quillReady = time() + 1;
            quills(target, 8, { speed: 330, hurt: 5.2, look: 0, life: 1.6 });
        }
    };

    // Moves the things these balls leave in the arena.
    const move = (object, owner) => {
        const up = owner && alive(owner);
        const foes = owner ? enemiesOf(owner) : [];
        if (object.kind === 100) {
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            object.life -= STEP;
            const struck = foes.find(enemy => near(object, enemy, enemy.r + 3));
            if (struck) {
                damage(struck, object.hurt, owner, 'quill');
                object.life = 0;
            } else if (object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE) object.life = 0;
        } else if (object.kind === 101) {
            if (!up) { object.life = 0; return; }
            const reach = owner.r + 38;
            object.x = owner.x + Math.cos(owner.kit.chain) * reach;
            object.y = owner.y + Math.sin(owner.kit.chain) * reach;
            for (const enemy of foes) {
                if (time() < (object.ready[enemy.index] || 0) || !near(object, enemy, enemy.r + 13)) continue;
                object.ready[enemy.index] = time() + 0.7;
                damage(enemy, 11, owner, 'wreck');
                away(owner, enemy, 0.2);
            }
        } else if (object.kind === 102) {
            if (!up) object.life = 0;
        } else if (object.kind === 103) {
            object.x = Math.max(8, Math.min(SIZE - 8, object.x + object.vx * STEP));
            object.y = Math.max(8, Math.min(SIZE - 8, object.y + object.vy * STEP));
            object.fuse -= STEP;
            if (object.fuse <= 0 || foes.some(enemy => near(object, enemy, enemy.r))) {
                object.life = 0;
                ring(object.x, object.y, 26, 5 + object.look);
                quills(owner, 9, { speed: 230, hurt: 1.15, look: 10 + object.look, life: 0.5, from: object });
            }
        } else if (object.kind === 104) {
            object.life -= STEP;
            const enemy = nearestEnemy(owner, object.x, object.y);
            if (!enemy) return;
            const d = Math.hypot(enemy.x - object.x, enemy.y - object.y) || 1;
            object.vx += ((enemy.x - object.x) / d) * 1100 * STEP;
            object.vy += ((enemy.y - object.y) / d) * 1100 * STEP;
            const speed = Math.hypot(object.vx, object.vy) || 1;
            object.vx = (object.vx / speed) * 270;
            object.vy = (object.vy / speed) * 270;
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            if (d < enemy.r + 5) {
                damage(enemy, 3.1, owner, 'sting');
                object.life = 0;
            }
        } else if (object.kind === 105) {
            object.life -= STEP;
            const dx = object.x2 - object.x, dy = object.y2 - object.y, length = dx * dx + dy * dy || 1;
            for (const enemy of foes) {
                const t = Math.max(0, Math.min(1, ((enemy.x - object.x) * dx + (enemy.y - object.y) * dy) / length));
                if (Math.hypot(enemy.x - (object.x + t * dx), enemy.y - (object.y + t * dy)) > enemy.r) continue;
                if (!enemy.has.has('plating')) { enemy.slowedUntil = time() + 0.2; enemy.slowFactor = 0.5; }
                if (time() < (object.ready[enemy.index] || 0)) continue;
                object.ready[enemy.index] = time() + 0.5;
                damage(enemy, 1.6, owner, 'tar');
            }
        } else if (object.kind === 106) {
            object.age += STEP;
            const k = Math.min(1, object.age / object.flight);
            object.x = object.x0 + (object.tx - object.x0) * k;
            object.y = object.y0 + (object.ty - object.y0) * k;
            if (k >= 1) {
                object.life = 0;
                for (const enemy of foes) if (near(object, enemy, 24 + enemy.r)) damage(enemy, 6.5, owner, 'lava');
                objects.push({ kind: 107, owner: object.owner, x: object.x, y: object.y, life: 1.9, ready: {} });
            }
        } else if (object.kind === 107) {
            object.life -= STEP;
            for (const enemy of foes) {
                if (time() < (object.ready[enemy.index] || 0) || !near(object, enemy, 20 + enemy.r * 0.7)) continue;
                object.ready[enemy.index] = time() + 0.45;
                damage(enemy, 1.5, owner, 'tar');
            }
        } else if (object.kind === 108) {
            object.life -= STEP;
            const enemy = nearestEnemy(owner, object.x, object.y);
            if (enemy) {
                const d = Math.hypot(enemy.x - object.x, enemy.y - object.y) || 1;
                object.vx += ((enemy.x - object.x) / d) * 210 * STEP + (random() - 0.5) * 26;
                object.vy += ((enemy.y - object.y) / d) * 210 * STEP + (random() - 0.5) * 26;
            }
            const speed = Math.hypot(object.vx, object.vy) || 1;
            object.vx = (object.vx / speed) * 150;
            object.vy = (object.vy / speed) * 150;
            object.x += object.vx * STEP;
            object.y += object.vy * STEP;
            if (object.x < 16 || object.x > SIZE - 16) { object.vx = -object.vx; object.x = Math.max(16, Math.min(SIZE - 16, object.x)); }
            if (object.y < 16 || object.y > SIZE - 16) { object.vy = -object.vy; object.y = Math.max(16, Math.min(SIZE - 16, object.y)); }
            for (const other of foes) {
                if (time() < (object.ready[other.index] || 0) || !near(object, other, 18 + other.r)) continue;
                object.ready[other.index] = time() + 0.75;
                damage(other, 6, owner, 'wind');
                const a = random() * Math.PI * 2;
                other.vx = Math.cos(a);
                other.vy = Math.sin(a);
                other.yankUntil = time() + 0.32;
            }
        } else if (object.kind === 109) {
            object.life -= STEP;
            object.age += STEP;
            if (!up) object.life = 0;
            if (object.age < 0.35) return;
            if (foes.some(enemy => near(object, enemy, object.r * 0.8 + enemy.r))) {
                object.life = 0;
                ring(object.x, object.y, 40, 10);
                for (const enemy of foes) if (near(object, enemy, object.r + 16 + enemy.r)) damage(enemy, 5.5, owner, 'shatter');
            }
        } else if (object.kind === 110) {
            object.life -= STEP;
            object.s += object.way * 430 * STEP;
            [object.x, object.y] = wallPoint(object.s);
            for (const enemy of foes) {
                if (time() < (object.ready[enemy.index] || 0) || !near(object, enemy, 11 + enemy.r)) continue;
                object.ready[enemy.index] = time() + 0.6;
                damage(enemy, 7.2, owner, 'saw');
                spark(object.x, object.y);
            }
        } else if (object.kind === 111) {
            object.life -= STEP;
            object.gun -= STEP;
            if (!up) object.life = 0;
            const enemy = nearestEnemy(owner, object.x, object.y);
            if (enemy && object.gun <= 0 && object.life > 0) {
                object.gun = 1.05;
                const a = Math.atan2(enemy.y - object.y, enemy.x - object.x) + (random() - 0.5) * 0.2;
                objects.push({ kind: 100, owner: object.owner, x: object.x, y: object.y - 8, vx: Math.cos(a) * 320, vy: Math.sin(a) * 320, hurt: 2.7, look: 1, life: 1.6 });
            }
        } else {
            object.life -= STEP;
        }
    };

    // How each object is written into a frame for the viewer.
    const encode = object => {
        const x = Math.round(object.x), y = Math.round(object.y);
        const life = Math.round(Math.max(0, object.life) * 100);
        switch (object.kind) {
            case 100: return [100, x, y, Math.round(Math.atan2(object.vy, object.vx) * 100), object.look];
            case 101: return [101, x, y, object.owner];
            case 102: return [102, x, y, Math.round(object.x2), Math.round(object.y2), object.ready ? 1 : 0];
            case 103: return [103, x, y, Math.round(Math.atan2(object.vy, object.vx) * 100), object.look];
            case 104: return [104, x, y, Math.round(Math.atan2(object.vy, object.vx) * 100)];
            case 105: return [105, x, y, Math.round(object.x2), Math.round(object.y2), life];
            case 106: return [106, x, y, Math.round(Math.sin(Math.min(1, object.age / object.flight) * Math.PI) * 60), Math.round(object.tx), Math.round(object.ty)];
            case 109: return [109, x, y, object.owner, life];
            case 112: return [112, x, y, life, Math.round(object.radius), object.look];
            case 113: return [113, x, y, Math.round(object.x2), Math.round(object.y2), life];
            default: return [object.kind, x, y, life];
        }
    };

    // Extra things the viewer needs to draw a fighter: 1 airborne, 2 pawing, 4 charging, 8 just reborn,
    // then its Eight Ball charge, drum beat, bees, and whether it has the lights off.
    const flags = ball => {
        const kit = ball.kit;
        return (ball.airUntil > time() ? 1 : 0) | (kit.wind > 0 ? 2 : 0) | (kit.run > 0 ? 4 : 0)
            | (kit.reborn && time() - kit.rebornAt < 0.8 ? 8 : 0) | (kit.charge << 4)
            | (ball.has.has('drummer') ? kit.beat << 8 : 0) | (ball.has.has('hive') ? kit.bees << 10 : 0) | (kit.dark > 0 ? 4096 : 0);
    };

    return { step, before, after, move, encode, flags, copied };
}

module.exports = { BALLS, IDS, NEW, createKit };
