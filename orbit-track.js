'use strict';

// ---- Race tracks --------------------------------------------------------------------------------
// Builds a random track and rolls eight balls down it. Every ball has the same size, weight and
// grip, so anyone can win. The whole race is worked out here in one go and then played back by the
// page, the same way ball fights are.

const WIDTH = 400;
const R = 11;
const FPS = 20;
const RATE = 120;
const SUB = RATE / FPS;
const GRAVITY = 430;
const TOP_SPEED = 330;
const MAX_SECONDS = 80;
const BAR = 4;      // half the thickness of a rail, platform or spinner

function seeded(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Each section draws itself from y down and returns how tall it is.
const SECTIONS = {
    pegs(track, y, random) {
        for (let row = 0; row < 7; row++) {
            const shift = row % 2 ? 0.5 : 0;
            for (let n = 0; n < 7; n++) {
                const x = (n + shift + 0.25) * 62;
                if (x < 14 || x > WIDTH - 14 || random() < 0.1) continue;
                track.pegs.push([Math.round(x), Math.round(y + 30 + row * 54), 6]);
            }
        }
        return 410;
    },
    ramps(track, y, random) {
        const first = random() < 0.5 ? 0 : 1;
        for (let n = 0; n < 4; n++) {
            const top = y + 24 + n * 104, left = (n + first) % 2 === 0, reach = WIDTH * (0.72 + random() * 0.06);
            track.rails.push(left ? [0, top, Math.round(reach), Math.round(top + 62)] : [WIDTH, top, Math.round(WIDTH - reach), Math.round(top + 62)]);
        }
        return 440;
    },
    spinners(track, y, random) {
        for (const [n, x] of [[0, 0.26], [0, 0.74], [1, 0.5], [2, 0.24], [2, 0.76]]) {
            track.spins.push({ x: Math.round(x * WIDTH), y: Math.round(y + 78 + n * 128), reach: 56, arms: 2, speed: (random() < 0.5 ? -1 : 1) * (1.7 + random() * 1.1), turn: random() * 3 });
        }
        return 430;
    },
    bumpers(track, y, random) {
        for (const [x, down] of [[0.18, 50], [0.5, 84], [0.82, 50], [0.33, 170], [0.67, 170], [0.14, 262], [0.5, 256], [0.86, 262]]) {
            track.bumps.push([Math.round(x * WIDTH + (random() - 0.5) * 20), Math.round(y + down), Math.round(19 + random() * 7)]);
        }
        return 350;
    },
    slides(track, y, random) {
        for (let n = 0; n < 4; n++) {
            track.slides.push({ x: WIDTH / 2, y: Math.round(y + 44 + n * 88), half: 78, swing: WIDTH / 2 - 84, speed: 1.1 + random() * 0.7, turn: random() * 6 });
        }
        return 400;
    },
    fork(track, y, random) {
        const mid = WIDTH / 2, flip = random() < 0.5;
        track.rails.push([mid, y + 20, mid, y + 372]);
        // One lane is a staircase, the other is full of pegs.
        const low = flip ? mid : 0;
        for (let n = 0; n < 4; n++) {
            const left = n % 2 === 0, top = y + 50 + n * 84;
            track.rails.push(left ? [low, top, low + 142, top + 34] : [low + mid, top, low + mid - 142, top + 34]);
        }
        const other = flip ? 0 : mid;
        for (let row = 0; row < 6; row++) for (let n = 0; n < 3; n++) {
            const x = other + 34 + n * 62 + (row % 2 ? 31 : 0);
            if (x < other + 186) track.pegs.push([x, y + 54 + row * 56, 6]);
        }
        return 400;
    },
    funnel(track, y, random) {
        const gap = 42;
        track.rails.push([0, y + 20, WIDTH / 2 - gap, y + 176], [WIDTH, y + 20, WIDTH / 2 + gap, y + 176]);
        track.spins.push({ x: WIDTH / 2, y: y + 268, reach: 66, arms: 1, speed: (random() < 0.5 ? -1 : 1) * (2.6 + random()), turn: random() * 3 });
        track.pegs.push([Math.round(WIDTH * 0.16), y + 262, 8], [Math.round(WIDTH * 0.84), y + 262, 8]);
        return 350;
    }
};

function build(random) {
    const track = { width: WIDTH, r: R, rails: [], pegs: [], bumps: [], spins: [], slides: [], marks: [] };
    const names = Object.keys(SECTIONS);
    for (let n = names.length - 1; n > 0; n--) { const k = Math.floor(random() * (n + 1)); [names[n], names[k]] = [names[k], names[n]]; }
    let y = 150;
    for (const name of names) { track.marks.push([name, y]); y += SECTIONS[name](track, y, random); }
    // The last squeeze before the line.
    track.rails.push([0, y + 10, 128, y + 96], [WIDTH, y + 10, WIDTH - 128, y + 96]);
    track.finish = y + 210;
    track.length = track.finish + 130;
    return track;
}

// How fast a bar's surface moves where a ball touches it.
function bars(track, t) {
    const list = [];
    for (const spin of track.spins) for (let arm = 0; arm < spin.arms; arm++) {
        const a = spin.turn + spin.speed * t + arm * Math.PI / 2, dx = Math.cos(a) * spin.reach, dy = Math.sin(a) * spin.reach;
        list.push({ x1: spin.x - dx, y1: spin.y - dy, x2: spin.x + dx, y2: spin.y + dy, spin });
    }
    for (const slide of track.slides) {
        const x = slide.x + Math.sin(slide.turn + slide.speed * t) * slide.swing;
        list.push({ x1: x - slide.half, y1: slide.y, x2: x + slide.half, y2: slide.y, push: Math.cos(slide.turn + slide.speed * t) * slide.swing * slide.speed });
    }
    return list;
}

function race(seed, count = 8) {
    const random = seeded(seed);
    const track = build(random);
    const rails = track.rails.map(([x1, y1, x2, y2]) => ({ x1, y1, x2, y2 }));
    const slots = Array.from({ length: count }, (_, n) => n);
    for (let n = count - 1; n > 0; n--) { const k = Math.floor(random() * (n + 1)); [slots[n], slots[k]] = [slots[k], slots[n]]; }
    const balls = slots.map((slot, n) => ({
        n, x: 62 + (slot % 4) * 92 + (slot > 3 ? 14 : 0), y: slot > 3 ? 44 : 78, vx: (random() - 0.5) * 50, vy: 0,
        best: 0, bestAt: 0, stuck: 0, loose: 0, place: null, at: null, pull: 1
    }));
    const frames = [], order = [];
    const hitBar = (ball, bar) => {
        const dx = bar.x2 - bar.x1, dy = bar.y2 - bar.y1, size = dx * dx + dy * dy;
        const k = Math.max(0, Math.min(1, ((ball.x - bar.x1) * dx + (ball.y - bar.y1) * dy) / size));
        const px = bar.x1 + dx * k, py = bar.y1 + dy * k;
        bounce(ball, px, py, BAR, 0.34, bar.spin ? -bar.spin.speed * (py - bar.spin.y) : bar.push || 0, bar.spin ? bar.spin.speed * (px - bar.spin.x) : 0);
    };
    const bounce = (ball, px, py, size, spring, sx = 0, sy = 0, kick = 0) => {
        const dx = ball.x - px, dy = ball.y - py, d = Math.hypot(dx, dy) || 0.001, reach = R + size;
        if (d >= reach) return;
        const nx = dx / d, ny = dy / d;
        ball.x = px + nx * reach; ball.y = py + ny * reach;
        const into = (ball.vx - sx) * nx + (ball.vy - sy) * ny;
        if (into >= 0) return;
        const push = Math.max(-into * (1 + spring), kick ? -into + kick : 0);
        ball.vx += nx * push; ball.vy += ny * push;
    };
    let time = 0, doneAt = null;
    for (let frame = 0; frame < MAX_SECONDS * FPS; frame++) {
        frames.push(balls.flatMap(ball => [Math.round(ball.x * 2) / 2, Math.round(ball.y)]));
        if (doneAt !== null && time > doneAt + 1.4) break;
        // The pack stays close: whoever is behind rolls a touch quicker, whoever leads a touch slower.
        const still = balls.filter(ball => ball.at === null).sort((a, b) => b.y - a.y);
        still.forEach((ball, rank) => { ball.pull = 1 + (rank / Math.max(1, count - 1) - 0.4) * 0.22; });
        for (let sub = 0; sub < SUB; sub++) {
            time += 1 / RATE;
            const moving = bars(track, time);
            for (const ball of balls) {
                if (ball.y > track.length - 30) { ball.vx = ball.vy = 0; continue; }
                ball.vy += GRAVITY * ball.pull / RATE;
                ball.vx += (random() - 0.5) * 9;
                ball.vx *= 0.9992;
                const speed = Math.hypot(ball.vx, ball.vy);
                if (speed > TOP_SPEED) { ball.vx *= TOP_SPEED / speed; ball.vy *= TOP_SPEED / speed; }
                ball.x += ball.vx / RATE; ball.y += ball.vy / RATE;
                if (ball.x < R) { ball.x = R; ball.vx = Math.abs(ball.vx) * 0.5; }
                if (ball.x > WIDTH - R) { ball.x = WIDTH - R; ball.vx = -Math.abs(ball.vx) * 0.5; }
                if (ball.loose < time) {
                    for (const bar of rails) if (ball.y > Math.min(bar.y1, bar.y2) - 20 && ball.y < Math.max(bar.y1, bar.y2) + 20) hitBar(ball, bar);
                    for (const bar of moving) if (Math.abs(ball.y - (bar.y1 + bar.y2) / 2) < 90) hitBar(ball, bar);
                    for (const [x, y, r] of track.pegs) if (Math.abs(ball.y - y) < 24) bounce(ball, x, y, r, 0.45);
                    for (const [x, y, r] of track.bumps) if (Math.abs(ball.y - y) < 42) bounce(ball, x, y, r, 0.9, 0, 0, 210);
                }
                if (ball.y > ball.best + 14) { ball.best = ball.y; ball.bestAt = time; }
                else if (ball.at === null && time - ball.bestAt > 2.2) {
                    // Wedged somewhere. A hop frees most of them; if not, it slips through.
                    ball.stuck++; ball.bestAt = time;
                    ball.vy = -230; ball.vx = (random() - 0.5) * 420;
                    if (ball.stuck > 1) { ball.loose = time + 0.55; ball.vy = 120; ball.stuck = 0; }
                }
                if (ball.at === null && ball.y >= track.finish) { ball.at = time; order.push(ball.n); ball.place = order.length; if (order.length === count) doneAt = time; }
            }
            for (let i = 0; i < count; i++) for (let j = i + 1; j < count; j++) {
                const a = balls[i], b = balls[j], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
                if (d >= R * 2 || d === 0 || a.y > track.length - 40 || b.y > track.length - 40) continue;
                const nx = dx / d, ny = dy / d, gap = (R * 2 - d) / 2;
                a.x -= nx * gap; a.y -= ny * gap; b.x += nx * gap; b.y += ny * gap;
                const into = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
                if (into < 0) { const push = -into * 0.78; a.vx -= nx * push; a.vy -= ny * push; b.vx += nx * push; b.vy += ny * push; }
            }
        }
        // Nobody waits forever for the last one.
        if (doneAt === null && order.length >= 3 && time > balls[order[2]].at + 9) doneAt = time;
    }
    for (const ball of balls.filter(item => item.at === null).sort((a, b) => b.y - a.y)) order.push(ball.n);
    return { seed, track, fps: FPS, frames, order, times: balls.map(ball => (ball.at === null ? null : Math.round(ball.at * 100) / 100)), seconds: frames.length / FPS };
}

module.exports = { race, build, seeded, WIDTH, R, FPS, SECTIONS };
