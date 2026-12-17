'use strict';

// Cyberware. People browse the ripperdoc (the developer) and ask to buy an
// implant; the ripperdoc sells it. Each implant slots into a part of the body
// and gives a buff (more XP, or tougher/faster/harder-hitting balls in the
// arena). But every implant adds chrome load and pushes up a cyberpsychosis
// meter. Load up too much and you glitch out: the buffs fade and then flip
// into nerfs. Choosing what to run, not owning everything, is the game.

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

// Body slots, in the order the menu lays them out (left column, right column).
const SLOTS = [
    { id: 'frontalCortex', label: 'Frontal Cortex', side: 'left' },
    { id: 'operatingSystem', label: 'Operating System', side: 'right' },
    { id: 'arms', label: 'Arms', side: 'left' },
    { id: 'face', label: 'Face', side: 'right' },
    { id: 'skeleton', label: 'Skeleton', side: 'left' },
    { id: 'hands', label: 'Hands', side: 'right' },
    { id: 'nervousSystem', label: 'Nervous System', side: 'left' },
    { id: 'circulatorySystem', label: 'Circulatory System', side: 'right' },
    { id: 'integumentarySystem', label: 'Integumentary System', side: 'left' },
    { id: 'legs', label: 'Legs', side: 'right' }
];
const SLOT_IDS = new Set(SLOTS.map(slot => slot.id));

// Base chrome load everyone can carry before they start to overload, and the
// point on the cyberpsychosis meter where things go wrong.
const BASE_CAPACITY = 100;
const PSYCHO_LIMIT = 100;

// You can stack the same implant up to three times in its slot. Each extra copy
// applies its buff again but also piles on its chrome load and cyberpsychosis,
// so stacking hard is a fast road to going cyberpsycho.
const MAX_STACK = 3;

// The ripperdoc wrote the firmware, so the limits don't bite them: they can run
// every implant at full power with no overload or cyberpsychosis nerf. Only the
// ripperdoc themselves (the developer) gets this — owners, co-owners and everyone
// else buy from the shop and live with the normal load and cyberpsychosis limits.
const IMMUNE_ROLES = new Set(['developer']);
function immune(account) {
    return !!account && IMMUNE_ROLES.has(account.role);
}

// Every implant: which slot it fills, its price in XP, how much chrome load and
// cyberpsychosis it adds, and the buffs it grants. Buff fields are multipliers
// (1.2 = +20%); `capacityBonus` raises the load you can carry.
//   xp      – XP earned from messages
//   damage  – your ball's hit power in the arena
//   health  – your ball's health in the arena
//   speed   – your ball's movement speed in the arena
const CYBERWARE = [
    // Frontal Cortex — XP brains.
    { id: 'neural-overclock', slot: 'frontalCortex', name: 'Neural Overclock', icon: '🧠', tier: 1,
      price: 1200, capacity: 18, psycho: 10, buffs: { xp: 1.12 },
      desc: 'Runs your grey matter hot. +12% XP from messages.' },
    { id: 'synapse-burner', slot: 'frontalCortex', name: 'Synapse Burner', icon: '⚡', tier: 2,
      price: 4200, capacity: 30, psycho: 22, buffs: { xp: 1.3 },
      desc: 'Floods every synapse. +30% XP, but it cooks your head.' },

    // Operating System — combat OS.
    { id: 'combat-os', slot: 'operatingSystem', name: 'Combat OS', icon: '🎯', tier: 1,
      price: 1500, capacity: 20, psycho: 12, buffs: { damage: 1.15 },
      desc: 'Targeting daemons on your ball. +15% ball damage.' },
    { id: 'berserk-os', slot: 'operatingSystem', name: 'Berserk OS', icon: '😡', tier: 2,
      price: 5000, capacity: 34, psycho: 26, buffs: { damage: 1.35 },
      desc: 'All aggression, no brakes. +35% ball damage.' },

    // Arms.
    { id: 'hydraulic-arms', slot: 'arms', name: 'Hydraulic Arms', icon: '💪', tier: 1,
      price: 2000, capacity: 22, psycho: 14, buffs: { damage: 1.12, health: 1.08 },
      desc: 'Pistons for muscle. +12% damage, +8% health.' },

    // Face — optics.
    { id: 'targeting-optics', slot: 'face', name: 'Targeting Optics', icon: '👁️', tier: 1,
      price: 1400, capacity: 16, psycho: 8, buffs: { damage: 1.08, speed: 1.08 },
      desc: 'Lock-on eyes. +8% damage, +8% ball speed.' },
    { id: 'threat-scanner', slot: 'face', name: 'Threat Scanner', icon: '🔴', tier: 2,
      price: 3600, capacity: 26, psycho: 18, buffs: { speed: 1.18, damage: 1.1 },
      desc: 'Reads the whole field. +18% speed, +10% damage.' },

    // Skeleton — frame.
    { id: 'titanium-frame', slot: 'skeleton', name: 'Titanium Frame', icon: '🦴', tier: 1,
      price: 1600, capacity: 20, psycho: 10, buffs: { health: 1.2, capacityBonus: 15 },
      desc: 'A tougher chassis. +20% health, and carries +15 chrome load.' },
    { id: 'bio-plating', slot: 'skeleton', name: 'Bio-Plating', icon: '🛡️', tier: 2,
      price: 5200, capacity: 34, psycho: 24, buffs: { health: 1.45 },
      desc: 'Woven armour plates. +45% ball health.' },

    // Hands.
    { id: 'reflex-wiring', slot: 'hands', name: 'Reflex Wiring', icon: '🖐️', tier: 1,
      price: 1800, capacity: 20, psycho: 14, buffs: { speed: 1.15 },
      desc: 'Faster trigger fingers. +15% ball speed.' },
    { id: 'firewall', slot: 'hands', name: 'Firewall', icon: '🧊', tier: 1,
      price: 2200, capacity: 18, psycho: 12, buffs: { firewall: 0.35 },
      desc: 'Defensive ICE. A 35% chance to bounce an incoming quickhack back at whoever fired it.' },
    { id: 'black-ice', slot: 'hands', name: 'Black ICE', icon: '🧊', tier: 2,
      price: 5200, capacity: 30, psycho: 24, buffs: { firewall: 0.65 },
      desc: 'Lethal counter-intrusion ICE. A 65% chance to reflect an incoming quickhack onto the attacker.' },

    // Nervous System — the classic speedware.
    { id: 'kineticore', slot: 'nervousSystem', name: 'Kineticore', icon: '🌀', tier: 1,
      price: 2600, capacity: 24, psycho: 16, buffs: { speed: 1.25 },
      desc: 'Time slows for you. +25% ball speed.' },
    { id: 'nerve-booster', slot: 'nervousSystem', name: 'Nerve Booster', icon: '🧬', tier: 2,
      price: 4800, capacity: 32, psycho: 26, buffs: { speed: 1.18, damage: 1.18 },
      desc: 'Signals on overdrive. +18% speed, +18% damage.' },

    // Circulatory System — blood pumps.
    { id: 'blood-pump', slot: 'circulatorySystem', name: 'Blood Pump', icon: '❤️', tier: 1,
      price: 1500, capacity: 18, psycho: 10, buffs: { health: 1.15 },
      desc: 'More under the hood. +15% ball health.' },
    { id: 'adrenal-core', slot: 'circulatorySystem', name: 'Adrenal Core', icon: '🔥', tier: 2,
      price: 4400, capacity: 30, psycho: 24, buffs: { health: 1.2, damage: 1.15 },
      desc: 'Permanent adrenaline. +20% health, +15% damage.' },

    // Integumentary System — skin.
    { id: 'subdermal-armor', slot: 'integumentarySystem', name: 'Subdermal Armor', icon: '🧱', tier: 1,
      price: 2200, capacity: 24, psycho: 16, buffs: { health: 1.3 },
      desc: 'Armour under the skin. +30% ball health.' },
    { id: 'optical-camo', slot: 'integumentarySystem', name: 'Optical Camo Weave', icon: '🌫️', tier: 2,
      price: 3800, capacity: 22, psycho: 20, buffs: { speed: 1.15, health: 1.1 },
      desc: 'Hard to pin down. +15% speed, +10% health.' },

    // Legs.
    { id: 'reinforced-tendons', slot: 'legs', name: 'Reinforced Tendons', icon: '🦵', tier: 1,
      price: 1700, capacity: 18, psycho: 12, buffs: { speed: 1.2 },
      desc: 'Spring-loaded legs. +20% ball speed.' }
];
const BY_ID = new Map(CYBERWARE.map(item => [item.id, item]));

function chromeState(account) {
    if (!account.chrome || typeof account.chrome !== 'object') account.chrome = {};
    const chrome = account.chrome;
    if (!Array.isArray(chrome.owned)) chrome.owned = [];
    if (!chrome.equipped || typeof chrome.equipped !== 'object') chrome.equipped = {};
    if (!chrome.stacks || typeof chrome.stacks !== 'object') chrome.stacks = {};
    // Drop anything no longer in the catalogue.
    chrome.owned = chrome.owned.filter(id => BY_ID.has(id));
    for (const slot of Object.keys(chrome.equipped)) {
        const id = chrome.equipped[slot];
        if (!BY_ID.has(id) || !chrome.owned.includes(id) || BY_ID.get(id).slot !== slot) delete chrome.equipped[slot];
    }
    // A stack only means something for a slot that holds an implant; clamp it to 1..3.
    for (const slot of Object.keys(chrome.stacks)) {
        if (!chrome.equipped[slot]) { delete chrome.stacks[slot]; continue; }
        chrome.stacks[slot] = Math.max(1, Math.min(MAX_STACK, Math.round(Number(chrome.stacks[slot]) || 1)));
    }
    return chrome;
}

// Each equipped slot, with how many times its implant is stacked (1..3).
function equippedStacks(account) {
    const chrome = chromeState(account);
    return SLOTS.map(slot => ({ id: chrome.equipped[slot.id], count: chrome.stacks[slot.id] || 1 }))
        .filter(entry => entry.id && BY_ID.has(entry.id))
        .map(entry => ({ item: BY_ID.get(entry.id), count: entry.count }));
}

function equippedItems(account) {
    return equippedStacks(account).map(entry => entry.item);
}

// Chrome load and cyberpsychosis from everything equipped, plus the load limit
// (base + any capacity bonuses). `strain` is how close to the edge you are: at
// most 1 you're fine, above 1 you're overloaded or going cyberpsycho.
function load(account) {
    const stacks = equippedStacks(account);
    const items = stacks.map(entry => entry.item);
    const capacityUsed = stacks.reduce((sum, { item, count }) => sum + (item.capacity || 0) * count, 0);
    const capacityLimit = BASE_CAPACITY + stacks.reduce((sum, { item, count }) => sum + (item.buffs.capacityBonus || 0) * count, 0);
    const psycho = stacks.reduce((sum, { item, count }) => sum + (item.psycho || 0) * count, 0);
    const overload = capacityUsed / capacityLimit;
    const psychoRatio = psycho / PSYCHO_LIMIT;
    const strain = Math.max(overload, psychoRatio);
    return { items, capacityUsed, capacityLimit, psycho, overload, psychoRatio, strain };
}

// When you push past the limit, buffs don't just stop — they curdle. `factor`
// starts at 1 (buffs apply in full) and falls as you overload, going negative
// once you're badly cyberpsycho, which turns a +20% buff into a nerf.
function strainFactor(strain) {
    if (strain <= 1) return 1;
    return Math.max(-0.6, 1 - (strain - 1) * 2.2);
}

function statusFor({ strain, overload, psychoRatio }) {
    if (strain <= 0.75) return { level: 'stable', label: 'Stable' };
    if (strain <= 1) return { level: 'strained', label: overload >= psychoRatio ? 'Near capacity' : 'On edge' };
    if (strain <= 1.25) return { level: 'overloaded', label: overload >= psychoRatio ? 'Overloaded' : 'Twitching' };
    return { level: 'cyberpsycho', label: 'Cyberpsychosis' };
}

// Net buff for one stat after the strain factor is applied. A buff of 1.2 with
// factor 1 stays 1.2; with factor 0 it flattens to 1; with a negative factor it
// drops below 1 and becomes a penalty.
function net(value, factor) {
    return 1 + ((value || 1) - 1) * factor;
}

// Multipliers for an arena fight: { hp, power, speed }.
function combatBuffs(account) {
    if (!account) return { hp: 1, power: 1, speed: 1 };
    const info = load(account);
    const factor = immune(account) ? 1 : strainFactor(info.strain);
    const stacks = equippedStacks(account);
    const stat = key => {
        const product = stacks.reduce((mult, { item, count }) => mult * Math.pow(item.buffs[key] || 1, count), 1);
        return Math.max(0.3, net(product, factor));
    };
    return { hp: stat('health'), power: stat('damage'), speed: stat('speed') };
}

// Reflect chance from equipped defensive ICE (Firewall / Black ICE). Cyberpsycho
// fries your own ICE, so it stops working once you're badly overloaded.
function firewallChance(account) {
    if (!account) return 0;
    const info = load(account);
    if (!immune(account) && info.strain > 1.25) return 0;
    return info.items.reduce((best, item) => Math.max(best, item.buffs.firewall || 0), 0);
}

// Multiplier for XP earned from messages.
function xpMultiplier(_state, account) {
    if (!account) return 1;
    const info = load(account);
    const factor = immune(account) ? 1 : strainFactor(info.strain);
    const product = equippedStacks(account).reduce((mult, { item, count }) => mult * Math.pow(item.buffs.xp || 1, count), 1);
    return Math.max(0.5, net(product, factor));
}

function ripperdocRoles(deps) {
    return deps.ownerToolRoles instanceof Set ? deps.ownerToolRoles : new Set(['developer', 'owner', 'coowner']);
}
function isRipperdoc(account, deps) {
    return ripperdocRoles(deps).has(account.role);
}
function ripperdocIds(state, deps) {
    return [...state.accounts.values()].filter(item => isRipperdoc(item, deps)).map(item => item.username.toLowerCase());
}

function itemView(item) {
    return {
        id: item.id, slot: item.slot, name: item.name, icon: item.icon, tier: item.tier || 1,
        price: item.price, capacity: item.capacity, psycho: item.psycho, buffs: item.buffs, desc: item.desc
    };
}

function summary(account, deps) {
    const chrome = chromeState(account);
    const info = load(account);
    const wired = immune(account);
    const factor = wired ? 1 : strainFactor(info.strain);
    const buffs = { xp: xpMultiplier(null, account), ...combatBuffs(account) };
    return {
        owned: [...chrome.owned],
        equipped: { ...chrome.equipped },
        stacks: { ...chrome.stacks },
        maxStack: MAX_STACK,
        capacityUsed: info.capacityUsed,
        capacityLimit: info.capacityLimit,
        psycho: info.psycho,
        psychoLimit: PSYCHO_LIMIT,
        strain: Math.round(info.strain * 100) / 100,
        factor: Math.round(factor * 100) / 100,
        status: wired ? { level: 'stable', label: 'Ripperdoc' } : statusFor(info),
        immune: wired,
        buffs: {
            xp: Math.round(buffs.xp * 100) / 100,
            damage: Math.round(buffs.power * 100) / 100,
            health: Math.round(buffs.hp * 100) / 100,
            speed: Math.round(buffs.speed * 100) / 100
        },
        request: account.chrome?.request
            ? { id: account.chrome.request.id, requestedAt: account.chrome.request.requestedAt, note: account.chrome.request.note || '' }
            : null,
        spendableXp: deps.spendableXp(account),
        unlimitedXp: deps.hasUnlimitedXp(account)
    };
}

function requestList(state, deps) {
    return [...state.accounts.values()]
        .filter(account => account.chrome?.request)
        .map(account => {
            const item = BY_ID.get(account.chrome.request.id);
            return {
                username: account.username,
                avatar: deps.mediaUrl(account, 'avatar'),
                item: item ? itemView(item) : null,
                note: account.chrome.request.note || '',
                requestedAt: account.chrome.request.requestedAt,
                spendableXp: deps.spendableXp(account),
                unlimitedXp: deps.hasUnlimitedXp(account)
            };
        })
        .filter(entry => entry.item)
        .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
}

function grant(account, item) {
    const chrome = chromeState(account);
    if (!chrome.owned.includes(item.id)) chrome.owned = [...chrome.owned, item.id];
    delete account.chrome.request;
}

async function handle(ctx) {
    const { request, pathname, state, session, account, deps } = ctx;
    const response = ctx.response;
    const sendJson = (status, body) => { deps.sendJson(response, status, body); return true; };
    const uid = account.username.toLowerCase();
    const notifyRipperdocs = (event, data) => deps.liveSend(state, ripperdocIds(state, deps), event, data);

    if (pathname === '/api/chrome' && request.method === 'GET') {
        const body = {
            catalog: CYBERWARE.map(itemView),
            slots: SLOTS,
            baseCapacity: BASE_CAPACITY,
            psychoLimit: PSYCHO_LIMIT,
            me: summary(account, deps),
            ripperdoc: isRipperdoc(account, deps)
        };
        if (body.ripperdoc) body.requests = requestList(state, deps);
        return sendJson(200, body);
    }

    // Ask the ripperdoc to sell you an implant.
    if (pathname === '/api/chrome/request' && request.method === 'POST') {
        const data = await deps.readJson(request).catch(() => ({}));
        const item = BY_ID.get(String(data.id || ''));
        if (!item) return sendJson(404, { error: 'That implant isn’t on the shelf.' });
        const chrome = chromeState(account);
        if (chrome.owned.includes(item.id)) return sendJson(409, { error: 'You already have that implant.' });
        if (account.chrome.request) return sendJson(409, { error: 'You already have a request waiting with the ripperdoc.' });
        if (!deps.hasUnlimitedXp(account) && deps.spendableXp(account) < item.price) {
            return sendJson(400, { error: `You need ${item.price - deps.spendableXp(account)} more XP for that.` });
        }
        account.chrome.request = {
            id: item.id,
            note: String(data.note || '').trim().slice(0, 200),
            requestedAt: new Date().toISOString()
        };
        await deps.saveAccountsNow([uid]);
        notifyRipperdocs('chromeRequest', { username: account.username, item: item.name });
        return sendJson(200, summary(account, deps));
    }

    if (pathname === '/api/chrome/request' && request.method === 'DELETE') {
        if (account.chrome?.request) {
            delete account.chrome.request;
            await deps.saveAccountsNow([uid]);
            notifyRipperdocs('chromeRequest', { username: account.username, cancelled: true });
        }
        return sendJson(200, summary(account, deps));
    }

    // Equip or unequip an implant you own.
    if (pathname === '/api/chrome/equip' && request.method === 'POST') {
        const data = await deps.readJson(request).catch(() => ({}));
        const slot = String(data.slot || '');
        if (!SLOT_IDS.has(slot)) return sendJson(400, { error: 'Pick a real slot.' });
        const chrome = chromeState(account);
        if (data.id === null || data.id === undefined || data.id === '') {
            delete chrome.equipped[slot];
            delete chrome.stacks[slot];
        } else {
            const item = BY_ID.get(String(data.id));
            if (!item || item.slot !== slot) return sendJson(400, { error: 'That implant doesn’t fit there.' });
            if (!chrome.owned.includes(item.id)) return sendJson(403, { error: 'You don’t own that implant.' });
            chrome.equipped[slot] = item.id;
            // Optional stack count (1..3); default to 1, or keep the current count on a re-equip.
            const current = chrome.stacks[slot] || 1;
            const wanted = data.count === undefined || data.count === null ? current : Math.round(Number(data.count) || 1);
            chrome.stacks[slot] = Math.max(1, Math.min(MAX_STACK, wanted));
        }
        await deps.saveAccountsNow([uid]);
        return sendJson(200, summary(account, deps));
    }

    // Ripperdoc (developer) actions: sell a pending request, gift an implant,
    // or pull one back out.
    if (pathname === '/api/chrome/ripperdoc' && request.method === 'POST') {
        if (!isRipperdoc(account, deps)) return sendJson(403, { error: 'Only the ripperdoc can do that.' });
        const data = await deps.readJson(request).catch(() => ({}));
        const target = state.accounts.get(String(data.username || '').toLowerCase());
        if (!target) return sendJson(404, { error: 'No such member.' });
        const targetId = target.username.toLowerCase();
        const act = String(data.action || '');

        if (act === 'approve' || act === 'deny') {
            const pending = target.chrome?.request;
            if (!pending) return sendJson(409, { error: 'They have no request waiting.' });
            const item = BY_ID.get(pending.id);
            if (!item) { delete target.chrome.request; return sendJson(409, { error: 'That implant is gone.' }); }
            if (act === 'deny') {
                delete target.chrome.request;
                await deps.saveAccountsNow([targetId]);
                deps.recordAudit?.(state, { actor: account.username, action: 'chrome.deny', target: target.username, details: item.name });
                deps.liveSend(state, [targetId], 'chromeDecision', { approved: false, item: item.name, by: account.username });
                return sendJson(200, { ok: true, requests: requestList(state, deps) });
            }
            if (!deps.hasUnlimitedXp(target) && deps.spendableXp(target) < item.price) {
                return sendJson(400, { error: `${target.username} can’t afford ${item.name} anymore.` });
            }
            if (!deps.hasUnlimitedXp(target)) target.spentXp = (Number(target.spentXp) || 0) + item.price;
            grant(target, item);
            await deps.saveAccountsNow([targetId]);
            deps.recordAudit?.(state, { actor: account.username, action: 'chrome.sell', target: target.username, details: `${item.name} (${item.price} XP)` });
            deps.liveSend(state, [targetId], 'chromeDecision', { approved: true, item: item.name, by: account.username });
            return sendJson(200, { ok: true, requests: requestList(state, deps) });
        }

        if (act === 'gift') {
            const item = BY_ID.get(String(data.id || ''));
            if (!item) return sendJson(404, { error: 'No such implant.' });
            const chrome = chromeState(target);
            if (chrome.owned.includes(item.id)) return sendJson(409, { error: `${target.username} already has that.` });
            grant(target, item);
            await deps.saveAccountsNow([targetId]);
            deps.recordAudit?.(state, { actor: account.username, action: 'chrome.gift', target: target.username, details: item.name });
            deps.liveSend(state, [targetId], 'chromeDecision', { approved: true, item: item.name, by: account.username, gift: true });
            return sendJson(200, { ok: true, requests: requestList(state, deps) });
        }

        if (act === 'revoke') {
            const item = BY_ID.get(String(data.id || ''));
            if (!item) return sendJson(404, { error: 'No such implant.' });
            const chrome = chromeState(target);
            chrome.owned = chrome.owned.filter(id => id !== item.id);
            for (const slot of Object.keys(chrome.equipped)) if (chrome.equipped[slot] === item.id) delete chrome.equipped[slot];
            await deps.saveAccountsNow([targetId]);
            deps.recordAudit?.(state, { actor: account.username, action: 'chrome.revoke', target: target.username, details: item.name });
            deps.liveSend(state, [targetId], 'chromeDecision', { approved: false, removed: true, item: item.name, by: account.username });
            return sendJson(200, { ok: true, requests: requestList(state, deps) });
        }

        return sendJson(400, { error: 'Unknown action.' });
    }

    return false;
}

module.exports = {
    handle, CYBERWARE, SLOTS, BASE_CAPACITY, PSYCHO_LIMIT,
    combatBuffs, xpMultiplier, firewallChance, summary, requestList, chromeState, load, strainFactor
};
