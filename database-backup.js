'use strict';

// Once a day, a backup of the database on this disk goes to Supabase Storage. Sending things there
// doesn't count toward the download limit. Everything small goes in one compressed set of files;
// pictures and songs are stored by what's in them, so each is only ever sent once.

const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { sha256 } = require('./local-database.js');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const BUCKET = 'orbit-backups';
const FORMAT = 'orbit-database-backup-1';
const PART_CHARS = 16 * 1024 * 1024;
const KEEP = 3;
const CHUNK = '#chunk#';
// If it doesn't all fit, the biggest of these stay out. Everything else always goes in.
const CAN_LEAVE_OUT = /^(?:accountMedia|message|directMessage):/;
const AT_ONCE = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
// Free Supabase projects get 1 GB of files, and chat files are in there too.
const STORAGE_BYTES = 850 * 1024 * 1024;
const MIN_MEDIA_BYTES = 100 * 1024 * 1024;

class Backups {
    constructor(url, key, fetchImpl = fetch) {
        this.base = `${url.replace(/\/+$/, '')}/storage/v1`;
        this.key = key;
        this.fetch = fetchImpl;
        this.running = null;
        this.nextTry = 0;
    }

    async call(method, path, body, headers = {}) {
        const response = await this.fetch(`${this.base}${path}`, {
            method, body, headers: { Authorization: `Bearer ${this.key}`, apikey: this.key, ...headers }
        });
        return response;
    }

    json(method, path, body) {
        return this.call(method, path, JSON.stringify(body), { 'Content-Type': 'application/json' });
    }

    async ensureBucket() {
        const response = await this.json('POST', '/bucket', { id: BUCKET, name: BUCKET, public: false });
        if (response.ok || response.status === 409) return;
        const text = await response.text().catch(() => '');
        if (!/already exists|Duplicate/i.test(text)) throw new Error(`Could not create the backup bucket (${response.status}).`);
    }

    async upload(name, bytes, type = 'application/gzip') {
        const response = await this.call('POST', `/object/${BUCKET}/${name}`, bytes, { 'Content-Type': type, 'x-upsert': 'true', 'cache-control': 'max-age=0' });
        if (!response.ok) throw new Error(`Could not store a backup file (${response.status}).`);
    }

    async read(name) {
        const response = await this.call('GET', `/object/authenticated/${BUCKET}/${name}?t=${Date.now()}`);
        if (response.status === 400 || response.status === 404) return null;
        if (!response.ok) throw new Error(`Could not read the backup (${response.status}).`);
        return Buffer.from(await response.arrayBuffer());
    }

    async run(database, { chatFileBytes = 0, first = null } = {}) {
        await this.ensureBucket();
        await first?.();
        const at = new Date().toISOString();
        const name = at.replace(/[:.]/g, '-');
        const sent = new Set(database.sql('select distinct name from backup_objects').all().map(row => row.name));
        const snapshot = database.snapshot();
        try {
            // A picture or song can be split over many rows, and is only worth keeping whole.
            const groups = new Map();
            for (const { id, size, big } of snapshot.prepare('select id, size, big from state').iterate()) {
                const key = id.split(CHUNK)[0];
                const group = groups.get(key) || { size: 0, big: false, ids: [] };
                group.size += size;
                group.big ||= Boolean(big);
                group.ids.push([id, big]);
                groups.set(key, group);
            }
            // Pictures and songs are text in the database; compressed they're about three quarters of the size.
            let room = Math.max(MIN_MEDIA_BYTES, STORAGE_BYTES - chatFileBytes) / 0.76;
            const small = [], media = [];
            let left = 0;
            for (const group of [...groups.values()].sort((a, b) =>
                CAN_LEAVE_OUT.test(a.ids[0][0]) - CAN_LEAVE_OUT.test(b.ids[0][0]) || a.size - b.size)) {
                if (group.big && (room -= group.size) < 0 && CAN_LEAVE_OUT.test(group.ids[0][0])) {
                    left += 1;
                    continue;
                }
                for (const [id, big] of group.ids) big ? media.push([id, `media/${big}`]) : small.push(id);
            }

            const load = snapshot.prepare('select data from state where id = ?');
            const parts = [];
            let text = '';
            const sendPart = async () => {
                const part = `rows/${name}-${parts.length}`;
                await this.upload(part, await gzip(text));
                parts.push(part);
                text = '';
            };
            for (const id of small) {
                text += `${JSON.stringify(id)}\t${load.get(id).data}\n`;
                if (text.length > PART_CHARS) await sendPart();
            }
            if (text) await sendPart();
            for (const [id, object] of media) {
                if (sent.has(object)) continue;
                await this.upload(object, await gzip(load.get(id).data));
                sent.add(object);
            }

            // Written last, so a backup that stopped halfway is never the one that gets used.
            const previous = this.kept(database).slice(0, KEEP - 1);
            const manifest = { format: FORMAT, at, name, rows: small.length + media.length, left, parts, media, previous };
            const bytes = Buffer.from(JSON.stringify(manifest));
            await this.upload(`manifests/${name}.json`, bytes, 'application/json');
            await this.upload('latest.json', bytes, 'application/json');
            this.remember(database, manifest);
            await this.tidy(database);
            return manifest;
        } finally {
            snapshot.close();
        }
    }

    remember(database, { name, parts, media }) {
        const add = database.sql('insert or ignore into backup_objects values (?, ?)');
        database.transaction(() => {
            for (const object of [`manifests/${name}.json`, ...parts, ...media.map(([, item]) => item)]) add.run(name, object);
        });
    }

    // The names of the backups in Supabase, newest first.
    kept(database) {
        return database.sql('select distinct backup from backup_objects order by backup desc').all().map(row => row.backup);
    }

    // Deletes backups older than the last few, and any picture none of those still use.
    async tidy(database) {
        for (const old of this.kept(database).slice(KEEP)) {
            const unused = database.sql(`select name from backup_objects where backup = ?
                and name not in (select name from backup_objects where backup <> ?)`).all(old, old).map(row => row.name);
            for (let start = 0; start < unused.length; start += 500) {
                const response = await this.json('DELETE', `/object/${BUCKET}`, { prefixes: unused.slice(start, start + 500) });
                if (!response.ok) throw new Error(`Could not delete an old backup (${response.status}).`);
            }
            database.sql('delete from backup_objects where backup = ?').run(old);
        }
    }

    async latest() {
        const bytes = await this.read('latest.json');
        if (!bytes) return null;
        const manifest = JSON.parse(bytes);
        if (manifest.format !== FORMAT) throw new Error('The backup is in a format this version doesn’t know.');
        return manifest;
    }

    async restore(database, manifest) {
        database.clear();
        const need = async name => {
            const bytes = await this.read(name);
            if (!bytes) throw new Error(`The backup is missing ${name}.`);
            return (await gunzip(bytes)).toString('utf8');
        };
        for (const part of manifest.parts) {
            const rows = (await need(part)).split('\n').filter(Boolean).map(line => {
                const tab = line.indexOf('\t');
                return { id: JSON.parse(line.slice(0, tab)), data: JSON.parse(line.slice(tab + 1)) };
            });
            database.put(rows);
        }
        for (let start = 0; start < manifest.media.length; start += AT_ONCE) {
            database.put(await Promise.all(manifest.media.slice(start, start + AT_ONCE).map(async ([id, object]) => {
                const text = await need(object);
                if (`media/${sha256(text)}` !== object) throw new Error(`The backup has a damaged file (${object}).`);
                return { id, data: JSON.parse(text) };
            })));
        }
        const count = database.stamps().size;
        if (count !== manifest.rows) throw new Error(`The backup should have ${manifest.rows} rows, but has ${count}.`);
        this.remember(database, manifest);
        // So the older ones still get deleted when their time comes.
        for (const name of manifest.previous) {
            const bytes = await this.read(`manifests/${name}.json`);
            if (bytes) this.remember(database, JSON.parse(bytes));
        }
    }

    // Called every so often; does the day's backup when it's due.
    tick(database, options, now = Date.now()) {
        const last = Date.parse(database.get('backup')?.at) || 0;
        if (this.running || now < this.nextTry || now - last < DAY_MS) return this.running;
        this.running = this.run(database, options).then(({ at, rows, left }) => {
            database.set('backup', { at, rows, left });
            console.log(`Backed up ${rows} rows to Supabase${left ? `, without the ${left} biggest pictures and songs` : ''}.`);
        }).catch(error => {
            this.nextTry = now + RETRY_MS;
            console.error(`The daily backup failed: ${error.message}`);
            try { database.set('backup', { ...database.get('backup'), error: error.message, failedAt: new Date(now).toISOString() }); } catch { /* Closed meanwhile. */ }
        }).finally(() => { this.running = null; });
        return this.running;
    }
}

module.exports = { Backups };
