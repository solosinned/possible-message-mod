'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { LocalCopy } = require('../local-copy.js');
const { SupabaseStore } = require('../supabase-store.js');

function fakeDatabase({ stamps = true, refuse = () => null } = {}) {
    const rows = new Map();
    const sent = [];
    let clock = 0;
    const put = (id, data) => rows.set(id, { id, data, updated_at: stamps || !rows.has(id) ? `t${clock += 1}` : rows.get(id).updated_at });
    const pick = (row, columns) => Object.fromEntries(columns.split(',').map(column => [column, structuredClone(row[column])]));
    const client = {
        from: () => {
            const query = { columns: 'id', limit: Infinity, after: null, ids: null, upsert: null };
            const run = () => {
                const error = refuse(query);
                if (error) return { data: null, error };
                query.upsert?.forEach(row => put(row.id, row.data));
                let found = [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
                if (query.upsert) found = found.filter(row => query.upsert.some(({ id }) => id === row.id));
                if (query.ids) found = found.filter(row => query.ids.includes(row.id));
                if (query.after) found = found.filter(row => row.id > query.after);
                const data = found.slice(0, query.limit).map(row => pick(row, query.columns));
                if (query.columns.includes('data')) sent.push(...data.map(row => row.id));
                return { data, error: null };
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
    return { client, rows, put, sent };
}

function setup(t, options) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-copy-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const database = fakeDatabase(options);
    database.put('meta:partitioned-v1', { version: 1 });
    for (let index = 0; index < 120; index += 1) database.put(`account:member${index}`, { username: `member${index}`, xp: index });
    const start = async ({ project = 'https://one.supabase.co', localCopy = new LocalCopy(directory, project) } = {}) => {
        database.sent.length = 0;
        const store = new SupabaseStore(database.client, { localCopy });
        await store.load();
        return { store, sent: database.sent.filter(id => id !== 'meta:partitioned-v1').sort() };
    };
    const quiet = ['log', 'error'].map(method => t.mock.method(console, method, () => {}));
    return { directory, database, start, quiet };
}

test('a restart downloads only what changed, and ends up with the same data', async t => {
    const { database, start } = setup(t);
    assert.equal((await start()).sent.length, 120, 'the first start needs everything');
    assert.deepEqual((await start()).sent, [], 'nothing changed, nothing downloaded');
    database.put('account:member7', { username: 'member7', xp: 5000 });
    database.put('account:newcomer', { username: 'newcomer', xp: 0 });
    database.rows.delete('account:member9');
    const { store, sent } = await start();
    assert.deepEqual(sent, ['account:member7', 'account:newcomer']);
    const full = await start({ localCopy: null });
    assert.deepEqual(store.snapshot, full.store.snapshot);
    assert.deepEqual(store.rowCache, full.store.rowCache);
    assert.equal(store.snapshot.accounts.some(account => account.username === 'member9'), false, 'a deleted account stays deleted');
    assert.deepEqual((await start()).sent, []);
});

test('a damaged copy, or one from another project, is never used', async t => {
    const { directory, start } = setup(t);
    await start();
    const file = path.join(directory, 'orbit-database-copy.ndjson');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the server can read it');
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.trimEnd().split('\n');
    for (const broken of [text.slice(0, text.length / 2), lines.slice(0, -1).join('\n'), [lines[0], ...lines.slice(2)].join('\n'), '']) {
        fs.writeFileSync(file, broken);
        const { store, sent } = await start();
        assert.equal(sent.length, 120);
        assert.equal(store.snapshot.accounts.length, 120);
    }
    assert.equal((await start({ project: 'https://two.supabase.co' })).sent.length, 120);
});

test('without change times in the database, everything is downloaded as before', async t => {
    const { database, start } = setup(t, { stamps: false });
    await start();
    database.put('account:member3', { username: 'member3', xp: 777 });
    const { store, sent } = await start();
    assert.equal(sent.length, 120);
    assert.equal(store.snapshot.accounts.find(account => account.username === 'member3').xp, 777);

    const older = setup(t, { refuse: query => query.columns.includes('updated_at') ? { code: '42703', message: 'column orbit_state.updated_at does not exist' } : null });
    assert.equal((await older.start()).store.snapshot.accounts.length, 120);
});

test('a refusing database stops the start and leaves the copy alone', async t => {
    let refused = false;
    const { directory, start } = setup(t, { refuse: () => refused ? { message: 'Service for this project is restricted' } : null });
    await start();
    const before = fs.readFileSync(path.join(directory, 'orbit-database-copy.ndjson'), 'utf8');
    refused = true;
    await assert.rejects(() => start(), /restricted/);
    assert.equal(fs.readFileSync(path.join(directory, 'orbit-database-copy.ndjson'), 'utf8'), before);
    refused = false;
    assert.deepEqual((await start()).sent, []);
});

test('a disk that cannot be written to only costs the shortcut', async t => {
    const { directory, start } = setup(t);
    const blocked = path.join(directory, 'a-file');
    fs.writeFileSync(blocked, '');
    assert.equal((await start({ localCopy: new LocalCopy(blocked, 'x') })).store.snapshot.accounts.length, 120);
    assert.equal(LocalCopy.create({ SUPABASE_URL: 'https://one.supabase.co' }), null, 'no volume, no copy');
});
