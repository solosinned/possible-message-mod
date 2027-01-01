'use strict';

// The site's data on the server's own disk (a Railway volume), in one SQLite file. It answers the
// same few calls the Supabase client does, so SupabaseStore works with either and nothing else in
// Orbit has to know which one it's talking to.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Rows bigger than this (pictures, songs) are backed up on their own, and only when they change.
const BIG_ROW = 32 * 1024;

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

class Query {
    constructor(database) {
        this.database = database;
        this.where = [];
        this.values = [];
        this.columns = 'id';
        this.run = () => this.read();
    }

    select(columns) { this.columns = columns; return this; }
    order() { this.sorted = true; return this; }
    limit(count) { this.count = count; return this; }
    gt(column, value) { return this.filter('id > ?', value); }
    in(column, ids) { return this.filter(`id in (${ids.map(() => '?').join(',') || 'null'})`, ...ids); }
    upsert(rows) { this.run = () => this.database.put(rows); return this; }
    delete() { this.run = () => this.remove(); return this; }

    filter(condition, ...values) {
        this.where.push(condition);
        this.values.push(...values);
        return this;
    }

    get conditions() {
        return this.where.length ? `where ${this.where.join(' and ')}` : '';
    }

    read() {
        const wantsData = this.columns.split(',').includes('data');
        const rows = this.database.sql(`select id${wantsData ? ', data' : ''} from state ${this.conditions}
            ${this.sorted ? 'order by id' : ''} limit ?`).all(...this.values, this.count ?? -1);
        return rows.map(row => wantsData ? { id: row.id, data: JSON.parse(row.data) } : { id: row.id });
    }

    remove() {
        // Never the whole table: Supabase refuses that too.
        if (!this.where.length) throw new Error('A delete needs a filter.');
        this.database.sql(`delete from state ${this.conditions}`).run(...this.values);
        return null;
    }

    then(resolve, reject) {
        return Promise.resolve().then(() => {
            try {
                return { data: this.run(), error: null };
            } catch (error) {
                return { data: null, error: { message: error.message, code: error.code } };
            }
        }).then(resolve, reject);
    }
}

class LocalDatabase {
    constructor(file) {
        this.file = file;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        fs.chmodSync(file, 0o600);
        this.statements = new Map();
        this.db.exec(`
            pragma journal_mode = wal;
            pragma synchronous = normal;
            pragma busy_timeout = 5000;
            create table if not exists meta (key text primary key, value text not null);
            create table if not exists state (id text primary key, stamp text, size integer not null, big text, data text not null);
            create table if not exists logins (id text primary key, hash text not null);
            create table if not exists backup_objects (backup text not null, name text not null, primary key (backup, name));
        `);
    }

    sql(text) {
        // `in (?, ?, …)` comes in many lengths; only the few fixed statements are worth keeping.
        if (text.includes(' in (')) return this.db.prepare(text);
        if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
        return this.statements.get(text);
    }

    from() {
        return new Query(this);
    }

    transaction(work) {
        this.db.exec('begin immediate');
        try {
            const result = work();
            this.db.exec('commit');
            return result;
        } catch (error) {
            try { this.db.exec('rollback'); } catch { /* A full disk already rolled it back. */ }
            throw error;
        }
    }

    // `updated_at` is only set while moving in, to tell which rows are already here.
    put(rows) {
        const save = this.sql(`insert into state (id, stamp, size, big, data) values (?, ?, ?, ?, ?)
            on conflict (id) do update set stamp = excluded.stamp, size = excluded.size, big = excluded.big, data = excluded.data`);
        this.transaction(() => {
            for (const { id, data, updated_at: stamp = null } of rows) {
                const text = JSON.stringify(data);
                save.run(id, stamp, text.length, text.length > BIG_ROW ? sha256(text) : null, text);
            }
        });
        return null;
    }

    get(key) {
        const row = this.sql('select value from meta where key = ?').get(key);
        return row ? JSON.parse(row.value) : null;
    }

    set(key, value) {
        this.sql('insert into meta values (?, ?) on conflict (key) do update set value = excluded.value').run(key, JSON.stringify(value));
    }

    saveLogins(rows) {
        const save = this.sql('insert into logins values (?, ?) on conflict (id) do update set hash = excluded.hash');
        this.transaction(() => rows.forEach(({ id, hash }) => save.run(id, hash)));
    }

    login(id) {
        return this.sql('select hash from logins where id = ?').get(id)?.hash || null;
    }

    // True once everything is here and this is the real copy.
    get ready() {
        return Boolean(this.get('ready'));
    }

    stamps() {
        return new Map(this.sql('select id, stamp from state').all().map(row => [row.id, row.stamp]));
    }

    clear() {
        this.db.exec('delete from state');
    }

    check() {
        const result = this.db.prepare('pragma quick_check').get();
        if (Object.values(result)[0] !== 'ok') throw new Error('The database on this disk is damaged.');
    }

    // A second, read-only connection that sees everything as it was at this moment, however long it's used.
    snapshot() {
        const db = new DatabaseSync(this.file, { readOnly: true });
        db.exec('begin');
        db.prepare('select count(*) from state').get();
        return db;
    }

    close() {
        if (!this.db.isOpen) return;
        this.statements.clear();
        this.db.close();
    }
}

module.exports = { LocalDatabase, sha256 };
