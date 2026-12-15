const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatState, createChatServer } = require('../bot.js');
const chrome = require('../orbit-chrome.js');

const PASSWORD = 'safe-password-123';

async function startServer(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-chrome-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

function client(baseUrl, cookie) {
    const call = async (method, url, body) => {
        const response = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await response.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        return { status: response.status, json };
    };
    return {
        get: url => call('GET', url),
        post: (url, body = {}) => call('POST', url, body),
        del: (url, body = {}) => call('DELETE', url, body)
    };
}

async function join(baseUrl, username) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: PASSWORD })
    });
    assert.equal(response.status, 201, `register ${username}`);
    return client(baseUrl, response.headers.get('set-cookie').split(';')[0]);
}

test('ripperdoc: request → sell → own → equip → buff; non-dev cannot sell', async t => {
    const { baseUrl, state } = await startServer(t);
    const doc = await join(baseUrl, 'Solosinned'); // developer by name
    const mia = await join(baseUrl, 'Mia');
    state.accounts.get('mia').xp = 100000;

    assert.equal((await doc.get('/api/chrome')).json.ripperdoc, true, 'developer is the ripperdoc');
    assert.equal((await mia.get('/api/chrome')).json.ripperdoc, false, 'member is not');

    // Mia asks for a Combat OS (1500 XP, +15% damage).
    let res = await mia.post('/api/chrome/request', { id: 'combat-os' });
    assert.equal(res.status, 200);
    assert.equal(res.json.request.id, 'combat-os');

    // The ripperdoc sees the pending request.
    const docView = (await doc.get('/api/chrome')).json;
    assert.equal(docView.requests.length, 1);
    assert.equal(docView.requests[0].username, 'Mia');

    // A member cannot approve sales.
    assert.equal((await mia.post('/api/chrome/ripperdoc', { username: 'Mia', action: 'approve' })).status, 403);

    // The ripperdoc sells it. XP is deducted and the implant is owned.
    res = await doc.post('/api/chrome/ripperdoc', { username: 'Mia', action: 'approve' });
    assert.equal(res.status, 200);
    assert.equal(res.json.requests.length, 0);
    const account = state.accounts.get('mia');
    assert.equal(account.spentXp, 1500, 'charged the price');
    assert.ok(account.chrome.owned.includes('combat-os'), 'now owned');

    // Equip it and the damage buff shows up.
    res = await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: 'combat-os' });
    assert.equal(res.status, 200);
    assert.equal(res.json.buffs.damage, 1.15);
    assert.equal(Math.round(chrome.combatBuffs(account).power * 100) / 100, 1.15);

    // Unequip clears it.
    res = await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: null });
    assert.equal(res.json.buffs.damage, 1);
});

test('cannot request what you cannot afford, a bad slot, or an implant you do not own', async t => {
    const { baseUrl, state } = await startServer(t);
    await join(baseUrl, 'Solosinned');
    const mia = await join(baseUrl, 'Mia');
    state.accounts.get('mia').xp = 100; // broke

    assert.equal((await mia.post('/api/chrome/request', { id: 'combat-os' })).status, 400, 'too poor');
    assert.equal((await mia.post('/api/chrome/request', { id: 'nope' })).status, 404, 'no such implant');
    assert.equal((await mia.post('/api/chrome/equip', { slot: 'frontalCortex', id: 'combat-os' })).status, 400, 'wrong slot');
    assert.equal((await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: 'combat-os' })).status, 403, 'not owned');
});

test('overloading on chrome flips buffs into nerfs (cyberpsychosis)', async t => {
    const { baseUrl, state } = await startServer(t);
    const doc = await join(baseUrl, 'Solosinned');
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');

    // The ripperdoc gifts a pile of heavy implants (free), then Mia equips them all.
    const heavy = ['synapse-burner', 'berserk-os', 'bio-plating', 'subdermal-armor', 'nerve-booster', 'adrenal-core', 'hydraulic-arms'];
    for (const id of heavy) {
        assert.equal((await doc.post('/api/chrome/ripperdoc', { username: 'Mia', id, action: 'gift' })).status, 200, `gift ${id}`);
    }
    const slotOf = { 'synapse-burner': 'frontalCortex', 'berserk-os': 'operatingSystem', 'bio-plating': 'skeleton', 'subdermal-armor': 'integumentarySystem', 'nerve-booster': 'nervousSystem', 'adrenal-core': 'circulatorySystem', 'hydraulic-arms': 'arms' };
    let summary;
    for (const id of heavy) summary = (await mia.post('/api/chrome/equip', { slot: slotOf[id], id })).json;

    assert.ok(summary.capacityUsed > summary.capacityLimit, 'over the load limit');
    assert.ok(summary.psycho >= summary.psychoLimit, 'maxed cyberpsychosis');
    assert.equal(summary.status.level, 'cyberpsycho');
    // Each of these implants is a buff on its own, but stacked they curdle below 1.
    const buffs = chrome.combatBuffs(account);
    assert.ok(buffs.power < 1, `damage nerfed, got ${buffs.power}`);
    assert.ok(buffs.hp < 1, `health nerfed, got ${buffs.hp}`);

    // Stripping most of it back out pulls you out of cyberpsychosis.
    for (const slot of ['skeleton', 'integumentarySystem', 'nervousSystem', 'circulatorySystem', 'arms']) {
        await mia.post('/api/chrome/equip', { slot, id: null });
    }
    const after = (await mia.get('/api/chrome')).json.me;
    assert.notEqual(after.status.level, 'cyberpsycho', 'recovered');
    assert.ok(chrome.combatBuffs(account).power >= 1, 'buffs healthy again');
});

test('the ripperdoc (developer) is immune: stack everything, buffs never curdle', async t => {
    const { baseUrl, state } = await startServer(t);
    const doc = await join(baseUrl, 'Solosinned'); // developer by name
    const account = state.accounts.get('solosinned');

    // Gift (to self) and equip the same heavy pile that sent Mia cyberpsycho.
    const heavy = ['synapse-burner', 'berserk-os', 'bio-plating', 'subdermal-armor', 'nerve-booster', 'adrenal-core', 'hydraulic-arms'];
    for (const id of heavy) {
        assert.equal((await doc.post('/api/chrome/ripperdoc', { username: 'Solosinned', id, action: 'gift' })).status, 200, `gift ${id}`);
    }
    const slotOf = { 'synapse-burner': 'frontalCortex', 'berserk-os': 'operatingSystem', 'bio-plating': 'skeleton', 'subdermal-armor': 'integumentarySystem', 'nerve-booster': 'nervousSystem', 'adrenal-core': 'circulatorySystem', 'hydraulic-arms': 'arms' };
    let summary;
    for (const id of heavy) summary = (await doc.post('/api/chrome/equip', { slot: slotOf[id], id })).json;

    assert.ok(summary.capacityUsed > summary.capacityLimit, 'the dev is still over the raw load limit');
    assert.equal(summary.immune, true, 'flagged immune');
    assert.equal(summary.status.level, 'stable', 'never shows cyberpsychosis');
    // Every buff stays at or above full strength — no nerf.
    const buffs = chrome.combatBuffs(account);
    assert.ok(buffs.power > 1, `damage still buffed, got ${buffs.power}`);
    assert.ok(buffs.hp > 1, `health still buffed, got ${buffs.hp}`);
    assert.ok(chrome.xpMultiplier(state, account) >= 1, 'xp not nerfed');
});

test('a lone XP implant raises message XP; the ripperdoc can revoke chrome', async t => {
    const { baseUrl, state } = await startServer(t);
    const doc = await join(baseUrl, 'Solosinned');
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');

    await doc.post('/api/chrome/ripperdoc', { username: 'Mia', id: 'neural-overclock', action: 'gift' });
    assert.equal((await mia.post('/api/chrome/equip', { slot: 'frontalCortex', id: 'neural-overclock' })).status, 200);
    assert.equal(Math.round(chrome.xpMultiplier(state, account) * 100) / 100, 1.12);

    // Ripperdoc pulls it back out.
    assert.equal((await doc.post('/api/chrome/ripperdoc', { username: 'Mia', id: 'neural-overclock', action: 'revoke' })).status, 200);
    assert.ok(!account.chrome.owned.includes('neural-overclock'), 'removed from owned');
    assert.equal(chrome.xpMultiplier(state, account), 1, 'buff gone');
});

test('stacking the same implant up to three times multiplies its buff and its strain', async t => {
    const { baseUrl, state } = await startServer(t);
    const doc = await join(baseUrl, 'Solosinned');
    const mia = await join(baseUrl, 'Mia');
    const account = state.accounts.get('mia');

    // Gift Mia a Combat OS (+15% damage) and equip a single stack.
    await doc.post('/api/chrome/ripperdoc', { username: 'Mia', id: 'combat-os', action: 'gift' });
    let res = (await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: 'combat-os' })).json;
    assert.equal(res.stacks.operatingSystem, 1, 'defaults to one stack');
    const damage1 = res.buffs.damage;
    const load1 = res.capacityUsed;

    // Stack it to three: buff and load both scale up.
    res = (await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: 'combat-os', count: 3 })).json;
    assert.equal(res.stacks.operatingSystem, 3, 'stacked three times');
    assert.ok(res.buffs.damage > damage1, 'the stacked buff is bigger');
    assert.equal(res.capacityUsed, load1 * 3, 'load scales with the stack');
    assert.equal(Math.round(chrome.combatBuffs(account).power * 100) / 100, 1.52, '1.15^3 damage');

    // You can't stack past three.
    res = (await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: 'combat-os', count: 9 })).json;
    assert.equal(res.stacks.operatingSystem, 3, 'clamped to the max of three');

    // Unequipping clears the stack.
    res = (await mia.post('/api/chrome/equip', { slot: 'operatingSystem', id: null })).json;
    assert.ok(!res.stacks.operatingSystem, 'stack cleared when unequipped');
});
