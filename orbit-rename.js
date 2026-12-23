'use strict';

// Username changes. Usernames are the account key everywhere (messages, DMs,
// sessions, extras), so a rename rewrites every place that stores one.
// Members have to ask first; once the owner approves, they can rename whenever
// they like.

const RENAME_COOLDOWN_MS = 60 * 1000;
const MAX_REQUEST_NOTE = 200;

// Free-text fields never hold a username reference, so they are left alone
// even when someone's message is just their own name.
// Objects that belong to other services and keep their own names.
const SKIP_KEYS = new Set(['vortex', 'tokens']);

const TEXT_KEYS = new Set([
    'text', 'content', 'bio', 'nickname', 'title', 'description', 'caption', 'note',
    'email', 'passwordHash', 'passwordSalt', 'salt', 'hash', 'url', 'src', 'avatar', 'banner', 'bgImage', 'image'
]);

function renameAccess(account, isOwnerTool) {
    if (isOwnerTool) return 'approved';
    return account.usernameChange?.status || 'none';
}

function renameView(account, isOwnerTool) {
    const change = account.usernameChange || {};
    return {
        status: renameAccess(account, isOwnerTool),
        requestedAt: change.requestedAt || null,
        note: change.note || '',
        lastRenamedAt: change.lastRenamedAt || null,
        previousNames: Array.isArray(change.previousNames) ? change.previousNames.slice(-5) : []
    };
}

function requestList(state) {
    return [...state.accounts.values()]
        .filter(account => account.usernameChange?.status === 'pending')
        .map(account => ({
            username: account.username,
            note: account.usernameChange.note || '',
            requestedAt: account.usernameChange.requestedAt
        }))
        .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
}

function swapKey(key, oldLower, newLower) {
    if (typeof key !== 'string') return key;
    if (key === oldLower) return newLower;
    if (key.toLowerCase() === oldLower) return newLower;
    if (key.includes(':')) {
        const parts = key.split(':');
        if (parts.length === 2 && parts.some(part => part === oldLower)) {
            return parts.map(part => (part === oldLower ? newLower : part)).sort().join(':');
        }
    }
    return key;
}

function swapValue(value, oldLower, newLower, newName) {
    if (value === oldLower) return newLower;
    if (value.toLowerCase() === oldLower) return newName;
    return value;
}

// Walks any structure and swaps exact username strings, Map keys and object
// keys. Returns true when something changed.
function rewrite(root, oldLower, newLower, newName, seen = new WeakSet()) {
    if (!root || typeof root !== 'object' || seen.has(root)) return false;
    seen.add(root);
    let changed = false;
    const fix = (value, key) => {
        if (typeof value === 'string') {
            if (TEXT_KEYS.has(key)) return value;
            const next = swapValue(value, oldLower, newLower, newName);
            if (next !== value) changed = true;
            return next;
        }
        if (value && typeof value === 'object' && !SKIP_KEYS.has(key) && rewrite(value, oldLower, newLower, newName, seen)) changed = true;
        return value;
    };
    if (root instanceof Map) {
        for (const [key, value] of [...root]) {
            const nextKey = swapKey(key, oldLower, newLower);
            const nextValue = fix(value, key);
            if (nextKey !== key) {
                root.delete(key);
                changed = true;
            }
            root.set(nextKey, nextValue);
        }
    } else if (root instanceof Set) {
        for (const value of [...root]) {
            if (typeof value !== 'string') { fix(value); continue; }
            const next = swapValue(value, oldLower, newLower, newName);
            if (next !== value) {
                root.delete(value);
                root.add(next);
                changed = true;
            }
        }
    } else if (Array.isArray(root)) {
        for (let index = 0; index < root.length; index++) root[index] = fix(root[index], null);
    } else {
        for (const key of Object.keys(root)) {
            const value = fix(root[key], key);
            const nextKey = TEXT_KEYS.has(key) ? key : swapKey(key, oldLower, newLower);
            if (nextKey !== key) {
                delete root[key];
                changed = true;
            }
            root[nextKey] = value;
        }
    }
    return changed;
}

// Renames an account in memory and reports what needs saving.
function renameAccount(state, account, newName) {
    const oldName = account.username;
    const oldLower = oldName.toLowerCase();
    const newLower = newName.toLowerCase();
    const changes = { messages: [], directMessages: [], removedDirectMessages: [], privateChannels: [] };

    for (const [channelId, list] of state.messages) {
        for (const message of list) {
            if (rewrite(message, oldLower, newLower, newName)) changes.messages.push({ ...message, channelId: message.channelId || channelId });
        }
    }
    for (const [key, list] of [...state.directMessages]) {
        const nextKey = swapKey(key, oldLower, newLower);
        for (const message of list) {
            const touched = rewrite(message, oldLower, newLower, newName);
            if (nextKey !== key) {
                changes.removedDirectMessages.push({ key, id: message.id });
                changes.directMessages.push({ key: nextKey, message });
            } else if (touched) {
                changes.directMessages.push({ key, message });
            }
        }
        if (nextKey !== key) {
            state.directMessages.delete(key);
            state.directMessages.set(nextKey, [...(state.directMessages.get(nextKey) || []), ...list]);
        }
    }
    for (const channel of state.privateChannels.values()) {
        if (rewrite(channel, oldLower, newLower, newName)) changes.privateChannels.push(channel);
    }
    if (rewrite(state.reports, oldLower, newLower, newName)) changes.reports = true;

    state.accounts.delete(oldLower);
    for (const other of state.accounts.values()) rewrite(other, oldLower, newLower, newName);
    rewrite(account, oldLower, newLower, newName);
    account.username = newName;
    state.accounts.set(newLower, account);

    rewrite(state.extras, oldLower, newLower, newName);
    for (const key of ['voiceRooms', 'typing', 'watch', 'vortexUserIdToAccount', 'altAccounts', 'alts']) {
        if (state[key] && typeof state[key] === 'object') rewrite(state[key], oldLower, newLower, newName);
    }
    for (const [token, session] of state.sessions) {
        if (session.userId === oldLower) {
            session.userId = newLower;
            state.sessions.set(token, session);
        }
    }
    const sockets = state.live?.clients;
    if (sockets instanceof Map && sockets.has(oldLower)) {
        sockets.set(newLower, sockets.get(oldLower));
        sockets.delete(oldLower);
    }

    const change = account.usernameChange || (account.usernameChange = { status: 'approved' });
    change.previousNames = [...(change.previousNames || []), oldName].slice(-10);
    change.lastRenamedAt = new Date().toISOString();
    return { oldName, changes };
}

async function handle({ request, response, pathname, state, session, account, deps }) {
    const { readJson, isOwnerTool } = deps;
    const sendJson = (...args) => { deps.sendJson(...args); return true; };

    if (pathname === '/api/me/username' && request.method === 'GET') {
        return sendJson(response, 200, renameView(account, isOwnerTool(account)));
    }

    if (pathname === '/api/me/username/request' && request.method === 'POST') {
        if (isOwnerTool(account)) return sendJson(response, 200, renameView(account, true));
        const body = await readJson(request).catch(() => ({}));
        const change = account.usernameChange || {};
        if (change.status === 'approved') return sendJson(response, 200, renameView(account, false));
        if (change.status === 'pending') return sendJson(response, 409, { error: 'Your request is already waiting for approval.' });
        if (change.deniedAt && Date.now() - Date.parse(change.deniedAt) < 24 * 60 * 60 * 1000) {
            return sendJson(response, 429, { error: 'Your last request was declined. You can ask again tomorrow.' });
        }
        account.usernameChange = {
            ...change,
            status: 'pending',
            note: String(body.note || '').trim().slice(0, MAX_REQUEST_NOTE),
            requestedAt: new Date().toISOString()
        };
        await deps.saveAccountsNow([session.userId]);
        deps.notifyOwners('usernameRequest', { username: account.username, note: account.usernameChange.note });
        return sendJson(response, 200, renameView(account, false));
    }

    if (pathname === '/api/me/username/request' && request.method === 'DELETE') {
        if (account.usernameChange?.status === 'pending') {
            account.usernameChange.status = 'none';
            await deps.saveAccountsNow([session.userId]);
            deps.notifyOwners('usernameRequest', { username: account.username, cancelled: true });
        }
        return sendJson(response, 200, renameView(account, isOwnerTool(account)));
    }

    if (pathname === '/api/me/username' && request.method === 'POST') {
        const owner = isOwnerTool(account);
        if (!owner && account.usernameChange?.status !== 'approved') {
            return sendJson(response, 403, { error: 'Ask for permission to change your username first.' });
        }
        const body = await readJson(request).catch(() => ({}));
        const newName = deps.cleanUsername(body.username);
        if (!deps.validUsername(newName)) {
            return sendJson(response, 400, { error: 'Usernames are 3-24 letters, numbers, dots, dashes or underscores.' });
        }
        const newLower = newName.toLowerCase();
        if (newName === account.username) return sendJson(response, 200, { ok: true, username: newName });
        if (newLower !== session.userId && state.accounts.has(newLower)) {
            return sendJson(response, 409, { error: 'That username is taken.' });
        }
        if (newLower !== session.userId && deps.reservedUsername(newLower)) {
            return sendJson(response, 409, { error: 'That username is reserved.' });
        }
        const last = Date.parse(account.usernameChange?.lastRenamedAt || '') || 0;
        if (!owner && Date.now() - last < RENAME_COOLDOWN_MS) {
            return sendJson(response, 429, { error: 'Wait a minute before changing your username again.' });
        }
        const { oldName, changes } = renameAccount(state, account, newName);
        deps.recordAudit?.(account.username, 'username.change', oldName, `${oldName} → ${newName}`);
        await deps.persistRename(changes);
        deps.liveSend(null, 'renamed', { from: oldName, to: newName });
        return sendJson(response, 200, { ok: true, username: newName, previous: oldName });
    }

    if (pathname === '/api/admin/username-requests' && request.method === 'GET') {
        if (!isOwnerTool(account)) return sendJson(response, 403, { error: 'Only owners and developers can review these.' });
        return sendJson(response, 200, { requests: requestList(state) });
    }

    const decide = pathname.match(/^\/api\/admin\/username-requests\/([^/]+)$/);
    if (decide && request.method === 'POST') {
        if (!isOwnerTool(account)) return sendJson(response, 403, { error: 'Only owners and developers can review these.' });
        const target = state.accounts.get(decodeURIComponent(decide[1]).toLowerCase());
        if (!target) return sendJson(response, 404, { error: 'Account not found.' });
        const body = await readJson(request).catch(() => ({}));
        const approve = body.approve === true;
        const revoke = body.revoke === true;
        const change = target.usernameChange || (target.usernameChange = {});
        if (revoke) {
            change.status = 'none';
        } else {
            if (change.status !== 'pending') return sendJson(response, 409, { error: 'There is no request waiting from them.' });
            change.status = approve ? 'approved' : 'denied';
            if (!approve) change.deniedAt = new Date().toISOString();
        }
        change.decidedBy = account.username;
        change.decidedAt = new Date().toISOString();
        await deps.saveAccountsNow([target.username.toLowerCase()]);
        deps.recordAudit?.(account.username, revoke ? 'username.revoke' : approve ? 'username.approve' : 'username.decline', target.username);
        deps.liveSend([target.username.toLowerCase()], 'usernameDecision', { status: change.status });
        deps.notifyOwners('usernameRequest', { username: target.username, decided: change.status });
        return sendJson(response, 200, { ok: true, status: change.status, requests: requestList(state) });
    }

    return false;
}

module.exports = { handle, renameAccount, rewrite, requestList, renameView, RENAME_COOLDOWN_MS };
