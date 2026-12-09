'use strict';

// ---- Arena: ball battles and bounties -------------------------------------------------
// Two balls bounce around a square arena and use their abilities until one runs out of
// health. The server runs the whole fight up front and records it as frames, so every
// viewer sees the same fight and nobody can cheat by changing their browser.
//
// Bounties: a developer puts a bounty on someone. Everyone gets a wanted poster, and
// anyone who beats the wanted member with /challenge claims the XP.

const crypto = require('node:crypto');
const features = require('./features.js');

const ARENA_SIZE = 360;
const STEP = 1 / 60;
const RECORD_EVERY = 4; // 15 frames a second; the browser smooths between them
const MAX_SECONDS = 45;
const CHALLENGE_MS = 60 * 1000;
const CHALLENGE_COOLDOWN_MS = 30 * 1000;
const MAX_BATTLES_KEPT = 30;
const MIN_BOUNTY = 10;
const MAX_BOUNTY = 1000000;
const DEFAULT_BALL = 'blade';

const BALLS = {
    blade: { name: 'Blade', icon: '🗡️', color: '#e5484d', contact: 4, blurb: 'A sword spins around it. Every hit makes it spin faster.' },
    thorn: { name: 'Thorn', icon: '🌵', color: '#30a46c', contact: 7, blurb: 'Spikes hurt on touch, and a third of the damage it takes bounces back.' },
    titan: { name: 'Titan', icon: '🪨', color: '#8b8d98', contact: 7, blurb: 'Grows with every hit it lands or takes. Bigger means heavier and harder-hitting.' },
    comet: { name: 'Comet', icon: '☄️', color: '#f76b15', contact: 3, blurb: 'Keeps getting faster, and hits harder the faster it goes.' },
    splitter: { name: 'Splitter', icon: '🫧', color: '#3e63dd', contact: 7, blurb: 'Getting hurt pops out mini balls that chase the enemy.' },
    medic: { name: 'Medic', icon: '➕', color: '#46a758', contact: 7, blurb: 'Heals a little every second.' },
    magnet: { name: 'Magnet', icon: '🧲', color: '#d6409f', contact: 10, blurb: 'Pulls the enemy in close for heavy body hits.' },
    bomber: { name: 'Bomber', icon: '💣', color: '#4a4a55', contact: 5, blurb: 'Drops bombs that blow up a second later.' },
    leech: { name: 'Leech', icon: '🦇', color: '#8e4ec6', contact: 8, blurb: 'Heals for some of every hit it lands.' },
    guardian: { name: 'Guardian', icon: '🛡️', color: '#e2a336', contact: 9, blurb: 'A bubble shield blocks everything for a moment every few seconds.' },
    archer: { name: 'Archer', icon: '🏹', color: '#12a594', contact: 4, blurb: 'Shoots arrows at the enemy.' },
    frost: { name: 'Frost', icon: '❄️', color: '#5eb1ef', contact: 9, blurb: 'Its hits freeze the enemy, and frozen enemies take extra damage.' },
    // Developer-only balls: lots of health and several abilities at once.
    overlord: { name: 'Overlord', icon: '👑', color: '#f5b301', contact: 10, hp: 300, devOnly: true, abilities: ['blade', 'guardian', 'medic', 'leech'], blurb: 'Developer only. 300 health, a spinning sword, a bubble shield, healing and lifesteal.' },
    doomsday: { name: 'Doomsday', icon: '☢️', color: '#9be22d', contact: 10, hp: 260, devOnly: true, abilities: ['bomber', 'archer', 'magnet', 'thorn'], blurb: 'Developer only. 260 health, bombs, arrows, a magnet pull and spikes.' },
    phantom: { name: 'Phantom', icon: '👻', color: '#b8a6ff', contact: 9, hp: 240, devOnly: true, abilities: ['comet', 'frost', 'splitter', 'blade'], blurb: 'Developer only. 240 health, keeps speeding up, freezes, splits into minis and carries a sword.' },
    colossus: { name: 'Colossus', icon: '🗿', color: '#a1887f', contact: 12, hp: 380, devOnly: true, abilities: ['titan', 'thorn', 'medic', 'guardian'], blurb: 'Developer only. 380 health, grows huge, spiked, heals and shields itself.' }
};

function abilitiesOf(type) {
    return new Set(BALLS[type]?.abilities || [type]);
}

function canUseBall(account, id) {
    return Boolean(BALLS[id]) && (!BALLS[id].devOnly || account?.role === 'developer');
}

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function roster(account = null, all = false) {
    return Object.entries(BALLS)
        .filter(([id, ball]) => all || !ball.devOnly || canUseBall(account, id))
        .map(([id, ball]) => ({ id, ...ball, abilities: [...abilitiesOf(id)], hp: ball.hp || 80 }));
}

// A small seeded random number generator, so a fight can be replayed from its seed.
function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function segmentDistance(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function bladeEnds(ball) {
    const cos = Math.cos(ball.angle);
    const sin = Math.sin(ball.angle);
    return [ball.x + cos * ball.r, ball.y + sin * ball.r, ball.x + cos * (ball.r + 46), ball.y + sin * (ball.r + 46)];
}

// Runs a whole fight and returns its frames and the winner (0 or 1).
function simulateBattle(typeA, typeB, seed = crypto.randomInt(2 ** 31)) {
    const random = seededRandom(seed);
    const make = (type, x) => {
        const heading = random() * Math.PI * 2;
        const has = abilitiesOf(type);
        const speed = has.has('comet') ? 170 : 210;
        const hp = BALLS[type].hp || 80;
        return {
            type, has, timers: {}, x, y: ARENA_SIZE / 2 + (random() - 0.5) * 100,
            vx: Math.cos(heading) * speed, vy: Math.sin(heading) * speed,
            speed, r: 30, hp, maxHp: hp,
            angle: random() * Math.PI * 2, spin: 4.5 * (random() < 0.5 ? -1 : 1),
            timer: 0, shieldUntil: 0, frozenUntil: 0, splitReady: 0, flash: false
        };
    };
    const balls = [make(typeA, 90), make(typeB, ARENA_SIZE - 90)];
    const objects = []; // arrows, bombs, explosions, minis and sparks
    const frames = [];
    let hits = [];
    let time = 0;
    let winner = null;
    let contactReady = 0;
    let bladeReady = [0, 0];

    const addHit = (ball, amount) => {
        hits.push([Math.round(ball.x), Math.round(ball.y - ball.r - 6), Math.max(1, Math.round(amount)), balls.indexOf(ball)]);
    };
    const spark = (x, y) => objects.push({ kind: 5, x, y, life: 0.25 });

    const damage = (target, amount, source, kind) => {
        if (target.hp <= 0 || amount <= 0) return 0;
        if (source?.has.has('frost') && kind === 'body' && target.frozenUntil > time) amount *= 1.8;
        if (target.shieldUntil > time) {
            spark(target.x, target.y - target.r);
            return 0;
        }
        amount *= 1.3;
        target.hp = Math.max(0, target.hp - amount);
        target.flash = true;
        addHit(target, amount);
        if (source && source !== target) {
            if (target.has.has('thorn') && kind !== 'reflect') damage(source, amount * 0.25, target, 'reflect');
            if (source.has.has('leech') && kind !== 'reflect') source.hp = Math.min(source.maxHp, source.hp + amount * 0.4);
            if (source.has.has('frost') && kind !== 'reflect') target.frozenUntil = time + 1.8;
            if (source.has.has('titan')) source.r = Math.min(50, source.r + 0.9);
        }
        if (target.has.has('titan')) target.r = Math.min(50, target.r + 0.9);
        if (target.has.has('splitter') && time >= target.splitReady && objects.filter(o => o.kind === 4 && o.owner === balls.indexOf(target)).length < 4) {
            target.splitReady = time + 0.7;
            const heading = random() * Math.PI * 2;
            objects.push({ kind: 4, owner: balls.indexOf(target), x: target.x, y: target.y, vx: Math.cos(heading) * 200, vy: Math.sin(heading) * 200, life: 6 });
        }
        return amount;
    };

    const record = () => {
        frames.push({
            b: balls.map(ball => [
                Math.round(ball.x), Math.round(ball.y), Math.round(ball.hp * 10) / 10, Math.round(ball.r * 10) / 10,
                Math.round(ball.angle * 100),
                (ball.shieldUntil > time ? 1 : 0) | (ball.frozenUntil > time ? 2 : 0) | (ball.flash ? 4 : 0)
            ]),
            o: objects.map(object => [
                object.kind, Math.round(object.x), Math.round(object.y),
                object.kind === 1 ? Math.round(Math.atan2(object.vy, object.vx) * 100)
                    : object.kind === 2 ? Math.round(object.fuse * 100)
                        : object.kind === 4 ? object.owner
                            : Math.round((object.life || 0) * 100)
            ]),
            h: hits
        });
        hits = [];
        for (const ball of balls) ball.flash = false;
    };

    record();
    for (let step = 1; time < MAX_SECONDS; step++) {
        time += STEP;
        for (const [index, ball] of balls.entries()) {
            const enemy = balls[1 - index];
            for (const key of ['guardian', 'bomber', 'archer']) ball.timers[key] = (ball.timers[key] || 0) + STEP;
            const has = ball.has;
            if (has.has('blade')) ball.angle += ball.spin * STEP;
            else if (has.has('guardian')) ball.angle += 2 * STEP;
            if (has.has('comet')) ball.speed = Math.min(420, 170 + time * 12);
            if (has.has('medic')) ball.hp = Math.min(ball.maxHp, ball.hp + 1.2 * (ball.maxHp / 80) * STEP);
            if (has.has('magnet')) {
                const dx = ball.x - enemy.x;
                const dy = ball.y - enemy.y;
                const distance = Math.hypot(dx, dy) || 1;
                enemy.vx += (dx / distance) * 320 * STEP;
                enemy.vy += (dy / distance) * 320 * STEP;
            }
            if (has.has('guardian') && ball.timers.guardian >= 5.5) {
                ball.timers.guardian = 0;
                ball.shieldUntil = time + 1.2;
            }
            if (has.has('bomber') && ball.timers.bomber >= 1.8) {
                ball.timers.bomber = 0;
                objects.push({ kind: 2, owner: index, x: ball.x, y: ball.y, fuse: 1 });
            }
            if (has.has('archer') && ball.timers.archer >= 1.3) {
                ball.timers.archer = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.25;
                if (!has.has('blade')) ball.angle = aim;
                objects.push({ kind: 1, owner: index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 430, vy: Math.sin(aim) * 430 });
            }
        }

        // Move, keeping each ball at its own speed, and bounce off the walls.
        for (const ball of balls) {
            const speed = ball.speed * (ball.frozenUntil > time ? 0.45 : 1);
            const current = Math.hypot(ball.vx, ball.vy) || 1;
            ball.vx = (ball.vx / current) * speed;
            ball.vy = (ball.vy / current) * speed;
            ball.x += ball.vx * STEP;
            ball.y += ball.vy * STEP;
            if (ball.x < ball.r) { ball.x = ball.r; ball.vx = Math.abs(ball.vx); }
            if (ball.x > ARENA_SIZE - ball.r) { ball.x = ARENA_SIZE - ball.r; ball.vx = -Math.abs(ball.vx); }
            if (ball.y < ball.r) { ball.y = ball.r; ball.vy = Math.abs(ball.vy); }
            if (ball.y > ARENA_SIZE - ball.r) { ball.y = ARENA_SIZE - ball.r; ball.vy = -Math.abs(ball.vy); }
        }

        // The balls bump into each other.
        const [a, b] = balls;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distance = Math.hypot(dx, dy) || 0.01;
        if (distance < a.r + b.r) {
            const nx = dx / distance;
            const ny = dy / distance;
            const overlap = a.r + b.r - distance;
            const massA = a.r * a.r;
            const massB = b.r * b.r;
            a.x -= nx * overlap * (massB / (massA + massB));
            a.y -= ny * overlap * (massB / (massA + massB));
            b.x += nx * overlap * (massA / (massA + massB));
            b.y += ny * overlap * (massA / (massA + massB));
            const relative = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
            if (relative > 0) {
                const impulse = (2 * relative) / (massA + massB);
                a.vx -= impulse * massB * nx;
                a.vy -= impulse * massB * ny;
                b.vx += impulse * massA * nx;
                b.vy += impulse * massA * ny;
            }
            if (time >= contactReady) {
                contactReady = time + 0.3;
                const hitPower = ball => {
                    let power = BALLS[ball.type].contact + (ball.has.has('titan') ? (ball.r - 30) * 0.6 : 0);
                    if (ball.has.has('comet')) power = Math.max(power, ball.speed / 27);
                    return power;
                };
                const powerA = hitPower(a);
                const powerB = hitPower(b);
                damage(b, powerA, a, 'body');
                damage(a, powerB, b, 'body');
                spark(a.x + nx * a.r, a.y + ny * a.r);
            }
        }

        // Blades.
        for (const [index, ball] of balls.entries()) {
            if (!ball.has.has('blade') || time < bladeReady[index]) continue;
            const enemy = balls[1 - index];
            const [x1, y1, x2, y2] = bladeEnds(ball);
            if (enemy.has.has('blade')) {
                const [ex1, ey1, ex2, ey2] = bladeEnds(enemy);
                const close = Math.min(
                    segmentDistance(x2, y2, ex1, ey1, ex2, ey2),
                    segmentDistance(ex2, ey2, x1, y1, x2, y2)
                );
                if (close < 5) {
                    ball.spin *= -1;
                    enemy.spin *= -1;
                    bladeReady = [time + 0.3, time + 0.3];
                    spark(x2, y2);
                    continue;
                }
            }
            if (segmentDistance(enemy.x, enemy.y, x1, y1, x2, y2) < enemy.r) {
                bladeReady[index] = time + 0.3;
                damage(enemy, 11, ball, 'blade');
                ball.spin = Math.sign(ball.spin) * Math.min(12, Math.abs(ball.spin) + 0.7);
                spark(x2, y2);
            }
            for (const object of objects) {
                if (object.kind === 4 && object.owner !== index && segmentDistance(object.x, object.y, x1, y1, x2, y2) < 9) object.life = 0;
            }
        }

        // Arrows, bombs, minis and effects.
        for (const object of objects) {
            if (object.kind === 1) {
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const enemy = balls[1 - object.owner];
                if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r) {
                    damage(enemy, 6, balls[object.owner], 'arrow');
                    object.life = 0;
                } else if (object.x < 0 || object.y < 0 || object.x > ARENA_SIZE || object.y > ARENA_SIZE) {
                    object.life = 0;
                } else {
                    object.life = 1;
                }
            } else if (object.kind === 2) {
                object.fuse -= STEP;
                object.life = 1;
                if (object.fuse <= 0) {
                    const enemy = balls[1 - object.owner];
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < 70 + enemy.r) damage(enemy, 16, balls[object.owner], 'bomb');
                    object.life = 0;
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                }
            } else if (object.kind === 4) {
                const enemy = balls[1 - object.owner];
                const ax = enemy.x - object.x;
                const ay = enemy.y - object.y;
                const reach = Math.hypot(ax, ay) || 1;
                object.vx += (ax / reach) * 600 * STEP;
                object.vy += (ay / reach) * 600 * STEP;
                const speed = Math.hypot(object.vx, object.vy) || 1;
                object.vx = (object.vx / speed) * 210;
                object.vy = (object.vy / speed) * 210;
                object.x = Math.max(8, Math.min(ARENA_SIZE - 8, object.x + object.vx * STEP));
                object.y = Math.max(8, Math.min(ARENA_SIZE - 8, object.y + object.vy * STEP));
                object.life -= STEP;
                if (reach < enemy.r + 8 && object.life > 0) {
                    damage(enemy, 5, balls[object.owner], 'mini');
                    object.life = 0;
                }
            } else {
                object.life -= STEP;
            }
        }
        for (let index = objects.length - 1; index >= 0; index--) {
            if (objects[index].life <= 0 && objects[index].kind !== 2) objects.splice(index, 1);
            else if (objects[index].kind === 2 && objects[index].fuse <= 0) objects.splice(index, 1);
        }

        const down = balls.map(ball => ball.hp <= 0);
        if (down[0] || down[1]) {
            winner = down[0] && down[1] ? (random() < 0.5 ? 0 : 1) : down[0] ? 1 : 0;
            record();
            break;
        }
        if (step % RECORD_EVERY === 0) record();
    }
    let timeout = false;
    if (winner === null) {
        timeout = true;
        const [ratioA, ratioB] = balls.map(ball => ball.hp / ball.maxHp);
        winner = ratioA === ratioB ? (random() < 0.5 ? 0 : 1) : ratioA > ratioB ? 0 : 1;
    }
    return {
        seed,
        winner,
        timeout,
        fps: 1 / (STEP * RECORD_EVERY),
        size: ARENA_SIZE,
        frames,
        hp: balls.map(ball => Math.round(ball.hp)),
        maxHp: balls.map(ball => ball.maxHp)
    };
}

// ---- Storage ------------------------------------------------------------------------

function bountyStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.bounties)) plus.bounties = {};
    const store = plus.bounties;
    if (!Array.isArray(store.items)) store.items = [];
    store.items = store.items.filter(item => plainObject(item) && typeof item.target === 'string');
    if (!Number.isSafeInteger(store.nextId)) store.nextId = Math.max(1, ...store.items.map(item => (item.id || 0) + 1));
    if (!plainObject(store.records)) store.records = {};
    return store;
}

function arenaMemory(state) {
    state.arena ||= { battles: new Map(), challenges: new Map(), busy: new Map(), cooldowns: new Map() };
    return state.arena;
}

function openBounty(state, targetId) {
    return bountyStore(state).items.find(item => item.status === 'open' && item.target === targetId) || null;
}

function bountyView(state, item, deps) {
    const target = state.accounts.get(item.target);
    return {
        id: item.id,
        username: target?.username || item.target,
        avatar: target ? deps.mediaUrl(target, 'avatar') : null,
        amount: item.amount,
        reason: item.reason || '',
        by: item.by,
        at: item.at,
        escapes: item.escapes || 0,
        status: item.status,
        claimedBy: item.claimedBy || null
    };
}

function ballOf(account) {
    return canUseBall(account, account.arenaBall) ? account.arenaBall : DEFAULT_BALL;
}

function fighter(account, deps) {
    return { username: account.username, ball: ballOf(account), avatar: deps.mediaUrl(account, 'avatar') };
}

function battleSummary(battle) {
    return {
        id: battle.id,
        players: battle.players,
        winner: battle.winner,
        bounty: battle.bounty,
        practice: Boolean(battle.practice),
        at: battle.at,
        endsAt: battle.endsAt
    };
}

function record(store, id) {
    store.records[id] ||= { wins: 0, losses: 0, bounties: 0, earned: 0 };
    return store.records[id];
}

// ---- Battles ------------------------------------------------------------------------

async function startBattle(ctx, challenger, target, channelId) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    const now = Date.now();
    const store = bountyStore(state);
    const bounty = openBounty(state, userId(target));
    const players = [fighter(challenger, d), fighter(target, d)];
    const fight = simulateBattle(players[0].ball, players[1].ball);
    const duration = Math.ceil((fight.frames.length / fight.fps) * 1000);
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        winner: fight.winner,
        fight,
        at: now,
        endsAt: now + duration + 2500,
        bounty: bounty ? { id: bounty.id, amount: bounty.amount, target: target.username } : null,
        channel: channelId
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    memory.busy.set(userId(challenger), battle.endsAt);
    memory.busy.set(userId(target), battle.endsAt);
    memory.cooldowns.set(userId(challenger), now);

    // The result is settled now, but only announced once the fight has played out.
    const winnerAccount = fight.winner === 0 ? challenger : target;
    const loserAccount = fight.winner === 0 ? target : challenger;
    record(store, userId(winnerAccount)).wins += 1;
    record(store, userId(loserAccount)).losses += 1;
    let claimed = false;
    let accountChanged = false;
    if (bounty) {
        if (fight.winner === 0) {
            claimed = true;
            bounty.status = 'claimed';
            bounty.claimedBy = challenger.username;
            bounty.claimedAt = new Date(now).toISOString();
            features.addXp(challenger, bounty.amount);
            const stats = record(store, userId(challenger));
            stats.bounties += 1;
            stats.earned += bounty.amount;
            accountChanged = true;
        } else {
            bounty.escapes = (bounty.escapes || 0) + 1;
        }
    }
    battle.claimed = claimed;
    await d.saveExtras(state);
    if (accountChanged) {
        await d.saveAccountsNow([userId(challenger)]);
        state.usersCache = null;
    }
    d.recordAudit?.(state, { actor: challenger.username, action: 'arena.battle', target: target.username, details: `${players[0].ball} vs ${players[1].ball}; ${winnerAccount.username} won${claimed ? `; claimed ${bounty.amount} XP bounty` : ''}` });

    const summary = battleSummary(battle);
    d.liveSend(state, [userId(challenger), userId(target)], 'arenaBattle', summary);
    if (channelId) {
        const ballName = player => BALLS[player.ball].name;
        const intro = bounty
            ? `🎯 **${challenger.username}** (${ballName(players[0])}) is going after the **${bounty.amount.toLocaleString()} XP** bounty on **${target.username}** (${ballName(players[1])})!`
            : `⚔️ **${challenger.username}** (${ballName(players[0])}) vs **${target.username}** (${ballName(players[1])})! Watch the fight below.`;
        await d.postChannelMessage(state, channelId, 'System', intro, 'system', { battleId: battle.id }).catch(() => {});
        const timer = setTimeout(() => {
            const text = claimed
                ? `🏆 **${challenger.username}** beat **${target.username}** and claimed the **${bounty.amount.toLocaleString()} XP** bounty!`
                : bounty
                    ? `🏃 **${target.username}** survived **${challenger.username}**. The ${bounty.amount.toLocaleString()} XP bounty is still up for grabs.`
                    : `🏆 **${winnerAccount.username}** won the fight against **${loserAccount.username}**${fight.timeout ? ' on health when time ran out' : ''}!`;
            d.postChannelMessage(state, channelId, 'System', text, 'system').catch(() => {});
        }, duration + 500);
        timer.unref?.();
    }
    return battle;
}

// Practice fights against the Orbit bot: instant, private, and nothing is at stake.
const BOT_NAME = 'Orbit';
function practiceBattle(ctx, account, botBall) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    const ids = Object.keys(BALLS).filter(id => !BALLS[id].devOnly);
    const ball = canUseBall(account, botBall) ? botBall : ids[crypto.randomInt(ids.length)];
    const players = [fighter(account, d), { username: BOT_NAME, ball, avatar: null, bot: true }];
    const fight = simulateBattle(players[0].ball, ball);
    const now = Date.now();
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        winner: fight.winner,
        fight,
        at: now,
        endsAt: now + Math.ceil((fight.frames.length / fight.fps) * 1000) + 2500,
        bounty: null,
        practice: true,
        owner: userId(account)
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    return battle;
}

function checkFighter(state, account, label) {
    const memory = arenaMemory(state);
    if ((memory.busy.get(userId(account)) || 0) > Date.now()) throw httpError(409, `${label} already in a fight.`);
}

async function challengeRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start fights while muted.');
    const body = await d.readJson(request);
    const wanted = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    if (wanted === BOT_NAME.toLowerCase() && !state.accounts.has(wanted)) {
        const battle = practiceBattle(ctx, account, body.botBall);
        d.sendJson(ctx.response, 200, { battle: battleSummary(battle), practice: true });
        return true;
    }
    const target = state.accounts.get(wanted);
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    if (userId(target) === userId(account)) throw httpError(400, 'You can’t fight yourself.');
    const memory = arenaMemory(state);
    const wait = CHALLENGE_COOLDOWN_MS - (Date.now() - (memory.cooldowns.get(userId(account)) || 0));
    if (wait > 0) throw httpError(429, `Catch your breath first. Try again in ${Math.ceil(wait / 1000)}s.`);
    checkFighter(state, account, 'You’re');
    checkFighter(state, target, `${target.username} is`);
    const channelId = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, userId(account))
        ? body.channel : '';
    // Wanted members can't run from a challenge.
    if (openBounty(state, userId(target))) {
        const battle = await startBattle(ctx, account, target, channelId);
        d.sendJson(ctx.response, 200, { battle: battleSummary(battle) });
        return true;
    }
    for (const [id, item] of memory.challenges) {
        if (item.expires < Date.now()) memory.challenges.delete(id);
        else if (item.from === userId(account) && item.to === userId(target)) throw httpError(409, `You already challenged ${target.username}. Wait for them to answer.`);
    }
    const challenge = {
        id: crypto.randomBytes(6).toString('hex'),
        from: userId(account),
        to: userId(target),
        channel: channelId,
        expires: Date.now() + CHALLENGE_MS
    };
    memory.challenges.set(challenge.id, challenge);
    d.liveSend(state, [userId(target)], 'arenaChallenge', {
        id: challenge.id,
        from: fighter(account, d),
        expires: challenge.expires
    });
    d.sendJson(ctx.response, 200, { pending: true, target: target.username, expiresIn: CHALLENGE_MS });
    return true;
}

async function answerRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const memory = arenaMemory(state);
    const challenge = memory.challenges.get(match[1]);
    if (challenge && challenge.expires < Date.now()) memory.challenges.delete(match[1]);
    if (!challenge || challenge.to !== userId(account) || challenge.expires < Date.now()) throw httpError(404, 'That challenge has run out.');
    memory.challenges.delete(challenge.id);
    const challenger = state.accounts.get(challenge.from);
    if (!challenger) throw httpError(404, 'That member is gone.');
    if (match[2] === 'decline') {
        d.liveSend(state, [challenge.from], 'arenaDeclined', { username: account.username });
        d.sendJson(ctx.response, 200, { declined: true });
        return true;
    }
    checkFighter(state, account, 'You’re');
    checkFighter(state, challenger, `${challenger.username} is`);
    const battle = await startBattle(ctx, challenger, account, challenge.channel);
    d.sendJson(ctx.response, 200, { battle: battleSummary(battle) });
    return true;
}

async function battleRoute(ctx, match) {
    const { state, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const battle = arenaMemory(state).battles.get(match[1]);
    if (!battle) throw httpError(404, 'That fight is too old to watch.');
    d.sendJson(ctx.response, 200, { battle: { ...battleSummary(battle), fight: battle.fight, balls: roster(null, true) } });
    return true;
}

async function ballRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    if (!BALLS[body.ball]) throw httpError(400, 'Pick one of the balls.');
    if (!canUseBall(account, body.ball)) throw httpError(403, 'That ball is for developers only.');
    const before = account.arenaBall;
    account.arenaBall = body.ball;
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        account.arenaBall = before;
        throw error;
    }
    state.usersCache = null;
    d.sendJson(ctx.response, 200, { ball: account.arenaBall });
    return true;
}

async function overviewRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const store = bountyStore(state);
    const memory = arenaMemory(state);
    const leaders = Object.entries(store.records)
        .map(([id, stats]) => ({ username: state.accounts.get(id)?.username, ...stats }))
        .filter(entry => entry.username)
        .sort((a, b) => b.wins - a.wins || a.losses - b.losses)
        .slice(0, 10);
    d.sendJson(ctx.response, 200, {
        balls: roster(account),
        ball: ballOf(account),
        record: store.records[userId(account)] || { wins: 0, losses: 0, bounties: 0, earned: 0 },
        wanted: store.items.filter(item => item.status === 'open').map(item => bountyView(state, item, d)).sort((a, b) => b.amount - a.amount),
        claimed: store.items.filter(item => item.status === 'claimed').slice(-10).reverse().map(item => bountyView(state, item, d)),
        battles: [...memory.battles.values()].filter(battle => !battle.practice || battle.owner === userId(account)).reverse().slice(0, 10).map(battleSummary),
        leaders,
        canPlaceBounties: account.role === 'developer'
    });
    return true;
}

// ---- Bounties ------------------------------------------------------------------------

async function placeBountyRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can put bounties on people.');
    const body = await d.readJson(request);
    const target = state.accounts.get(String(body.username || '').trim().replace(/^@/, '').toLowerCase());
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    const amount = Math.floor(Number(body.amount));
    if (!Number.isFinite(amount) || amount < MIN_BOUNTY || amount > MAX_BOUNTY) throw httpError(400, `Bounties are ${MIN_BOUNTY}–${MAX_BOUNTY.toLocaleString()} XP.`);
    const reason = String(body.reason || '').trim().replace(/\s+/g, ' ');
    if (reason.length > 120) throw httpError(400, 'Keep the reason under 120 characters.');
    const store = bountyStore(state);
    const before = structuredClone(store.items);
    let item = openBounty(state, userId(target));
    if (item) {
        item.amount = Math.min(MAX_BOUNTY, item.amount + amount);
        if (reason) item.reason = reason;
    } else {
        item = { id: store.nextId++, target: userId(target), amount, reason, by: account.username, at: new Date().toISOString(), status: 'open', escapes: 0 };
        store.items.push(item);
        store.items = store.items.slice(-200);
    }
    try {
        await d.saveExtras(state);
    } catch (error) {
        store.items = before;
        throw error;
    }
    d.recordAudit?.(state, { actor: account.username, action: 'bounty.place', target: target.username, details: `${amount} XP${reason ? `: ${reason}` : ''}` });
    const view = bountyView(state, item, d);
    d.liveSend(state, null, 'wanted', view);
    d.sendJson(ctx.response, 200, { bounty: view });
    return true;
}

async function cancelBountyRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'DELETE') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can take bounties down.');
    const item = bountyStore(state).items.find(entry => entry.id === Number(match[1]) && entry.status === 'open');
    if (!item) throw httpError(404, 'That bounty isn’t open.');
    item.status = 'cancelled';
    try {
        await d.saveExtras(state);
    } catch (error) {
        item.status = 'open';
        throw error;
    }
    const target = state.accounts.get(item.target);
    d.recordAudit?.(state, { actor: account.username, action: 'bounty.cancel', target: target?.username || item.target, details: `${item.amount} XP` });
    d.liveSend(state, null, 'wantedCleared', { id: item.id, username: target?.username || item.target });
    d.sendJson(ctx.response, 200, { ok: true });
    return true;
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/arena')) return false;
    const routes = [
        [/^\/api\/arena$/, overviewRoute],
        [/^\/api\/arena\/ball$/, ballRoute],
        [/^\/api\/arena\/challenge$/, challengeRoute],
        [/^\/api\/arena\/challenges\/([a-f0-9]{12})\/(accept|decline)$/, answerRoute],
        [/^\/api\/arena\/battles\/([a-f0-9]{12})$/, battleRoute],
        [/^\/api\/arena\/bounties$/, placeBountyRoute],
        [/^\/api\/arena\/bounties\/(\d{1,9})$/, cancelBountyRoute]
    ];
    for (const [pattern, route] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            ctx.deps.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            ctx.deps.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    ctx.deps.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

module.exports = {
    ARENA_SIZE,
    BALLS,
    DEFAULT_BALL,
    BOT_NAME,
    roster,
    simulateBattle,
    openBounty,
    handle
};
