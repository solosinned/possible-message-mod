'use strict';

// Mirror links.
//
// A mirror is a random subdomain (k3x9q2ab.esakura.lol) of one of the mirror
// domains this server is configured for. It serves the same site under a
// different address, for members whose network blocks the main one. Each
// mirror domain has a wildcard DNS record (*.esakura.lol) pointing here, so any
// subdomain would reach us; only generated ones are served, everything else
// under a mirror domain gets a 404. A member picks which domain to mint on and
// can make MIRROR_LIMIT links in any rolling MIRROR_WINDOW_MS, counted across
// all domains together.
//
// Configure with MIRROR_DOMAINS: a comma-separated list, each entry a bare
// domain or "domain=Label" (esakura.lol=Main,esakura.pages.dev=Cloudflare).
// MIRROR_DOMAIN (a single domain) is still read for older setups. Empty turns
// the feature off.

const crypto = require('node:crypto');

const MIRROR_LIMIT = 3;
const MIRROR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const LINKS_KEPT = 12;
const LABEL_LENGTH = 8;
const LABEL_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
// Subdomains a mirror must never take, so they stay free for real services.
const RESERVED_LABELS = new Set(['www', 'api', 'app', 'mail', 'smtp', 'admin', 'status', 'cdn', 'static', 'staging', 'dev']);
const DOMAIN_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const LABEL_PATTERN = /^[a-z][a-z0-9-]*$/;

// Parses MIRROR_DOMAINS / MIRROR_DOMAIN into [{ domain, label }], in order,
// without duplicate domains. An invalid entry is skipped.
function mirrorDomains() {
    const raw = String(process.env.MIRROR_DOMAINS ?? process.env.MIRROR_DOMAIN ?? 'esakura.lol');
    const seen = new Set();
    const domains = [];
    for (const entry of raw.split(',')) {
        const [domainPart, ...labelParts] = entry.split('=');
        const domain = domainPart.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
        if (!DOMAIN_PATTERN.test(domain) || seen.has(domain)) continue;
        seen.add(domain);
        const label = labelParts.join('=').trim();
        domains.push({ domain, label: label || domain });
    }
    return domains;
}

function hostName(request) {
    return String(request.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

// For a host, the mirror domain it is a single-label subdomain of, with that
// label, or null when the host isn't a mirror of any configured domain (the
// main domains, www, localhost, a *.railway.app address, a deeper subdomain).
function mirrorMatch(host, domains = mirrorDomains()) {
    for (const entry of domains) {
        if (!host.endsWith(`.${entry.domain}`)) continue;
        const label = host.slice(0, -entry.domain.length - 1);
        if (LABEL_PATTERN.test(label) && !RESERVED_LABELS.has(label)) return { domain: entry.domain, label };
    }
    return null;
}

// Back-compat: links saved before multi-domain support have no `domain`.
function storedLinks(account, domains = mirrorDomains()) {
    const fallback = domains[0]?.domain || '';
    return (Array.isArray(account?.mirrorLinks) ? account.mirrorLinks : [])
        .filter(link => link && typeof link.label === 'string' && Number.isFinite(link.createdAt))
        .map(link => ({ label: link.label, domain: typeof link.domain === 'string' ? link.domain : fallback, createdAt: link.createdAt }));
}

// `${label}.${domain}` -> lowercased username, rebuilt after any change.
function index(state) {
    if (!state.mirrorIndex) {
        state.mirrorIndex = new Map();
        for (const [key, account] of state.accounts) {
            for (const link of storedLinks(account)) state.mirrorIndex.set(`${link.label}.${link.domain}`, key);
        }
    }
    return state.mirrorIndex;
}

function invalidate(state) {
    state.mirrorIndex = null;
}

// False only for a subdomain of a mirror domain that nobody generated, or one
// whose owner has since been banned. Everything else (main domains, other
// hosts) is served as usual.
function isServedHost(state, request) {
    const match = mirrorMatch(hostName(request));
    if (!match) return true;
    const owner = state.accounts.get(index(state).get(`${match.label}.${match.domain}`));
    return Boolean(owner && !owner.banned);
}

function summary(account, now = Date.now()) {
    const domains = mirrorDomains();
    const links = storedLinks(account, domains).sort((a, b) => b.createdAt - a.createdAt);
    const recent = links.filter(link => now - link.createdAt < MIRROR_WINDOW_MS);
    const remaining = Math.max(0, MIRROR_LIMIT - recent.length);
    const oldestRecent = recent.length ? Math.min(...recent.map(link => link.createdAt)) : null;
    const labelFor = domain => domains.find(entry => entry.domain === domain)?.label || domain;
    return {
        enabled: domains.length > 0,
        limit: MIRROR_LIMIT,
        windowDays: MIRROR_WINDOW_MS / (24 * 60 * 60 * 1000),
        remaining,
        nextAvailableAt: remaining > 0 || oldestRecent === null ? null : oldestRecent + MIRROR_WINDOW_MS,
        domains: domains.map(entry => ({ domain: entry.domain, label: entry.label })),
        links: links.map(link => ({ url: `https://${link.label}.${link.domain}/`, domain: link.domain, label: labelFor(link.domain), createdAt: link.createdAt }))
    };
}

function newLabel(state, domain) {
    const taken = index(state);
    for (;;) {
        const bytes = crypto.randomBytes(LABEL_LENGTH);
        let label = '';
        for (const byte of bytes) label += LABEL_ALPHABET[byte % LABEL_ALPHABET.length];
        // Labels start with a letter so they never look like a number or IP part.
        if (/^[a-z]/.test(label) && !taken.has(`${label}.${domain}`) && !RESERVED_LABELS.has(label)) return label;
    }
}

// Makes a link on the chosen domain (or the first configured one) and saves it.
// Throws an error with .status when the member is out of links or the feature
// isn't configured.
async function generate(state, account, saveFields, requestedDomain, now = Date.now()) {
    const domains = mirrorDomains();
    if (!domains.length) throw Object.assign(new Error('Mirror links aren’t set up on this server.'), { status: 503 });
    const domain = domains.find(entry => entry.domain === requestedDomain)?.domain || domains[0].domain;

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
        const link = { label: newLabel(state, domain), domain, createdAt: now };
        const mirrorLinks = [link, ...storedLinks(account, domains)].sort((a, b) => b.createdAt - a.createdAt).slice(0, LINKS_KEPT);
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
    mirrorDomains,
    mirrorMatch,
    isServedHost,
    summary,
    generate,
    invalidate,
    notFoundPage
};
