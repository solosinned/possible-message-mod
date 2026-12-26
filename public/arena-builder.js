'use strict';
// The arena builder: drawing a map, trying it out, and everyone's arenas to fight on and vote for.
// Only downloaded when someone opens the Build tab. The server checks every map itself (orbit-maps.js),
// so the rules in here are just for quick feedback while you draw.
(() => {
    const GRID = 12, SIZE = 360, CELL = SIZE / GRID;
    const DRAFT_KEY = 'orbit-arena-draft';
    const START_ROWS = [3, 8], START_COLUMNS = [2, 3, 8, 9], PORTAL_GAP = 4;
    const TOOLS = [
        ['wall', 'Wall', 'Drag to draw walls. Tap one to take it out.'],
        ['lava', 'Lava', 'Drag to pour lava. Tap some to take it out.'],
        ['bumper', 'Bumper', 'Tap to place a bumper. It flings anything that hits it.'],
        ['portal', 'Portal', 'Tap to place a portal. Balls go in one end and come out of the other.'],
        ['erase', 'Eraser', 'Drag over anything to remove it.']
    ];
    // Something to start from, so nobody has to face an empty floor.
    const rows = (...lines) => lines.join('');
    const STARTERS = [
        { name: 'Crossroads', cells: rows('............', '.....##.....', '.....##.....', '............', '............', '.....##.....', '.....##.....', '............', '............', '.....##.....', '.....##.....', '............'), bumpers: [], portals: [] },
        { name: 'Volcano', cells: rows('............', '.##......##.', '.#........#.', '............', '.....~~.....', '....~~~~....', '....~~~~....', '.....~~.....', '............', '.#........#.', '.##......##.', '............'), bumpers: [[6, 2], [6, 10]], portals: [] },
        { name: 'Pinball', cells: rows('............', '............', '.....##.....', '............', '............', '............', '............', '............', '............', '.....##.....', '............', '............'), bumpers: [[6, 6], [5, 1], [7, 1], [5, 11], [7, 11]], portals: [] },
        { name: 'Two rooms', cells: rows('.....##.....', '.....##.....', '.....##.....', '.....##.....', '............', '............', '............', '.....##.....', '.....##.....', '.....##.....', '.....##.....', '.....##.....'), bumpers: [], portals: [[1, 1, 11, 11], [11, 1, 1, 11]] }
    ];

    const style = document.createElement('style');
    style.textContent = `
        .build { display: grid; gap: 14px; margin-top: 12px; }
        .build h3 { margin: 6px 0 0; }
        .build-editor { display: grid; grid-template-columns: minmax(0, 400px) minmax(200px, 1fr); gap: 16px; align-items: start; }
        .build-board { display: grid; gap: 8px; }
        .build-board canvas { display: block; width: 100%; aspect-ratio: 1; border-radius: 14px; background: #0b0d14; cursor: crosshair; touch-action: none; }
        .build-board canvas:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
        .build-hint { min-height: 40px; margin: 0; color: var(--muted); font-size: 13px; }
        .build-hint.bad { color: #ff6b6b; font-weight: 600; }
        .build-side { display: grid; gap: 12px; min-width: 0; }
        .build-tools { display: grid; gap: 6px; }
        .build-tools button { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 5px 12px 5px 6px; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: var(--fg); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
        .build-tools button:hover { border-color: var(--line-strong); }
        .build-tools button[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); font-weight: 700; }
        .build-tools canvas { flex: none; width: 32px; height: 32px; border-radius: 6px; background: #12151f; }
        .build-tools small { margin-left: auto; color: var(--muted); font-size: 12px; font-weight: 400; font-variant-numeric: tabular-nums; }
        .build-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .build-row > button { min-height: 38px; }
        .build-row label { display: flex; align-items: center; gap: 8px; font-size: 14px; }
        .build-side > input { width: 100%; min-height: 40px; padding: 6px 10px; border: 1px solid var(--line-strong); border-radius: var(--r-sm); background: var(--sunken); color: var(--fg); font: inherit; }
        .build-starters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
        .build-starters button { display: grid; gap: 4px; min-width: 0; padding: 5px; border: 1px solid var(--line); border-radius: 12px; background: transparent; color: var(--fg); font: inherit; font-size: 12px; cursor: pointer; }
        .build-starters button:hover { border-color: var(--accent); }
        .build-starters canvas { width: 100%; height: auto; aspect-ratio: 1; }
        .build-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(178px, 1fr)); gap: 12px; }
        .build-card { display: grid; align-content: start; gap: 8px; min-width: 0; padding: 10px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
        .build-card.today { border-color: var(--accent); }
        .build-card > canvas { width: 100%; height: auto; aspect-ratio: 1; }
        .build-card strong { display: block; overflow-wrap: anywhere; }
        .build-card small { color: var(--muted); font-size: 12px; }
        .build-card .build-row { gap: 6px; }
        .build-card .build-row > button { flex: 1 1 auto; padding-inline: 8px; font-size: 13px; }
        .build-vote[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); font-weight: 700; }
        .build-new { place-content: center; justify-items: center; min-height: 170px; border-style: dashed; color: var(--fg); font: inherit; cursor: pointer; }
        .build-new:hover { border-color: var(--accent); }
        .build-new b { font-size: 30px; line-height: 1; }
        @media (max-width: 720px) {
            .build-editor { grid-template-columns: minmax(0, 1fr); }
            .build-tools { grid-template-columns: repeat(5, minmax(0, 1fr)); }
            .build-tools button { display: grid; justify-items: center; gap: 2px; padding: 6px 2px; font-size: 12px; }
            .build-tools small { margin: 0; font-size: 11px; }
            .build-grid { grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); }
        }`;
    document.head.append(style);

    let t = null; // what the page lends us: request, el, the drawing functions
    let data = null, draft = null, root = null, view = 'gallery', trouble = '';
    let tool = 'wall', mirror = true, past = [], hover = null, pending = null, board = null, parts = {};
    let limits = { walls: 36, lava: 20, bumpers: 6, portals: 2 };

    const copy = map => ({ id: map.id || null, name: map.name || '', cells: map.cells, bumpers: map.bumpers.map(spot => [...spot]), portals: map.portals.map(pair => [...pair]) });
    const blank = () => ({ id: null, name: '', cells: '.'.repeat(GRID * GRID), bumpers: [], portals: [] });
    const isEmpty = map => !/[#~]/.test(map.cells) && !map.bumpers.length && !map.portals.length;
    const count = mark => draft.cells.split(mark).length - 1;
    const inStart = (column, row) => row >= START_ROWS[0] && row <= START_ROWS[1] && START_COLUMNS.includes(column);
    const squares = (x, y) => [[x - 1, y - 1], [x, y - 1], [x - 1, y], [x, y]];
    const covers = (x, y, column, row) => (column === x || column === x - 1) && (row === y || row === y - 1);
    const near = (a, b) => Math.abs(a[0] - b[0]) < 2 && Math.abs(a[1] - b[1]) < 2;
    const uniq = spots => spots.filter((spot, index) => spots.findIndex(other => String(other) === String(spot)) === index);
    const layout = () => ({ cells: draft.cells, bumpers: draft.bumpers, portals: draft.portals });

    function keep() {
        try {
            if (draft && !isEmpty(draft)) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); else localStorage.removeItem(DRAFT_KEY);
        } catch { /* private window: the draft just won't survive a reload */ }
    }
    function kept() {
        try {
            const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
            return saved && typeof saved.cells === 'string' && saved.cells.length === GRID * GRID && Array.isArray(saved.bumpers) && Array.isArray(saved.portals) ? copy(saved) : null;
        } catch { return null; }
    }

    // ---- Drawing on the map -------------------------------------------------------------------

    function hint(text, bad = false) {
        if (!parts.hint) return;
        parts.hint.textContent = text;
        parts.hint.classList.toggle('bad', bad);
    }
    const toolHint = () => hint(pending ? 'Now tap where it comes out.' : TOOLS.find(([id]) => id === tool)[2]);
    const NO_START = 'Balls start there, so keep it clear.';

    const setCell = (column, row, mark) => { const at = row * GRID + column; draft.cells = draft.cells.slice(0, at) + mark + draft.cells.slice(at + 1); };
    // Whatever is in these squares makes way.
    function clearSquares(list) {
        for (const [column, row] of list) {
            setCell(column, row, '.');
            draft.bumpers = draft.bumpers.filter(([x, y]) => !covers(x, y, column, row));
            draft.portals = draft.portals.filter(([a, b, c, d]) => !covers(a, b, column, row) && !covers(c, d, column, row));
        }
    }
    function paintCell(column, row, mark) {
        if (column < 0 || row < 0 || column >= GRID || row >= GRID) return;
        const spots = mirror ? [[column, row], [GRID - 1 - column, row]] : [[column, row]];
        if (mark === '.') { clearSquares(spots); return; }
        const [most, what] = mark === '#' ? [limits.walls, 'walls'] : [limits.lava, 'lava'];
        for (const [x, y] of spots) {
            if (draft.cells[y * GRID + x] === mark) continue;
            if (inStart(x, y)) { hint(NO_START, true); continue; }
            if (count(mark) >= most) { hint(`That’s all the ${what} you get: ${most} squares.`, true); return; }
            clearSquares([[x, y]]);
            setCell(x, y, mark);
        }
    }
    function placeBumper(x, y) {
        const spots = uniq(mirror ? [[x, y], [GRID - x, y]] : [[x, y]]);
        if (draft.bumpers.some(spot => String(spot) === String(spots[0]))) {
            draft.bumpers = draft.bumpers.filter(spot => !spots.some(gone => String(gone) === String(spot)));
            return;
        }
        if (spots.some(spot => squares(...spot).some(([c, r]) => inStart(c, r)))) { hint(NO_START, true); return; }
        const others = draft.bumpers.filter(spot => !spots.some(fresh => near(fresh, spot)));
        if (others.length + spots.length > limits.bumpers) { hint(`${limits.bumpers} bumpers is the most.`, true); return; }
        for (const spot of spots) clearSquares(squares(...spot));
        draft.bumpers.push(...spots);
    }
    function placePortal(x, y) {
        const had = draft.portals.findIndex(([a, b, c, d]) => (a === x && b === y) || (c === x && d === y));
        if (had >= 0 && !pending) { draft.portals.splice(had, 1); return; }
        if (squares(x, y).some(([c, r]) => inStart(c, r))) { hint(NO_START, true); return; }
        if (!pending && draft.portals.length >= limits.portals) { hint(`${limits.portals} pairs of portals is the most. Tap one to take it out.`, true); return; }
        const from = pending || (mirror ? [GRID - x, y] : null);
        if (!from) { pending = [x, y]; hint('Now tap where it comes out.'); return; }
        if (Math.hypot(from[0] - x, from[1] - y) < PORTAL_GAP) { hint(pending ? 'Too close to the other end. Go a bit further.' : 'Too close to the middle. The two ends need some space between them.', true); return; }
        clearSquares([...squares(x, y), ...squares(...from)]);
        draft.portals.push(mirror && !pending && from[0] > x ? [x, y, ...from] : [...from, x, y]);
        pending = null;
    }
    // One tap or one step of a drag, at a point on the grid.
    function use(point, stroke) {
        const column = Math.floor(point.x), row = Math.floor(point.y);
        const corner = [point.x, point.y].map(n => Math.max(1, Math.min(GRID - 1, Math.round(n))));
        if (tool === 'erase') return paintCell(column, row, '.');
        if (tool === 'wall' || tool === 'lava') {
            const mark = tool === 'wall' ? '#' : '~';
            stroke.mark ??= draft.cells[row * GRID + column] === mark ? '.' : mark;
            return paintCell(column, row, stroke.mark);
        }
        if (stroke.used) return undefined;
        stroke.used = true;
        return tool === 'bumper' ? placeBumper(...corner) : placePortal(...corner);
    }
    function change(work) {
        const before = JSON.stringify(draft);
        toolHint();
        work();
        if (JSON.stringify(draft) !== before) { past.push(before); past = past.slice(-60); keep(); }
        refresh();
    }

    let stroke = null;
    const pointAt = event => { const box = board.getBoundingClientRect(); return { x: ((event.clientX - box.left) / box.width) * GRID, y: ((event.clientY - box.top) / box.height) * GRID }; };
    function down(event) {
        if (event.button) return;
        event.preventDefault();
        board.focus({ preventScroll: true });
        board.setPointerCapture(event.pointerId);
        stroke = { last: pointAt(event), before: JSON.stringify(draft) };
        toolHint();
        use(stroke.last, stroke);
        refresh();
    }
    function move(event) {
        const point = pointAt(event);
        hover = point;
        if (stroke) {
            // Fast drags skip squares, so walk the line between the two points.
            const steps = Math.max(1, Math.ceil(Math.hypot(point.x - stroke.last.x, point.y - stroke.last.y) * 2));
            for (let n = 1; n <= steps; n++) use({ x: stroke.last.x + (point.x - stroke.last.x) * (n / steps), y: stroke.last.y + (point.y - stroke.last.y) * (n / steps) }, stroke);
            stroke.last = point;
            refresh();
        } else paint();
    }
    function up() {
        if (!stroke) return;
        if (JSON.stringify(draft) !== stroke.before) { past.push(stroke.before); past = past.slice(-60); keep(); }
        stroke = null;
        refresh();
    }
    function keys(event) {
        const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (step) {
            event.preventDefault();
            hover ||= { x: 6.5, y: 6.5 };
            hover = { x: Math.max(0.5, Math.min(GRID - 0.5, Math.floor(hover.x) + 0.5 + step[0])), y: Math.max(0.5, Math.min(GRID - 0.5, Math.floor(hover.y) + 0.5 + step[1])) };
            paint();
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            hover ||= { x: 6.5, y: 6.5 };
            change(() => use(hover, {}));
        } else if (event.key.toLowerCase() === 'z' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); undo(); }
    }
    function undo() {
        if (pending) { pending = null; toolHint(); refresh(); return; }
        const last = past.pop();
        if (!last) return;
        const { name, id } = draft;
        draft = { ...JSON.parse(last), name, id };
        keep(); toolHint(); refresh();
    }

    function paint() {
        if (!board) return;
        const pixels = Math.round(board.clientWidth * Math.min(2, window.devicePixelRatio || 1)) || SIZE;
        if (board.width !== pixels) { board.width = pixels; board.height = pixels; }
        const ctx = board.getContext('2d');
        ctx.setTransform(pixels / SIZE, 0, 0, pixels / SIZE, 0, 0);
        t.paintArena(ctx, SIZE, { id: 'map', ...layout() });
        // Where the balls come in.
        for (const [column, color] of [[START_COLUMNS[0], '120,180,255'], [START_COLUMNS[2], '255,120,120']]) {
            const x = column * CELL, y = START_ROWS[0] * CELL, w = CELL * 2, h = (START_ROWS[1] - START_ROWS[0] + 1) * CELL;
            ctx.fillStyle = `rgba(${color},.07)`; ctx.fillRect(x, y, w, h);
            ctx.strokeStyle = `rgba(${color},.5)`; ctx.lineWidth = 1.5; ctx.setLineDash([6, 6]); ctx.strokeRect(x + 1, y + 1, w - 2, h - 2); ctx.setLineDash([]);
            ctx.fillStyle = `rgba(${color},.85)`; ctx.font = '700 12px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillText('START', x + w / 2, y + h / 2);
        }
        if (pending) {
            ctx.strokeStyle = `rgb(${t.portalColors[draft.portals.length % 2]})`; ctx.lineWidth = 2.5; ctx.setLineDash([5, 5]);
            ctx.beginPath(); ctx.arc(pending[0] * CELL, pending[1] * CELL, CELL * 0.72, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
        }
        if (!hover || hover.x < 0 || hover.y < 0 || hover.x >= GRID || hover.y >= GRID) return;
        // What a tap would do, and its twin on the other side.
        ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.5;
        if (tool === 'bumper' || tool === 'portal') {
            const x = Math.max(1, Math.min(GRID - 1, Math.round(hover.x))), y = Math.max(1, Math.min(GRID - 1, Math.round(hover.y)));
            for (const spot of uniq(mirror && !pending ? [[x, y], [GRID - x, y]] : [[x, y]])) { ctx.beginPath(); ctx.arc(spot[0] * CELL, spot[1] * CELL, CELL * 0.7, 0, Math.PI * 2); ctx.stroke(); }
        } else {
            const column = Math.floor(hover.x), row = Math.floor(hover.y);
            for (const spot of uniq(mirror ? [column, GRID - 1 - column] : [column])) ctx.strokeRect(spot * CELL + 1, row * CELL + 1, CELL - 2, CELL - 2);
        }
    }
    function refresh() {
        paint();
        const used = { wall: [count('#'), limits.walls], lava: [count('~'), limits.lava], bumper: [draft.bumpers.length, limits.bumpers], portal: [draft.portals.length, limits.portals] };
        for (const [id, button] of Object.entries(parts.tools || {})) {
            button.setAttribute('aria-pressed', String(id === tool));
            if (used[id]) button.querySelector('small').textContent = `${used[id][0]}/${used[id][1]}`;
        }
        const nothing = isEmpty(draft);
        if (parts.undo) parts.undo.disabled = !past.length && !pending;
        if (parts.clear) parts.clear.disabled = nothing;
        if (parts.test) parts.test.disabled = nothing;
        if (parts.save) parts.save.disabled = nothing;
    }

    // A tiny picture of each tool.
    function toolIcon(id) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext('2d');
        const cells = mark => Array.from({ length: GRID * GRID }, (_, n) => ([0, 1, GRID, GRID + 1].includes(n) ? mark : '.')).join('');
        ctx.scale(64 / 76, 64 / 76);
        ctx.translate(8, 8);
        if (id === 'wall') t.drawArenaMap(ctx, SIZE, { cells: cells('#') });
        else if (id === 'lava') t.drawArenaMap(ctx, SIZE, { cells: cells('~') });
        else if (id === 'bumper') t.drawBumper(ctx, 30, 30, 20);
        else if (id === 'portal') t.drawArenaMap(ctx, SIZE, { cells: '', portals: [[1, 1, 20, 20]] });
        else { ctx.strokeStyle = '#ff6b6b'; ctx.lineWidth = 7; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(14, 14); ctx.lineTo(46, 46); ctx.moveTo(46, 14); ctx.lineTo(14, 46); ctx.stroke(); }
        return canvas;
    }

    // ---- The two screens ----------------------------------------------------------------------

    function open(map) {
        draft = copy(map);
        past = []; pending = null; hover = null; stroke = null; view = 'editor';
        // A lopsided map stays lopsided until you say otherwise.
        mirror = isEmpty(draft) || lopsided(draft) === false;
        keep();
        render();
    }
    function lopsided(map) {
        const flat = Array.from({ length: GRID }, (_, r) => [...map.cells.slice(r * GRID, (r + 1) * GRID)].reverse().join('')).join('');
        const twin = map.bumpers.map(([x, y]) => String([GRID - x, y])).sort().join('|');
        return flat !== map.cells || twin !== map.bumpers.map(String).sort().join('|');
    }

    function editor() {
        const { el, plusButton, request, showToast } = t;
        const wrap = el('div', 'build');
        const main = el('div', 'build-editor'), left = el('div', 'build-board'), side = el('div', 'build-side');
        board = document.createElement('canvas');
        board.tabIndex = 0;
        board.setAttribute('role', 'application');
        board.setAttribute('aria-label', 'Your arena. Arrow keys move, Enter places.');
        board.addEventListener('pointerdown', down);
        board.addEventListener('pointermove', move);
        board.addEventListener('pointerup', up);
        board.addEventListener('pointercancel', up);
        board.addEventListener('pointerleave', () => { if (!stroke) { hover = null; paint(); } });
        board.addEventListener('keydown', keys);
        const tip = el('p', 'build-hint');
        tip.setAttribute('role', 'status');
        left.append(board, tip);
        parts = { hint: tip, tools: {} };

        const tools = el('div', 'build-tools');
        for (const [id, name] of TOOLS) {
            const button = el('button');
            button.type = 'button';
            button.append(toolIcon(id), el('span', '', name));
            if (id !== 'erase') button.append(el('small'));
            button.addEventListener('click', () => { tool = id; pending = null; toolHint(); refresh(); });
            parts.tools[id] = button;
            tools.append(button);
        }
        const twin = Object.assign(document.createElement('input'), { type: 'checkbox', checked: mirror });
        twin.addEventListener('change', () => { mirror = twin.checked; pending = null; toolHint(); paint(); });
        const both = el('label');
        both.append(twin, document.createTextNode('Same on both sides'));
        parts.undo = plusButton('Undo', undo, 'btn');
        parts.clear = plusButton('Clear', () => change(() => { Object.assign(draft, { cells: blank().cells, bumpers: [], portals: [] }); pending = null; }), 'btn');
        const row = el('div', 'build-row');
        row.append(both, parts.undo, parts.clear);

        const name = Object.assign(document.createElement('input'), { type: 'text', maxLength: 24, placeholder: 'Name your arena', value: draft.name, autocomplete: 'off' });
        name.setAttribute('aria-label', 'Name');
        name.addEventListener('input', () => { draft.name = name.value; keep(); });
        const failed = error => hint(error.message, true);
        parts.test = plusButton('Test fight', async () => {
            try {
                const { battle } = await request('/api/arenas/test', { method: 'POST', body: JSON.stringify(layout()) });
                await t.watch(battle, t.open);
            } catch (error) { failed(error); }
        }, 'btn', 'play');
        parts.save = plusButton(draft.id ? 'Save changes' : 'Save arena', async () => {
            if (!name.value.trim()) { hint('Give it a name first.', true); name.focus(); return; }
            try {
                data = await request('/api/arenas', { method: 'POST', body: JSON.stringify({ ...layout(), name: name.value, id: draft.id || undefined }) });
            } catch (error) { failed(error); return; }
            showToast(`🏗️ ${name.value.trim()} is saved.`);
            draft = null; keep(); view = 'gallery'; render();
        }, 'btn primary');
        const go = el('div', 'build-row');
        go.append(parts.test, parts.save, plusButton('Back', () => { view = 'gallery'; render(); load(); }, 'btn'));
        side.append(tools, row, name, go);

        // An edited map is a different map, so its votes start again.
        const old = draft.id && data?.mine.find(map => map.id === draft.id);
        if (old?.votes) side.append(el('p', 'arena-note', `It has ${old.votes} vote${old.votes === 1 ? '' : 's'}. Changing the layout starts them over; a new name doesn’t.`));
        main.append(left, side);

        const starters = el('div');
        const list = el('div', 'build-starters');
        for (const starter of STARTERS) {
            const button = el('button');
            button.type = 'button';
            button.append(t.arenaThumb(starter, 200), el('span', '', starter.name));
            button.addEventListener('click', () => change(() => Object.assign(draft, { ...copy(starter), id: draft.id, name: draft.name })));
            list.append(button);
        }
        starters.append(el('p', 'arena-note', 'Draw your own, or start from one of these and change it. Undo brings back what you had.'), list);
        starters.firstChild.style.marginBottom = '8px';
        wrap.append(main, starters);
        return wrap;
    }

    function card(map) {
        const { el, plusButton, request, showToast } = t;
        const box = el('div', `build-card${map.today ? ' today' : ''}`);
        const text = el('div');
        const left = data.votesNeeded - map.votes;
        text.append(el('strong', '', map.name), el('small', '', [
            map.mine ? null : `by ${map.by}`,
            map.mine || map.votes ? `${map.votes} vote${map.votes === 1 ? '' : 's'}` : null,
            map.today ? 'Today’s arena' : left > 0 && (map.mine || map.votes) ? `${left} more to join the rotation` : null
        ].filter(Boolean).join(' · ')));
        const row = el('div', 'build-row');
        if (!map.mine) {
            const vote = plusButton(map.voted ? '▲ Voted' : '▲ Vote', async () => {
                const result = await request(`/api/arenas/${map.id}/vote`, { method: 'POST', body: JSON.stringify({ on: !map.voted }) });
                Object.assign(map, result.arena);
                box.replaceWith(card(map));
            }, 'btn build-vote');
            vote.setAttribute('aria-pressed', String(map.voted));
            row.append(vote);
        }
        row.append(plusButton('Try it', () => t.practice(map.id), 'btn'), plusButton('Fight on it', () => t.fightOn(map.id), 'btn'));
        if (map.mine) row.append(plusButton('Edit', () => open(map), 'btn'));
        if (map.canRemove) row.append(plusButton('Delete', async () => {
            if (!confirm(map.mine ? `Delete ${map.name}?${map.votes ? ' Its votes go with it.' : ''}` : `Take down ${map.name} by ${map.by}?`)) return;
            data = await request(`/api/arenas/${map.id}`, { method: 'DELETE' });
            showToast(`${map.name} is gone.`);
            render();
        }, 'btn'));
        box.append(t.arenaThumb(map, 360), text, row);
        return box;
    }

    function gallery() {
        const { el } = t;
        const wrap = el('div', 'build');
        if (!data) { wrap.append(el('p', 'court-empty', trouble || 'Loading…')); return wrap; }
        wrap.append(t.hazardBanner(data.today));
        wrap.append(el('p', 'arena-note', `Build your own arena and fight on it. Every other day the arena of the day is one that members built: get ${data.votesNeeded} votes and yours joins the ${data.rotation} that take turns.`));
        const mine = el('div', 'build-grid');
        const saved = kept(), full = data.max && data.mine.length >= data.max;
        const fresh = el('button', 'build-card build-new');
        fresh.type = 'button';
        fresh.disabled = Boolean(full && !saved);
        fresh.append(el('b', '', '+'), el('strong', '', saved ? 'Keep building' : 'New arena'), el('small', '', saved ? (saved.name || 'You left one unfinished') : full ? `You have all ${data.max}. Delete one first.` : data.max ? `${data.mine.length} of ${data.max}` : ''));
        fresh.addEventListener('click', () => open(kept() || blank()));
        mine.append(fresh, ...data.mine.map(card));
        wrap.append(el('h3', 'arena-section-title', 'Your arenas'), mine, el('h3', 'arena-section-title', 'Built by members'));
        if (data.others.length) {
            const list = el('div', 'build-grid');
            list.append(...data.others.map(card));
            wrap.append(list);
        } else wrap.append(el('p', 'court-empty', 'Nobody else has built one yet.'));
        return wrap;
    }

    let watching = null;
    function render() {
        if (!root) return;
        board = null; parts = {};
        const next = view === 'editor' && draft ? editor() : gallery();
        root.replaceChildren(next);
        watching?.disconnect();
        if (!board) return;
        toolHint();
        refresh();
        watching = new ResizeObserver(paint);
        watching.observe(board);
    }
    async function load() {
        try {
            data = await t.request('/api/arenas');
            limits = data.limits;
                    trouble = '';
        } catch (error) { trouble = error.message; }
        if (view === 'gallery') render();
    }

    window.OrbitBuilder = {
        // Called every time the Arena redraws. If the builder is already up it's left alone, so nothing you're doing is lost.
        show(body, tools) {
            t = tools;
            if (root && root.parentNode === body) return;
            root = t.el('div');
            body.replaceChildren(root);
            render();
            load();
        }
    };
})();
