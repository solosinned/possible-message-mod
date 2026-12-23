'use strict';

// ---- Hollow Night: a murder-mystery social deduction game -----------------------------------
// Players get secret roles. The Townsfolk try to find and vote out the Hollow, a hidden band of
// killers who strike every night. Wanderers each chase their own goal. Each round has a night
// (everyone with an ability secretly picks a target) and a day (everyone talks and votes).
// The server keeps every secret: players only ever receive the view their role is allowed to see.

const crypto = require('node:crypto');
const powers = require('./orbit-powers.js');

const MIN_PLAYERS = 5;
const MAX_PLAYERS = 15;
const NIGHT_MS = 40 * 1000;
const DAY_MS = 90 * 1000;
const DAWN_MS = 6 * 1000;
const LOBBY_MS = 10 * 60 * 1000;
const MAX_DAYS = 12;
const MAX_LOG = 400;
const CHAT_GAP_MS = 700;
const WIN_XP = 150;
const PLAY_XP = 25;
const DIARY_MAX = 600;
const SPEEDS = { fast: 0.6, normal: 1, slow: 1.5 };
// A finished game stays up for a while so people can read the replay, then clears itself.
const OVER_MS = 3 * 60 * 1000;

const FACTIONS = {
    town: { name: 'Townsfolk', color: '#46a758', goal: 'Find and vote out every member of the Hollow and the Stranger.' },
    hollow: { name: 'The Hollow', color: '#e5484d', goal: 'Kill or outnumber everyone who stands against the Hollow.' },
    wanderer: { name: 'Wanderers', color: '#8e8c99', goal: 'Each Wanderer has a goal of their own.' }
};

// target: 'other' (anyone alive but you), 'any' (anyone alive), 'dead' (a dead player), null (no night target).
const ROLES = {
    // Townsfolk
    constable: { name: 'Constable', icon: '🔦', faction: 'town', target: 'other', ability: 'Each night, question one person. You learn whether they seem suspicious or clear.' },
    archivist: { name: 'Archivist', icon: '📜', faction: 'town', target: 'other', ability: 'Each night, read one person’s diary. You learn who they visited that night.' },
    nightwatch: { name: 'Night Watch', icon: '🏮', faction: 'town', target: 'other', ability: 'Each night, keep watch over one house. You learn everyone who visited it.' },
    physician: { name: 'Physician', icon: '🩺', faction: 'town', target: 'any', ability: 'Each night, tend to one person. If they’re attacked, you save them. You can treat yourself only once.' },
    sentinel: { name: 'Sentinel', icon: '🛡️', faction: 'town', target: 'other', ability: 'Each night, guard one person. If they’re attacked, you fight the attacker off: you both die, and the person lives.' },
    locksmith: { name: 'Locksmith', icon: '🔐', faction: 'town', target: 'other', ability: 'Each night, lock one person’s door. They can’t use their ability, and nobody can get in to visit or attack them.' },
    hunter: { name: 'Hunter', icon: '🏹', faction: 'town', target: 'other', uses: 2, ability: 'You have 2 arrows. At night, shoot someone you think is guilty. Shoot a Townsfolk by mistake and you put your bow away for good.' },
    spiritualist: { name: 'Spiritualist', icon: '🕯️', faction: 'town', target: null, ability: 'At night you can hear the dead and talk with them. They might know more than they did alive.' },
    gossip: { name: 'Gossip', icon: '🗣️', faction: 'town', target: 'other', ability: 'Each night, pick a person. You learn how many members of the Hollow sit among them and their two neighbours.' },
    bellringer: { name: 'Bellringer', icon: '🔔', faction: 'town', target: null, uses: 1, ability: 'Once per game, during the day, ring the bell. That night every door in town stays shut: no one can visit or attack anyone.' },
    villager: { name: 'Villager', icon: '🧺', faction: 'town', target: null, ability: 'No special power, but your vote and your voice matter. Watch closely and help find the Hollow.' },
    coroner: { name: 'Coroner', icon: '🥀', faction: 'town', target: 'dead', ability: 'Each night, examine one body. You learn their true role, even if their papers were forged, and how they died.' },
    lamplighter: { name: 'Lamplighter', icon: '🪔', faction: 'town', target: 'other', ability: 'Each night, light a lamp outside one house. At dawn the whole town learns who was seen visiting it.' },
    twin: { name: 'Twin', icon: '👯', faction: 'town', target: null, ability: 'You have a twin, and you know who they are. At night the two of you can talk in secret.' },
    avenger: { name: 'Avenger', icon: '⚔️', faction: 'town', target: null, ability: 'If someone kills you at night, you drag your killer down with you.' },
    magistrate: { name: 'Magistrate', icon: '📯', faction: 'town', target: null, uses: 1, ability: 'Once per game, during the day, pardon one person. Nobody can vote them out today.' },
    fortuneteller: { name: 'Fortune Teller', icon: '🔮', faction: 'town', target: 'other', ability: 'Each night, read one person’s fortune. The cards show two roles, and one of them is really theirs.' },
    houndmaster: { name: 'Houndmaster', icon: '🐕', faction: 'town', target: 'other', ability: 'Each night, set your hound outside one house. Anyone who visits gets bitten: you learn who, and they’re too hurt to use their ability the next night.' },
    scholar: { name: 'Scholar', icon: '📚', faction: 'town', target: 'self', uses: 1, ability: 'Once per game, at night, study the town records. You learn how many Townsfolk, Hollow and Wanderers are still alive.' },
    eavesdropper: { name: 'Eavesdropper', icon: '👂', faction: 'town', target: null, ability: 'At night you can overhear the Hollow’s secret chat, but you can’t tell who is speaking.' },
    elder: { name: 'Elder', icon: '🧓', faction: 'town', target: null, ability: 'You’re tougher than you look: you survive the first attack against you. Your vote counts twice.' },
    // The Hollow
    hollowlord: { name: 'Hollow Lord', icon: '👁️', faction: 'hollow', target: 'other', killer: true, ability: 'You choose who the Hollow kills each night. Constables see you as clear.' },
    hollowblade: { name: 'Hollow Blade', icon: '🔪', faction: 'hollow', target: 'other', killer: true, ability: 'You carry out the Hollow’s kill. If the Lord falls, you take their place.' },
    smokeweaver: { name: 'Smoke Weaver', icon: '🌫️', faction: 'hollow', target: 'other', ability: 'Each night, wrap one person in smoke. Their ability fails tonight.' },
    forger: { name: 'Forger', icon: '🖋️', faction: 'hollow', target: 'any', ability: 'Each night, forge papers for one person. Tonight they look clear to Constables, and if they die, their role stays hidden.' },
    whisperer: { name: 'Whisperer', icon: '🐍', faction: 'hollow', target: 'other', ability: 'Each night, listen at one door. You learn that person’s exact role.' },
    hushkeeper: { name: 'Hushkeeper', icon: '🤐', faction: 'hollow', target: 'other', ability: 'Each night, steal one person’s voice. Tomorrow they can’t talk or vote.' },
    recruiter: { name: 'Recruiter', icon: '🕸️', faction: 'hollow', target: 'other', uses: 1, ability: 'Once per game, whisper to one of the Townsfolk at night and turn them. They join the Hollow as a Blade.' },
    shade: { name: 'Shade', icon: '🥷', faction: 'hollow', target: 'other', uses: 1, ability: 'Once per game, strike a second victim at night. No lock, guard, cure or cloak can save them.' },
    impostor: { name: 'Impostor', icon: '🎭', faction: 'hollow', target: null, ability: 'You wear the mask of a Townsfolk role. Constables see you as clear, Fortune Tellers and Coroners see your mask, and if you die the town sees your mask too.' },
    mesmer: { name: 'Mesmer', icon: '🌘', faction: 'hollow', target: 'other', ability: 'Each night, entrance one person. The next day their vote follows yours.' },
    // Wanderers
    trickster: { name: 'Trickster', icon: '🃏', faction: 'wanderer', target: null, ability: 'Get the town to vote you out. If they do, you win, and that night you can haunt one person who voted for you.', goal: 'Get yourself voted out during the day.' },
    grudge: { name: 'Grudge-bearer', icon: '🗡️', faction: 'wanderer', target: null, ability: 'You hold a grudge against one person. Get the town to vote them out. If they die another way, you become a Trickster.', goal: 'Get your grudge target voted out.' },
    drifter: { name: 'Drifter', icon: '🎒', faction: 'wanderer', target: 'self', uses: 2, ability: 'You just want to make it to the end. Twice per game, wear your cloak at night to survive any attack.', goal: 'Still be alive when the game ends.' },
    stranger: { name: 'The Stranger', icon: '🌑', faction: 'wanderer', target: 'other', killer: true, ability: 'You kill one person every night, alone. You shrug off the first attack against you.', goal: 'Be the last one standing.' },
    echo: { name: 'Echo', icon: '🪞', faction: 'wanderer', target: 'dead', ability: 'From the second night, pick a dead player. You become their role and join their side.', goal: 'Become someone, then win with their side.' },
    collector: { name: 'Collector', icon: '🏺', faction: 'wanderer', target: 'other', ability: 'Each night, sneak into a house and take a trinket. Take one from 4 different people and you win.', goal: 'Collect trinkets from 4 different people.' },
    doomsayer: { name: 'Doomsayer', icon: '☄️', faction: 'wanderer', target: null, ability: 'Each day, secretly predict who the town will vote out. Get it right twice and you win.', goal: 'Correctly predict 2 vote-outs.' },
    mercenary: { name: 'Mercenary', icon: '💰', faction: 'wanderer', target: null, ability: 'You were secretly hired by one side at the start. Help them win any way you can.', goal: 'Make sure the side that hired you wins.' },
    devotee: { name: 'Devotee', icon: '💞', faction: 'wanderer', target: 'other', uses: 1, ability: 'Once, at night, choose someone to devote yourself to. If they die, you die of a broken heart.', goal: 'Keep the one you chose alive until the game ends.' },
    raven: { name: 'Raven', icon: '🐦‍⬛', faction: 'wanderer', target: 'other', ability: 'Each night, mark one person. Once 3 people you marked are dead, you win.', goal: 'See 3 of the people you marked die.' }
};

const TOWN_EXTRAS = ['archivist', 'nightwatch', 'sentinel', 'locksmith', 'hunter', 'spiritualist', 'gossip', 'bellringer', 'coroner', 'lamplighter', 'avenger', 'magistrate', 'fortuneteller', 'houndmaster', 'scholar', 'eavesdropper', 'elder'];
const HOLLOW_EXTRAS = ['smokeweaver', 'forger', 'whisperer', 'hushkeeper', 'recruiter', 'shade', 'impostor', 'mesmer'];
const WANDERERS = ['trickster', 'grudge', 'drifter', 'echo', 'collector', 'doomsayer', 'mercenary', 'devotee', 'raven'];
const PASSIVE = ['trickster', 'grudge', 'drifter', 'echo', 'collector', 'doomsayer', 'mercenary', 'devotee', 'raven'];
// Roles an Impostor can pretend to be.
const COVERS = ['constable', 'physician', 'villager', ...TOWN_EXTRAS];

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function userId(account) {
    return account.username.toLowerCase();
}

function shuffle(list, random) {
    const copy = [...list];
    for (let index = copy.length - 1; index > 0; index--) {
        const swap = Math.floor(random() * (index + 1));
        [copy[index], copy[swap]] = [copy[swap], copy[index]];
    }
    return copy;
}

function seededRandom(seed) {
    let value = seed >>> 0 || 1;
    return () => {
        value = (value + 0x6d2b79f5) >>> 0;
        let mixed = value;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

// Which roles are in a game of this size.
function roleList(count, random = Math.random) {
    const hollowCount = count >= 13 ? 4 : count >= 10 ? 3 : count >= 7 ? 2 : 1;
    const roles = ['hollowlord'];
    roles.push(...shuffle(['hollowblade', ...HOLLOW_EXTRAS], random).slice(0, hollowCount - 1));
    if (count >= 9) roles.push('stranger');
    const wanderers = count >= 11 ? 2 : count >= 6 ? 1 : 0;
    roles.push(...shuffle(WANDERERS, random).slice(0, wanderers));
    roles.push('constable', 'physician');
    // From 8 players, half the time a pair of Twins joins the town.
    if (count >= 8 && random() < 0.5 && roles.length + 2 <= count) roles.push('twin', 'twin');
    const extras = shuffle(TOWN_EXTRAS, random);
    while (roles.length < count) roles.push(extras.shift() || 'villager');
    return roles.slice(0, count);
}

function store(state) {
    state.mystery ||= { game: null, lastWinners: [] };
    return state.mystery;
}

function playerOf(game, id) {
    return game.players.find(player => player.id === id) || null;
}

function alivePlayers(game) {
    return game.players.filter(player => player.alive);
}

function factionOf(player) {
    return ROLES[player.role].faction;
}

function isHollow(player) {
    return factionOf(player) === 'hollow';
}

function say(game, text, to = 'all', from = null) {
    game.log.push({ id: ++game.logSeq, at: Date.now(), text, to, from, day: game.day, phase: game.phase });
    if (game.log.length > MAX_LOG) game.log.splice(0, game.log.length - MAX_LOG);
}

function tell(game, id, text) {
    say(game, text, { player: id });
}

// The role the town sees: an Impostor shows its mask.
function appearsAs(player) {
    return player.role === 'impostor' ? player.cover || 'villager' : player.role;
}

function voteWeight(player) {
    return player?.role === 'elder' ? 2 : 1;
}

// A Raven wins once 3 of the people it marked are dead.
function checkRavens(game) {
    for (const player of game.players) {
        if (player.role !== 'raven' || player.won) continue;
        const fallen = (player.marks || []).filter(id => !playerOf(game, id)?.alive).length;
        if (fallen >= 3) {
            player.won = true;
            tell(game, player.id, '🐦‍⬛ Three of the people you marked have fallen. You win!');
            say(game, '🐦‍⬛ A Raven caws three times over the rooftops. Its omens have come true.');
        }
    }
}

// ---- Setting up ------------------------------------------------------------------------------

function createGame(state, host, seed = crypto.randomInt(2 ** 31)) {
    const game = {
        id: crypto.randomBytes(6).toString('hex'),
        seed,
        host: userId(host),
        phase: 'lobby',
        day: 0,
        players: [{ id: userId(host), name: host.username, alive: true }],
        log: [],
        logSeq: 0,
        endsAt: Date.now() + LOBBY_MS,
        actions: {},
        votes: {},
        winners: null,
        lastChat: {},
        settings: { speed: 'normal' },
        timeline: [],
        lastDeaths: null
    };
    say(game, `🌘 **${host.username}** opened a game of Hollow Night. ${MIN_PLAYERS}–${MAX_PLAYERS} players can join.`);
    store(state).game = game;
    return game;
}

// Gives one seat the role its player picked (a dev power). If someone else was dealt it, the two
// swap. Otherwise it replaces a spare role of the same kind, so the sides stay the same size.
const KEY_ROLES = new Set(['hollowlord', 'constable', 'physician', 'twin']);
function dealPicked(roles, seat, role) {
    if (!ROLES[role] || role === 'twin') return;
    let from = roles.indexOf(role);
    if (from < 0) {
        const spare = test => roles.findIndex(item => !KEY_ROLES.has(item) && test(ROLES[item].faction));
        from = spare(faction => faction === ROLES[role].faction);
        // A small game has room for one Hollow, and that's the Lord.
        if (from < 0 && ROLES[role].faction === 'hollow') from = roles.indexOf('hollowlord');
        else if (from < 0) from = spare(faction => faction === 'town');
        if (from < 0) return;
        if (roles[from] !== 'hollowlord') roles[from] = role;
    }
    [roles[from], roles[seat]] = [roles[seat], roles[from]];
}

function assignRoles(game, picks = {}) {
    const random = seededRandom(game.seed);
    const roles = shuffle(roleList(game.players.length, random), random);
    const seated = shuffle(game.players, random);
    seated.forEach((player, seat) => { if (picks[player.id]) dealPicked(roles, seat, picks[player.id]); });
    game.players = seated.map((player, seat) => ({
        ...player,
        seat,
        alive: true,
        role: roles[seat],
        startRole: roles[seat],
        uses: ROLES[roles[seat]].uses ?? null,
        selfHealed: false,
        immunityUsed: false,
        diedHow: null,
        revealedAs: null,
        grudgeTarget: null,
        won: false,
        diary: player.diary || ''
    }));
    // A grudge target is always a Townsfolk.
    for (const player of game.players) {
        if (player.role !== 'grudge') continue;
        const options = game.players.filter(other => other !== player && factionOf(other) === 'town');
        player.grudgeTarget = options[Math.floor(random() * options.length)]?.id || null;
    }
    for (const player of game.players) {
        const role = ROLES[player.role];
        let note = `🎭 You are the **${role.name}** ${role.icon} (${FACTIONS[role.faction].name}). ${role.ability}`;
        if (player.grudgeTarget) note += ` Your grudge is against **${playerOf(game, player.grudgeTarget).name}**.`;
        tell(game, player.id, note);
    }
    for (const player of game.players) {
        if (player.role === 'mercenary') {
            player.hiredBy = random() < 0.5 ? 'town' : 'hollow';
            tell(game, player.id, `💰 You were hired by **${FACTIONS[player.hiredBy].name}**. You win if they win.`);
        }
        player.collected = [];
        player.predictions = 0;
        player.marks = [];
        if (player.role === 'impostor') {
            player.cover = COVERS[Math.floor(random() * COVERS.length)];
            tell(game, player.id, `🎭 Your mask is the **${ROLES[player.cover].name}** ${ROLES[player.cover].icon}. That’s what the town will see if they look too closely.`);
        }
    }
    const twins = game.players.filter(player => player.role === 'twin');
    for (const twin of twins) {
        const other = twins.find(entry => entry !== twin);
        if (other) tell(game, twin.id, `👯 Your twin is **${other.name}**. You can trust them, and you can talk at night.`);
    }
    const hollow = game.players.filter(isHollow);
    for (const member of hollow) {
        tell(game, member.id, `🩸 The Hollow: ${hollow.map(other => `**${other.name}** (${ROLES[other.role].name})`).join(', ')}.`);
    }
}

// ---- Night ---------------------------------------------------------------------------------

function canAct(game, player) {
    if (!player.alive) return false;
    const role = ROLES[player.role];
    if (!role.target) return false;
    if (player.uses === 0) return false;
    if (player.role === 'echo' && game.day < 2) return false;
    if (game.phase === 'night' && game.bitten?.has(player.id)) return false;
    if (player.role === 'hollowlord' || player.role === 'hollowblade') return true;
    return true;
}

function validTarget(game, player, target) {
    const kind = ROLES[player.role].target;
    if (!target) return false;
    if (kind === 'self') return target === player;
    if (kind === 'dead') return !target.alive;
    if (!target.alive) return false;
    if (kind === 'other' && target === player) return false;
    if (player.role === 'physician' && target === player && player.selfHealed) return false;
    if (isHollow(player) && (ROLES[player.role].killer || player.role === 'shade') && isHollow(target)) return false;
    return true;
}

// Who actually swings the Hollow's knife tonight: the Blade if alive, otherwise the Lord.
function hollowKiller(game) {
    return alivePlayers(game).find(player => player.role === 'hollowblade')
        || alivePlayers(game).find(player => player.role === 'hollowlord') || null;
}

function hollowKillTarget(game) {
    const lord = alivePlayers(game).find(player => player.role === 'hollowlord');
    const blade = alivePlayers(game).find(player => player.role === 'hollowblade');
    return game.actions[lord?.id] || game.actions[blade?.id] || null;
}

function resolveNight(game, random = Math.random) {
    const players = alivePlayers(game);
    const actions = {};
    for (const player of players) {
        const targetId = game.actions[player.id];
        if (!targetId || !canAct(game, player)) continue;
        const target = playerOf(game, targetId);
        if (validTarget(game, player, target)) actions[player.id] = target;
    }
    const night = { day: game.day, moves: [], deaths: [] };
    game.hushedNext = new Set();
    game.bittenNext = new Set();
    game.mesmerNext = new Map();
    game.timeline.push(night);
    for (const player of players) {
        if (actions[player.id]) night.moves.push({ who: player.name, role: player.role, target: actions[player.id].name });
    }
    const lockdown = game.lockdown;
    game.lockdown = false;
    if (lockdown) {
        say(game, '🔔 The bell rang last night. Every door stayed shut, and nobody went anywhere.');
        night.lockdown = true;
        game.actions = {};
        return [];
    }

    // 1. Locks and smoke stop people acting.
    const locked = new Set();
    const blocked = new Set();
    for (const player of players) {
        if (player.role === 'locksmith' && actions[player.id]) {
            locked.add(actions[player.id].id);
            tell(game, actions[player.id].id, '🔐 Someone locked your door tonight. You stayed inside, safe.');
        }
    }
    for (const player of players) {
        if (player.role === 'smokeweaver' && actions[player.id] && !locked.has(player.id)) blocked.add(actions[player.id].id);
    }
    // Players a hound bit last night are too hurt to act.
    for (const id of game.bitten || []) blocked.add(id);
    for (const id of [...locked, ...blocked]) {
        if (actions[id]) {
            delete actions[id];
            tell(game, id, '🌫️ You couldn’t use your ability tonight.');
        }
    }
    // The Hollow's kill is chosen by the Lord but carried out by the killer.
    const killer = hollowKiller(game);
    const hollowTarget = hollowKillTarget(game);
    for (const player of players) if (player.role === 'hollowlord' || player.role === 'hollowblade') delete actions[player.id];
    if (killer && hollowTarget && !locked.has(killer.id) && !blocked.has(killer.id)) {
        const target = playerOf(game, hollowTarget);
        if (validTarget(game, killer, target)) actions[killer.id] = target;
    }

    // Visits: anyone who targeted someone else this night (locked doors turn visitors away).
    const visits = [];
    for (const player of players) {
        const target = actions[player.id];
        if (!target || target === player) continue;
        if (locked.has(target.id) && player.role !== 'locksmith' && player.role !== 'shade') { tell(game, player.id, '🚪 Their door was locked. You couldn’t get in.'); delete actions[player.id]; continue; }
        visits.push([player, target]);
    }

    // 2. Protection.
    const healed = new Set();
    const guards = new Map();
    for (const player of players) {
        const target = actions[player.id];
        if (!target) continue;
        if (player.role === 'physician') {
            healed.add(target.id);
            if (target === player) player.selfHealed = true;
        }
        if (player.role === 'sentinel') guards.set(target.id, player);
        if (player.role === 'drifter') {
            player.uses -= 1;
            player.cloaked = true;
            tell(game, player.id, `🎒 You wore your cloak tonight (${player.uses} left).`);
        }
    }

    // 3. Attacks.
    const deaths = [];
    const killed = (victim, how) => { if (!deaths.some(([dead]) => dead === victim)) deaths.push([victim, how]); };
    const attack = (attacker, target, how) => {
        if (target.shielded) return;
        if (deaths.some(([dead]) => dead === attacker)) return;
        const guard = guards.get(target.id);
        if (guard && guard !== attacker && !deaths.some(([dead]) => dead === guard)) {
            guards.delete(target.id);
            killed(guard, 'fell protecting someone');
            if (attacker.role === 'stranger' && !attacker.immunityUsed) attacker.immunityUsed = true;
            else killed(attacker, 'was cut down by a Sentinel');
            tell(game, target.id, '🛡️ You were attacked, but a Sentinel fought off your attacker.');
            return;
        }
        if (healed.has(target.id)) {
            tell(game, target.id, '🩺 You were attacked, but a Physician saved your life.');
            for (const doctor of players) if (doctor.role === 'physician' && actions[doctor.id] === target) tell(game, doctor.id, '🩺 Your patient was attacked tonight, and you saved them.');
            return;
        }
        if (target.cloaked) { tell(game, target.id, '🎒 Someone attacked you, but your cloak kept you safe.'); return; }
        if (target.role === 'stranger' && !target.immunityUsed) {
            target.immunityUsed = true;
            tell(game, target.id, '🌑 Someone attacked you. You shrugged it off, but you won’t be so lucky next time.');
            return;
        }
        if (target.role === 'elder' && !target.immunityUsed) {
            target.immunityUsed = true;
            tell(game, target.id, '🧓 Someone attacked you in the night. You fought them off, but you won’t survive another.');
            return;
        }
        killed(target, how);
        if (target.role === 'avenger' && attacker !== target) killed(attacker, 'was dragged down by the Avenger');
    };
    if (killer && actions[killer.id]) attack(killer, actions[killer.id], 'was killed by the Hollow');
    for (const player of players) {
        const target = actions[player.id];
        if (!target) continue;
        if (player.role === 'stranger') attack(player, target, 'was killed by the Stranger');
        if (player.role === 'shade') {
            // Nothing stops the Shade's blade: not guards, cures, cloaks or a tough hide.
            player.uses = 0;
            killed(target, 'was slain by a Shade');
            if (target.role === 'avenger') killed(player, 'was dragged down by the Avenger');
            tell(game, player.id, `🥷 You struck **${target.name}** from the shadows.`);
        }
        if (player.role === 'hunter') {
            player.uses -= 1;
            attack(player, target, 'was shot by a Hunter');
            if (factionOf(target) === 'town') {
                player.uses = 0;
                tell(game, player.id, '🏹 You shot one of the Townsfolk. You put your bow away for good.');
            } else {
                tell(game, player.id, `🏹 You loosed an arrow (${player.uses} left).`);
            }
        }
    }
    // A Trickster who was voted out haunts someone who voted for them.
    if (game.haunt) {
        const target = playerOf(game, game.haunt.target);
        if (target?.alive) killed(target, 'was haunted to death by the Trickster');
        game.haunt = null;
    }

    // 4. Information, using what happened tonight.
    const forged = new Set(players.filter(player => player.role === 'forger' && actions[player.id]).map(player => actions[player.id].id));
    for (const player of players) {
        const target = actions[player.id];
        if (!target) continue;
        if (player.role === 'constable') {
            const suspicious = !forged.has(target.id) && target.role !== 'hollowlord' && target.role !== 'impostor' && (isHollow(target) || target.role === 'stranger');
            tell(game, player.id, suspicious ? `🔦 **${target.name}** seems suspicious.` : `🔦 **${target.name}** seems clear.`);
        }
        if (player.role === 'archivist') {
            const went = visits.filter(([visitor]) => visitor === target).map(([, place]) => `**${place.name}**`);
            tell(game, player.id, went.length ? `📜 **${target.name}** visited ${went.join(', ')} last night.` : `📜 **${target.name}** stayed home last night.`);
        }
        if (player.role === 'nightwatch') {
            const came = visits.filter(([visitor, place]) => place === target && visitor !== player).map(([visitor]) => `**${visitor.name}**`);
            tell(game, player.id, came.length ? `🏮 ${came.join(', ')} visited **${target.name}** last night.` : `🏮 Nobody visited **${target.name}** last night.`);
        }
        if (player.role === 'gossip') {
            const seats = game.players.filter(other => other.alive || other === target);
            const at = seats.indexOf(target);
            const group = [seats[(at - 1 + seats.length) % seats.length], target, seats[(at + 1) % seats.length]];
            const count = [...new Set(group)].filter(isHollow).length;
            tell(game, player.id, `🗣️ Among **${target.name}** and their neighbours, ${count === 0 ? 'none are' : count === 1 ? '1 is' : `${count} are`} of the Hollow.`);
        }
        if (player.role === 'whisperer') tell(game, player.id, `🐍 **${target.name}** is the **${ROLES[target.role].name}**.`);
        if (player.role === 'fortuneteller') {
            const truth = appearsAs(target);
            const pool = [...new Set(game.players.map(other => other.startRole))].filter(id => id !== truth && id !== 'impostor');
            const decoy = pool.length ? pool[Math.floor(random() * pool.length)] : truth === 'villager' ? 'constable' : 'villager';
            const pair = random() < 0.5 ? [truth, decoy] : [decoy, truth];
            tell(game, player.id, `🔮 The cards show **${target.name}** as either the **${ROLES[pair[0]].name}** ${ROLES[pair[0]].icon} or the **${ROLES[pair[1]].name}** ${ROLES[pair[1]].icon}.`);
        }
        if (player.role === 'houndmaster') {
            const bitten = visits.filter(([visitor, place]) => place === target && visitor !== player).map(([visitor]) => visitor);
            for (const visitor of bitten) {
                game.bittenNext.add(visitor.id);
                tell(game, visitor.id, `🐕 A hound bit you outside **${target.name}**’s house. You’ll be too hurt to use your ability tomorrow night.`);
            }
            tell(game, player.id, bitten.length ? `🐕 Your hound bit ${bitten.map(visitor => `**${visitor.name}**`).join(' and ')} outside **${target.name}**’s house.` : `🐕 Your hound waited outside **${target.name}**’s house all night. Nobody came.`);
        }
        if (player.role === 'scholar') {
            player.uses = 0;
            const living = game.players.filter(other => other.alive && !deaths.some(([dead]) => dead === other));
            const count = faction => living.filter(other => factionOf(other) === faction).length;
            tell(game, player.id, `📚 The town records show ${count('town')} Townsfolk, ${count('hollow')} of the Hollow and ${count('wanderer')} Wanderers still alive.`);
        }
    }

    // Coroner, Lamplighter, Hushkeeper, Recruiter and Collector.
    for (const player of players) {
        const target = actions[player.id];
        if (!target) continue;
        if (player.role === 'coroner') tell(game, player.id, `🥀 **${target.name}** was truly the **${ROLES[appearsAs(target)].name}** ${ROLES[appearsAs(target)].icon}. They ${target.diedHow || 'died'}.`);
        if (player.role === 'mesmer') game.mesmerNext.set(target.id, player.id);
        if (player.role === 'devotee') {
            player.uses = 0;
            player.devotedTo = target.id;
            tell(game, player.id, `💞 You devoted yourself to **${target.name}**. Keep them alive, because if they die, so do you.`);
        }
        if (player.role === 'raven') {
            player.marks ||= [];
            if (!player.marks.includes(target.id)) player.marks.push(target.id);
            tell(game, player.id, `🐦‍⬛ You marked **${target.name}**.`);
        }
        if (player.role === 'lamplighter') {
            const seen = visits.filter(([visitor, place]) => place === target && visitor !== player).map(([visitor]) => `**${visitor.name}**`);
            say(game, seen.length ? `🪔 By lamplight, ${seen.join(' and ')} ${seen.length === 1 ? 'was' : 'were'} seen at **${target.name}**’s house last night.` : `🪔 A lamp burned all night outside **${target.name}**’s house. Nobody came.`);
        }
        if (player.role === 'hushkeeper') game.hushedNext.add(target.id);
        if (player.role === 'collector' && !player.won) {
            player.collected ||= [];
            if (!player.collected.includes(target.id)) player.collected.push(target.id);
            tell(game, player.id, `🏺 You took a trinket from **${target.name}** (${player.collected.length}/4).`);
            if (player.collected.length >= 4) {
                player.won = true;
                tell(game, player.id, '🏺 Your collection is complete. You win!');
                say(game, '🏺 Somewhere in town, a Collector admires a full shelf of stolen trinkets.');
            }
        }
        if (player.role === 'recruiter') {
            player.uses = 0;
            if (factionOf(target) === 'town' && target.role !== 'twin') {
                target.role = 'hollowblade';
                tell(game, target.id, '🕸️ A voice in the dark turned you. You are now a **Hollow Blade** 🔪 and you win with the Hollow.');
                for (const member of game.players.filter(other => other.alive && isHollow(other) && other !== target)) {
                    tell(game, member.id, `🕸️ **${target.name}** has been turned and joins the Hollow as a Blade.`);
                }
                const hollow = game.players.filter(other => other.alive && isHollow(other));
                tell(game, target.id, `🩸 The Hollow: ${hollow.map(other => `**${other.name}** (${ROLES[other.role].name})`).join(', ')}.`);
            } else {
                tell(game, player.id, `🕸️ **${target.name}** wouldn’t be swayed.`);
            }
        }
    }

    // A Devotee dies of a broken heart when the one they chose dies.
    for (const player of players) {
        if (player.role === 'devotee' && player.devotedTo && deaths.some(([dead]) => dead.id === player.devotedTo)) killed(player, 'died of a broken heart');
    }

    // 5. Deaths happen. Forged papers hide a role, and an Impostor shows its mask.
    for (const [victim, how] of deaths) {
        victim.alive = false;
        victim.diedHow = how;
        victim.revealedAs = forged.has(victim.id) ? null : appearsAs(victim);
        night.deaths.push({ name: victim.name, role: victim.role, how });
        tell(game, victim.id, '💀 You died. You can talk with the other dead, and the Spiritualist can hear you at night.');
    }
    // Echo becomes the role of a dead player.
    for (const player of players) {
        if (player.role !== 'echo' || !actions[player.id] || !player.alive) continue;
        const source = actions[player.id];
        player.role = ['grudge', 'echo', 'twin', 'mercenary', 'collector', 'doomsayer'].includes(source.role) ? 'villager' : source.role;
        player.uses = ROLES[player.role].uses ?? null;
        if (player.role === 'impostor' && !player.cover) player.cover = COVERS[Math.floor(random() * COVERS.length)];
        if (player.role === 'raven') player.marks = [];
        tell(game, player.id, `🪞 You took on the role of **${ROLES[player.role].name}** ${ROLES[player.role].icon}. ${ROLES[player.role].ability}`);
        if (isHollow(player)) {
            const hollow = game.players.filter(other => other.alive && isHollow(other));
            for (const member of hollow) tell(game, member.id, `🩸 **${player.name}** has joined the Hollow as the ${ROLES[player.role].name}.`);
        }
    }
    for (const player of players) player.cloaked = false;
    checkRavens(game);
    // The Blade inherits the Lord's mantle.
    if (!game.players.some(player => player.alive && player.role === 'hollowlord')) {
        const heir = alivePlayers(game).find(player => player.role === 'hollowblade');
        if (heir) { heir.role = 'hollowlord'; tell(game, heir.id, '👁️ The Lord has fallen. You are the Hollow Lord now.'); }
    }
    // A grudge target dying at night turns the Grudge-bearer into a Trickster.
    for (const player of alivePlayers(game)) {
        if (player.role === 'grudge' && player.grudgeTarget && !playerOf(game, player.grudgeTarget).alive) {
            player.role = 'trickster';
            tell(game, player.id, '🃏 Your grudge target died before the town could vote them out. You are a Trickster now: get yourself voted out.');
        }
    }
    game.actions = {};
    return deaths.map(([victim]) => victim);
}

// A dead player's diary is read out to the town (unless the Forger tore it out).
function readDiary(game, victim) {
    const text = (victim.diary || '').trim();
    if (!victim.revealedAs) { say(game, `📔 The pages of **${victim.name}**’s diary were torn out.`); return; }
    if (text) say(game, `📔 **${victim.name}**’s diary: “${text.replace(/\*/g, '')}”`);
}

// ---- Day and voting ------------------------------------------------------------------------

// Who each living player's vote really goes to: an entranced player's vote follows their Mesmer's.
function effectiveVotes(game) {
    const votes = {};
    for (const player of alivePlayers(game)) {
        let target = game.votes[player.id] || null;
        const mesmer = game.mesmerized?.get(player.id);
        if (mesmer && playerOf(game, mesmer)?.alive && game.votes[mesmer]) target = game.votes[mesmer];
        if (target) votes[player.id] = target;
    }
    return votes;
}

function voteCounts(game) {
    const counts = {};
    for (const [voter, target] of Object.entries(effectiveVotes(game))) {
        if (!playerOf(game, voter)?.alive || !playerOf(game, target)?.alive) continue;
        if (game.hushed?.has(voter) || game.pardoned === target) continue;
        counts[target] = (counts[target] || 0) + voteWeight(playerOf(game, voter));
    }
    return counts;
}

function majority(game) {
    return Math.floor(alivePlayers(game).length / 2) + 1;
}

// Returns the player voted out, or null.
function tallyVotes(game, { final = false } = {}) {
    const counts = voteCounts(game);
    const needed = majority(game);
    const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (!sorted.length) return null;
    const [topId, topVotes] = sorted[0];
    if (topVotes >= needed) return playerOf(game, topId);
    if (!final) return null;
    // At the end of the day, the clear leader goes if they have at least 2 votes.
    if (topVotes >= 2 && (!sorted[1] || sorted[1][1] < topVotes)) return playerOf(game, topId);
    return null;
}

function executePlayer(game, victim) {
    victim.alive = false;
    victim.diedHow = 'was voted out by the town';
    victim.revealedAs = appearsAs(victim);
    const voters = Object.entries(effectiveVotes(game)).filter(([, target]) => target === victim.id).map(([voter]) => voter);
    say(game, `⚖️ The town voted out **${victim.name}**. They were the **${ROLES[victim.revealedAs].name}** ${ROLES[victim.revealedAs].icon}.`);
    game.timeline.push({ day: game.day, vote: { name: victim.name, role: victim.role, votes: voters.length } });
    readDiary(game, victim);
    game.lastDeaths = { key: `vote-${game.day}`, list: [{ id: victim.id, name: victim.name, role: victim.revealedAs, how: 'was voted out by the town' }] };
    tell(game, victim.id, '💀 You were voted out. You can talk with the other dead.');
    for (const player of alivePlayers(game)) {
        if (player.role !== 'devotee' || player.devotedTo !== victim.id) continue;
        player.alive = false;
        player.diedHow = 'died of a broken heart';
        player.revealedAs = player.role;
        say(game, `💔 **${player.name}** died of a broken heart. They were the **Devotee** 💞.`);
        game.lastDeaths.list.push({ id: player.id, name: player.name, role: player.role, how: player.diedHow });
        tell(game, player.id, '💔 The one you devoted yourself to is gone, and so are you.');
    }
    checkRavens(game);
    for (const player of alivePlayers(game)) {
        if (player.role !== 'doomsayer' || player.won || player.prediction !== victim.id) continue;
        player.predictions = (player.predictions || 0) + 1;
        tell(game, player.id, `☄️ You foresaw it. That’s ${player.predictions}/2 predictions right.`);
        if (player.predictions >= 2) {
            player.won = true;
            tell(game, player.id, '☄️ Your prophecies came true. You win!');
            say(game, '☄️ A Doomsayer’s second prophecy has come true.');
        }
    }
    if (victim.role === 'trickster') {
        victim.won = true;
        say(game, '🃏 The Trickster wanted that. They win, and their ghost will haunt one of the people who voted for them tonight.');
        const choices = voters.filter(id => id !== victim.id && playerOf(game, id)?.alive);
        if (choices.length) game.haunt = { target: choices[Math.floor(Math.random() * choices.length)] };
    }
    for (const player of game.players) {
        if (player.role === 'grudge' && player.grudgeTarget === victim.id && !player.won) {
            player.won = true;
            tell(game, player.id, '🗡️ Your grudge target was voted out. You win!');
            say(game, '🗡️ Somewhere in town, a Grudge-bearer smiles. Their target was voted out.');
        }
    }
    // A Grudge-bearer whose target is gone some other way becomes a Trickster.
    for (const player of alivePlayers(game)) {
        if (player.role === 'grudge' && !player.won && player.grudgeTarget && !playerOf(game, player.grudgeTarget).alive) player.role = 'trickster';
    }
    if (!game.players.some(player => player.alive && player.role === 'hollowlord')) {
        const heir = alivePlayers(game).find(player => player.role === 'hollowblade');
        if (heir) { heir.role = 'hollowlord'; tell(game, heir.id, '👁️ The Lord has fallen. You are the Hollow Lord now.'); }
    }
}

// ---- Winning -------------------------------------------------------------------------------

// Returns 'town', 'hollow', 'stranger', 'draw' or null if the game goes on.
function checkWinner(game) {
    const alive = alivePlayers(game);
    if (!alive.length) return 'draw';
    const hollow = alive.filter(isHollow).length;
    const stranger = alive.some(player => player.role === 'stranger');
    const town = alive.filter(player => factionOf(player) === 'town').length;
    const passive = alive.filter(player => PASSIVE.includes(player.role)).length;
    if (!hollow && !stranger) return 'town';
    if (stranger && !hollow && town <= 1 && alive.length - passive <= 2) return 'stranger';
    if (hollow && !stranger && hollow >= alive.length - hollow - passive) return 'hollow';
    if (hollow && stranger && alive.length - passive <= 2) return 'draw';
    if (game.day >= MAX_DAYS) return 'draw';
    return null;
}

function finishGame(game, result) {
    game.phase = 'over';
    game.result = result;
    game.endsAt = null;
    game.closesAt = Date.now() + OVER_MS;
    for (const player of game.players) {
        const faction = factionOf(player);
        if (result === 'town' && faction === 'town') player.won = true;
        if (result === 'hollow' && faction === 'hollow') player.won = true;
        if (result === 'stranger' && player.role === 'stranger') player.won = true;
        if (player.role === 'drifter' && player.alive) player.won = true;
        if (player.role === 'mercenary' && player.hiredBy === result) player.won = true;
        if (player.role === 'devotee' && player.alive && player.devotedTo && playerOf(game, player.devotedTo)?.alive) player.won = true;
    }
    const headline = {
        town: '🌅 The Townsfolk win! The Hollow has been rooted out.',
        hollow: '🩸 The Hollow wins! The town has fallen.',
        stranger: '🌑 The Stranger wins, the last one standing.',
        draw: '🌫️ Nobody wins. The town is lost to the fog.'
    }[result];
    say(game, headline);
    say(game, `Roles: ${game.players.map(player => `**${player.name}** ${ROLES[player.startRole].icon} ${ROLES[player.startRole].name}${player.startRole !== player.role ? ` → ${ROLES[player.role].name}` : ''}${player.won ? ' 🏆' : ''}`).join(' · ')}`);
    game.winners = game.players.filter(player => player.won).map(player => player.id);
}

// ---- Phases --------------------------------------------------------------------------------

function startNight(game, now = Date.now()) {
    game.hushed = new Set();
    game.mesmerized = new Map();
    game.bitten = new Set([...(game.bittenNext || [])].filter(id => playerOf(game, id)?.alive));
    game.bittenNext = new Set();
    game.pardoned = null;
    for (const player of game.players) player.prediction = null;
    game.phase = 'night';
    game.day += 1;
    game.actions = {};
    game.votes = {};
    game.endsAt = now + NIGHT_MS * (SPEEDS[game.settings?.speed] || 1);
    say(game, `🌙 Night ${game.day} falls. Everyone with an ability, choose your target.`);
}

function startDawn(game, now = Date.now()) {
    const deaths = resolveNight(game);
    game.phase = 'dawn';
    game.endsAt = now + DAWN_MS * (SPEEDS[game.settings?.speed] || 1);
    if (!deaths.length) say(game, '🌄 Dawn breaks. Nobody died last night.');
    for (const victim of deaths) {
        const role = victim.revealedAs ? `They were the **${ROLES[victim.revealedAs].name}** ${ROLES[victim.revealedAs].icon}.` : 'Their papers were forged, so nobody knows what they were.';
        say(game, `💀 **${victim.name}** ${victim.diedHow}. ${role}`);
        readDiary(game, victim);
    }
    game.lastDeaths = { key: `night-${game.day}`, list: deaths.map(victim => ({ id: victim.id, name: victim.name, role: victim.revealedAs, how: victim.diedHow })) };
}

function startDay(game, now = Date.now()) {
    game.phase = 'day';
    game.votes = {};
    game.pardoned = null;
    game.hushed = new Set([...(game.hushedNext || [])].filter(id => playerOf(game, id)?.alive));
    game.hushedNext = new Set();
    for (const id of game.hushed) say(game, `🤐 **${playerOf(game, id).name}** woke up unable to speak. They can’t talk or vote today.`);
    game.mesmerized = new Map([...(game.mesmerNext || [])].filter(([id]) => playerOf(game, id)?.alive));
    game.mesmerNext = new Map();
    for (const id of game.mesmerized.keys()) tell(game, id, '🌘 Your thoughts feel borrowed today. Your vote will follow someone else’s.');
    game.endsAt = now + DAY_MS * (SPEEDS[game.settings?.speed] || 1);
    say(game, `☀️ Day ${game.day}. Talk it over and vote. ${majority(game)} votes sends someone away right away.`);
}

// Moves the game on one phase. Returns true if anything changed.
function advance(game, now = Date.now()) {
    if (game.phase === 'lobby' || game.phase === 'over') return false;
    if (game.phase === 'night') {
        startDawn(game, now);
        const result = checkWinner(game);
        if (result) finishGame(game, result);
        return true;
    }
    if (game.phase === 'dawn') { startDay(game, now); return true; }
    if (game.phase === 'day') {
        const victim = tallyVotes(game, { final: true });
        if (victim) executePlayer(game, victim);
        else say(game, '⚖️ The town couldn’t agree, so nobody was voted out today.');
        const result = checkWinner(game);
        if (result) finishGame(game, result);
        else startNight(game, now);
        return true;
    }
    return false;
}

// Night ends early once everyone who can act has chosen.
function nightReady(game) {
    return alivePlayers(game).filter(player => canAct(game, player)).every(player => game.actions[player.id]);
}

// ---- What each player is allowed to see ---------------------------------------------------

function canSeeLine(game, line, viewer) {
    if (line.to === 'all') return true;
    if (!viewer) return false;
    if (line.to?.player) return line.to.player === viewer.id;
    if (line.to === 'hollow') return isHollow(viewer) || game.phase === 'over' || (viewer.role === 'eavesdropper' && viewer.alive);
    if (line.to === 'dead') return !viewer.alive || viewer.role === 'spiritualist' || game.phase === 'over';
    if (line.to === 'twins') return viewer.startRole === 'twin' || game.phase === 'over';
    return false;
}

function view(state, account, d = null) {
    const game = store(state).game;
    const avatar = id => { const owner = state.accounts?.get(id); try { return owner && d?.mediaUrl ? d.mediaUrl(owner, 'avatar') : null; } catch { return null; } };
    if (!game) return { game: null, roles: rolesGuide(), leaderboard: leaderboard(state) };
    const me = account ? playerOf(game, userId(account)) : null;
    const over = game.phase === 'over';
    const counts = game.phase === 'day' ? voteCounts(game) : {};
    const cast = game.phase === 'day' ? effectiveVotes(game) : {};
    const peek = powers.on(account, 'mystery-sight') && !over;
    const players = game.players.map(player => {
        const shown = over ? player.startRole
            : player === me ? player.role
                : !player.alive ? player.revealedAs
                    : me?.role && player.role && isHollow(me) && isHollow(player) ? player.role
                        : me?.startRole === 'twin' && player.startRole === 'twin' ? player.startRole
                            : peek ? player.role || null : null;
        return {
            id: player.id,
            name: player.name,
            seat: player.seat ?? null,
            alive: player.alive,
            role: shown ? { id: shown, ...ROLES[shown], faction: ROLES[shown].faction } : null,
            diedHow: player.alive ? null : player.diedHow,
            votes: counts[player.id] || 0,
            votedFor: game.phase === 'day' && player.alive ? cast[player.id] || null : null,
            won: over ? player.won : undefined,
            host: player.id === game.host,
            avatar: avatar(player.id),
            hushed: Boolean(game.hushed?.has(player.id)),
            pardoned: game.pardoned === player.id
        };
    });
    const myRole = me?.role ? ROLES[me.role] : null;
    return {
        roles: rolesGuide(),
        leaderboard: over || game.phase === 'lobby' ? leaderboard(state) : [],
        game: {
            id: game.id,
            phase: game.phase,
            settings: game.settings,
            lastDeaths: game.lastDeaths,
            timeline: over ? game.timeline.map(entry => ({
                ...entry,
                moves: entry.moves?.map(move => ({ ...move, role: { name: ROLES[move.role].name, icon: ROLES[move.role].icon } })),
                deaths: entry.deaths?.map(death => ({ ...death, role: { name: ROLES[death.role].name, icon: ROLES[death.role].icon } })),
                vote: entry.vote ? { ...entry.vote, role: { name: ROLES[entry.vote.role].name, icon: ROLES[entry.vote.role].icon } } : undefined
            })) : null,
            day: game.day,
            endsAt: game.endsAt,
            closesAt: game.phase === 'over' ? game.closesAt || null : null,
            host: game.host,
            minPlayers: MIN_PLAYERS,
            maxPlayers: MAX_PLAYERS,
            majority: game.phase === 'day' ? majority(game) : null,
            result: game.result || null,
            players,
            me: me ? {
                id: me.id,
                alive: me.alive,
                role: myRole ? { id: me.role, ...myRole, goal: myRole.goal || FACTIONS[myRole.faction].goal } : null,
                faction: myRole ? FACTIONS[myRole.faction].name : null,
                uses: me.uses,
                grudgeTarget: me.grudgeTarget ? playerOf(game, me.grudgeTarget)?.name : null,
                canAct: game.phase === 'night' && canAct(game, me),
                target: game.actions[me.id] || (game.phase === 'night' && me.role && isHollow(me) && ROLES[me.role].killer ? hollowKillTarget(game) : null),
                targetKind: myRole?.target || null,
                vote: game.votes[me.id] || null,
                canRing: game.phase === 'day' && me.alive && me.role === 'bellringer' && me.uses > 0,
                diary: me.diary || '',
                hushed: Boolean(game.hushed?.has(me.id)),
                canPardon: game.phase === 'day' && me.alive && me.role === 'magistrate' && me.uses > 0 && !game.pardoned,
                canPredict: game.phase === 'day' && me.alive && me.role === 'doomsayer' && !me.won,
                prediction: me.prediction || null,
                predictions: me.role === 'doomsayer' ? me.predictions || 0 : null,
                collected: me.role === 'collector' ? (me.collected || []).length : null,
                hiredBy: me.hiredBy ? FACTIONS[me.hiredBy].name : null,
                cover: me.role === 'impostor' && me.cover ? `${ROLES[me.cover].icon} ${ROLES[me.cover].name}` : null,
                devotedTo: me.role === 'devotee' && me.devotedTo ? playerOf(game, me.devotedTo)?.name || null : null,
                marks: me.role === 'raven' ? { total: (me.marks || []).length, fallen: (me.marks || []).filter(id => !playerOf(game, id)?.alive).length } : null,
                bitten: game.phase === 'night' && Boolean(game.bitten?.has(me.id)),
                mesmerized: game.phase === 'day' && Boolean(game.mesmerized?.has(me.id)),
                voteWeight: voteWeight(me),
                chat: chatChannel(game, me)
            } : null,
            log: game.log.filter(line => canSeeLine(game, line, me) || (peek && typeof line.to === 'string')).slice(-150).map(line => {
                const overheard = line.to === 'hollow' && me && !isHollow(me) && !over && !peek;
                return {
                    id: line.id,
                    text: overheard ? line.text.replace(/^🩸 \*\*[^*]+:\*\*/, '👂 **A voice in the dark:**') : line.text,
                    from: overheard ? null : line.from,
                    to: typeof line.to === 'string' ? line.to : 'you',
                    phase: line.phase,
                    day: line.day
                };
            })
        }
    };
}

function statsStore(state) {
    state.extras ||= {};
    state.extras.plus ||= {};
    state.extras.plus.mysteryStats ||= {};
    return state.extras.plus.mysteryStats;
}

function leaderboard(state) {
    return Object.entries(statsStore(state))
        .map(([id, entry]) => ({ name: state.accounts?.get(id)?.username || id, ...entry }))
        .sort((a, b) => b.wins - a.wins || b.games - a.games)
        .slice(0, 10);
}

function rolesGuide() {
    return Object.entries(ROLES).map(([id, role]) => ({ id, ...role, factionName: FACTIONS[role.faction].name, goal: role.goal || FACTIONS[role.faction].goal }));
}

// Which chat a player's messages go to right now (null means they can't talk).
function chatChannel(game, player) {
    if (game.phase === 'lobby' || game.phase === 'over') return 'all';
    if (!player.alive) return 'dead';
    if (game.phase === 'night') {
        if (isHollow(player)) return 'hollow';
        if (player.role === 'spiritualist') return 'dead';
        if (player.role === 'twin') return 'twins';
        return null;
    }
    if (game.hushed?.has(player.id)) return null;
    return 'all';
}

// ---- Live updates and the clock -----------------------------------------------------------

function broadcast(state, d) {
    const game = store(state).game;
    // Everyone just gets a nudge and fetches their own private view.
    d.liveSend(state, null, 'mystery', { phase: game?.phase || null, id: game?.id || null, players: game?.players.length || 0 });
}

function schedule(state, d) {
    const game = store(state).game;
    clearTimeout(state.mystery.timer);
    const at = game?.endsAt || game?.closesAt;
    if (!at) return;
    state.mystery.timer = setTimeout(() => tick(state, d), Math.max(50, at - Date.now()));
    state.mystery.timer.unref?.();
}

// Keeps the "can't be killed at night" power up to date before a night is worked out.
function shieldPlayers(state, game) {
    for (const player of game.players) player.shielded = powers.on(state.accounts?.get(player.id), 'mystery-shield');
}

function tick(state, d, now = Date.now()) {
    const game = store(state).game;
    if (!game) return;
    shieldPlayers(state, game);
    if (game.phase === 'lobby') {
        if (now >= game.endsAt) {
            say(game, '⌛ Nobody started the game in time, so the lobby closed.');
            store(state).game = null;
            broadcast(state, d);
        }
        return;
    }
    if (game.phase === 'over') {
        if (game.closesAt && now >= game.closesAt) {
            store(state).game = null;
            broadcast(state, d);
        } else {
            schedule(state, d);
        }
        return;
    }
    if (now >= game.endsAt) {
        advance(game, now);
        if (game.phase === 'over') reward(state, d, game);
        broadcast(state, d);
    }
    schedule(state, d);
}

function reward(state, d, game) {
    if (game.rewarded) return;
    game.rewarded = true;
    const stats = statsStore(state);
    for (const player of game.players) {
        const entry = stats[player.id] ||= { games: 0, wins: 0, town: 0, hollow: 0, wanderer: 0 };
        entry.games += 1;
        if (player.won) { entry.wins += 1; entry[ROLES[player.startRole].faction] += 1; }
    }
    state.extrasDirty = true;
    d.saveExtras?.(state)?.catch?.(() => {});
    for (const player of game.players) {
        const account = state.accounts.get(player.id);
        if (!account) continue;
        const amount = player.won ? WIN_XP : PLAY_XP;
        try { d.queueXpGift(state, account, { amount, from: 'Hollow Night', note: player.won ? 'You won a game of Hollow Night!' : 'Thanks for playing Hollow Night.' }); } catch {}
    }
    store(state).lastWinners = game.winners || [];
}

// ---- Routes --------------------------------------------------------------------------------

function current(state) {
    const game = store(state).game;
    if (!game) throw httpError(404, 'No game of Hollow Night right now.');
    return game;
}

async function overviewRoute(ctx) {
    if (ctx.request.method !== 'GET') return false;
    // Clear a finished game whose results have been up long enough, even if its timer was lost.
    const game = store(ctx.state).game;
    if (game?.phase === 'over' && game.closesAt && Date.now() >= game.closesAt) store(ctx.state).game = null;
    ctx.deps.sendJson(ctx.response, 200, view(ctx.state, ctx.account, ctx.deps));
    return true;
}

async function openRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const existing = store(state).game;
    if (existing && existing.phase !== 'over') throw httpError(409, 'A game is already running. Join that one, or wait for it to finish.');
    if (d.accountIsMuted?.(account)) throw httpError(403, 'You can’t start a game while muted.');
    const game = createGame(state, account);
    const body = await d.readJson(ctx.request).catch(() => ({}));
    const channel = typeof body.channel === 'string' && d.getChannel?.(state, body.channel) && d.canAccessChannel?.(state, body.channel, userId(account)) ? body.channel : '';
    if (channel) {
        game.channel = channel;
        d.postChannelMessage?.(state, channel, 'System', `🌘 **${account.username}** opened a game of **Hollow Night**, a murder mystery for ${MIN_PLAYERS}–${MAX_PLAYERS} players. Who can you trust?`, 'system', { mysteryId: game.id })?.catch?.(() => {});
    }
    schedule(state, d);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function joinRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    if (game.phase !== 'lobby') throw httpError(409, 'This game has already started.');
    if (playerOf(game, userId(account))) throw httpError(409, 'You’re already in this game.');
    if (game.players.length >= MAX_PLAYERS) throw httpError(409, 'The game is full.');
    game.players.push({ id: userId(account), name: account.username, alive: true });
    say(game, `👋 **${account.username}** joined (${game.players.length}/${MAX_PLAYERS}).`);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function leaveRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me) throw httpError(409, 'You’re not in this game.');
    if (game.phase === 'lobby') {
        game.players = game.players.filter(player => player !== me);
        if (!game.players.length) store(state).game = null;
        else {
            if (game.host === me.id) game.host = game.players[0].id;
            say(game, `🚪 **${me.name}** left.`);
        }
    } else if (game.phase !== 'over' && me.alive) {
        me.alive = false;
        me.diedHow = 'fled town';
        me.revealedAs = me.role;
        say(game, `🚪 **${me.name}** fled town. They were the **${ROLES[me.role].name}**.`);
        const result = checkWinner(game);
        if (result) { finishGame(game, result); reward(state, d, game); }
    }
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function startRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    if (game.phase !== 'lobby') throw httpError(409, 'This game has already started.');
    if (game.host !== userId(account)) throw httpError(403, 'Only the host can start the game.');
    if (game.players.length < MIN_PLAYERS) throw httpError(409, `You need at least ${MIN_PLAYERS} players.`);
    assignRoles(game, Object.fromEntries(game.players.map(player => [player.id, powers.pickedRole(state.accounts.get(player.id))])));
    say(game, `🎲 Roles are dealt to ${game.players.length} players. Check your role card, and trust no one.`);
    startNight(game);
    schedule(state, d);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function actRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me || !me.alive) throw httpError(403, 'Only living players can act.');
    if (game.phase !== 'night') throw httpError(409, 'You can only use your ability at night.');
    if (!canAct(game, me)) throw httpError(409, 'You have no ability to use tonight.');
    const body = await d.readJson(ctx.request);
    if (body.target === null) {
        delete game.actions[me.id];
    } else {
        const target = playerOf(game, String(body.target || '').toLowerCase());
        if (!validTarget(game, me, target)) throw httpError(400, 'You can’t pick that person.');
        game.actions[me.id] = target.id;
        // The Hollow's killers share one choice, and they can see it.
        if (isHollow(me) && ROLES[me.role].killer) {
            for (const member of alivePlayers(game)) {
                if (isHollow(member)) tell(game, member.id, `🩸 **${me.name}** wants to kill **${target.name}** tonight.`);
            }
        }
    }
    if (nightReady(game)) { game.endsAt = Math.min(game.endsAt, Date.now() + 1500); schedule(state, d); }
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function voteRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me || !me.alive) throw httpError(403, 'Only living players can vote.');
    if (game.phase !== 'day') throw httpError(409, 'Voting only happens during the day.');
    const body = await d.readJson(ctx.request);
    if (body.target === null) {
        delete game.votes[me.id];
    } else {
        const target = playerOf(game, String(body.target || '').toLowerCase());
        if (!target?.alive || target === me) throw httpError(400, 'You can’t vote for that person.');
        if (game.hushed?.has(me.id)) throw httpError(403, 'Your voice was stolen. You can’t vote today.');
        if (game.pardoned === target.id) throw httpError(409, `${target.name} was pardoned today.`);
        game.votes[me.id] = target.id;
        say(game, `🗳️ **${me.name}** votes for **${target.name}**.`);
    }
    const victim = tallyVotes(game);
    if (victim) {
        executePlayer(game, victim);
        const result = checkWinner(game);
        if (result) { finishGame(game, result); reward(state, d, game); } else startNight(game);
        schedule(state, d);
    }
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function pardonRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me?.alive || me.role !== 'magistrate' || game.phase !== 'day' || !(me.uses > 0) || game.pardoned) throw httpError(409, 'You can’t pardon anyone right now.');
    const body = await d.readJson(ctx.request);
    const target = playerOf(game, String(body.target || '').toLowerCase());
    if (!target?.alive) throw httpError(400, 'Pick someone who’s alive.');
    me.uses -= 1;
    game.pardoned = target.id;
    for (const [voter, choice] of Object.entries(game.votes)) if (choice === target.id) delete game.votes[voter];
    say(game, `📯 By order of the court, **${target.name}** is pardoned. Nobody can vote them out today.`);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function predictRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me?.alive || me.role !== 'doomsayer' || game.phase !== 'day') throw httpError(409, 'You can’t make a prediction right now.');
    const body = await d.readJson(ctx.request);
    const target = body.target === null ? null : playerOf(game, String(body.target || '').toLowerCase());
    if (body.target !== null && (!target?.alive || target === me)) throw httpError(400, 'Pick someone else who’s alive.');
    me.prediction = target?.id || null;
    if (target) tell(game, me.id, `☄️ You foresee that **${target.name}** will be voted out today.`);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function ringRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me?.alive || me.role !== 'bellringer' || game.phase !== 'day' || !(me.uses > 0)) throw httpError(409, 'You can’t ring the bell right now.');
    me.uses -= 1;
    game.lockdown = true;
    say(game, `🔔 **${me.name}** rang the town bell! Tonight every door stays shut.`);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function chatRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me) throw httpError(403, 'Join the game to talk in it.');
    if (d.accountIsMuted?.(account)) throw httpError(403, 'You’re muted.');
    const channel = chatChannel(game, me);
    if (!channel) throw httpError(409, game.hushed?.has(me.id) ? 'Your voice was stolen. You can’t talk today.' : 'It’s night. You can’t talk to anyone right now.');
    const body = await d.readJson(ctx.request);
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) throw httpError(400, 'Type something first.');
    const now = Date.now();
    if (now - (game.lastChat[me.id] || 0) < CHAT_GAP_MS) throw httpError(429, 'Slow down a little.');
    game.lastChat[me.id] = now;
    const prefix = channel === 'hollow' ? '🩸 ' : channel === 'dead' ? '👻 ' : channel === 'twins' ? '👯 ' : '';
    say(game, `${prefix}**${me.name}:** ${text.replace(/\*/g, '')}`, channel, me.id);
    broadcast(state, d);
    d.sendJson(ctx.response, 200, { ok: true });
    return true;
}

async function settingsRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    if (game.phase !== 'lobby') throw httpError(409, 'Settings can only change before the game starts.');
    if (game.host !== userId(account)) throw httpError(403, 'Only the host can change the settings.');
    const body = await d.readJson(ctx.request);
    if (body.speed !== undefined) {
        if (!SPEEDS[body.speed]) throw httpError(400, 'Pick fast, normal or slow.');
        game.settings.speed = body.speed;
        say(game, `⚙️ The host set the game speed to **${body.speed}**.`);
    }
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function diaryRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const me = playerOf(game, userId(account));
    if (!me) throw httpError(403, 'Join the game first.');
    if (!me.alive && game.phase !== 'lobby') throw httpError(409, 'The dead can’t write any more.');
    const body = await d.readJson(ctx.request);
    me.diary = String(body.text || '').replace(/\r/g, '').slice(0, DIARY_MAX);
    d.sendJson(ctx.response, 200, { ok: true, diary: me.diary });
    return true;
}

async function endRoute(ctx) {
    const { state, account, deps: d } = ctx;
    if (ctx.request.method !== 'POST') return false;
    const game = current(state);
    const developer = account.role === 'developer';
    if (game.host !== userId(account) && !developer) throw httpError(403, 'Only the host can close the game.');
    if (game.phase !== 'over' && game.phase !== 'lobby' && !developer) throw httpError(409, 'The game is still going.');
    clearTimeout(state.mystery.timer);
    store(state).game = null;
    broadcast(state, d);
    d.sendJson(ctx.response, 200, view(state, account, d));
    return true;
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/mystery')) return false;
    const routes = [
        [/^\/api\/mystery$/, overviewRoute],
        [/^\/api\/mystery\/open$/, openRoute],
        [/^\/api\/mystery\/join$/, joinRoute],
        [/^\/api\/mystery\/leave$/, leaveRoute],
        [/^\/api\/mystery\/start$/, startRoute],
        [/^\/api\/mystery\/act$/, actRoute],
        [/^\/api\/mystery\/vote$/, voteRoute],
        [/^\/api\/mystery\/ring$/, ringRoute],
        [/^\/api\/mystery\/pardon$/, pardonRoute],
        [/^\/api\/mystery\/predict$/, predictRoute],
        [/^\/api\/mystery\/chat$/, chatRoute],
        [/^\/api\/mystery\/end$/, endRoute],
        [/^\/api\/mystery\/settings$/, settingsRoute],
        [/^\/api\/mystery\/diary$/, diaryRoute]
    ];
    for (const [pattern, route] of routes) {
        if (!pattern.test(pathname)) continue;
        try {
            if (await route(ctx) !== false) return true;
            ctx.deps.sendJson(ctx.response, 405, { error: 'Method not allowed.' });
        } catch (error) {
            if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
            ctx.deps.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
        }
        return true;
    }
    ctx.deps.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

module.exports = {
    // The roles the dev power can pick from. Twins only come in pairs, so they're left out.
    pickableRoles: () => Object.entries(ROLES).filter(([id]) => id !== 'twin').map(([id, role]) => ({ id, name: role.name, icon: role.icon, faction: FACTIONS[role.faction].name })),
    dealPicked,
    ROLES,
    FACTIONS,
    MIN_PLAYERS,
    MAX_PLAYERS,
    roleList,
    createGame,
    assignRoles,
    resolveNight,
    tallyVotes,
    executePlayer,
    checkWinner,
    advance,
    startNight,
    view,
    leaderboard,
    handle,
    tick,
    store
};
