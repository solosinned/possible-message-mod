'use strict';

// Moves the site's data from Supabase onto the server's own disk, once. Supabase only allows so
// much downloading a month, and every restart used to download everything. Logins stay there.
// The old copy in Supabase isn't touched, apart from a note saying where the data went.

const { LocalDatabase } = require('./local-database.js');

const MARKER_ID = 'meta:moved-to-disk';
const VERSION_ID = 'meta:partitioned-v1';
const INDEX_PAGE_SIZE = 1000;
const BATCH_SIZE = 40;
const TIMEOUT_RETRIES = 3;
const MAX_ROUNDS = 5;

const failure = error => Object.assign(new Error(error.message), { code: error.code });
const timedOut = error => error.code === '57014' || /statement timeout/i.test(error.message || '');

async function hasMoved(admin) {
    // Asks for the first row after the one just before it, because that needs no index of its own.
    const { data, error } = await admin.from('orbit_state').select('id').order('id', { ascending: true }).gt('id', MARKER_ID.slice(0, -1)).limit(1);
    if (error) throw failure(error);
    return data?.[0]?.id === MARKER_ID;
}

// Every row's ID and when it last changed.
async function readIndex(admin) {
    const index = new Map();
    let columns = 'id,updated_at';
    let after = null;
    while (true) {
        let query = admin.from('orbit_state').select(columns).order('id', { ascending: true }).limit(INDEX_PAGE_SIZE);
        if (after !== null) query = query.gt('id', after);
        const { data, error } = await query;
        // A table made before rows were stamped with a time.
        if (error?.code === '42703' && columns !== 'id') {
            columns = 'id';
            continue;
        }
        if (error) throw failure(error);
        if (!data?.length) return index;
        for (const row of data) if (row.id !== MARKER_ID) index.set(row.id, row.updated_at || null);
        after = data[data.length - 1].id;
    }
}

async function download(admin, ids, save) {
    let size = BATCH_SIZE;
    let timeouts = 0;
    for (let start = 0; start < ids.length;) {
        const batch = ids.slice(start, start + size);
        let { data, error } = await admin.from('orbit_state').select('id,updated_at,data').in('id', batch);
        if (error?.code === '42703') ({ data, error } = await admin.from('orbit_state').select('id,data').in('id', batch));
        if (error) {
            if (!timedOut(error) || (size === 1 && (timeouts += 1) > TIMEOUT_RETRIES)) throw failure(error);
            size = Math.max(1, Math.floor(size / 2));
            continue;
        }
        save(data || []);
        start += batch.length;
        timeouts = 0;
    }
}

// A trigger in the database stamps rows when they change. If someone set the table up without it,
// the times never move and rows from an interrupted try would look up to date forever.
async function stampsMove(admin) {
    const touch = async () => {
        const saved = await admin.from('orbit_state').upsert([{ id: VERSION_ID, data: { version: 1 } }], { onConflict: 'id' });
        if (saved.error) throw failure(saved.error);
        const { data, error } = await admin.from('orbit_state').select('id,updated_at').in('id', [VERSION_ID]);
        if (error && error.code !== '42703') throw failure(error);
        return data?.[0]?.updated_at;
    };
    const before = await touch();
    return Boolean(before) && before !== await touch();
}

async function moveIn(database, admin) {
    let missing = [];
    if (database.stamps().size && !await stampsMove(admin)) database.clear();
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
        const index = await readIndex(admin);
        const here = database.stamps();
        // Without change times there's no telling which rows an earlier try got right, so take them all again, once.
        const stamped = [...index.values()].every(Boolean);
        missing = [...index].filter(([id, stamp]) => stamped ? here.get(id) !== stamp : round === 1 || !here.has(id)).map(([id]) => id);
        const gone = [...here.keys()].filter(id => !index.has(id));
        if (gone.length) database.transaction(() => gone.forEach(id => database.sql('delete from state where id = ?').run(id)));
        if (!missing.length) break;
        console.log(`Moving to this disk: ${missing.length} of ${index.size} rows to copy.`);
        await download(admin, missing, rows => database.put(rows));
    }
    if (missing.length) throw new Error('The data kept changing while it was being copied.');
    database.check();
}

// Opens the database on this disk, filling it first if this is the first time.
// Errors have `canStay` set when it's safe to carry on with Supabase instead.
async function openDatabase({ file, admin, backups, verify }) {
    const database = new LocalDatabase(file);
    if (database.ready) return database;
    let moved = null;
    try {
        moved = await hasMoved(admin);
        // The note is there but the data isn't: this is a new, empty disk. What's still in Supabase
        // is from before the move, so the latest backup is what's needed.
        const backup = moved ? await backups.latest() : null;
        if (backup) {
            console.log(`This disk is empty. Restoring the backup from ${backup.at}.`);
            await backups.restore(database, backup);
        } else {
            await moveIn(database, admin);
        }
        await verify(database);
        const logins = await admin.logins?.();
        if (logins) {
            database.saveLogins(logins);
            console.log(`Copied ${logins.length} sign-ins, so everyone keeps their password.`);
        }
        if (!moved) {
            const { error } = await admin.from('orbit_state').upsert([{ id: MARKER_ID, data: { at: new Date().toISOString() } }], { onConflict: 'id' });
            if (error) throw failure(error);
        }
        database.set('ready', { at: new Date().toISOString(), from: backup ? 'backup' : 'supabase' });
        console.log(`The site's data is on this disk now (${database.stamps().size} rows).`);
        return database;
    } catch (error) {
        database.close();
        throw Object.assign(error, { canStay: moved === false });
    }
}

module.exports = { openDatabase, hasMoved, MARKER_ID };
