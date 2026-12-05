'use strict';

// Possible alt accounts, for developers.
//
// Each browser gets a long-lived random device cookie. When a signed-in member
// uses Orbit, we note a keyed hash of that device ID and of their IP address on
// their account (the raw IP is never stored). Accounts that share a device are
// very likely the same person; accounts that share a network might be (or
// might just live together or go to the same school), so networks used by lots
// of accounts are ignored.

const crypto = require('node:crypto');

const DEVICE_COOKIE = 'orbit_device';
const DEVICE_COOKIE_MAX_AGE_S = 2 * 365 * 24 * 60 * 60;
const SIGNALS_KEPT = 15;
const REFRESH_MS = 6 * 60 * 60 * 1000;
// A network shared by more accounts than this is treated as public (a school,
// a library, a mobile carrier) and doesn't count as a link.
const BUSY_NETWORK_ACCOUNTS = 6;

function readDeviceId(request) {
    const cookies = String(request.headers.cookie || '').split(';').map(part => part.trim());
    const match = cookies.find(part => part.startsWith(`${DEVICE_COOKIE}=`));
    const value = match ? match.slice(DEVICE_COOKIE.length + 1) : '';
    return /^[a-f0-9]{32}$/.test(value) ? value : '';
}

function deviceCookie(id) {
    const parts = [`${DEVICE_COOKIE}=${id}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${DEVICE_COOKIE_MAX_AGE_S}`];
    if (process.env.COOKIE_SECURE === 'true') parts.push('Secure');
    return parts.join('; ');
}

// Gives the browser a device ID if it doesn't have one. Returns the cookie to
// set, or null.
function ensureDeviceCookie(request) {
    if (readDeviceId(request)) return null;
    const id = crypto.randomBytes(16).toString('hex');
    // Later code in this request reads the cookie header, so remember the new ID.
    request.orbitDeviceId = id;
    return deviceCookie(id);
}

// Railway (and most hosts) put the visitor's address first in X-Forwarded-For.
function clientIp(request) {
    const forwarded = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const raw = forwarded || request.socket?.remoteAddress || '';
    return raw.replace(/^::ffff:/, '').slice(0, 64);
}

function secret(state, saveExtras) {
    const plus = state.extras.plus ||= {};
    if (typeof plus.altSecret !== 'string' || !/^[a-f0-9]{64}$/.test(plus.altSecret)) {
        plus.altSecret = crypto.randomBytes(32).toString('hex');
        Promise.resolve(saveExtras?.(state)).catch(error => console.error(`Could not save alt secret: ${error.message}`));
    }
    return plus.altSecret;
}

function hashSignal(state, kind, value, saveExtras) {
    return crypto.createHmac('sha256', secret(state, saveExtras)).update(`${kind}:${value}`).digest('hex').slice(0, 24);
}

function remember(list, hash, now) {
    const items = Array.isArray(list) ? list.filter(item => item && typeof item.h === 'string') : [];
    const existing = items.find(item => item.h === hash);
    if (existing) {
        existing.last = now;
    } else {
        items.push({ h: hash, first: now, last: now });
    }
    return items.sort((a, b) => b.last - a.last).slice(0, SIGNALS_KEPT);
}

// Notes this request's device and network on the account. Cheap to call on
// every request: it only does work when something changed or every few hours.
// Returns true when the account changed and should be saved.
function record(state, session, account, request, { saveExtras, now = Date.now() } = {}) {
    if (!session || !account) return false;
    const deviceId = request.orbitDeviceId || readDeviceId(request);
    const ip = clientIp(request);
    const key = `${deviceId}|${ip}`;
    if (session.altKey === key && now - (session.altAt || 0) < REFRESH_MS) return false;
    session.altKey = key;
    session.altAt = now;
    const signals = account.altSignals && typeof account.altSignals === 'object' ? account.altSignals : {};
    const next = {
        devices: deviceId ? remember(signals.devices, hashSignal(state, 'device', deviceId, saveExtras), now) : (signals.devices || []),
        networks: ip ? remember(signals.networks, hashSignal(state, 'ip', ip, saveExtras), now) : (signals.networks || [])
    };
    account.altSignals = next;
    return true;
}

// Every account linked to another, as { username: [{ username, device, network, lastSeen }] }.
function findAlts(state) {
    const byHash = new Map();
    const add = (kind, hash, id, last) => {
        const key = `${kind}:${hash}`;
        if (!byHash.has(key)) byHash.set(key, new Map());
        byHash.get(key).set(id, last);
    };
    for (const [id, account] of state.accounts) {
        const signals = account.altSignals;
        if (!signals) continue;
        for (const item of signals.devices || []) add('device', item.h, id, item.last);
        for (const item of signals.networks || []) add('network', item.h, id, item.last);
    }
    const links = new Map();
    for (const [key, members] of byHash) {
        if (members.size < 2) continue;
        const kind = key.startsWith('device:') ? 'device' : 'network';
        if (kind === 'network' && members.size > BUSY_NETWORK_ACCOUNTS) continue;
        for (const [id, last] of members) {
            for (const [otherId, otherLast] of members) {
                if (id === otherId) continue;
                if (!links.has(id)) links.set(id, new Map());
                const link = links.get(id).get(otherId) || { device: false, network: false, lastSeen: 0 };
                link[kind] = true;
                link.lastSeen = Math.max(link.lastSeen, Math.min(last, otherLast));
                links.get(id).set(otherId, link);
            }
        }
    }
    const result = {};
    for (const [id, others] of links) {
        const account = state.accounts.get(id);
        if (!account) continue;
        result[account.username] = [...others].map(([otherId, link]) => {
            const other = state.accounts.get(otherId);
            return {
                username: other?.username || otherId,
                role: other?.role || 'member',
                banned: Boolean(other?.banned),
                device: link.device,
                network: link.network,
                lastSeen: link.lastSeen ? new Date(link.lastSeen).toISOString() : null
            };
        }).sort((a, b) => Number(b.device) - Number(a.device) || a.username.localeCompare(b.username));
    }
    return result;
}

module.exports = {
    DEVICE_COOKIE,
    BUSY_NETWORK_ACCOUNTS,
    readDeviceId,
    ensureDeviceCookie,
    clientIp,
    record,
    findAlts,
    ensureSecret: secret
};
