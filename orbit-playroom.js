'use strict';

// Playroom: fishing at the dock, the pet you feed with what you catch, and Sketchy, the
// live draw-and-guess game. Board games are in orbit-tables.js and share this file's routes.
//   Dock and pet: on the account under `dock`; the biggest catches in extras.plus.dockRecords
//   Sketchy: rooms only live in memory, so a restart ends them

const crypto = require('node:crypto');
const features = require('./features.js');
const cyber = require('./orbit-cyber.js');
const plus = require('./orbit-plus.js');
const tables = require('./orbit-tables.js');
const powers = require('./orbit-powers.js');

const DAY_MS = 86400000;

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function userId(account) {
    return account.username.toLowerCase();
}
function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const pick = list => list[crypto.randomInt(list.length)];
const chance = () => crypto.randomInt(1000000) / 1000000;
const dayKey = now => new Date(now).toISOString().slice(0, 10);
function checkWords(state, text) {
    if (plus.containsBlockedWord(text, state.extras?.plus?.automod?.blockedWords || [])) throw httpError(400, 'That includes a word that isn’t allowed here.');
}
function memory(state) {
    state.playroom ||= { casts: new Map(), rooms: new Map(), lastDraw: new Map() };
    return state.playroom;
}

// ============================================================================
// The dock
// ============================================================================
const BAIT_MAX = 10;
const BAIT_MS = 6 * 60000;
const BITE_WINDOW = 1700;
const REEL_GRACE = 900;
const NEW_FISH_XP = 25;
// Chance out of 100, eddies each, and how much a pet gets out of eating one.
const RARITIES = {
    common: { odds: 60, value: 4, food: 14, xp: 4 },
    uncommon: { odds: 25, value: 9, food: 24, xp: 8 },
    rare: { odds: 11, value: 22, food: 40, xp: 18 },
    epic: { odds: 3.4, value: 60, food: 60, xp: 40 },
    legendary: { odds: 0.6, value: 220, food: 100, xp: 120 }
};
// [id, name, rarity, smallest cm, biggest cm, shape, body color, accent color, when]
const FISH = [
    ['mudskip', 'Mudskip', 'common', 6, 18, 'round', '#8a7152', '#c9b089'],
    ['canalperch', 'Canal Perch', 'common', 12, 34, 'fish', '#6f8f63', '#c8d8a0'],
    ['tinsardine', 'Tin Sardine', 'common', 8, 20, 'long', '#9fb0bf', '#dfe8ee'],
    ['pebblegoby', 'Pebble Goby', 'common', 5, 12, 'round', '#8d8f98', '#cfd1d6'],
    ['reeddace', 'Reed Dace', 'common', 9, 24, 'long', '#7da08c', '#d5e6c8'],
    ['dockshrimp', 'Dock Shrimp', 'common', 4, 11, 'shrimp', '#e08a6b', '#f6c3a8'],
    ['puddlecrab', 'Puddle Crab', 'common', 6, 16, 'crab', '#c9584a', '#f0a08e'],
    ['soggyboot', 'Soggy Boot', 'common', 24, 31, 'boot', '#6d5a48', '#a48a6c'],
    ['neontetra', 'Neon Tetra', 'uncommon', 3, 8, 'fish', '#2aa7d6', '#ff4d6d'],
    ['brassbream', 'Brass Bream', 'uncommon', 20, 48, 'tall', '#b98a2f', '#f0d184'],
    ['stripedloach', 'Striped Loach', 'uncommon', 10, 26, 'long', '#d9a441', '#5a3b1c'],
    ['sunbacktrout', 'Sunback Trout', 'uncommon', 25, 62, 'fish', '#e58f3c', '#ffe08a', 'day'],
    ['lanternsmelt', 'Lantern Smelt', 'uncommon', 9, 22, 'long', '#3e4a7a', '#ffe26b', 'night'],
    ['moonjelly', 'Moon Jelly', 'uncommon', 10, 40, 'jelly', '#a89be8', '#e6e0ff', 'night'],
    ['glasscat', 'Glass Catfish', 'rare', 12, 30, 'long', '#a9d5d8', '#eafcff'],
    ['staticeel', 'Static Eel', 'rare', 50, 140, 'eel', '#3d5cc9', '#8df0ff'],
    ['clockcrab', 'Clockwork Crab', 'rare', 12, 32, 'crab', '#a1813e', '#e9d28d'],
    ['copperpike', 'Copper Pike', 'rare', 45, 118, 'long', '#a65a35', '#f0b088', 'day'],
    ['velvetray', 'Velvet Ray', 'rare', 40, 120, 'ray', '#5b2e6e', '#c08bd8', 'night'],
    ['cometkoi', 'Comet Koi', 'epic', 35, 90, 'fish', '#f4f1ea', '#ff5a36'],
    ['prismbetta', 'Prism Betta', 'epic', 8, 18, 'tall', '#7b4dff', '#3ff2c4'],
    ['lamplighter', 'Abyss Lamplighter', 'epic', 30, 95, 'round', '#22243d', '#ffd84d', 'night'],
    ['harborking', 'Old Harbor King', 'legendary', 120, 260, 'tall', '#2f5d50', '#f2c14e'],
    ['leviathan', 'Little Leviathan', 'legendary', 180, 420, 'eel', '#7a1f3d', '#ff9f6b']
].map(([id, name, rarity, min, max, shape, color, accent, when = null]) => ({ id, name, rarity, min, max, shape, color, accent, when }));
const FISH_BY_ID = new Map(FISH.map(fish => [fish.id, fish]));

const PET_KINDS = ['blip', 'ember', 'sprout', 'wisp', 'owlet', 'bitsy'];
const PET_TINTS = ['coral', 'amber', 'mint', 'sky', 'violet', 'slate'];
// Hats unlock as the pet levels up.
const PET_HATS = { none: 1, bow: 3, beanie: 6, headphones: 10, crown: 15, halo: 20 };
const PET_MAX_LEVEL = 30;
const PET_HUNGER_MS = 48 * 3600000;
const PET_SWAP_COST = 250;

function dockOf(account, now = Date.now()) {
    if (!plainObject(account.dock)) account.dock = {};
    const dock = account.dock;
    if (!plainObject(dock.bag)) dock.bag = {};
    if (!plainObject(dock.log)) dock.log = {};
    const max = baitMax(dock);
    if (!Number.isFinite(dock.bait)) { dock.bait = max; dock.baitAt = now; }
    if (dock.bait >= max) dock.baitAt = now;
    else {
        const earned = Math.floor((now - dock.baitAt) / BAIT_MS);
        if (earned > 0) {
            dock.bait = Math.min(max, dock.bait + earned);
            dock.baitAt = dock.bait >= max ? now : dock.baitAt + earned * BAIT_MS;
        }
    }
    return dock;
}
const petLevel = pet => Math.min(PET_MAX_LEVEL, 1 + Math.floor(Math.sqrt((pet.xp || 0) / 12)));
const levelXp = level => 12 * (level - 1) ** 2;
// A well-raised pet carries a little extra bait.
function baitMax(dock) {
    return BAIT_MAX + (dock.pet ? Math.min(5, Math.floor(petLevel(dock.pet) / 5)) : 0);
}
function fullness(pet, now) {
    return Math.max(0, Math.min(100, pet.full - (now - pet.fedAt) / PET_HUNGER_MS * 100));
}
function petView(pet, now) {
    if (!pet) return null;
    const level = petLevel(pet), full = fullness(pet, now);
    return {
        kind: pet.kind, name: pet.name, tint: pet.tint, hat: pet.hat || 'none', level,
        size: level >= 15 ? 3 : level >= 5 ? 2 : 1,
        mood: full > 55 ? 'happy' : full > 15 ? 'okay' : 'sleepy',
        pats: pet.pats || 0, since: pet.since
    };
}
function dockView(state, account, now) {
    const dock = dockOf(account, now);
    const records = state.extras.plus.dockRecords || {};
    const max = baitMax(dock);
    const pet = petView(dock.pet, now);
    if (pet) {
        const xp = dock.pet.xp || 0;
        Object.assign(pet, {
            full: Math.round(fullness(dock.pet, now)),
            progress: pet.level >= PET_MAX_LEVEL ? 1 : (xp - levelXp(pet.level)) / (levelXp(pet.level + 1) - levelXp(pet.level)),
            maxLevel: PET_MAX_LEVEL,
            hats: Object.entries(PET_HATS).map(([id, at]) => ({ id, level: at, open: pet.level >= at })),
            show: dock.pet.show !== false,
            patAt: (dock.pet.selfPat || 0) + 3600000
        });
    }
    return {
        bait: { left: dock.bait, max, nextAt: dock.bait >= max ? null : dock.baitAt + BAIT_MS },
        fish: FISH.map(fish => {
            const seen = dock.log[fish.id];
            const record = records[fish.id];
            // Unknown fish stay a mystery until you catch one.
            const base = seen ? { ...fish, value: RARITIES[fish.rarity].value, food: RARITIES[fish.rarity].food } : { id: fish.id, rarity: fish.rarity, shape: fish.shape, when: fish.when };
            return {
                ...base,
                caught: seen?.n || 0, best: seen?.best || 0, held: dock.bag[fish.id] || 0,
                record: record && state.accounts.has(record.uid) ? { username: state.accounts.get(record.uid).username, cm: record.cm } : null
            };
        }),
        eddies: cyber.eddies(account),
        pet,
        kinds: PET_KINDS,
        tints: PET_TINTS,
        swapCost: PET_SWAP_COST
    };
}
function rollFish(hour) {
    const night = hour >= 19 || hour < 6;
    const open = FISH.filter(fish => !fish.when || fish.when === (night ? 'night' : 'day'));
    let roll = chance() * 100;
    for (const [rarity, { odds }] of Object.entries(RARITIES)) {
        roll -= odds;
        if (roll < 0) return pick(open.filter(fish => fish.rarity === rarity));
    }
    return pick(open.filter(fish => fish.rarity === 'common'));
}
function rollSize(fish) {
    // Middling sizes are common, giants are not.
    const spread = (chance() + chance() + chance()) / 3;
    return Math.round((fish.min + (fish.max - fish.min) * spread) * 10) / 10;
}

// The dev power's catch: legendary, starting with ones you haven't caught, and a big one.
function luckyFish(dock) {
    const best = FISH.filter(fish => fish.rarity === 'legendary');
    const fish = pick(best.filter(item => !dock.log[item.id]?.n).concat(best).slice(0, best.length));
    return { fish, cm: Math.round((fish.max - (fish.max - fish.min) * 0.15 * chance()) * 10) / 10 };
}

async function dockRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const now = Date.now();
    const uid = userId(account);
    if (request.method === 'GET' && !match[1]) {
        d.sendJson(response, 200, dockView(state, account, now));
        return;
    }
    if (request.method !== 'POST' || !match[1]) return false;
    const body = await d.readJson(request);
    const dock = dockOf(account, now);
    const casts = memory(state).casts;
    const lucky = powers.on(account, 'fishing');
    const done = async (extra = {}) => {
        await d.saveAccountsNow([uid]);
        d.sendJson(response, 200, { ...dockView(state, account, now), ...extra });
    };
    if (match[1] === 'cast') {
        const open = casts.get(uid);
        if (open && now < open.until) throw httpError(409, 'Your line is already in the water.');
        if (!lucky) {
            if (dock.bait < 1) throw httpError(429, 'You’re out of bait. You get one back every few minutes.');
            dock.bait -= 1;
        }
        const hour = Number.isInteger(body.hour) && body.hour >= 0 && body.hour < 24 ? body.hour : new Date(now).getUTCHours();
        const wait = lucky ? 500 : 1800 + crypto.randomInt(4200);
        const cast = { id: crypto.randomBytes(6).toString('hex'), biteAt: now + wait, until: now + wait + BITE_WINDOW + REEL_GRACE, hour };
        casts.set(uid, cast);
        await d.saveAccountsNow([uid]);
        d.sendJson(response, 200, { cast: { id: cast.id, wait, window: BITE_WINDOW }, bait: dockView(state, account, now).bait });
        return;
    }
    if (match[1] === 'reel') {
        const cast = casts.get(uid);
        if (!cast || cast.id !== body.id) throw httpError(409, 'Your line isn’t in the water.');
        casts.delete(uid);
        if (!lucky && now < cast.biteAt - 60) { d.sendJson(response, 200, { missed: 'early' }); return; }
        if (!lucky && now > cast.until) { d.sendJson(response, 200, { missed: 'late' }); return; }
        const { fish, cm } = lucky ? luckyFish(dock) : (rolled => ({ fish: rolled, cm: rollSize(rolled) }))(rollFish(cast.hour));
        const entry = dock.log[fish.id] ||= { n: 0, best: 0 };
        const fresh = entry.n === 0;
        const best = cm > entry.best;
        entry.n += 1;
        if (best) entry.best = cm;
        dock.bag[fish.id] = (dock.bag[fish.id] || 0) + 1;
        const records = plainObject(state.extras.plus.dockRecords) ? state.extras.plus.dockRecords : state.extras.plus.dockRecords = {};
        const record = !records[fish.id] || cm > records[fish.id].cm;
        // A ghosted member's catch shouldn't show up on the shared board.
        if (record && !d.accountIsGhosted?.(account)) { records[fish.id] = { uid, cm, at: now }; state.extrasDirty = true; }
        let xp = 0;
        if (fresh) { xp = NEW_FISH_XP; if (!d.hasUnlimitedXp?.(account)) features.addXp(account, xp, now); }
        await done({ caught: { ...fish, cm, fresh, best: best && !fresh, record, xp, value: RARITIES[fish.rarity].value } });
        return;
    }
    if (match[1] === 'sell') {
        let total = 0, count = 0;
        const ids = body.id === 'all' ? Object.keys(dock.bag) : [String(body.id || '')];
        for (const id of ids) {
            const fish = FISH_BY_ID.get(id);
            const held = dock.bag[id] || 0;
            if (!fish || held < 1) continue;
            const selling = body.id === 'all' || body.count === 'all' ? held : 1;
            total += selling * RARITIES[fish.rarity].value;
            count += selling;
            if (held - selling) dock.bag[id] = held - selling;
            else delete dock.bag[id];
        }
        if (!count) throw httpError(400, 'There’s nothing to sell.');
        cyber.grantEddies(account, total);
        await done({ sold: { count, total } });
        return;
    }
    // Everything else is about the pet.
    if (match[1] === 'adopt') {
        if (dock.pet) throw httpError(409, 'You already have a pet.');
        const name = cleanText(body.name, 20);
        if (name.length < 2) throw httpError(400, 'Give it a name with at least 2 letters.');
        checkWords(state, name);
        if (!PET_KINDS.includes(body.kind)) throw httpError(400, 'Pick a pet.');
        dock.pet = { kind: body.kind, name, tint: PET_TINTS.includes(body.tint) ? body.tint : PET_TINTS[0], hat: 'none', xp: 0, full: 60, fedAt: now, pats: 0, since: now };
        await done({ adopted: true });
        return;
    }
    const pet = dock.pet;
    if (!pet) throw httpError(409, 'Adopt a pet first.');
    const before = petLevel(pet);
    if (match[1] === 'feed') {
        const fish = FISH_BY_ID.get(String(body.id || ''));
        if (!fish || !dock.bag[fish.id]) throw httpError(400, 'You don’t have that fish.');
        const full = fullness(pet, now);
        if (full > 92) throw httpError(409, `${pet.name} is stuffed. Try again later.`);
        dock.bag[fish.id] -= 1;
        if (!dock.bag[fish.id]) delete dock.bag[fish.id];
        pet.full = Math.min(100, full + RARITIES[fish.rarity].food);
        pet.fedAt = now;
        pet.xp = (pet.xp || 0) + RARITIES[fish.rarity].xp;
    } else if (match[1] === 'pat') {
        if (now - (pet.selfPat || 0) < 3600000) { await done({ patted: false }); return; }
        pet.selfPat = now;
        pet.xp = (pet.xp || 0) + 2;
        await done({ patted: true, levelUp: petLevel(pet) > before });
        return;
    } else if (match[1] === 'style') {
        if (body.name !== undefined) {
            const name = cleanText(body.name, 20);
            if (name.length < 2) throw httpError(400, 'Give it a name with at least 2 letters.');
            checkWords(state, name);
            pet.name = name;
        }
        if (body.tint !== undefined) {
            if (!PET_TINTS.includes(body.tint)) throw httpError(400, 'That color isn’t available.');
            pet.tint = body.tint;
        }
        if (body.hat !== undefined) {
            if (!Object.hasOwn(PET_HATS, body.hat)) throw httpError(400, 'That hat isn’t available.');
            if (before < PET_HATS[body.hat]) throw httpError(403, `${pet.name} can wear that from level ${PET_HATS[body.hat]}.`);
            pet.hat = body.hat;
        }
        if (typeof body.show === 'boolean') pet.show = body.show;
    } else if (match[1] === 'swap') {
        if (!PET_KINDS.includes(body.kind) || body.kind === pet.kind) throw httpError(400, 'Pick a different pet.');
        if (!cyber.chargeEddies(account, PET_SWAP_COST)) throw httpError(400, `That costs €$${PET_SWAP_COST}.`);
        pet.kind = body.kind;
    } else return false;
    await done({ levelUp: petLevel(pet) > before });
}

// Anyone's pet, for their profile. Patting is once per person per day.
async function petRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const now = Date.now();
    const uid = userId(account);
    if (request.method === 'GET' && !match[1]) {
        const target = String(new URL(request.url || '/', 'http://localhost').searchParams.get('user') || '').toLowerCase();
        const owner = state.accounts.get(target);
        const pet = owner && plainObject(owner.dock) ? petView(owner.dock.pet, now) : null;
        d.sendJson(response, 200, { pet, patted: Boolean(pet && account.pats?.day === dayKey(now) && account.pats.who.includes(target)) });
        return;
    }
    if (request.method !== 'POST' || match[1] !== 'pat') return false;
    const body = await d.readJson(request);
    const target = String(body.username || '').toLowerCase();
    const owner = state.accounts.get(target);
    if (!owner?.dock?.pet) throw httpError(404, 'They don’t have a pet yet.');
    if (target === uid) throw httpError(400, 'Pat your own pet at the dock.');
    if (!plainObject(account.pats) || account.pats.day !== dayKey(now)) account.pats = { day: dayKey(now), who: [] };
    if (account.pats.who.includes(target)) throw httpError(409, `You already patted ${owner.dock.pet.name} today.`);
    account.pats.who.push(target);
    const quiet = owner.blockedUsers?.includes(uid) || d.accountIsGhosted?.(account);
    if (!quiet) {
        owner.dock.pet.pats = (owner.dock.pet.pats || 0) + 1;
        owner.dock.pet.xp = (owner.dock.pet.xp || 0) + 2;
        plus.liveSend(state, [target], 'pet', { by: account.username, name: owner.dock.pet.name });
    }
    await d.saveAccountsNow(quiet ? [uid] : [uid, target]);
    d.sendJson(response, 200, { pet: petView(owner.dock.pet, now), patted: true });
}

// ============================================================================
// Sketchy: one person draws, everyone else guesses
// ============================================================================
const ROOM_MAX = 12;
const PLAYERS_MAX = 10;
const PICK_MS = 15000;
const DRAW_MS = 80000;
const REVEAL_MS = 6000;
const AWAY_MS = 60000;
const POINTS_MAX = 40000;
const SKETCH_W = 800;
const SKETCH_H = 500;
const SKETCH_COLORS = 16;
const REWARDED_GAMES = 5;
const DRAWABLE = ('airplane alien anchor angel ant apple arm arrow astronaut axe backpack balloon banana barn basket bat bathtub beach bear bed bee '
    + 'bell bicycle bird birthday boat bomb book boot bottle bow brain bread bridge broom bucket bus butterfly cactus cake camera campfire candle car carrot '
    + 'castle cat chain chair cheese cherry chicken clock cloud clown coffee comet compass computer cookie corn couch cow crab crown cup curtain desk diamond '
    + 'dice dinosaur doctor dog dolphin donut door dragon dress drum duck eagle ear earth egg elephant envelope eye fan farm feather fence finger fire fish flag '
    + 'flashlight flower fly foot fork fountain fox frog garden ghost giraffe glasses glove goat grapes guitar hammer hamburger hand hat headphones heart helicopter '
    + 'honey horse hospital house igloo island jail jellyfish juggle jungle kangaroo key king kite knife ladder lamp laptop leaf lemon lighthouse lightning lion '
    + 'lipstick lobster lock magnet mailbox map mask maze mermaid microphone milk mirror monkey monster moon mosquito mountain mouse mushroom nest net ninja nose '
    + 'octopus onion orange owl paint palace panda parachute parrot peanut pear pencil penguin piano picnic pig pillow pineapple pirate pizza planet plant popcorn '
    + 'potato present pumpkin puzzle queen rabbit radio rain rainbow ring river robot rocket roof rope rose ruler sailboat salad sandwich saw scarf school scissors '
    + 'shark sheep shell ship shoe shower skateboard skeleton skull sled snail snake snowflake snowman soap sock spaceship spider spoon squirrel stairs star statue '
    + 'strawberry submarine suitcase sun surfboard swing sword table tail taxi teapot telescope tent throne tiger toast toilet tooth tornado towel tractor train '
    + 'treasure tree triangle truck trumpet turtle umbrella unicorn vampire violin volcano waffle wallet waterfall watermelon whale wheel whistle windmill window '
    + 'witch wizard wolf worm yacht yoyo zebra zipper zombie').split(' ');

const norm = text => String(text).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
// One letter off (wrong, missing, extra or swapped).
function almost(guess, word) {
    if (guess === word || Math.abs(guess.length - word.length) > 1 || word.length < 4) return false;
    let i = 0;
    while (i < guess.length && guess[i] === word[i]) i++;
    const a = guess.slice(i), b = word.slice(i);
    return a.slice(1) === b.slice(1) || a.slice(1) === b || a === b.slice(1) || (a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2));
}
function roomOf(state, uid) {
    for (const room of memory(state).rooms.values()) if (room.players.has(uid)) return room;
    return null;
}
const nameIn = (state, uid) => state.accounts.get(uid)?.username || uid;
function here(state, room, uid) {
    return Boolean(state.live.clients.get(uid)?.size) || Date.now() - room.players.get(uid).seen < AWAY_MS;
}
function mask(room) {
    return [...room.word].map((letter, i) => room.shown.has(i) ? letter : '_').join('');
}
function roomView(state, room, uid) {
    const drawer = room.drawer === uid;
    const knows = drawer || room.players.get(uid)?.got || room.phase === 'reveal';
    return {
        id: room.id,
        phase: room.phase,
        host: nameIn(state, room.host),
        isHost: room.host === uid,
        rounds: room.rounds,
        turn: room.turn,
        turns: room.order.length * room.rounds,
        drawer: room.drawer ? nameIn(state, room.drawer) : null,
        drawing: drawer,
        endsIn: room.endsAt ? Math.max(0, room.endsAt - Date.now()) : null,
        choices: drawer && room.phase === 'pick' ? room.choices : null,
        word: room.word ? (knows ? room.word : mask(room)) : null,
        ...(room.word && !knows && powers.on(state.accounts.get(uid), 'sketch') ? { peek: room.word } : {}),
        knows,
        players: [...room.players].map(([id, player]) => ({ username: nameIn(state, id), score: player.score, gained: player.gained, got: Boolean(player.got), you: id === uid }))
            .sort((a, b) => b.score - a.score),
        winners: room.winners || null
    };
}
function toRoom(state, room, make, except = null) {
    for (const uid of room.players.keys()) {
        if (uid === except) continue;
        const data = make(uid);
        if (data) plus.liveSend(state, [uid], 'sketch', data);
    }
}
const sendRoom = (state, room) => toRoom(state, room, uid => ({ type: 'room', room: roomView(state, room, uid) }));
function sendLine(state, room, line, sees = () => true) {
    const from = line.uid;
    const data = { type: 'line', line: { by: from ? nameIn(state, from) : null, text: line.text, kind: line.kind } };
    toRoom(state, room, uid => sees(uid) && !(from && state.accounts.get(uid)?.blockedUsers?.includes(from)) ? data : null);
}
function openRooms(state, uid) {
    return [...memory(state).rooms.values()]
        .filter(room => (!room.ghost || room.host === uid) && !state.accounts.get(room.host)?.blockedUsers?.includes(uid))
        .map(room => ({ id: room.id, host: nameIn(state, room.host), players: room.players.size, max: PLAYERS_MAX, phase: room.phase }));
}
function announceRooms(state) {
    plus.liveSend(state, null, 'sketchRooms', { open: [...memory(state).rooms.values()].filter(room => !room.ghost).length });
}
function setPhase(state, room, d, phase, ms, next) {
    room.phase = phase;
    room.endsAt = ms ? Date.now() + ms : null;
    clearTimeout(room.timer);
    room.timers?.forEach(clearTimeout);
    room.timers = [];
    room.timer = ms ? setTimeout(() => {
        try { next(); } catch (error) { console.error(`Sketchy turn failed: ${error.stack || error.message}`); }
    }, ms) : null;
    room.timer?.unref?.();
}
function dropRoom(state, room) {
    clearTimeout(room.timer);
    room.timers?.forEach(clearTimeout);
    memory(state).rooms.delete(room.id);
    announceRooms(state);
}
function leaveRoom(state, d, room, uid) {
    const wasDrawing = room.drawer === uid && (room.phase === 'pick' || room.phase === 'draw');
    room.players.delete(uid);
    if (!room.players.size) { dropRoom(state, room); return; }
    if (room.host === uid) room.host = room.players.keys().next().value;
    sendLine(state, room, { kind: 'note', text: `${nameIn(state, uid)} left` });
    const playing = room.phase !== 'lobby' && room.phase !== 'over';
    if (playing && room.players.size < 2) { endGame(state, d, room); return; }
    if (wasDrawing) { if (room.phase === 'draw') reveal(state, d, room, 'The artist left.'); else nextTurn(state, d, room); return; }
    if (room.phase === 'draw' && everyoneGot(room)) { reveal(state, d, room); return; }
    sendRoom(state, room);
}
const everyoneGot = room => [...room.players].every(([uid, player]) => uid === room.drawer || player.got);

function startGame(state, d, room) {
    room.order = [...room.players.keys()].sort(() => chance() - 0.5);
    room.turn = 0;
    room.used = new Set();
    room.winners = null;
    room.word = null;
    room.drawer = null;
    for (const player of room.players.values()) Object.assign(player, { score: 0, gained: 0, got: false });
    nextTurn(state, d, room);
}
function nextTurn(state, d, room) {
    // People who joined late draw at the end of the round they joined in.
    for (const uid of room.players.keys()) if (!room.order.includes(uid)) room.order.push(uid);
    for (const uid of [...room.players.keys()]) if (!here(state, room, uid)) room.players.delete(uid);
    if (!room.players.size) { dropRoom(state, room); return; }
    if (!room.players.has(room.host)) room.host = room.players.keys().next().value;
    if (room.players.size < 2) { endGame(state, d, room); return; }
    let drawer = null;
    while (room.turn < room.order.length * room.rounds) {
        const next = room.order[room.turn % room.order.length];
        room.turn += 1;
        if (room.players.has(next)) { drawer = next; break; }
    }
    if (!drawer) { endGame(state, d, room); return; }
    room.drawer = drawer;
    room.word = null;
    room.shown = new Set();
    room.strokes = [];
    room.points = 0;
    for (const player of room.players.values()) Object.assign(player, { gained: 0, got: false });
    const fresh = DRAWABLE.filter(word => !room.used.has(word));
    room.choices = [];
    while (room.choices.length < 3) { const word = pick(fresh); if (!room.choices.includes(word)) room.choices.push(word); }
    setPhase(state, room, d, 'pick', PICK_MS, () => beginDrawing(state, d, room, room.choices[0]));
    sendRoom(state, room);
}
function beginDrawing(state, d, room, word) {
    room.word = word;
    room.used.add(word);
    room.choices = [];
    setPhase(state, room, d, 'draw', DRAW_MS, () => reveal(state, d, room, 'Time’s up.'));
    // A letter at half time, and another near the end for longer words.
    const spots = [...word].map((_, i) => i).sort(() => chance() - 0.5);
    [0.5, 0.78].slice(0, word.length > 4 ? 2 : 1).forEach((part, i) => {
        const timer = setTimeout(() => { room.shown.add(spots[i]); sendRoom(state, room); }, DRAW_MS * part);
        timer.unref?.();
        room.timers.push(timer);
    });
    sendRoom(state, room);
}
function reveal(state, d, room, why = 'Everyone got it!') {
    const drawer = room.players.get(room.drawer);
    const got = [...room.players.values()].filter(player => player.got).length;
    if (drawer && got) {
        drawer.gained = Math.min(90, 25 * got);
        drawer.score += drawer.gained;
    }
    setPhase(state, room, d, 'reveal', REVEAL_MS, () => nextTurn(state, d, room));
    sendLine(state, room, { kind: 'note', text: `${why} The word was ${room.word}.` });
    sendRoom(state, room);
}
function endGame(state, d, room) {
    setPhase(state, room, d, 'over', 0);
    room.drawer = null;
    const ranked = [...room.players].sort((a, b) => b[1].score - a[1].score);
    const top = ranked[0]?.[1].score || 0;
    const day = dayKey(Date.now());
    const touched = [];
    room.winners = top ? ranked.filter(([, player]) => player.score === top).map(([uid]) => nameIn(state, uid)) : [];
    if (ranked.length >= 2) {
        for (const [uid, player] of ranked) {
            const account = state.accounts.get(uid);
            if (!account || !player.score) continue;
            if (!plainObject(account.sketch) || account.sketch.day !== day) account.sketch = { day, paid: 0, wins: account.sketch?.wins || 0, games: account.sketch?.games || 0 };
            account.sketch.games += 1;
            if (player.score === top) account.sketch.wins += 1;
            touched.push(uid);
            if (account.sketch.paid >= REWARDED_GAMES) continue;
            account.sketch.paid += 1;
            const xp = player.score === top ? 40 : 15;
            if (!d.hasUnlimitedXp?.(account)) features.addXp(account, xp);
            plus.liveSend(state, [uid], 'sketch', { type: 'xp', xp });
        }
    }
    if (touched.length) d.saveAccountsNow(touched).catch(error => console.error(`Could not save Sketchy results: ${error.message}`));
    sendRoom(state, room);
}

function readStroke(room, body) {
    if (body.op === 'clear') { room.strokes = []; room.points = 0; return { op: 'clear' }; }
    if (body.op === 'undo') {
        const last = room.strokes.at(-1)?.s;
        room.strokes = room.strokes.filter(stroke => stroke.s !== last);
        return { op: 'undo', s: last };
    }
    const s = Number(body.s), color = Number(body.color), size = Number(body.size);
    if (!Number.isSafeInteger(s) || !Number.isInteger(color) || color < 0 || color >= SKETCH_COLORS || !Number.isInteger(size) || size < 1 || size > 60) return null;
    const pts = (Array.isArray(body.pts) ? body.pts.slice(0, 600) : []).map(value => Math.round(Number(value)));
    if (pts.length < 2 || pts.length % 2 || pts.some((value, i) => !Number.isFinite(value) || value < 0 || value > (i % 2 ? SKETCH_H : SKETCH_W))) return null;
    if (room.points + pts.length > POINTS_MAX) return null;
    room.points += pts.length;
    const stroke = { s, color, size, pts };
    room.strokes.push(stroke);
    return stroke;
}

async function sketchRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    const mem = memory(state);
    let room = roomOf(state, uid);
    if (room) room.players.get(uid).seen = Date.now();
    const reply = (extra = {}) => {
        room = roomOf(state, uid);
        d.sendJson(response, 200, { rooms: room ? [] : openRooms(state, uid), room: room ? roomView(state, room, uid) : null, wins: account.sketch?.wins || 0, ...extra });
    };
    if (request.method === 'GET' && !match[1]) {
        reply({ strokes: room && (room.phase === 'draw' || room.phase === 'reveal') ? room.strokes : [] });
        return;
    }
    if (request.method !== 'POST' || !match[1]) return false;
    const body = await d.readJson(request);
    const action = match[1];
    if (action === 'create' || action === 'join') {
        const blocked = d.postBlockReason(state, account, 'general');
        if (blocked) throw httpError(403, blocked);
        const ghost = Boolean(d.accountIsGhosted?.(account));
        const player = () => ({ score: 0, gained: 0, got: false, seen: Date.now(), said: [] });
        if (action === 'create') {
            if (room) throw httpError(409, 'You’re already in a room.');
            if (mem.rooms.size >= ROOM_MAX) throw httpError(409, 'Every room is taken. Join one or try again in a bit.');
            const rounds = [1, 2, 3].includes(body.rounds) ? body.rounds : 2;
            room = { id: crypto.randomBytes(6).toString('hex'), host: uid, ghost, rounds, players: new Map([[uid, player()]]), phase: 'lobby', order: [], turn: 0, strokes: [], points: 0, choices: [], shown: new Set(), word: null, drawer: null, endsAt: null, timer: null, timers: [], used: new Set() };
            mem.rooms.set(room.id, room);
            announceRooms(state);
        } else {
            const target = mem.rooms.get(String(body.room || ''));
            if (!target || state.accounts.get(target.host)?.blockedUsers?.includes(uid)) throw httpError(404, 'That room closed.');
            if (room && room !== target) leaveRoom(state, d, room, uid);
            if (!target.players.has(uid)) {
                if (target.players.size >= PLAYERS_MAX || ghost !== Boolean(target.ghost)) throw httpError(409, 'That room is full.');
                target.players.set(uid, player());
                sendLine(state, target, { kind: 'note', text: `${account.username} joined` });
                sendRoom(state, target);
            }
        }
        const joined = roomOf(state, uid);
        reply({ strokes: joined.phase === 'draw' ? joined.strokes : [] });
        return;
    }
    if (action === 'close') {
        // Staff can shut a room down.
        const target = mem.rooms.get(String(body.room || '')) || room;
        if (!target) throw httpError(404, 'That room closed.');
        if (!d.isStaff?.(account.role) && target.host !== uid) throw httpError(403, 'Only the host or staff can close a room.');
        toRoom(state, target, () => ({ type: 'closed' }));
        if (target.host !== uid) plus.recordAudit(state, { actor: account.username, action: 'Sketchy room closed', target: nameIn(state, target.host), details: '' });
        target.players.clear();
        dropRoom(state, target);
        reply();
        return;
    }
    if (!room) throw httpError(409, 'Join a room first.');
    if (action === 'leave') {
        leaveRoom(state, d, room, uid);
        reply();
        return;
    }
    if (action === 'kick') {
        const target = String(body.username || '').toLowerCase();
        if (room.host !== uid && !d.isStaff?.(account.role)) throw httpError(403, 'Only the host can remove people.');
        if (target === uid || !room.players.has(target)) throw httpError(404, 'They’re not in this room.');
        plus.liveSend(state, [target], 'sketch', { type: 'closed', kicked: true });
        leaveRoom(state, d, room, target);
        reply();
        return;
    }
    if (action === 'start') {
        if (room.host !== uid) throw httpError(403, 'The host starts the game.');
        if (room.phase !== 'lobby' && room.phase !== 'over') throw httpError(409, 'The game already started.');
        if (room.players.size < 2) throw httpError(409, 'You need at least one more person.');
        startGame(state, d, room);
        reply();
        return;
    }
    if (action === 'pick') {
        if (room.phase !== 'pick' || room.drawer !== uid) throw httpError(409, 'It’s not your turn to pick.');
        if (!room.choices.includes(body.word)) throw httpError(400, 'Pick one of your three words.');
        beginDrawing(state, d, room, body.word);
        reply();
        return;
    }
    if (action === 'draw') {
        if (room.phase !== 'draw' || room.drawer !== uid) throw httpError(409, 'It’s not your turn to draw.');
        const blocked = d.postBlockReason(state, account, 'general');
        if (blocked) throw httpError(403, blocked);
        const stroke = readStroke(room, body);
        if (!stroke) throw httpError(400, 'That line couldn’t be drawn.');
        toRoom(state, room, () => ({ type: 'stroke', stroke }), uid);
        d.sendJson(response, 200, { ok: true });
        return;
    }
    if (action === 'guess') {
        const text = cleanText(body.text, 80);
        if (!text) throw httpError(400, 'Type a guess.');
        const me = room.players.get(uid);
        const now = Date.now();
        me.said = me.said.filter(at => now - at < 5000);
        if (me.said.length >= 8) throw httpError(429, 'Slow down a little.');
        me.said.push(now);
        const word = room.word && norm(room.word);
        const guessing = room.phase === 'draw' && room.drawer !== uid && !me.got;
        if (guessing && norm(text) === word) {
            const left = Math.max(0, room.endsAt - now) / DRAW_MS;
            me.got = true;
            me.gained = 40 + Math.round(60 * left);
            me.score += me.gained;
            sendLine(state, room, { kind: 'got', text: `${account.username} got it` });
            if (everyoneGot(room)) reveal(state, d, room);
            else sendRoom(state, room);
            d.sendJson(response, 200, { got: true, gained: me.gained });
            return;
        }
        const blocked = d.postBlockReason(state, account, 'general');
        if (blocked) throw httpError(403, blocked);
        checkWords(state, text);
        if (guessing && almost(norm(text), word)) { d.sendJson(response, 200, { close: true }); return; }
        const inTheKnow = room.phase === 'draw' && !guessing;
        // The artist or someone who already got it can't give the word away.
        if (inTheKnow && (norm(text).includes(word) || almost(norm(text), word))) throw httpError(400, 'No spoilers! Others are still guessing.');
        if (room.ghost && room.players.size > 1) { d.sendJson(response, 200, { ok: true }); return; }
        sendLine(state, room, { kind: inTheKnow ? 'inside' : 'say', uid, text }, viewer => !inTheKnow || viewer === room.drawer || room.players.get(viewer)?.got);
        d.sendJson(response, 200, { ok: true });
        return;
    }
    return false;
}

// Rooms nobody is in anymore get cleaned up.
function sketchTick(state) {
    for (const room of [...memory(state).rooms.values()]) {
        if (room.phase !== 'lobby' && room.phase !== 'over') continue;
        for (const uid of [...room.players.keys()]) if (!here(state, room, uid)) room.players.delete(uid);
        if (!room.players.size) dropRoom(state, room);
        else if (!room.players.has(room.host)) { room.host = room.players.keys().next().value; sendRoom(state, room); }
    }
}

// ============================================================================
// HTTP + scheduler
// ============================================================================
async function overviewRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const uid = userId(account);
    const dock = plainObject(account.dock) ? account.dock : null;
    d.sendJson(response, 200, {
        tables: tables.summary(state, uid),
        sketchRooms: openRooms(state, uid).length,
        pet: dock?.pet ? { ...petView(dock.pet, Date.now()), show: dock.pet.show !== false } : null
    });
}

const ROUTES = [
    [/^\/api\/play$/, overviewRoute],
    [/^\/api\/play\/dock(?:\/(cast|reel|sell|adopt|feed|pat|style|swap))?$/, dockRoute],
    [/^\/api\/play\/pet(?:\/(pat))?$/, petRoute],
    [/^\/api\/play\/sketch(?:\/(create|join|leave|close|kick|start|pick|draw|guess))?$/, sketchRoute],
    ...tables.ROUTES
];

async function handle(ctx) {
    const { pathname, response, account, deps: d } = ctx;
    if (pathname !== '/api/play' && !pathname.startsWith('/api/play/')) return false;
    if (!account) { d.sendJson(response, 401, { error: 'Please sign in first.' }); return true; }
    for (const [pattern, route] of ROUTES) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
            d.sendJson(response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            d.sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    d.sendJson(response, 404, { error: 'Not found.' });
    return true;
}

async function tick(state, d, now = Date.now()) {
    for (const step of [() => tables.tick(state, d, now), () => sketchTick(state)]) {
        try {
            await step();
        } catch (error) {
            console.error(`Playroom tick failed: ${error.message}`);
        }
    }
}

module.exports = {
    handle, tick, FISH, RARITIES, PET_KINDS, PET_HATS, BAIT_MAX, BAIT_MS, PET_SWAP_COST, dockOf, petLevel, rollFish, rollSize,
    almost, roomOf, DRAWABLE, DRAW_MS, PLAYERS_MAX
};
