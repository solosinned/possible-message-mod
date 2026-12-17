const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const mirrors = require('../orbit-mirrors.js');

const PASSWORD = 'safe-password-123';
const DAY_MS = 24 * 60 * 60 * 1000;

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-mirrors-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null
    });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, port: server.address().port, state };
}

async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    return async (method, url, payload) => {
        const result = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: method === 'POST' ? JSON.stringify(payload || {}) : undefined
        });
        return { status: result.status, json: await result.json() };
    };
}

// fetch() won't let us pick the Host header, so use http.request.
function getWithHost(port, host) {
    return new Promise((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port, path: '/', headers: { Host: host } }, response => {
            let body = '';
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body }));
        });
        request.on('error', reject);
        request.end();
    });
}

test('members can make three mirror links in a rolling week', async t => {
    process.env.MIRROR_DOMAIN = 'esakura.lol';
    t.after(() => { delete process.env.MIRROR_DOMAIN; });
    const { baseUrl, state } = await startServer(t);
    const api = await join(baseUrl, 'Alice');

    const empty = await api('GET', '/api/mirrors');
    assert.equal(empty.status, 200);
    assert.deepEqual([empty.json.remaining, empty.json.limit, empty.json.links.length], [3, 3, 0]);

    for (let left = 2; left >= 0; left -= 1) {
        const made = await api('POST', '/api/mirrors');
        assert.equal(made.status, 200);
        assert.equal(made.json.remaining, left);
        assert.match(made.json.links[0].url, /^https:\/\/[a-z][a-z2-9]{7}\.esakura\.lol\/$/);
    }
    const labels = state.accounts.get('alice').mirrorLinks.map(link => link.label);
    assert.equal(new Set(labels).size, 3, 'every link is different');

    const blocked = await api('POST', '/api/mirrors');
    assert.equal(blocked.status, 429);
    assert.ok(blocked.json.nextAvailableAt > Date.now() + 6 * DAY_MS);

    // Once the oldest link is over a week old, one slot frees up.
    const links = state.accounts.get('alice').mirrorLinks;
    links[links.length - 1].createdAt = Date.now() - 8 * DAY_MS;
    const after = await api('GET', '/api/mirrors');
    assert.equal(after.json.remaining, 1);
    assert.equal(after.json.nextAvailableAt, null);
    assert.equal((await api('POST', '/api/mirrors')).status, 200);
    assert.equal((await api('POST', '/api/mirrors')).status, 429);
});

test('serves generated mirror hosts and rejects made-up ones', async t => {
    process.env.MIRROR_DOMAIN = 'esakura.lol';
    t.after(() => { delete process.env.MIRROR_DOMAIN; });
    const { baseUrl, port, state } = await startServer(t);
    const api = await join(baseUrl, 'Bob');
    const made = await api('POST', '/api/mirrors');
    const host = new URL(made.json.links[0].url).host;

    assert.equal((await getWithHost(port, host)).status, 200);
    assert.equal((await getWithHost(port, host.toUpperCase())).status, 200, 'hosts are case-insensitive');
    assert.equal((await getWithHost(port, 'esakura.lol')).status, 200, 'main domain is untouched');
    assert.equal((await getWithHost(port, 'www.esakura.lol')).status, 200);
    assert.equal((await getWithHost(port, 'example.up.railway.app')).status, 200, 'other hosts are untouched');

    const unknown = await getWithHost(port, 'notreal99.esakura.lol');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body, /mirror link doesn’t exist/);

    state.accounts.get('bob').banned = true;
    assert.equal((await getWithHost(port, host)).status, 404, 'a banned member’s mirrors stop working');
});

test('picks among several configured domains and keeps one weekly cap across them', async t => {
    process.env.MIRROR_DOMAINS = 'esakura.lol=Main, esakura.pages.dev=Cloudflare';
    t.after(() => { delete process.env.MIRROR_DOMAINS; });
    const { baseUrl, port, state } = await startServer(t);
    const api = await join(baseUrl, 'Dana');

    const info = await api('GET', '/api/mirrors');
    assert.deepEqual(info.json.domains, [
        { domain: 'esakura.lol', label: 'Main' },
        { domain: 'esakura.pages.dev', label: 'Cloudflare' }
    ]);

    const made = await api('POST', '/api/mirrors', { domain: 'esakura.pages.dev' });
    assert.equal(made.status, 200);
    assert.match(made.json.links[0].url, /^https:\/\/[a-z][a-z2-9]{7}\.esakura\.pages\.dev\/$/);
    assert.equal(made.json.links[0].label, 'Cloudflare');

    // An unknown or missing domain falls back to the first configured one.
    const fallback = await api('POST', '/api/mirrors', { domain: 'evil.example' });
    assert.match(fallback.json.links[0].url, /\.esakura\.lol\/$/);
    assert.equal(made.json.remaining, 2);
    assert.equal(fallback.json.remaining, 1);

    // The cap is shared across domains: a third link, then blocked.
    assert.equal((await api('POST', '/api/mirrors', { domain: 'esakura.pages.dev' })).status, 200);
    assert.equal((await api('POST', '/api/mirrors')).status, 429);

    // Both domains' generated hosts are served; made-up ones on either 404.
    const hosts = state.accounts.get('dana').mirrorLinks.map(link => `${link.label}.${link.domain}`);
    for (const host of hosts) assert.equal((await getWithHost(port, host)).status, 200);
    assert.equal((await getWithHost(port, 'nope12ab.esakura.pages.dev')).status, 404);
    assert.equal((await getWithHost(port, 'esakura.pages.dev')).status, 200, 'a mirror domain root is untouched');
});

test('reports mirror links as off when no mirror domain is configured', async t => {
    process.env.MIRROR_DOMAIN = '';
    t.after(() => { delete process.env.MIRROR_DOMAIN; });
    const { baseUrl } = await startServer(t);
    const api = await join(baseUrl, 'Cara');
    assert.equal((await api('GET', '/api/mirrors')).json.enabled, false);
    assert.equal((await api('POST', '/api/mirrors')).status, 503);
    assert.equal(mirrors.mirrorMatch('abc.esakura.lol', mirrors.mirrorDomains()), null);
});

test('requires sign-in to see or make mirror links', async t => {
    const { baseUrl } = await startServer(t);
    assert.equal((await fetch(`${baseUrl}/api/mirrors`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/mirrors`, { method: 'POST', body: '{}' })).status, 401);
});
