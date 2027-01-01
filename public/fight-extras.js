'use strict';
// Everything extra a fight can draw: ball styles, walkouts, 2v2 combo moves and secret fusions.
// Only downloaded when someone opens the Arena or a fight, so the rest of the site never waits on it.
// Nothing in here decides anything. It draws what the server already worked out.
(() => {
    const TAU = Math.PI * 2;
    const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
    const ease = k => 1 - (1 - clamp(k)) ** 3;
    const easeIn = k => clamp(k) ** 3;
    const pop = k => { const c = clamp(k); return c === 0 ? 0 : 1 + 2.4 * (c - 1) ** 3 + 1.4 * (c - 1) ** 2; };
    // The same number for the same input every time, so particles don't jitter between frames.
    const noise = n => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
    const TEAM = ['120,180,255', '255,120,120'];
    const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
    const circle = (ctx, x, y, r) => { ctx.beginPath(); ctx.arc(x, y, Math.max(0, r), 0, TAU); };
    function glow(ctx, x, y, r, inner, outer = 'transparent') {
        const paint = ctx.createRadialGradient(x, y, 0, x, y, Math.max(1, r));
        paint.addColorStop(0, inner);
        paint.addColorStop(1, outer);
        ctx.fillStyle = paint;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    function star(ctx, x, y, r, points = 4, inner = 0.32, turn = 0) {
        ctx.beginPath();
        for (let n = 0; n < points * 2; n++) {
            const reach = n % 2 ? r * inner : r, a = turn - Math.PI / 2 + (n / points) * Math.PI;
            if (n) ctx.lineTo(x + Math.cos(a) * reach, y + Math.sin(a) * reach); else ctx.moveTo(x + Math.cos(a) * reach, y + Math.sin(a) * reach);
        }
        ctx.closePath();
    }
    function heart(ctx, x, y, s) {
        ctx.beginPath();
        ctx.moveTo(x, y + s * 0.9);
        ctx.bezierCurveTo(x - s * 1.5, y - s * 0.2, x - s * 0.7, y - s * 1.2, x, y - s * 0.35);
        ctx.bezierCurveTo(x + s * 0.7, y - s * 1.2, x + s * 1.5, y - s * 0.2, x, y + s * 0.9);
    }
    function bolt(ctx, x1, y1, x2, y2, wild, seed, steps = 8) {
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        const dx = x2 - x1, dy = y2 - y1, d = Math.hypot(dx, dy) || 1;
        for (let n = 1; n < steps; n++) {
            const off = (noise(seed + n * 7.3) - 0.5) * wild;
            ctx.lineTo(x1 + dx * (n / steps) - (dy / d) * off, y1 + dy * (n / steps) + (dx / d) * off);
        }
        ctx.lineTo(x2, y2);
    }

    // ---- Trails -------------------------------------------------------------------------------
    // points: newest first, each { x, y, f } where f is the recorded frame it came from.
    const TRAILS = {
        smoke(ctx, p, k, r) {
            ctx.fillStyle = `rgba(196,200,212,${0.3 * (1 - k)})`;
            circle(ctx, p.x + (noise(p.f) - 0.5) * r * 0.7, p.y - k * 16 + (noise(p.f + 9) - 0.5) * r * 0.5, r * (0.42 + k * 0.55)); ctx.fill();
        },
        flame(ctx, p, k, r, now) {
            const flick = 0.85 + 0.3 * noise(p.f + Math.floor(now / 50));
            const size = r * (1 - k) * flick;
            const x = p.x + (noise(p.f * 3) - 0.5) * r * 0.5, y = p.y - k * 20;
            glow(ctx, x, y, size * 1.25 + 2, `rgba(255,${Math.round(210 - 150 * k)},${Math.round(90 - 80 * k)},${0.8 * (1 - k)})`, 'rgba(255,60,0,0)');
        },
        bubbles(ctx, p, k, r) {
            const size = 2.5 + noise(p.f) * 6, x = p.x + (noise(p.f + 4) - 0.5) * r * 1.3, y = p.y - k * 24 + (noise(p.f + 8) - 0.5) * r;
            ctx.fillStyle = `rgba(120,205,255,${0.28 * (1 - k)})`; circle(ctx, x, y, size); ctx.fill();
            ctx.strokeStyle = `rgba(190,236,255,${1 - k * k})`; ctx.lineWidth = 1.6;
            circle(ctx, x, y, size); ctx.stroke();
            ctx.fillStyle = `rgba(255,255,255,${0.8 * (1 - k)})`;
            circle(ctx, x - size * 0.35, y - size * 0.35, size * 0.22); ctx.fill();
        },
        hearts(ctx, p, k, r) {
            ctx.fillStyle = `rgba(255,${70 + Math.round(80 * noise(p.f))},140,${1 - k * k})`;
            heart(ctx, p.x + (noise(p.f + 2) - 0.5) * r * 1.3, p.y + (noise(p.f + 5) - 0.5) * r * 1.2 - k * 14, (5 + 3 * noise(p.f + 8)) * (1 - k * 0.5)); ctx.fill();
        },
        frost(ctx, p, k, r, now) {
            ctx.fillStyle = `rgba(190,230,255,${0.14 * (1 - k)})`;
            circle(ctx, p.x, p.y, r * (0.95 - k * 0.4)); ctx.fill();
            if (p.f % 2) return;
            const x = p.x + (noise(p.f) - 0.5) * r * 1.4, y = p.y + (noise(p.f + 6) - 0.5) * r * 1.2 + k * 8, s = 3 + noise(p.f + 3) * 4, turn = now / 900 + p.f;
            ctx.strokeStyle = `rgba(226,246,255,${0.95 * (1 - k)})`; ctx.lineWidth = 1.3;
            ctx.beginPath();
            for (let arm = 0; arm < 3; arm++) {
                const a = turn + arm * (Math.PI / 3);
                ctx.moveTo(x - Math.cos(a) * s, y - Math.sin(a) * s); ctx.lineTo(x + Math.cos(a) * s, y + Math.sin(a) * s);
            }
            ctx.stroke();
        },
        petals(ctx, p, k, r, now) {
            for (let n = 0; n < 2; n++) {
                const x = p.x + (noise(p.f + n * 11) - 0.5) * r * 1.7 + Math.sin(now / 400 + p.f) * 5 * k, y = p.y + (noise(p.f + 7 + n * 5) - 0.5) * r * 1.3 + k * 16;
                ctx.save();
                ctx.translate(x, y); ctx.rotate(now / 500 + p.f * 1.7 + n * 2);
                ctx.fillStyle = `rgba(255,${150 + Math.round(60 * noise(p.f + n))},196,${1 - k * k})`;
                ctx.beginPath(); ctx.moveTo(0, -7); ctx.quadraticCurveTo(7, -1, 0, 7.5); ctx.quadraticCurveTo(-7, -1, 0, -7); ctx.fill();
                ctx.restore();
            }
        },
        pixels(ctx, p, k, r) {
            const colors = ['0,229,255', '255,46,136', '255,230,0', '120,255,120'];
            for (let n = 0; n < 2; n++) {
                const s = Math.round((11 - k * 7) * (0.6 + 0.6 * noise(p.f + n)));
                const x = Math.round((p.x + (noise(p.f * 2 + n) - 0.5) * r * 1.5) / 4) * 4, y = Math.round((p.y + (noise(p.f * 5 + n) - 0.5) * r * 1.5) / 4) * 4;
                ctx.fillStyle = `rgba(${colors[(p.f + n) % 4]},${1 - k * k})`;
                ctx.fillRect(x - s / 2, y - s / 2, s, s);
            }
        },
        stardust(ctx, p, k, r, now) {
            for (let n = 0; n < 2; n++) {
                const twinkle = 0.55 + 0.45 * Math.sin(now / 90 + p.f * 2 + n * 3);
                ctx.fillStyle = n ? `rgba(255,255,255,${(1 - k * k) * twinkle})` : `rgba(255,214,110,${(1 - k * k) * twinkle})`;
                star(ctx, p.x + (noise(p.f + n * 13) - 0.5) * r * 1.6, p.y + (noise(p.f + n * 17 + 5) - 0.5) * r * 1.6 + k * 6, 4 + 6 * noise(p.f + n) * (1 - k * 0.5)); ctx.fill();
            }
        },
        cash(ctx, p, k, r, now) {
            ctx.save();
            ctx.translate(p.x + (noise(p.f) - 0.5) * r * 1.4, p.y + (noise(p.f + 3) - 0.5) * r + k * 20);
            ctx.rotate(Math.sin(now / 260 + p.f) * 0.7 + noise(p.f) * 3);
            ctx.scale(1, 0.45 + 0.55 * Math.abs(Math.cos(now / 240 + p.f)));
            ctx.globalAlpha = 1 - k * k;
            ctx.fillStyle = '#f5dd3d'; ctx.fillRect(-8, -5, 16, 10);
            ctx.strokeStyle = '#6d5b06'; ctx.lineWidth = 1; ctx.strokeRect(-6.5, -3.5, 13, 7);
            ctx.fillStyle = '#6d5b06'; ctx.font = `900 6px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('€$', 0, 0.4);
            ctx.restore();
        }
    };
    // These follow the path as one line instead of dropping things along it.
    const RIBBONS = {
        // A bad signal: torn strips of picture that never sit still.
        static(ctx, points, r, now) {
            points.forEach((p, n) => {
                if (!n || n % 2) return;
                const k = n / points.length, tear = Math.floor(now / 70) + Math.floor(p.f);
                for (let band = 0; band < 5; band++) {
                    const off = (noise(tear + band * 7.7) - 0.5) * r * 1.9, tall = r * 0.3, wide = r * (0.5 + 0.9 * noise(tear * 1.3 + band));
                    const y = p.y + (band - 2.5) * r * 0.36, shade = noise(tear * 2.1 + band);
                    ctx.fillStyle = shade > 0.86 ? `rgba(255,46,126,${0.85 * (1 - k)})` : shade > 0.72 ? `rgba(60,235,255,${0.85 * (1 - k)})` : `rgba(${Math.round(150 + 100 * shade)},${Math.round(155 + 100 * shade)},${Math.round(170 + 85 * shade)},${0.55 * (1 - k)})`;
                    ctx.fillRect(p.x + off - wide / 2, y, wide, tall * (0.35 + 0.6 * shade));
                }
            });
        },
        neon(ctx, points, r) {
            for (const [color, width, alpha] of [['0,240,255', r * 0.85, 0.16], ['255,40,200', r * 0.42, 0.4], ['255,255,255', r * 0.14, 0.95]]) segments(ctx, points, k => `rgba(${color},${alpha * (1 - k)})`, k => width * (1 - k * 0.75));
        },
        rainbow(ctx, points, r) {
            const colors = ['255,72,72', '255,160,50', '255,230,70', '80,214,110', '70,160,255', '170,100,255'];
            colors.forEach((color, band) => {
                const off = (band - 2.5) * (r / 3.1);
                segments(ctx, points, k => `rgba(${color},${0.9 * (1 - k)})`, () => r / 2.9, off, 'butt');
            });
        },
        lightning(ctx, points, r, now) {
            const beat = Math.floor(now / 55);
            const bent = points.map((p, n) => (n ? { x: p.x + (noise(p.f * 3 + beat) - 0.5) * r * 0.9, y: p.y + (noise(p.f * 5 + beat) - 0.5) * r * 0.9 } : p));
            segments(ctx, bent, k => `rgba(90,150,255,${0.35 * (1 - k)})`, () => 9);
            segments(ctx, bent, k => `rgba(235,244,255,${1 - k})`, k => 2.6 * (1 - k * 0.6));
        }
    };
    function segments(ctx, points, color, width, off = 0, cap = 'round') {
        ctx.lineCap = cap;
        for (let n = 0; n + 1 < points.length; n++) {
            const a = points[n], b = points[n + 1], k = n / points.length;
            const d = Math.hypot(b.x - a.x, b.y - a.y) || 1, nx = -(b.y - a.y) / d * off, ny = (b.x - a.x) / d * off;
            ctx.strokeStyle = color(k); ctx.lineWidth = Math.max(0.5, width(k));
            ctx.beginPath(); ctx.moveTo(a.x + nx, a.y + ny); ctx.lineTo(b.x + nx, b.y + ny); ctx.stroke();
        }
        ctx.lineCap = 'butt';
    }
    function drawTrail(ctx, id, points, r, now, lite = false) {
        if (points.length < 2) return;
        if (RIBBONS[id]) return RIBBONS[id](ctx, points, r, now);
        const draw = TRAILS[id];
        if (!draw) return;
        // Oldest first, so the newest piece sits on top. Performance mode draws half of them.
        for (let n = points.length - 1; n >= 0; n--) if (!lite || n % 2 === 0) draw(ctx, points[n], n / points.length, r, now);
    }

    // ---- Hats ---------------------------------------------------------------------------------
    // Drawn as if the ball were 30 wide from middle to edge, with 0,0 at the very top of the ball.
    const HATS = {
        party(ctx) {
            ctx.save(); ctx.rotate(-0.16);
            const paint = ctx.createLinearGradient(-13, 0, 13, 0); paint.addColorStop(0, '#ff5c8a'); paint.addColorStop(1, '#c42a63');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-14, 5); ctx.quadraticCurveTo(0, 9, 14, 5); ctx.lineTo(0, -31); ctx.closePath(); ctx.fill();
            ctx.save(); ctx.clip(); ctx.strokeStyle = '#ffe36b'; ctx.lineWidth = 3.4;
            for (let n = 0; n < 4; n++) { ctx.beginPath(); ctx.moveTo(-18, 2 - n * 10); ctx.lineTo(18, -8 - n * 10); ctx.stroke(); }
            ctx.restore();
            ctx.fillStyle = '#fff'; star(ctx, 0, -32, 7, 8, 0.45); ctx.fill();
            ctx.restore();
        },
        propeller(ctx, now) {
            ctx.save(); ctx.beginPath(); ctx.moveTo(-20, 7); ctx.bezierCurveTo(-20, -22, 20, -22, 20, 7); ctx.quadraticCurveTo(0, 0, -20, 7); ctx.clip();
            // Panels meet at the button on top.
            [['#e5484d', -20, -9], ['#3e82f7', -9, 1], ['#ffc53d', 1, 11], ['#46a758', 11, 20]].forEach(([color, from, to]) => { ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, -18); ctx.quadraticCurveTo(from * 1.25, -16, from * 1.05, 9); ctx.lineTo(to * 1.05, 9); ctx.quadraticCurveTo(to * 1.25, -16, 0, -18); ctx.fill(); });
            ctx.restore();
            ctx.fillStyle = '#2f3440'; ctx.beginPath(); ctx.ellipse(12, 5, 15, 3.6, 0.08, 0, TAU); ctx.fill();
            ctx.fillRect(-1.2, -21, 2.4, 7);
            const wide = Math.abs(Math.cos(now / 45)) * 17 + 3;
            ctx.fillStyle = '#ffc53d'; ctx.beginPath(); ctx.ellipse(-wide / 2, -21.5, wide / 2, 2.6, 0, 0, TAU); ctx.fill();
            ctx.fillStyle = '#e5484d'; ctx.beginPath(); ctx.ellipse(wide / 2, -21.5, wide / 2, 2.6, 0, 0, TAU); ctx.fill();
        },
        headphones(ctx, now) {
            ctx.strokeStyle = '#23262f'; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(0, 30, 33, Math.PI * 1.08, Math.PI * 1.92); ctx.stroke();
            ctx.strokeStyle = '#4a4f5e'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(0, 30, 34.5, Math.PI * 1.14, Math.PI * 1.86); ctx.stroke();
            for (const side of [-1, 1]) {
                ctx.fillStyle = '#23262f'; ctx.beginPath(); ctx.ellipse(side * 31.5, 28, 7, 12, 0, 0, TAU); ctx.fill();
                ctx.fillStyle = `hsl(${(now / 14) % 360} 90% 60%)`; ctx.beginPath(); ctx.ellipse(side * 34, 28, 3, 7.5, 0, 0, TAU); ctx.fill();
            }
        },
        santa(ctx, now) {
            const swing = Math.sin(now / 260) * 3;
            const paint = ctx.createLinearGradient(-16, -20, 20, 6); paint.addColorStop(0, '#e5383b'); paint.addColorStop(1, '#a3171c');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-19, 4); ctx.quadraticCurveTo(-12, -27, 8, -26);
            ctx.quadraticCurveTo(27, -24, 29 + swing, -6); ctx.quadraticCurveTo(20, -15, 13, -12); ctx.quadraticCurveTo(18, -4, 19, 4); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.roundRect(-23, 0, 46, 10, 5); ctx.fill();
            circle(ctx, 29 + swing, -3, 5.5); ctx.fill();
        },
        cowboy(ctx) {
            ctx.fillStyle = '#7a4a22'; ctx.beginPath(); ctx.moveTo(-37, -4); ctx.quadraticCurveTo(-26, 9, 0, 8); ctx.quadraticCurveTo(26, 9, 37, -4); ctx.quadraticCurveTo(22, 2, 0, 1); ctx.quadraticCurveTo(-22, 2, -37, -4); ctx.fill();
            const paint = ctx.createLinearGradient(0, -24, 0, 4); paint.addColorStop(0, '#a5682f'); paint.addColorStop(1, '#81501f');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-17, 4); ctx.quadraticCurveTo(-17, -23, -9, -23); ctx.quadraticCurveTo(-3, -23, 0, -18); ctx.quadraticCurveTo(3, -23, 9, -23); ctx.quadraticCurveTo(17, -23, 17, 4); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#3c220d'; ctx.beginPath(); ctx.moveTo(-17, -2); ctx.quadraticCurveTo(0, 3, 17, -2); ctx.lineTo(17, 3); ctx.quadraticCurveTo(0, 8, -17, 3); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#ffd35c'; star(ctx, 0, 2.6, 3.6, 5, 0.45); ctx.fill();
        },
        cat(ctx) {
            for (const side of [-1, 1]) {
                ctx.save(); ctx.scale(side, 1);
                ctx.fillStyle = '#2b2d36'; ctx.beginPath(); ctx.moveTo(6, 3); ctx.quadraticCurveTo(12, -14, 24, -17); ctx.quadraticCurveTo(29, -2, 25, 13); ctx.closePath(); ctx.fill();
                ctx.fillStyle = '#ff9fbd'; ctx.beginPath(); ctx.moveTo(12, 2); ctx.quadraticCurveTo(15, -8, 22, -11); ctx.quadraticCurveTo(25, 0, 23, 8); ctx.closePath(); ctx.fill();
                ctx.restore();
            }
        },
        tophat(ctx) {
            ctx.save(); ctx.rotate(0.1);
            const paint = ctx.createLinearGradient(-16, 0, 16, 0); paint.addColorStop(0, '#34363f'); paint.addColorStop(0.35, '#4d505c'); paint.addColorStop(1, '#15161a');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-15, 3); ctx.lineTo(-17, -29); ctx.quadraticCurveTo(0, -34, 17, -29); ctx.lineTo(15, 3); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#b3202e'; ctx.beginPath(); ctx.moveTo(-15.4, -7); ctx.quadraticCurveTo(0, -3, 15.4, -7); ctx.lineTo(15, 1); ctx.quadraticCurveTo(0, 5, -15, 1); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#1c1d22'; ctx.beginPath(); ctx.ellipse(0, 3, 27, 5.4, 0, 0, TAU); ctx.fill();
            ctx.restore();
        },
        wizard(ctx, now) {
            const paint = ctx.createLinearGradient(-20, -40, 20, 6); paint.addColorStop(0, '#6a4bd8'); paint.addColorStop(1, '#2d1c78');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-17, 3); ctx.quadraticCurveTo(-8, -22, 4, -34); ctx.quadraticCurveTo(10, -41, 20, -34); ctx.quadraticCurveTo(11, -31, 12, -22); ctx.quadraticCurveTo(14, -8, 17, 3); ctx.closePath(); ctx.fill();
            ctx.fillStyle = '#23155f'; ctx.beginPath(); ctx.ellipse(0, 3.6, 31, 6, 0, 0, TAU); ctx.fill();
            ctx.fillStyle = '#ffd35c'; ctx.beginPath(); ctx.moveTo(-16, -1.4); ctx.quadraticCurveTo(0, 3, 16, -1.4); ctx.lineTo(17, 3); ctx.quadraticCurveTo(0, 7, -17, 3); ctx.closePath(); ctx.fill();
            for (const [x, y, n] of [[-4, -13, 0], [6, -22, 1], [6, -7, 2]]) { ctx.fillStyle = `rgba(255,224,130,${0.6 + 0.4 * Math.sin(now / 200 + n * 2)})`; star(ctx, x, y, 3.4); ctx.fill(); }
        },
        viking(ctx) {
            for (const side of [-1, 1]) {
                ctx.save(); ctx.scale(side, 1);
                const horn = ctx.createLinearGradient(18, 0, 40, -24); horn.addColorStop(0, '#cbb893'); horn.addColorStop(1, '#fffaf0');
                ctx.fillStyle = horn; ctx.beginPath(); ctx.moveTo(18, 4); ctx.quadraticCurveTo(39, 4, 37, -26); ctx.quadraticCurveTo(31, -8, 17, -8); ctx.closePath(); ctx.fill();
                ctx.restore();
            }
            const paint = ctx.createLinearGradient(-20, -18, 20, 6); paint.addColorStop(0, '#d3d8e2'); paint.addColorStop(1, '#7c8493');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-24, 8); ctx.quadraticCurveTo(-22, -18, 0, -19); ctx.quadraticCurveTo(22, -18, 24, 8); ctx.quadraticCurveTo(0, 0, -24, 8); ctx.fill();
            ctx.fillStyle = '#a5792b'; ctx.beginPath(); ctx.moveTo(-25, 10); ctx.quadraticCurveTo(0, 1, 25, 10); ctx.lineTo(24, 4); ctx.quadraticCurveTo(0, -5, -24, 4); ctx.closePath(); ctx.fill();
            ctx.fillRect(-2.6, -19, 5.2, 20);
        },
        halo(ctx, now) {
            const y = -11 + Math.sin(now / 420) * 2;
            glow(ctx, 0, y, 34, 'rgba(255,226,120,.35)', 'rgba(255,226,120,0)');
            ctx.strokeStyle = '#ffdf70'; ctx.lineWidth = 4.6; ctx.beginPath(); ctx.ellipse(0, y, 19, 6, 0, 0, TAU); ctx.stroke();
            ctx.strokeStyle = '#fffbe6'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.ellipse(0, y - 0.6, 19, 6, 0, 0, TAU); ctx.stroke();
        },
        horns(ctx, now) {
            for (const side of [-1, 1]) {
                ctx.save(); ctx.scale(side, 1);
                const paint = ctx.createLinearGradient(10, 6, 20, -26); paint.addColorStop(0, '#5a0710'); paint.addColorStop(1, '#ff3b47');
                ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(7, 3); ctx.quadraticCurveTo(24, -4, 15, -28); ctx.quadraticCurveTo(34, -10, 22, 10); ctx.closePath(); ctx.fill();
                glow(ctx, 15, -27, 7, `rgba(255,120,60,${0.5 + 0.3 * Math.sin(now / 130)})`, 'rgba(255,80,40,0)');
                ctx.restore();
            }
        },
        hardhat(ctx, now) {
            const paint = ctx.createLinearGradient(-24, -20, 24, 8); paint.addColorStop(0, '#ffe27a'); paint.addColorStop(0.5, '#ffc21a'); paint.addColorStop(1, '#c98a00');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-25, 6); ctx.bezierCurveTo(-25, -25, 25, -25, 25, 6); ctx.closePath(); ctx.fill();
            // The ridges over the top, then the brim.
            ctx.fillStyle = '#ffd84d'; ctx.beginPath(); ctx.moveTo(-5, 5); ctx.bezierCurveTo(-6, -24, 6, -24, 5, 5); ctx.closePath(); ctx.fill();
            ctx.strokeStyle = 'rgba(120,76,0,.45)'; ctx.lineWidth = 1.4;
            for (const side of [-1, 1]) { ctx.beginPath(); ctx.moveTo(side * 5, 5); ctx.quadraticCurveTo(side * 6.5, -14, side * 2.5, -16.5); ctx.stroke(); ctx.beginPath(); ctx.moveTo(side * 15, 5); ctx.quadraticCurveTo(side * 16, -9, side * 9, -15); ctx.stroke(); }
            ctx.fillStyle = '#e0a100'; ctx.beginPath(); ctx.ellipse(3, 6, 31, 4.6, 0, 0, TAU); ctx.fill();
            ctx.fillStyle = '#ffce38'; ctx.beginPath(); ctx.ellipse(3, 4.8, 31, 3.6, 0, 0, TAU); ctx.fill();
            // A lamp on the front, in case the power goes again.
            const lit = 0.75 + 0.25 * Math.sin(now / 240);
            glow(ctx, 0, -5, 20, `rgba(255,250,210,${0.6 * lit})`, 'rgba(255,240,160,0)');
            ctx.fillStyle = '#3a3d47'; ctx.beginPath(); ctx.roundRect(-6.5, -11, 13, 11, 3); ctx.fill();
            ctx.fillStyle = '#fffbe0'; circle(ctx, 0, -5.5, 3.9); ctx.fill();
        },
        astronaut(ctx, now) {
            // Glass all the way round, so it's drawn over the ball instead of on top of it.
            const y = 28.5, big = 39;
            ctx.fillStyle = '#d7dce6'; ctx.beginPath(); ctx.roundRect(-25, y + 29, 50, 11, 5); ctx.fill();
            ctx.fillStyle = '#8f98aa'; ctx.fillRect(-25, y + 34, 50, 2.4);
            ctx.fillStyle = 'rgba(150,200,255,.13)'; circle(ctx, 0, y, big); ctx.fill();
            ctx.strokeStyle = '#eef2f9'; ctx.lineWidth = 4.4; circle(ctx, 0, y, big); ctx.stroke();
            ctx.strokeStyle = 'rgba(120,132,156,.8)'; ctx.lineWidth = 1.3; circle(ctx, 0, y, big - 3); ctx.stroke();
            for (const side of [-1, 1]) { ctx.fillStyle = '#c3cad8'; ctx.beginPath(); ctx.roundRect(side * big - 4, y - 8, 8, 16, 3); ctx.fill(); ctx.fillStyle = side > 0 ? '#ff5d5d' : '#4d8dff'; ctx.fillRect(side * big - 4, y - 2, 8, 4); }
            ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.beginPath(); ctx.arc(0, y, big - 9, Math.PI * 1.12, Math.PI * 1.42); ctx.stroke();
            ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(0, y, big - 9, Math.PI * 1.5, Math.PI * 1.55); ctx.stroke();
            ctx.strokeStyle = '#c3cad8'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(24, y - 31); ctx.lineTo(30, y - 45); ctx.stroke();
            ctx.fillStyle = Math.floor(now / 500) % 2 ? '#ff5d5d' : '#7d2a2a'; circle(ctx, 30, y - 46, 2.8); ctx.fill();
        },
        crown(ctx, now) {
            const paint = ctx.createLinearGradient(-20, -20, 20, 6); paint.addColorStop(0, '#fff0a8'); paint.addColorStop(0.45, '#f3bd2f'); paint.addColorStop(1, '#a86f0c');
            ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(-21, 6); ctx.lineTo(-25, -17); ctx.lineTo(-12, -6); ctx.lineTo(0, -25); ctx.lineTo(12, -6); ctx.lineTo(25, -17); ctx.lineTo(21, 6); ctx.quadraticCurveTo(0, 12, -21, 6); ctx.fill();
            ctx.fillStyle = '#8a5a07'; ctx.beginPath(); ctx.moveTo(-21.5, 2); ctx.quadraticCurveTo(0, 8, 21.5, 2); ctx.lineTo(21, 6); ctx.quadraticCurveTo(0, 12, -21, 6); ctx.closePath(); ctx.fill();
            for (const [x, y, color] of [[-25, -18, '#ff5a6e'], [0, -26, '#6fd3ff'], [25, -18, '#ff5a6e'], [0, -2, '#e02847']]) { ctx.fillStyle = color; circle(ctx, x, y, 3.2); ctx.fill(); }
            const shine = (now / 1600) % 1;
            if (shine < 0.35) { ctx.fillStyle = `rgba(255,255,255,${1 - shine / 0.35})`; star(ctx, -12 + 34 * (shine / 0.35), -8, 6); ctx.fill(); }
        }
    };
    function drawHat(ctx, id, x, y, r, now, turn = 0) {
        if (!HATS[id] || r < 4) return;
        ctx.save();
        ctx.translate(x, y); ctx.rotate(turn); ctx.scale(r / 30, r / 30); ctx.translate(0, -28.5);
        ctx.lineJoin = 'round';
        HATS[id](ctx, now);
        ctx.restore();
    }

    // ---- Speech bubble (taunts) -----------------------------------------------------------------
    function bubble(ctx, text, x, y, size, k) {
        // k: 0 to 1 through its life. It pops in, then fades at the end.
        const scale = pop(k * 6), alpha = clamp((1 - k) * 6);
        if (scale <= 0 || alpha <= 0) return;
        const px = Math.round(size / 24);
        ctx.save();
        ctx.font = `800 ${px}px ${FONT}`;
        const wide = ctx.measureText(text).width + px * 1.5, tall = px * 2;
        const cx = clamp(x, wide / 2 + 6, size - wide / 2 - 6), below = y - tall - 14 < 4;
        const cy = below ? y + tall / 2 + 78 : y - tall / 2 - 12;
        ctx.globalAlpha = alpha;
        ctx.translate(x, below ? y + 66 : y); ctx.scale(scale, scale); ctx.translate(-x, -(below ? y + 66 : y));
        ctx.fillStyle = '#fff'; ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 3;
        ctx.beginPath(); ctx.roundRect(cx - wide / 2, cy - tall / 2, wide, tall, tall / 2); ctx.fill();
        const tip = clamp(x, cx - wide / 2 + 16, cx + wide / 2 - 16);
        ctx.beginPath();
        if (below) { ctx.moveTo(tip - 6, cy - tall / 2 + 2); ctx.lineTo(tip, cy - tall / 2 - 9); ctx.lineTo(tip + 6, cy - tall / 2 + 2); } else { ctx.moveTo(tip - 6, cy + tall / 2 - 2); ctx.lineTo(tip, cy + tall / 2 + 9); ctx.lineTo(tip + 6, cy + tall / 2 - 2); }
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = '#16181f'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(text, cx, cy + 1);
        ctx.restore();
    }

    // ---- Victory poses ------------------------------------------------------------------------
    // How the ball itself moves, t seconds after the win. Position offsets are in ball widths.
    function poseMove(id, t) {
        const still = { dx: 0, dy: 0, scale: 1, turn: 0, squash: 1 };
        if (id === 'spin') return { ...still, turn: ease(t / 2.2) * TAU * 4, scale: 1 + 0.12 * Math.sin(clamp(t / 2.2) * Math.PI) };
        if (id === 'bounce') { const b = (t * 1.6) % 1, h = 4 * b * (1 - b); return { ...still, dy: -h * 1.9, squash: h < 0.16 ? 0.78 + h * 1.4 : 1 }; }
        if (id === 'dance') return { ...still, dx: Math.sin(t * 6.4) * 0.75, dy: -Math.abs(Math.sin(t * 12.8)) * 0.24, turn: Math.sin(t * 6.4) * 0.38 };
        if (id === 'backflip') { const b = (t % 1.25) / 0.85; if (b >= 1) return { ...still, squash: 1 - 0.2 * clamp(1 - (b - 1) * 5) }; return { ...still, dy: -4 * b * (1 - b) * 2.4, turn: -ease(b) * TAU }; }
        if (id === 'giant') return { ...still, scale: 1 + 1.35 * pop(t / 0.9), turn: Math.sin(t * 3) * 0.08 };
        if (id === 'disco') return { ...still, dy: -Math.abs(Math.sin(t * 6.4)) * 0.4, turn: Math.sin(t * 3.2) * 0.3 };
        if (id === 'throne') return { ...still, dy: -0.85 * ease((t - 0.3) / 0.7) };
        if (id === 'fireworks') return { ...still, dy: -Math.abs(Math.sin(t * 5)) * 0.5 };
        return still;
    }
    function poseBack(ctx, id, x, y, r, t, now, size) {
        if (id === 'disco') {
            ctx.save(); ctx.globalCompositeOperation = 'lighter';
            for (let ray = 0; ray < 9; ray++) {
                const a = (ray / 9) * TAU + t * 0.9;
                const paint = ctx.createRadialGradient(x, y, r, x, y, size * 0.75), hue = (ray * 40 + t * 90) % 360;
                paint.addColorStop(0, `hsla(${hue} 95% 60% / ${0.5 * clamp(t * 3)})`); paint.addColorStop(1, `hsla(${hue} 95% 60% / 0)`);
                ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, size, a - 0.13, a + 0.13); ctx.closePath(); ctx.fill();
            }
            ctx.restore();
        } else if (id === 'throne') {
            const k = ease(t / 0.6), top = y - r * 2.1;
            glow(ctx, x, y - r * 0.4, r * 3.4, `rgba(255,206,90,${0.4 * k})`, 'rgba(255,206,90,0)');
            ctx.save(); ctx.translate(x, y + r * 1.15); ctx.scale(1, k); ctx.translate(-x, -(y + r * 1.15));
            const gold = ctx.createLinearGradient(x - r * 1.5, 0, x + r * 1.5, 0); gold.addColorStop(0, '#a86f0c'); gold.addColorStop(0.5, '#ffe07a'); gold.addColorStop(1, '#a86f0c');
            ctx.fillStyle = gold; ctx.beginPath(); ctx.roundRect(x - r * 1.35, top, r * 2.7, r * 3.2, [r, r, 4, 4]); ctx.fill();
            ctx.fillStyle = '#7b1224'; ctx.beginPath(); ctx.roundRect(x - r * 1.08, top + r * 0.28, r * 2.16, r * 2.5, [r * 0.8, r * 0.8, 3, 3]); ctx.fill();
            ctx.fillStyle = gold;
            for (const side of [-1, 1]) { ctx.beginPath(); ctx.roundRect(x + side * r * 1.32 - r * 0.24, y - r * 0.1, r * 0.48, r * 1.3, 5); ctx.fill(); circle(ctx, x + side * r * 1.32, y - r * 0.14, r * 0.3); ctx.fill(); }
            ctx.fillRect(x - r * 1.6, y + r * 0.86, r * 3.2, r * 0.36);
            ctx.fillStyle = '#ff5a6e'; circle(ctx, x, top + r * 0.02, r * 0.2); ctx.fill();
            ctx.restore();
        } else if (id === 'giant') glow(ctx, x, y, r * 3.6, `rgba(255,255,255,${0.16 * ease(t)})`, 'rgba(255,255,255,0)');
        void now;
    }
    function poseFront(ctx, id, x, y, r, t, now, size, lite) {
        if (id === 'fireworks') {
            for (let n = 0; n < 7; n++) {
                const born = n * 0.38, age = t - born;
                if (age < 0) continue;
                const bx = size * (0.14 + 0.72 * noise(n * 3 + 1)), by = size * (0.12 + 0.36 * noise(n * 5 + 2)), hue = Math.round(noise(n * 7) * 360);
                if (age < 0.35) { const k = age / 0.35; ctx.strokeStyle = `hsla(${hue} 95% 75% / .9)`; ctx.lineWidth = 2.4; ctx.beginPath(); const ry = y + (by - y) * ease(k), rx = x + (bx - x) * k; ctx.moveTo(rx, ry); ctx.lineTo(rx - (bx - x) * 0.08, ry + 18); ctx.stroke(); continue; }
                const k = (age - 0.35) / 1.1;
                if (k > 1) continue;
                const count = lite ? 12 : 26;
                for (let s = 0; s < count; s++) {
                    const a = (s / count) * TAU, reach = ease(k) * (44 + 16 * (s % 2));
                    ctx.fillStyle = `hsla(${hue + (s % 2) * 40} 95% ${70 - 15 * k}% / ${1 - k})`;
                    circle(ctx, bx + Math.cos(a) * reach, by + Math.sin(a) * reach + k * k * 18, 2.6 * (1 - k * 0.6)); ctx.fill();
                }
            }
        } else if (id === 'spin') {
            const k = clamp(t / 2.2);
            ctx.strokeStyle = `rgba(255,255,255,${0.7 * (1 - k)})`; ctx.lineWidth = 2.5;
            for (let arc = 0; arc < 3; arc++) { const a = t * 13 + arc * 2.1; ctx.beginPath(); ctx.arc(x, y, r + 9 + arc * 5, a, a + 1.3); ctx.stroke(); }
        } else if (id === 'disco') {
            // The mirror ball comes down on its string.
            const by = 34 * ease(t / 0.6) - 4, bx = size / 2;
            ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(bx, 0); ctx.lineTo(bx, by); ctx.stroke();
            ctx.save(); circle(ctx, bx, by + 12, 16); ctx.fillStyle = '#c9cfdd'; ctx.fill(); ctx.clip();
            for (let row = 0; row < 7; row++) for (let col = 0; col < 8; col++) { ctx.fillStyle = `hsla(${(row * 47 + col * 31 + now / 6) % 360} 80% ${62 + 26 * noise(row * 9 + col + Math.floor(now / 140))}% / .9)`; ctx.fillRect(bx - 16 + ((col * 4.6 + now / 60) % 36) - 2, by - 4 + row * 4.8, 3.9, 4.1); }
            ctx.restore();
        } else if (id === 'throne' && t > 0.8) {
            for (let n = 0; n < 10; n++) { const k = (t * 0.6 + n / 10) % 1; ctx.fillStyle = `rgba(255,226,130,${Math.sin(k * Math.PI)})`; star(ctx, x + (noise(n) - 0.5) * r * 5, y - r * 2.8 + k * r * 3.6, 3.5); ctx.fill(); }
        } else if (id === 'giant' && t < 0.9) {
            ctx.strokeStyle = `rgba(255,255,255,${1 - t / 0.9})`; ctx.lineWidth = 4; circle(ctx, x, y, r * 1.5 + t * 120); ctx.stroke();
        }
    }

    // ---- Things in the arena: secret fusions (120s) and combo moves (140s) ------------------------
    const OBJECTS = {
        // A geyser: bubbles first, then the water comes up.
        120(ctx, [, x, y, age], { now, lite }) {
            const t = age / 100;
            if (t < 0) return;
            if (t < 0.7) {
                const k = t / 0.7;
                ctx.fillStyle = `rgba(80,190,215,${0.16 + 0.18 * k})`; ctx.beginPath(); ctx.ellipse(x, y, 26, 17, 0, 0, TAU); ctx.fill();
                ctx.strokeStyle = `rgba(190,240,255,${0.4 + 0.5 * k})`; ctx.lineWidth = 2; ctx.beginPath(); ctx.ellipse(x, y, 26 * (1.35 - 0.35 * k), 17 * (1.35 - 0.35 * k), 0, 0, TAU); ctx.stroke();
                for (let n = 0; n < 5; n++) { const b = (now / 330 + noise(n + x)) % 1; ctx.strokeStyle = `rgba(230,250,255,${(1 - b) * k})`; ctx.lineWidth = 1.2; circle(ctx, x + (noise(n * 3 + y) - 0.5) * 34, y + 6 - b * 16, 2 + b * 3); ctx.stroke(); }
                return;
            }
            const k = (t - 0.7) / 0.55, tall = 96 * ease(k * 3) * (1 - easeIn((k - 0.55) / 0.45) * 0.7), fade = 1 - clamp((k - 0.6) / 0.4);
            const water = ctx.createLinearGradient(x - 18, 0, x + 18, 0); water.addColorStop(0, `rgba(90,196,222,${0.5 * fade})`); water.addColorStop(0.5, `rgba(240,253,255,${0.95 * fade})`); water.addColorStop(1, `rgba(90,196,222,${0.5 * fade})`);
            ctx.fillStyle = water; ctx.beginPath(); ctx.moveTo(x - 20, y + 5); ctx.quadraticCurveTo(x - 9, y - tall * 0.5, x - 17, y - tall); ctx.quadraticCurveTo(x, y - tall - 15, x + 17, y - tall); ctx.quadraticCurveTo(x + 9, y - tall * 0.5, x + 20, y + 5); ctx.quadraticCurveTo(x, y + 14, x - 20, y + 5); ctx.fill();
            for (let n = 0; n < (lite ? 5 : 12); n++) { const a = -Math.PI * (0.1 + 0.8 * noise(n + x)), d = 24 + k * 62 * noise(n * 3 + y); ctx.fillStyle = `rgba(214,246,255,${fade})`; circle(ctx, x + Math.cos(a) * d, y - tall * 0.8 + Math.sin(a) * d * 0.7 + k * k * 74, 1.8 + 2 * noise(n)); ctx.fill(); }
        },
        // Totality: night falls everywhere but a ring around it.
        121(ctx, [, x, y, life], { now, size }) {
            const t = 2.6 - life / 100, k = clamp(t * 4) * clamp((life / 100) * 4);
            const night = ctx.createRadialGradient(x, y, 40, x, y, 170); night.addColorStop(0, 'rgba(3,2,16,0)'); night.addColorStop(0.5, `rgba(3,2,16,${0.4 * k})`); night.addColorStop(1, `rgba(3,2,16,${0.88 * k})`);
            ctx.fillStyle = night; ctx.fillRect(0, 0, size, size);
            ctx.save(); ctx.globalCompositeOperation = 'lighter';
            const corona = ctx.createRadialGradient(x, y, 26, x, y, 108); corona.addColorStop(0, `rgba(255,244,214,${0.9 * k})`); corona.addColorStop(0.24, `rgba(214,168,255,${0.4 * k})`); corona.addColorStop(1, 'rgba(110,70,220,0)');
            ctx.fillStyle = corona; circle(ctx, x, y, 108); ctx.fill();
            ctx.strokeStyle = `rgba(255,238,204,${0.5 * k})`; ctx.lineWidth = 1.6; ctx.beginPath();
            for (let ray = 0; ray < 22; ray++) { const a = (ray / 22) * TAU + now / 5200, reach = 52 + 46 * noise(ray + Math.floor(now / 260)); ctx.moveTo(x + Math.cos(a) * 34, y + Math.sin(a) * 34); ctx.lineTo(x + Math.cos(a + 0.05) * reach, y + Math.sin(a + 0.05) * reach); }
            ctx.stroke(); ctx.restore();
            ctx.strokeStyle = `rgba(214,168,255,${0.55 * k})`; ctx.lineWidth = 1.5; ctx.setLineDash([3, 7]); circle(ctx, x, y, 104); ctx.stroke(); ctx.setLineDash([]);
        },
        // One of the herd.
        122(ctx, [, x, y, way], { now }) {
            ctx.save(); ctx.translate(x, y); ctx.rotate(way * (Math.PI / 2)); if (way === 2) ctx.scale(1, -1);
            const run = now / 55 + x * 0.05, hop = Math.sin(run) * 2.5;
            for (let puff = 0; puff < 4; puff++) { ctx.fillStyle = `rgba(196,164,124,${0.26 - puff * 0.055})`; circle(ctx, -20 - puff * 10, (noise(puff + Math.floor(now / 80)) - 0.5) * 16, 6 + puff * 2.4); ctx.fill(); }
            ctx.translate(0, hop);
            ctx.strokeStyle = 'rgba(70,42,24,.95)'; ctx.lineWidth = 4; ctx.lineCap = 'round';
            for (const [lx, phase] of [[-10, 0], [-5, 2], [8, 1], [12, 3]]) { ctx.beginPath(); ctx.moveTo(lx, 6); ctx.lineTo(lx + Math.sin(run + phase) * 7, 15); ctx.stroke(); }
            const hide = ctx.createLinearGradient(0, -12, 0, 12); hide.addColorStop(0, '#b27a48'); hide.addColorStop(1, '#5d3a20');
            ctx.fillStyle = hide; ctx.beginPath(); ctx.ellipse(0, 0, 18, 10.5, 0, 0, TAU); ctx.fill();
            ctx.beginPath(); ctx.ellipse(8, -4.5, 9.5, 9, 0, 0, TAU); ctx.fill();
            ctx.fillStyle = '#4a2c17'; ctx.beginPath(); ctx.ellipse(19, 1.5, 7.5, 6.4, 0.35, 0, TAU); ctx.fill();
            ctx.strokeStyle = '#f7efdf'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(22, -7, 6, Math.PI * 0.75, Math.PI * 1.95); ctx.stroke();
            ctx.fillStyle = '#ffd84d'; circle(ctx, 21, -0.5, 1.4); ctx.fill();
            ctx.restore();
        },
        123(ctx, [, x, y, angle, bounces]) {
            ctx.save(); ctx.translate(x, y); ctx.rotate(angle / 100);
            const hot = 1 + bounces * 0.24, streak = ctx.createLinearGradient(-54 * hot, 0, 0, 0); streak.addColorStop(0, 'rgba(255,200,60,0)'); streak.addColorStop(1, 'rgba(255,226,130,.9)');
            ctx.fillStyle = streak; ctx.beginPath(); ctx.moveTo(-54 * hot, 0); ctx.lineTo(0, -4 * hot); ctx.lineTo(0, 4 * hot); ctx.closePath(); ctx.fill();
            glow(ctx, 0, 0, 13 * hot, 'rgba(255,214,90,.75)', 'rgba(255,170,20,0)');
            ctx.fillStyle = '#ffd34d'; ctx.strokeStyle = '#8c5b00'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(-8 * hot, -3.6 * hot); ctx.lineTo(2 * hot, -3.6 * hot); ctx.quadraticCurveTo(9 * hot, -2 * hot, 10 * hot, 0); ctx.quadraticCurveTo(9 * hot, 2 * hot, 2 * hot, 3.6 * hot); ctx.lineTo(-8 * hot, 3.6 * hot); ctx.closePath(); ctx.fill(); ctx.stroke();
            ctx.fillStyle = '#fff6cf'; ctx.fillRect(-6 * hot, -2.2 * hot, 8 * hot, 1.4 * hot);
            ctx.restore();
        },
        // The kraken: a dark pool, then arms curling in over whatever is there.
        124(ctx, [, x, y, age, held], { now }) {
            const t = age / 100, end = held ? 1.7 : 1.05, up = ease((t - 0.55) / 0.22) * clamp((end - t) * 6);
            ctx.fillStyle = `rgba(6,34,44,${0.6 * clamp(t * 3) * clamp((end - t) * 5)})`; ctx.beginPath(); ctx.ellipse(x, y, 34, 25, 0, 0, TAU); ctx.fill();
            for (let ring = 0; ring < 2; ring++) { const k = (now / 700 + ring / 2) % 1; ctx.strokeStyle = `rgba(110,220,222,${0.6 * (1 - k) * clamp(t * 3) * clamp((end - t) * 5)})`; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.ellipse(x, y, 18 + k * 26, 13 + k * 19, 0, 0, TAU); ctx.stroke(); }
            if (up <= 0) return;
            for (let arm = 0; arm < 5; arm++) {
                const a = (arm / 5) * TAU + 0.4, bx = x + Math.cos(a) * 34, by = y + Math.sin(a) * 26, sway = Math.sin(now / 130 + arm * 1.7) * 6;
                const tx = x + Math.cos(a + (held ? 2.4 : 0.8)) * (held ? 20 : 30), ty = y + Math.sin(a + (held ? 2.4 : 0.8)) * 18 - 22 * up;
                const mx = bx + Math.cos(a) * 18 + sway, my = by - 40 * up;
                ctx.lineCap = 'round';
                for (let part = 0; part < 9; part++) {
                    const k1 = (part / 9) * up, k2 = ((part + 1) / 9) * up;
                    const at = k => [(1 - k) ** 2 * bx + 2 * (1 - k) * k * mx + k * k * tx, (1 - k) ** 2 * by + 2 * (1 - k) * k * my + k * k * ty];
                    const [ax, ay] = at(k1), [cx, cy] = at(k2);
                    ctx.strokeStyle = '#0d3f49'; ctx.lineWidth = 12 - part * 1.05; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(cx, cy); ctx.stroke();
                    ctx.strokeStyle = '#2f9aa0'; ctx.lineWidth = 8 - part * 0.75; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(cx, cy); ctx.stroke();
                    if (part % 2) { ctx.fillStyle = '#bdf0e6'; circle(ctx, cx, cy, 1.7 - part * 0.1); ctx.fill(); }
                }
                ctx.lineCap = 'butt';
            }
        },
        125(ctx, [, x, y, life], { now, lite }) {
            const t = 3.4 - life / 100, k = clamp(t * 2.4) * clamp((life / 100) * 3), spin = now / 210;
            glow(ctx, x, y, 156, `rgba(120,146,196,${0.34 * k})`, 'rgba(60,80,130,0)');
            ctx.lineCap = 'round';
            for (let arm = 0; arm < (lite ? 5 : 11); arm++) {
                const from = spin * (1 + (arm % 3) * 0.16) + (arm / 11) * TAU, reach = 26 + (arm % 5) * 27;
                ctx.strokeStyle = arm % 2 ? `rgba(226,234,248,${0.5 * k})` : `rgba(132,152,190,${0.62 * k})`; ctx.lineWidth = 9 - (arm % 5) * 1.1;
                ctx.beginPath();
                for (let step = 0; step <= 12; step++) { const a = from + step * 0.13, d = reach + step * 1.9; if (step) ctx.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.94); else ctx.moveTo(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.94); }
                ctx.stroke();
            }
            ctx.lineCap = 'butt';
            ctx.fillStyle = `rgba(10,14,28,${0.85 * k})`; circle(ctx, x, y, 15); ctx.fill();
            ctx.strokeStyle = `rgba(240,246,255,${0.85 * k})`; ctx.lineWidth = 2.4; circle(ctx, x, y, 15); ctx.stroke();
        },
        126(ctx, [, x, y, turn, life]) {
            ctx.save(); ctx.globalAlpha = clamp(life / 30); ctx.translate(x, y); ctx.rotate(turn / 100);
            ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 8;
            const steel = ctx.createLinearGradient(-24, -24, 24, 24); steel.addColorStop(0, '#d8d1c3'); steel.addColorStop(0.5, '#8d8372'); steel.addColorStop(1, '#4c453a');
            ctx.fillStyle = steel; ctx.beginPath();
            for (let tooth = 0; tooth < 12; tooth++) { const a = (tooth / 12) * TAU, w = TAU / 12; for (const [off, reach] of [[-0.32, 19], [-0.2, 26], [0.2, 26], [0.32, 19]]) ctx.lineTo(Math.cos(a + off * w) * reach, Math.sin(a + off * w) * reach); }
            ctx.closePath(); ctx.fill(); ctx.shadowBlur = 0;
            ctx.strokeStyle = '#2d2820'; ctx.lineWidth = 1.4; ctx.stroke();
            ctx.fillStyle = '#2d2820'; for (let hole = 0; hole < 5; hole++) { const a = (hole / 5) * TAU; circle(ctx, Math.cos(a) * 11, Math.sin(a) * 11, 3.6); ctx.fill(); }
            circle(ctx, 0, 0, 4.6); ctx.fill(); ctx.fillStyle = '#c9a240'; circle(ctx, 0, 0, 2.6); ctx.fill();
            ctx.restore();
        },
        127(ctx, [, x, y, angle, life], { now, lite }) {
            const a = angle / 100, k = clamp((90 - life) / 12) * clamp(life / 14);
            ctx.save(); ctx.globalCompositeOperation = 'lighter';
            for (let n = 0; n < (lite ? 12 : 30); n++) {
                const go = (now / 420 + noise(n * 7)) % 1, off = (noise(n * 3 + 1) - 0.5) * 0.8 * (0.35 + go * 0.65), d = 30 + go * 128;
                glow(ctx, x + Math.cos(a + off) * d, y + Math.sin(a + off) * d, 7 + go * 20, `rgba(255,${Math.round(214 - 150 * go)},${Math.round(90 - 80 * go)},${0.62 * (1 - go) * k})`, 'rgba(255,50,0,0)');
            }
            ctx.restore();
        },
        128(ctx, [, x, y, angle], { now }) {
            ctx.save(); ctx.translate(x, y); ctx.rotate(angle / 100);
            glow(ctx, 0, 0, 15, 'rgba(140,255,90,.5)', 'rgba(80,220,40,0)');
            ctx.fillStyle = '#7ddc3a'; ctx.beginPath(); ctx.moveTo(8, 0); ctx.quadraticCurveTo(5, -7, -2, -5.5); ctx.quadraticCurveTo(-10, -3, -17 - Math.sin(now / 50) * 2, 0); ctx.quadraticCurveTo(-10, 3, -2, 5.5); ctx.quadraticCurveTo(5, 7, 8, 0); ctx.fill();
            ctx.fillStyle = '#eaffc9'; circle(ctx, 3, -2, 1.8); ctx.fill();
            ctx.restore();
        },
        129(ctx, [, x, y, life, radius, look]) {
            const k = 1 - life / 45, color = look === 1 ? '255,214,90' : '255,90,80';
            ctx.strokeStyle = `rgba(${color},${1 - k})`; ctx.lineWidth = 5 * (1 - k) + 1; circle(ctx, x, y, radius * ease(k)); ctx.stroke();
        },
        // Partners holding on to each other.
        140(ctx, [, x, y, x2, y2, team], { now, lite }) {
            ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round';
            ctx.strokeStyle = `rgba(${TEAM[team]},.28)`; ctx.lineWidth = 15; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x2, y2); ctx.stroke();
            ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 2;
            for (let line = 0; line < (lite ? 1 : 2); line++) { bolt(ctx, x, y, x2, y2, 16, Math.floor(now / 50) + line * 40, 7); ctx.stroke(); }
            for (const [px, py] of [[x, y], [x2, y2]]) { ctx.strokeStyle = `rgba(${TEAM[team]},.9)`; ctx.lineWidth = 3; circle(ctx, px, py, 36 + Math.sin(now / 70) * 2.5); ctx.stroke(); }
            ctx.restore();
        },
        141(ctx, [, x, y, x2, y2, team], { now, lite }) {
            ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round';
            const wave = 1 + 0.18 * Math.sin(now / 40);
            for (const [width, color] of [[34 * wave, `rgba(${TEAM[team]},.2)`], [17 * wave, `rgba(${TEAM[team]},.6)`], [6.5, 'rgba(255,255,255,1)']]) { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x2, y2); ctx.stroke(); }
            for (let n = 0; n < (lite ? 4 : 10); n++) { const k = (now / 500 + n / 10) % 1; ctx.fillStyle = 'rgba(255,255,255,.9)'; circle(ctx, x + (x2 - x) * k + (noise(n + Math.floor(now / 60)) - 0.5) * 20, y + (y2 - y) * k + (noise(n * 3 + Math.floor(now / 60)) - 0.5) * 20, 1.8); ctx.fill(); }
            ctx.restore();
        },
        142(ctx, [, x, y, life, radius, team], { lite }) {
            const k = 1 - life / 50, e = ease(k);
            glow(ctx, x, y, radius * 1.2, `rgba(255,255,255,${0.8 * (1 - k)})`, `rgba(${TEAM[team]},0)`);
            ctx.strokeStyle = `rgba(${TEAM[team]},${1 - k})`; ctx.lineWidth = 9 * (1 - k) + 1; circle(ctx, x, y, radius * e); ctx.stroke();
            ctx.strokeStyle = `rgba(255,255,255,${1 - k})`; ctx.lineWidth = 3; ctx.beginPath();
            for (let n = 0; n < (lite ? 7 : 14); n++) { const a = (n / 14) * TAU + noise(n) * 0.3; ctx.moveTo(x + Math.cos(a) * radius * e * 0.7, y + Math.sin(a) * radius * e * 0.7); ctx.lineTo(x + Math.cos(a) * radius * (e * 1.25), y + Math.sin(a) * radius * (e * 1.25)); }
            ctx.stroke();
        },
        143(ctx, [, x, y, life, team], { now }) {
            const k = ease((170 - life) / 24) * clamp(life / 14), r = 46;
            ctx.save(); ctx.translate(x, y);
            ctx.fillStyle = `rgba(${TEAM[team]},${0.12 * k})`; circle(ctx, 0, 0, r); ctx.fill();
            ctx.strokeStyle = `rgba(214,222,238,${0.95 * k})`; ctx.lineWidth = 3.2;
            ctx.beginPath(); ctx.ellipse(0, -r * 0.62, r * 0.78, r * 0.24, 0, 0, TAU); ctx.stroke();
            ctx.beginPath(); ctx.ellipse(0, r * 0.62, r * 0.78, r * 0.24, 0, 0, TAU); ctx.stroke();
            for (let bar = 0; bar < 8; bar++) { const a = (bar / 8) * TAU + now / 1400, bx = Math.cos(a) * r * 0.78, by = Math.sin(a) * r * 0.24; ctx.globalAlpha = Math.sin(a) > 0 ? 1 : 0.45; ctx.beginPath(); ctx.moveTo(bx, by - r * 0.62 * k); ctx.lineTo(bx, by + r * 0.62 * k); ctx.stroke(); }
            ctx.globalAlpha = 1;
            ctx.strokeStyle = `rgba(${TEAM[team]},${0.7 * k})`; ctx.lineWidth = 2; ctx.setLineDash([9, 7]); ctx.lineDashOffset = -now / 28; circle(ctx, 0, 0, r + 12); ctx.stroke(); ctx.setLineDash([]);
            ctx.restore();
        },
        144(ctx, [, x, y, age, team], { now }) {
            const t = age / 100;
            if (t < 0.55) {
                const left = 1 - t / 0.55, sx = x + left * 120, sy = y - left * 300;
                ctx.strokeStyle = `rgba(${TEAM[team]},${0.35 + 0.6 * (1 - left)})`; ctx.lineWidth = 2; circle(ctx, x, y, 12 + 24 * left); ctx.stroke();
                const tail = ctx.createLinearGradient(sx, sy, sx + 34, sy - 86); tail.addColorStop(0, 'rgba(255,244,200,.95)'); tail.addColorStop(1, `rgba(${TEAM[team]},0)`);
                ctx.strokeStyle = tail; ctx.lineWidth = 7; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + 34, sy - 86); ctx.stroke(); ctx.lineCap = 'butt';
                glow(ctx, sx, sy, 22, 'rgba(255,240,190,.9)', 'rgba(255,220,120,0)');
                ctx.fillStyle = '#fffbe8'; star(ctx, sx, sy, 11, 5, 0.45, now / 90); ctx.fill();
                return;
            }
            const k = (t - 0.55) / 0.3;
            glow(ctx, x, y, 44, `rgba(255,240,190,${0.85 * (1 - k)})`, 'rgba(255,220,120,0)');
            ctx.fillStyle = `rgba(255,250,225,${1 - k})`;
            for (let n = 0; n < 6; n++) { const a = (n / 6) * TAU + x; star(ctx, x + Math.cos(a) * 38 * ease(k), y + Math.sin(a) * 38 * ease(k), 5.5 * (1 - k) + 1); ctx.fill(); }
        },
        146(ctx, [, x, y, turn, team], { lite }) {
            ctx.save(); ctx.translate(x, y); ctx.rotate(turn / 100);
            ctx.strokeStyle = `rgba(${TEAM[team]},.3)`; ctx.lineWidth = 15; circle(ctx, 0, 0, 62); ctx.stroke();
            ctx.fillStyle = '#d9dee9';
            for (let spike = 0; spike < 14; spike++) { const a = (spike / 14) * TAU; ctx.beginPath(); ctx.moveTo(Math.cos(a - 0.12) * 60, Math.sin(a - 0.12) * 60); ctx.lineTo(Math.cos(a + 0.16) * 76, Math.sin(a + 0.16) * 76); ctx.lineTo(Math.cos(a + 0.12) * 60, Math.sin(a + 0.12) * 60); ctx.closePath(); ctx.fill(); }
            ctx.strokeStyle = '#3a4152'; ctx.lineWidth = 8; circle(ctx, 0, 0, 60); ctx.stroke(); ctx.strokeStyle = '#aeb7c9'; ctx.lineWidth = 2; circle(ctx, 0, 0, 62); ctx.stroke();
            if (!lite) { ctx.strokeStyle = `rgba(${TEAM[team]},.55)`; ctx.lineWidth = 3; for (let blur = 0; blur < 4; blur++) { ctx.beginPath(); ctx.arc(0, 0, 70 + blur * 4, blur * 1.5, blur * 1.5 + 0.9); ctx.stroke(); } }
            ctx.restore();
        }
    };
    function drawObject(ctx, object, env) { OBJECTS[object[0]]?.(ctx, object, env); }

    // The combo's name, over everything else.
    const COMBOS = ['SLINGSHOT', 'CROSSFIRE', 'LOCKDOWN', 'FASTBALL', 'DEATH WHEEL', 'STARFALL'];
    function drawCallouts(ctx, objects, { size, pairs = [] }) {
        // Two moves can land back to back: the newer name takes over.
        const newest = Math.max(...objects.map(o => (o[0] === 145 ? o[3] : 0)));
        for (const [kind, , , life, combo, team] of objects) {
            if (kind !== 145 || life < newest) continue;
            const t = 1.5 - life / 100, k = clamp((1.5 - t) * 4), slide = (1 - ease(t * 4)) * size * (team ? 1 : -1);
            const y = size * 0.17, px = size / 11;
            ctx.save(); ctx.globalAlpha = k; ctx.translate(size / 2 + slide, y); ctx.transform(1, 0, -0.18, 1, 0, 0);
            ctx.font = `italic 900 ${px}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            const wide = Math.max(ctx.measureText(COMBOS[combo]).width + px, size * 0.44);
            ctx.fillStyle = team ? 'rgba(214,40,56,.94)' : 'rgba(34,104,232,.94)'; ctx.fillRect(-wide / 2, -px * 0.68, wide, px * 1.3);
            ctx.fillStyle = 'rgba(255,255,255,.95)'; ctx.fillRect(-wide / 2, px * 0.62, wide, 2.5);
            ctx.fillText(COMBOS[combo], 0, 0);
            ctx.font = `700 ${Math.round(px * 0.4)}px ${FONT}`; ctx.fillStyle = '#fff'; ctx.shadowColor = 'rgba(0,0,0,.9)'; ctx.shadowBlur = 5; ctx.fillText(pairs[team] || '', 0, px * 1.05);
            ctx.restore();
        }
    }

    // ---- Walkouts -------------------------------------------------------------------------------
    // scene: { size, team, seconds, title, nickname, line, fighters: [{ sprite, hat, trail }], entrance, lite }
    function crowd(ctx, size, t, team, bright) {
        for (let row = 0; row < 3; row++) {
            const base = size * (0.9 + row * 0.045), r = size * (0.03 + row * 0.006);
            for (let n = -1; n < 17 - row * 2; n++) {
                const seed = row * 40 + n, x = (n + 0.5 + (row % 2) * 0.5) * (size / (15 - row * 2)), y = base + Math.sin(t * 7 + noise(seed) * 6) * size * 0.007;
                ctx.fillStyle = `rgb(${10 + row * -3},${12 + row * -3},${20 + row * -5})`;
                circle(ctx, x, y, r); ctx.fill(); ctx.fillRect(x - r * 1.35, y + r * 0.7, r * 2.7, size * 0.2);
                if (noise(seed + 3) > 0.72 && row < 2) {
                    const hx = x + r * 1.3, hy = y - r * 2.1 + Math.sin(t * 7 + noise(seed) * 6) * 2;
                    ctx.strokeStyle = 'rgb(9,11,18)'; ctx.lineWidth = r * 0.5; ctx.beginPath(); ctx.moveTo(x + r, y + r); ctx.lineTo(hx, hy); ctx.stroke();
                    glow(ctx, hx, hy, r * 1.05, `rgba(255,255,255,${0.8 * bright * (0.7 + 0.3 * noise(seed + Math.floor(t * 5)))})`, 'rgba(255,255,255,0)');
                }
            }
        }
        void team;
    }
    function beam(ctx, fromX, fromY, toX, toY, wide, color) {
        const a = Math.atan2(toY - fromY, toX - fromX), nx = -Math.sin(a) * wide, ny = Math.cos(a) * wide;
        const paint = ctx.createLinearGradient(fromX, fromY, toX, toY); paint.addColorStop(0, color(0.62)); paint.addColorStop(1, color(0.05));
        ctx.fillStyle = paint; ctx.beginPath(); ctx.moveTo(fromX - 3, fromY); ctx.lineTo(fromX + 3, fromY); ctx.lineTo(toX + nx, toY + ny); ctx.lineTo(toX - nx, toY - ny); ctx.closePath(); ctx.fill();
    }
    // Each entrance says where the ball is at t, and draws what's behind and in front of it.
    const ENTRANCES = {
        spotlight: {
            ball: (t, s) => { const k = ease((t - 0.35) / 1.1); return { x: s.team ? s.size * (1.2 - 0.7 * k) : s.size * (-0.2 + 0.7 * k), y: s.size * 0.52, scale: 1, turn: (1 - k) * (s.team ? 7 : -7) }; },
            back(ctx, t, s) {
                const aim = s.size * 0.5, k = ease((t - 0.1) / 1.1);
                ctx.save(); ctx.globalCompositeOperation = 'lighter';
                for (const [n, from] of [0.08, 0.92, 0.32, 0.68].entries()) beam(ctx, s.size * from, -8, aim + Math.sin(t * 1.7 + n * 2.1) * s.size * (0.34 * (1 - k) + 0.05), s.size * 0.7, s.size * (n < 2 ? 0.13 : 0.08), a => `rgba(${n < 2 ? '255,248,226' : TEAM[s.team]},${a})`);
                ctx.restore();
            }
        },
        fog: {
            ball: (t, s) => { const k = ease((t - 0.5) / 1.7); return { x: s.size / 2, y: s.size * (0.42 + 0.1 * k), scale: 0.3 + 0.7 * k, alpha: clamp((t - 0.45) * 1.6) }; },
            back(ctx, t, s) { glow(ctx, s.size / 2, s.size * 0.42, s.size * 0.5, `rgba(${TEAM[s.team]},${0.6 * clamp(t * 1.4)})`, 'rgba(0,0,0,0)'); fogBank(ctx, t, s, 0, 0.5); },
            front(ctx, t, s) { fogBank(ctx, t, s, 30, 0.9 - 0.55 * ease((t - 0.8) / 1.6)); }
        },
        inferno: {
            ball: (t, s) => { const k = clamp((t - 0.55) / 0.45); return { x: s.size / 2, y: s.size * (-0.2 + 0.72 * easeIn(k)) - (t > 1 && t < 1.35 ? Math.sin((t - 1) / 0.35 * Math.PI) * 16 : 0), scale: 1 }; },
            back(ctx, t, s) {
                ctx.save(); ctx.globalCompositeOperation = 'lighter';
                for (let jet = 0; jet < 6; jet++) {
                    const x = s.size * [0.08, 0.2, 0.32, 0.68, 0.8, 0.92][jet], lit = clamp((t - 0.95 - Math.abs(2.5 - jet) * 0.09) * 5), high = s.size * (0.36 + 0.1 * Math.sin(t * 9 + jet * 2)) * lit;
                    for (let n = 0; n < (s.lite ? 7 : 16) && high > 4; n++) { const go = (t * 2.3 + noise(n + jet * 20)) % 1; glow(ctx, x + (noise(n * 3 + jet) - 0.5) * 24 * (1 - go), s.size * 0.8 - go * high, s.size * 0.06 * (1.15 - go * 0.8), `rgba(255,${Math.round(214 - 160 * go)},${Math.round(80 - 70 * go)},${0.75 * (1 - go)})`, 'rgba(255,50,0,0)'); }
                }
                ctx.restore();
                if (t > 1) { const k = clamp((t - 1) / 0.6); ctx.strokeStyle = `rgba(255,150,50,${1 - k})`; ctx.lineWidth = 9 * (1 - k) + 1; ctx.beginPath(); ctx.ellipse(s.size / 2, s.size * 0.68, s.size * 0.5 * ease(k), s.size * 0.13 * ease(k), 0, 0, TAU); ctx.stroke(); }
            },
            front(ctx, t, s) { for (let n = 0; n < (s.lite ? 10 : 30); n++) { const go = (t * 0.45 + noise(n)) % 1; ctx.fillStyle = `rgba(255,${150 + Math.round(90 * noise(n + 2))},60,${clamp((t - 0.8) * 2) * Math.sin(go * Math.PI)})`; circle(ctx, s.size * noise(n * 5) + Math.sin(t * 2 + n) * 9, s.size * (0.95 - go * 0.95), 1.4 + 1.6 * noise(n + 9)); ctx.fill(); } }
        },
        thunder: {
            ball: (t, s) => ({ x: s.size / 2, y: s.size * 0.52, scale: t < 1.15 ? 0 : pop((t - 1.15) * 5) }),
            back(ctx, t, s) {
                for (const [at, x] of [[0.3, 0.2], [0.62, 0.8], [0.86, 0.35], [2.3, 0.12], [3, 0.9]]) if (t > at && t < at + 0.2) strike(ctx, s, s.size * x, s.size * 0.72, at, 1 - (t - at) / 0.2, 1);
                glow(ctx, s.size / 2, s.size * 0.52, s.size * 0.42, `rgba(120,160,255,${0.5 * clamp((t - 1.1) * 6) * (0.7 + 0.3 * Math.sin(t * 30))})`, 'rgba(0,0,0,0)');
            },
            front(ctx, t, s) {
                if (t > 1.1 && t < 1.5) { const k = 1 - (t - 1.1) / 0.4; for (let n = 0; n < 3; n++) strike(ctx, s, s.size / 2, s.size * 0.56, n * 7 + Math.floor(t * 26), k, 1.7); ctx.fillStyle = `rgba(235,242,255,${0.85 * k * k})`; ctx.fillRect(0, 0, s.size, s.size); }
                if (t > 1.5) { ctx.strokeStyle = 'rgba(200,220,255,.85)'; ctx.lineWidth = 1.7; for (let n = 0; n < 3; n++) { const a = noise(n + Math.floor(t * 14)) * TAU, r = s.size * 0.15; bolt(ctx, s.size / 2 + Math.cos(a) * r, s.size * 0.52 + Math.sin(a) * r, s.size / 2 + Math.cos(a) * r * 1.7, s.size * 0.52 + Math.sin(a) * r * 1.7, 12, Math.floor(t * 20) + n, 5); ctx.stroke(); } }
            }
        },
        glitch: {
            ball: (t, s) => ({ x: s.size / 2, y: s.size * 0.52, scale: t < 0.6 ? 0 : 1, glitch: t < 1.7 ? 1 - clamp((t - 0.6) / 1.1) : (t % 1.3 < 0.09 ? 0.5 : 0) }),
            back(ctx, t, s) {
                ctx.strokeStyle = `rgba(0,240,255,${0.3 * clamp(t * 2)})`; ctx.lineWidth = 1; ctx.beginPath();
                const horizon = s.size * 0.62;
                for (let n = -8; n <= 8; n++) { ctx.moveTo(s.size / 2 + n * 9, horizon); ctx.lineTo(s.size / 2 + n * 74, s.size); }
                for (let n = 0; n < 9; n++) { const k = ((n + t * 1.4) % 9) / 9; ctx.moveTo(0, horizon + k * k * s.size * 0.38); ctx.lineTo(s.size, horizon + k * k * s.size * 0.38); }
                ctx.stroke();
                for (let n = 0; n < 14; n++) { const on = noise(n + Math.floor(t * 12)); if (on < 0.55) continue; ctx.fillStyle = ['rgba(0,240,255,.5)', 'rgba(255,0,110,.5)', 'rgba(252,238,10,.5)'][n % 3]; ctx.fillRect(s.size * noise(n * 3 + Math.floor(t * 9)), horizon * noise(n * 5 + Math.floor(t * 9)), 10 + 60 * on, 2 + 4 * noise(n)); }
            },
            front(ctx, t, s) { ctx.fillStyle = 'rgba(0,0,0,.2)'; for (let y = (t * 30) % 4; y < s.size; y += 4) ctx.fillRect(0, y, s.size, 1.3); }
        },
        meteor: {
            ball: (t, s) => { const k = clamp((t - 0.35) / 0.75); return k < 1 ? { x: s.size * (1.25 - 0.75 * k), y: s.size * (-0.35 + 0.89 * k), scale: 0.55 + 0.45 * k, turn: t * 14, burning: true } : { x: s.size / 2, y: s.size * 0.54, scale: 1 }; },
            shake: t => (t > 1.1 && t < 1.7 ? (1.7 - t) * 16 : 0),
            back(ctx, t, s) {
                for (let n = 0; n < 40; n++) { ctx.fillStyle = `rgba(255,255,255,${0.2 + 0.6 * noise(n + Math.floor(t * 3))})`; circle(ctx, s.size * noise(n * 3), s.size * 0.6 * noise(n * 7), 0.9); ctx.fill(); }
                if (t < 1.1) return;
                const k = clamp((t - 1.1) / 0.9), y = s.size * 0.7;
                ctx.fillStyle = `rgba(255,110,30,${0.45 * (1 - clamp((t - 1.1) / 3.4))})`; ctx.beginPath(); ctx.ellipse(s.size / 2, y, s.size * 0.25, s.size * 0.06, 0, 0, TAU); ctx.fill();
                ctx.strokeStyle = `rgba(255,190,110,${1 - k})`; ctx.lineWidth = 11 * (1 - k) + 1; ctx.beginPath(); ctx.ellipse(s.size / 2, y, s.size * 0.75 * ease(k), s.size * 0.2 * ease(k), 0, 0, TAU); ctx.stroke();
                for (let n = 0; n < 18; n++) { const a = -Math.PI * (0.06 + 0.88 * noise(n)), d = s.size * (0.16 + 0.5 * noise(n + 5)) * ease(k); ctx.fillStyle = `rgba(150,104,70,${1 - k})`; ctx.save(); ctx.translate(s.size / 2 + Math.cos(a) * d, y + Math.sin(a) * d + k * k * s.size * 0.3); ctx.rotate(n + t * 5); ctx.fillRect(-4, -4, 7 + 5 * noise(n), 7); ctx.restore(); }
            },
            front(ctx, t, s) { if (t > 1.08 && t < 1.4) { ctx.fillStyle = `rgba(255,236,200,${0.9 * (1 - (t - 1.08) / 0.32)})`; ctx.fillRect(0, 0, s.size, s.size); } }
        },
        royal: {
            ball: (t, s) => { const k = ease((t - 0.7) / 1.5); return { x: s.size / 2, y: s.size * (0.4 + 0.14 * k), scale: 0.36 + 0.64 * k, alpha: clamp((t - 0.6) * 3), turn: Math.sin(t * 9) * 0.1 * (1 - k) }; },
            back(ctx, t, s) {
                const far = s.size * 0.42, near = s.size, roll = far + (near - far) * ease(t / 0.8);
                glow(ctx, s.size / 2, far, s.size * 0.5, `rgba(255,214,120,${0.55 * clamp(t * 2)})`, 'rgba(255,190,80,0)');
                const half = y => s.size * (0.07 + 0.23 * ((y - far) / (near - far)));
                ctx.fillStyle = '#d9a92b'; ctx.beginPath(); ctx.moveTo(s.size / 2 - half(far) - 3, far); ctx.lineTo(s.size / 2 + half(far) + 3, far); ctx.lineTo(s.size / 2 + half(roll) + 9, roll); ctx.lineTo(s.size / 2 - half(roll) - 9, roll); ctx.closePath(); ctx.fill();
                const red = ctx.createLinearGradient(0, far, 0, near); red.addColorStop(0, '#6d0d1c'); red.addColorStop(1, '#c81e36');
                ctx.fillStyle = red; ctx.beginPath(); ctx.moveTo(s.size / 2 - half(far), far); ctx.lineTo(s.size / 2 + half(far), far); ctx.lineTo(s.size / 2 + half(roll), roll); ctx.lineTo(s.size / 2 - half(roll), roll); ctx.closePath(); ctx.fill();
                for (const side of [-1, 1]) for (let n = 0; n < 3; n++) {
                    const k = ease((t - 0.25 - n * 0.14) * 3), x = s.size / 2 + side * s.size * (0.2 + n * 0.125), top = s.size * (0.16 - n * 0.045), tall = s.size * (0.24 + n * 0.09) * k;
                    ctx.fillStyle = n % 2 ? '#8c1326' : `rgb(${s.team ? '150,30,44' : '32,72,168'})`; ctx.beginPath(); ctx.moveTo(x - 13 - n * 3, top); ctx.lineTo(x + 13 + n * 3, top); ctx.lineTo(x + 13 + n * 3, top + tall); ctx.lineTo(x, top + tall - 10); ctx.lineTo(x - 13 - n * 3, top + tall); ctx.closePath(); ctx.fill();
                    ctx.fillStyle = '#e8bd4a'; ctx.fillRect(x - 16 - n * 3, top - 3, 32 + n * 6, 4); if (k > 0.8) { star(ctx, x, top + tall * 0.42, 7 + n, 5, 0.45); ctx.fill(); }
                }
            },
            front(ctx, t, s) { if (t < 1.4) return; const colors = ['#ffd35c', '#ff5a6e', '#6fd3ff', '#fff']; for (let n = 0; n < (s.lite ? 18 : 52); n++) { const go = clamp((t - 1.4 - noise(n) * 0.9) / 2.4); if (!go || go === 1) continue; ctx.save(); ctx.translate(s.size * noise(n * 3) + Math.sin(t * 3 + n) * 12, s.size * (-0.05 + go * 1.05)); ctx.rotate(t * 4 + n); ctx.scale(1, Math.cos(t * 7 + n)); ctx.fillStyle = colors[n % 4]; ctx.fillRect(-3.4, -2, 6.8, 4); ctx.restore(); } }
        }
    };
    // Power on: a dead hall, the sound of a breaker, and the city behind them comes back floor by floor.
    ENTRANCES.poweron = {
        ball: (t, s) => ({ x: s.size / 2, y: s.size * 0.52, scale: t < 1.1 ? 1 : 1 + 0.12 * Math.max(0, 1 - (t - 1.1) * 3), alpha: t < 1.1 ? (noise(Math.floor(t * 16)) > 0.8 ? 0.5 : 0.1) : 1 }),
        shake: t => (t > 1.08 && t < 1.35 ? 9 * (1.35 - t) / 0.27 : 0),
        back(ctx, t, s) {
            const ground = s.size * 0.66;
            for (let n = 0; n < 15; n++) {
                const wide = s.size * (0.05 + 0.04 * noise(n + 3)), x = (n / 14) * s.size * 1.06 - s.size * 0.05, tall = s.size * (0.16 + 0.4 * noise(n * 5 + 1) * (0.55 + 0.45 * Math.abs(n - 7) / 7));
                ctx.fillStyle = `rgb(${14 + n % 3 * 3},${17 + n % 3 * 3},${34 + n % 3 * 5})`; ctx.fillRect(x, ground - tall, wide, tall);
                // Windows light from the bottom up, each tower a beat after the one before.
                const on = t - 1.15 - Math.abs(n - 7) * 0.09, rows = Math.floor(tall / (s.size * 0.032));
                for (let row = 0; row < rows; row++) for (let col = 0; col < 3; col++) {
                    if (on < row * 0.045 || noise(n * 31 + row * 7 + col) < 0.28) continue;
                    ctx.fillStyle = ['rgba(255,214,120,.95)', 'rgba(255,236,180,.95)', 'rgba(130,220,255,.9)'][Math.floor(noise(n + row + col * 9) * 3)];
                    ctx.fillRect(x + wide * (0.16 + col * 0.27), ground - s.size * 0.022 - row * s.size * 0.032, wide * 0.16, s.size * 0.015);
                }
            }
            if (t > 1.1) glow(ctx, s.size / 2, ground, s.size * 0.62, `rgba(255,206,110,${0.34 * clamp((t - 1.1) * 2)})`, 'rgba(255,180,60,0)');
            ctx.fillStyle = '#07080f'; ctx.fillRect(0, ground, s.size, s.size * 0.02);
            if (t > 1.1) { ctx.fillStyle = `rgba(255,214,120,${0.9 * clamp((t - 1.1) * 4)})`; ctx.fillRect(0, ground, s.size, 2); }
        },
        front(ctx, t, s) {
            if (t < 1.1) {
                // Sparks off a dead cable while everyone waits.
                for (let n = 0; n < (s.lite ? 5 : 12); n++) { const go = (t * 2.4 + noise(n)) % 1; ctx.fillStyle = `rgba(255,226,120,${1 - go})`; circle(ctx, s.size * 0.24 + (noise(n + 4) - 0.5) * s.size * 0.16 * go, s.size * (0.12 + 0.4 * go * go), 1.7); ctx.fill(); }
                return;
            }
            if (t < 1.4) { ctx.fillStyle = `rgba(255,244,210,${0.95 * (1 - (t - 1.1) / 0.3)})`; ctx.fillRect(0, 0, s.size, s.size); }
            if (t < 2.1) for (let n = 0; n < 5; n++) { const a = n / 5 * TAU + Math.floor(t * 18), k = 1 - (t - 1.1); ctx.strokeStyle = `rgba(255,232,140,${k})`; ctx.lineWidth = 2; bolt(ctx, s.size / 2 + Math.cos(a) * s.size * 0.13, s.size * 0.52 + Math.sin(a) * s.size * 0.13, s.size / 2 + Math.cos(a) * s.size * 0.27, s.size * 0.52 + Math.sin(a) * s.size * 0.27, 20, n + Math.floor(t * 20), 6); ctx.stroke(); }
        }
    };
    function fogBank(ctx, t, s, seed, thick) {
        for (let n = 0; n < (s.lite ? 7 : 16); n++) {
            const drift = ((noise(n + seed) + t * 0.05 * (n % 2 ? 1 : -1)) % 1 + 1) % 1, x = s.size * (drift * 1.4 - 0.2), y = s.size * (0.52 + 0.4 * noise(n * 3 + seed));
            glow(ctx, x, y, s.size * (0.2 + 0.14 * noise(n * 7 + seed)), `rgba(188,198,222,${0.3 * thick * clamp(t * 2)})`, 'rgba(188,198,222,0)');
        }
    }
    function strike(ctx, s, x, y, seed, k, wide) {
        ctx.save(); ctx.globalCompositeOperation = 'lighter';
        bolt(ctx, x + (noise(seed) - 0.5) * s.size * 0.4, -10, x, y, s.size * 0.17, seed * 3.1, 11);
        ctx.strokeStyle = `rgba(110,150,255,${0.5 * k})`; ctx.lineWidth = 11 * wide; ctx.stroke(); ctx.strokeStyle = `rgba(245,249,255,${k})`; ctx.lineWidth = 2.8 * wide; ctx.stroke();
        ctx.restore();
    }
    function drawWalkout(ctx, s, t, now) {
        const show = ENTRANCES[s.entrance] || ENTRANCES.spotlight, size = s.size, out = clamp((s.seconds - t) / 0.35);
        ctx.save();
        ctx.fillStyle = '#05060b'; ctx.fillRect(0, 0, size, size);
        const shake = show.shake?.(t) || 0;
        if (shake) ctx.translate((noise(Math.floor(now / 30)) - 0.5) * shake, (noise(Math.floor(now / 30) + 5) - 0.5) * shake);
        const hall = ctx.createLinearGradient(0, 0, 0, size); hall.addColorStop(0, '#07080f'); hall.addColorStop(0.62, s.team ? '#241019' : '#0f1830'); hall.addColorStop(0.63, s.team ? '#160b11' : '#0b1020'); hall.addColorStop(1, '#05060b');
        ctx.fillStyle = hall; ctx.fillRect(-20, -20, size + 40, size + 40);
        show.back?.(ctx, t, s);
        // The floor they stand on.
        ctx.fillStyle = 'rgba(0,0,0,.4)';
        const at = show.ball(t, s), pair = s.fighters.length > 1, R = size * (pair ? 0.095 : 0.125);
        s.fighters.forEach((fighter, n) => {
            const r = R * (at.scale ?? 1), x = at.x + (pair ? (n ? 1 : -1) * R * 1.3 * (at.scale ?? 1) : 0), y = at.y;
            if (r < 1) return;
            ctx.save(); ctx.globalAlpha = at.alpha ?? 1;
            if (!at.burning && y > 0) { ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.beginPath(); ctx.ellipse(x, size * 0.52 + R * 1.12, r * 0.95, r * 0.22, 0, 0, TAU); ctx.fill(); }
            const moving = Array.from({ length: 14 }, (_, k) => { const old = show.ball(Math.max(0, t - k * 0.045), s); return { x: old.x + (pair ? (n ? 1 : -1) * R * 1.3 : 0), y: old.y, f: Math.floor(t / 0.045) - k + 400 }; });
            if (at.burning) drawTrail(ctx, 'flame', moving.map((p, k) => ({ ...p, x: p.x + k * 5, y: p.y - k * 5 })), r * 1.5, now, s.lite);
            else if (fighter.trail && Math.hypot(moving[0].x - moving[5].x, moving[0].y - moving[5].y) > 4) drawTrail(ctx, fighter.trail, moving, r, now, s.lite);
            const beat = 1 + 0.035 * Math.max(0, Math.sin(t * TAU * 2)), drawn = r * (66 / 50) * beat;
            if (at.glitch) {
                const bands = 9;
                for (let band = 0; band < bands; band++) {
                    const off = (noise(band + Math.floor(t * 22)) - 0.5) * r * 1.8 * at.glitch, h = fighter.sprite.height / bands;
                    ctx.drawImage(fighter.sprite, 0, band * h, fighter.sprite.width, h, x - drawn + off, y - drawn + (band / bands) * drawn * 2, drawn * 2, (drawn * 2) / bands + 0.5);
                }
                ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.5 * at.glitch;
                ctx.fillStyle = '#ff006e'; circle(ctx, x - 9 * at.glitch, y, r); ctx.fill(); ctx.fillStyle = '#00f0ff'; circle(ctx, x + 9 * at.glitch, y, r); ctx.fill();
            } else {
                ctx.translate(x, y); ctx.rotate(at.turn || 0); ctx.drawImage(fighter.sprite, -drawn, -drawn, drawn * 2, drawn * 2); ctx.rotate(-(at.turn || 0)); ctx.translate(-x, -y);
            }
            ctx.restore();
            if (fighter.hat && !at.burning) { ctx.save(); ctx.globalAlpha = at.alpha ?? 1; drawHat(ctx, fighter.hat, x, y, r, now); ctx.restore(); }
        });
        show.front?.(ctx, t, s);
        crowd(ctx, size, t, s.team, clamp(t * 3));
        // The name slams in from their side of the arena.
        const inK = ease((t - 1.45) / 0.35), way = s.team ? 1 : -1;
        if (inK > 0) {
            ctx.save(); ctx.translate(size / 2 + way * (1 - inK) * size, size * 0.775); ctx.transform(1, 0, -0.16, 1, 0, 0);
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            let px = size / 9; ctx.font = `italic 900 ${px}px ${FONT}`;
            const wide = ctx.measureText(s.title).width; if (wide > size * 0.86) { px *= (size * 0.86) / wide; ctx.font = `italic 900 ${px}px ${FONT}`; }
            ctx.fillStyle = s.team ? 'rgba(206,34,52,.95)' : 'rgba(28,92,224,.95)'; ctx.fillRect(-size * 0.75, -px * 0.66, size * 1.5, px * 1.28);
            ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fillRect(-size * 0.75, px * 0.6, size * 1.5, 2);
            ctx.fillStyle = '#fff'; ctx.fillText(s.title, 0, px * 0.02);
            ctx.restore();
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            const later = ease((t - 1.75) / 0.35);
            ctx.globalAlpha = later;
            if (s.nickname) { ctx.font = `800 ${size / 24}px ${FONT}`; ctx.fillStyle = '#ffd97a'; ctx.shadowColor = 'rgba(0,0,0,.9)'; ctx.shadowBlur = 6; ctx.fillText(`“${s.nickname}”`, size / 2, size * 0.69 + (1 - later) * 8); ctx.shadowBlur = 0; }
            if (s.line) {
                ctx.font = `700 ${size / 27}px ${FONT}`;
                const wide = ctx.measureText(s.line).width + size * 0.07, tall = size * 0.066, y = size * 0.874 - (1 - later) * 8;
                ctx.fillStyle = 'rgba(5,6,11,.86)'; ctx.beginPath(); ctx.roundRect(size / 2 - wide / 2, y - tall / 2, wide, tall, tall / 2); ctx.fill();
                ctx.fillStyle = '#fff'; ctx.fillText(s.line, size / 2, y + 0.5);
            }
            ctx.globalAlpha = 1;
        }
        const fade = Math.min(clamp(t / 0.25), out);
        if (fade < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - fade})`; ctx.fillRect(-20, -20, size + 40, size + 40); }
        ctx.restore();
    }

    window.OrbitFight = { drawTrail, drawHat, bubble, poseMove, poseBack, poseFront, drawObject, drawCallouts, drawWalkout, trails: [...Object.keys(TRAILS), ...Object.keys(RIBBONS)], hats: Object.keys(HATS), entrances: Object.keys(ENTRANCES) };
})();
