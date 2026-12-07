'use strict';

// Mirror links.
//
// A mirror is a random subdomain of MIRROR_DOMAIN (k3x9q2ab.esakura.lol) that
// serves the same site, for members whose network blocks the main address.
// DNS has a wildcard record (*.esakura.lol) pointing at this server, so any
// subdomain would reach us; only generated ones are served; everything else
// under the mirror domain gets a 404. Each member can make MIRROR_LIMIT links
// in any rolling MIRROR_WINDOW_MS.

const crypto = require('node:crypto');

const MIRROR_LIMIT = 3;
const MIRROR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const LINKS_KEPT = 12;
const LABEL_LENGTH = 8;
const LABEL_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
// Subdomains a mirror must never take, so they stay free for real services.
const RESERVED_LABELS = new Set(['www', 'api', 'app', 'mail', 'smtp', 'admin', 'status', 'cdn', 'static', 'staging', 'dev']);

function mirrorDomain() {
    const value = String(process.env.MIRROR_DOMAIN ?? 'esakura.lol').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ? value : '';
}

function hostName(request) {
    return String(request.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

// The mirror label in this request's host, or null when the host isn't a
// mirror (the main domain, www, localhost, a *.railway.app address...).
function mirrorLabel(request, domain = mirrorDomain()) {
    if (!domain) return null;
    const host = hostName(request);
    if (!host.endsWith(`.${domain}`)) return null;
    const label = host.slice(0, -domain.length - 1);
    if (label === 'www') return null;
    return label;
}

function storedLinks(account) {
    return Array.isArray(account?.mirrorLinks)
        ? account.mirrorLinks.filter(link => link && typeof link.label === 'string' && Number.isFinite(link.createdAt))
        : [];
}

// label -> lowercased username, rebuilt after any change.
function index(state) {
    if (!state.mirrorIndex) {
        state.mirrorIndex = new Map();
        for (const [key, account] of state.accounts) {
            for (const link of storedLinks(account)) state.mirrorIndex.set(link.label, key);
        }
    }
    return state.mirrorIndex;
}

function invalidate(state) {
    state.mirrorIndex = null;
}

// False only for a subdomain of the mirror domain that nobody generated, or
// one whose owner has since been banned.
function isServedHost(state, request) {
    const label = mirrorLabel(request);
    if (label === null) return true;
    const owner = state.accounts.get(index(state).get(label));
    return Boolean(owner && !owner.banned);
}

function summary(account, now = Date.now()) {
    const domain = mirrorDomain();
    const links = storedLinks(account).sort((a, b) => b.createdAt - a.createdAt);
    const recent = links.filter(link => now - link.createdAt < MIRROR_WINDOW_MS);
    const remaining = Math.max(0, MIRROR_LIMIT - recent.length);
    const oldestRecent = recent.length ? Math.min(...recent.map(link => link.createdAt)) : null;
    return {
        enabled: Boolean(domain),
        limit: MIRROR_LIMIT,
        windowDays: MIRROR_WINDOW_MS / (24 * 60 * 60 * 1000),
        remaining,
        nextAvailableAt: remaining > 0 || oldestRecent === null ? null : oldestRecent + MIRROR_WINDOW_MS,
        links: domain ? links.map(link => ({ url: `https://${link.label}.${domain}/`, createdAt: link.createdAt })) : []
    };
}

function newLabel(state) {
    const taken = index(state);
    for (;;) {
        const bytes = crypto.randomBytes(LABEL_LENGTH);
        let label = '';
        for (const byte of bytes) label += LABEL_ALPHABET[byte % LABEL_ALPHABET.length];
        // Labels start with a letter so they never look like a number or IP part.
        if (/^[a-z]/.test(label) && !taken.has(label) && !RESERVED_LABELS.has(label)) return label;
    }
}

// Makes a link for the account and saves it. Throws an error with .status
// when the member is out of links or the feature isn't configured.
async function generate(state, account, saveFields, now = Date.now()) {
    if (!mirrorDomain()) throw Object.assign(new Error('Mirror links aren’t set up on this server.'), { status: 503 });
    state.mirrorPending ||= new Set();
    const key = account.username.toLowerCase();
    if (state.mirrorPending.has(key)) throw Object.assign(new Error('Already making a link. Try again in a moment.'), { status: 429 });
    state.mirrorPending.add(key);
    try {
        const current = summary(account, now);
        if (current.remaining <= 0) {
            throw Object.assign(new Error(`You can make ${MIRROR_LIMIT} mirror links a week. You’ve used them all for now.`), {
                status: 429,
                nextAvailableAt: current.nextAvailableAt
            });
        }
        const link = { label: newLabel(state), createdAt: now };
        const mirrorLinks = [link, ...storedLinks(account)].sort((a, b) => b.createdAt - a.createdAt).slice(0, LINKS_KEPT);
        await saveFields(account, { mirrorLinks });
        invalidate(state);
        return summary(account, now);
    } finally {
        state.mirrorPending.delete(key);
    }
}

function notFoundPage() {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>Link not found</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#16171a;color:#e7e7ea;'
        + 'font:15px/1.5 system-ui,sans-serif;text-align:center;padding:24px}p{color:#a4a5ad}</style></head>'
        + '<body><main><h1>This mirror link doesn’t exist</h1><p>Ask the person who shared it for a new one.</p></main></body></html>';
}

module.exports = {
    MIRROR_LIMIT,
    MIRROR_WINDOW_MS,
    mirrorDomain,
    mirrorLabel,
    isServedHost,
    summary,
    generate,
    invalidate,
    notFoundPage
};
