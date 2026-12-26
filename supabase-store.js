'use strict';

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const LEGACY_ROW_ID = 'main';
const STORE_VERSION_ROW_ID = 'meta:partitioned-v1';
const UPSERT_BATCH_SIZE = 25;
const MAX_UPSERT_BATCH_BYTES = 512 * 1024;
const DELETE_BATCH_SIZE = 100;
const LOAD_PAGE_SIZE = 50;
const LOAD_TIMEOUT_RETRIES = 3;
const INDEX_PAGE_SIZE = 1000;
const CHANGED_BATCH_SIZE = 40;
const UNDEFINED_COLUMN = '42703';
const CHUNK_SIZE = 200 * 1024;
const CHUNK_SUFFIX = '#chunk#';
const ACCOUNT_MEDIA_FIELDS = ['avatar', 'banner', 'bgImage', 'music'];
const PARTITION_PREFIXES = [
    'meta:',
    'account:',
    'accountMedia:',
    'accountActivity:',
    'announcement:',
    'privateChannel:',
    'report:',
    'message:',
    'directMessage:',
    'extra:',
    'extraPlus:'
];
const EXTRA_SECTIONS = ['settings', 'appeals', 'scheduled', 'stats', 'plus', 'audit', 'emoji'];

function createSupabaseClients(environment = process.env) {
    const url = environment.SUPABASE_URL;
    const publishableKey = environment.SUPABASE_PUBLISHABLE_KEY;
    const secretKey = environment.SUPABASE_SECRET_KEY;
    const configured = [url, publishableKey, secretKey].filter(Boolean).length;
    if (configured === 0) return null;
    if (configured !== 3) {
        throw new Error('Supabase requires SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY.');
    }

    const options = {
        auth: {
            autoRefreshToken: false,
            detectSessionInUrl: false,
            persistSession: false
        }
    };
    return {
        auth: createClient(url, publishableKey, options),
        admin: createClient(url, secretKey, options)
    };
}

function isStatementTimeout(error) {
    return error?.code === '57014' || /statement timeout/i.test(error?.message || '');
}

// The store remembers a short fingerprint of each saved row, not a full copy,
// so memory doesn't double with every image and song.
function fingerprint(serialized) {
    return crypto.createHash('sha1').update(serialized).digest('base64');
}

function rowId(prefix, key, recordId = null) {
    return `${prefix}:${encodeURIComponent(key)}${recordId === null ? '' : `:${recordId}`}`;
}

function serializedRow(rows, id, data) {
    rows.set(id, JSON.stringify(data));
}

function chunkRows(id, serialized) {
    if (Buffer.byteLength(serialized) <= CHUNK_SIZE) {
        return [{ id, data: JSON.parse(serialized), serialized, logicalId: id }];
    }
    const chunks = [];
    for (let index = 0; index < serialized.length; index += CHUNK_SIZE) {
        chunks.push(serialized.slice(index, index + CHUNK_SIZE));
    }
    const rows = [{
        id,
        data: { __chunked: 1, chunks: chunks.length },
        serialized,
        logicalId: id
    }];
    chunks.forEach((chunk, index) => {
        const chunkId = `${id}${CHUNK_SUFFIX}${index}`;
        const data = { __chunk: 1, index, value: chunk };
        rows.push({
            id: chunkId,
            data,
            serialized: JSON.stringify(data),
            logicalId: id
        });
    });
    return rows;
}

function isChunkRowId(id) {
    return typeof id === 'string' && id.includes(CHUNK_SUFFIX);
}

function logicalRowId(id) {
    const index = id.indexOf(CHUNK_SUFFIX);
    return index === -1 ? id : id.slice(0, index);
}

function accountMediaId(key, field) {
    return `${rowId('accountMedia', key)}:${field}`;
}

// mediaCache (optional) maps a media row ID to the value last saved for it.
// Unchanged media is skipped instead of re-serialized, and listed in keep.
function accountRows(accounts, mediaCache = null, keep = null) {
    const rows = new Map();
    for (const [key, account] of accounts) {
        const {
            salt,
            passwordHash,
            messageCount,
            activeSeconds,
            xp,
            weeklyXp,
            weeklyXpWeek,
            lastXpAt,
            streak,
            achievements,
            triviaWins,
            voiceMessages,
            invitesCount,
            inviteCredited,
            daily,
            spentXp,
            listening,
            channelReadIds,
            avatar,
            banner,
            bgImage,
            music,
            ...profile
        } = account;
        serializedRow(rows, rowId('account', key), profile);
        serializedRow(rows, rowId('accountActivity', key), activityFields({
            messageCount, activeSeconds, xp, weeklyXp, weeklyXpWeek, lastXpAt, streak,
            achievements, triviaWins, voiceMessages, invitesCount, inviteCredited, daily, spentXp, listening, channelReadIds
        }));
        for (const [field, value] of Object.entries({ avatar, banner, bgImage, music })) {
            if (value !== null && value !== undefined) {
                const id = accountMediaId(key, field);
                if (mediaCache && keep && mediaCache.get(id) === value) keep.add(id);
                else serializedRow(rows, id, { value });
            }
        }
    }
    return rows;
}

// Fields that change on nearly every message live in a small separate row.
function activityFields(account) {
    const fields = { messageCount: account.messageCount, activeSeconds: account.activeSeconds };
    for (const key of ['xp', 'weeklyXp', 'weeklyXpWeek', 'lastXpAt', 'streak',
        'achievements', 'triviaWins', 'voiceMessages', 'invitesCount', 'inviteCredited', 'daily', 'spentXp', 'listening', 'channelReadIds']) {
        if (account[key] !== undefined) fields[key] = account[key];
    }
    return fields;
}

function accountActivityRows(accounts) {
    const rows = new Map();
    for (const account of accounts) {
        serializedRow(rows, rowId('accountActivity', account.username.toLowerCase()), activityFields(account));
    }
    return rows;
}

function recordRows(prefix, records, getKey) {
    const rows = new Map();
    for (const record of records) {
        serializedRow(rows, rowId(prefix, getKey(record)), record);
    }
    return rows;
}

function messageRows(state) {
    const rows = new Map();
    for (const [channelId, messages] of state.messages) {
        for (const message of messages) {
            serializedRow(rows, rowId('message', channelId, message.id), message);
        }
    }
    for (const [key, messages] of state.directMessages) {
        for (const message of messages) {
            serializedRow(rows, rowId('directMessage', key, message.id), message);
        }
    }
    return rows;
}

// The 'plus' section holds every game and feature (economy, bounties, cyberware, events...). Each of
// its parts is its own row, so a change to one feature only re-uploads that feature, not all of them.
function extraRows(extras) {
    const rows = new Map();
    if (!extras) return rows;
    for (const section of EXTRA_SECTIONS) {
        const value = extras[section];
        if (value === undefined) continue;
        if (section === 'plus' && value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [key, part] of Object.entries(value)) {
                if (part !== undefined) serializedRow(rows, rowId('extraPlus', key), part);
            }
        } else {
            serializedRow(rows, rowId('extra', section), value);
        }
    }
    return rows;
}

function allRows(state) {
    const rows = new Map([[STORE_VERSION_ROW_ID, JSON.stringify({ version: 1 })]]);
    for (const [id, data] of accountRows(state.accounts)) rows.set(id, data);
    for (const [id, data] of recordRows('announcement', state.announcements, item => item.id)) rows.set(id, data);
    for (const [id, data] of recordRows('privateChannel', state.privateChannels.values(), item => item.id)) rows.set(id, data);
    for (const [id, data] of recordRows('report', state.reports, item => item.id)) rows.set(id, data);
    for (const [id, data] of messageRows(state)) rows.set(id, data);
    for (const [id, data] of extraRows(state.extras)) rows.set(id, data);
    return rows;
}

function decodeKey(value) {
    try {
        return decodeURIComponent(value);
    } catch (error) {
        throw new Error(`Supabase app data contains an invalid row ID: ${error.message}`);
    }
}

function snapshotFromRows(rows) {
    const legacy = rows.find(row => row.id === LEGACY_ROW_ID)?.data || {};
    const snapshot = {
        accounts: Array.isArray(legacy.accounts) ? [...legacy.accounts] : [],
        announcements: Array.isArray(legacy.announcements) ? [...legacy.announcements] : [],
        messages: legacy.messages && typeof legacy.messages === 'object' ? { ...legacy.messages } : {},
        directMessages: legacy.directMessages && typeof legacy.directMessages === 'object'
            ? { ...legacy.directMessages }
            : {},
        privateChannels: Array.isArray(legacy.privateChannels) ? [...legacy.privateChannels] : [],
        reports: Array.isArray(legacy.reports) ? [...legacy.reports] : [],
        extras: {},
        sessions: {}
    };
    const accounts = new Map(snapshot.accounts.map(account => [account.username.toLowerCase(), account]));
    const accountActivity = new Map();
    const accountMedia = new Map();
    const announcements = new Map(snapshot.announcements.map(item => [item.id, item]));
    const privateChannels = new Map(snapshot.privateChannels.map(channel => [channel.id, channel]));
    const reports = new Map(snapshot.reports.map(report => [report.id, report]));
    const messages = new Map(Object.entries(snapshot.messages).map(([key, value]) => [key, new Map(value.map(message => [message.id, message]))]));
    const directMessages = new Map(Object.entries(snapshot.directMessages)
        .map(([key, value]) => [key, new Map(value.map(message => [message.id, message]))]));
    const plusParts = new Map();

    for (const row of rows) {
        if (row.id === LEGACY_ROW_ID || typeof row.id !== 'string') continue;
        const parts = row.id.split(':');
        const prefix = parts[0];
        if (prefix === 'account' && parts.length === 2) {
            accounts.set(row.data.username.toLowerCase(), row.data);
        } else if (prefix === 'accountMedia' && parts.length === 3) {
            const key = decodeKey(parts[1]);
            const field = parts[2];
            if (ACCOUNT_MEDIA_FIELDS.includes(field)) {
                const media = accountMedia.get(key) || {};
                media[field] = row.data?.value ?? null;
                accountMedia.set(key, media);
            }
        } else if (prefix === 'accountActivity' && parts.length === 2) {
            accountActivity.set(decodeKey(parts[1]), row.data);
        } else if (prefix === 'announcement' && parts.length === 2) {
            announcements.set(row.data.id, row.data);
        } else if (prefix === 'privateChannel' && parts.length === 2) {
            privateChannels.set(row.data.id, row.data);
        } else if (prefix === 'report' && parts.length === 2) {
            reports.set(row.data.id, row.data);
        } else if (prefix === 'message' && parts.length === 3) {
            const channelId = decodeKey(parts[1]);
            if (!messages.has(channelId)) messages.set(channelId, new Map());
            messages.get(channelId).set(row.data.id, row.data);
        } else if (prefix === 'session' && parts.length === 2) {
            if (row.data && typeof row.data === 'object') snapshot.sessions[decodeKey(parts[1])] = row.data;
        } else if (prefix === 'extra' && parts.length === 2) {
            const section = decodeKey(parts[1]);
            if (EXTRA_SECTIONS.includes(section)) snapshot.extras[section] = row.data;
        } else if (prefix === 'extraPlus' && parts.length === 2) {
            plusParts.set(decodeKey(parts[1]), row.data);
        } else if (prefix === 'directMessage' && parts.length === 3) {
            const key = decodeKey(parts[1]);
            if (!directMessages.has(key)) directMessages.set(key, new Map());
            directMessages.get(key).set(row.data.id, row.data);
        }
    }

    // Older saves kept 'plus' in one row; its split parts (newer) win over it.
    if (plusParts.size) {
        const older = snapshot.extras.plus && typeof snapshot.extras.plus === 'object' && !Array.isArray(snapshot.extras.plus) ? snapshot.extras.plus : {};
        snapshot.extras.plus = { ...older, ...Object.fromEntries(plusParts) };
    }

    snapshot.accounts = [...accounts].map(([key, account]) => ({
        avatar: null,
        banner: null,
        bgImage: null,
        music: null,
        ...account,
        ...(accountMedia.get(key) || {}),
        ...(accountActivity.get(key) || {})
    }));
    snapshot.announcements = [...announcements.values()];
    snapshot.privateChannels = [...privateChannels.values()];
    snapshot.reports = [...reports.values()];
    snapshot.messages = Object.fromEntries([...messages].map(([key, values]) => [
        key,
        [...values.values()].sort((a, b) => a.id - b.id)
    ]));
    snapshot.directMessages = Object.fromEntries([...directMessages].map(([key, values]) => [
        key,
        [...values.values()].sort((a, b) => a.id - b.id)
    ]));
    return snapshot;
}

class SupabaseStore {
    constructor(adminClient, { localCopy = null } = {}) {
        this.adminClient = adminClient;
        this.localCopy = localCopy;
        this.saveQueue = Promise.resolve();
        this.snapshot = null;
        this.rowCache = new Map();
        this.mediaCache = new Map();
        this.chunkCounts = new Map();
        this.legacyState = false;
    }

    // Reads the table in primary-key order, one page at a time. A single
    // unbounded select hits Supabase's statement timeout once media rows add
    // up, and PostgREST also caps each response (1000 rows by default), so
    // pages stay small and shrink whenever one times out.
    async fetchAllRows(columns = 'id,data', startingPageSize = LOAD_PAGE_SIZE) {
        const rows = [];
        let pageSize = startingPageSize;
        let lastId = null;
        let timeouts = 0;
        for (;;) {
            let query = this.adminClient
                .from('orbit_state')
                .select(columns)
                .order('id', { ascending: true })
                .limit(pageSize);
            if (lastId !== null) query = query.gt('id', lastId);
            const { data, error } = await query;
            if (error) {
                if (isStatementTimeout(error) && (pageSize > 1 || timeouts < LOAD_TIMEOUT_RETRIES)) {
                    if (pageSize > 1) pageSize = Math.max(1, Math.floor(pageSize / 2));
                    else timeouts += 1;
                    continue;
                }
                throw Object.assign(new Error(`Could not load Supabase app data: ${error.message}`), { code: error.code });
            }
            const page = data || [];
            rows.push(...page);
            if (page.length === 0) break;
            lastId = page[page.length - 1].id;
            timeouts = 0;
            // A short page can mean the end of the table or a server-side row cap
            // smaller than pageSize; only an empty page proves we are done.
        }
        return rows;
    }

    // The rows to start from: what's on this disk plus whatever changed since, or everything.
    async loadRows() {
        if (!this.localCopy) return this.fetchAllRows();
        const copy = await this.localCopy.read();
        if (copy) {
            const rows = await this.fetchChangedRows(copy).catch(error => {
                console.error(`Downloading the whole database instead: ${error.message}`);
                return null;
            });
            if (rows) return rows;
        }
        let rows;
        try {
            rows = await this.fetchAllRows('id,updated_at,data');
        } catch (error) {
            // A table made before rows were stamped with a time can't be compared later.
            if (error.code !== UNDEFINED_COLUMN) throw error;
            return this.fetchAllRows();
        }
        await this.localCopy.write(rows);
        return rows;
    }

    // Rows are stamped by a trigger in the database when they change. If someone set the table up
    // without it, the times never move and a copy would look fresh forever, so check it moves.
    async stampsMove(index) {
        const touch = async () => {
            const { data, error } = await this.adminClient
                .from('orbit_state')
                .upsert([{ id: STORE_VERSION_ROW_ID, data: { version: 1 } }], { onConflict: 'id' })
                .select('updated_at');
            if (error) throw new Error(error.message);
            return data?.[0]?.updated_at;
        };
        const before = index.find(row => row.id === STORE_VERSION_ROW_ID)?.updated_at || await touch();
        const after = await touch();
        return Boolean(before && after && before !== after);
    }

    async fetchChangedRows(copy) {
        const index = await this.fetchAllRows('id,updated_at', INDEX_PAGE_SIZE);
        if (!await this.stampsMove(index)) throw new Error('the database does not record when rows change');
        const wanted = index.filter(row => !row.updated_at || copy.get(row.id)?.updated_at !== row.updated_at).map(row => row.id);
        const fresh = new Map();
        let size = CHANGED_BATCH_SIZE;
        let timeouts = 0;
        for (let start = 0; start < wanted.length;) {
            const ids = wanted.slice(start, start + size);
            const { data, error } = await this.adminClient.from('orbit_state').select('id,updated_at,data').in('id', ids);
            if (error) {
                if (!isStatementTimeout(error) || (size === 1 && (timeouts += 1) > LOAD_TIMEOUT_RETRIES)) throw new Error(error.message);
                size = Math.max(1, Math.floor(size / 2));
                continue;
            }
            for (const row of data || []) fresh.set(row.id, row);
            start += ids.length;
            timeouts = 0;
        }
        const changed = new Set(wanted);
        // In the database's own order. A row deleted while this ran is in neither place, and is left out.
        const rows = index.map(row => changed.has(row.id) ? fresh.get(row.id) : copy.get(row.id)).filter(Boolean);
        // The check above always touches one row; that alone isn't worth writing the copy out again.
        if (wanted.some(id => id !== STORE_VERSION_ROW_ID) || rows.length !== copy.size) await this.localCopy.write(rows);
        console.log(`Loaded ${rows.length} database rows: ${fresh.size} downloaded, the rest were already on this disk.`);
        return rows;
    }

    async load() {
        const rows = await this.loadRows();
        this.hasState = rows.length > 0;
        this.legacyState = rows.some(row => row.id === LEGACY_ROW_ID);
        this.rowCache = new Map();
        this.chunkCounts = new Map();
        const chunkParts = new Map();
        const manifests = new Map();
        for (const row of rows) {
            if (row.id === LEGACY_ROW_ID || typeof row.id !== 'string') continue;
            if (isChunkRowId(row.id)) {
                const baseId = logicalRowId(row.id);
                const parts = chunkParts.get(baseId) || [];
                parts.push(row);
                chunkParts.set(baseId, parts);
                continue;
            }
            if (row.data?.__chunked === 1) {
                manifests.set(row.id, row.data);
                continue;
            }
            this.rowCache.set(row.id, fingerprint(JSON.stringify(row.data)));
        }
        const assembledRows = rows.filter(row => row.id === LEGACY_ROW_ID || (
            typeof row.id === 'string' && !isChunkRowId(row.id) && row.data?.__chunked !== 1
        ));
        for (const [id, manifest] of manifests) {
            const parts = (chunkParts.get(id) || [])
                .filter(part => part.data?.__chunk === 1)
                .sort((a, b) => a.data.index - b.data.index);
            if (parts.length !== manifest.chunks) {
                throw new Error(`Could not load Supabase app data: missing chunked row ${id}.`);
            }
            const serialized = parts.map(part => part.data.value).join('');
            this.rowCache.set(id, fingerprint(serialized));
            this.chunkCounts.set(id, manifest.chunks);
            assembledRows.push({ id, data: JSON.parse(serialized) });
        }
        this.snapshot = snapshotFromRows(assembledRows);
        this.mediaCache = new Map();
        for (const account of this.snapshot.accounts) {
            for (const field of ACCOUNT_MEDIA_FIELDS) {
                const id = accountMediaId(account.username.toLowerCase(), field);
                if (typeof account[field] === 'string' && this.rowCache.has(id)) this.mediaCache.set(id, account[field]);
            }
        }
        return this.snapshot;
    }

    save(state) {
        const rows = allRows(state);
        const prefixes = PARTITION_PREFIXES;
        // A full save writes message rows too, so it holds both queues.
        return this.enqueueMessages(() => this.enqueue(() => this.writeRows(rows, {
            removeMissingPrefixes: prefixes,
            removeLegacy: true
        })));
    }

    saveAccounts(state) {
        return this.enqueue(() => {
            const keep = new Set();
            const rows = accountRows(state.accounts, this.mediaCache, keep);
            return this.writeRows(rows, { removeMissingPrefixes: ['account:', 'accountMedia:'], keepIds: keep })
                .then(() => this.rememberMedia(state.accounts));
        });
    }

    rememberMedia(accounts) {
        for (const [key, account] of accounts instanceof Map ? accounts : []) {
            for (const field of ACCOUNT_MEDIA_FIELDS) {
                const id = accountMediaId(key, field);
                if (typeof account[field] === 'string' && this.rowCache.has(id)) this.mediaCache.set(id, account[field]);
                else this.mediaCache.delete(id);
            }
        }
    }

    // Saves only the named accounts, so one change doesn't re-serialize every
    // member's avatar and banner.
    saveAccountsFor(state, keys) {
        const subset = new Map();
        for (const key of keys) {
            const account = state.accounts.get(key);
            if (account) subset.set(key, account);
        }
        return this.enqueue(() => {
            const keep = new Set();
            const rows = accountRows(subset, this.mediaCache, keep);
            const removedIds = [];
            for (const [key, account] of subset) {
                for (const field of ACCOUNT_MEDIA_FIELDS) {
                    const id = accountMediaId(key, field);
                    if ((account[field] === null || account[field] === undefined) && this.rowCache.has(id)) removedIds.push(id);
                }
            }
            return this.writeRows(rows, { removedIds }).then(() => this.rememberMedia(subset));
        });
    }

    // Sign-in sessions, keyed by a hash of the cookie token (never the token itself).
    saveSessions(records, removedKeys) {
        const rows = new Map();
        for (const [key, record] of records) serializedRow(rows, rowId('session', key), record);
        return this.enqueue(() => this.writeRows(rows, {
            removedIds: removedKeys.map(key => rowId('session', key)).filter(id => this.rowCache.has(id))
        }));
    }

    saveAccountActivity(accounts) {
        return this.enqueue(() => this.writeRows(accountActivityRows(accounts)));
    }

    saveAnnouncements(state) {
        return this.savePrefix(recordRows('announcement', state.announcements, item => item.id), 'announcement:');
    }

    saveMessages(state, changes) {
        const rows = new Map();
        const removedIds = [];
        if (changes.channels) {
            for (const channelId of changes.channels) {
                for (const message of state.messages.get(channelId) || []) {
                    serializedRow(rows, rowId('message', channelId, message.id), message);
                }
            }
        }
        for (const message of changes.messages || []) {
            serializedRow(rows, rowId('message', message.channelId, message.id), message);
        }
        for (const { key, message } of changes.directMessages || []) {
            serializedRow(rows, rowId('directMessage', key, message.id), message);
        }
        for (const { channelId, id } of changes.removedMessages || []) {
            removedIds.push(rowId('message', channelId, id));
        }
        for (const { key, id } of changes.removedDirectMessages || []) {
            removedIds.push(rowId('directMessage', key, id));
        }
        if (changes.privateChannels) {
            for (const channel of changes.privateChannels) {
                serializedRow(rows, rowId('privateChannel', channel.id), channel);
            }
        }
        if (changes.reports) {
            for (const report of state.reports) {
                serializedRow(rows, rowId('report', report.id), report);
            }
        }
        // Messages have their own queue so sending one never waits behind a big
        // account or settings save. They only touch message, report and private
        // channel rows, which the other queue never writes.
        return this.enqueueMessages(() => this.writeRows(rows, {
            removeMissingPrefixes: [
                ...(changes.channels ? changes.channels.map(channelId => `message:${encodeURIComponent(channelId)}:`) : []),
                ...(changes.reports ? ['report:'] : [])
            ],
            removedIds
        }));
    }

    saveExtras(state) {
        // Built when its turn in the queue comes, so a save that waited picks up every change made meanwhile.
        return this.enqueue(() => this.writeRows(extraRows(state.extras), { removeMissingPrefixes: ['extra:', 'extraPlus:'] }));
    }

    savePrefix(rows, prefix) {
        return this.enqueue(() => this.writeRows(rows, { removeMissingPrefixes: [prefix] }));
    }

    enqueueMessages(operation) {
        const result = (this.messageQueue || Promise.resolve()).then(operation);
        this.messageQueue = result.catch(() => {});
        return result;
    }

        enqueue(operation) {
        const result = this.saveQueue.then(operation);
        this.saveQueue = result.catch(() => {});
        return result;
    }

    async writeRows(rows, { removeMissingPrefixes = [], removedIds = [], removeLegacy = false, keepIds = null } = {}) {
        const staleLogicalIds = [...this.rowCache.keys()].filter(id =>
            removeMissingPrefixes.some(prefix => id.startsWith(prefix) && !rows.has(id) && !keepIds?.has(id))
        );
        const deleteLogicalIds = [...new Set([...removedIds.map(logicalRowId), ...staleLogicalIds])];

        const changedLogicalRows = [...rows]
            .map(([id, serialized]) => [id, serialized, fingerprint(serialized)])
            .filter(([id, , print]) => this.rowCache.get(id) !== print);

        const physicalUpserts = [];
        const staleChunkIds = [];
        for (const [id, serialized] of changedLogicalRows) {
            const physical = chunkRows(id, serialized);
            physicalUpserts.push(...physical);
            const nextChunkCount = physical[0].data?.__chunked === 1 ? physical[0].data.chunks : 0;
            const previousChunkCount = this.chunkCounts.get(id) || 0;
            for (let index = nextChunkCount; index < previousChunkCount; index += 1) {
                staleChunkIds.push(`${id}${CHUNK_SUFFIX}${index}`);
            }
        }

        let batch = [];
        let batchBytes = 0;
        const saveBatch = async () => {
            if (!batch.length) return;
            const { error } = await this.adminClient
                .from('orbit_state')
                .upsert(batch.map(({ id, data }) => ({ id, data })), { onConflict: 'id' });
            if (error) {
                throw new Error(`Could not save Supabase app data: ${error.message}`);
            }
            batch = [];
            batchBytes = 0;
        };
        for (const row of physicalUpserts) {
            const rowBytes = Buffer.byteLength(row.serialized);
            if (batch.length && (batch.length >= UPSERT_BATCH_SIZE
                || batchBytes + rowBytes > MAX_UPSERT_BATCH_BYTES)) {
                await saveBatch();
            }
            batch.push(row);
            batchBytes += rowBytes;
        }
        await saveBatch();

        for (const [id, serialized, print] of changedLogicalRows) {
            this.rowCache.set(id, print);
            const physical = chunkRows(id, serialized);
            const nextChunkCount = physical[0].data?.__chunked === 1 ? physical[0].data.chunks : 0;
            if (nextChunkCount > 0) this.chunkCounts.set(id, nextChunkCount);
            else this.chunkCounts.delete(id);
        }

        const deleteIds = [...staleChunkIds];
        for (const id of deleteLogicalIds) {
            deleteIds.push(id);
            const chunkCount = this.chunkCounts.get(id) || 0;
            for (let index = 0; index < chunkCount; index += 1) {
                deleteIds.push(`${id}${CHUNK_SUFFIX}${index}`);
            }
        }
        if (removeLegacy && this.legacyState) deleteIds.push(LEGACY_ROW_ID);

        const uniqueDeleteIds = [...new Set(deleteIds)];
        for (let index = 0; index < uniqueDeleteIds.length; index += DELETE_BATCH_SIZE) {
            const deleteBatch = uniqueDeleteIds.slice(index, index + DELETE_BATCH_SIZE);
            const { error } = await this.adminClient
                .from('orbit_state')
                .delete()
                .in('id', deleteBatch);
            if (error) {
                throw new Error(`Could not clean up Supabase app data: ${error.message}`);
            }
            for (const id of deleteBatch) {
                const logicalId = logicalRowId(id);
                if (logicalId === id) {
                    this.rowCache.delete(id);
                    this.chunkCounts.delete(id);
                }
                if (id === LEGACY_ROW_ID) this.legacyState = false;
            }
        }
    }
}

module.exports = { createSupabaseClients, SupabaseStore };
