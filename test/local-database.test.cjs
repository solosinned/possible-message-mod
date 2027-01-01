'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { LocalDatabase } = require('../local-database.js');
const { openDatabase, hasMoved, MARKER_ID } = require('../database-move.js');
const { Backups } = require('../database-backup.js');
const { SupabaseStore } = require('../supabase-store.js');
const { PostgresSource } = require('../postgres-source.js');
const logins = require('../orbit-logins.js');
const { createChatState, createChatServer } = require('../bot.js');

// Stands in for Supabase: the one table, stamped when rows change, and file storage.
function fakeSupabase() {
    const fake = { rows: new Map(), downloaded: [], files: new Map(), uploaded: [], refuse: () => null, stamps: true };
    let clock = 0;
    fake.put = (id, data) => fake.rows.set(id, { id, data, updated_at: fake.stamps || !fake.rows.has(id) ? `t${clock += 1}` : fake.rows.get(id).updated_at });
    fake.admin = {
        from: () => {
            const query = { columns: 'id', limit: Infinity };
            const run = () => {
                const error = fake.refuse(query);
                if (error) return { data: null, error };
                query.upsert?.forEach(row => fake.put(row.id, structuredClone(row.data)));
                const found = [...fake.rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
                    .filter(row => (!query.ids || query.ids.includes(row.id)) && (!query.after || row.id > query.after)).slice(0, query.limit);
                if (query.columns.includes('data')) fake.downloaded.push(...found.map(row => row.id));
                return { data: found.map(row => Object.fromEntries(query.columns.split(',').map(key => [key, structuredClone(row[key])]))), error: null };
            };
            const chain = {
                select: columns => { query.columns = columns; return chain; },
                order: () => chain,
                limit: count => { query.limit = count; return chain; },
                gt: (column, value) => { query.after = value; return chain; },
                in: (column, ids) => { query.ids = ids; return chain; },
                upsert: list => { query.upsert = list; return chain; },
                then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject)
            };
            return chain;
        }
    };
    fake.fetch = async (url, { method = 'GET', body } = {}) => {
        const { pathname } = new URL(url);
        const name = pathname.split('/orbit-backups/')[1];
        if (method === 'POST' && name) { fake.files.set(name, Buffer.from(body)); fake.uploaded.push(name); }
        if (method === 'DELETE') JSON.parse(body).prefixes.forEach(item => fake.files.delete(item));
        if (method !== 'GET') return new Response('{}', { status: 200 });
        return fake.files.has(name) ? new Response(fake.files.get(name)) : new Response('{}', { status: 400 });
    };
    return fake;
}

const picture = size => `data:image/png;base64,${crypto.randomBytes(size).toString('base64')}`;

function fill(fake) {
    fake.put('meta:partitioned-v1', { version: 1 });
    for (let index = 0; index < 100; index += 1) fake.put(`account:member${index}`, { username: `member${index}`, xp: index });
    fake.put('accountMedia:member1:avatar', { value: picture(60000) });
    const song = JSON.stringify({ value: picture(300000) });
    const parts = song.match(/.{1,200000}/gs);
    fake.put('accountMedia:member2:music', { __chunked: 1, chunks: parts.length });
    parts.forEach((value, index) => fake.put(`accountMedia:member2:music#chunk#${index}`, { __chunk: 1, index, value }));
    for (let id = 1; id <= 50; id += 1) fake.put(`message:general:${id}`, { id, channelId: 'general', content: `“hi”\t\n ${id}` });
}

function setup(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-disk-'));
    const fake = fakeSupabase();
    fill(fake);
    const opened = [];
    t.after(() => {
        opened.forEach(database => database.close());
        fs.rmSync(directory, { recursive: true, force: true });
    });
    for (const method of ['log', 'error']) t.mock.method(console, method, () => {});
    const backups = new Backups('https://one.supabase.co', 'key', fake.fetch);
    const open = async (name = 'orbit.db', verify = database => new SupabaseStore(database).load()) => {
        fake.downloaded.length = 0;
        const database = await openDatabase({ file: path.join(directory, name), admin: fake.admin, backups, verify });
        opened.push(database);
        return database;
    };
    const load = async source => {
        const store = new SupabaseStore(source);
        await store.load();
        return store;
    };
    return { directory, fake, backups, open, load };
}

test('everything moves to the disk once, and Supabase is never read again', async t => {
    const { directory, fake, open, load } = setup(t);
    const before = await load(fake.admin);
    const database = await open();
    const store = await load(database);
    assert.deepEqual(store.snapshot, before.snapshot);
    assert.deepEqual(store.chunkCounts, before.chunkCounts);
    assert.equal(fs.statSync(path.join(directory, 'orbit.db')).mode & 0o777, 0o600, 'only the server can read it');
    assert.equal(await hasMoved(fake.admin), true, 'Supabase has a note saying the data moved');
    assert.equal(fake.rows.size, 156 + 1, 'and the old copy is still there');

    // Saves go to the disk and survive a restart; Supabase hears nothing about them.
    const { accounts } = store.snapshot;
    accounts.find(account => account.username === 'member5').xp = 9999;
    accounts.find(account => account.username === 'member2').music = null;
    await store.saveAccounts({ accounts: new Map(accounts.map(account => [account.username, account])) });
    database.close();
    fake.refuse = () => ({ message: 'Service for this project is restricted' });
    const again = await load(await open());
    assert.equal(again.snapshot.accounts.find(account => account.username === 'member5').xp, 9999);
    assert.ok(!again.snapshot.accounts.find(account => account.username === 'member2').music, 'a removed song and its pieces are gone');
    assert.equal(fake.rows.get('account:member5').data.xp, 5);
});

test('an interrupted move carries on where it stopped, with whatever changed meanwhile', async t => {
    const { fake, open, load } = setup(t);
    let requests = 0;
    fake.refuse = query => query.columns.includes('data') && (requests += 1) > 2 ? { message: 'fetch failed' } : null;
    await assert.rejects(open(), error => error.canStay === true, 'the site can carry on with Supabase');
    const first = [...fake.downloaded];
    fake.refuse = () => null;
    fake.put('account:member0', { username: 'member0', xp: 321 });
    fake.rows.delete('account:member10');
    const database = await open();
    assert.ok(first.length >= 80 && fake.downloaded.filter(id => first.includes(id)).length <= 1, 'only what changed is fetched twice');
    assert.deepEqual((await load(database)).snapshot, (await load(fake.admin)).snapshot);

    // Without the trigger that stamps rows, an earlier try can't be trusted.
    const older = setup(t);
    older.fake.stamps = false;
    requests = 0;
    older.fake.refuse = query => query.columns.includes('data') && (requests += 1) > 2 ? { message: 'fetch failed' } : null;
    await assert.rejects(older.open());
    older.fake.refuse = () => null;
    older.fake.put('account:member0', { username: 'member0', xp: 321 });
    assert.equal((await older.load(await older.open())).snapshot.accounts.find(account => account.username === 'member0').xp, 321);
});

test('a copy that does not check out is never switched to', async t => {
    const { fake, open } = setup(t);
    fake.rows.delete('accountMedia:member2:music#chunk#1');
    await assert.rejects(open(), error => error.canStay === true && /missing/.test(error.message));
    assert.equal(await hasMoved(fake.admin), false);
    fake.refuse = () => ({ message: 'Service for this project is restricted' });
    await assert.rejects(open(), error => !error.canStay, 'if Supabase can’t say whether the data moved, nothing is assumed');
});

test('daily backups send only what is new, and a lost disk is restored from the last one', async t => {
    const { fake, backups, open, load } = setup(t);
    const database = await open();
    const day = 24 * 60 * 60 * 1000;
    const start = Date.now();
    await backups.tick(database, {}, start);
    const media = () => fake.uploaded.filter(name => name.startsWith('media/')).length;
    assert.equal(database.get('backup').rows, 156);
    const sent = media();
    assert.ok(sent >= 3);
    assert.equal(backups.tick(database, {}, start + 1000), null, 'once a day is enough');

    const store = await load(database);
    const { accounts } = store.snapshot;
    accounts.find(account => account.username === 'member7').xp = 4242;
    accounts.find(account => account.username === 'member3').avatar = picture(50000);
    await store.saveAccounts({ accounts: new Map(accounts.map(account => [account.username, account])) });
    await backups.tick(database, {}, start + 2 * day);
    assert.equal(media(), sent + 1, 'only the new picture was sent');
    const expected = (await load(database)).snapshot;

    // A new, empty disk: the old copy in Supabase would be from before the move.
    const restored = await open('new-disk.db');
    assert.deepEqual((await load(restored)).snapshot, expected);
    assert.deepEqual(fake.downloaded, [], 'nothing came from the old copy');
    for (let index = 3; index < 7; index += 1) await backups.tick(restored, {}, start + index * day);
    assert.equal([...fake.files.keys()].filter(name => name.startsWith('manifests/')).length, 3, 'only the last few are kept');
    assert.deepEqual((await load(await open('third-disk.db'))).snapshot, expected, 'and they still have every picture');

    // A backup that stops halfway changes nothing about the last good one.
    const good = fake.files.get('latest.json');
    const { fetch } = backups;
    backups.fetch = async (url, options) => url.includes('/rows/') ? new Response('{}', { status: 500 }) : fetch(url, options);
    await backups.tick(restored, {}, start + 9 * day);
    assert.equal(fake.files.get('latest.json'), good);
    assert.match(restored.get('backup').error, /500/);
    backups.fetch = fetch;
    fake.files.delete([...fake.files.keys()].find(name => name.startsWith('media/')));
    await assert.rejects(open('fourth-disk.db'), error => !error.canStay && /missing/.test(error.message), 'a damaged backup is never mistaken for the real thing');
});

test('when the backup is too big, the biggest songs stay out and everything else goes in', async t => {
    const { fake, backups, open, load } = setup(t);
    const database = await open();
    await database.from('orbit_state').upsert([{ id: 'accountMedia:member4:music', data: { value: 'x'.repeat(140 * 1024 * 1024) } }]);
    const manifest = await backups.run(database, { chatFileBytes: 2 ** 40 });
    assert.equal(manifest.left, 1);
    const restored = await load(await open('new-disk.db'));
    assert.ok(!restored.snapshot.accounts.find(account => account.username === 'member4').music);
    assert.ok(restored.snapshot.accounts.find(account => account.username === 'member2').music);
    assert.equal(fake.files.has('latest.json'), true);
});

test('people can sign in with their own password while Supabase cannot check it', async t => {
    const { directory, fake, open } = setup(t);
    // What the direct database connection adds: everyone's password hash.
    const state = { database: null };
    fake.admin.logins = async () => [{ id: 'auth-1', hash: require('bcryptjs').hashSync('correct horse', 4) }];
    state.database = await open();
    assert.equal(await logins.check(state, 'auth-1', 'correct horse'), true);
    assert.equal(await logins.check(state, 'auth-1', 'wrong'), false);
    assert.equal(await logins.check(state, 'auth-2', 'correct horse'), null, 'nothing to check against');
    state.database.close();
    // The rest runs the whole server, on an empty site.
    fake.rows.clear();
    fs.rmSync(path.join(directory, 'orbit.db'));

    const previous = { ...process.env };
    t.after(() => { process.env = previous; });
    Object.assign(process.env, { RAILWAY_VOLUME_MOUNT_PATH: directory, SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SECRET_KEY: 'x' });
    let answer = null;
    const passwords = new Map([['ann@example.com', 'first password']]);
    const clients = {
        admin: { from: fake.admin.from, auth: { admin: {
            createUser: async ({ email, password }) => answer ? { data: {}, error: answer } : (passwords.set(email, password), { data: { user: { id: `id-${email}`, identities: [1] } }, error: null }),
            updateUserById: async (id, { password }) => (passwords.set(id.slice(3), password), { error: null })
        } } },
        auth: { auth: { signInWithPassword: async ({ email, password }) => answer ? { data: {}, error: answer }
            : passwords.get(email) === password ? { data: { user: { id: `id-${email}` } }, error: null } : { data: {}, error: { name: 'AuthApiError', status: 400, message: 'Invalid login credentials' } } } }
    };
    const chat = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, state: chat, supabaseClients: clients });
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const post = async (url, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, ...await response.json() };
    };
    const signIn = password => post('/api/auth/login', { identifier: 'Ann', password });
    assert.equal((await post('/api/auth/register', { username: 'Ann', email: 'ann@example.com', password: 'first password' })).status, 201);

    answer = { name: 'AuthApiError', status: 402, message: 'restricted' };
    assert.equal((await signIn('first password')).status, 503, 'never signed in since the move, so it says to wait instead of “wrong password”');
    answer = null;
    assert.equal((await signIn('first password')).status, 200);
    while (!chat.database.login('id-ann@example.com')) await new Promise(resolve => setTimeout(resolve, 10));
    for (const blocked of [{ name: 'AuthApiError', status: 402 }, { name: 'AuthUnknownError' }, { name: 'AuthRetryableFetchError', status: 0 }]) {
        answer = { message: 'restricted', ...blocked };
        assert.equal((await signIn('first password')).status, 200);
        assert.equal((await signIn('second password')).status, 401);
    }
    const signUp = await post('/api/auth/register', { username: 'Ben', email: 'ben@example.com', password: 'some password' });
    assert.equal(signUp.status, 503);
    assert.doesNotMatch(signUp.error, /restricted/);
    answer = null;
    assert.equal((await signIn('second password')).status, 401, 'when Supabase answers, its word is final');
});

test('a bad connection string is explained without repeating it', () => {
    for (const text of ['postgresql://postgres.abc:[YOUR-PASSWORD]@host:5432/postgres', 'secret-thing', 'postgresql://postgres:pa#ss/w@host:5432/postgres']) {
        assert.throws(() => new PostgresSource(text), error => /complete connection string/.test(error.message) && !error.message.includes('pa#ss') && !error.message.includes('secret-thing'));
    }
});
