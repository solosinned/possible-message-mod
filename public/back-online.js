'use strict';
// Back Online (the comeback event), ball races and ball trips.
// Only downloaded when someone opens one of them or a race card shows up in chat. The server decides
// everything; this file shows it. The page hands over its helpers through start().
(() => {
    const TAU = Math.PI * 2;
    const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
    const ease = k => 1 - (1 - clamp(k)) ** 3;
    const noise = n => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
    const money = amount => `€\u2060$${Math.round(amount).toLocaleString()}`;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;
    const KIND = { trail: 'ball trail', hat: 'ball hat', pose: 'victory pose', entrance: 'walkout' };
    let tools = null;
    const el = (...args) => tools.el(...args);
    const lite = () => document.documentElement.classList.contains('perf-lite');
    const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

    const style = document.createElement('style');
    style.textContent = `
        .back-dialog.feature-dialog { width: min(720px, calc(100% - 24px)); max-width: 720px; max-height: min(94vh, 880px); }
        .back-dialog .feature-dialog-content { max-height: min(94vh, 880px); }
        .back-dialog .feature-dialog-body { display: grid; align-content: start; gap: 18px; grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; padding: 18px 20px 22px; overflow-y: auto; }
        .back-dialog h3 { margin: 0; font-size: var(--t-lg); font-weight: 650; }
        .back-dialog p { margin: 0; }
        .back-note { color: var(--muted); font-size: var(--t-md); }
        .back-btn { min-height: 38px; padding: 8px 16px; border: 1px solid var(--line-strong); border-radius: var(--r-sm); background: transparent; color: var(--fg); font: inherit; font-weight: 600; cursor: pointer; }
        .back-btn:hover:not(:disabled) { background: var(--hover); }
        .back-btn.main { border-color: transparent; background: var(--accent-deep); color: #fff; }
        .back-btn.main:hover:not(:disabled) { filter: brightness(1.12); }
        .back-btn:disabled { opacity: .5; cursor: default; }
        .back-btn.small { min-height: 32px; padding: 5px 12px; font-size: var(--t-md); }
        .back-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; margin-bottom: 10px; }

        .city { position: relative; overflow: hidden; border: 1px solid var(--line); border-radius: 14px; background: #070916; }
        .city canvas { display: block; width: 100%; aspect-ratio: 680 / 300; }
        .city-text { position: absolute; top: 14px; left: 18px; color: #fff; text-shadow: 0 1px 12px #000; }
        .city::after { content: ""; position: absolute; inset: 0 auto auto 0; width: 300px; height: 84px; background: linear-gradient(115deg, rgb(4 5 13 / .9), transparent 70%); pointer-events: none; }
        .city-text { z-index: 1; }
        .city-text strong { display: block; font-size: 30px; font-weight: 750; line-height: 1.1; font-variant-numeric: tabular-nums; }
        .city-text span { font-size: var(--t-md); opacity: .85; font-variant-numeric: tabular-nums; }
        .city-bar { position: relative; height: 10px; margin: 14px 0 6px; border-radius: 999px; background: var(--sunken); box-shadow: inset 0 0 0 1px var(--line); }
        .city-bar i { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: linear-gradient(90deg, #e8a93a, #ffd978); transition: width .6s; }
        .city-bar b { position: absolute; top: -3px; width: 3px; height: 16px; border-radius: 2px; background: var(--panel); box-shadow: 0 0 0 1px var(--line-strong); transform: translateX(-50%); }
        .districts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
        .district { display: grid; align-content: start; gap: 4px; min-width: 0; padding: 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); }
        .district small { color: var(--muted); font-size: var(--t-sm); }
        .district strong { font-size: var(--t-md); }
        .district.lit { border-color: #c48a24; background: linear-gradient(rgb(232 169 58 / .13), rgb(232 169 58 / .04)); }
        .district .back-btn { margin-top: 6px; }
        .city-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 18px; margin-top: 12px; color: var(--muted); font-size: var(--t-md); }
        .city-foot b { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }

        .crate-row { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 14px 16px; border: 1px solid #c48a24; border-radius: 14px; background: linear-gradient(100deg, rgb(232 169 58 / .16), transparent 70%); }
        .crate-row > div { flex: 1 1 240px; }
        .crate-row strong { font-size: var(--t-lg); }
        .gift-row { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; }
        .gift { display: grid; justify-items: center; align-content: center; gap: 4px; min-width: 0; min-height: 92px; padding: 10px 4px; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); color: var(--fg); font: inherit; text-align: center; }
        .gift small { color: var(--muted); font-size: var(--t-sm); }
        .gift b { font-size: var(--t-md); font-weight: 650; overflow-wrap: anywhere; }
        .gift.done { opacity: .5; }
        .gift.today { border-color: var(--accent); background: var(--accent-soft); cursor: pointer; }
        .gift.today:hover { filter: brightness(1.15); }
        .gift.today small { color: var(--accent-text); font-weight: 650; }
        .got { display: grid; gap: 8px; }
        .got-item { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border: 1px solid var(--accent-line); border-radius: 12px; background: var(--accent-soft); animation: got-in .35s both; }
        .got-item canvas { flex: none; width: 76px; height: 57px; border-radius: 8px; background: #0b0d14; }
        .got-item small { display: block; color: var(--muted); }
        @keyframes got-in { from { opacity: 0; transform: translateY(8px); } }
        .back-manage { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: var(--t-md); }
        .back-manage span { flex: 1 1 180px; }

        /* The breaker box. */
        .breaker-dialog { width: 100vw; max-width: none; height: 100dvh; max-height: none; margin: 0; padding: 0; border: 0; background: #030409; color: #eef0f8; overflow: auto; }
        .breaker-dialog::backdrop { background: #030409; }
        .breaker { position: relative; display: grid; place-content: center; justify-items: center; gap: 22px; min-height: 100%; padding: 28px 18px; text-align: center; overflow: hidden; }
        .breaker::before { content: ""; position: absolute; inset: 0; background: radial-gradient(520px 420px at 50% 52%, rgb(255 214 130 / .2), transparent 70%); opacity: 0; transition: opacity 1s; pointer-events: none; }
        .breaker.on::before { opacity: 1; }
        .breaker > * { position: relative; }
        .breaker h2:focus { outline: none; box-shadow: none; }
        .breaker h2 { margin: 0; font-size: clamp(24px, 5vw, 36px); font-weight: 750; letter-spacing: -.01em; }
        .breaker p { max-width: 46ch; margin: 0; color: #a3a8bd; font-size: 15px; line-height: 1.5; }
        .breaker.flicker { animation: breaker-flicker .9s steps(1) both; }
        @keyframes breaker-flicker { 0%, 22%, 48% { background: #030409; } 12%, 30% { background: #4b3d1d; } 38%, 60% { background: #8a6d2f; } 72% { background: #17120a; } 100% { background: #030409; } }
        .breaker-box { position: relative; width: 176px; height: 236px; padding: 0; border: 0; border-radius: 16px; background: linear-gradient(155deg, #5a606d, #363a44 55%, #24272f); box-shadow: 0 24px 60px #000, inset 0 1px 0 rgb(255 255 255 / .22), inset 0 0 0 1px rgb(0 0 0 / .5); cursor: pointer; }
        .breaker-box:focus-visible { outline: 3px solid #ffd978; outline-offset: 5px; }
        .breaker-box::before { content: ""; position: absolute; inset: 12px; border-radius: 10px; background: repeating-linear-gradient(-45deg, #17181d 0 12px, #e0a82e 12px 24px); opacity: .9; }
        .breaker-slot { position: absolute; inset: 24px; border-radius: 8px; background: linear-gradient(#1b1d24, #0d0e13); box-shadow: inset 0 4px 16px #000; }
        .breaker-slot i { position: absolute; left: 50%; transform: translateX(-50%); font-style: normal; font-size: 12px; font-weight: 800; letter-spacing: .12em; }
        .breaker-slot i:first-child { top: 10px; color: #54e08b; opacity: .3; }
        .breaker-slot i:last-of-type { bottom: 10px; color: #ff5b5b; }
        .breaker-lever { position: absolute; left: 50%; bottom: 36px; width: 60px; height: 56px; margin-left: -30px; border-radius: 10px; background: linear-gradient(#ff6767, #c22a2a); box-shadow: 0 8px 18px #000, inset 0 2px 0 rgb(255 255 255 / .4), inset 0 -6px 10px rgb(0 0 0 / .3); transition: bottom .16s cubic-bezier(.5, 0, .9, .4), background .2s; }
        .breaker-lever::after { content: ""; position: absolute; inset: 16px 14px; border-block: 3px solid rgb(0 0 0 / .28); }
        .breaker-box:hover .breaker-lever { bottom: 44px; }
        .breaker.on .breaker-lever, .breaker.flicker .breaker-lever { bottom: 96px; background: linear-gradient(#67e6a0, #1e9a58); }
        .breaker.on .breaker-slot i:first-child { opacity: 1; }
        .breaker.on .breaker-slot i:last-of-type { opacity: .25; }
        .breaker-loot { display: grid; grid-template-columns: repeat(4, minmax(0, 168px)); gap: 12px; }
        .loot { display: grid; justify-items: center; align-content: start; gap: 8px; padding: 16px 12px; border: 1px solid rgb(255 217 120 / .35); border-radius: 16px; background: rgb(20 20 30 / .86); animation: loot-in .5s cubic-bezier(.2, 1.4, .5, 1) both; }
        .loot canvas { width: 100%; aspect-ratio: 4 / 3; border-radius: 10px; }
        .loot strong { font-size: 16px; }
        .loot small { color: #a3a8bd; font-size: 12.5px; line-height: 1.4; }
        @keyframes loot-in { from { opacity: 0; transform: translateY(26px) scale(.86); } }
        .breaker-buttons { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
        .breaker .back-btn { border-color: rgb(255 255 255 / .22); color: #eef0f8; }
        .breaker .back-btn.main { border-color: transparent; background: #ffd05c; color: #241a04; }

        /* A race in chat. */
        .race-card { display: grid; gap: 12px; width: min(460px, 100%); margin-top: 8px; padding: 14px; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--panel); }
        .race-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
        .race-top strong { font-size: var(--t-lg); }
        .race-clock { color: var(--muted); font-size: var(--t-md); font-variant-numeric: tabular-nums; }
        .race-clock.soon { color: var(--warning); font-weight: 700; }
        .derby-lanes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
        .derby-lane { position: relative; display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 44px; padding: 5px 9px; border: 1px solid var(--line); border-radius: 10px; background: var(--sunken); color: var(--fg); font: inherit; font-size: 13px; text-align: left; }
        button.derby-lane { cursor: pointer; }
        button.derby-lane:hover { border-color: var(--line-strong); }
        .derby-lane[aria-pressed="true"] { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
        .derby-lane .ball-orb { flex: none; width: 30px; height: 30px; font-size: 15px; box-shadow: none; }
        .derby-lane > span:nth-of-type(2) { display: grid; min-width: 0; line-height: 1.25; }
        .derby-lane b, .derby-lane small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .derby-lane b { font-weight: 650; }
        .derby-lane small { color: var(--muted); font-size: 12px; }
        .derby-lane em { margin-left: auto; color: var(--warning); font-size: 12px; font-style: normal; font-weight: 650; white-space: nowrap; font-variant-numeric: tabular-nums; }
        .derby-lane.mine { background: var(--accent-soft); }
        .race-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--muted); font-size: 13px; }
        .race-foot > span { flex: 1 1 150px; }
        .race-amounts { display: flex; flex-wrap: wrap; gap: 6px; }
        .race-amounts button { min-height: 32px; padding: 4px 11px; border: 1px solid var(--line-strong); border-radius: 999px; background: transparent; color: var(--fg); font: inherit; font-size: 13px; cursor: pointer; }
        .race-amounts button[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); font-weight: 700; }
        .race-podium { display: grid; gap: 6px; }

        /* Watching one. */
        .raceview.feature-dialog { width: min(760px, calc(100% - 16px)); max-width: 760px; max-height: 96dvh; }
        .raceview .feature-dialog-content { max-height: 96dvh; }
        .raceview-body { display: grid; grid-template-columns: minmax(0, 1fr) 218px; gap: 14px; padding: 14px 16px 16px; min-height: 0; }
        .raceview-stage { position: relative; overflow: hidden; height: min(74dvh, 680px); border-radius: 14px; background: #090b17; }
        .raceview-stage canvas { display: block; width: 100%; height: 100%; }
        .raceview-big { position: absolute; inset: 0; display: grid; place-items: center; color: #fff; font-size: 86px; font-weight: 850; text-shadow: 0 6px 40px #000; pointer-events: none; }
        .raceview-big.name { font-size: clamp(26px, 5vw, 40px); padding: 0 20px; text-align: center; }
        .raceview-side { display: grid; align-content: start; gap: 10px; min-height: 0; overflow-y: auto; }
        .raceview-list { position: relative; display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
        .raceview-list li { display: flex; align-items: center; gap: 8px; min-width: 0; height: 38px; padding: 0 8px; border: 1px solid transparent; border-radius: 9px; background: var(--sunken); font-size: 13px; }
        .raceview-list li.mine { border-color: var(--accent); }
        .raceview-list li.bet { border-color: var(--warning); }
        .raceview-list i { width: 15px; color: var(--muted); font-style: normal; font-weight: 700; font-variant-numeric: tabular-nums; }
        .raceview-list .ball-orb { flex: none; width: 24px; height: 24px; font-size: 12px; box-shadow: none; }
        .raceview-list b { overflow: hidden; flex: 1; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
        .raceview-list time { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
        .race-table { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
        .race-table li { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 9px; background: var(--sunken); }
        .race-table li .ball-orb { flex: none; width: 34px; height: 34px; font-size: 17px; box-shadow: none; }
        .race-table li b { flex: 1; font-weight: 600; }
        .race-table li span { color: var(--muted); font-variant-numeric: tabular-nums; }

        /* Trips. */
        .trip-now { position: relative; overflow: hidden; border-radius: 16px; color: #fff; }
        .trip-now canvas { display: block; width: 100%; aspect-ratio: 680 / 250; }
        .trip-info { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 16px 18px; text-shadow: 0 1px 10px rgb(0 0 0 / .8); }
        .trip-info strong { display: block; font-size: 19px; }
        .trip-info time { font-size: 30px; font-weight: 750; font-variant-numeric: tabular-nums; }
        .trip-info .back-btn { border-color: rgb(255 255 255 / .35); background: rgb(0 0 0 / .4); color: #fff; text-shadow: none; }
        .trip-info .back-btn.main { border-color: transparent; background: #fff; color: #14151d; }
        .trip-ball { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; }
        .trip-ball select { flex: 1 1 200px; min-height: 38px; padding: 6px 10px; border: 1px solid var(--line-strong); border-radius: var(--r-sm); background-color: var(--sunken); color: var(--fg); font: inherit; }
        .places { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
        .place { display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--line); border-radius: 14px; background: var(--raised); }
        .place-sky { position: relative; display: flex; align-items: flex-end; justify-content: space-between; height: 76px; padding: 10px 14px; color: #fff; }
        .place-sky strong { font-size: 17px; text-shadow: 0 1px 8px rgb(0 0 0 / .7); }
        .place-sky span { font-size: 34px; line-height: 1; filter: drop-shadow(0 3px 8px rgb(0 0 0 / .5)); }
        .place-body { display: flex; flex: 1; flex-direction: column; gap: 10px; padding: 12px 14px 14px; }
        .place-body .shelf { margin-top: auto; }
        .place-facts { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--fg-2); font-size: var(--t-md); font-variant-numeric: tabular-nums; }
        .shelf { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 5px; }
        .shelf-item { display: grid; place-items: center; position: relative; aspect-ratio: 1; border: 1px solid var(--line); border-radius: 8px; background: var(--sunken); font-size: 18px; }
        .shelf-item.rare { border-color: #5b8ff0; } .shelf-item.legendary { border-color: #e2a93b; }
        .shelf-item.none { border-style: dashed; color: var(--fg-3); font-size: 13px; font-weight: 700; }
        .shelf-item sub { position: absolute; right: 2px; bottom: 1px; font-size: 10px; line-height: 1; color: var(--muted); }
        .homecoming { display: grid; gap: 16px; }
        .homecoming ol { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
        .homecoming li { padding: 11px 14px; border-left: 3px solid var(--accent); border-radius: 0 10px 10px 0; background: var(--raised); animation: got-in .4s both; }
        .haul { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
        .haul > div { display: flex; align-items: center; gap: 12px; padding: 14px; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--raised); animation: got-in .4s both; }
        .haul > div.rare { border-color: #5b8ff0; } .haul > div.legendary { border-color: #e2a93b; background: linear-gradient(rgb(226 169 59 / .16), transparent); }
        .haul span { font-size: 34px; line-height: 1; }
        .haul small { display: block; color: var(--muted); }

        @media (max-width: 640px) {
            .districts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            .gift-row { grid-template-columns: repeat(4, minmax(0, 1fr)); }
            .gift:last-child { grid-column: span 2; }
            .breaker-loot { grid-template-columns: repeat(2, minmax(0, 168px)); }
            .places { grid-template-columns: minmax(0, 1fr); }
            .trip-now canvas { height: 190px; aspect-ratio: auto; object-fit: cover; object-position: 88% 50%; }
            .trip-info time { font-size: 26px; }
            .city-text strong { font-size: 24px; }
            .raceview-body { grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 10px; overflow-y: auto; }
            .raceview-stage { height: min(56dvh, 520px); }
            .raceview-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (prefers-reduced-motion: reduce) { .loot, .got-item, .homecoming li, .haul > div, .breaker.flicker { animation: none; } }
    `;

    // ---- Shared bits ------------------------------------------------------------------------------
    function button(label, run, className = '') {
        return tools.kitButton(label, `back-btn ${className}`.trim(), run);
    }
    function orb(face) {
        const picture = typeof face.avatar === 'string' && face.avatar.startsWith('/media/');
        const node = el('span', `ball-orb${picture ? ' has-avatar' : ''}`, face.icon);
        node.style.setProperty('--ball', face.color);
        if (picture) { node.style.backgroundImage = `url("${face.avatar.replace(/"/g, '%22')}")`; node.dataset.ballIcon = face.icon; }
        node.setAttribute('aria-hidden', 'true');
        return node;
    }
    function dialog(id, title, note, className = '') {
        const box = el('dialog', `feature-dialog nx-scope kit-scope ${className}`.trim());
        box.id = id;
        box.setAttribute('aria-labelledby', `${id}-title`);
        const head = el('header', 'feature-dialog-header'), words = el('div'), heading = el('h2', '', title);
        heading.id = `${id}-title`;
        words.append(heading, el('p', '', note));
        const close = el('button', 'feature-dialog-close', 'Close');
        close.type = 'button';
        close.addEventListener('click', () => box.close());
        head.append(words, close);
        const content = el('div', 'feature-dialog-content'), body = el('div', 'feature-dialog-body');
        content.append(head, body);
        box.append(content);
        box.addEventListener('click', event => { if (event.target === box) box.close(); });
        document.body.append(box);
        return { box, body, heading, note: words.lastChild };
    }
    const show = ({ box }) => { tools.closeDrawer(); if (!box.open) box.showModal(); };
    const post = (path, body = {}) => tools.request(path, { method: 'POST', body: JSON.stringify(body) });
    // Sharp on any screen without drawing more pixels than it's worth.
    function fit(canvas, width, height) {
        const scale = lite() ? 1 : Math.min(2, devicePixelRatio || 1);
        if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) { canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale); }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        return ctx;
    }
    const pictures = new Map();
    function picture(url) {
        if (typeof url !== 'string' || !url.startsWith('/media/')) return null;
        let item = pictures.get(url);
        if (!item) { item = new Image(); item.src = url; pictures.set(url, item); }
        return item.complete && item.naturalWidth ? item : null;
    }
    function drawBall(ctx, face, x, y, r, turn = 0) {
        ctx.save();
        ctx.translate(x, y);
        ctx.fillStyle = face.color;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.fill();
        const image = picture(face.avatar);
        ctx.save();
        ctx.rotate(turn);
        if (image) {
            ctx.beginPath(); ctx.arc(0, 0, r * 0.86, 0, TAU); ctx.clip();
            const side = Math.min(image.naturalWidth, image.naturalHeight);
            ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, -r * 0.86, -r * 0.86, r * 1.72, r * 1.72);
        } else {
            ctx.font = `${r * 1.12}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"`;
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillText(face.icon, 0, r * 0.08);
        }
        ctx.restore();
        const shine = ctx.createRadialGradient(-r * 0.35, -r * 0.45, 0, 0, 0, r);
        shine.addColorStop(0, 'rgba(255,255,255,.42)'); shine.addColorStop(0.45, 'rgba(255,255,255,0)'); shine.addColorStop(1, 'rgba(0,0,0,.34)');
        ctx.fillStyle = shine; ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.fill();
        ctx.restore();
    }
    // Runs draw(now) every frame while the canvas is on the page, and stops by itself when it isn't.
    function loop(canvas, draw, fps = 60) {
        let last = 0;
        const gap = 1000 / (lite() ? Math.min(fps, 20) : fps) - 3;
        const frame = now => {
            if (!canvas.isConnected) return;
            if (now - last >= gap && !document.hidden) { last = now; if (draw(now) === false) return; }
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
    }

    // ============================================================================
    // The city
    // ============================================================================
    const CITY = (() => {
        const back = [], front = [];
        for (let x = -10, n = 0; x < 690; n++) { const wide = 24 + noise(n) * 30; back.push({ x, wide, tall: 54 + noise(n + 40) * 96, n }); x += wide + 2; }
        for (let x = -6, n = 0; x < 690; n++) {
            const wide = 42 + noise(n + 90) * 34, middle = 1 - Math.abs(x - 350) / 420;
            front.push({ x, wide, tall: 46 + noise(n + 130) * 70 + middle * 62, n: n + 200, tower: false }); x += wide + 5;
        }
        // The three tallest in front are the towers; they're the last buildings to get power.
        [...front].sort((a, b) => b.tall - a.tall).slice(0, 3).forEach(item => { item.tower = true; item.tall += 24; });
        return { back, front };
    })();
    function drawCity(ctx, power, now) {
        const W = 680, H = 300, ground = 252, bright = clamp(power);
        const sky = ctx.createLinearGradient(0, 0, 0, ground);
        sky.addColorStop(0, '#04050d'); sky.addColorStop(0.62, `rgb(${9 + 22 * bright},${11 + 13 * bright},${30 + 34 * bright})`); sky.addColorStop(1, `rgb(${14 + 96 * bright},${16 + 54 * bright},${40 + 36 * bright})`);
        ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
        // The darker the city, the more stars.
        for (let n = 0; n < 70; n++) { ctx.fillStyle = `rgba(225,232,255,${(1 - bright * 0.85) * (0.3 + 0.6 * noise(n + 7)) * (0.75 + 0.25 * Math.sin(now / 700 + n))})`; ctx.fillRect(noise(n) * W, noise(n + 300) * 150, 1.5, 1.5); }
        const windows = (item, share, size, gap, colors) => {
            const cols = Math.max(1, Math.floor((item.wide - 8) / gap)), rows = Math.floor((item.tall - 12) / (gap + 2)), left = item.x + (item.wide - cols * gap + gap - size) / 2;
            for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
                const seat = item.n * 53 + row * 11 + col, on = noise(seat) < share && noise(seat + 9) > 0.1;
                const flick = on && noise(seat + 5) > 0.97 && Math.sin(now / 90 + seat) > 0.2;
                ctx.fillStyle = on && !flick ? colors[Math.floor(noise(seat + 3) * colors.length)] : 'rgba(255,255,255,.035)';
                ctx.fillRect(left + col * gap, ground - item.tall + 9 + row * (gap + 2), size, size * 1.3);
            }
        };
        for (const item of CITY.back) {
            ctx.fillStyle = `rgb(${13 + 12 * bright},${15 + 9 * bright},${31 + 16 * bright})`; ctx.fillRect(item.x, ground - item.tall, item.wide, item.tall);
            windows(item, clamp((bright - 0.3) / 0.7) * 0.75, 2.4, 7, ['rgba(255,206,130,.55)', 'rgba(160,200,255,.45)']);
        }
        for (const item of CITY.front) {
            ctx.fillStyle = item.tower ? '#0c0e1c' : '#090b17'; ctx.fillRect(item.x, ground - item.tall, item.wide, item.tall);
            windows(item, item.tower ? clamp((bright - 0.5) / 0.3) * 0.95 : clamp((bright - 0.04) / 0.72) * 0.9, 4, 9.5, ['#ffd98a', '#ffe9bd', '#ffc55c', '#a9dcff']);
            if (item.tower) {
                ctx.fillStyle = '#0c0e1c'; ctx.fillRect(item.x + item.wide / 2 - 1.5, ground - item.tall - 20, 3, 20);
                if (bright >= 0.75) { const beat = 0.45 + 0.55 * Math.max(0, Math.sin(now / 480 + item.n)); ctx.fillStyle = `rgba(255,70,70,${beat})`; ctx.beginPath(); ctx.arc(item.x + item.wide / 2, ground - item.tall - 21, 3, 0, TAU); ctx.fill(); }
            }
        }
        // The arcade sign buzzes on at half power.
        const sign = CITY.front.find(item => item.x > 120 && !item.tower) || CITY.front[2], on = bright >= 0.5;
        ctx.font = '800 15px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const sx = sign.x + sign.wide / 2, sy = ground - sign.tall - 13, buzz = on && Math.sin(now / 47) > -0.96;
        ctx.fillStyle = '#0a0b16'; ctx.fillRect(sx - 43, sy - 12, 86, 23);
        if (buzz) { ctx.shadowColor = '#ff3fa4'; ctx.shadowBlur = lite() ? 0 : 14; }
        ctx.strokeStyle = ctx.fillStyle = buzz ? '#ff7cc2' : '#2a2c40'; ctx.lineWidth = 1.6; ctx.strokeRect(sx - 41, sy - 10, 82, 19); ctx.fillText('ARCADE', sx, sy + 0.5);
        ctx.shadowBlur = 0;
        // Street and lamps.
        ctx.fillStyle = '#05060c'; ctx.fillRect(0, ground, W, H - ground);
        for (let n = 0; n < 12; n++) {
            const x = 26 + n * 57, up = bright >= 0.25 || (bright > 0.02 && n / 12 < bright * 4);
            ctx.strokeStyle = '#1d2030'; ctx.lineWidth = 2.4; ctx.beginPath(); ctx.moveTo(x, ground + 14); ctx.lineTo(x, ground - 12); ctx.quadraticCurveTo(x, ground - 19, x + 9, ground - 19); ctx.stroke();
            if (!up) continue;
            const pool = ctx.createRadialGradient(x + 9, ground + 16, 0, x + 9, ground + 16, 32); pool.addColorStop(0, 'rgba(255,212,125,.42)'); pool.addColorStop(1, 'rgba(255,200,100,0)');
            ctx.fillStyle = pool; ctx.fillRect(x - 24, ground, 66, 48);
            ctx.fillStyle = '#ffe9b4'; ctx.beginPath(); ctx.arc(x + 9, ground - 17, 2.8, 0, TAU); ctx.fill();
        }
        // Traffic shows up once the streets are lit, and fireworks when all of it is.
        if (bright >= 0.25) for (let n = 0; n < 7; n++) {
            const way = n % 2 ? 1 : -1, x = ((noise(n) * W + way * now * (0.03 + 0.02 * noise(n + 4))) % (W + 60) + W + 60) % (W + 60) - 30, y = ground + (way > 0 ? 35 : 25);
            ctx.fillStyle = way > 0 ? 'rgba(255,90,80,.9)' : 'rgba(255,246,220,.95)'; ctx.fillRect(x, y, 3.4, 2.4); ctx.fillRect(x + 6, y, 3.4, 2.4);
        }
        if (bright >= 1 && !still()) for (let n = 0; n < 4; n++) {
            const turn = now / 1700 + n * 0.37, k = turn % 1, seat = Math.floor(turn) * 5 + n, x = 60 + noise(seat) * 560, y = 30 + noise(seat + 2) * 62;
            ctx.fillStyle = `hsla(${noise(seat + 4) * 360} 95% 68% / ${1 - k})`;
            for (let spark = 0; spark < 18; spark++) { const a = spark / 18 * TAU, d = ease(k) * 36; ctx.fillRect(x + Math.cos(a) * d, y + Math.sin(a) * d + k * k * 12, 2.2, 2.2); }
        }
    }

    // ============================================================================
    // Back Online
    // ============================================================================
    const back = { data: null, window: null, got: null, shown: 0 };
    async function loadBack() {
        back.data = await tools.request('/api/comeback');
        tools.changed({ comeback: back.data.active ? { crate: back.data.crate.ready, gift: back.data.gifts.ready, grid: back.data.grid.districts.filter(item => item.ready).length, running: back.data.running } : null });
        return back.data;
    }
    const rewardText = reward => [reward.eddies ? money(reward.eddies) : '', reward.style ? 'Mystery ball style' : '', reward.only ? `${reward.only.name}${reward.only.type === 'entrance' ? ' walkout' : ''}` : ''].filter(Boolean).join(' + ');
    const days = ms => (ms > 86400000 ? plural(Math.ceil(ms / 86400000), 'day') : plural(Math.max(1, Math.ceil(ms / 3600000)), 'hour'));
    async function openBack() {
        back.window ||= dialog('comeback-dialog', 'Back Online', '', 'back-dialog');
        show(back.window);
        if (!back.data) back.window.body.replaceChildren(el('p', 'back-note', 'Finding the fuse box…'));
        back.got = null;
        try { await loadBack(); await tools.loadStyles(); paintBack(); }
        catch (error) { back.window.body.replaceChildren(el('p', 'back-note', error.message)); }
    }
    function take(result) {
        back.data = result;
        back.got = result.rewards || null;
        tools.changed({ comeback: { crate: result.crate.ready, gift: result.gifts.ready, grid: result.grid.districts.filter(item => item.ready).length, running: result.running } });
        if (back.window?.box.open) paintBack();
    }
    function gotList(rewards) {
        const box = el('div', 'got');
        for (const [n, item] of rewards.entries()) {
            const row = el('div', 'got-item'), words = el('div');
            row.style.animationDelay = `${n * 0.15}s`;
            if (item.kind === 'style') { row.append(styleCanvas(item)); words.append(el('strong', '', item.name), el('small', '', `New ${KIND[item.type]}. Put it on in the Arena’s Style tab.`)); }
            else words.append(el('strong', '', `+${money(item.amount)}`), el('small', '', 'Added to your eddies.'));
            row.append(words);
            box.append(row);
        }
        return box;
    }
    function styleCanvas(item, width = 160, height = 120) {
        const canvas = document.createElement('canvas'), fx = window.OrbitFight;
        canvas.width = width * 2; canvas.height = height * 2;
        const ctx = canvas.getContext('2d'), face = tools.myBall();
        ctx.scale(2 * width / 160, 2 * height / 120);
        loop(canvas, now => {
            ctx.fillStyle = '#0b0d14'; ctx.fillRect(0, 0, 160, 120);
            ctx.save();
            if (!fx) drawBall(ctx, face, 80, 62, 26);
            else if (item.type === 'trail') {
                const at = t => ({ x: 80 + Math.cos(t * 1.9) * 46, y: 60 + Math.sin(t * 3.8) * 26, f: Math.floor(t * 15) + 500 }), t = now / 1000;
                fx.drawTrail(ctx, item.id || item.key.split(':')[1], Array.from({ length: 14 }, (_, k) => at(t - k / 17)), 15, now, lite());
                drawBall(ctx, face, at(t).x, at(t).y, 15, t * 3);
            } else if (item.type === 'hat') { drawBall(ctx, face, 80, 74, 28); fx.drawHat(ctx, item.key.split(':')[1], 80, 74, 28, now); }
            else if (item.type === 'entrance') { ctx.scale(160 / 360, 160 / 360); ctx.translate(0, -50); fx.drawWalkout(ctx, { size: 360, team: 0, seconds: 4.5, title: '', nickname: '', line: '', entrance: item.key.split(':')[1], lite: lite(), fighters: [{ sprite: tools.mySprite() }] }, (now / 1000) % 4.5, now); }
            else if (item.type === 'pose') { const t = (now / 1000) % 3, id = item.key.split(':')[1], move = fx.poseMove(id, t); fx.poseBack(ctx, id, 80, 72, 20, t, now, 160); drawBall(ctx, face, 80 + move.dx * 20, 72 + move.dy * 20, 20 * move.scale, move.turn); }
            ctx.restore();
        }, 30);
        return canvas;
    }
    function paintBack() {
        const { data } = back, { body, note } = back.window;
        if (!data.active) { note.textContent = ''; body.replaceChildren(el('p', 'back-note', 'Nothing is going on right now.')); return; }
        const { grid } = data, parts = [], top = body.scrollTop;
        note.textContent = data.running ? `Orbit was down for ${plural(Math.max(1, Math.round((data.startedAt - data.from) / 86400000)), 'day')}. Here’s how we’re making up for it. ${days(data.endsAt - Date.now())} left.` : 'This one is over. Thanks for turning the lights back on.';
        if (data.crate.ready) {
            const row = el('div', 'crate-row'), words = el('div');
            words.append(el('strong', '', 'Your comeback crate is here'), el('p', 'back-note', 'One each, for everyone who was here before the outage.'));
            row.append(words, button('Open it', () => openCrate(), 'main'));
            parts.push(row);
        }

        const cityBox = el('section'), city = el('div', 'city'), canvas = document.createElement('canvas'), words = el('div', 'city-text');
        const share = grid.watts / grid.target, from = back.shown;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `The city, ${Math.floor(share * 100)}% powered`);
        words.append(el('strong', '', share >= 1 ? 'Fully lit' : `${Math.floor(share * 100)}% power`), el('span', '', `${grid.watts.toLocaleString()} of ${grid.target.toLocaleString()} watts`));
        city.append(canvas, words);
        let started = 0;
        loop(canvas, now => { started ||= now; back.shown = from + (share - from) * ease((now - started) / 1600); drawCity(fit(canvas, 680, 300), back.shown, now); }, 20);
        const bar = el('div', 'city-bar'), fill = el('i');
        fill.style.width = `${share * 100}%`;
        bar.append(fill, ...grid.districts.slice(0, -1).map(item => { const mark = el('b'); mark.style.left = `${item.at * 100}%`; return mark; }));
        const districts = el('div', 'districts');
        for (const item of grid.districts) {
            const card = el('div', `district${item.lit ? ' lit' : ''}`);
            card.append(el('small', '', item.lit ? 'Lit' : `At ${item.at * 100}%`), el('strong', '', item.name), el('small', '', rewardText(item.reward)));
            if (item.claimed) card.append(el('small', '', 'Collected ✓'));
            else if (item.lit) { const collect = button('Collect', async () => take(await post('/api/comeback/district', { id: item.id })), 'small main'); collect.disabled = !item.ready; if (!item.ready) collect.title = `Add ${grid.min} watts first`; card.append(collect); }
            districts.append(card);
        }
        const head = el('div', 'back-head');
        head.append(el('h3', '', 'Power the grid'), el('span', 'back-note', 'Everyone works on this together'));
        const foot = el('div', 'city-foot'), mine = el('span'), best = el('span');
        mine.append('You’ve added ', el('b', '', `${grid.mine.toLocaleString()} W`), data.running ? ` (${grid.today} of ${grid.daily} today)` : '');
        if (grid.top.length) best.append('Most power: ', el('b', '', grid.top[0].username), ` with ${grid.top[0].watts.toLocaleString()} W`);
        foot.append(mine, best);
        cityBox.append(head, city, bar, districts, foot, el('p', 'back-note', `Chatting, ball fights, races, trips, gigs and opening gifts all add watts. Put in at least ${grid.min} and you share every reward.`));
        cityBox.lastChild.style.marginTop = '8px';
        parts.push(cityBox);

        if (data.running || data.gifts.count) {
            const gifts = el('section'), giftHead = el('div', 'back-head'), row = el('div', 'gift-row');
            giftHead.append(el('h3', '', 'A gift a day'), el('span', 'back-note', data.gifts.count >= 7 ? 'You got all seven' : data.gifts.ready ? 'Today’s is ready' : data.running ? 'Next one tomorrow' : 'Over'));
            data.gifts.list.forEach((gift, n) => {
                const ready = n === data.gifts.count && data.gifts.ready, done = n < data.gifts.count;
                const slot = ready ? tools.kitButton('', 'gift today', async () => take(await post('/api/comeback/gift'))) : el('div', `gift${done ? ' done' : ''}`);
                slot.append(el('small', '', done ? 'Opened ✓' : ready ? 'Open it' : `Gift ${n + 1}`), el('b', '', rewardText(gift)));
                row.append(slot);
            });
            gifts.append(giftHead, row);
            if (back.got) { const list = gotList(back.got); list.style.marginTop = '10px'; gifts.append(list); }
            parts.push(gifts);
        } else if (back.got) parts.push(gotList(back.got));

        if (data.repaired) {
            const fixed = el('section'), { loans, pets, games } = data.repaired;
            fixed.append(el('h3', '', 'What we put right'));
            const extra = [loans ? `${plural(loans, 'loan')} got three more days` : '', pets ? `${plural(pets, 'pet')} got fed` : '', games ? `${plural(games, 'board game')} got a fresh clock` : ''].filter(Boolean);
            const text = el('p', 'back-note', `Your streaks carried on as if nothing happened, and the holiday events run a week longer, until January 13.${extra.length ? ` ${extra.join(', ')}.` : ''}`);
            text.style.marginTop = '6px';
            fixed.append(text);
            parts.push(fixed);
        }
        if (data.manage) {
            const manage = el('div', 'back-manage');
            manage.append(el('span', '', `Only you see this. It ${data.running ? 'ends' : 'ended'} ${new Date(data.endsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`),
                button('Add a day', async () => take(await post('/api/comeback/manage', { action: 'extend' })), 'small'));
            if (data.running) manage.append(button('End it now', async () => { if (confirm('End the comeback event for everyone?')) take(await post('/api/comeback/manage', { action: 'end' })); }, 'small'));
            parts.push(manage);
        }
        body.replaceChildren(...parts);
        body.scrollTop = top;
    }

    // ---- The breaker box --------------------------------------------------------------------------
    async function openCrate() {
        if (document.getElementById('breaker-dialog')) return;
        back.data ||= await loadBack();
        if (!back.data.crate?.ready) return;
        const box = el('dialog', 'breaker-dialog'), stage = el('div', 'breaker');
        box.id = 'breaker-dialog';
        box.setAttribute('aria-labelledby', 'breaker-title');
        const title = el('h2', '', 'Orbit went dark'), copy = el('p', '', `It was down for ${plural(Math.max(1, Math.round((back.data.startedAt - back.data.from) / 86400000)), 'day')}, and that’s on us. You stuck around, so this is yours. Flip the breaker.`);
        title.id = 'breaker-title';
        title.tabIndex = -1;
        const breaker = el('button', 'breaker-box'), slot = el('span', 'breaker-slot');
        breaker.type = 'button';
        breaker.setAttribute('aria-label', 'Flip the breaker');
        slot.append(el('i', '', 'ON'), el('span', 'breaker-lever'), el('i', '', 'OFF'));
        breaker.append(slot);
        const later = button('Not now', () => box.close());
        stage.append(title, copy, breaker, later);
        box.append(stage);
        box.addEventListener('close', () => { box.remove(); if (back.window?.box.open) paintBack(); });
        document.body.append(box);
        box.showModal();
        title.focus();
        const styles = tools.loadStyles();
        breaker.addEventListener('click', async () => {
            if (breaker.disabled) return;
            breaker.disabled = true;
            let result;
            try { result = await post('/api/comeback/crate'); } catch (error) { breaker.disabled = false; copy.textContent = error.message; return; }
            stage.classList.add('flicker');
            tools.hum();
            await Promise.all([styles, wait(still() ? 100 : 950)]);
            stage.classList.replace('flicker', 'on');
            take(result);
            back.got = null;
            title.textContent = 'And we’re back';
            copy.textContent = 'Thanks for waiting. This is all yours, and nobody can buy it.';
            const loot = el('div', 'breaker-loot');
            const look = {
                eddies: item => [money(item.amount), 'Straight into your wallet.'],
                ball: item => [`${item.name} ball`, item.blurb],
                style: item => [`${item.name} trail`, 'Follows your ball around in fights.'],
                badge: item => [item.name, 'Shows next to your name once you put it on in the XP shop.']
            };
            result.rewards.forEach((item, n) => {
                const card = el('div', 'loot'), [name, text] = look[item.kind](item);
                card.style.animationDelay = `${n * 0.28}s`;
                card.append(lootCanvas(item), el('strong', '', name), el('small', '', text));
                loot.append(card);
            });
            const buttons = el('div', 'breaker-buttons');
            buttons.append(button('Use the Outage ball', async () => { await tools.useBall(result.ball.id); box.close(); tools.showToast('🔌 You’re on the Outage ball. Go fight someone.'); }, 'main'), button('Done', () => box.close()));
            stage.replaceChildren(title, copy, loot, buttons);
            title.focus();
        });
    }
    function lootCanvas(item) {
        if (item.kind === 'style') return styleCanvas(item);
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 240;
        const ctx = canvas.getContext('2d');
        ctx.scale(2, 2);
        let first = 0;
        loop(canvas, now => {
            first ||= now;
            const t = (now - first) / 1000;
            ctx.fillStyle = '#0b0d14'; ctx.fillRect(0, 0, 160, 120);
            if (item.kind === 'ball') {
                // It cuts the lights, goes looking for someone in the dark, and hits them.
                const k = (t % 3.4) / 3.4, dark = k > 0.28 && k < 0.66, x = k < 0.28 ? 40 : k < 0.66 ? 40 + 62 * ease((k - 0.28) / 0.38) : 102 - 50 * ease((k - 0.66) / 0.34);
                ctx.fillStyle = dark ? '#030409' : '#1a1d2d'; ctx.fillRect(0, 0, 160, 120);
                ctx.globalAlpha = dark ? 0.35 : 1;
                drawBall(ctx, { icon: '⚪', color: '#8b8d98' }, 128 + (k > 0.66 ? 12 * (1 - (k - 0.66) / 0.34) : 0), 60, 17);
                ctx.globalAlpha = dark ? 0.16 : 1;
                drawBall(ctx, item, x, 60, 20);
                ctx.globalAlpha = 1;
                if (dark) { ctx.fillStyle = '#ffe14d'; for (const side of [-5, 5]) { ctx.beginPath(); ctx.ellipse(x + 3 + side, 57, 2.6, 3.4, 0, 0, TAU); ctx.fill(); } }
                if (k > 0.66 && k < 0.8) { const go = (k - 0.66) / 0.14; ctx.strokeStyle = `rgba(255,211,92,${1 - go})`; ctx.lineWidth = 5 * (1 - go) + 1; ctx.beginPath(); ctx.arc(114, 60, 10 + 46 * ease(go), 0, TAU); ctx.stroke(); }
            } else if (item.kind === 'eddies') {
                for (let n = 0; n < 16; n++) { const k = (t * 0.55 + noise(n)) % 1, x = 12 + noise(n + 3) * 136; ctx.fillStyle = `rgba(255,214,92,${Math.sin(k * Math.PI)})`; ctx.save(); ctx.translate(x, 126 - k * 132); ctx.scale(Math.cos(t * 5 + n), 1); ctx.beginPath(); ctx.arc(0, 0, 6, 0, TAU); ctx.fill(); ctx.restore(); }
                ctx.fillStyle = '#fff'; ctx.font = '800 25px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.shadowColor = '#000'; ctx.shadowBlur = 10;
                ctx.fillText(`€$${Math.round(item.amount * ease((t - 0.3) / 1.3)).toLocaleString()}`, 80, 61); ctx.shadowBlur = 0;
            } else {
                ctx.font = '50px system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                const pulse = 0.5 + 0.5 * Math.sin(t * 3), ray = ctx.createRadialGradient(80, 60, 0, 80, 60, 62); ray.addColorStop(0, `rgba(255,217,120,${0.28 + 0.2 * pulse})`); ray.addColorStop(1, 'rgba(255,217,120,0)');
                ctx.fillStyle = ray; ctx.fillRect(0, 0, 160, 120); ctx.fillStyle = '#fff'; ctx.fillText('🔌', 80, 64);
            }
        }, 30);
        return canvas;
    }

    // ============================================================================
    // Ball races
    // ============================================================================
    const raceState = new Map(), runs = new Map();
    const picks = new Map();    // the lane and amount someone has picked on each card, before they bet
    const racesWindow = { it: null, data: null };
    function keepRace(race) {
        const known = raceState.get(race.id);
        // Broadcasts don't say what you bet, so hold on to what we knew.
        const kept = { ...race, bet: race.bet !== undefined ? race.bet : known?.bet || null, at: Date.now() };
        raceState.set(race.id, kept);
        return kept;
    }
    const laneOf = (race, name) => race.lanes.findIndex(lane => lane.username && lane.username.toLowerCase() === name);
    async function raceAct(id, action, body) {
        const result = await post(`/api/races/${id}/${action}`, body);
        keepRace(result.race);
        syncRace(id);
        return result;
    }
    function syncRace(id) {
        tools.keepAtBottom(() => document.querySelectorAll(`.race-card[data-race-id="${id}"]`).forEach(paintCard));
    }
    async function fillCard(card) {
        const id = card.dataset.raceId;
        if (!raceState.has(id)) {
            raceState.set(id, { status: 'loading' });
            try { keepRace((await tools.request(`/api/races/${id}`)).race); } catch { raceState.set(id, { status: 'gone' }); }
            syncRace(id);
        }
        paintCard(card);
    }
    function laneButton(race, lane, n, me) {
        const open = race.status === 'open' && !race.bet, pick = picks.get(race.id);
        const row = el(open ? 'button' : 'div', `derby-lane${lane.username && lane.username.toLowerCase() === me ? ' mine' : ''}`), words = el('span');
        if (open) { row.type = 'button'; row.setAttribute('aria-pressed', String(pick?.lane === n)); row.addEventListener('click', () => { picks.set(race.id, { amount: 100, ...pick, lane: pick?.lane === n ? null : n }); syncRace(race.id); }); }
        words.append(el('b', '', lane.username || lane.name), el('small', '', lane.username ? lane.name : 'House ball'));
        row.append(orb(lane), words);
        if (race.bet?.lane === n) row.append(el('em', '', `You: ${money(race.bet.amount)}`));
        else if (race.backing[n]) row.append(el('em', '', money(race.backing[n])));
        return row;
    }
    function paintCard(card) {
        const race = raceState.get(card.dataset.raceId);
        clearInterval(card.clock);
        card.replaceChildren();
        card.hidden = !race || race.status === 'gone';
        if (card.hidden) return;
        if (race.status === 'loading') { card.append(el('p', 'back-note', 'Loading the race…')); return; }
        const me = tools.me(), mine = laneOf(race, me), open = race.status === 'open', pick = picks.get(race.id);
        const head = el('div', 'race-top'), clock = el('span', 'race-clock');
        head.append(el('strong', '', '🏁 Ball race'), clock);
        card.append(head);
        if (race.status === 'over') {
            clock.textContent = 'Finished';
            if (!race.order?.length) { card.append(el('p', 'back-note', 'This race was called off. Everyone got their bets back.')); return; }
            const podium = el('div', 'race-podium');
            race.order.slice(0, 3).forEach((n, place) => {
                const row = el('div', `derby-lane${n === mine ? ' mine' : ''}`), lane = race.lanes[n], words = el('span');
                words.append(el('b', '', `${['🥇', '🥈', '🥉'][place]} ${lane.username || lane.name}`), el('small', '', lane.username ? lane.name : 'House ball'));
                row.append(orb(lane), words);
                if (lane.username) row.append(el('em', '', `+${money(race.prizes[place])}`));
                podium.append(row);
            });
            const foot = el('div', 'race-foot');
            foot.append(el('span', '', race.bet ? (race.bet.lane === race.order[0] ? `Your bet paid ${money(race.bet.amount * race.pays)}.` : `Your ${money(race.bet.amount)} bet didn’t come in.`) : 'The top three get paid.'), button('Watch the replay', () => watchRace(race.id), 'small'));
            card.append(podium, foot);
            return;
        }
        const lanes = el('div', 'derby-lanes');
        lanes.append(...race.lanes.map((lane, n) => laneButton(race, lane, n, me)));
        card.append(lanes);
        const foot = el('div', 'race-foot');
        if (!open) {
            clock.textContent = 'Running now';
            foot.append(el('span', '', 'They’re off!'), button('Watch live', () => watchRace(race.id), 'small main'));
            card.append(foot);
            return;
        }
        const ends = race.at + race.startsIn;
        const tick = () => { const left = Math.max(0, Math.ceil((ends - Date.now()) / 1000)); clock.textContent = left ? `Starts in ${left}s` : 'On your marks…'; clock.classList.toggle('soon', left <= 10); if (!card.isConnected && card.seen) clearInterval(card.clock); card.seen = card.isConnected; };
        tick();
        card.clock = setInterval(tick, 500);
        if (!race.bet && pick && pick.lane !== null && pick.lane !== undefined) {
            const amounts = el('div', 'race-amounts');
            for (const amount of [50, 100, 250, 500, 1000, race.max]) {
                const chip = el('button', '', money(amount));
                chip.type = 'button';
                chip.setAttribute('aria-pressed', String(pick.amount === amount));
                chip.addEventListener('click', () => { picks.set(race.id, { ...pick, amount }); syncRace(race.id); });
                amounts.append(chip);
            }
            const lane = race.lanes[pick.lane];
            card.append(amounts);
            foot.append(el('span', '', `Pays ${money(pick.amount * race.pays)} if ${lane.username || lane.name} wins.`), button(`Bet ${money(pick.amount)}`, async () => { await raceAct(race.id, 'bet', { lane: pick.lane, amount: pick.amount }); picks.delete(race.id); syncRace(race.id); tools.showToast('🎟️ Bet placed. Good luck!'); }, 'small main'));
        } else {
            foot.append(el('span', '', race.bet ? 'Your bet is in.' : `Tap a ball to bet on it. A win pays ${race.pays} times your bet.`));
            if (mine < 0) foot.append(button('Race my ball', () => raceAct(race.id, 'join'), 'small main'));
        }
        card.append(foot);
    }
    async function openRaces() {
        racesWindow.it ||= dialog('races-dialog', 'Ball races', 'Eight balls, one track. Every ball has the same chance, whoever it belongs to.', 'back-dialog');
        show(racesWindow.it);
        if (!racesWindow.data) racesWindow.it.body.replaceChildren(el('p', 'back-note', 'Sweeping the track…'));
        try { await loadRaces(); } catch (error) { racesWindow.it.body.replaceChildren(el('p', 'back-note', error.message)); }
    }
    async function loadRaces() {
        racesWindow.data = await tools.request('/api/races');
        racesWindow.data.races.forEach(keepRace);
        paintRaces();
    }
    async function startRace() {
        const channel = tools.channel();
        if (!channel) { tools.showToast('Open a channel first, so people can see the race.'); return; }
        const { race } = await post('/api/races', { channel });
        keepRace(race);
        syncRace(race.id);
        racesWindow.it?.box.close();
        tools.showToast('🏁 Race opened. People can join and bet from chat.');
    }
    function paintRaces() {
        const { data, it } = racesWindow, channel = tools.channel(), parts = [];
        const hero = el('div', 'crate-row'), words = el('div');
        hero.style.cssText = 'border-color:var(--accent-line);background:var(--accent-soft)';
        words.append(el('strong', '', channel ? `Open a race in #${tools.channelName()}` : 'Open a race'), el('p', 'back-note', `You get lane one with your own ball. Anyone can join or bet for ${data.seconds} seconds, then it starts.`));
        hero.append(words, button('Start a race', startRace, 'main'));
        parts.push(hero);
        const going = data.races.filter(race => race.status !== 'over'), done = data.races.filter(race => race.status === 'over' && race.order?.length);
        const list = (title, races, label) => {
            if (!races.length) return;
            const box = el('section'), rows = el('ul', 'race-table');
            for (const race of races) {
                const row = el('li'), first = race.order ? race.lanes[race.order[0]] : race.lanes[0];
                row.append(orb(first), el('b', '', race.order ? `${first.username || first.name} won` : `${race.by}’s race in #${race.channel}`), race.status === 'open' ? el('span', '', 'Taking bets in chat') : button(label, () => watchRace(race.id), 'small'));
                rows.append(row);
            }
            const heading = el('h3', '', title);
            heading.style.marginBottom = '8px';
            box.append(heading, rows);
            parts.push(box);
        };
        list('On now', going, 'Watch live');
        list('Just finished', done, 'Watch');
        const rules = el('section');
        rules.append(el('h3', '', 'What you can win'), el('p', 'back-note', `First place gets ${money(data.prizes[0])}, second ${money(data.prizes[1])} and third ${money(data.prizes[2])}. You can win prizes in 10 races a day, and you have ${data.paidLeft} left today. A winning bet pays ${data.pays} times what you put in.`));
        parts.push(rules);
        if (data.top.length) {
            const board = el('section'), rows = el('ol', 'race-table'), heading = el('h3', '', 'Most wins');
            heading.style.marginBottom = '8px';
            data.top.forEach((entry, n) => { const row = el('li'); row.append(el('span', '', `${n + 1}`), el('b', '', entry.username), el('span', '', plural(entry.wins, 'win'))); rows.append(row); });
            board.append(heading, rows);
            parts.push(board);
        }
        it.body.replaceChildren(...parts);
    }

    // ---- Watching a race --------------------------------------------------------------------------
    const viewer = { it: null, id: null, token: 0 };
    async function watchRace(id) {
        const race = raceState.get(id);
        if (!race || ['gone', 'loading', 'open'].includes(race.status)) return;
        if (!runs.has(id)) { runs.set(id, await tools.request(`/api/races/${id}/run`)); if (runs.size > 4) runs.delete(runs.keys().next().value); }
        const run = runs.get(id);
        if (!viewer.it) {
            viewer.it = dialog('raceview-dialog', 'Ball race', '', 'raceview');
            viewer.it.body.className = 'raceview-body';
            viewer.it.box.addEventListener('close', () => { viewer.token++; viewer.id = null; viewer.it.body.replaceChildren(); });
        }
        viewer.id = id;
        show(viewer.it);
        play(race, run, race.status === 'running' ? Date.now() - race.at + race.started : null);
    }
    // since: milliseconds into a live race (negative during the countdown), or null to play it from the top.
    function play(race, run, since) {
        const token = ++viewer.token, { track, frames, fps } = run, { body, note } = viewer.it, me = tools.me();
        const stage = el('div', 'raceview-stage'), canvas = document.createElement('canvas'), big = el('div', 'raceview-big'), side = el('div', 'raceview-side'), list = el('ol', 'raceview-list');
        stage.append(canvas, big);
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', 'The race track');
        const mine = laneOf(race, me), watched = mine >= 0 ? mine : race.bet?.lane ?? -1;
        let follow = watched >= 0 ? 'mine' : 'lead';
        const rows = race.lanes.map((lane, n) => {
            const row = el('li', n === mine ? 'mine' : n === race.bet?.lane ? 'bet' : '');
            row.append(el('i'), orb(lane), el('b', '', lane.username || lane.name), el('time'));
            list.append(row);
            return row;
        });
        side.append(list);
        if (watched >= 0) {
            const toggle = el('button', 'back-btn small', 'Follow the leader');
            toggle.type = 'button';
            toggle.addEventListener('click', () => { follow = follow === 'mine' ? 'lead' : 'mine'; toggle.textContent = follow === 'mine' ? 'Follow the leader' : mine >= 0 ? 'Follow my ball' : 'Follow my bet'; });
            side.append(toggle);
        }
        const again = button('Watch again', () => play(raceState.get(race.id) || race, run, null), 'small');
        again.hidden = true;
        side.append(again);
        body.replaceChildren(stage, side);
        note.textContent = since === null ? 'Replay' : 'Live';
        const startAt = performance.now() - (since === null ? -2400 : since);
        const rolled = race.lanes.map(() => 0), lastX = race.lanes.map(() => null), hits = track.bumps.map(() => 0);
        let cam = null, shownOrder = '', over = false, height = 0, width = 0;
        // Kept as one path each, so a long track costs next to nothing to draw.
        const near = (y, reach, top, bottom) => y + reach > top && y - reach < bottom;
        const confetti = Array.from({ length: 90 }, (_, n) => ({ x: noise(n), y: noise(n + 50) * 0.5, color: `hsl(${noise(n + 9) * 360} 90% 65%)`, n }));
        loop(canvas, now => {
            if (token !== viewer.token) return false;
            if (!height || canvas.clientHeight !== height || canvas.clientWidth !== width) { height = canvas.clientHeight; width = canvas.clientWidth; }
            if (!height) return;
            const ctx = fit(canvas, width, height), simple = lite();
            const t = (now - startAt) / 1000, at = clamp(t * fps, 0, frames.length - 1), a = frames[Math.floor(at)], b = frames[Math.min(frames.length - 1, Math.floor(at) + 1)], mix = at - Math.floor(at);
            const balls = race.lanes.map((lane, n) => ({ n, lane, x: a[n * 2] + (b[n * 2] - a[n * 2]) * mix, y: a[n * 2 + 1] + (b[n * 2 + 1] - a[n * 2 + 1]) * mix }));
            const done = n => run.times[n] !== null && t >= run.times[n];
            const order = [...balls].sort((p, q) => (done(q.n) - done(p.n)) || (done(p.n) ? run.times[p.n] - run.times[q.n] : q.y - p.y));
            const zoom = width / track.width > 1.15 ? Math.min(width / track.width, height / 560) : width / track.width, left = (width - track.width * zoom) / 2, view = height / zoom;
            const star = follow === 'mine' ? balls[watched] : order.find(ball => !done(ball.n)) || order[0];
            // Before the start, the camera runs up the track from the finish line.
            const goal = clamp(star.y - view * 0.42, 0, Math.max(0, track.length - view));
            if (t < 0) cam = (track.length - view) * ease(-t / 2.4) ** 1.5; else cam = cam === null || Math.abs(goal - cam) > view * 1.5 ? goal : cam + (goal - cam) * 0.12;
            const top = cam, bottom = cam + view;
            const first = race.lanes[run.order[0]], past = t - run.times[run.order[0]], shout = t < 0 ? String(Math.ceil(-t)) : t < 0.7 ? 'GO!' : past > 0 && past < 2.6 ? `${first.username || first.name} wins!` : '';
            if (big.textContent !== shout) { big.textContent = shout; big.classList.toggle('name', past > 0); }

            const sky = ctx.createLinearGradient(0, 0, 0, height), deep = clamp(cam / track.length);
            sky.addColorStop(0, `hsl(${232 + deep * 70} 48% ${11 - deep * 2}%)`); sky.addColorStop(1, `hsl(${250 + deep * 70} 52% ${7 + deep * 4}%)`);
            ctx.fillStyle = sky; ctx.fillRect(0, 0, width, height);
            ctx.save();
            ctx.translate(left, 0); ctx.scale(zoom, zoom); ctx.translate(0, -cam);
            ctx.fillStyle = 'rgba(255,255,255,.028)'; ctx.fillRect(0, top, track.width, view);
            ctx.strokeStyle = 'rgba(255,255,255,.045)'; ctx.lineWidth = 1; ctx.beginPath();
            for (let y = Math.floor(top / 50) * 50; y < bottom; y += 50) { ctx.moveTo(0, y); ctx.lineTo(track.width, y); }
            ctx.stroke();
            ctx.lineCap = 'round';
            const bars = (color, wide, paint) => { ctx.strokeStyle = color; ctx.lineWidth = wide; ctx.beginPath(); paint(); ctx.stroke(); };
            const rails = () => { for (const [x1, y1, x2, y2] of track.rails) if (near((y1 + y2) / 2, 200, top, bottom)) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); } };
            bars('#26305f', 11, rails); bars('#7f95ff', 7, rails); bars('rgba(255,255,255,.55)', 1.6, () => { ctx.save(); ctx.translate(0, -1.6); rails(); ctx.restore(); });
            const slides = () => { for (const s of track.slides) if (near(s.y, 20, top, bottom)) { const x = s.x + Math.sin(s.turn + s.speed * Math.max(0, t)) * s.swing; ctx.moveTo(x - s.half, s.y); ctx.lineTo(x + s.half, s.y); } };
            bars('#0f4a45', 11, slides); bars('#35d0b4', 7, slides);
            const spins = () => { for (const s of track.spins) if (near(s.y, 80, top, bottom)) for (let arm = 0; arm < s.arms; arm++) { const turn = s.turn + s.speed * Math.max(0, t) + arm * Math.PI / 2, dx = Math.cos(turn) * s.reach, dy = Math.sin(turn) * s.reach; ctx.moveTo(s.x - dx, s.y - dy); ctx.lineTo(s.x + dx, s.y + dy); } };
            bars('#5b2a10', 11, spins); bars('#ff9a4a', 7, spins);
            ctx.fillStyle = '#ffe0c2'; for (const s of track.spins) if (near(s.y, 10, top, bottom)) { ctx.beginPath(); ctx.arc(s.x, s.y, 4.5, 0, TAU); ctx.fill(); }
            ctx.fillStyle = '#aab4d8'; ctx.beginPath(); for (const [x, y, r] of track.pegs) if (near(y, r, top, bottom)) { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, TAU); } ctx.fill();
            track.bumps.forEach(([x, y, r], n) => {
                if (!near(y, r + 20, top, bottom)) return;
                if (balls.some(ball => Math.hypot(ball.x - x, ball.y - y) < r + track.r + 5)) hits[n] = now;
                const hit = clamp(1 - (now - hits[n]) / 260), size = r * (1 + 0.12 * hit);
                ctx.fillStyle = `rgba(255,70,140,${0.22 + 0.5 * hit})`; ctx.beginPath(); ctx.arc(x, y, size + 6 + 6 * hit, 0, TAU); ctx.fill();
                ctx.fillStyle = hit > 0.1 ? '#ff8fbd' : '#e8437f'; ctx.beginPath(); ctx.arc(x, y, size, 0, TAU); ctx.fill();
                ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(x, y, size * 0.42, 0, TAU); ctx.fill();
            });
            if (near(track.finish, 30, top, bottom)) for (let row = 0; row < 2; row++) for (let n = 0; n < 20; n++) { ctx.fillStyle = (n + row) % 2 ? '#10121c' : '#fff'; ctx.fillRect(n * 20, track.finish - 6 + row * 11, 20, 11); }
            if (top < 140) { const open = clamp(t * 4); ctx.strokeStyle = '#ffd05c'; ctx.lineWidth = 7; ctx.beginPath(); ctx.moveTo(0, 112); ctx.lineTo(200 * (1 - open), 112); ctx.moveTo(400, 112); ctx.lineTo(400 - 200 * (1 - open), 112); if (open < 1) ctx.stroke(); }
            for (const ball of balls) {
                if (lastX[ball.n] !== null) rolled[ball.n] += (ball.x - lastX[ball.n]) / track.r;
                lastX[ball.n] = ball.x;
                if (!near(ball.y, 30, top, bottom)) continue;
                const ours = ball.n === watched;
                if (ours) { ctx.strokeStyle = mine >= 0 ? '#a99cff' : '#ffd05c'; ctx.lineWidth = 2.4; ctx.beginPath(); ctx.arc(ball.x, ball.y, track.r + 4, 0, TAU); ctx.stroke(); }
                drawBall(ctx, ball.lane, ball.x, ball.y, track.r, rolled[ball.n]);
                if (zoom > 0.9 && (ours || ball.n === order[0].n)) { ctx.font = '700 9.5px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.lineWidth = 3; const name = (ball.lane.username || ball.lane.name).slice(0, 16); ctx.strokeText(name, ball.x, ball.y - 19); ctx.fillText(name, ball.x, ball.y - 19); }
            }
            ctx.restore();
            // Where everyone is on the whole track.
            const mapX = width - 12, mapTop = 20, mapTall = height - 40;
            ctx.strokeStyle = 'rgba(255,255,255,.2)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(mapX, mapTop); ctx.lineTo(mapX, mapTop + mapTall); ctx.stroke();
            for (const ball of [...order].reverse()) { ctx.fillStyle = ball.lane.color; ctx.strokeStyle = ball.n === watched ? '#fff' : 'rgba(0,0,0,.6)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(mapX, mapTop + mapTall * clamp(ball.y / track.finish), ball.n === watched ? 6 : 4.5, 0, TAU); ctx.fill(); ctx.stroke(); }

            const text = order.map(ball => ball.n).join() + order.filter(ball => done(ball.n)).length;
            if (text !== shownOrder) {
                shownOrder = text;
                order.forEach((ball, place) => { const row = rows[ball.n]; row.style.order = place; row.firstChild.textContent = place + 1; row.lastChild.textContent = done(ball.n) ? `${run.times[ball.n].toFixed(2)}s` : ''; });
            }
            const won = run.times[run.order[0]];
            if (t > won && !simple && !still()) { const since2 = t - won; if (since2 < 4) for (const bit of confetti) { ctx.fillStyle = bit.color; ctx.globalAlpha = clamp(4 - since2); ctx.fillRect(bit.x * width + Math.sin(since2 * 3 + bit.n) * 14, (bit.y - 0.5) * height + since2 * height * 0.42, 6, 9 * Math.abs(Math.cos(since2 * 5 + bit.n))); } ctx.globalAlpha = 1; }
            if (t > won && !over) { over = true; note.textContent = `${first.username || first.name} wins!`; again.hidden = false; }
            if (t > frames.length / fps + 3) return false;
        });
    }
    function raceLive(race) {
        const before = raceState.get(race.id), kept = keepRace(race);
        syncRace(race.id);
        if (racesWindow.it?.box.open) loadRaces().catch(() => {});
        // Anyone with something riding on it gets taken to the track, unless they're busy with something else.
        const involved = kept.bet || laneOf(kept, tools.me()) >= 0;
        if (race.status === 'running' && before?.status === 'open' && involved && !document.querySelector('dialog[open]') && !document.hidden) watchRace(race.id).catch(() => {});
    }
    function raceResult(data) {
        const total = data.won + data.prize;
        if (total) tools.showToast(data.won ? `🏁 Your bet came in! +${money(total)}` : `🏁 Your ball placed! +${money(total)}`);
        else if (data.bet) tools.showToast(`🏁 No luck this time. You lost ${money(data.bet)}.`);
    }

    // ============================================================================
    // Ball trips
    // ============================================================================
    const trips = { it: null, data: null, ball: null, result: null, at: 0 };
    const clockText = ms => { const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`; };
    async function openTrips() {
        trips.it ||= dialog('trips-dialog', 'Ball trips', 'Send a ball out for a few hours and see what it brings home.', 'back-dialog');
        show(trips.it);
        trips.result = null;
        if (!trips.data) trips.it.body.replaceChildren(el('p', 'back-note', 'Checking the timetable…'));
        try { takeTrips(await tools.request('/api/trips')); } catch (error) { trips.it.body.replaceChildren(el('p', 'back-note', error.message)); }
    }
    function takeTrips(data) {
        trips.data = data;
        trips.at = Date.now();
        tools.changed({ trip: data.trip ? data.trip.backIn : null });
        if (trips.it?.box.open) paintTrips();
    }
    function scene(ctx, place, ball, now, home) {
        const W = 680, H = 250, [high, low] = place.sky, paint = ctx.createLinearGradient(0, 0, 0, H);
        paint.addColorStop(0, high); paint.addColorStop(1, low);
        ctx.fillStyle = paint; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = 'rgba(0,0,0,.22)'; ctx.fillRect(0, 0, W, H);
        for (let n = 0; n < 40; n++) { ctx.fillStyle = `rgba(255,255,255,${0.12 + 0.4 * noise(n + 2)})`; ctx.fillRect(noise(n) * W, noise(n + 80) * 120, 1.6, 1.6); }
        const go = home ? 0 : now / 1000;
        const hills = (speed, base, tall, color, seed) => {
            ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, H);
            for (let x = 0; x <= W + 12; x += 12) { const at = x + go * speed; ctx.lineTo(x, base - Math.abs(Math.sin(at / 97 + seed) * 0.6 + Math.sin(at / 41 + seed * 2) * 0.25 + Math.sin(at / 211) * 0.5) * tall); }
            ctx.lineTo(W + 12, H); ctx.fill();
        };
        hills(14, 200, 74, 'rgba(0,0,0,.24)', 1); hills(32, 214, 48, 'rgba(0,0,0,.34)', 4);
        ctx.fillStyle = 'rgba(8,9,16,.92)'; ctx.fillRect(0, 212, W, 38);
        ctx.strokeStyle = 'rgba(255,255,255,.28)'; ctx.lineWidth = 2; ctx.setLineDash([18, 16]); ctx.lineDashOffset = go * 90; ctx.beginPath(); ctx.moveTo(0, 233); ctx.lineTo(W, 233); ctx.stroke(); ctx.setLineDash([]);
        const hop = home ? 0 : Math.abs(Math.sin(go * 3.1)) * 7;
        drawBall(ctx, ball, home ? 470 : 380 + Math.sin(go * 0.6) * 40, 190 - hop, 24, go * 90 / 24);
        ctx.font = '46px system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        ctx.globalAlpha = 0.95; ctx.fillText(place.icon, 606, 212); ctx.globalAlpha = 1;
    }
    function shelfRow(items) {
        const shelf = el('div', 'shelf');
        for (const item of items) {
            const slot = el('span', `shelf-item ${item.rarity}${item.count ? '' : ' none'}`, item.count ? item.icon : '?');
            slot.title = item.count ? `${item.name}${item.count > 1 ? ` (${item.count})` : ''}` : `Not found yet (${item.rarity})`;
            slot.setAttribute('role', 'img');
            slot.setAttribute('aria-label', slot.title);
            if (item.count > 1) slot.append(el('sub', '', `×${item.count}`));
            shelf.append(slot);
        }
        return shelf;
    }
    function paintTrips() {
        const { data, it, result } = trips, parts = [], top = it.body.scrollTop;
        if (result) { it.body.replaceChildren(homecoming(result)); it.body.scrollTop = 0; return; }
        if (data.trip) {
            const { trip } = data, place = data.places.find(item => item.id === trip.place), box = el('div', 'trip-now'), canvas = document.createElement('canvas'), info = el('div', 'trip-info'), words = el('div'), time = el('time');
            const home = trip.ready;
            loop(canvas, now => scene(fit(canvas, 680, 250), place, trip.ball, still() ? 0 : now, home), 30);
            words.append(el('strong', '', home ? `${trip.ball.name} is back from ${place.name}` : `${trip.ball.name} is off to ${place.name}`), time);
            info.append(words, home
                ? button('Welcome it home', async () => { const answer = await post('/api/trips/welcome'); trips.result = answer.result; takeTrips(answer); }, 'main')
                : button('Call it back', async () => { if (confirm('It will come home with nothing. Call it back?')) takeTrips(await post('/api/trips/recall')); }, 'small'));
            box.append(canvas, info);
            if (!home) {
                const paint = () => {
                    if (!time.isConnected && time.seen) { clearInterval(timer); return; }
                    time.seen = time.isConnected;
                    const left = trip.backIn - (Date.now() - trips.at);
                    time.textContent = `Back in ${clockText(left)}`;
                    if (left <= 0) { clearInterval(timer); tools.request('/api/trips').then(takeTrips).catch(() => {}); }
                };
                const timer = setInterval(paint, 1000);
                paint();
            }
            parts.push(box);
        } else {
            const pick = el('label', 'trip-ball', 'Who’s going?'), select = document.createElement('select');
            const chosen = trips.ball && data.balls.some(ball => ball.id === trips.ball) ? trips.ball : data.ball;
            select.append(...data.balls.map(ball => new Option(`${ball.icon} ${ball.name}`, ball.id)));
            select.value = chosen;
            select.addEventListener('change', () => { trips.ball = select.value; });
            pick.append(select);
            parts.push(pick);
        }
        const places = el('div', 'places');
        for (const place of data.places) {
            const card = el('section', 'place'), sky = el('div', 'place-sky'), body = el('div', 'place-body'), facts = el('div', 'place-facts');
            sky.style.background = `linear-gradient(160deg, ${place.sky[0]}, ${place.sky[1]})`;
            sky.append(el('strong', '', place.name), el('span', '', place.icon));
            facts.append(el('span', '', plural(place.hours, 'hour')), el('span', '', `${money(place.eddies[0])} to ${money(place.eddies[1]).replace('€\u2060$', '')}`), el('span', '', place.find === 100 ? 'Always a souvenir' : `${place.find}% souvenir`));
            body.append(el('p', 'back-note', place.blurb), facts, shelfRow(place.items));
            if (!data.trip) body.append(button('Send it', async () => { takeTrips(await post('/api/trips/send', { place: place.id, ball: trips.ball || data.ball })); it.body.scrollTo({ top: 0, behavior: still() ? 'auto' : 'smooth' }); }, 'small'));
            card.append(sky, body);
            places.append(card);
        }
        const head = el('div', 'back-head');
        head.append(el('h3', '', data.trip ? 'Places' : 'Where to?'), el('span', 'back-note', `${data.found} of ${data.total} souvenirs found`));
        head.style.marginBottom = '-6px';
        parts.push(head, places, el('p', 'back-note', `All six from one place pays ${money(data.setBonus)}. Find all ${data.total} and your ball gets a space helmet that can’t be bought. Your ball can still fight while it’s away.`));
        it.body.replaceChildren(...parts);
        it.body.scrollTop = top;
    }
    function homecoming(result) {
        const box = el('div', 'homecoming'), banner = el('div', 'trip-now'), canvas = document.createElement('canvas'), info = el('div', 'trip-info'), words = el('div');
        loop(canvas, now => scene(fit(canvas, 680, 250), result, result.ball, now, true), 10);
        words.append(el('strong', '', `${result.ball.name} is home from ${result.name}`));
        info.append(words);
        banner.append(canvas, info);
        const story = el('ol'), haul = el('div', 'haul');
        result.story.forEach((line, n) => { const row = el('li', '', line); row.style.animationDelay = `${0.2 + n * 0.55}s`; story.append(row); });
        const prize = (icon, name, text, className = '') => { const row = el('div', className), copy = el('div'); copy.append(el('strong', '', name), el('small', '', text)); row.append(el('span', '', icon), copy); row.style.animationDelay = `${2 + haul.childElementCount * 0.3}s`; haul.append(row); };
        prize('💰', `+${money(result.eddies)}`, 'Earned on the way');
        if (result.item) prize(result.item.icon, result.item.name, result.item.isNew ? `New souvenir${result.item.rarity === 'common' ? '' : `, ${result.item.rarity}`}` : `You have ${result.item.count} now`, result.item.rarity);
        else prize('🕳️', 'No souvenir', 'It swears it looked everywhere');
        if (result.set) prize('🎉', `+${money(result.set.bonus)}`, `You found everything from ${result.set.name}`, 'legendary');
        if (result.helmet) prize('🧑‍🚀', 'Space helmet', 'Every souvenir there is. Wear it in the Arena’s Style tab.', 'legendary');
        box.append(banner, story, haul, button('Plan the next trip', () => { trips.result = null; paintTrips(); }, 'main'));
        return box;
    }

    // ============================================================================
    window.OrbitBack = {
        start(given) { if (!tools) document.head.append(style); tools = given; },
        openBack, openCrate, openRaces, openTrips, fillCard, raceLive, raceResult,
        backLive(data) {
            if (data.kind === 'grid' && back.data?.active && back.window?.box.open) { Object.assign(back.data.grid, { watts: data.watts }); loadBack().then(paintBack).catch(() => {}); }
            else if (back.window?.box.open) loadBack().then(paintBack).catch(() => {});
        },
        tripLive() { if (trips.it?.box.open) tools.request('/api/trips').then(takeTrips).catch(() => {}); },
        // Signed out: nothing of the last person's stays behind.
        reset() {
            viewer.token++;
            for (const item of [back.window, racesWindow.it, viewer.it, trips.it]) if (item?.box.open) item.box.close();
            document.getElementById('breaker-dialog')?.close();
            back.data = racesWindow.data = trips.data = trips.result = trips.ball = null;
            raceState.clear(); runs.clear(); picks.clear();
        }
    };
})();
