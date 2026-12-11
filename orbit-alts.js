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
// A browser fingerprint shared by more accounts than this is a common setup
// (say, identical school laptops), so it isn't treated as one device.
const COMMON_PRINT_ACCOUNTS = 3;

// Besides the cookie, the page keeps its own ID in local storage and sends a
// fingerprint of the browser (screen, fonts, graphics...). Clearing cookies or
// going through a web proxy usually leaves at least one of them the same.
function readLocalId(request) {
    const value = String(request.headers['x-orbit-local'] || '');
    return /^[a-f0-9]{32}$/.test(value) ? value : '';
}

function readPrint(request) {
    const value = String(request.headers['x-orbit-print'] || '');
    return /^[a-f0-9]{64}$/.test(value) ? value : '';
}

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
    const localId = readLocalId(request);
    const print = readPrint(request);
    const ip = clientIp(request);
    const key = `${deviceId}|${localId}|${print}|${ip}`;
    if (session.altKey === key && now - (session.altAt || 0) < REFRESH_MS) return false;
    session.altKey = key;
    session.altAt = now;
    const signals = account.altSignals && typeof account.altSignals === 'object' ? account.altSignals : {};
    let devices = signals.devices || [];
    if (deviceId) devices = remember(devices, hashSignal(state, 'device', deviceId, saveExtras), now);
    if (localId) devices = remember(devices, hashSignal(state, 'local', localId, saveExtras), now);
    const next = {
        devices,
        prints: print ? remember(signals.prints, hashSignal(state, 'print', print, saveExtras), now) : (signals.prints || []),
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
        for (const item of signals.prints || []) add('print', item.h, id, item.last);
        for (const item of signals.networks || []) add('network', item.h, id, item.last);
    }
    const links = new Map();
    for (const [key, members] of byHash) {
        if (members.size < 2) continue;
        const kind = key.slice(0, key.indexOf(':'));
        if (kind === 'network' && members.size > BUSY_NETWORK_ACCOUNTS) continue;
        if (kind === 'print' && members.size > COMMON_PRINT_ACCOUNTS) continue;
        for (const [id, last] of members) {
            for (const [otherId, otherLast] of members) {
                if (id === otherId) continue;
                if (!links.has(id)) links.set(id, new Map());
                const link = links.get(id).get(otherId) || { device: false, print: false, network: false, lastSeen: 0 };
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
                // Same device: the same cookie or local ID, or a rare browser fingerprint.
                // Same network alone is weak (web proxies and schools share addresses),
                // so it isn't counted as an alt.
                device: link.device || link.print,
                network: link.network,
                weak: !link.device && !link.print,
                lastSeen: link.lastSeen ? new Date(link.lastSeen).toISOString() : null
            };
        }).sort((a, b) => Number(b.device) - Number(a.device) || a.username.localeCompare(b.username));
    }
    return result;
}

// ---- IP bans ------------------------------------------------------------------
// An IP ban blocks the banned member's devices and networks (stored only as the
// same keyed hashes as above), so making a new account from them doesn't work.
// Networks shared by lots of accounts (schools, libraries, phone carriers) are
// left out so one ban doesn't lock out everyone there.

const MAX_IP_BANS = 500;

function ipBans(state) {
    const plus = state.extras.plus ||= {};
    if (!Array.isArray(plus.ipBans)) plus.ipBans = [];
    return plus.ipBans;
}

// Accounts seen on each network hash, so busy networks can be skipped.
function networkUse(state) {
    const counts = new Map();
    for (const account of state.accounts.values()) {
        for (const item of account.altSignals?.networks || []) counts.set(item.h, (counts.get(item.h) || 0) + 1);
    }
    return counts;
}

// Devices and networks the top ranks use are never banned, so a ban can't lock
// out the people running Orbit (say, a family sharing Wi-Fi).
const PROTECTED_ROLES = new Set(['developer', 'codev', 'owner', 'coowner']);

function protectedSignals(state) {
    const hashes = new Set();
    for (const account of state.accounts.values()) {
        if (!PROTECTED_ROLES.has(account.role)) continue;
        for (const item of account.altSignals?.devices || []) hashes.add(item.h);
        for (const item of account.altSignals?.networks || []) hashes.add(item.h);
    }
    return hashes;
}

// Accounts seen with each browser fingerprint.
function printUse(state) {
    const counts = new Map();
    for (const account of state.accounts.values()) {
        for (const item of account.altSignals?.prints || []) counts.set(item.h, (counts.get(item.h) || 0) + 1);
    }
    return counts;
}

// Bans the member's devices. Their networks are only added when asked, since a
// network can be a web proxy or a school that lots of other people use too.
function buildBan(state, account, { by, reason = '', network = false, now = Date.now() } = {}) {
    const signals = account.altSignals || {};
    const safe = protectedSignals(state);
    // Start from the target's own device-level signals.
    const ownDevices = new Set((signals.devices || []).map(item => item.h));
    const ownPrints = new Set((signals.prints || []).map(item => item.h));
    // Then sweep in every account that already shares one of those signals: the
    // alts they've made are banned in the same stroke, along with their devices.
    for (const other of state.accounts.values()) {
        if (other.username.toLowerCase() === account.username.toLowerCase()) continue;
        if (['developer', 'codev'].includes(other.role)) continue;
        const otherSignals = other.altSignals || {};
        const otherDevices = (otherSignals.devices || []).map(item => item.h);
        const otherPrints = (otherSignals.prints || []).map(item => item.h);
        const linked = otherDevices.some(hash => ownDevices.has(hash)) || otherPrints.some(hash => ownPrints.has(hash));
        if (!linked) continue;
        otherDevices.forEach(hash => ownDevices.add(hash));
        otherPrints.forEach(hash => ownPrints.add(hash));
    }
    const devices = [...ownDevices].filter(hash => !safe.has(hash));
    const prints = printUse(state);
    const rarePrints = [...ownPrints]
        .filter(hash => !safe.has(hash) && (prints.get(hash) || 0) <= COMMON_PRINT_ACCOUNTS);
    const use = networkUse(state);
    const allNetworks = network ? [...new Set((signals.networks || []).map(item => item.h))].filter(hash => !safe.has(hash)) : [];
    const networks = allNetworks.filter(hash => (use.get(hash) || 0) <= BUSY_NETWORK_ACCOUNTS);
    return {
        id: crypto.randomBytes(6).toString('hex'),
        userId: account.username.toLowerCase(),
        username: account.username,
        devices,
        prints: rarePrints,
        networks,
        skippedNetworks: allNetworks.length - networks.length,
        by,
        reason: String(reason || '').trim().slice(0, 200),
        at: new Date(now).toISOString()
    };
}

// The hashes this request carries, split into per-device signals (which identify
// one browser) and the network (which a whole household or school can share).
function requestSignals(state, request) {
    const deviceId = request.orbitDeviceId || readDeviceId(request);
    const localId = readLocalId(request);
    const printId = readPrint(request);
    const ip = clientIp(request);
    return {
        devices: [deviceId && hashSignal(state, 'device', deviceId), localId && hashSignal(state, 'local', localId)].filter(Boolean),
        prints: [printId && hashSignal(state, 'print', printId)].filter(Boolean),
        network: ip ? hashSignal(state, 'ip', ip) : null
    };
}

// The ban this request's device or network falls under, if any.
function bannedRequest(state, request) {
    const bans = state.extras.plus?.ipBans;
    if (!Array.isArray(bans) || !bans.length) return null;
    const { devices, prints, network } = requestSignals(state, request);
    return bans.find(ban => devices.some(hash => ban.devices.includes(hash))
        || prints.some(hash => (ban.prints || []).includes(hash))
        || (network && ban.networks.includes(network))) || null;
}

// Sticky bans: when a banned browser comes back after clearing cookies or
// changing one signal, the request still matches on another signal (its
// fingerprint, say). We fold whatever new per-device signals it's carrying into
// the ban, so the net tightens instead of leaking. Networks are never absorbed
// this way, since a ban that grabbed every device on a shared network would trap
// innocent housemates. Returns true when the ban grew (and should be saved).
function tightenBan(state, request, { now = Date.now(), saveExtras } = {}) {
    const bans = state.extras.plus?.ipBans;
    if (!Array.isArray(bans) || !bans.length) return false;
    const { devices, prints, network } = requestSignals(state, request);
    const safe = protectedSignals(state);
    const rarePrints = printUse(state);
    let changed = false;
    for (const ban of bans) {
        // Only widen on a per-device match. A network-only match (the dev chose to
        // ban the whole network) must not vacuum up every device behind it.
        const deviceMatch = devices.some(hash => ban.devices.includes(hash))
            || prints.some(hash => (ban.prints || []).includes(hash));
        if (!deviceMatch) continue;
        for (const hash of devices) {
            if (!safe.has(hash) && !ban.devices.includes(hash)) { ban.devices.push(hash); changed = true; }
        }
        ban.prints ||= [];
        for (const hash of prints) {
            if (!safe.has(hash) && (rarePrints.get(hash) || 0) <= COMMON_PRINT_ACCOUNTS && !ban.prints.includes(hash)) {
                ban.prints.push(hash);
                changed = true;
            }
        }
        // A returning banned device also tells us its current network. Only add it
        // when the dev already chose to ban networks for this person and the network
        // isn't a busy/shared one.
        if (network && ban.networks.length && !safe.has(network)
            && !ban.networks.includes(network) && (networkUse(state).get(network) || 0) <= BUSY_NETWORK_ACCOUNTS) {
            ban.networks.push(network);
            changed = true;
        }
        if (changed) ban.updatedAt = new Date(now).toISOString();
    }
    if (changed) Promise.resolve(saveExtras?.(state)).catch(error => console.error(`Could not grow ban: ${error.message}`));
    return changed;
}

function banView(ban) {
    return {
        id: ban.id,
        username: ban.username,
        devices: ban.devices.length + (ban.prints || []).length,
        networks: ban.networks.length,
        skippedNetworks: ban.skippedNetworks || 0,
        by: ban.by,
        reason: ban.reason,
        at: ban.at
    };
}

module.exports = {
    MAX_IP_BANS,
    ipBans,
    buildBan,
    bannedRequest,
    tightenBan,
    banView,
    DEVICE_COOKIE,
    BUSY_NETWORK_ACCOUNTS,
    COMMON_PRINT_ACCOUNTS,
    readDeviceId,
    ensureDeviceCookie,
    clientIp,
    record,
    findAlts,
    ensureSecret: secret
};
