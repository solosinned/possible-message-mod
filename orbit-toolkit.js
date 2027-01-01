'use strict';

// Toolkit: everyday helpers and a few shared things to do.
//   Personal: saved messages, reminders, private notes on people, sidebar layout
//   Together: the pixel wall, the Exchange (stocks for eddies), the Decoder (daily word),
//             Best of Orbit and your weekly recap
// Personal things live on the account under `kit`; shared things get their own key in
// extras.plus so Supabase only saves the row that changed.

const crypto = require('node:crypto');
const features = require('./features.js');
const cyber = require('./orbit-cyber.js');
const plus = require('./orbit-plus.js');
const comeback = require('./orbit-comeback.js');
const ads = require('./orbit-ads.js');
const trips = require('./orbit-trips.js');
const powers = require('./orbit-powers.js');
const swap = require('./orbit-swap.js');

const DAY_MS = 86400000;
const MINUTE_MS = 60000;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function userId(account) {
    return account.username.toLowerCase();
}
function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
}
function store(state, key, make) {
    const extras = state.extras.plus;
    if (!plainObject(extras[key])) extras[key] = make();
    return extras[key];
}
function memory(state) {
    state.toolkit ||= { wallViewers: new Map(), wallQueue: [], wallTimer: null, recaps: new Map() };
    return state.toolkit;
}
function kitOf(account) {
    if (!plainObject(account.kit)) account.kit = {};
    const kit = account.kit;
    if (!Array.isArray(kit.saved)) kit.saved = [];
    if (!Array.isArray(kit.reminders)) kit.reminders = [];
    if (!plainObject(kit.notes)) kit.notes = {};
    if (!plainObject(kit.sidebar)) kit.sidebar = { pinned: [], hidden: [] };
    return kit;
}
const dayKey = now => new Date(now).toISOString().slice(0, 10);

// ============================================================================
// Pointing at messages. Saved messages and reminders keep a pointer, never a copy, so a
// message that gets deleted (or a channel you leave) disappears from them too.
// ============================================================================
function readRef(body) {
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    if (typeof body.dm === 'string' && body.dm) return { dm: body.dm.toLowerCase().slice(0, 40), id };
    if (typeof body.channel === 'string' && body.channel) return { channel: body.channel.slice(0, 80), id };
    return null;
}
const sameRef = (a, b) => a.id === b.id && (a.dm || '') === (b.dm || '') && (a.channel || '') === (b.channel || '');

function findMessage(state, d, uid, ref) {
    if (ref.dm) {
        const list = state.directMessages.get([uid, ref.dm].sort().join(':')) || [];
        const message = list.find(item => item.id === ref.id);
        return message && !message.deleted && (!message.ghost || message.senderId === uid) ? message : null;
    }
    const message = d.getChannelMessage(state, ref.channel, ref.id);
    return message && !message.deleted && d.canSeeMessage(state, ref.channel, message, uid) ? message : null;
}

function refView(state, d, uid, ref) {
    const message = findMessage(state, d, uid, ref);
    const view = {
        id: ref.id,
        channel: ref.channel || null,
        dm: ref.dm ? state.accounts.get(ref.dm)?.username || ref.dm : null
    };
    if (!message) return { ...view, gone: true };
    return {
        ...view,
        place: ref.dm ? `@${view.dm}` : `#${d.channelDisplayName(state, ref.channel)}`,
        author: ref.dm ? message.author : swap.shownNameFor(state, message, uid, Boolean(d.isStaff?.(state.accounts.get(uid)?.role))),
        text: previewOf(message),
        createdAt: message.createdAt || null
    };
}

// ============================================================================
// Personal: saved messages, reminders, notes, sidebar
// ============================================================================
const MAX_SAVED = 200;
const MAX_REMINDERS = 25;
const MAX_NOTES = 300;
const MAX_NOTE = 500;
const MAX_REMINDER_MS = 366 * DAY_MS;

function reminderView(state, d, uid, item) {
    return { id: item.id, at: item.at, text: item.text, due: Boolean(item.due), message: item.ref ? refView(state, d, uid, item.ref) : null };
}

async function overviewRoute(ctx) {
    const { request, state, account, deps: d, response } = ctx;
    if (request.method !== 'GET') return false;
    const uid = userId(account);
    const kit = kitOf(account);
    d.sendJson(response, 200, {
        saved: kit.saved.map(item => ({ id: item.id, channel: item.channel || null, dm: item.dm || null })),
        reminders: kit.reminders.map(item => reminderView(state, d, uid, item)),
        notes: Object.fromEntries(Object.entries(kit.notes).map(([name, note]) => [name, note.text])),
        sidebar: { pinned: kit.sidebar.pinned || [], hidden: kit.sidebar.hidden || [] },
        alerts: alertsView(kit),
        ...(powers.owns(account) ? { powers: powers.view(account, d.mysteryRoles?.() || []) } : {}),
        decoder: { done: account.decoder?.day === dayKey(Date.now()) && Boolean(account.decoder.done) },
        comeback: comeback.waiting(state, account),
        trip: trips.waiting(state, account),
        banner: ads.view(state, account)
    });
}

async function savedRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    const kit = kitOf(account);
    if (request.method === 'GET') {
        d.sendJson(response, 200, { saved: kit.saved.map(item => ({ ...refView(state, d, uid, item), savedAt: item.at })).reverse(), limit: MAX_SAVED });
        return;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const ref = readRef(body);
    if (!ref) throw httpError(400, 'Pick a message to save.');
    const index = kit.saved.findIndex(item => sameRef(item, ref));
    let saved;
    if (index >= 0) {
        kit.saved.splice(index, 1);
        saved = false;
    } else {
        if (body.remove) { d.sendJson(response, 200, { saved: false, count: kit.saved.length }); return; }
        if (!findMessage(state, d, uid, ref)) throw httpError(404, 'That message isn’t available anymore.');
        if (kit.saved.length >= MAX_SAVED) throw httpError(400, `You can save up to ${MAX_SAVED} messages. Remove an old one first.`);
        kit.saved.push({ ...ref, at: Date.now() });
        saved = true;
    }
    await d.saveAccountsNow([uid]);
    d.sendJson(response, 200, { saved, count: kit.saved.length });
}

async function remindersRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    const kit = kitOf(account);
    const list = () => kit.reminders.map(item => reminderView(state, d, uid, item));
    if (request.method === 'GET' && !match[1]) { d.sendJson(response, 200, { reminders: list() }); return; }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request).catch(() => ({}));
    const now = Date.now();
    const readTime = () => {
        const at = body.at !== undefined ? Number(body.at) : now + Number(body.minutes) * 60000;
        if (!Number.isFinite(at)) throw httpError(400, 'Pick a time for the reminder.');
        if (at < now - 60000 || at > now + MAX_REMINDER_MS) throw httpError(400, 'Pick a time within the next year.');
        return Math.round(Math.max(at, now + 1000));
    };
    if (match[1]) {
        const item = kit.reminders.find(entry => entry.id === match[1]);
        if (!item) throw httpError(404, 'That reminder is already gone.');
        if (match[2] === 'snooze') {
            item.at = readTime();
            item.due = false;
        } else {
            kit.reminders.splice(kit.reminders.indexOf(item), 1);
        }
    } else {
        const ref = body.id !== undefined ? readRef(body) : null;
        if (ref && !findMessage(state, d, uid, ref)) throw httpError(404, 'That message isn’t available anymore.');
        const text = cleanText(body.text, 300);
        if (!text && !ref) throw httpError(400, 'Say what to remind you about.');
        if (kit.reminders.length >= MAX_REMINDERS) throw httpError(400, `You can have up to ${MAX_REMINDERS} reminders at once.`);
        kit.reminders.push({ id: crypto.randomBytes(6).toString('hex'), at: readTime(), text, ...(ref ? { ref } : {}) });
        kit.reminders.sort((a, b) => a.at - b.at);
    }
    await d.saveAccountsNow([uid]);
    d.sendJson(response, 200, { reminders: list() });
}

async function remindersTick(state, d, now) {
    const changed = [];
    for (const [uid, account] of state.accounts) {
        const reminders = account.kit?.reminders;
        if (!Array.isArray(reminders) || !reminders.length) continue;
        for (const item of reminders) {
            if (item.due || item.at > now) continue;
            // It stays on the list as "due" until you dismiss it, so one that fires while
            // you're away is still waiting when you come back.
            item.due = true;
            changed.push(uid);
            const view = reminderView(state, d, uid, item);
            plus.liveSend(state, [uid], 'reminder', view);
            try {
                plus.pushToAccount(state, account, { title: '⏰ Reminder', body: item.text || view.message?.text || 'You asked to be reminded.', tag: `reminder-${item.id}`, url: '/' }, { always: true });
            } catch (error) {
                console.error(`Reminder push failed: ${error.message}`);
            }
        }
    }
    if (changed.length) await d.saveAccountsNow([...new Set(changed)]);
}

async function notesRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const kit = kitOf(account);
    const target = state.accounts.get(String(body.username || '').toLowerCase());
    if (!target) throw httpError(404, 'That member doesn’t exist.');
    const key = userId(target);
    const text = cleanText(body.text, MAX_NOTE);
    if (!text) delete kit.notes[key];
    else {
        if (!kit.notes[key] && Object.keys(kit.notes).length >= MAX_NOTES) throw httpError(400, `You can keep notes on up to ${MAX_NOTES} people.`);
        kit.notes[key] = { text, at: Date.now() };
    }
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, { text });
}

async function sidebarRoute(ctx) {
    const { request, response, account, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const ids = value => [...new Set((Array.isArray(value) ? value : []).filter(id => typeof id === 'string' && /^[a-z][a-z0-9-]{1,40}$/.test(id)))].slice(0, 60);
    const kit = kitOf(account);
    const pinned = ids(body.pinned);
    kit.sidebar = { pinned, hidden: ids(body.hidden).filter(id => !pinned.includes(id)) };
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, { sidebar: kit.sidebar });
}

// Alert words ping you like a mention does. Quiet hours hold sounds and phone notifications.
const MAX_ALERT_WORDS = 20;
const QUIET_DEFAULT = { on: false, from: '23:00', to: '08:00', tz: 'UTC', until: 0 };
function alertsView(kit) {
    return { words: Array.isArray(kit.words) ? kit.words : [], quiet: { ...QUIET_DEFAULT, ...(plainObject(kit.quiet) ? kit.quiet : {}) } };
}
async function alertsRoute(ctx) {
    const { request, response, account, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const kit = kitOf(account);
    if (body.words !== undefined) {
        const words = Array.isArray(body.words) ? body.words : [];
        const clean = [...new Set(words.map(word => cleanText(word, 30).toLowerCase().replace(/\s+/g, ' ')).filter(Boolean))];
        if (clean.length > MAX_ALERT_WORDS) throw httpError(400, `You can have up to ${MAX_ALERT_WORDS} alert words.`);
        if (clean.some(word => word.length < 2)) throw httpError(400, 'Alert words need at least 2 letters.');
        kit.words = clean;
    }
    if (plainObject(body.quiet)) {
        const next = alertsView(kit).quiet;
        const time = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
        if (body.quiet.on !== undefined) next.on = body.quiet.on === true;
        for (const key of ['from', 'to']) {
            if (body.quiet[key] === undefined) continue;
            if (!time(body.quiet[key])) throw httpError(400, 'Pick a start and an end time.');
            next[key] = body.quiet[key];
        }
        if (next.on && next.from === next.to) throw httpError(400, 'Quiet hours need different start and end times.');
        if (body.quiet.tz !== undefined) {
            try { new Intl.DateTimeFormat('en-US', { timeZone: String(body.quiet.tz) }); } catch { throw httpError(400, 'That time zone isn’t recognized.'); }
            next.tz = String(body.quiet.tz).slice(0, 60);
        }
        // "Quiet for the next hour" and friends. 0 turns it back off.
        if (body.quiet.minutes !== undefined) {
            const minutes = Number(body.quiet.minutes);
            if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw httpError(400, 'Pick up to 24 hours.');
            next.until = minutes ? Date.now() + minutes * MINUTE_MS : 0;
        }
        kit.quiet = next;
    }
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, alertsView(kit));
}
// Whole words only, so "cat" doesn't fire on "category".
function alertWordIn(words, content) {
    const text = ` ${String(content || '').toLowerCase()} `;
    return words.find(word => {
        for (let at = text.indexOf(word); at > 0; at = text.indexOf(word, at + 1)) {
            if (!/[\p{L}\p{N}_]/u.test(text[at - 1]) && !/[\p{L}\p{N}_]/u.test(text[at + word.length])) return true;
        }
        return false;
    }) || null;
}
// Phone notifications for alert words. Open tabs spot the words themselves.
function pushAlertWords(state, d, account, message, channel) {
    if (message.recipientUserId || message.kind !== 'user' || !message.content) return;
    const sender = userId(account);
    for (const [uid, target] of state.accounts) {
        if (!target.kit?.words?.length || !target.pushSubscriptions?.length || uid === sender || target.banned) continue;
        const word = alertWordIn(target.kit.words, message.content);
        if (!word || plus.mentionsAccount(state.extras, message.content, target)) continue;
        if (target.channelNotify?.[channel.id] === 'none' || target.onboarding?.notifications === 'quiet') continue;
        if (!d.canSeeMessage(state, channel.id, message, uid)) continue;
        plus.pushToAccount(state, target, {
            title: `“${word}” in #${channel.name}`,
            body: `${swap.faceOf(state, message, account).nickname || swap.faceOf(state, message, account).username}: ${plus.previewText(message)}`,
            url: `/?channel=${encodeURIComponent(channel.id)}&message=${message.id}`,
            tag: `channel-${channel.id}`
        });
    }
}

async function readAllRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const uid = userId(account);
    const readIds = { ...(account.channelReadIds || {}) };
    for (const [channelId, list] of state.messages) {
        const latest = list.at(-1)?.id || 0;
        if (latest && d.canAccessChannel(state, channelId, uid)) readIds[channelId] = Math.max(Number(readIds[channelId]) || 0, latest);
    }
    account.channelReadIds = readIds;
    await d.saveAccountsNow([uid]);
    d.sendJson(response, 200, { ok: true });
}

// First message on or after a day, so the client can jump there.
async function dateRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const params = new URL(request.url || '/', 'http://localhost').searchParams;
    const channelId = params.get('channel') || '';
    const from = Number(params.get('from'));
    if (!Number.isFinite(from)) throw httpError(400, 'Pick a date.');
    const uid = userId(account);
    if (!d.canAccessChannel(state, channelId, uid)) throw httpError(404, 'Channel not found.');
    const history = d.visibleHistory(state, channelId, uid).filter(message => !message.deleted);
    if (!history.length) throw httpError(404, 'There are no messages here yet.');
    const hit = history.find(message => Date.parse(message.createdAt) >= from);
    const message = hit || history.at(-1);
    d.sendJson(response, 200, { id: message.id, createdAt: message.createdAt, exact: Boolean(hit) });
}

// ============================================================================
// The pixel wall: one shared canvas a month
// ============================================================================
const WALL_W = 96;
const WALL_H = 60;
const WALL_CELLS = WALL_W * WALL_H;
const WALL_COLORS = [
    '#0e0e12', '#4b4b57', '#9a9aa8', '#ffffff', '#7a1e2b', '#e5484d', '#ff8b7a', '#ffc2cf',
    '#a34a12', '#f2872f', '#ffc53d', '#fff2a8', '#14532d', '#30a46c', '#8ee06b', '#0f4c5c',
    '#12a5a8', '#7be0f0', '#1e3a8a', '#3b82f6', '#4c1d95', '#8b7cf6', '#d946ef', '#6b4226'
];
const WALL_EMPTY = '.';
const WALL_BANK = 60;
const WALL_REFILL_MS = 2000;
const WALL_BATCH = 60;
// One account paints without a limit. The name is reserved, so nobody else can take it.
const WALL_ENDLESS = 'solosinned';
const WALL_RELOAD_AT = 700;
const WALL_GALLERY = 6;
const WALL_VIEWER_MS = 10 * 60000;
const NAME_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MAX_PAINTERS = NAME_DIGITS.length ** 2;

const colorChar = index => String.fromCharCode(97 + index);
const packName = index => NAME_DIGITS[Math.floor(index / 64)] + NAME_DIGITS[index % 64];
const unpackName = pair => NAME_DIGITS.indexOf(pair[0]) * 64 + NAME_DIGITS.indexOf(pair[1]);
const monthKey = now => new Date(now).toISOString().slice(0, 7);
function monthEndsAt(now) {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

// `cells` is one letter per pixel and `by` two letters per pixel pointing into `names`
// (names[0] is nobody), which keeps the whole wall under 20 KB.
function freshWall(now) {
    return { month: monthKey(now), cells: WALL_EMPTY.repeat(WALL_CELLS), by: packName(0).repeat(WALL_CELLS), names: [''], placed: 0, gallery: [] };
}
function wallStore(state, now = Date.now()) {
    const wall = store(state, 'pixelWall', () => freshWall(now));
    if (typeof wall.cells !== 'string' || wall.cells.length !== WALL_CELLS || typeof wall.by !== 'string'
        || wall.by.length !== WALL_CELLS * 2 || !Array.isArray(wall.names)) {
        Object.assign(wall, freshWall(now), { gallery: Array.isArray(wall.gallery) ? wall.gallery : [] });
    }
    if (!Array.isArray(wall.gallery)) wall.gallery = [];
    if (wall.month !== monthKey(now)) {
        if (wall.placed > 0) {
            wall.gallery.unshift({ month: wall.month, cells: wall.cells, placed: wall.placed, painters: painterCounts(wall).length });
            wall.gallery.length = Math.min(wall.gallery.length, WALL_GALLERY);
        }
        Object.assign(wall, freshWall(now), { gallery: wall.gallery });
        state.extrasDirty = true;
    }
    return wall;
}
function painterCounts(wall) {
    const counts = new Map();
    for (let i = 0; i < WALL_CELLS; i++) {
        if (wall.cells[i] === WALL_EMPTY) continue;
        const name = wall.names[unpackName(wall.by.slice(i * 2, i * 2 + 2))];
        if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]);
}
function painterIndex(wall, uid) {
    let index = wall.names.indexOf(uid);
    if (index > 0) return index;
    if (wall.names.length >= MAX_PAINTERS) return 0;
    index = wall.names.push(uid) - 1;
    return index;
}
// Pixels refill over time up to a full bank, so you can draw in bursts.
function wallBank(account, now) {
    const bank = plainObject(account.wallBank) ? account.wallBank : { left: WALL_BANK, at: now };
    const gained = Math.max(0, Math.floor((now - (Number(bank.at) || now)) / WALL_REFILL_MS));
    const left = Math.min(WALL_BANK, Math.max(0, Number(bank.left) || 0) + gained);
    account.wallBank = { left, at: left >= WALL_BANK ? now : (Number(bank.at) || now) + gained * WALL_REFILL_MS };
    return account.wallBank;
}
const wallEndless = account => userId(account) === WALL_ENDLESS;
function bankView(bank, account) {
    if (wallEndless(account)) return { left: WALL_CELLS, max: WALL_CELLS, refillMs: WALL_REFILL_MS, nextAt: null, endless: true };
    return { left: bank.left, max: WALL_BANK, refillMs: WALL_REFILL_MS, nextAt: bank.left >= WALL_BANK ? null : bank.at + WALL_REFILL_MS };
}
function watchWall(state, uid, now = Date.now()) {
    memory(state).wallViewers.set(uid, now);
}
// Strokes are gathered for a moment and sent only to people who have the wall open.
function broadcastWall(state, pixels, message = null) {
    const mem = memory(state);
    const send = data => {
        const now = Date.now();
        for (const [uid, at] of mem.wallViewers) if (now - at > WALL_VIEWER_MS) mem.wallViewers.delete(uid);
        if (mem.wallViewers.size) plus.liveSend(state, [...mem.wallViewers.keys()], 'wall', data);
    };
    if (message) { mem.wallQueue = []; send(message); return; }
    mem.wallQueue.push(...pixels);
    if (mem.wallTimer) return;
    mem.wallTimer = setTimeout(() => {
        mem.wallTimer = null;
        const queued = mem.wallQueue;
        mem.wallQueue = [];
        // A huge fill is cheaper to fetch as one picture than to send dot by dot.
        if (queued.length > WALL_RELOAD_AT) send({ reload: true, by: queued.at(-1)[2] });
        else if (queued.length) send({ pixels: queued });
    }, 250);
    mem.wallTimer.unref?.();
}
function wallView(state, d, account, now) {
    const wall = wallStore(state, now);
    const name = uid => state.accounts.get(uid)?.username || uid;
    return {
        width: WALL_W,
        height: WALL_H,
        colors: WALL_COLORS,
        month: wall.month,
        endsAt: monthEndsAt(now),
        cells: wall.cells,
        by: wall.by,
        names: wall.names.map(uid => uid && name(uid)),
        placed: wall.placed,
        bank: bankView(wallBank(account, now), account),
        canModerate: Boolean(d.isStaff?.(account.role)),
        gallery: wall.gallery
    };
}
function writeWall(wall, changes) {
    const cells = wall.cells.split('');
    const by = wall.by.match(/../g);
    for (const [index, char, painter] of changes) {
        cells[index] = char;
        by[index] = packName(painter);
    }
    wall.cells = cells.join('');
    wall.by = by.join('');
}

async function wallRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const now = Date.now();
    const uid = userId(account);
    if (request.method === 'GET' && !match[1]) {
        watchWall(state, uid, now);
        d.sendJson(response, 200, wallView(state, d, account, now));
        return;
    }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const wall = wallStore(state, now);
    if (match[1] === 'clear') {
        if (!d.isStaff?.(account.role)) throw httpError(403, 'Only staff can clear pixels.');
        const target = String(body.username || '').toLowerCase();
        const painter = target ? wall.names.indexOf(target) : -1;
        if (painter < 1) throw httpError(404, 'That person hasn’t drawn anything here.');
        const pair = packName(painter);
        const changes = [];
        for (let i = 0; i < WALL_CELLS; i++) if (wall.by.slice(i * 2, i * 2 + 2) === pair) changes.push([i, WALL_EMPTY, 0]);
        writeWall(wall, changes);
        state.extrasDirty = true;
        plus.recordAudit(state, { actor: account.username, action: 'pixel wall cleared', target: state.accounts.get(target)?.username || target, details: `${changes.length} pixels` });
        broadcastWall(state, [], { reload: true });
        d.sendJson(response, 200, { cleared: changes.length, ...wallView(state, d, account, now) });
        return;
    }
    const blocked = d.postBlockReason(state, account, 'general');
    if (blocked) throw httpError(403, blocked);
    const endless = wallEndless(account);
    const pixels = Array.isArray(body.pixels) ? body.pixels.slice(0, endless ? WALL_CELLS : WALL_BATCH) : [];
    const wanted = new Map();
    for (const pixel of pixels) {
        if (!Array.isArray(pixel)) continue;
        const [x, y, color] = pixel.map(Number);
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= WALL_W || y >= WALL_H) continue;
        if (!Number.isInteger(color) || color < -1 || color >= WALL_COLORS.length) continue;
        wanted.set(y * WALL_W + x, color < 0 ? WALL_EMPTY : colorChar(color));
    }
    if (!wanted.size) throw httpError(400, 'Pick a spot on the wall.');
    const bank = wallBank(account, now);
    const painter = painterIndex(wall, uid);
    const changes = [];
    for (const [index, char] of wanted) {
        if (wall.cells[index] === char) continue;
        if (!endless && changes.length >= bank.left) break;
        changes.push([index, char, char === WALL_EMPTY ? 0 : painter]);
    }
    if (!changes.length && bank.left < 1 && !endless) throw httpError(429, 'You’re out of pixels. They refill every couple of seconds.');
    if (d.accountIsGhosted?.(account)) {
        // Same as their messages: a ghosted member sees their own drawing, nobody else does.
        if (!endless) bank.left -= changes.length;
        d.sendJson(response, 200, { placed: changes.map(([index, char]) => [index, char]), bank: bankView(bank, account) });
        return;
    }
    writeWall(wall, changes);
    if (!endless) bank.left -= changes.length;
    wall.placed += changes.filter(change => change[1] !== WALL_EMPTY).length;
    state.extrasDirty = true;
    watchWall(state, uid, now);
    if (changes.length) broadcastWall(state, changes.map(([index, char]) => [index, char, account.username]));
    d.sendJson(response, 200, { placed: changes.map(([index, char]) => [index, char]), bank: bankView(bank, account) });
}

// ============================================================================
// The Exchange: made-up companies, real eddies at stake
// ============================================================================
const EXCHANGE_TICK_MS = 5 * 60000;
const EXCHANGE_HISTORY = 288;
const EXCHANGE_FEE = 0.01;
const EXCHANGE_MIN = 10;
const EXCHANGE_MAX_COST = 20000;
const STOCKS = [
    { id: 'HALC', name: 'Halcyon Dynamics', icon: '🛰️', start: 240, vol: 0.05, blurb: 'Satellites and quiet government money. Slow and steady.' },
    { id: 'SOLC', name: 'Solace Biotech', icon: '🧬', start: 128, vol: 0.07, blurb: 'Synthetic organs with a subscription plan.' },
    { id: 'WIRE', name: 'Nightwire Media', icon: '📡', start: 64, vol: 0.09, blurb: 'Every braindance you’ve ever regretted watching.' },
    { id: 'KURO', name: 'Kuro Robotics', icon: '🤖', start: 310, vol: 0.11, blurb: 'Factory arms, guard dogs, one lawsuit a week.' },
    { id: 'DRFT', name: 'Driftline Motors', icon: '🏎️', start: 42, vol: 0.14, blurb: 'Hovercars that mostly hover.' },
    { id: 'MOON', name: 'Moonshot Orbital', icon: '🌙', start: 18, vol: 0.2, blurb: 'Selling land on a moon nobody has reached. Wild swings.' }
];
const HEADLINES = {
    up: ['{n} smashes its quarterly forecast', '{n} signs a massive city contract', 'Rumour: a rival wants to buy {n}', '{n} recall was a false alarm', 'Fans can’t stop talking about {n}'],
    down: ['{n} servers wiped by an unknown netrunner', '{n} boss caught in a very long lunch', 'Regulators open a file on {n}', '{n} delays its biggest launch again', 'Leaked memo has {n} investors nervous']
};

function uniform() {
    return crypto.randomInt(1, 2 ** 47) / 2 ** 47;
}
function gaussian() {
    return Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
}
const tidy = value => Number(value.toPrecision(6));

function exchangeStore(state, now = Date.now()) {
    const market = store(state, 'exchange', () => ({ at: now, stocks: {}, news: [] }));
    if (!plainObject(market.stocks)) market.stocks = {};
    if (!Array.isArray(market.news)) market.news = [];
    for (const stock of STOCKS) {
        const line = market.stocks[stock.id];
        if (plainObject(line) && line.price > 0 && Array.isArray(line.history) && line.scale > 0) continue;
        market.stocks[stock.id] = { price: stock.start, scale: 1, history: [stock.start] };
    }
    return market;
}
// Every step has an expected change of exactly zero (a jump goes up as often as down, and the
// drift term cancels the wobble), so nobody can farm eddies here: the 1% fee is a small sink.
function stepPrice(price, vol, random = { gaussian, uniform }) {
    const sigma = vol / Math.sqrt(EXCHANGE_HISTORY);
    let next = price * Math.exp(sigma * random.gaussian() - sigma * sigma / 2);
    let jump = 0;
    if (random.uniform() < 1 / 420) {
        jump = (random.uniform() < 0.5 ? -1 : 1) * (0.05 + 0.1 * random.uniform());
        next *= 1 + jump;
    }
    return { price: next, jump };
}
// Prices that are already decided, for the power that shows them. Kept in memory only, and only
// once someone looked: each step is still rolled the same way, just earlier.
const PEEK_STEPS = 10;
function futureSteps(state, stock) {
    const ahead = memory(state).ahead ||= {};
    const steps = ahead[stock.id] ||= [];
    while (steps.length < PEEK_STEPS) steps.push(stepPrice(1, stock.vol));
    return steps;
}
function futurePrices(state, stock, line) {
    let price = line.price;
    return futureSteps(state, stock).map(step => tidy((price *= step.price) * line.scale));
}
function advanceMarket(state, now = Date.now()) {
    const market = exchangeStore(state, now);
    const due = Math.floor((now - market.at) / EXCHANGE_TICK_MS);
    if (due < 1) return market;
    const steps = Math.min(due, EXCHANGE_HISTORY);
    for (let step = 0; step < steps; step++) {
        const at = now - (steps - 1 - step) * EXCHANGE_TICK_MS;
        for (const stock of STOCKS) {
            const line = market.stocks[stock.id];
            const known = memory(state).ahead?.[stock.id]?.shift();
            const { price, jump } = known ? { price: line.price * known.price, jump: known.jump } : stepPrice(line.price, stock.vol);
            line.price = price;
            line.history.push(tidy(price));
            if (jump) {
                const lines = HEADLINES[jump > 0 ? 'up' : 'down'];
                market.news.unshift({ at, stock: stock.id, change: Math.round(jump * 1000) / 10, text: lines[crypto.randomInt(lines.length)].replace('{n}', stock.name) });
            }
        }
    }
    for (const stock of STOCKS) {
        const line = market.stocks[stock.id];
        line.history = line.history.slice(-EXCHANGE_HISTORY);
        // Keep the shown share price readable. Holdings are stored apart from it, so a share
        // split or merge never changes what anyone's stake is worth.
        while (line.price * line.scale < 2) { line.scale *= 10; market.news.unshift({ at: now, stock: stock.id, change: 0, text: `${stock.name} merges shares, 10 into 1` }); }
        while (line.price * line.scale > 5000) { line.scale /= 10; market.news.unshift({ at: now, stock: stock.id, change: 0, text: `${stock.name} splits its shares, 1 into 10` }); }
    }
    market.news.length = Math.min(market.news.length, 12);
    market.at = due > EXCHANGE_HISTORY ? now : market.at + due * EXCHANGE_TICK_MS;
    // Three saves an hour is plenty; a trade saves right away.
    if (now - (memory(state).exchangeSavedAt || 0) > 20 * 60000) {
        memory(state).exchangeSavedAt = now;
        state.extrasDirty = true;
    }
    return market;
}
function holdingsOf(account) {
    if (!plainObject(account.stocks)) account.stocks = { held: {}, realized: 0 };
    if (!plainObject(account.stocks.held)) account.stocks.held = {};
    account.stocks.realized = Number(account.stocks.realized) || 0;
    return account.stocks;
}
function exchangeView(state, account, now) {
    const market = advanceMarket(state, now);
    const mine = holdingsOf(account);
    const peek = powers.on(account, 'exchange');
    const stocks = STOCKS.map(stock => {
        const line = market.stocks[stock.id];
        const held = mine.held[stock.id];
        return {
            id: stock.id, name: stock.name, icon: stock.icon, blurb: stock.blurb,
            risk: stock.vol < 0.06 ? 'Low' : stock.vol < 0.1 ? 'Medium' : stock.vol < 0.15 ? 'High' : 'Extreme',
            price: tidy(line.price * line.scale),
            history: line.history.map(price => tidy(price * line.scale)),
            change: Math.round((line.price / line.history[0] - 1) * 1000) / 10,
            ...(peek ? { peek: futurePrices(state, stock, line) } : {}),
            held: held ? { shares: tidy(held.units / line.scale), cost: Math.round(held.cost), value: Math.floor(held.units * line.price) } : null
        };
    });
    const traders = [...state.accounts.values()]
        .filter(item => item.stocks?.realized > 0 && !item.banned)
        .sort((a, b) => b.stocks.realized - a.stocks.realized)
        .slice(0, 5)
        .map(item => ({ username: item.username, profit: Math.round(item.stocks.realized) }));
    return {
        stocks, news: market.news, traders,
        eddies: cyber.eddies(account),
        realized: Math.round(mine.realized),
        fee: EXCHANGE_FEE, min: EXCHANGE_MIN, maxCost: EXCHANGE_MAX_COST,
        nextTickAt: market.at + EXCHANGE_TICK_MS
    };
}
async function exchangeRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const now = Date.now();
    if (request.method === 'GET' && !match[1]) { d.sendJson(response, 200, exchangeView(state, account, now)); return; }
    if (request.method !== 'POST' || !match[1]) return false;
    const body = await d.readJson(request);
    const stock = STOCKS.find(item => item.id === body.stock);
    if (!stock) throw httpError(400, 'Pick a company.');
    const market = advanceMarket(state, now);
    const line = market.stocks[stock.id];
    const mine = holdingsOf(account);
    let summary;
    if (body.side === 'buy') {
        const amount = Math.floor(Number(body.amount));
        if (!Number.isFinite(amount) || amount < EXCHANGE_MIN) throw httpError(400, `Invest at least €$${EXCHANGE_MIN}.`);
        const held = mine.held[stock.id] || { units: 0, cost: 0 };
        if (held.cost + amount > EXCHANGE_MAX_COST) throw httpError(400, `You can have up to €$${EXCHANGE_MAX_COST.toLocaleString('en-US')} in one company.`);
        if (!cyber.chargeEddies(account, amount)) throw httpError(400, 'You don’t have that many eddies.');
        held.units += amount * (1 - EXCHANGE_FEE) / line.price;
        held.cost += amount;
        mine.held[stock.id] = held;
        summary = { side: 'buy', amount };
    } else if (body.side === 'sell') {
        const held = mine.held[stock.id];
        if (!held) throw httpError(400, `You don’t own any ${stock.name}.`);
        const percent = Number(body.percent);
        if (!(percent > 0 && percent <= 100)) throw httpError(400, 'Pick how much to sell.');
        const part = percent / 100;
        const payout = Math.floor(held.units * part * line.price * (1 - EXCHANGE_FEE));
        const profit = payout - held.cost * part;
        cyber.grantEddies(account, payout);
        mine.realized += profit;
        held.units *= 1 - part;
        held.cost *= 1 - part;
        if (percent === 100 || held.units * line.price < 1) delete mine.held[stock.id];
        summary = { side: 'sell', amount: payout, profit: Math.round(profit) };
    } else throw httpError(400, 'Buy or sell?');
    state.extrasDirty = true;
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, { trade: { stock: stock.id, name: stock.name, ...summary }, ...exchangeView(state, account, now) });
}

// ============================================================================
// The Decoder: one five-letter word a day, six tries
// ============================================================================
const DECODER_TRIES = 6;
const WORDS = ('ABOUT ACTOR ADAPT ALARM ALBUM ALIEN ALIVE AMBER ANGEL ANGLE APPLE ARENA ARROW ATLAS AUDIO AWARD '
    + 'BACON BADGE BEACH BEAST BLAZE BLEND BLOCK BLOOM BOARD BRAIN BRAVE BREAD BRICK BRUSH BUNNY CABLE CAMEL CANDY CARGO '
    + 'CHAIN CHAIR CHALK CHAOS CHARM CHESS CHIME CLOCK CLOUD CLOWN COAST COMET CORAL COUCH CRANE CROWN CURVE CYCLE DAISY '
    + 'DANCE DELTA DEPTH DIARY DODGE DRAFT DRAMA DREAM DRIFT DRINK DRIVE EAGLE EARTH ELBOW EMBER EQUIP EVENT EXTRA FABLE '
    + 'FAITH FEAST FENCE FEVER FIELD FLAME FLASH FLOAT FLUTE FOCUS FORCE FORGE FROST FRUIT GHOST GIANT GLASS GLIDE GLOBE '
    + 'GLOVE GRAPE GRAPH GREEN GUARD GUEST GUIDE HAPPY HAUNT HEART HOBBY HONEY HORSE HOTEL HOUSE HUMAN IMAGE INBOX IVORY '
    + 'JELLY JEWEL JOKER JUICE KARMA KAYAK KNIFE LASER LAUGH LAYER LEMON LEVEL LIGHT LIMIT LOGIC LUCKY LUNAR MAGIC MANGO '
    + 'MAPLE MARCH MEDAL METAL MIGHT MIXER MODEL MONEY MOUSE MOVIE MUSIC NIGHT NINJA NOBLE NOISE NORTH NOVEL OCEAN OLIVE '
    + 'ORBIT OTTER OXIDE PAINT PANDA PAPER PARTY PATCH PEACH PEARL PHASE PHONE PIANO PILOT PIXEL PIZZA PLANE PLANT PLAZA '
    + 'POWER PRISM PRIZE PROUD PULSE PUPPY QUEEN QUEST QUICK QUIET RADAR RADIO RANCH RAPID RAVEN REALM RIVER ROBOT ROUTE '
    + 'ROYAL RUSTY SALAD SAUCE SCALE SCARF SCOUT SHADE SHARK SHELF SHINE SKATE SLEEP SLIDE SMILE SMOKE SNAKE SOLAR SOLID '
    + 'SOUND SPACE SPARK SPEED SPICE SPOON SPRAY STAGE STEAM STONE STORM SUGAR SUNNY SWEET SWORD TABLE TIGER TITAN TOAST '
    + 'TOKEN TOWER TRACK TRAIL TRAIN TREAT TRICK TRUCK TULIP ULTRA UNITY URBAN VAPOR VAULT VIDEO VISIT VIVID VOICE WAGON '
    + 'WATCH WATER WHALE WHEEL WITCH WORLD YACHT YOUNG ZEBRA').split(' ');

// The order is shuffled with a secret made on this server, so reading the source code
// doesn't give away tomorrow's word.
function wordFor(state, day) {
    const book = store(state, 'decoder', () => ({ seed: crypto.randomBytes(16).toString('hex') }));
    if (typeof book.seed !== 'string' || !book.seed) book.seed = crypto.randomBytes(16).toString('hex');
    if (!book.kept) { book.kept = true; state.extrasDirty = true; }
    const number = Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
    const round = Math.floor(number / WORDS.length);
    const rank = word => crypto.createHmac('sha256', book.seed).update(`${round}:${word}`).digest('hex');
    if (memory(state).decoderRound !== `${book.seed}:${round}`) {
        memory(state).decoderRound = `${book.seed}:${round}`;
        memory(state).decoderWords = WORDS.map(word => [rank(word), word]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(entry => entry[1]);
    }
    return memory(state).decoderWords[number % WORDS.length];
}
// 2 = right letter and spot, 1 = in the word, 0 = not in it. Repeated letters only count as
// often as they appear.
function markGuess(guess, answer) {
    const marks = Array(5).fill(0);
    const left = {};
    for (let i = 0; i < 5; i++) {
        if (guess[i] === answer[i]) marks[i] = 2;
        else left[answer[i]] = (left[answer[i]] || 0) + 1;
    }
    for (let i = 0; i < 5; i++) {
        if (marks[i] || !left[guess[i]]) continue;
        marks[i] = 1;
        left[guess[i]]--;
    }
    return marks;
}
function decoderOf(account, now) {
    if (!plainObject(account.decoder)) account.decoder = { day: '', guesses: [], played: 0, wins: 0, streak: 0, best: 0, spread: [0, 0, 0, 0, 0, 0] };
    const mine = account.decoder;
    const today = dayKey(now);
    if (mine.day !== today) {
        // Missing a day, or leaving one unsolved, ends the streak.
        if (!(mine.won && mine.day === dayKey(now - DAY_MS))) mine.streak = 0;
        Object.assign(mine, { day: today, guesses: [], done: false, won: false, reward: null });
    }
    return mine;
}
function decoderView(state, account, now) {
    const mine = decoderOf(account, now);
    const answer = wordFor(state, mine.day);
    const board = [...state.accounts.values()]
        .filter(item => item.decoder?.day === mine.day && item.decoder.won && !item.banned)
        .sort((a, b) => a.decoder.guesses.length - b.decoder.guesses.length || (a.decoder.doneAt || 0) - (b.decoder.doneAt || 0))
        .slice(0, 8)
        .map(item => ({ username: item.username, tries: item.decoder.guesses.length }));
    return {
        day: mine.day,
        tries: DECODER_TRIES,
        guesses: mine.guesses.map(word => ({ word, marks: markGuess(word, answer) })),
        done: mine.done, won: mine.won,
        answer: mine.done ? answer : null,
        ...(!mine.done && powers.on(account, 'decoder') ? { peek: answer } : {}),
        reward: mine.reward || null,
        stats: { played: mine.played, wins: mine.wins, streak: mine.streak, best: mine.best, spread: mine.spread },
        board,
        resetsAt: Date.parse(`${mine.day}T00:00:00Z`) + DAY_MS
    };
}
async function decoderRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    const now = Date.now();
    if (request.method === 'GET') { d.sendJson(response, 200, decoderView(state, account, now)); return; }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const guess = String(body.guess || '').trim().toUpperCase();
    const mine = decoderOf(account, now);
    if (mine.done) throw httpError(409, 'You’ve finished today’s word. A new one lands at midnight UTC.');
    if (!/^[A-Z]{5}$/.test(guess)) throw httpError(400, 'Guesses are five letters.');
    if (mine.guesses.includes(guess)) throw httpError(400, 'You already tried that one.');
    mine.guesses.push(guess);
    let levelUp = null;
    const won = guess === wordFor(state, mine.day);
    if (won || mine.guesses.length >= DECODER_TRIES) {
        const tries = mine.guesses.length;
        mine.done = true;
        mine.won = won;
        mine.doneAt = now;
        mine.played += 1;
        if (won) {
            mine.wins += 1;
            mine.streak += 1;
            mine.best = Math.max(mine.best, mine.streak);
            mine.spread[tries - 1] += 1;
        } else mine.streak = 0;
        const xp = won ? 90 - tries * 10 + Math.min(mine.streak - 1, 7) * 5 : 10;
        const eddies = won ? 40 : 0;
        mine.reward = { xp, eddies };
        levelUp = features.addXp(account, xp, now).levelUp;
        if (eddies) cyber.grantEddies(account, eddies);
    }
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, { ...decoderView(state, account, now), levelUp });
}

// ============================================================================
// Best of Orbit and your week
// ============================================================================
const BEST_RANGES = { week: 7 * DAY_MS, month: 30 * DAY_MS, all: Infinity };
const HALL_MIN = 2;
const HALL_KEEP = 200;
const RECAP_DAYS = 14;
const RECAP_SAVE_MS = 5 * 60000;

function reactors(message) {
    const author = String(message.author || '').toLowerCase();
    const people = new Set();
    for (const reaction of message.reactions || []) for (const name of reaction.users || []) if (String(name).toLowerCase() !== author) people.add(String(name).toLowerCase());
    return people.size;
}
function previewOf(message) {
    return String(message.content || '').slice(0, 400)
        || (message.image ? 'Shared an image' : message.audio ? 'Voice message' : message.sticker ? 'Sticker' : 'Attachment');
}
const isPublic = (state, channelId) => !state.privateChannels.has(channelId)
    && channelId !== plus.STAFF_CHANNEL_ID && channelId !== plus.STAFF_PRIVATE_CHANNEL_ID;

// Channels only keep their latest messages, so the good ones are copied here when they earn
// enough reactions. Only public channels, never DMs, private channels or one-person messages.
function hallStore(state) {
    const hall = store(state, 'hall', () => ({ items: [] }));
    if (!Array.isArray(hall.items)) hall.items = [];
    if (!hall.seeded) {
        hall.seeded = true;
        for (const [channelId, list] of state.messages) for (const message of list) rankMessage(state, hall, channelId, message);
        state.extrasDirty = true;
    }
    return hall;
}
function rankMessage(state, hall, channelId, message) {
    const index = hall.items.findIndex(item => item.id === message.id && item.channel === channelId);
    const score = reactors(message);
    // Not while its author is still a secret. It counts again once the swap is over.
    const fits = score >= HALL_MIN && !swap.hidden(state, message) && !message.deleted && message.kind !== 'system' && !message.recipientUserId && isPublic(state, channelId);
    if (!fits) {
        if (index >= 0) { hall.items.splice(index, 1); state.extrasDirty = true; }
        return;
    }
    const entry = {
        channel: channelId, id: message.id, author: message.author, text: previewOf(message), at: Date.parse(message.createdAt), score,
        reactions: message.reactions.filter(item => item.users?.length).map(item => ({ emoji: item.emoji, count: item.users.length }))
    };
    if (index >= 0) hall.items[index] = entry;
    else hall.items.push(entry);
    if (hall.items.length > HALL_KEEP) {
        // Recent ones stay while they can still top the week or month; after that only the best do.
        const recent = Date.now() - 31 * DAY_MS;
        hall.items.sort((x, y) => (y.at > recent) - (x.at > recent) || y.score - x.score);
        hall.items.length = HALL_KEEP;
    }
    state.extrasDirty = true;
}
// A message still inside its channel's history is checked there, so deleting it removes it here
// too. One that has scrolled out of history can't be deleted anymore, hence the Remove button.
function hallItemAlive(state, item) {
    const list = state.messages.get(item.channel);
    if (!list || !isPublic(state, item.channel)) return false;
    const message = list.find(entry => entry.id === item.id);
    if (message) return !message.deleted;
    return list.length > 0 && item.id < list[0].id;
}

function recapDays(account) {
    if (!plainObject(account.recap)) account.recap = { since: Date.now(), days: {} };
    if (!plainObject(account.recap.days)) account.recap.days = {};
    return account.recap;
}
function recapDay(state, uid, now) {
    const account = state.accounts.get(uid);
    if (!account) return null;
    const recap = recapDays(account);
    const key = dayKey(now);
    if (!recap.days[key]) {
        recap.days[key] = { m: 0, r: 0, g: 0, h: {}, c: {}, p: {} };
        for (const old of Object.keys(recap.days).sort().slice(0, -RECAP_DAYS)) delete recap.days[old];
    }
    const mem = memory(state);
    (mem.recapDirty ||= new Set()).add(uid);
    mem.recaps.delete(uid);
    return recap.days[key];
}
const bump = (map, key, by = 1) => { map[key] = (map[key] || 0) + by; };

// Called by the server for every channel message, reaction and deletion.
function countMessage(state, { kind, userId: uid, channelId, replyTo, now = Date.now() }) {
    if (kind !== 'message' || !uid) return;
    const day = recapDay(state, uid, now);
    if (!day) return;
    day.m++;
    bump(day.h, new Date(now).getUTCHours());
    // Only the names of public channels are kept.
    if (channelId && isPublic(state, channelId)) bump(day.c, channelId);
    const other = String(replyTo || '').toLowerCase();
    if (other && other !== uid && state.accounts.has(other)) bump(day.p, other);
}
function countReaction(state, channelId, message, by, added, now = Date.now()) {
    const author = String(message.author || '').toLowerCase();
    if (author !== by) {
        const mine = recapDay(state, author, now);
        if (mine) mine.r = Math.max(0, mine.r + (added ? 1 : -1));
        const theirs = recapDay(state, by, now);
        if (theirs) theirs.g = Math.max(0, theirs.g + (added ? 1 : -1));
    }
    rankMessage(state, hallStore(state), channelId, message);
}
async function recapTick(state, d, now) {
    const mem = memory(state);
    if (!mem.recapDirty?.size || now - (mem.recapSavedAt || 0) < RECAP_SAVE_MS) return;
    mem.recapSavedAt = now;
    const names = [...mem.recapDirty].filter(uid => state.accounts.has(uid));
    mem.recapDirty.clear();
    if (names.length) await d.saveAccountsNow(names);
}

async function bestRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    const hall = hallStore(state);
    const canRemove = item => item.author.toLowerCase() === uid || Boolean(d.isStaff?.(account.role));
    if (request.method === 'POST' && match[1]) {
        const body = await d.readJson(request);
        const item = hall.items.find(entry => entry.id === Number(body.id) && entry.channel === body.channel);
        if (!item) throw httpError(404, 'That one is already gone.');
        if (!canRemove(item)) throw httpError(403, 'Only the author or staff can take that down.');
        hall.items.splice(hall.items.indexOf(item), 1);
        state.extrasDirty = true;
        if (item.author.toLowerCase() !== uid) plus.recordAudit(state, { actor: account.username, action: 'removed from Best of Orbit', target: item.author, details: item.text.slice(0, 120) });
        d.sendJson(response, 200, { removed: true });
        return;
    }
    if (request.method !== 'GET' || match[1]) return false;
    const wanted = new URL(request.url || '/', 'http://localhost').searchParams.get('range');
    const range = Object.hasOwn(BEST_RANGES, wanted || '') ? wanted : 'week';
    const alive = hall.items.filter(item => hallItemAlive(state, item));
    if (alive.length !== hall.items.length) { hall.items = alive; state.extrasDirty = true; }
    const since = Date.now() - BEST_RANGES[range];
    const messages = alive
        .filter(item => item.at >= since && d.canAccessChannel(state, item.channel, uid)
            && !account.blockedUsers?.includes(item.author.toLowerCase()) && !state.accounts.get(item.author.toLowerCase())?.banned)
        .sort((a, b) => b.score - a.score || b.at - a.at)
        .slice(0, 20)
        .map(item => ({
            id: item.id, channel: item.channel, place: `#${d.channelDisplayName(state, item.channel)}`, author: item.author, text: item.text,
            createdAt: new Date(item.at).toISOString(), score: item.score, reactions: item.reactions, canRemove: canRemove(item),
            canOpen: Boolean(findMessage(state, d, uid, { channel: item.channel, id: item.id }))
        }));
    d.sendJson(response, 200, { range, messages, needed: HALL_MIN });
}

function recapFor(state, d, account, now) {
    const uid = userId(account);
    const mem = memory(state);
    const cached = mem.recaps.get(uid);
    if (cached && now - cached.at < 60000) return cached.recap;
    const keys = offset => Array.from({ length: 7 }, (_, i) => dayKey(now - (i + offset) * DAY_MS));
    const thisWeek = keys(0), lastWeek = keys(7);
    const sum = (person, week, field) => week.reduce((total, key) => total + (person.recap?.days?.[key]?.[field] || 0), 0);
    const { since, days } = recapDays(account);
    const hours = Array(24).fill(0);
    const channels = {}, friends = {};
    for (const key of thisWeek) {
        const day = days[key];
        if (!day) continue;
        for (const [hour, count] of Object.entries(day.h || {})) hours[hour] += count;
        for (const [id, count] of Object.entries(day.c || {})) bump(channels, id, count);
        for (const [name, count] of Object.entries(day.p || {})) bump(friends, name, count);
    }
    const first = map => Object.entries(map).sort((a, b) => b[1] - a[1])[0] || null;
    const channel = first(channels);
    const friend = first(Object.fromEntries(Object.entries(friends).filter(([name]) => state.accounts.has(name))));
    const messages = sum(account, thisWeek, 'm');
    const top = hallStore(state).items
        .filter(item => item.author.toLowerCase() === uid && item.at >= now - 7 * DAY_MS && hallItemAlive(state, item))
        .sort((a, b) => b.score - a.score)[0];
    const recap = {
        messages,
        previous: sum(account, lastWeek, 'm'),
        received: sum(account, thisWeek, 'r'),
        given: sum(account, thisWeek, 'g'),
        activeDays: thisWeek.filter(key => days[key]?.m).length,
        days: [...thisWeek].reverse().map(key => ({ day: key, messages: days[key]?.m || 0 })),
        rank: messages ? [...state.accounts.values()].filter(person => person !== account && !person.banned && sum(person, thisWeek, 'm') > messages).length + 1 : null,
        hours,
        channel: channel ? { name: d.channelDisplayName(state, channel[0]), count: channel[1] } : null,
        friend: friend ? { username: state.accounts.get(friend[0]).username, count: friend[1] } : null,
        top: top ? { text: top.text, score: top.score } : null,
        since
    };
    mem.recaps.set(uid, { at: now, recap });
    return recap;
}
async function recapRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    d.sendJson(response, 200, recapFor(state, d, account, Date.now()));
}

// ============================================================================
// HTTP + scheduler
// ============================================================================
const ROUTES = [
    [/^\/api\/kit$/, overviewRoute],
    [/^\/api\/kit\/saved$/, savedRoute],
    [/^\/api\/kit\/reminders(?:\/([a-f0-9]{12})\/(done|snooze))?$/, remindersRoute],
    [/^\/api\/kit\/notes$/, notesRoute],
    [/^\/api\/kit\/sidebar$/, sidebarRoute],
    [/^\/api\/kit\/alerts$/, alertsRoute],
    [/^\/api\/kit\/read-all$/, readAllRoute],
    [/^\/api\/kit\/date$/, dateRoute],
    [/^\/api\/kit\/wall(?:\/(clear))?$/, wallRoute],
    [/^\/api\/kit\/exchange(?:\/(trade))?$/, exchangeRoute],
    [/^\/api\/kit\/decoder$/, decoderRoute],
    [/^\/api\/kit\/best(?:\/(remove))?$/, bestRoute],
    [/^\/api\/kit\/recap$/, recapRoute]
];

async function handle(ctx) {
    const { pathname, response, account, deps: d } = ctx;
    if (pathname !== '/api/kit' && !pathname.startsWith('/api/kit/')) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    for (const [pattern, route] of ROUTES) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            d.sendJson(response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    d.sendJson(response, 404, { error: 'Not found.' });
    return true;
}

async function tick(state, d, now = Date.now()) {
    for (const step of [() => remindersTick(state, d, now), () => wallStore(state, now), () => advanceMarket(state, now), () => recapTick(state, d, now)]) {
        try {
            await step();
        } catch (error) {
            console.error(`Toolkit tick failed: ${error.message}`);
        }
    }
}

module.exports = {
    handle, tick, countMessage, countReaction, pushAlertWords, alertWordIn, kitOf, wallStore, wallBank, advanceMarket, stepPrice, markGuess, wordFor,
    WORDS, STOCKS, WALL_W, WALL_H, WALL_BANK, WALL_COLORS, EXCHANGE_TICK_MS, EXCHANGE_MAX_COST
};
