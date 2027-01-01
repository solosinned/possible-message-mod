// The banner ad: what code it takes, who sees it, and that the ad's page stays locked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const ads = require('../orbit-ads.js');

const PASSWORD = 'safe-password-123';
const KEY = '0123456789abcdef0123456789abcdef';
const code = ({ key = KEY, width = 160, height = 300, src = `https://ads.example/22/${KEY}` } = {}) => `<script>
  atOptions = {
    'key' : '${key}',
    'format' : 'iframe',
    'height' : ${height},
    'width' : ${width},
    'params' : {}
  };
</script>
<script data-cfasync="false" src="${src}"></script>`;

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-banner-'));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(async () => {
        await new Promise(resolve => server.close(() => resolve()));
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}
async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD }) });
    assert.equal(response.status, 201, `register ${username}`);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const call = async (method, url, body) => {
        const answer = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: answer.status, json: await answer.json().catch(() => null) };
    };
    return { get: url => call('GET', url), post: (url, body = {}) => call('POST', url, body) };
}

test('only a whole 160x300 banner code is taken, and nothing else in it survives', () => {
    assert.deepEqual(ads.readCode(code()), { key: KEY, src: `https://ads.example/22/${KEY}`, width: 160, height: 300 });
    assert.equal(ads.readCode(code({ src: `//ads.example/${KEY}/invoke.js` })).src, `https://ads.example/${KEY}/invoke.js`);
    assert.equal(ads.readCode(code({ src: `http://ads.example/${KEY}/invoke.js` })).src, `https://ads.example/${KEY}/invoke.js`);
    assert.throws(() => ads.readCode(code({ width: 300, height: 250 })), /Only 160x300 fits/);
    assert.throws(() => ads.readCode(code().split('<script data')[0]), /Part of the code is missing/);
    assert.throws(() => ads.readCode(code({ src: 'https://ads.example/22/somethingelse' })), /don’t belong together/);
    // A Social Bar or popunder code is one script tag with no banner settings.
    assert.throws(() => ads.readCode(`<script src="https://ads.example/${KEY}.js"></script>`), /isn’t a banner code/);
    assert.throws(() => ads.readCode(''), /isn’t a banner code/);
    for (const src of [`https://ads.example/${KEY}"><script>alert(1)</script>`, `https://ads.example/${KEY}?x=</script>`, `javascript:alert('${KEY}')`, `https://user@ads.example/${KEY}`]) {
        assert.doesNotMatch((() => { try { return ads.readCode(code({ src })).src; } catch { return ''; } })(), /[<>"'?@]/, src);
    }
});

test('new code is only shown to the developer until they turn it on for everyone', async t => {
    const { baseUrl, state } = await startServer(t);
    const [dev, ana] = [await join(baseUrl, 'Dev'), await join(baseUrl, 'Ana')];
    state.accounts.get('dev').role = 'developer';

    assert.equal((await fetch(`${baseUrl}/ad-frame`)).status, 404, 'nothing to serve yet');
    assert.equal((await ana.get('/api/banner/settings')).status, 403);
    assert.equal((await ana.post('/api/banner/code', { code: code() })).status, 403);
    assert.equal((await ana.post('/api/banner/mode', { mode: 'all' })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/banner`)).status, 401);
    assert.equal((await dev.post('/api/banner/mode', { mode: 'all' })).status, 409, 'no code yet');
    assert.equal((await dev.post('/api/banner/code', { code: 'hello' })).status, 400);

    const saved = await dev.post('/api/banner/code', { code: code() });
    assert.deepEqual(saved.json, { mode: 'me', code: { host: 'ads.example', key: KEY, width: 160, height: 300 }, reports: 0 });
    assert.deepEqual((await dev.get('/api/kit')).json.banner, { width: 160, height: 300, test: true });
    assert.equal((await ana.get('/api/kit')).json.banner, null);

    assert.equal((await dev.post('/api/banner/mode', { mode: 'sometimes' })).status, 400);
    assert.equal((await dev.post('/api/banner/mode', { mode: 'all' })).json.mode, 'all');
    assert.deepEqual((await ana.get('/api/banner')).json.banner, { width: 160, height: 300, test: false });
    // Replacing the code goes back to testing, so new code is never live by accident.
    assert.equal((await dev.post('/api/banner/code', { code: code() })).json.mode, 'me');
    assert.equal((await ana.get('/api/banner')).json.banner, null);

    await dev.post('/api/banner/mode', { mode: 'all' });
    assert.equal((await ana.post('/api/banner/report')).json.banner, null);
    assert.equal((await ana.get('/api/banner')).json.banner, null, 'hidden for whoever reported it');
    await ana.post('/api/banner/report');
    assert.equal((await dev.get('/api/banner/settings')).json.reports, 1, 'counted once');
    state.extras.plus.banner.reports[0].at -= 25 * 60 * 60 * 1000;
    assert.ok((await ana.get('/api/banner')).json.banner, 'back the next day');

    await dev.post('/api/banner/mode', { mode: 'off' });
    assert.equal((await dev.get('/api/banner')).json.banner, null);
    assert.equal((await fetch(`${baseUrl}/ad-frame`)).status, 404);
});

test('a failed save changes nothing', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Dev');
    state.accounts.get('dev').role = 'developer';
    await dev.post('/api/banner/code', { code: code() });
    const real = state.nexusDeps.saveExtras;
    state.nexusDeps.saveExtras = async () => { throw new Error('disk full'); };
    assert.equal((await dev.post('/api/banner/mode', { mode: 'all' })).status, 500);
    state.nexusDeps.saveExtras = real;
    assert.equal((await dev.get('/api/banner/settings')).json.mode, 'me');
});

test('the ad’s page is sandboxed by its own headers, and nothing else on the site can be framed', async t => {
    const { baseUrl, state } = await startServer(t);
    const dev = await join(baseUrl, 'Dev');
    state.accounts.get('dev').role = 'developer';
    await dev.post('/api/banner/code', { code: code() });
    const frame = await fetch(`${baseUrl}/ad-frame`), policy = frame.headers.get('content-security-policy');
    assert.equal(frame.status, 200);
    const sandbox = /(?:^|;)\s*sandbox ([^;]*)/.exec(policy)[1].split(' ');
    assert.deepEqual(sandbox, ['allow-scripts', 'allow-popups', 'allow-popups-to-escape-sandbox'], 'no same-origin, no moving the page, no downloads');
    assert.match(policy, /frame-ancestors 'self'/);
    assert.equal(frame.headers.get('set-cookie'), null);
    assert.match(frame.headers.get('permissions-policy'), /camera=\(\), microphone=\(\)/);
    const html = await frame.text();
    assert.ok(html.includes(`src="https://ads.example/22/${KEY}"`));

    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.doesNotMatch(page.headers.get('content-security-policy'), /ads\.example/);
    // The page asks for the same lock, in case a browser ignores the header.
    assert.ok((await page.text()).includes(`frame.setAttribute('sandbox', '${ads.SANDBOX}')`));
});
