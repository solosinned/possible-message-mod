'use strict';

// The banner ad in the sidebar. An ad network's code runs whatever the network sends, so it never
// touches the page itself: it gets a page of its own (/ad-frame) inside a sandbox. In there it has no
// cookies, can't see Orbit, can't move the tab somewhere else and can't open anything without a click.
//
// Stored in extras.plus.banner: { mode, tester, code: { key, src, width, height }, reports }

const MODES = new Set(['off', 'me', 'all']);
const WIDTH = 160, HEIGHT = 300; // the only size that fits the sidebar
const DAY = 24 * 60 * 60 * 1000;
const MAX_REPORTS = 200;
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

function httpError(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
const userId = account => account.username.toLowerCase();
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const stored = state => (plainObject(state.extras?.plus?.banner) ? state.extras.plus.banner : null);

// Takes only the three things a banner needs out of the pasted code. The code itself is never kept or run.
function readCode(text) {
    const code = String(text || '');
    if (!/atOptions/.test(code)) throw httpError(400, 'That isn’t a banner code. Social Bar, Native Banner and Popunder codes can’t be used here.');
    const key = /['"]?key['"]?\s*:\s*['"]([a-f0-9]{32})['"]/i.exec(code)?.[1];
    const width = Number(/['"]?width['"]?\s*:\s*(\d+)/i.exec(code)?.[1]), height = Number(/['"]?height['"]?\s*:\s*(\d+)/i.exec(code)?.[1]);
    const source = /<script[^>]*\ssrc\s*=\s*["']\s*(?:https?:)?\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/[\w./-]*)["']/i.exec(code);
    if (!key || !source) throw httpError(400, 'Part of the code is missing. Use the Copy code button and paste all of it.');
    if (!source[2].includes(key)) throw httpError(400, 'The two halves of that code don’t belong together. Copy it again.');
    if (width !== WIDTH || height !== HEIGHT) throw httpError(400, `That banner is ${width || '?'}x${height || '?'}. Only ${WIDTH}x${HEIGHT} fits the sidebar.`);
    return { key, src: `https://${source[1].toLowerCase()}${source[2]}`, width, height };
}

// What one member's page needs to know: whether to show a banner at all.
function view(state, account) {
    const banner = stored(state);
    if (!banner?.code || !account) return null;
    if (banner.mode !== 'all' && !(banner.mode === 'me' && banner.tester === userId(account))) return null;
    const last = (banner.reports || []).filter(report => report.by === userId(account)).pop();
    if (last && Date.now() - last.at < DAY) return null; // they asked not to see it today
    return { width: banner.code.width, height: banner.code.height, test: banner.mode === 'me' };
}

function settings(state) {
    const banner = stored(state), since = Date.now() - 7 * DAY;
    return {
        mode: banner?.mode || 'off',
        code: banner?.code ? { host: new URL(banner.code.src).hostname, key: banner.code.key, width: banner.code.width, height: banner.code.height } : null,
        reports: (banner?.reports || []).filter(report => report.at > since).length
    };
}

// Tells open pages to show or drop the banner. Who gets which is worked out again when they ask.
async function save(ctx, next, action) {
    const { state, account, deps: d } = ctx, before = state.extras.plus.banner;
    state.extras.plus.banner = { mode: 'off', tester: null, code: null, reports: [], ...(before || {}), ...next };
    try { await d.saveExtras(state); } catch (error) {
        if (before) state.extras.plus.banner = before; else delete state.extras.plus.banner;
        throw error;
    }
    d.recordAudit?.(state, { actor: account.username, action, target: 'Banner ad' });
    d.liveSend(state, null, 'banner', { kind: 'changed' });
    return settings(state);
}

function requireDeveloper(account) {
    if (account.role !== 'developer') throw httpError(403, 'Only the developer can change the banner ad.');
}

const ROUTES = {
    'GET ': async ({ state, account }) => ({ banner: view(state, account) }),
    'GET settings': async ({ state, account }) => { requireDeveloper(account); return settings(state); },
    // New code always starts out where only the developer sees it.
    'POST code': async ctx => {
        requireDeveloper(ctx.account);
        return save(ctx, { code: readCode(ctx.body.code), mode: 'me', tester: userId(ctx.account) }, 'banner.code');
    },
    'POST mode': async ctx => {
        const { state, account, body } = ctx;
        requireDeveloper(account);
        if (!MODES.has(body.mode)) throw httpError(400, 'Pick who should see it.');
        if (body.mode !== 'off' && !stored(state)?.code) throw httpError(409, 'Paste your banner code first.');
        return save(ctx, { mode: body.mode, tester: userId(account) }, `banner.${body.mode}`);
    },
    // Hides it from that member for a day and lets the developer know.
    'POST report': async ({ state, account, deps: d }) => {
        const banner = stored(state);
        if (!view(state, account)) return { banner: null };
        const before = banner.reports || [];
        banner.reports = [...before, { by: userId(account), at: Date.now() }].slice(-MAX_REPORTS);
        try { await d.saveExtras(state); } catch (error) { banner.reports = before; throw error; }
        const developers = [...state.accounts.values()].filter(item => item.role === 'developer' && item !== account).map(userId);
        if (developers.length) d.liveSend(state, developers, 'banner', { kind: 'report', by: account.username });
        return { banner: null };
    }
};

async function handle(ctx) {
    const { pathname, request, response, account, deps: d } = ctx;
    const match = /^\/api\/banner(?:\/([a-z]+))?$/.exec(pathname);
    if (!match) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    const route = ROUTES[`${request.method} ${match[1] || ''}`];
    if (!route) { d.sendJson(response, 404, { error: 'Not found.' }); return true; }
    try {
        const body = request.method === 'POST' ? await d.readJson(request) : {};
        d.sendJson(response, 200, await route({ ...ctx, body }));
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

// Says whether an ad turned up, so the sidebar can close the gap when there isn't one.
const WATCHER = `(() => {
    let told = false, failed = false, tries = 0;
    const tell = word => { if (told) return; told = true; parent.postMessage({ orbitAd: word }, '*'); };
    addEventListener('error', event => { failed = true; if (event.target?.tagName === 'SCRIPT') tell('blocked'); }, true);
    const look = () => {
        const there = [...document.querySelectorAll('body *')].some(item => !/^(SCRIPT|STYLE|LINK|META|NOSCRIPT)$/.test(item.tagName) && item.offsetWidth > 20 && item.offsetHeight > 20);
        if (there) tell('shown');
        else if (++tries > 24) tell(failed ? 'broken' : 'empty');
        else setTimeout(look, 500);
    };
    addEventListener('DOMContentLoaded', look);
})();`;

function framePage({ key, src, width, height }) {
    const options = JSON.stringify({ key, format: 'iframe', height, width, params: {} });
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Ad</title><base target="_blank">
<style>html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}</style>
<script>${WATCHER}</script></head><body><script>atOptions = ${options};</script>
<script data-cfasync="false" src="${src}"></script></body></html>`;
}

// The sandbox is in the headers too, so opening this address by itself is locked down just the same.
function serveFrame({ request, response, pathname, state }) {
    if (pathname !== '/ad-frame' || (request.method !== 'GET' && request.method !== 'HEAD')) return false;
    const banner = stored(state), on = banner?.code && banner.mode !== 'off';
    const body = on ? framePage(banner.code) : '';
    response.setHeader('X-Frame-Options', 'SAMEORIGIN');
    response.setHeader('Content-Security-Policy', `sandbox ${SANDBOX}; default-src 'none'; script-src https: 'unsafe-inline' 'unsafe-eval'; style-src https: 'unsafe-inline'; img-src https: data: blob:; media-src https: data: blob:; font-src https: data:; connect-src https:; frame-src https: data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`);
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), clipboard-read=(), clipboard-write=(), fullscreen=()');
    response.writeHead(on ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(request.method === 'HEAD' ? undefined : body);
    return true;
}

module.exports = { handle, serveFrame, view, settings, readCode, SANDBOX };
