const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const { createSupabaseClients, SupabaseStore } = require('../supabase-store.js');
const {
    getUserStorePath,
    createChatState,
    createChatServer
} = require('../bot.js');

function createMockSupabaseClients(initialRows = [], { maxRows = 1000, timeoutAboveRows = Infinity } = {}) {
    const storedRows = new Map(initialRows.map(row => [row.id, row]));
    let upsertCount = 0;
    const upsertedIdBatches = [];
    const selectPageSizes = [];
    const user = { id: 'auth-user-1', email: 'alice@example.com' };
    // Mirrors PostgREST: results are capped at maxRows, and a page larger than
    // timeoutAboveRows fails like a Postgres statement timeout.
    const selectQuery = () => {
        let afterId = null;
        let limit = Infinity;
        let ordered = false;
        const query = {
            order(column) { assert.equal(column, 'id'); ordered = true; return query; },
            gt(column, value) { assert.equal(column, 'id'); afterId = value; return query; },
            limit(count) { limit = count; return query; },
            then(resolve, reject) {
                const requested = Math.min(limit, maxRows);
                selectPageSizes.push(limit);
                if (limit > timeoutAboveRows) {
                    return Promise.resolve({
                        data: null,
                        error: { code: '57014', message: 'canceling statement due to statement timeout' }
                    }).then(resolve, reject);
                }
                let rows = [...storedRows.values()];
                if (ordered) rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
                if (afterId !== null) rows = rows.filter(row => row.id > afterId);
                return Promise.resolve({ data: rows.slice(0, requested), error: null }).then(resolve, reject);
            }
        };
        return query;
    };
    const admin = {
        from(table) {
            assert.equal(table, 'orbit_state');
            return {
                select() {
                    return selectQuery();
                },
                upsert: async rows => {
                    upsertCount += 1;
                    upsertedIdBatches.push(rows.map(row => row.id));
                    for (const row of rows) storedRows.set(row.id, row);
                    return { error: null };
                },
                delete() {
                    return {
                        in: async (column, ids) => {
                            assert.equal(column, 'id');
                            for (const id of ids) storedRows.delete(id);
                            return { error: null };
                        }
                    };
                }
            };
        },
        auth: {
            admin: {
                createUser: async ({ email, password, email_confirm, user_metadata }) => {
                    assert.equal(email, 'alice@example.com');
                    assert.equal(password, 'safe-password-123');
                    assert.equal(email_confirm, true);
                    assert.equal(user_metadata.username, 'Alice');
                    return {
                        data: { user: { ...user, email, identities: [{ id: user.id }] } },
                        error: null
                    };
                },
                deleteUser: async () => ({ error: null }),
                updateUserById: async () => ({ error: null })
            }
        }
    };
    const auth = {
        auth: {
            signUp: async ({ email }) => ({
                data: {
                    user: { ...user, email, identities: [{ id: user.id }] },
                    session: { access_token: 'signup-token' }
                },
                error: null
            }),
            signInWithPassword: async ({ email, password }) => ({
                data: {
                    user: email === user.email && password === 'safe-password-123' ? user : null,
                    session: null
                },
                error: email === user.email && password === 'safe-password-123' ? null : new Error('Invalid credentials')
            }),
            resetPasswordForEmail: async () => ({ error: null }),
            getUser: async token => ({
                data: { user: token === 'recovery-token' ? user : null },
                error: token === 'recovery-token' ? null : new Error('Invalid token')
            })
        }
    };
    return {
        clients: { admin, auth },
        getStoredRows: () => [...storedRows.values()],
        getStoredData: () => {
            const result = {
                accounts: [],
                announcements: [],
                messages: {},
                directMessages: {},
                privateChannels: [],
                reports: []
            };
            const accountActivity = new Map();
            const accountMedia = new Map();
            const assembledRows = [];
            const chunkParts = new Map();
            const manifests = new Map();
            for (const row of storedRows.values()) {
                if (typeof row.id === 'string' && row.id.includes('#chunk#')) {
                    const baseId = row.id.slice(0, row.id.indexOf('#chunk#'));
                    (chunkParts.get(baseId) || chunkParts.set(baseId, []).get(baseId)).push(row);
                    continue;
                }
                if (row.data?.__chunked === 1) {
                    manifests.set(row.id, row.data);
                    continue;
                }
                assembledRows.push(row);
            }
            for (const [id, manifest] of manifests) {
                const parts = (chunkParts.get(id) || [])
                    .filter(part => part.data?.__chunk === 1)
                    .sort((a, b) => a.data.index - b.data.index);
                if (parts.length !== manifest.chunks) {
                    throw new Error(`Missing chunked row ${id}`);
                }
                assembledRows.push({ id, data: JSON.parse(parts.map(part => part.data.value).join('')) });
            }
            for (const { id, data } of assembledRows) {
                const parts = id.split(':');
                if (id === 'main') Object.assign(result, data);
                else if (parts[0] === 'account' && parts.length === 2) result.accounts.push(data);
                else if (parts[0] === 'accountMedia' && parts.length === 3) {
                    const key = decodeURIComponent(parts[1]);
                    const field = parts[2];
                    const media = accountMedia.get(key) || {};
                    media[field] = data?.value ?? null;
                    accountMedia.set(key, media);
                }
                else if (parts[0] === 'accountActivity') {
                    accountActivity.set(decodeURIComponent(parts[1]), data);
                }
                else if (parts[0] === 'announcement') result.announcements.push(data);
                else if (parts[0] === 'privateChannel') result.privateChannels.push(data);
                else if (parts[0] === 'report') result.reports.push(data);
                else if (parts[0] === 'message') {
                    (result.messages[decodeURIComponent(parts[1])] ||= []).push(data);
                } else if (parts[0] === 'directMessage') {
                    (result.directMessages[decodeURIComponent(parts[1])] ||= []).push(data);
                }
            }
            result.accounts = result.accounts.map(account => {
                const key = account.username.toLowerCase();
                return {
                    avatar: null,
                    banner: null,
                    music: null,
                    ...account,
                    ...(accountMedia.get(key) || {}),
                    ...(accountActivity.get(key) || {})
                };
            });
            return result;
        },
        getUpsertCount: () => upsertCount,
        getUpsertedIdBatches: () => upsertedIdBatches,
        getSelectPageSizes: () => selectPageSizes
    };
}

test('stores accounts in the Railway volume when one is mounted', () => {
    assert.equal(
        getUserStorePath({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }),
        '/data/users.json'
    );
    assert.equal(
        getUserStorePath({ RAILWAY_VOLUME_MOUNT_PATH: '/data', USER_STORE_PATH: '/accounts/users.json' }),
        '/accounts/users.json'
    );
});

test('requires complete Supabase configuration rather than silently falling back', () => {
    assert.equal(createSupabaseClients({}), null);
    assert.throws(
        () => createSupabaseClients({ SUPABASE_URL: 'https://project.supabase.co' }),
        /SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY/
    );
});

// The original profile fields; newer community fields are checked separately.
const CORE_PROFILE_FIELDS = ['username', 'bio', 'avatar', 'music', 'status', 'role', 'banner', 'decoration', 'profileEffect'];
function coreProfile(profile) {
    return Object.fromEntries(CORE_PROFILE_FIELDS.map(key => [key, profile[key]]));
}

async function startServer(t, options = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-chat-test-'));
    const userStorePath = options.userStorePath || path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath, ...options });
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));
    const address = server.address();
    return `http://127.0.0.1:${address.port}`;
}

async function join(baseUrl, username, email = `${username.toLowerCase()}@example.com`, password = 'safe-password-123') {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password })
    });
    return {
        response,
        cookie: response.headers.get('set-cookie')?.split(';')[0]
    };
}

test('the page script has no syntax errors', async () => {
    const vm = require('node:vm');
    const page = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    assert.ok(scripts.length > 0);
    for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script), 'inline script compiles');
    // A second top-level function with the same name silently replaces the first.
    for (const script of scripts) {
        const names = [...script.matchAll(/^ {8}(?:async )?function (\w+)/gm)].map(found => found[1]);
        assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), [], 'no function is declared twice');
    }
});

test('serves the chat app with security headers and no external chat integration', async t => {
    const baseUrl = await startServer(t);
    const response = await fetch(baseUrl);
    const page = await response.text();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(response.headers.get('content-security-policy'), /media-src 'self' data: blob:/);
    assert.match(page, /Orbit community/);
    assert.doesNotMatch(page, /@bot|Ollama|bot-badge/);
    assert.match(page, /Username or email/);
    assert.match(page, /Create account/);
    assert.match(page, /:root\[data-theme="orange"\]/);
    assert.match(page, /--accent: #f59e0b/);
    assert.match(page, /<option value="orange">Orange theme<\/option>/);
    assert.match(page, /'violet', 'ocean', 'rose', 'orange'/);
    assert.match(page, /id="attach-image"/);
    assert.match(page, /message-reply-button/);
    assert.match(page, /\.message\.has-reply \.message-text \{/);
    assert.match(page, /\.message\.has-reply \.message-image \{/);
    assert.match(page, /message\.replyTo \? ' has-reply' : ''/);
    assert.doesNotMatch(page, /\.message\.has-reply \{[^}]*background/);
    assert.match(page, /id="moderation-dialog"/);
    assert.match(page, /id="notification-toggle"/);
    assert.match(page, /id="notification-panel"/);
    assert.match(page, /id="announcement-alert"/);
    assert.match(page, /id="announcement-form"/);
    assert.match(page, /id="backup-link-open"/);
    assert.match(page, /id="backup-link-open-chat"/);
    assert.match(page, /id="backup-link-output"/);
    assert.match(page, /Generate a cache-busted link/);
    assert.match(page, /https:\/\/esakura\.lol\//);
    assert.match(page, /orbit_backup/);
    assert.doesNotMatch(page, /translate\.goog|translate\.google/);
    assert.match(page, /id="announcement-category"/);
    assert.match(page, /id="announcement-image"/);
    assert.match(page, /id="announcement-alert-image"/);
    assert.match(page, /profile-editor-preview-panel/);
    assert.match(page, /pointerenter/);
    assert.match(page, /id="message-search-dialog"/);
    assert.match(page, /id="pins-dialog"/);
    assert.match(page, /id="thread-dialog"/);
    assert.match(page, /id="edit-message-dialog"/);
    assert.match(page, /id="typing-indicator"/);
    assert.match(page, /id="load-older"/);
    assert.match(page, /id="channel-create-open"/);
    assert.match(page, /id="invite-form"/);
    assert.match(page, /id="channel-mute-toggle"/);
    assert.match(page, /id="unread-jump"/);
    assert.match(page, /id="poll-form"/);
    assert.match(page, /id="event-form"/);
    assert.match(page, /id="report-form"/);
    assert.match(page, /id="reports-dialog"/);
    assert.match(page, /id="voice-stage"/);
    assert.match(page, /id="voice-rail"/);
    assert.match(page, /Up to 25 people per channel/);
    assert.match(page, /function downloadEventCalendar/);
    assert.match(page, /function loadOlderMessages/);
    assert.match(page, /function refreshReports/);
    assert.match(page, /id="member-rank-filter"/);
    assert.match(page, /row\.dataset\.memberKey = username\.toLowerCase\(\)/);
    assert.match(page, /top\.append\(name\);[\s\S]{0,300}top\.append\(rank, customRoles\)/);
    assert.match(page, /row\.append\(avatar, main, dot\)/);
    assert.doesNotMatch(page, /nameplate/);
    assert.match(page, /const existingRows = new Map/);
    assert.match(page, /element\.insertBefore\(row, element\.children\[index\] \|\| null\)/);
    assert.match(page, /id="theme-select"/);
    assert.match(page, /message-reaction/);
    assert.match(page, /\.message-reaction-picker \{ display: flex/);
    assert.match(page, /\.message-reaction-picker\[hidden\] \{ display: none/);
    assert.match(page, /picker\.className = 'message-reaction-picker'/);
    assert.match(page, /addTool\('React'/);
    assert.doesNotMatch(page, /\.message:hover \.message-reaction-picker/);
    assert.match(page, /changesAfter=\$\{appState\.lastMessageRevision\}/);
    assert.match(page, /id="developer-tools-topbar"/);
    assert.match(page, /\.admin-dialog\[open\] \{ animation: tool-panel-enter/);
    assert.match(page, /\.notification-panel:not\(\[hidden\]\) \{ transform-origin: top right; animation: notification-enter/);
    assert.match(page, /\.topbar \{ position: relative; z-index: 5;/);
    assert.match(page, /\.announcement-alert\[open\] \{ animation: announcement-enter/);
    assert.match(page, /prefers-reduced-motion: reduce/);
    assert.match(page, /id="moderation-duration"/);
    assert.match(page, /id="moderation-reason"/);
    assert.match(page, /channel: appState\.channel/);
    assert.doesNotMatch(page, /replied-to-target/);
    assert.match(page, /\.message-scroll \{ display: flex; min-height: 0;/);
    assert.match(page, /@keyframes content-enter/);
    assert.match(page, /profile-edit-form\.editor-enter/);
    assert.match(page, /id="onboarding-dialog"/);
    assert.match(page, /id="onboarding-checklist"/);
    assert.match(page, /id="onboarding-open"/);
    assert.match(page, /decoration-orbit/);
    assert.match(page, /function setAvatarDecoration/);
    assert.match(page, /setAvatarDecoration\(avatar, authorProfile\?\.decoration, true\)/);
    assert.match(page, /setAvatarDecoration\(avatar, user\.decoration, true\)/);
    assert.match(page, /function refreshMessageAvatars/);
    assert.match(page, /\.avatar img\.avatar-decoration-art/);
    assert.match(page, /memberRoleIcons/);
    assert.match(page, /\.effect-aurora/);
    assert.match(page, /profile-rank-label/);
    assert.doesNotMatch(page, /Upload your own avatar decoration/);
    assert.match(page, /prefers-reduced-motion: reduce/);
    assert.doesNotMatch(page, /https?:\/\/(?!www\.w3\.org\/2000\/svg|www\.youtube-nocookie\.com['/]|w\.soundcloud\.com['/]|aiwebsitedetector\.com\/|ko-fi\.com\/|esakura\.lol['/])/);
});

test('generates fresh cache-busted regular links', async t => {
    const baseUrl = await startServer(t);
    const page = await (await fetch(baseUrl)).text();
    const match = page.match(/function generateCacheBustedLink\(\) \{[\s\S]*?\n        \}/);
    assert.ok(match);
    const generate = new Function('crypto', `${match[0]}; return generateCacheBustedLink;`)(webcrypto);
    const first = new URL(generate());
    const second = new URL(generate());

    assert.equal(first.hostname, 'esakura.lol');
    assert.ok(first.searchParams.get('orbit_backup'));
    assert.notEqual(first.searchParams.get('orbit_backup'), second.searchParams.get('orbit_backup'));
    assert.doesNotMatch(first.href, /translate\.goog|translate\.google/);
});

test('serves a compressed, revalidatable chat page', async t => {
    const baseUrl = await startServer(t);
    const response = await fetch(baseUrl, {
        headers: { 'Accept-Encoding': 'br' }
    });

    assert.equal(response.headers.get('content-encoding'), 'br');
    assert.match(response.headers.get('vary'), /Accept-Encoding/);
    assert.match(response.headers.get('etag'), /^"/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');

    const gzip = await fetch(baseUrl, {
        headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(gzip.headers.get('content-encoding'), 'gzip');
    assert.notEqual(gzip.headers.get('etag'), response.headers.get('etag'));

    const revalidated = await fetch(baseUrl, {
        headers: {
            'Accept-Encoding': 'br',
            'If-None-Match': response.headers.get('etag')
        }
    });
    assert.equal(revalidated.status, 304);
});

test('loads every Supabase row in pages despite row caps and statement timeouts', async () => {
    const rows = [];
    for (let id = 1; id <= 2600; id += 1) {
        rows.push({ id: `message:general:${id}`, data: { id, channelId: 'general', author: 'Alice', content: `m${id}`, createdAt: new Date(0).toISOString() } });
    }
    rows.push({ id: 'account:alice', data: { username: 'Alice', email: 'alice@example.com', role: 'member' } });
    // Server caps responses at 1000 rows and times out any page larger than 20.
    const supabase = createMockSupabaseClients(rows, { maxRows: 1000, timeoutAboveRows: 20 });
    const store = new SupabaseStore(supabase.clients.admin);
    const snapshot = await store.load();

    assert.equal(snapshot.messages.general.length, 2600);
    assert.equal(snapshot.accounts.length, 1);
    assert.ok(supabase.getSelectPageSizes().every(size => Number.isFinite(size)), 'every select is bounded');
    assert.ok(supabase.getSelectPageSizes().includes(12), 'page size shrinks after a timeout');
});

test('saving accounts skips unchanged media without deleting it', async () => {
    const song = `data:audio/mpeg;base64,${Buffer.alloc(300000).toString('base64')}`;
    const supabase = createMockSupabaseClients([]);
    const store = new SupabaseStore(supabase.clients.admin);
    await store.load();
    const accounts = new Map([['alice', { username: 'Alice', email: 'alice@example.com', role: 'member', avatar: null, banner: null, music: song }]]);
    await store.saveAccounts({ accounts });
    const mediaIds = () => supabase.getStoredRows().map(row => row.id).filter(id => id.startsWith('accountMedia:'));
    const before = mediaIds();
    assert.ok(before.length > 0, 'media saved');

    const batches = supabase.getUpsertedIdBatches().length;
    accounts.get('alice').role = 'moderator';
    await store.saveAccounts({ accounts });
    await store.saveAccountsFor({ accounts }, ['alice']);
    const written = supabase.getUpsertedIdBatches().slice(batches).flat();
    assert.ok(written.includes('account:alice'));
    assert.equal(written.some(id => id.startsWith('accountMedia:')), false, 'unchanged song not rewritten');
    assert.deepEqual(mediaIds(), before, 'unchanged song not deleted');

    accounts.get('alice').music = null;
    await store.saveAccountsFor({ accounts }, ['alice']);
    assert.deepEqual(mediaIds(), [], 'removed song deleted');
});

test('reports a Supabase load failure that is not a timeout', async () => {
    const admin = {
        from: () => ({
            select: () => {
                const query = { order: () => query, limit: () => query, gt: () => query,
                    then: resolve => resolve({ data: null, error: { code: '42P01', message: 'relation does not exist' } }) };
                return query;
            }
        })
    };
    await assert.rejects(new SupabaseStore(admin).load(), /Could not load Supabase app data: relation does not exist/);
});

test('requires an account session before reading channels or messages', async t => {
    const baseUrl = await startServer(t);
    const channels = await fetch(`${baseUrl}/api/channels`);
    const messages = await fetch(`${baseUrl}/api/messages?channel=general`);
    const directMessages = await fetch(`${baseUrl}/api/dms`);
    const notifications = await fetch(`${baseUrl}/api/notifications`);
    const onboarding = await fetch(`${baseUrl}/api/onboarding/me`);

    assert.equal(channels.status, 401);
    assert.equal(messages.status, 401);
    assert.equal(directMessages.status, 401);
    assert.equal(notifications.status, 401);
    assert.equal(onboarding.status, 401);
});
test('creates an account including the former Orbit bot name and prevents duplicates', async t => {
    const baseUrl = await startServer(t);
    const alice = await join(baseUrl, 'Alice', 'alice@example.com');
    const duplicateUsername = await join(baseUrl, 'alice', 'alice2@example.com');
    const duplicateEmail = await join(baseUrl, 'Alice2', 'ALICE@example.com');
    const formerBotName = await join(baseUrl, 'Orbit', 'orbit@example.com');

    assert.equal(alice.response.status, 201);
    assert.match(alice.cookie, /^chat_session=[a-f0-9]{48}$/);
    assert.equal(duplicateUsername.response.status, 409);
    assert.match((await duplicateUsername.response.json()).error, /already registered/);
    assert.equal(duplicateEmail.response.status, 409);
    assert.equal(formerBotName.response.status, 201);
});

test('stores community data and XP in Supabase and restores them after a restart', async t => {
    const state = createChatState();
    state.activitySaveDelayMs = 50;
    const supabase = createMockSupabaseClients();
    const baseUrl = await startServer(t, { state, supabaseClients: supabase.clients });
    const registration = await join(baseUrl, 'Alice');
    const headers = { 'Content-Type': 'application/json', Cookie: registration.cookie };
    const sendAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const scheduled = await fetch(`${baseUrl}/api/scheduled`, {
        method: 'POST', headers, body: JSON.stringify({ channel: 'general', content: 'Later', sendAt })
    });
    assert.equal(scheduled.status, 201);
    const message = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST', headers, body: JSON.stringify({ channel: 'general', content: 'Earn XP' })
    });
    assert.equal(message.status, 201);
    const xp = state.accounts.get('alice').xp;
    assert.ok(xp > 0);
    // XP is saved in a batch shortly after the message.
    await new Promise(resolve => setTimeout(resolve, 200));
    const rows = supabase.getStoredRows();
    assert.ok(rows.some(row => row.id === 'extra:scheduled'), 'community data is saved as its own rows');
    const activity = rows.find(row => row.id === 'accountActivity:alice');
    assert.equal(activity.data.xp, xp, 'XP lives in the small activity row');
    assert.equal(rows.find(row => row.id === 'account:alice').data.xp, undefined);

    const restartedState = createChatState();
    const restartedServer = await createChatServer({
        host: '127.0.0.1',
        port: 0,
        userStorePath: path.join(os.tmpdir(), `supabase-extras-${process.pid}.json`),
        state: restartedState,
        supabaseClients: supabase.clients
    });
    t.after(() => new Promise(resolve => restartedServer.close(() => resolve())));
    assert.equal(restartedState.extras.scheduled.messages.length, 1);
    assert.equal(restartedState.extras.scheduled.messages[0].content, 'Later');
    assert.equal(restartedState.accounts.get('alice').xp, xp);
});

test('keeps each feature in its own Supabase row and still loads the older single-row format', async t => {
    // Older saves kept every feature's data in one 'extra:plus' row.
    const legacyPlus = { fun: { wallets: { alice: 120 } }, bounties: { items: [], nextId: 4 }, roles: [] };
    const supabase = createMockSupabaseClients([
        { id: 'meta:partitioned-v1', data: { version: 1 } },
        { id: 'extra:plus', data: legacyPlus }
    ]);
    const state = createChatState();
    const baseUrl = await startServer(t, { state, supabaseClients: supabase.clients });
    assert.deepEqual(state.extras.plus.fun, legacyPlus.fun, 'the older row loads');
    assert.equal(state.extras.plus.bounties.nextId, 4);
    const registration = await join(baseUrl, 'Alice');
    const scheduled = await fetch(`${baseUrl}/api/scheduled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: registration.cookie },
        body: JSON.stringify({ channel: 'general', content: 'Later', sendAt: new Date(Date.now() + 3600000).toISOString() })
    });
    assert.equal(scheduled.status, 201);
    const rows = supabase.getStoredRows();
    assert.ok(!rows.some(row => row.id === 'extra:plus'), 'the single big row is replaced');
    assert.deepEqual(rows.find(row => row.id === 'extraPlus:fun').data, legacyPlus.fun);
    assert.equal(rows.find(row => row.id === 'extraPlus:bounties').data.nextId, 4);

    // A change to one feature only re-uploads that feature's row.
    const batchesBefore = supabase.getUpsertedIdBatches().length;
    state.extras.plus.fun.wallets.alice = 150;
    const again = await fetch(`${baseUrl}/api/scheduled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: registration.cookie },
        body: JSON.stringify({ channel: 'general', content: 'Later again', sendAt: new Date(Date.now() + 7200000).toISOString() })
    });
    assert.equal(again.status, 201);
    const written = supabase.getUpsertedIdBatches().slice(batchesBefore).flat();
    assert.ok(written.includes('extraPlus:fun') && written.includes('extra:scheduled'));
    assert.ok(!written.includes('extraPlus:bounties'), 'unchanged features are not re-sent');

    const restartedState = createChatState();
    const restartedServer = await createChatServer({
        host: '127.0.0.1',
        port: 0,
        userStorePath: path.join(os.tmpdir(), `supabase-plus-${process.pid}.json`),
        state: restartedState,
        supabaseClients: supabase.clients
    });
    t.after(() => new Promise(resolve => restartedServer.close(() => resolve())));
    assert.equal(restartedState.extras.plus.fun.wallets.alice, 150);
    assert.equal(restartedState.extras.plus.bounties.nextId, 4);
    assert.equal(restartedState.extras.scheduled.messages.length, 2);
});

test('reading a channel never waits for the database, and everyone’s markers are saved in one go', async t => {
    const state = createChatState();
    state.activitySaveDelayMs = 150;
    const supabase = createMockSupabaseClients();
    const baseUrl = await startServer(t, { state, supabaseClients: supabase.clients });
    const people = [(await join(baseUrl, 'Alice')).cookie];
    // The pretend Supabase only signs up Alice, so the others are copies of her.
    const [[, session]] = state.sessions;
    for (const name of ['Bob', 'Cara']) {
        const token = require('node:crypto').randomBytes(24).toString('hex');
        state.accounts.set(name.toLowerCase(), { ...structuredClone(state.accounts.get('alice')), username: name, email: `${name}@example.com` });
        state.sessions.set(require('node:crypto').createHash('sha256').update(`orbit-session:${token}`).digest('hex'),
            { ...session, userId: name.toLowerCase() });
        people.push(`chat_session=${token}`);
    }
    await state.supabaseStore.saveAccounts(state);
    const call = (cookie, url, body) => fetch(`${baseUrl}${url}`, body === undefined ? { headers: { Cookie: cookie } }
        : { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
    const message = (await (await call(people[0], '/api/messages', { channel: 'general', content: 'Hello' })).json()).message;
    await new Promise(resolve => setTimeout(resolve, 400));

    // Hold the save queue, as a slow database would: reading must still answer.
    let release;
    const lockHeld = state.supabaseStore.enqueue(() => new Promise(resolve => { release = resolve; }));
    const failsafe = setTimeout(() => release(), 4000);
    const before = supabase.getUpsertedIdBatches().length;
    const replies = await Promise.race([
        Promise.all(people.slice(1).map(cookie => call(cookie, '/api/channels/general/read', {}).then(response => response.json()))),
        new Promise((resolve, reject) => setTimeout(() => reject(new Error('reading waited for the database')), 3000).unref())
    ]);
    for (const reply of replies) {
        assert.equal(reply.readId, message.id);
        assert.equal(reply.channels.find(channel => channel.id === 'general').count, 0, 'the new counts come back with it');
    }
    // Reading the same thing again, or an older message, changes nothing.
    assert.equal((await (await call(people[1], '/api/channels/general/read', {})).json()).readId, message.id);
    clearTimeout(failsafe);
    release();
    await lockHeld;
    await new Promise(resolve => setTimeout(resolve, 500));
    const written = supabase.getUpsertedIdBatches().slice(before);
    assert.equal(written.length, 1, 'one save for everyone');
    assert.deepEqual([...written[0]].sort(), ['accountActivity:bob', 'accountActivity:cara']);

    const restartedState = createChatState();
    const restarted = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(os.tmpdir(), `supabase-read-${process.pid}.json`),
        state: restartedState, supabaseClients: supabase.clients
    });
    t.after(() => new Promise(resolve => restarted.close(() => resolve())));
    assert.equal(restartedState.accounts.get('bob').channelReadIds.general, message.id);
    assert.equal(restartedState.accounts.get('cara').channelReadIds.general, message.id);
});

test('read markers saved the older way, inside the profile row, still load', async t => {
    const supabase = createMockSupabaseClients();
    const state = createChatState();
    state.activitySaveDelayMs = 50;
    const baseUrl = await startServer(t, { state, supabaseClients: supabase.clients });
    await join(baseUrl, 'Alice');
    await new Promise(resolve => setTimeout(resolve, 200));
    const rows = structuredClone(supabase.getStoredRows());
    rows.find(row => row.id === 'account:alice').data.channelReadIds = { general: 41 };
    delete rows.find(row => row.id === 'accountActivity:alice').data.channelReadIds;
    const older = createMockSupabaseClients(rows);
    const restartedState = createChatState();
    const restarted = await createChatServer({
        host: '127.0.0.1', port: 0, userStorePath: path.join(os.tmpdir(), `supabase-read-old-${process.pid}.json`),
        state: restartedState, supabaseClients: older.clients
    });
    t.after(() => new Promise(resolve => restarted.close(() => resolve())));
    assert.equal(restartedState.accounts.get('alice').channelReadIds.general, 41);
});

test('who is typing comes along with new messages, without the people you blocked or yourself', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const alice = (await join(baseUrl, 'Alice')).cookie, bob = (await join(baseUrl, 'Bob')).cookie;
    await join(baseUrl, 'Cara');
    state.accounts.get('alice').blockedUsers = ['cara'];
    const soon = Date.now() + 5000;
    state.typing.set('general', new Map([['alice', soon], ['bob', soon], ['cara', soon]]));
    const typing = async cookie => (await (await fetch(`${baseUrl}/api/messages?channel=general&after=0`, { headers: { Cookie: cookie } })).json()).typing;
    assert.deepEqual(await typing(alice), ['Bob']);
    assert.deepEqual((await typing(bob)).sort(), ['Alice', 'Cara']);
    state.typing.get('general').set('alice', Date.now() - 1);
    assert.deepEqual(await typing(bob), ['Cara'], 'people who stopped drop off');
});

test('no style rule makes the browser recheck the whole chat when one message arrives', async () => {
    const page = await fs.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const selectors = page.slice(0, page.lastIndexOf('</style>')).split('\n')
        .filter(line => line.includes('{') && /\[class|is-scrolling|:has\(/.test(line)).map(line => line.slice(0, line.indexOf('{')));
    assert.ok(selectors.length > 10, 'the styles were found');
    // A loose class match with something nested under it is checked again on every class change, anywhere.
    assert.deepEqual(selectors.filter(rule => /\[class[^\]]*\][^\s,]* +[a-z.#*:[]/i.test(rule)), []);
    // The chat gets this class each time it scrolls to a new message, so what's under it has to be exact.
    assert.ok(selectors.some(rule => rule.includes('.is-scrolling')));
    assert.deepEqual(selectors.filter(rule => /\.is-scrolling[^,]*\[class/.test(rule)), []);
    assert.deepEqual(selectors.filter(rule => /\.(channels|message-scroll|message-list|members)[\w-]*:has\(/.test(rule)), []);
});

test('profile pictures are served fresh after a change even though decoded files are cached', async t => {
    const baseUrl = await startServer(t);
    const registration = await join(baseUrl, 'Alice');
    const headers = { 'Content-Type': 'application/json', Cookie: registration.cookie };
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pS8AAAAASUVORK5CYII=';
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const fetchAvatar = async () => {
        const response = await fetch(`${baseUrl}/media/alice/avatar`, { headers: { Cookie: registration.cookie } });
        return { type: response.headers.get('content-type'), first: Buffer.from(await response.arrayBuffer())[0] };
    };
    assert.equal((await fetch(`${baseUrl}/api/profile/me`, { method: 'PUT', headers, body: JSON.stringify({ avatar: png }) })).status, 200);
    assert.deepEqual(await fetchAvatar(), { type: 'image/png', first: 0x89 });
    assert.deepEqual(await fetchAvatar(), { type: 'image/png', first: 0x89 }, 'a second request is served from the cache');
    assert.equal((await fetch(`${baseUrl}/api/profile/me`, { method: 'PUT', headers, body: JSON.stringify({ avatar: gif }) })).status, 200);
    assert.deepEqual(await fetchAvatar(), { type: 'image/gif', first: 0x47 }, 'the new picture replaces the cached one');
    assert.equal((await fetch(`${baseUrl}/api/profile/me`, { method: 'PUT', headers, body: JSON.stringify({ avatar: null }) })).status, 200);
    assert.equal((await fetch(`${baseUrl}/media/alice/avatar`, { headers: { Cookie: registration.cookie } })).status, 404);
});

test('uses Supabase Auth for passwords and persists account profiles in Postgres', async t => {
    const state = createChatState();
    state.activitySaveDelayMs = 50;
    const supabase = createMockSupabaseClients();
    const baseUrl = await startServer(t, { state, supabaseClients: supabase.clients });
    const registration = await join(baseUrl, 'Alice');
    const storedAccount = supabase.getStoredData().accounts[0];
    const upsertsBeforeMessage = supabase.getUpsertCount();
    const batchesBeforeMessage = supabase.getUpsertedIdBatches().length;
    const messageResponse = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: registration.cookie },
        body: JSON.stringify({ channel: 'general', content: 'Stored in Supabase.' })
    });
    assert.equal(messageResponse.status, 201);
    // Only the message is written while sending; activity follows in a batch.
    assert.deepEqual(supabase.getUpsertedIdBatches().slice(batchesBeforeMessage), [['message:general:1']]);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(supabase.getUpsertCount(), upsertsBeforeMessage + 2);
    assert.deepEqual(
        supabase.getUpsertedIdBatches().slice(batchesBeforeMessage),
        [['message:general:1'], ['accountActivity:alice']]
    );
    assert.equal(supabase.getStoredData().accounts[0].messageCount, 1);
    assert.equal(supabase.getStoredRows().some(row => row.id === 'main'), false);
    const reaction = await fetch(`${baseUrl}/api/messages/1/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: registration.cookie },
        body: JSON.stringify({ channel: 'general', emoji: '👍' })
    });
    assert.equal(reaction.status, 200);
    assert.deepEqual(supabase.getUpsertedIdBatches().at(-1), ['message:general:1']);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Alice', password: 'safe-password-123' })
    });
    const emailLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'alice@example.com', password: 'safe-password-123' })
    });
    const recovery = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Alice' })
    });
    const passwordUpdate = await fetch(`${baseUrl}/api/auth/update-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'recovery-token', password: 'new-safe-password-123' })
    });
    const restartedState = createChatState();
    const restartedServer = await createChatServer({
        host: '127.0.0.1',
        port: 0,
        userStorePath: path.join(os.tmpdir(), `supabase-restart-${process.pid}.json`),
        state: restartedState,
        supabaseClients: supabase.clients
    });
    t.after(() => new Promise((resolve, reject) => {
        restartedServer.close(error => error ? reject(error) : resolve());
    }));

    assert.equal(registration.response.status, 201);
    assert.equal(registration.cookie?.startsWith('chat_session='), true);
    assert.equal(storedAccount.authUserId, 'auth-user-1');
    assert.equal(Object.hasOwn(storedAccount, 'salt'), false);
    assert.equal(Object.hasOwn(storedAccount, 'passwordHash'), false);
    assert.equal(login.status, 200);
    assert.equal(emailLogin.status, 200);
    assert.equal(recovery.status, 200);
    assert.equal(passwordUpdate.status, 200);
    assert.equal(restartedState.accounts.get('alice').authUserId, 'auth-user-1');
    assert.equal(restartedState.messages.get('general')[0].content, 'Stored in Supabase.');
    assert.deepEqual(restartedState.messages.get('general')[0].reactions, [
        { emoji: '👍', users: ['Alice'] }
    ]);
});

test('migrates the legacy Supabase JSONB row into partitioned records', async t => {
    const legacyMessage = {
        id: 7,
        channelId: 'general',
        author: 'Alice',
        content: 'Keep this legacy history.',
        createdAt: new Date().toISOString(),
        kind: 'user',
        reactions: [],
        pinned: false
    };
    const supabase = createMockSupabaseClients([{
        id: 'main',
        data: {
            accounts: [],
            announcements: [],
            messages: { general: [legacyMessage] },
            directMessages: {},
            privateChannels: [],
            reports: []
        }
    }]);
    const server = await createChatServer({
        host: '127.0.0.1',
        port: 0,
        userStorePath: path.join(os.tmpdir(), `supabase-legacy-${process.pid}.json`),
        state: createChatState(),
        supabaseClients: supabase.clients
    });
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    assert.equal(supabase.getStoredRows().some(row => row.id === 'main'), false);
    assert.equal(supabase.getStoredData().messages.general[0].content, 'Keep this legacy history.');
    assert.equal(supabase.getStoredRows().some(row => row.id === 'message:general:7'), true);
});

test('imports local JSON once and removes password hashes from the Supabase profile data', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-supabase-import-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const localServer = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const localBaseUrl = `http://127.0.0.1:${localServer.address().port}`;
    const { cookie } = await join(localBaseUrl, 'LegacyUser');
    await fetch(`${localBaseUrl}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ channel: 'general', content: 'Keep this history.' })
    });
    await new Promise((resolve, reject) => localServer.close(error => error ? reject(error) : resolve()));

    const originalImportSetting = process.env.SUPABASE_IMPORT_JSON;
    process.env.SUPABASE_IMPORT_JSON = 'true';
    const state = createChatState();
    const supabase = createMockSupabaseClients();
    let server;
    try {
        server = await createChatServer({
            host: '127.0.0.1',
            port: 0,
            userStorePath,
            state,
            supabaseClients: supabase.clients
        });
    } finally {
        if (originalImportSetting === undefined) delete process.env.SUPABASE_IMPORT_JSON;
        else process.env.SUPABASE_IMPORT_JSON = originalImportSetting;
    }
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    const imported = supabase.getStoredData();
    assert.equal(imported.accounts[0].username, 'LegacyUser');
    assert.equal(imported.accounts[0].authUserId, undefined);
    assert.equal(imported.accounts[0].salt, undefined);
    assert.equal(imported.accounts[0].passwordHash, undefined);
    assert.equal(imported.messages.general[0].content, 'Keep this history.');
});

test('signs in with either the username or email', async t => {
    const baseUrl = await startServer(t);
    await join(baseUrl, 'Alice', 'alice@example.com');
    const usernameLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Alice', password: 'safe-password-123' })
    });
    const emailLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'ALICE@example.com', password: 'safe-password-123' })
    });

    assert.equal(usernameLogin.status, 200);
    assert.equal(emailLogin.status, 200);
    assert.equal((await emailLogin.json()).user.name, 'Alice');
    assert.match(emailLogin.headers.get('set-cookie'), /^chat_session=/);
});

test('bootstraps solosinned as the developer with a hashed password', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-owner-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const userStorePath = path.join(directory, 'users.json');
    const baseUrl = await startServer(t, { userStorePath, ownerBootstrapPassword: 'a-bootstrap-password' });
    const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'solosinned', password: 'a-bootstrap-password' })
    });
    const { user } = await login.json();
    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));

    assert.equal(login.status, 200);
    assert.equal(user.username, 'solosinned');
    assert.equal(accounts[0].role, 'developer');
    assert.notEqual(accounts[0].passwordHash, 'a-bootstrap-password');
});

test('registers solosinned directly as developer without waiting for a restart', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-developer-register-test-'));
    const baseUrl = await startServer(t, { userStorePath: path.join(directory, 'users.json') });
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const { response, cookie } = await join(baseUrl, 'solosinned');
    const profile = await fetch(`${baseUrl}/api/profile/me`, { headers: { Cookie: cookie } });
    const { profile: result } = await profile.json();

    assert.equal(response.status, 201);
    assert.equal(profile.status, 200);
    assert.equal(result.username, 'solosinned');
    assert.equal(result.role, 'developer');
});

test('developer broadcasts announcements to every signed-in account', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-announcement-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'solosinned');
    await join(firstBase, 'NotificationOwner');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    accounts.find(account => account.username === 'NotificationOwner').role = 'owner';
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    let server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => server.listening
        ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        : Promise.resolve());
    let base = `http://127.0.0.1:${server.address().port}`;
    const signIn = async username => {
        const response = await fetch(`${base}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: username, password: 'safe-password-123' })
        });
        assert.equal(response.status, 200);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const developerCookie = await signIn('solosinned');
    const ownerCookie = await signIn('NotificationOwner');
    const developerAdminAction = async body => fetch(`${base}/api/admin/accounts/NotificationOwner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify(body)
    });
    assert.equal((await developerAdminAction({
        action: 'mute', minutes: 10, reason: 'Testing developer rank.', channel: 'general'
    })).status, 200);
    assert.equal((await developerAdminAction({ action: 'unmute' })).status, 200);
    assert.equal((await developerAdminAction({ action: 'role', role: 'admin' })).status, 200);
    assert.equal((await developerAdminAction({ action: 'role', role: 'owner' })).status, 200);
    const announcementUrl = `${base}/api/developer/announcements`;
    const denied = await fetch(announcementUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({ title: 'Update', body: 'A message for everyone.' })
    });
    assert.equal(denied.status, 403);
    assert.equal((await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: developerCookie } })).status, 200);
    const protectedRank = await fetch(`${base}/api/admin/accounts/solosinned`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify({ action: 'role', role: 'admin' })
    });
    assert.equal(protectedRank.status, 400);

    const created = await fetch(announcementUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify({
            title: 'Community update',
            body: 'Welcome to the new announcement system.',
            category: 'event',
            image: 'data:image/png;base64,iVBORw0KGgo='
        })
    });
    const { announcement } = await created.json();
    assert.equal(created.status, 201);
    assert.equal(announcement.author, 'solosinned');
    assert.equal(announcement.title, 'Community update');
    assert.equal(announcement.category, 'event');
    assert.equal(announcement.image, 'data:image/png;base64,iVBORw0KGgo=');
    const invalidImage = await fetch(announcementUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify({
            title: 'Invalid image',
            body: 'This image should be rejected.',
            image: 'data:image/svg+xml,<svg/>'
        })
    });
    assert.equal(invalidImage.status, 400);
    const invalidCategory = await fetch(announcementUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify({ title: 'Invalid category', body: 'This category is not supported.', category: 'other' })
    });
    assert.equal(invalidCategory.status, 400);

    const developerFeed = await fetch(`${base}/api/notifications`, { headers: { Cookie: developerCookie } });
    const ownerFeed = await fetch(`${base}/api/notifications`, { headers: { Cookie: ownerCookie } });
    assert.deepEqual((await developerFeed.json()).notifications, [announcement]);
    assert.deepEqual((await ownerFeed.json()).notifications, [announcement]);
    const emptyFeed = await fetch(`${base}/api/notifications?after=${announcement.id}`, {
        headers: { Cookie: ownerCookie }
    });
    assert.deepEqual((await emptyFeed.json()).notifications, []);
    const invalidAnnouncement = await fetch(announcementUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: developerCookie },
        body: JSON.stringify({ title: '  ', body: '' })
    });
    assert.equal(invalidAnnouncement.status, 400);
    const markedRead = await fetch(`${base}/api/notifications/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({ id: announcement.id })
    });
    assert.deepEqual(await markedRead.json(), { readId: announcement.id });
    const savedAccounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    assert.equal(savedAccounts.find(account => account.username === 'NotificationOwner').announcementReadId, announcement.id);

    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    base = `http://127.0.0.1:${server.address().port}`;
    const ownerLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'NotificationOwner', password: 'safe-password-123' })
    });
    const restartedCookie = ownerLogin.headers.get('set-cookie').split(';')[0];
    const restartedFeed = await fetch(`${base}/api/notifications`, { headers: { Cookie: restartedCookie } });
    const restartedResult = await restartedFeed.json();
    assert.deepEqual(restartedResult.notifications, [announcement]);
    assert.equal(restartedResult.readId, announcement.id);
});

test('logs out and clears the session cookie', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'Alice');
    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie }
    });
    const session = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });

    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await session.json()).user, null);
});

test('sends and retrieves private direct messages only within each conversation', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const { cookie: aliceCookie } = await join(baseUrl, 'DirectAlice');
    const { cookie: bobCookie } = await join(baseUrl, 'DirectBob');
    const { cookie: eveCookie } = await join(baseUrl, 'DirectEve');
    const sent = await fetch(`${baseUrl}/api/dms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ recipient: 'DirectBob', content: 'Hello privately.' })
    });
    const sentResult = await sent.json();
    const bobMessages = await fetch(`${baseUrl}/api/dms/DirectAlice`, { headers: { Cookie: bobCookie } });
    const aliceMessages = await fetch(`${baseUrl}/api/dms/DirectBob`, { headers: { Cookie: aliceCookie } });
    const aliceConversations = await fetch(`${baseUrl}/api/dms`, { headers: { Cookie: aliceCookie } });
    const bobConversations = await fetch(`${baseUrl}/api/dms`, { headers: { Cookie: bobCookie } });
    const eveMessages = await fetch(`${baseUrl}/api/dms/DirectBob`, { headers: { Cookie: eveCookie } });

    assert.equal(sent.status, 201);
    assert.deepEqual(sentResult.message, {
        id: 1,
        author: 'DirectAlice',
        content: 'Hello privately.',
        image: null,
        replyTo: null,
        kind: 'user',
        createdAt: sentResult.message.createdAt
    });
    assert.deepEqual((await bobMessages.json()).messages, [sentResult.message]);
    assert.deepEqual((await aliceMessages.json()).messages, [sentResult.message]);
    assert.equal((await aliceConversations.json()).conversations[0].username, 'DirectBob');
    const bobConversation = (await bobConversations.json()).conversations[0];
    assert.equal(bobConversation.username, 'DirectAlice');
    assert.equal(bobConversation.latestIncomingMessageId, sentResult.message.id);
    assert.deepEqual((await eveMessages.json()).messages, []);

    await new Promise(resolve => setTimeout(resolve, 320));
    const imageBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    const image = `data:image/webp;base64,${imageBytes.toString('base64')}`;
    state.accounts.get('directbob').xp = 1500;
    const replyResponse = await fetch(`${baseUrl}/api/dms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
        body: JSON.stringify({
            recipient: 'DirectAlice',
            content: 'Here is the image.',
            image,
            replyToId: sentResult.message.id
        })
    });
    const reply = (await replyResponse.json()).message;
    const aliceUpdated = await fetch(`${baseUrl}/api/dms/DirectBob`, { headers: { Cookie: aliceCookie } });

    assert.equal(replyResponse.status, 201);
    assert.match(reply.image, /^\/media\/msg\/d\/directalice%3Adirectbob\/\d+\?v=\w+$/, 'DM images are sent as links');
    assert.deepEqual(reply.replyTo, {
        id: sentResult.message.id,
        author: 'DirectAlice',
        content: 'Hello privately.',
        image: false
    });
    assert.deepEqual((await aliceUpdated.json()).messages, [sentResult.message, reply]);
});

test('supports image-only channel messages and replies with message context', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const { cookie } = await join(baseUrl, 'ReplyUser');
    state.accounts.get('replyuser').xp = 1500;
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const imageBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    const image = `data:image/webp;base64,${imageBytes.toString('base64')}`;
    const originalResponse = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'general', content: 'Original message' })
    });
    const original = (await originalResponse.json()).message;
    await new Promise(resolve => setTimeout(resolve, 320));
    const replyResponse = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'general', content: '', image, replyToId: original.id })
    });
    const reply = (await replyResponse.json()).message;
    const history = await fetch(`${baseUrl}/api/messages?channel=general`, { headers: { Cookie: cookie } });
    const messages = (await history.json()).messages;

    assert.equal(originalResponse.status, 201);
    assert.equal(replyResponse.status, 201);
    assert.match(reply.image, /^\/media\/msg\/c\/general\/\d+\?v=\w+$/, 'chat images are sent as links');
    assert.deepEqual(reply.replyTo, {
        id: original.id,
        author: 'ReplyUser',
        content: 'Original message',
        image: false
    });
    assert.deepEqual(messages, [original, reply]);
});

test('rejects invalid chat images and replies to missing messages', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const { cookie } = await join(baseUrl, 'InvalidImageUser');
    state.accounts.get('invalidimageuser').xp = 1500;
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const invalidImage = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'general', content: '', image: 'data:image/png;base64,AAAA' })
    });
    const missingReply = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'general', content: 'Reply', replyToId: 999 })
    });

    assert.equal(invalidImage.status, 400);
    assert.equal(missingReply.status, 400);
});

test('supports message reactions, pins, search, typing indicators, threads, and safe editing/deletion', async t => {
    const baseUrl = await startServer(t);
    const { cookie: authorCookie } = await join(baseUrl, 'FeatureAuthor');
    const { cookie: otherCookie } = await join(baseUrl, 'FeatureOther');
    const { cookie: developerCookie } = await join(baseUrl, 'solosinned');
    const headers = cookie => ({ 'Content-Type': 'application/json', Cookie: cookie });
    const send = (cookie, body) => fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers: headers(cookie),
        body: JSON.stringify({ channel: 'general', ...body })
    });
    const originalResponse = await send(authorCookie, { content: 'Searchable feature root' });
    const original = (await originalResponse.json()).message;
    await new Promise(resolve => setTimeout(resolve, 320));
    const replyResponse = await send(developerCookie, {
        content: 'A feature thread reply',
        replyToId: original.id
    });
    const reply = (await replyResponse.json()).message;

    const reaction = await fetch(`${baseUrl}/api/messages/${original.id}/reactions`, {
        method: 'POST',
        headers: headers(authorCookie),
        body: JSON.stringify({ channel: 'general', emoji: '👍' })
    });
    assert.equal(reaction.status, 200);
    assert.deepEqual((await reaction.json()).message.reactions, [{ emoji: '👍', users: ['FeatureAuthor'] }]);
    const removedReaction = await fetch(`${baseUrl}/api/messages/${original.id}/reactions`, {
        method: 'POST',
        headers: headers(authorCookie),
        body: JSON.stringify({ channel: 'general', emoji: '👍' })
    });
    assert.deepEqual((await removedReaction.json()).message.reactions, []);

    const deniedPin = await fetch(`${baseUrl}/api/messages/${original.id}/pin`, {
        method: 'POST',
        headers: headers(authorCookie),
        body: JSON.stringify({ channel: 'general' })
    });
    assert.equal(deniedPin.status, 403);
    const pinned = await fetch(`${baseUrl}/api/messages/${original.id}/pin`, {
        method: 'POST',
        headers: headers(developerCookie),
        body: JSON.stringify({ channel: 'general' })
    });
    assert.equal((await pinned.json()).message.pinned, true);
    const changedMessages = await fetch(
        `${baseUrl}/api/messages?channel=general&after=${reply.id}&changesAfter=${original.revision}`,
        { headers: headers(authorCookie) }
    );
    const changedResult = await changedMessages.json();
    assert.equal(changedResult.messages.find(message => message.id === original.id).pinned, true);
    assert.ok(changedResult.revision > original.revision);
    const pins = await fetch(`${baseUrl}/api/pins?channel=general`, { headers: headers(authorCookie) });
    assert.deepEqual((await pins.json()).messages.map(message => message.id), [original.id]);

    const search = await fetch(`${baseUrl}/api/search?q=searchable&channel=general`, {
        headers: headers(authorCookie)
    });
    assert.deepEqual((await search.json()).messages.map(message => message.id), [original.id]);
    const authorSearch = await fetch(`${baseUrl}/api/search?author=featureauthor`, {
        headers: headers(developerCookie)
    });
    assert.deepEqual((await authorSearch.json()).messages.map(message => message.id), [original.id]);

    const thread = await fetch(`${baseUrl}/api/messages/${reply.id}/thread?channel=general`, {
        headers: headers(authorCookie)
    });
    const threadResult = await thread.json();
    assert.equal(threadResult.root.id, original.id);
    assert.deepEqual(threadResult.replies.map(message => message.id), [reply.id]);

    const typing = await fetch(`${baseUrl}/api/typing`, {
        method: 'POST',
        headers: headers(authorCookie),
        body: JSON.stringify({ channel: 'general', typing: true })
    });
    assert.equal(typing.status, 200);
    const typingUsers = await fetch(`${baseUrl}/api/typing?channel=general`, { headers: headers(developerCookie) });
    assert.deepEqual((await typingUsers.json()).users, ['FeatureAuthor']);
    await fetch(`${baseUrl}/api/typing`, {
        method: 'POST',
        headers: headers(authorCookie),
        body: JSON.stringify({ channel: 'general', typing: false })
    });
    const clearedTyping = await fetch(`${baseUrl}/api/typing?channel=general`, { headers: headers(developerCookie) });
    assert.deepEqual((await clearedTyping.json()).users, []);

    const deniedDelete = await fetch(`${baseUrl}/api/messages/${original.id}?channel=general`, {
        method: 'DELETE',
        headers: headers(otherCookie)
    });
    assert.equal(deniedDelete.status, 403);
    const edited = await fetch(`${baseUrl}/api/messages/${reply.id}?channel=general`, {
        method: 'PATCH',
        headers: headers(developerCookie),
        body: JSON.stringify({ content: 'Edited feature reply' })
    });
    assert.equal(edited.status, 200);
    assert.equal((await edited.json()).message.content, 'Edited feature reply');

    const moderatorDelete = await fetch(`${baseUrl}/api/messages/${reply.id}?channel=general`, {
        method: 'DELETE',
        headers: headers(otherCookie)
    });
    assert.equal(moderatorDelete.status, 403);
    const devDelete = await fetch(`${baseUrl}/api/messages/${reply.id}?channel=general`, {
        method: 'DELETE',
        headers: headers(developerCookie)
    });
    assert.equal((await devDelete.json()).message.deleted, true);
    const adminDelete = await fetch(`${baseUrl}/api/messages/${original.id}?channel=general`, {
        method: 'DELETE',
        headers: headers(developerCookie)
    });
    assert.equal((await adminDelete.json()).message.deleted, true);
    const deletedThread = await fetch(`${baseUrl}/api/messages/${original.id}/thread?channel=general`, {
        headers: headers(authorCookie)
    });
    const deletedThreadResult = await deletedThread.json();
    assert.equal(deletedThreadResult.root.deleted, true);
    assert.equal(deletedThreadResult.replies[0].replyTo.content, 'Message deleted');
    const deletedSearch = await fetch(`${baseUrl}/api/search?q=searchable&channel=general`, {
        headers: headers(authorCookie)
    });
    assert.deepEqual((await deletedSearch.json()).messages, []);
});

test('returns separate online and offline user directories', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-members-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'OnlineMember');
    await join(firstBase, 'OfflineAdmin');
    await join(firstBase, 'OnlineMod');
    await join(firstBase, 'OnlineAdmin');
    await join(firstBase, 'OnlineOwner');
    await join(firstBase, 'solosinned');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    for (const account of accounts) {
        account.role = account.username === 'solosinned' ? 'owner'
            : account.username === 'OnlineOwner' ? 'owner'
            : account.username.startsWith('OnlineAdmin') || account.username === 'OfflineAdmin' ? 'admin'
                : account.username === 'OnlineMod' ? 'moderator' : 'member';
    }
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const username of ['OnlineMember', 'OnlineMod', 'OnlineAdmin', 'OnlineOwner', 'solosinned']) {
        const login = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: username, password: 'safe-password-123' })
        });
        assert.equal(login.status, 200);
    }

    const ownerLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'solosinned', password: 'safe-password-123' })
    });
    const response = await fetch(`${baseUrl}/api/users`, {
        headers: { Cookie: ownerLogin.headers.get('set-cookie').split(';')[0] }
    });
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(result.users.map(user => user.username), ['solosinned', 'OnlineOwner', 'OnlineAdmin', 'OnlineMod', 'OnlineMember']);
    assert.deepEqual(result.offlineUsers.map(user => user.username), ['OfflineAdmin']);
});

// Profiles link media by URL instead of inlining it; fetch the link and check
// it serves the original bytes.
async function assertMediaUrl(baseUrl, cookie, url, dataUrl, owner, field) {
    assert.match(url, new RegExp(`^/media/${owner}/${field}\\?v=[a-z0-9]+$`));
    const response = await fetch(`${baseUrl}${url}`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const [, mime, payload] = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(payload, 'base64'));
    const anonymous = await fetch(`${baseUrl}${url}`);
    assert.equal(anonymous.status, 404);
}

test('saves profile pictures, bios, and status and returns public profiles', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-profile-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const baseUrl = await startServer(t, { userStorePath });
    const { cookie } = await join(baseUrl, 'ProfileUser');
    const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pS8AAAAASUVORK5CYII=';
    const banner = avatar;
    const update = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
            bio: 'Hello from my profile.',
            avatar,
            banner,
            decoration: 'orbit',
            profileEffect: 'starlight',
            status: 'busy'
        })
    });
    const saved = await update.json();
    const ownProfile = await fetch(`${baseUrl}/api/profile/me`, { headers: { Cookie: cookie } });
    const publicProfile = await fetch(`${baseUrl}/api/profile/profileuser`, { headers: { Cookie: cookie } });
    const users = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: cookie } });

    assert.equal(update.status, 200);
    await assertMediaUrl(baseUrl, cookie, saved.profile.avatar, avatar, 'profileuser', 'avatar');
    await assertMediaUrl(baseUrl, cookie, saved.profile.banner, banner, 'profileuser', 'banner');
    assert.deepEqual(coreProfile(saved.profile), {
        username: 'ProfileUser',
        bio: 'Hello from my profile.',
        avatar: saved.profile.avatar,
        music: null,
        status: 'busy',
        role: 'member',
        banner: saved.profile.banner,
        decoration: 'orbit',
        profileEffect: 'starlight'
    });
    assert.deepEqual((await ownProfile.json()).profile, saved.profile);
    assert.deepEqual((await publicProfile.json()).profile, saved.profile);
    const activeUser = (await users.json()).users[0];
    assert.equal(activeUser.username, 'ProfileUser');
    assert.equal(activeUser.status, 'busy');
    assert.equal(activeUser.avatar, saved.profile.avatar);
    assert.equal(activeUser.decoration, 'orbit');
    assert.equal(Object.hasOwn(activeUser, 'music'), false);
    assert.equal(Object.hasOwn(activeUser, 'banner'), false);
    assert.equal(Object.hasOwn(activeUser, 'decorationImage'), false);
    const stored = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    assert.equal(stored[0].bio, 'Hello from my profile.');
    assert.equal(stored[0].avatar, avatar);
    assert.equal(stored[0].status, 'busy');
    assert.equal(typeof stored[0].email, 'string');
    assert.equal(typeof stored[0].passwordHash, 'string');
});

test('serves animated profile assets and accepts them in profile settings', async t => {
    const baseUrl = await startServer(t);
    const assetPaths = [
        ...Array.from({ length: 41 }, (_, index) => `/profile-assets/decoration-${index + 1}.png`),
        ...Array.from({ length: 9 }, (_, index) => `/profile-assets/effect-${index + 1}.png`),
        '/profile-assets/effect-10.png'
    ];
    for (const assetPath of assetPaths) {
        const response = await fetch(`${baseUrl}${assetPath}`);
        const bytes = Buffer.from(await response.arrayBuffer());

        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.match(response.headers.get('cache-control'), /immutable/);
        assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        if (assetPath !== '/profile-assets/effect-10.png') {
            assert.ok(bytes.includes(Buffer.from('acTL')), `${assetPath} is an animated PNG`);
        }
        if (assetPath.includes('/effect-') && assetPath !== '/profile-assets/effect-10.png') {
            let offset = 8;
            let playCount;
            let frameCount = 0;
            while (offset + 12 <= bytes.length) {
                const length = bytes.readUInt32BE(offset);
                const type = bytes.toString('ascii', offset + 4, offset + 8);
                const dataOffset = offset + 8;
                if (type === 'acTL') playCount = bytes.readUInt32BE(dataOffset + 4);
                if (type === 'fcTL') {
                    const numerator = bytes.readUInt16BE(dataOffset + 20);
                    const denominator = bytes.readUInt16BE(dataOffset + 22) || 100;
                    assert.ok(numerator / denominator >= 1 / 6, `${assetPath} should animate gently`);
                    frameCount += 1;
                }
                offset += length + 12;
                if (type === 'IEND') break;
            }
            assert.equal(playCount, 0, `${assetPath} should loop continuously`);
            assert.ok(frameCount > 0, `${assetPath} should contain animation frames`);
        }
    }
    assert.equal((await fetch(`${baseUrl}/profile-assets/effect-1.png?v=2`)).status, 200);
    const staticEffect = await fetch(`${baseUrl}/profile-assets/effect-10.png?v=1`);
    const videoEffect = await fetch(`${baseUrl}/profile-assets/effect-video.webm?v=1`);
    assert.equal(staticEffect.status, 200);
    assert.equal(videoEffect.status, 200);
    assert.equal(videoEffect.headers.get('content-type'), 'video/webm');
    assert.deepEqual(Buffer.from(await videoEffect.arrayBuffer()).subarray(0, 4), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));

    const { cookie } = await join(baseUrl, 'AnimatedProfile');
    assert.equal((await fetch(`${baseUrl}/profile-assets/nameplate-beta.png`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/profile-assets/effect-nameplate.png`, { headers: { Cookie: cookie } })).status, 404);
    const update = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
            bio: '',
            decoration: 'discord-decoration-2',
            profileEffect: 'discord-effect-video'
        })
    });
    const saved = await update.json();
    const ownProfile = await fetch(`${baseUrl}/api/profile/me`, { headers: { Cookie: cookie } });

    assert.equal(update.status, 200);
    assert.equal(saved.profile.decoration, 'discord-decoration-2');
    assert.equal(saved.profile.profileEffect, 'discord-effect-video');
    assert.equal(Object.hasOwn(saved.profile, 'nameplate'), false);
    assert.deepEqual((await ownProfile.json()).profile, saved.profile);
});

test('persists onboarding progress and validates onboarding preferences', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-onboarding-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const baseUrl = await startServer(t, { userStorePath });
    const { cookie } = await join(baseUrl, 'OnboardingUser');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const initial = await fetch(`${baseUrl}/api/onboarding/me`, { headers: { Cookie: cookie } });
    const update = await fetch(`${baseUrl}/api/onboarding/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
            completed: true,
            steps: ['channels', 'profile'],
            interests: ['ideas', 'music'],
            notifications: 'quiet'
        })
    });
    const duplicateStep = await fetch(`${baseUrl}/api/onboarding/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ steps: ['channels', 'channels'] })
    });
    const persisted = await fetch(`${baseUrl}/api/onboarding/me`, { headers: { Cookie: cookie } });
    const updatedProgress = await update.json();
    const stored = JSON.parse(await fs.readFile(userStorePath, 'utf8'));

    assert.deepEqual((await initial.json()).onboarding, {
        completed: false,
        steps: [],
        interests: [],
        notifications: 'mentions'
    });
    assert.equal(update.status, 200);
    assert.deepEqual(updatedProgress.onboarding, {
        completed: true,
        steps: ['channels', 'profile'],
        interests: ['ideas', 'music'],
        notifications: 'quiet'
    });
    assert.equal(duplicateStep.status, 400);
    assert.deepEqual((await persisted.json()).onboarding, updatedProgress.onboarding);
    assert.equal(stored[0].onboarding.completed, true);
});

test('migrates removed AI onboarding choices for existing accounts', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-onboarding-migration-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'OnboardingLegacy');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    accounts[0].onboarding = {
        completed: true,
        steps: ['channels', 'bot'],
        interests: ['ai', 'music'],
        notifications: 'quiet'
    };
    await fs.writeFile(userStorePath, JSON.stringify(accounts));
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    const migrated = JSON.parse(await fs.readFile(userStorePath, 'utf8'))[0].onboarding;
    assert.deepEqual(migrated, {
        completed: true,
        steps: ['channels'],
        interests: ['music', 'ideas'],
        notifications: 'quiet'
    });
});

test('removes legacy custom avatar overlays from saved profiles', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-decoration-migration-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'PresetUser');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const storedBeforeMigration = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    storedBeforeMigration[0].decorationImage =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pS8AAAAASUVORK5CYII=';
    await fs.writeFile(userStorePath, JSON.stringify(storedBeforeMigration));

    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'PresetUser', password: 'safe-password-123' })
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const profile = await fetch(`${base}/api/profile/me`, { headers: { Cookie: cookie } });
    const migratedStore = JSON.parse(await fs.readFile(userStorePath, 'utf8'));

    assert.equal(login.status, 200);
    assert.equal(Object.hasOwn((await profile.json()).profile, 'decorationImage'), false);
    assert.equal(Object.hasOwn(migratedStore[0], 'decorationImage'), false);
});

test('removes retired profile nameplates from saved profiles', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-nameplate-migration-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'NameplateLegacy');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    accounts[0].profileEffect = 'discord-effect-nameplate';
    accounts[0].nameplate = 'discord-nameplate-beta';
    await fs.writeFile(userStorePath, JSON.stringify(accounts));
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

    const migrated = JSON.parse(await fs.readFile(userStorePath, 'utf8'))[0];
    assert.equal(migrated.profileEffect, 'none');
    assert.equal(Object.hasOwn(migrated, 'nameplate'), false);
});

test('enforces the profile banner size limit', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'BannerLimitUser');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const makeBanner = size => {
        const bytes = Buffer.alloc(size);
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        return `data:image/png;base64,${bytes.toString('base64')}`;
    };
    const withinLimit = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', banner: makeBanner(512 * 1024) })
    });
    const overLimit = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', banner: makeBanner(512 * 1024 + 1) })
    });

    assert.equal(withinLimit.status, 200);
    assert.equal(overLimit.status, 400);
    assert.match((await overLimit.json()).error, /up to 512 KB/);
});

test('saves profile music and returns it on public profiles', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-music-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const baseUrl = await startServer(t, { userStorePath });
    const { cookie } = await join(baseUrl, 'MusicUser');
    const music = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10';
    const update = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ bio: 'I make playlists.', avatar: null, music, status: 'online' })
    });
    const saved = await update.json();
    const publicProfile = await fetch(`${baseUrl}/api/profile/musicuser`, { headers: { Cookie: cookie } });
    const members = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: cookie } });
    const stored = JSON.parse(await fs.readFile(userStorePath, 'utf8'));

    assert.equal(update.status, 200);
    await assertMediaUrl(baseUrl, cookie, saved.profile.music, music, 'musicuser', 'music');
    assert.deepEqual(coreProfile(saved.profile), {
        username: 'MusicUser',
        bio: 'I make playlists.',
        avatar: null,
        music: saved.profile.music,
        status: 'online',
        role: 'member',
        banner: null,
        decoration: 'none',
        profileEffect: 'none'
    });
    assert.deepEqual((await publicProfile.json()).profile, saved.profile);
    const directoryEntry = (await members.json()).users[0];
    assert.equal(Object.hasOwn(directoryEntry, 'music'), false);
    assert.equal(stored[0].music, music);

    // Saving the profile again with the link it was given keeps the song.
    const resave = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ bio: 'Still here.', avatar: null, music: saved.profile.music, status: 'online' })
    });
    assert.equal(resave.status, 200);
    assert.equal((await resave.json()).profile.music, saved.profile.music);
    assert.equal(JSON.parse(await fs.readFile(userStorePath, 'utf8'))[0].music, music);
});

test('accepts profile music up to 6 MB and rejects larger files', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'MusicLimitUser');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const saveMusic = music => fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', music: `data:audio/mpeg;base64,${music}` })
    });

    const withinLimit = await saveMusic(Buffer.alloc(6 * 1024 * 1024).toString('base64'));
    const overLimit = await saveMusic(Buffer.alloc(6 * 1024 * 1024 + 1).toString('base64'));

    assert.equal(withinLimit.status, 200);
    assert.equal(overLimit.status, 400);
    assert.match((await overLimit.json()).error, /up to 6 MB/);
});

test('keeps profile pictures, bios, and status after a server restart', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-profile-restart-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    const { cookie } = await join(firstBase, 'RestartUser');
    const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pS8AAAAASUVORK5CYII=';
    await fetch(`${firstBase}/api/profile/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ bio: 'Saved between restarts.', avatar, status: 'away' })
    });
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const second = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => second.close(error => error ? reject(error) : resolve())));
    const secondBase = `http://127.0.0.1:${second.address().port}`;
    const login = await fetch(`${secondBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'RestartUser', password: 'safe-password-123' })
    });
    const newCookie = login.headers.get('set-cookie').split(';')[0];
    const profile = (await (await fetch(`${secondBase}/api/profile/me`, { headers: { Cookie: newCookie } })).json()).profile;

    assert.equal(login.status, 200);
    await assertMediaUrl(secondBase, newCookie, profile.avatar, avatar, 'restartuser', 'avatar');
    assert.deepEqual(coreProfile(profile), {
        username: 'RestartUser',
        bio: 'Saved between restarts.',
        avatar: profile.avatar,
        music: null,
        status: 'away',
        role: 'member',
        banner: null,
        decoration: 'none',
        profileEffect: 'none'
    });
});

test('developer tools manage ranks, ghosting, moderation, and account stats', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-admin-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    await join(firstBase, 'solosinned', 'solo@example.com');
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));
    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    assert.ok(accounts[0].createdAt);
    accounts[0].role = 'member';
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ownerLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'solo@example.com', password: 'safe-password-123' })
    });
    const ownerCookie = ownerLogin.headers.get('set-cookie').split(';')[0];
    const target = await join(base, 'TargetUser');
    const reader = await join(base, 'ReaderUser');
    const targetCookie = target.cookie;
    const readerCookie = reader.cookie;

    const forbidden = await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: readerCookie } });
    const forbiddenAction = await fetch(`${base}/api/admin/accounts/TargetUser`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: readerCookie },
        body: JSON.stringify({ action: 'ban' })
    });
    const list = await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: ownerCookie } });
    assert.equal(forbidden.status, 403);
    assert.equal(forbiddenAction.status, 403);
    assert.equal(list.status, 200);
    assert.equal((await list.json()).accounts.find(account => account.username === 'solosinned').role, 'developer');
    const savedAccounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    assert.equal(savedAccounts[0].role, 'developer');

    const adminAction = (username, body) => fetch(`${base}/api/admin/accounts/${username}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify(body)
    });
    assert.equal((await adminAction('TargetUser', { action: 'role', role: 'moderator' })).status, 200);
    assert.equal((await adminAction('TargetUser', { action: 'ghost' })).status, 400);
    const ghostActionResponse = await adminAction('TargetUser', {
        action: 'ghost', minutes: 60, reason: 'Repeated disruptive messages.', channel: 'general'
    });
    const ghostAction = await ghostActionResponse.json();
    assert.equal(ghostActionResponse.status, 200);
    assert.equal(ghostAction.message, undefined, 'ghosting is never announced');
    assert.equal(ghostAction.account.ghosted, true);
    assert.equal((await adminAction('TargetUser', { action: 'warn', reason: 'Please keep the chat respectful.' })).status, 200);

    const ghosted = await fetch(`${base}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
        body: JSON.stringify({ channel: 'general', content: 'This message should only be mine.' })
    });
    assert.equal(ghosted.status, 201);
    const mine = await fetch(`${base}/api/messages?channel=general`, { headers: { Cookie: targetCookie } });
    const others = await fetch(`${base}/api/messages?channel=general`, { headers: { Cookie: readerCookie } });
    assert.equal((await mine.json()).messages.filter(message => message.author === 'TargetUser').length, 1);
    assert.equal((await others.json()).messages.filter(message => message.author === 'TargetUser').length, 0);

    const muteActionResponse = await adminAction('TargetUser', {
        action: 'mute', minutes: 10, reason: 'Please stop flooding the channel.', channel: 'general'
    });
    const muteAction = await muteActionResponse.json();
    assert.equal(muteActionResponse.status, 200);
    assert.ok(muteAction.account.muteUntil > Date.now());
    assert.match(muteAction.message.content, /TargetUser was muted for 10 minutes\. Reason: Please stop flooding the channel\./);
    const mutedMessage = await fetch(`${base}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
        body: JSON.stringify({ channel: 'general', content: 'Muted message.' })
    });
    assert.equal(mutedMessage.status, 403);
    assert.equal((await adminAction('TargetUser', { action: 'unmute' })).status, 200);
    const timeoutActionResponse = await adminAction('TargetUser', {
        action: 'timeout', minutes: 1440, reason: 'Please take a break.', channel: 'general'
    });
    const timeoutAction = await timeoutActionResponse.json();
    assert.equal(timeoutActionResponse.status, 200);
    assert.ok(timeoutAction.account.mutedUntil > Date.now());
    assert.match(timeoutAction.message.content, /TargetUser was timed out for 1 day\. Reason: Please take a break\./);
    assert.equal((await adminAction('TargetUser', { action: 'untimeout' })).status, 200);
    const noticesResponse = await fetch(`${base}/api/messages?channel=general`, { headers: { Cookie: readerCookie } });
    const notices = (await noticesResponse.json()).messages.filter(message => message.author === 'System');
    assert.equal(notices.length, 2);
    assert.ok(notices.every(message => message.kind === 'system' && !/ghost/i.test(message.content)));

    const afterActions = await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: ownerCookie } });
    const targetStats = (await afterActions.json()).accounts.find(account => account.username === 'TargetUser');
    assert.equal(targetStats.role, 'moderator');
    assert.equal(targetStats.ghosted, true);
    assert.equal(targetStats.messageCount, 1);
    assert.equal(targetStats.warnings.length, 1);
    assert.ok(targetStats.createdAt);
    const persistedAccounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    const persistedTarget = persistedAccounts.find(account => account.username === 'TargetUser');
    assert.equal(persistedTarget.messageCount, 1);
    assert.equal(persistedTarget.warnings.length, 1);

    assert.equal((await adminAction('TargetUser', { action: 'ban' })).status, 200);
    const bannedRequest = await fetch(`${base}/api/messages?channel=general`, { headers: { Cookie: targetCookie } });
    assert.equal(bannedRequest.status, 401);
});

test('staff actions enforce separate moderator and admin permissions', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-staff-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    for (const username of ['solosinned', 'StaffAdmin', 'StaffMod', 'OtherMod', 'StaffMember']) {
        await join(firstBase, username);
    }
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    for (const account of accounts) {
        account.role = account.username === 'solosinned' ? 'owner'
            : account.username === 'StaffAdmin' ? 'admin'
                : ['StaffMod', 'OtherMod'].includes(account.username) ? 'moderator' : 'member';
    }
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const signIn = async username => {
        const response = await fetch(`${base}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: username, password: 'safe-password-123' })
        });
        assert.equal(response.status, 200);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const adminCookie = await signIn('StaffAdmin');
    const moderatorCookie = await signIn('StaffMod');
    const memberCookie = await signIn('StaffMember');
    const staffAction = (cookie, username, body) => fetch(
        `${base}/api/staff/members/${encodeURIComponent(username)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) }
    );

    const adminListResponse = await fetch(`${base}/api/staff/members`, { headers: { Cookie: adminCookie } });
    const adminList = await adminListResponse.json();
    assert.equal(adminListResponse.status, 200);
    assert.deepEqual(adminList.accounts.map(account => account.username), ['OtherMod', 'StaffMod', 'StaffMember']);
    assert.equal(Object.hasOwn(adminList.accounts[0], 'email'), false);

    const moderatorListResponse = await fetch(`${base}/api/staff/members`, { headers: { Cookie: moderatorCookie } });
    const moderatorList = await moderatorListResponse.json();
    assert.equal(moderatorListResponse.status, 200);
    assert.deepEqual(moderatorList.accounts.map(account => account.username), ['StaffMember']);
    assert.equal((await fetch(`${base}/api/staff/members`, { headers: { Cookie: memberCookie } })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: adminCookie } })).status, 403);

    assert.equal((await staffAction(moderatorCookie, 'StaffMember', {
        action: 'warn', reason: 'Please keep chat respectful.'
    })).status, 200);
    assert.equal((await staffAction(moderatorCookie, 'StaffMember', {
        action: 'mute', minutes: 10, reason: 'Please stop flooding chat.', channel: 'general'
    })).status, 200);
    assert.equal((await staffAction(moderatorCookie, 'StaffMember', {
        action: 'ghost', minutes: 10, reason: 'Please stop flooding chat.', channel: 'general'
    })).status, 403);
    assert.equal((await staffAction(moderatorCookie, 'StaffMember', {
        action: 'timeout', minutes: 10, reason: 'Please take a break.', channel: 'general'
    })).status, 403);
    assert.equal((await staffAction(moderatorCookie, 'OtherMod', {
        action: 'warn', reason: 'Please keep chat respectful.'
    })).status, 403);
    assert.equal((await staffAction(moderatorCookie, 'StaffMember', {
        action: 'role', role: 'admin'
    })).status, 403);

    const ghostResponse = await staffAction(adminCookie, 'StaffMod', {
        action: 'ghost', minutes: 10, reason: 'Please stop disruptive messages.', channel: 'general'
    });
    assert.equal(ghostResponse.status, 200);
    assert.equal((await ghostResponse.json()).account.ghosted, true);
    const timeoutResponse = await staffAction(adminCookie, 'StaffMember', {
        action: 'timeout', minutes: 60, reason: 'Please take a break.', channel: 'general'
    });
    assert.equal(timeoutResponse.status, 200);
    assert.ok((await timeoutResponse.json()).account.mutedUntil > Date.now());
    // Admins can ban (but not change ranks).
    assert.equal((await staffAction(adminCookie, 'StaffMember', { action: 'role', role: 'moderator' })).status, 403);
    assert.equal((await staffAction(adminCookie, 'solosinned', {
        action: 'warn', reason: 'Please keep chat respectful.'
    })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/accounts`, { headers: { Cookie: moderatorCookie } })).status, 403);
});

test('rejects unsupported profile pictures, invalid status, and oversized bios', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'ProfileUser');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const unsafeImage = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', avatar: 'data:image/svg+xml;base64,PHN2Zy8+', status: 'online' })
    });
    const invalidStatus = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', avatar: null, status: 'sleeping' })
    });
    // "invisible" is a real status now, but only for people a developer allowed.
    const invisibleWithoutPermission = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', avatar: null, status: 'invisible' })
    });
    const longBio = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: 'x'.repeat(161), avatar: null, status: 'online' })
    });
    const invalidDecoration = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', decoration: 'external-css', profileEffect: 'custom-code' })
    });
    const unsafeBanner = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', banner: 'data:image/svg+xml;base64,PHN2Zy8+' })
    });

    assert.equal(unsafeImage.status, 400);
    assert.equal(invalidStatus.status, 400);
    assert.equal(invisibleWithoutPermission.status, 403);
    assert.equal(longBio.status, 400);
    assert.equal(invalidDecoration.status, 400);
    assert.equal(unsafeBanner.status, 400);
    const customDecoration = await fetch(`${baseUrl}/api/profile/me`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ bio: '', decorationImage: 'data:image/png;base64,abc' })
    });
    assert.equal(customDecoration.status, 400);
    assert.match((await customDecoration.json()).error, /not supported.*Choose a preset/);
});

test('rejects invalid sign-up details and incorrect passwords', async t => {
    const baseUrl = await startServer(t);
    const invalid = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'a', email: 'not-an-email', password: 'short' })
    });
    await join(baseUrl, 'Alice', 'alice@example.com');
    const wrongPassword = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'Alice', password: 'incorrect-password' })
    });

    assert.equal(invalid.status, 400);
    assert.equal(wrongPassword.status, 401);
    assert.match((await wrongPassword.json()).error, /incorrect/);
});

test('persists password hashes and accounts across server restarts', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-chat-persist-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const firstServer = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstAddress = firstServer.address();
    const firstBaseUrl = `http://127.0.0.1:${firstAddress.port}`;
    await join(firstBaseUrl, 'Alice', 'alice@example.com', 'my-passphrase');
    await new Promise((resolve, reject) => firstServer.close(error => error ? reject(error) : resolve()));

    const stored = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].passwordHash, 'my-passphrase');
    assert.equal((await fs.stat(userStorePath)).mode & 0o777, 0o600);

    const secondBaseUrl = await startServer(t, { userStorePath });
    const login = await fetch(`${secondBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'alice@example.com', password: 'my-passphrase' })
    });
    assert.equal(login.status, 200);
});

test('stores channel messages under the signed-in account name', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'Alice');
    const response = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ channel: 'general', author: 'Moderator', content: 'Hello there' })
    });
    const result = await response.json();

    assert.equal(response.status, 201);
    assert.equal(result.message.author, 'Alice');
    assert.equal(result.message.content, 'Hello there');
    assert.equal(result.message.image, null);
    assert.equal(result.message.replyTo, null);
    assert.equal(result.message.channelId, 'general');
    assert.equal(result.message.kind, 'user');

    const history = await fetch(`${baseUrl}/api/messages?channel=general`, { headers: { Cookie: cookie } });
    assert.deepEqual((await history.json()).messages, [result.message]);
});

test('rejects invalid channels, empty messages, and malformed JSON', async t => {
    const baseUrl = await startServer(t);
    const { cookie } = await join(baseUrl, 'Alice');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const invalidChannel = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'unknown', content: 'Hello' })
    });
    const emptyMessage = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'general', content: '  ' })
    });
    const malformed = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: '{'
    });
    const invalidShape = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: 'null'
    });

    assert.equal(invalidChannel.status, 404);
    assert.equal(emptyMessage.status, 400);
    assert.equal(malformed.status, 400);
    assert.equal(invalidShape.status, 400);
});

test('treats former bot mentions as ordinary messages and has no bot account', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const { cookie } = await join(baseUrl, 'Alice');
    const response = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ channel: 'ai-lab', content: '@bot say hello' })
    });
    const result = await response.json();
    const history = await fetch(`${baseUrl}/api/messages?channel=ai-lab`, {
        headers: { Cookie: cookie }
    });
    const messages = (await history.json()).messages;

    assert.equal(response.status, 201);
    assert.equal(Object.hasOwn(result, 'botPending'), false);
    assert.deepEqual(messages.map(message => [message.author, message.content, message.kind]), [
        ['Alice', '@bot say hello', 'user']
    ]);
    assert.equal(state.botQueues, undefined);
});

test('migrates historic bot messages to neutral system notices', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-history-migration-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const oldBotMessage = {
        id: 1,
        channelId: 'general',
        author: 'Orbit',
        content: 'Old bot message',
        kind: 'bot',
        createdAt: new Date().toISOString(),
        reactions: [],
        pinned: false,
        revision: 1
    };
    const messageStorePath = `${userStorePath}.messages.json`;
    await fs.writeFile(messageStorePath, JSON.stringify({
        messages: { general: [oldBotMessage] },
        directMessages: {},
        privateChannels: [],
        reports: []
    }));

    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath, state });
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    assert.deepEqual(
        [state.messages.get('general')[0].author, state.messages.get('general')[0].kind],
        ['System', 'system']
    );
    const stored = JSON.parse(await fs.readFile(messageStorePath, 'utf8'));
    assert.equal(stored.messages.general[0].author, 'System');
    assert.equal(stored.messages.general[0].kind, 'system');
});

test('persists channel and DM history and secures private channels, reports, blocks, and voice signaling', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-feature-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    let server;
    let state;
    const start = async () => {
        state = createChatState();
        server = await createChatServer({
            host: '127.0.0.1',
            port: 0,
            state,
            userStorePath,
            ownerBootstrapPassword: 'developer-safe-password'
        });
        const address = server.address();
        return `http://127.0.0.1:${address.port}`;
    };
    const stop = async () => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
    t.after(async () => {
        if (server?.listening) await stop();
    });
    const api = (base, cookie, route, method = 'GET', body) => fetch(`${base}${route}`, {
        method,
        headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    let base = await start();
    const alice = await join(base, 'FeatureAlice');
    const bob = await join(base, 'FeatureBob');
    const moderator = await join(base, 'FeatureModerator');
    state.accounts.get('featuremoderator').role = 'moderator';
    const developerLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'solosinned', password: 'developer-safe-password' })
    });
    const developerCookie = developerLogin.headers.get('set-cookie').split(';')[0];
    const startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const pollBody = { channel: 'off-topic', question: 'Which day?', options: ['Friday', 'Saturday'] };
    const eventBody = {
        channel: 'off-topic',
        title: 'Planning session',
        startsAt,
        details: 'Bring ideas.'
    };
    assert.equal((await api(base, alice.cookie, '/api/polls', 'POST', pollBody)).status, 403);
    assert.equal((await api(base, alice.cookie, '/api/events', 'POST', eventBody)).status, 403);
    assert.equal((await api(base, moderator.cookie, '/api/polls', 'POST', pollBody)).status, 201);
    assert.equal((await api(base, moderator.cookie, '/api/events', 'POST', eventBody)).status, 201);

    for (let index = 0; index < 52; index += 1) {
        [...state.sessions.values()].find(session => session.userId === 'featurealice').lastMessageAt = 0;
        state.spamTracker.clear();
        const response = await api(base, alice.cookie, '/api/messages', 'POST', {
            channel: 'general',
            content: `History item ${index + 1}`
        });
        assert.equal(response.status, 201);
    }
    const recentHistory = await api(base, alice.cookie, '/api/messages?channel=general');
    const recentPage = await recentHistory.json();
    assert.equal(recentPage.messages.length, 50);
    assert.equal(recentPage.hasMore, true);
    const olderHistory = await api(
        base,
        alice.cookie,
        `/api/messages?channel=general&before=${recentPage.messages[0].id}&limit=10`
    );
    const olderPage = await olderHistory.json();
    assert.equal(olderPage.messages.length, 2);
    assert.equal(olderPage.hasMore, false);

    const created = await api(base, alice.cookie, '/api/channels', 'POST', {
        name: 'planning-room',
        topic: 'Private plans'
    });
    assert.equal(created.status, 201);
    const { channel, inviteCode } = await created.json();
    assert.match(channel.id, /^private-[a-f0-9]{12}$/);
    assert.ok(inviteCode);
    assert.equal((await api(base, bob.cookie, `/api/messages?channel=${channel.id}`)).status, 404);
    assert.equal((await (await api(base, bob.cookie, '/api/channels')).json()).channels
        .some(item => item.id === channel.id), false);
    assert.equal((await api(base, bob.cookie, '/api/channels/join', 'POST', { inviteCode })).status, 200);
    assert.equal((await api(base, bob.cookie, '/api/polls', 'POST', {
        ...pollBody,
        channel: channel.id
    })).status, 403);
    assert.equal((await api(base, bob.cookie, '/api/events', 'POST', {
        ...eventBody,
        channel: channel.id
    })).status, 403);

    [...state.sessions.values()].find(session => session.userId === 'featurealice').lastMessageAt = 0;
    const posted = await api(base, alice.cookie, '/api/messages', 'POST', {
        channel: channel.id,
        content: 'Planning with @FeatureBob'
    });
    assert.equal(posted.status, 201);
    const privateMessage = (await posted.json()).message;
    const unread = await api(base, bob.cookie, '/api/unread');
    const unreadChannel = (await unread.json()).channels.find(item => item.id === channel.id);
    assert.equal(unreadChannel.count, 1);
    assert.equal(unreadChannel.mentions, 1);
    assert.equal(unreadChannel.firstMessageId, privateMessage.id);
    assert.equal((await api(base, bob.cookie, '/api/preferences', 'PATCH', {
        channel: channel.id,
        muted: true
    })).status, 200);

    const pollResponse = await api(base, alice.cookie, '/api/polls', 'POST', {
        channel: channel.id,
        question: 'Which day?',
        options: ['Friday', 'Saturday']
    });
    assert.equal(pollResponse.status, 201);
    const poll = (await pollResponse.json()).message;
    const vote = await api(base, bob.cookie, `/api/messages/${poll.id}/votes`, 'POST', {
        channel: channel.id,
        option: 1
    });
    assert.equal((await vote.json()).message.poll.options[1].votes[0], 'FeatureBob');

    const eventResponse = await api(base, alice.cookie, '/api/events', 'POST', {
        channel: channel.id,
        title: 'Planning session',
        startsAt,
        details: 'Bring ideas.'
    });
    assert.equal(eventResponse.status, 201);

    const publicMessageResponse = await api(base, bob.cookie, '/api/messages', 'POST', {
        channel: 'general',
        content: 'Please hide me after blocking.'
    });
    assert.equal(publicMessageResponse.status, 201);
    const report = await api(base, bob.cookie, '/api/reports', 'POST', {
        channel: channel.id,
        messageId: privateMessage.id,
        reason: 'Please review this message.'
    });
    assert.equal(report.status, 201);
    assert.equal((await api(base, alice.cookie, '/api/reports')).status, 403);
    const reportQueue = await api(base, developerCookie, '/api/reports');
    assert.equal((await reportQueue.json()).reports.length, 1);

    assert.equal((await api(base, alice.cookie, '/api/dms', 'POST', {
        recipient: 'FeatureBob',
        content: 'A private note.'
    })).status, 201);
    assert.equal((await api(base, alice.cookie, '/api/blocks', 'POST', {
        username: 'FeatureBob',
        block: true
    })).status, 200);
    const blockedHistory = await api(base, alice.cookie, '/api/messages?channel=general');
    assert.equal((await blockedHistory.json()).messages
        .some(message => message.content === 'Please hide me after blocking.'), false);
    assert.equal((await api(base, bob.cookie, '/api/dms/FeatureAlice')).status, 404);
    assert.equal((await api(base, alice.cookie, '/api/dms/FeatureBob')).status, 404);
    assert.equal((await api(base, alice.cookie, '/api/blocks', 'POST', {
        username: 'FeatureBob',
        block: false
    })).status, 200);

    const aliceVoice = await api(base, alice.cookie, '/api/voice/join', 'POST', { channel: channel.id });
    const bobVoice = await api(base, bob.cookie, '/api/voice/join', 'POST', { channel: channel.id });
    assert.deepEqual((await aliceVoice.json()).participants, []);
    assert.deepEqual((await bobVoice.json()).participants, ['FeatureAlice']);
    assert.equal((await api(base, alice.cookie, '/api/voice/signal', 'POST', {
        channel: channel.id,
        to: 'FeatureBob',
        type: 'offer',
        data: { type: 'offer', sdp: 'test-sdp' }
    })).status, 201);
    const signals = await api(base, bob.cookie, `/api/voice?channel=${channel.id}&after=0`);
    assert.equal((await signals.json()).signals[0].type, 'offer');

    await stop();
    base = await start();
    const aliceAgain = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'FeatureAlice', password: 'safe-password-123' })
    });
    const aliceAgainCookie = aliceAgain.headers.get('set-cookie').split(';')[0];
    const persistedChannels = await api(base, aliceAgainCookie, '/api/channels');
    assert.ok((await persistedChannels.json()).channels.some(item => item.id === channel.id));
    const persistedHistory = await api(base, aliceAgainCookie, `/api/messages?channel=${channel.id}`);
    const persistedMessages = (await persistedHistory.json()).messages;
    assert.deepEqual(persistedMessages.map(message => message.kind), ['user', 'poll', 'event']);
    assert.deepEqual(persistedMessages[1].poll.options[1].votes, ['FeatureBob']);
    const persistedDm = await api(base, aliceAgainCookie, '/api/dms/FeatureBob');
    assert.equal(persistedDm.status, 200);
    assert.equal((await persistedDm.json()).messages[0].content, 'A private note.');
    const bobAgain = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'FeatureBob', password: 'safe-password-123' })
    });
    const bobAgainCookie = bobAgain.headers.get('set-cookie').split(';')[0];
    const persistedUnread = await api(base, bobAgainCookie, '/api/unread');
    assert.equal((await persistedUnread.json()).channels.find(item => item.id === channel.id).muted, true);
    const charlie = await join(base, 'FeatureCharlie');
    assert.equal((await api(base, charlie.cookie, '/api/channels/join', 'POST', { inviteCode })).status, 200);
    const developerAgain = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'solosinned', password: 'developer-safe-password' })
    });
    const developerAgainCookie = developerAgain.headers.get('set-cookie').split(';')[0];
    assert.equal((await (await api(base, developerAgainCookie, '/api/reports')).json()).reports.length, 1);
    assert.equal((await api(base, aliceAgainCookie, `/api/voice?channel=${channel.id}&after=0`)).status, 404);
});

test('a request that throws gets a JSON 500 instead of crashing the server', async t => {
    const fs = require('node:fs/promises');
    const os = require('node:os');
    const path = require('node:path');
    const { createChatState, createChatServer } = require('../bot.js');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-crash-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state, supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const registered = await fetch(`${base}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Crashy', email: 'crashy@example.com', password: 'safe-password-123' })
    });
    const cookie = registered.headers.get('set-cookie').split(';')[0];
    state.accounts.get('crashy').blockedUsers = null;
    state.typing.get('general').set('someone', Date.now() + 60000);
    const broken = await fetch(`${base}/api/typing?channel=general`, { headers: { Cookie: cookie } });
    assert.equal(broken.status, 500);
    assert.match((await broken.json()).error, /Something went wrong/);
    state.accounts.get('crashy').blockedUsers = [];
    const fine = await fetch(`${base}/api/typing?channel=general`, { headers: { Cookie: cookie } });
    assert.equal(fine.status, 200);
});

test('admins and up get alt detection, warning details, excusing, and can unban', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-adminplus-test-'));
    const userStorePath = path.join(directory, 'users.json');
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    for (const username of ['solosinned', 'AdminAlice', 'ModMandy', 'TargetTed']) {
        await join(firstBase, username);
    }
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    for (const account of accounts) {
        account.role = account.username === 'solosinned' ? 'owner'
            : account.username === 'AdminAlice' ? 'admin'
                : account.username === 'ModMandy' ? 'moderator' : 'member';
    }
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const signIn = async username => {
        const response = await fetch(`${base}/api/auth/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: username, password: 'safe-password-123' })
        });
        assert.equal(response.status, 200);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const adminCookie = await signIn('AdminAlice');
    const modCookie = await signIn('ModMandy');
    const staffAction = (cookie, username, body) => fetch(
        `${base}/api/staff/members/${encodeURIComponent(username)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) }
    );

    // Alt detection: admins can read it, moderators cannot.
    assert.equal((await fetch(`${base}/api/staff/alts`, { headers: { Cookie: adminCookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/staff/alts`, { headers: { Cookie: modCookie } })).status, 403);

    // Warn the target twice.
    assert.equal((await staffAction(adminCookie, 'TargetTed', { action: 'warn', reason: 'First warning here.' })).status, 200);
    assert.equal((await staffAction(adminCookie, 'TargetTed', { action: 'warn', reason: 'Second warning here.' })).status, 200);

    // Admin sees full warning reasons in the list; moderator sees only the count.
    const adminList = await (await fetch(`${base}/api/staff/members`, { headers: { Cookie: adminCookie } })).json();
    const adminTed = adminList.accounts.find(a => a.username === 'TargetTed');
    assert.equal(adminTed.warningCount, 2);
    assert.equal(adminTed.warnings.length, 2);
    assert.equal(adminTed.warnings[0].reason, 'First warning here.');
    const modList = await (await fetch(`${base}/api/staff/members`, { headers: { Cookie: modCookie } })).json();
    const modTed = modList.accounts.find(a => a.username === 'TargetTed');
    assert.equal(modTed.warningCount, 2);
    assert.equal(Object.hasOwn(modTed, 'warnings'), false);

    // Moderators cannot excuse warnings; admins can.
    assert.equal((await staffAction(modCookie, 'TargetTed', { action: 'excusewarn', all: true })).status, 403);
    const excuseOne = await staffAction(adminCookie, 'TargetTed', { action: 'excusewarn', warningAt: adminTed.warnings[0].createdAt });
    assert.equal(excuseOne.status, 200);
    const afterOne = await excuseOne.json();
    assert.equal(afterOne.excused, 1);
    assert.equal(afterOne.account.warnings.length, 1);
    assert.equal(afterOne.account.warnings[0].reason, 'Second warning here.');

    // Excuse-all clears the rest.
    const excuseAll = await staffAction(adminCookie, 'TargetTed', { action: 'excusewarn', all: true });
    assert.equal(excuseAll.status, 200);
    assert.equal((await excuseAll.json()).account.warnings.length, 0);
    // Nothing left to excuse now.
    assert.equal((await staffAction(adminCookie, 'TargetTed', { action: 'excusewarn', all: true })).status, 400);

    // Unban flow: admin bans, then the banned account shows up in the admin's list and can be unbanned.
    assert.equal((await staffAction(adminCookie, 'TargetTed', { action: 'ban' })).status, 200);
    const adminListBanned = await (await fetch(`${base}/api/staff/members`, { headers: { Cookie: adminCookie } })).json();
    const bannedTed = adminListBanned.accounts.find(a => a.username === 'TargetTed');
    assert.ok(bannedTed, 'admin should still see the banned account');
    assert.equal(bannedTed.banned, true);
    // Moderators do not see banned accounts.
    const modListBanned = await (await fetch(`${base}/api/staff/members`, { headers: { Cookie: modCookie } })).json();
    assert.equal(modListBanned.accounts.some(a => a.username === 'TargetTed'), false);
    // Admin unbans.
    const unban = await staffAction(adminCookie, 'TargetTed', { action: 'unban' });
    assert.equal(unban.status, 200);
    assert.equal((await unban.json()).account.banned, false);
});

test('members can color their profile background, plain or as a gradient with a direction', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-profile-bg-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const state = createChatState();
    const baseUrl = await startServer(t, { userStorePath: path.join(directory, 'users.json'), state });
    const { cookie } = await join(baseUrl, 'Painter');
    const other = (await join(baseUrl, 'Visitor')).cookie;
    const save = async body => {
        const response = await fetch(`${baseUrl}/api/profile/me`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
        return { status: response.status, json: await response.json() };
    };
    const seen = async () => (await (await fetch(`${baseUrl}/api/profile/painter`, { headers: { Cookie: other } })).json()).profile.profileBg;
    assert.equal(await seen(), null, 'nothing is set to begin with');

    assert.equal((await save({ profileBg: { colors: ['#FF3C6E'] } })).status, 200);
    assert.deepEqual(await seen(), { colors: ['#ff3c6e'], angle: 180 });
    const gradient = { colors: ['#3b0764', '#db2777'], angle: 225 };
    assert.deepEqual((await save({ profileBg: gradient })).json.profile.profileBg, gradient);
    assert.deepEqual(await seen(), gradient);
    await save({ bio: 'Only the bio changed' });
    assert.deepEqual(await seen(), gradient, 'other edits leave it alone');

    for (const bad of ['red', [], {}, { colors: [] }, { colors: ['red'] }, { colors: ['#fff'] }, { colors: ['#000000', '#111111', '#222222'] },
        { colors: ['#000000;background:url(//x)'] }, { colors: ['#000000'], angle: 360 }, { colors: ['#000000'], angle: 1.5 }, { colors: ['#000000'], angle: '90deg' }]) {
        assert.equal((await save({ profileBg: bad })).status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await seen(), gradient, 'bad values change nothing');

    // Staff editing the profile keep the background unless they change it.
    state.accounts.get('visitor').role = 'developer';
    const staffEdit = async extra => (await fetch(`${baseUrl}/api/admin/accounts/painter`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: other }, body: JSON.stringify({ action: 'profile', bio: 'Tidied up', ...extra })
    })).status;
    assert.equal(await staffEdit({}), 200);
    assert.deepEqual(await seen(), gradient);
    assert.equal(await staffEdit({ profileBg: { colors: ['blue'] } }), 400);
    assert.equal(await staffEdit({ profileBg: { colors: ['#0b3d91'] } }), 200);
    assert.deepEqual(await seen(), { colors: ['#0b3d91'], angle: 180 });
    assert.equal((await save({ profileBg: null })).status, 200);
    assert.equal(await seen(), null);
});

test('members can use a picture as their profile background', async t => {
    const state = createChatState();
    const baseUrl = await startServer(t, { state });
    const { cookie } = await join(baseUrl, 'Painter');
    const other = (await join(baseUrl, 'Visitor')).cookie;
    const save = async (body, url = '/api/profile/me', method = 'PUT', as = cookie) => {
        const response = await fetch(baseUrl + url, { method, headers: { 'Content-Type': 'application/json', Cookie: as }, body: JSON.stringify(body) });
        return { status: response.status, json: await response.json() };
    };
    const seen = async () => (await (await fetch(`${baseUrl}/api/profile/painter`, { headers: { Cookie: other } })).json()).profile;
    const picture = (type, bytes) => {
        const data = Buffer.alloc(bytes);
        if (type === 'gif') data.write('GIF89a');
        else Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(data);
        return `data:image/${type};base64,${data.toString('base64')}`;
    };
    const colors = { colors: ['#101020', '#ffd0a0'], angle: 180 };
    const small = picture('png', 900);
    assert.equal((await seen()).bgImage, null);
    assert.equal((await save({ profileBg: colors, bgImage: small })).status, 200);
    const shown = await seen();
    await assertMediaUrl(baseUrl, other, shown.bgImage, small, 'painter', 'bgImage');
    assert.deepEqual(shown.profileBg, colors);

    // The editor sends the link back when the picture didn't change.
    assert.equal((await save({ bio: 'Hello', bgImage: shown.bgImage })).status, 200);
    assert.equal(state.accounts.get('painter').bgImage, small);
    // Member lists stay light: no picture or colors there.
    const { users } = await (await fetch(`${baseUrl}/api/users`, { headers: { Cookie: other } })).json();
    const listed = users.find(user => user.username === 'Painter');
    assert.ok(listed);
    assert.equal('bgImage' in listed || 'profileBg' in listed, false);

    for (const bad of [picture('png', 512 * 1024 + 1), picture('gif', 2 * 1024 * 1024 + 1), 'data:image/svg+xml;base64,PHN2Zy8+', 'https://example.com/a.png', 7, {}]) {
        assert.equal((await save({ bgImage: bad })).status, 400);
    }
    assert.equal(state.accounts.get('painter').bgImage, small, 'bad pictures change nothing');
    assert.equal((await save({ bgImage: picture('gif', 2 * 1024 * 1024) })).status, 200, 'a 2 MB GIF is fine');

    // Staff can take a bad picture off, and editing something else leaves it on.
    state.accounts.get('visitor').role = 'developer';
    const staff = body => save({ action: 'profile', bio: 'Tidied up', ...body }, '/api/admin/accounts/painter', 'POST', other);
    assert.equal((await staff({})).status, 200);
    assert.ok(state.accounts.get('painter').bgImage);
    assert.equal((await staff({ bgImage: 'nope' })).status, 400);
    assert.equal((await staff({ bgImage: null, profileBg: null })).status, 200);
    assert.equal((await seen()).bgImage, null);
});

test('a big GIF banner or a broken picture never stops the site from starting', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-gif-load-'));
    const userStorePath = path.join(directory, 'users.json');
    const first = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath });
    const firstBase = `http://127.0.0.1:${first.address().port}`;
    for (const username of ['GifFan', 'Broken']) {
        const response = await fetch(`${firstBase}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, email: `${username.toLowerCase()}@example.com`, password: 'safe-password-123' })
        });
        assert.equal(response.status, 201);
    }
    await new Promise((resolve, reject) => first.close(error => error ? reject(error) : resolve()));

    // A 1 MB animated banner: allowed when saved, so it must load after a restart too.
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(1024 * 1024, 7)]);
    const accounts = JSON.parse(await fs.readFile(userStorePath, 'utf8'));
    for (const account of accounts) {
        if (account.username === 'GifFan') {
            account.banner = `data:image/gif;base64,${gif.toString('base64')}`;
            account.profileBg = { colors: ['#112233', '#445566'], angle: 45 };
        }
        if (account.username === 'Broken') {
            account.avatar = 'data:image/png;base64,bm90IGEgcG5n';
            account.status = 'not-a-status';
            account.decoration = 'not-a-decoration';
            account.bio = 42;
            account.profileBg = { colors: ['nope'] };
            account.bgImage = 'data:image/png;base64,bm90IGEgcG5n';
        }
    }
    await fs.writeFile(userStorePath, JSON.stringify(accounts));

    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath, state });
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.ok(state.accounts.get('giffan').banner.startsWith('data:image/gif'));
    assert.deepEqual(state.accounts.get('giffan').profileBg, { colors: ['#112233', '#445566'], angle: 45 });
    const broken = state.accounts.get('broken');
    assert.equal(broken.avatar, null);
    assert.equal(broken.profileBg, null);
    assert.equal(broken.bgImage, null);
    assert.equal(broken.status, 'online');
    assert.equal(broken.decoration, 'none');
    assert.equal(broken.bio, '');
});
