'use strict';

const chrome = require('./orbit-chrome.js');

// ---- Arena: ball battles and bounties -------------------------------------------------
// Two balls bounce around a square arena and use their abilities until one runs out of
// health. The server runs the whole fight up front and records it as frames, so every
// viewer sees the same fight and nobody can cheat by changing their browser.
//
// Bounties: a developer puts a bounty on someone. Everyone gets a wanted poster, and
// anyone who beats the wanted member with /challenge claims the XP.

const crypto = require('node:crypto');
const features = require('./features.js');
const powers = require('./orbit-powers.js');
const moreBalls = require('./orbit-balls.js');
const fusions = require('./orbit-fusions.js');
const duo = require('./orbit-duo.js');
const styles = require('./orbit-style.js');
const maps = require('./orbit-maps.js');

const ARENA_SIZE = 360;
const OVERSHIELD = 45;
const STEP = 1 / 60;
const RECORD_EVERY = 4; // 15 frames a second; the browser smooths between them
const MAX_SECONDS = 45;
const CHALLENGE_MS = 60 * 1000;
// A challenge can't be answered right away, so everyone else gets a moment to bet.
const ANSWER_WAIT_MS = 5 * 1000;
const CHALLENGE_COOLDOWN_MS = 30 * 1000;
const MAX_BATTLES_KEPT = 30;
const MIN_BOUNTY = 10;
const MAX_BOUNTY = 1000000;
const DEFAULT_BALL = 'blade';
// Squads: up to four members can team up against someone using a dev ball.
const SQUAD_SIZE = 4;
const SQUAD_HP = 150;
const SQUAD_POWER = 1.15;
const SQUAD_ARENA = 480; // squad fights get a bigger arena
const SQUAD_DEV_POWER = 1.5; // the dev ball hits 1.5x harder against a squad
const AEGIS_CAP = 18;
// Solo the Sinner (the developer's ball) gets a bigger, stronger squad to make it a fair fight.
const SQUAD_RULES = {
    default: { size: SQUAD_SIZE, hp: SQUAD_HP, power: SQUAD_POWER, devPower: SQUAD_DEV_POWER, arena: SQUAD_ARENA },
    solosinned: { size: 6, hp: 200, devHp: 700, power: 3.2, devPower: 0.5, arena: 560, maxSeconds: 150 },
    wil: { size: 6, hp: 180, devHp: 750, power: 2.7, devPower: 0.55, arena: 560, maxSeconds: 150 }
};
// Fused dev balls hit from every side at once, so the squad gets more help for every ball in one: its health and
// power, then the dev ball's. Solo and Zyl are far ahead of the rest, so a hybrid with both has a list of its own.
// Tuned on random mixes so a fight can go either way.
const FUSED_SQUADS = {
    usual: { 2: [206, 3.4, 700, 0.5], 3: [218, 3.75, 675, 0.47], 4: [230, 4.05, 650, 0.45], 5: [240, 4.4, 640, 0.44] },
    soloAndZyl: { 2: [290, 6.4, 570, 0.36], 3: [300, 7, 550, 0.35], 4: [345, 9.2, 500, 0.32], 5: [350, 9.6, 490, 0.31] }
};
function squadRules(ball) {
    if (BALLS[ball]?.hybridOf && BALLS[ball].devOnly) {
        const parts = BALLS[ball].hybrid;
        const [hp, power, devHp, devPower] = FUSED_SQUADS[parts.includes('solosinned') && parts.includes('zyl') ? 'soloAndZyl' : 'usual'][parts.length];
        return { size: 6, hp, power, devHp, devPower, arena: 560, maxSeconds: 150 };
    }
    return SQUAD_RULES[ball] || SQUAD_RULES.default;
}
// Raids: a party of musketeers fights through 4-10 enemy musketeers, one at a time, then General Grant.
const RAID_SIZE = 4;
const RAID_LOBBY_MS = 45 * 1000;
const RAID_PLAYER_HP = 60;
const RAID_ENEMY_HP = 30;
const RAID_ARENA = 480;
const RAID_MAX_SECONDS = 240;
const GENERAL_NAME = 'General Grant';
// Solo the Sinner's last stand: when it is actually beaten, the arena freezes for a
// cinematic, everyone is reborn at full health and a final battle rages for the
// length of the death song.
const DEATH_CINEMATIC = 5;      // seconds the freeze/rebuild cinematic holds
const DEATH_HP_PER_SECOND = 22; // Solo's health when it returns, per second of final battle (3000 for a 140s song)
// The final battle is paced to the song instead of anyone being unkillable: Solo starts
// out hard to hurt and holding back, and both ramp up so the fight comes to a head as
// the song ends. Anyone can fall at any point.
const DEATH_GUARD_START = 0.2;  // share of damage Solo takes at the start of the song...
const DEATH_GUARD_END = 1.0;    // ...and by the end
const DEATH_FURY_START = 0.3;   // share of damage Solo deals at the start of the song...
const DEATH_FURY_END = 0.8;     // ...and by the end
const DEATH_RESPAWN = 6;        // seconds before a fallen squad member rises again in the final battle
const DEATH_RESPAWN_HP = 0.6;   // share of health they come back with
const DEATH_SONG_MIN = 30;
const DEATH_SONG_CAP = 200;
const DEATH_SONG_DEFAULT = 140;

const BALLS = {
    blade: { name: 'Blade', icon: '🗡️', color: '#e5484d', contact: 4, blurb: 'A sword spins around it. Every hit makes it spin faster.' },
    thorn: { name: 'Thorn', icon: '🌵', color: '#30a46c', contact: 7, blurb: 'Spikes hurt on touch, and a third of the damage it takes bounces back.' },
    titan: { name: 'Titan', icon: '🪨', color: '#8b8d98', contact: 7, blurb: 'Grows with every hit it lands or takes. Bigger means heavier and harder-hitting.' },
    comet: { name: 'Comet', icon: '☄️', color: '#f76b15', contact: 3, blurb: 'Keeps getting faster, and hits harder the faster it goes.' },
    splitter: { name: 'Splitter', icon: '🫧', color: '#3e63dd', contact: 7, blurb: 'Getting hurt pops out mini balls that chase the enemy.' },
    medic: { name: 'Medic', icon: '➕', color: '#46a758', contact: 7, blurb: 'Heals a little every second.' },
    magnet: { name: 'Magnet', icon: '🧲', color: '#d6409f', contact: 10, blurb: 'Pulls the enemy in close for heavy body hits.' },
    bomber: { name: 'Bomber', icon: '💣', color: '#4a4a55', contact: 5, blurb: 'Drops bombs that blow up a second later.' },
    leech: { name: 'Leech', icon: '🦇', color: '#8e4ec6', contact: 8, blurb: 'Heals for some of every hit it lands.' },
    guardian: { name: 'Guardian', icon: '🛡️', color: '#e2a336', contact: 9, blurb: 'A bubble shield blocks everything for a moment every few seconds.' },
    archer: { name: 'Archer', icon: '🏹', color: '#12a594', contact: 4, blurb: 'Shoots arrows at the enemy.' },
    frost: { name: 'Frost', icon: '❄️', color: '#5eb1ef', contact: 9, blurb: 'Its hits freeze the enemy, and frozen enemies take extra damage.' },
    sapper: { name: 'Sapper', icon: '⛏️', color: '#b5651d', contact: 6, blurb: 'Buries mines as it rolls. They arm after a moment and blow up when an enemy rolls over them.' },
    boomerang: { name: 'Boomerang', icon: '🪃', color: '#d9822b', contact: 5, blurb: 'Throws a boomerang that hits on the way out and again on the way back.' },
    gambler: { name: 'Gambler', icon: '🎲', color: '#c2298a', contact: 8, blurb: 'Every bump rolls the dice: weak, normal or huge. Sometimes it hits the jackpot for triple damage.' },
    turtle: { name: 'Turtle', icon: '🐢', color: '#3d9a50', contact: 8, blurb: 'Hides in its shell every few seconds, taking far less damage and bouncing some back.' },
    grappler: { name: 'Grappler', icon: '🪝', color: '#6e56cf', contact: 7, blurb: 'Fires a hook that yanks the enemy in, then hits extra hard on the catch.' },
    tar: { name: 'Tar', icon: '🛢️', color: '#2b2b30', contact: 7, blurb: 'Leaves sticky tar puddles behind. Enemies stuck in tar crawl and take a little damage.' },
    // Twenty more, each with an ability of its own (orbit-balls.js).
    ...moreBalls.BALLS,
    // Developer-only balls: lots of health and several abilities at once.
    overlord: { name: 'Overlord', icon: '👑', color: '#f5b301', contact: 10, hp: 180, devOnly: true, abilities: ['blade', 'guardian', 'medic', 'leech'], blurb: 'Developer only. 180 health, a spinning sword, a bubble shield, healing and lifesteal.' },
    doomsday: { name: 'Doomsday', icon: '☢️', color: '#9be22d', contact: 10, hp: 370, devOnly: true, abilities: ['bomber', 'archer', 'magnet', 'thorn'], blurb: 'Developer only. 370 health, bombs, arrows, a magnet pull and spikes.' },
    phantom: { name: 'Phantom', icon: '👻', color: '#b8a6ff', contact: 9, hp: 280, devOnly: true, abilities: ['comet', 'frost', 'splitter', 'blade'], blurb: 'Developer only. 280 health, keeps speeding up, freezes, splits into minis and carries a sword.' },
    behemoth: { name: 'The Behemoth', icon: '👹', color: '#7b1f2a', contact: 9, hp: 3000, hidden: true, abilities: ['titan', 'thorn', 'bomber'], blurb: 'Boss of the week. Everyone chips away at it together.' },
    colossus: { name: 'Colossus', icon: '🗿', color: '#a1887f', contact: 12, hp: 250, devOnly: true, abilities: ['titan', 'thorn', 'medic', 'guardian'], blurb: 'Developer only. 250 health, grows huge, spiked, heals and shields itself.' },
    // Dev balls with abilities no other ball has.
    tempest: { name: 'Tempest', icon: '⚡', color: '#f5c400', contact: 9, hp: 420, devOnly: true, abilities: ['chain', 'static', 'dash'], blurb: 'Developer only. 420 health. Chain lightning that jumps between enemies, a static field that shocks anyone close, and a lightning-fast dash.' },
    inferno: { name: 'Inferno', icon: '🔥', color: '#ff4d1a', contact: 9, hp: 330, devOnly: true, abilities: ['trail', 'burn', 'nova'], blurb: 'Developer only. 330 health. Leaves a trail of fire, sets enemies burning on every hit, and blasts out a ring of fire that knocks them back.' },
    overclock: { name: 'Overclock', icon: '🦾', color: '#00d5ff', contact: 9, hp: 320, devOnly: true, abilities: ['reflex', 'whip', 'redline'], blurb: 'Developer only. 320 health. A cyber implant that kicks in a reflex boost (it speeds up while everyone else slows down), an electric whip that lashes from range, and a redline mode that hits much harder once it drops below 40% health.' },
    dreadnought: { name: 'Dreadnought', icon: '🤖', color: '#6b7280', contact: 13, hp: 360, devOnly: true, abilities: ['plating', 'rockets', 'slam'], blurb: 'Developer only. 360 health. A walking tank: heavy plating takes a third off every hit and can’t be frozen or stunned, homing rockets blow up on whatever they hit, and a ground slam stuns everyone nearby.' },
    // Raid fighters: nobody can pick these, they only show up in raids.
    musketeer: { name: 'Musketeer', icon: '💂', color: '#2f4f8f', contact: 2, hidden: true, abilities: ['musket', 'bayonet'], blurb: 'Raid only. A musket that fires every 6 seconds for 20–30 damage, and a bayonet that reaches a bit farther than a sword for 10.' },
    general: { name: 'General Grant', icon: '🎖️', color: '#7a5c2e', contact: 4, hp: 100, devOnly: true, abilities: ['revolver', 'bayonet'], blurb: 'Developer only, and the raid boss. 100 health (80–120 in raids), a revolver that fires every 8 seconds for 20–40 damage, and a bayonet that reaches past a sword for 10.' },
    drone: { name: 'MAXTAC Drone', icon: '🛸', color: '#39d0ff', contact: 2, hp: 50, hidden: true, abilities: ['dronegun'], blurb: 'MAXTAC backup. A small gun drone that fires bursts at the cyberpsycho.' },
    nemesis: { name: 'Nemesis', icon: '☠️', color: '#c81d25', contact: 17, hp: 9999, hidden: true, abilities: ['rockets', 'slam', 'bomber'], blurb: 'Training only. An unkillable bot that hits like a truck — nothing you do can dent it. Last as long as you can.' },
    // The strongest dev balls: four apiece, with abilities nothing else has.
    singularity: { name: 'Singularity', icon: '🕳️', color: '#6e56cf', contact: 10, hp: 520, devOnly: true, abilities: ['well', 'meteor', 'horizon'], blurb: 'Developer only. 520 health. Opens black holes that drag enemies in and crush them, calls down meteors where enemies are heading, and slows anyone who gets close.' },
    hydra: { name: 'Hydra', icon: '🐉', color: '#2fbf71', contact: 11, hp: 440, devOnly: true, abilities: ['venom', 'spit', 'regrow'], blurb: 'Developer only. 480 health. Every hit stacks poison, it spits three acid globs at a time, and three times a fight it regrows: healing, growing bigger and hitting harder.' },
    chronos: { name: 'Chronos', icon: '⏳', color: '#d4a72c', contact: 10, hp: 540, devOnly: true, abilities: ['timestop', 'afterimage', 'deflect', 'sands'], blurb: 'Developer only. 500 health. Stops time for every enemy, leaves echoes of itself that hurt to touch, sends arrows, bullets and rockets back where they came from, and drains health from anyone nearby.' },
    solosinned: { name: 'Solo the Sinner', icon: '😈', color: '#8b0a1a', contact: 12, hp: 1200, devOnly: true, abilities: ['sinshift', 'brand', 'shackle', 'tithe', 'sinhaste', 'hellbolt', 'leechaura', 'lure', 'envyhex', 'devilsdeal', 'scythe', 'bloodrain', 'wrathnova', 'crimsondash', 'wrathfury', 'bloodlance', 'hellchains', 'infernopillar', 'crescendo', 'penance', 'hellcross', 'unbound', 'apocalypse', 'soulharvest', 'judgment', 'gavel', 'verdict', 'purgatory', 'deathphase', 'lastbreath', 'requiem', 'blacksun', 'gravehands', 'doppel', 'bloodmoon', 'rift', 'siphon', 'deathbell', 'undying'], blurb: 'The developer’s own ball. 1200 health, three phases with nine abilities each, and a death phase with a whole kit of its own. Phase I, Temptation: brands that burst, shackles, a tithe, sin-haste, homing hellfire, a life-leeching aura, a golden lure that drags foes in before it bursts, a hex of envy that weakens their hits, and the devil’s deal (usually a curse). Phase II, Wrath: a crimson scythe, blood rain, a shockwave nova, a burning charge, a triple blood lance, heavier blows, hellchains that bind foes together and burn them, eruptions of inferno pillars, and a crescendo that turns every hit it takes into a storm of blades. Phase III, Judgment: four spinning beams, a shockwave of stored pain, apocalyptic meteors, a soul-draining aura, unbound body hits, judgment, a gavel that slams the strongest foe, a verdict on anyone close to death, and a ring of purgatory fire that walls everyone in. And when it is finally beaten, it rises once more for a final battle that lasts the whole death song: eight phantom greatswords circle it, a black sun collapses on the whole arena, grave hands burst from the floor, shadow doubles tear across the field, blood-moon crescents spiral out, abyssal rifts split the arena, soul-siphon obelisks drain the living, a death knell slows everyone it passes, and once, it simply refuses to fall.' },
    wil: { name: 'Wil', icon: '🗡️', color: '#9e0f1f', contact: 12, hp: 1000, devOnly: true, abilities: ['wilshift', 'wilblades', 'risingblades', 'redstar', 'bloodgrapple', 'gridlasers', 'wilevade', 'blazeborder', 'futilegrab', 'fireburst', 'brimstonedash', 'bloodward', 'enraged', 'hellcircle', 'unyielding'], blurb: 'Developer only. 1000 health, three phases and a death phase, with swords that orbit it the whole fight: two in Phase I, four in Phase II, six in Phase III and eight at the end. Phase I, It shall begin: swords rise from the ground and ricochet around the arena, a red star bursts out of it and leaves everyone it catches slowed or burning (pure luck which), a blood grapple that reels it in to stab a foe, healing it and giving it a blood shield, crimson lasers that split the arena horizontally and vertically, and a rare evade that dodges a hit and dashes off. Phase II, Test your might: the arena border catches fire and burns anyone who touches it, it dashes off, says \u201cFutile.\u201d, grabs a random foe, drags them into the nearest wall and stabs them for a big heal, and it roots itself and erupts in fire, hurting itself to burst everyone back and gain a burst of speed. Phase III, All shall be rendered to pieces: three-burst dashes that leave a trail of burning brimstone, a blood shield that grows on its own (and speed that builds while the shield is down), a permanent rage that trades defense for damage, and red circles that set the arena ablaze. And when it is finally beaten, a sword drives through it, and it rises for one last battle that lasts the whole death song: everything from every phase at once, with eight swords.' },
    zyl: { name: 'Zyl the Sword Master', icon: '⚔️', color: '#5b8def', contact: 14, hp: 720, devOnly: true, abilities: ['katanas', 'airslash', 'parry', 'resolve', 'frenzy', 'bladestorm', 'bladedash', 'vorpal'], blurb: 'Developer only. 720 health and a master of the blade. Four katanas circle it and cut anything they touch (seven in a frenzy). It throws crescent wind slashes, every few seconds it bladedashes straight through a foe, and every few seconds it parries: a perfect block that cuts back at the attacker. A bladestorm erupts from it on a timer, flinging eight slashes out in every direction. Its blade is vorpal — a cut finishes anyone nearly down. Below half health it steels itself (takes a third less, hits far harder). Below 40% it enters a frenzy: more katanas, slashing twice as fast.' },
    omega: { name: 'Omega', icon: '✴️', color: '#ff2e63', contact: 11, hp: 560, devOnly: true, abilities: ['laser', 'overshield', 'execute'], blurb: 'Developer only. 560 health. Sweeps a tracking laser beam, carries an overshield that soaks damage and recharges, and finishes off any enemy below 15% health in one hit.' },
    eclipse: { name: 'Eclipse', icon: '🌑', color: '#5b3f99', contact: 10, hp: 390, devOnly: true, abilities: ['blink', 'shards', 'rewind'], blurb: 'Developer only. 390 health. Teleports behind its target, has three shards orbiting it, and cheats death once by rewinding to 60% health.' },
    erebus: { name: 'Erebus', icon: '🌌', color: '#4c2a8f', contact: 10, hp: 620, devOnly: true, abilities: ['erebusshift', 'gravitypulse', 'solarflare', 'orbitbreaker', 'starfragment', 'nebulaveil', 'constellationlock', 'supernova', 'eventhorizon', 'photondash', 'meteorswarm', 'quantumsplit', 'timedilation'], blurb: 'Developer only. 620 health, a cosmic boss in two phases. Phase I, Stellar Instability: a gravity pulse that drags everyone in, solar-flare shockwaves, an orbit breaker that scrambles a ball’s movement, ricocheting star fragments, a nebula veil that slows anyone inside, and a constellation lock that calls down a beam on a marked spot. At half health it collapses into a dense core. Phase II, Supernova Ascendant: huge supernova blasts, a black-hole event horizon, a photon dash that leaves a trail of light, meteor swarms, quantum-split clones and a time-dilation field that slows everyone caught in it.' },
    indigo: { name: 'Indigo Demise', icon: '🔷', color: '#1b2a78', contact: 9, hp: 1150, devOnly: true, abilities: ['indigoshift', 'glacialguard', 'bluescythe', 'icelance', 'cobaltring', 'blizzard', 'demisechain', 'frostmist'], blurb: 'Developer only. 1150 health across three phases, and it shrugs off a fifth of every hit while above half health. Blue Sovereign: spinning blue scythes and a heavy ice lance that pierce and freeze. Cobalt Wrath: a frost ring pulses out and a blizzard of homing ice shards rains down. Final Stand: chains drag enemies in, a freezing aura drains them and mends it, and every phase shift blasts everyone back in cold.' },
    gridlock: { name: 'Gridlock', icon: '🕹️', color: '#a21caf', contact: 7, hp: 450, devOnly: true, abilities: ['gridshift', 'chasecars', 'neonaura', 'floorgrid', 'sweeplaser', 'glitchfreeze', 'bullethell'], blurb: 'Developer only. 450 health in two phases. Overdrive: mini cars peel off and chase, a purple-pink aura burns anything close, and the floor lights up in squares that explode. Meltdown: sweeping laser crosses, a glitch that freezes and shakes enemies in place, and bullet storms in rings, spirals and lines.' },
    malgor: { name: 'Malgor the Dread', icon: '👁️', color: '#6b1220', contact: 11, hp: 820, devOnly: true, abilities: ['malgorcore', 'weightmalice', 'shocksmash', 'eyelock', 'dominion'], blurb: 'Developer only. 820 health. A dread tyrant, impossibly heavy: a gravity well drags enemies in while it bears down on its target. Its shockwave smash shatters shields, slows and flings enemies far; its burning eye locks a target and scrambles their steering; and its dominion chains up to three enemies, then slings them violently outward. Its one flaw: overheat its core with a missed smash and it turns unstable, taking far more damage.' },
    sable: { name: 'Sable', icon: '🦾', color: '#16e0bd', contact: 8, hp: 340, devOnly: true, abilities: ['overclock', 'revolver2', 'burstpistol', 'scattergun', 'smartgun', 'monowire', 'secondheart', 'cyberskeleton'], blurb: 'Developer only. 340 health, a Night City edgerunner. Overclock kicks in every few seconds — it blurs into afterimages and moves at double speed. Its heavy revolver lands a slow, hard shot; its machine pistol spits a burst of lock-on rounds; its smartgun empties a volley of homing rounds; its scattergun blasts a spread of pellets that leave bleed; and a monowire whips the nearest foes and slows them. A subdermal second heart revives it once, mid-fight, with a blast that throws everyone back. One roll at the start of each fight: it either glitches out for a moment, or jacks into a chrome skeleton — healed up, faster, and firing twice as quick.' },
    lovefool: { name: 'Lovefool', icon: '💘', color: '#ff6fae', contact: 5, hp: 300, devOnly: true, abilities: ['blinkaway', 'mend', 'heartspikes', 'heartburst'], blurb: 'Developer only. 300 health, a heartbreaker that never lets you close. Every few seconds it blinks away from whoever it is fighting, it mends itself a little over time, and it fires lock-on heart spikes that chase their target. When cornered it bursts a ring of hearts that knocks everyone back.' },
    prism: { name: 'Prism', icon: '🌈', color: '#9b5de5', contact: 8, hp: 420, devOnly: true, abilities: ['prismbeam', 'prismshield', 'prismraid', 'spectrum'], blurb: 'Developer only. 420 health, pure light. Its prism beam sweeps a rainbow laser across the arena; its refract shield flares every so often to bounce incoming attacks straight back; and its prism raid rains blinding light beams from above. Below half health it splits into the full spectrum and hits harder. (Meant for fights against Solo the Sinner.)' },
    emberflux: { name: 'Emberflux', icon: '🔥', color: '#ff4d2e', contact: 6, hp: 300, devOnly: true, abilities: ['emberorbit', 'flameshot', 'pyredrain', 'cinderfield'], blurb: 'Developer only. 300 health, wreathed in eternal flames. Rings of fire orbit it and loose at enemies; a flame that hits poisons its target, heals Emberflux and saps the victim’s damage the more it stacks; a flame that misses pools on the ground, burning anyone who rolls through it. The longer a fight runs, the more its fire wears the enemy down.' }
};

function abilitiesOf(type) {
    return new Set(BALLS[type]?.abilities || [type]);
}

// Arena hazards: one a day for ordinary fights (and tournaments), picked from the date so
// everyone gets the same one, or set by a developer from the event director.
const HAZARDS = {
    calm: { name: 'Calm arena', icon: '🏟️', blurb: 'No hazards today. Just you and your ball.' },
    lava: { name: 'Lava floor', icon: '🌋', blurb: 'Two pools of lava sit in the arena. Roll through one and you burn.' },
    zerog: { name: 'Low gravity', icon: '🪐', blurb: 'Everything floats. Every ball moves 30% faster and bounces harder.' },
    shrink: { name: 'Closing walls', icon: '🧱', blurb: 'From 12 seconds in, the walls close in. Nowhere to run.' },
    storm: { name: 'Lightning storm', icon: '⛈️', blurb: 'Lightning strikes the arena every few seconds. Watch for the warning ring.' },
    bumpers: { name: 'Pinball bumpers', icon: '🎯', blurb: 'Three bumpers fling anything that hits them, with a burst of speed.' }
};
const HAZARD_IDS = Object.keys(HAZARDS);
const HAZARD_ROTATION = ['lava', 'storm', 'zerog', 'calm', 'shrink', 'bumpers'];
function hazardOfDay(now = Date.now()) {
    const day = Math.floor(now / 86400000);
    return HAZARD_ROTATION[(day * 7 + 3) % HAZARD_ROTATION.length];
}
function hazardStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.arenaHazard)) plus.arenaHazard = {};
    return plus.arenaHazard;
}
// Today's hazard: a developer's override while it lasts, or the daily pick.
function currentHazard(state, now = Date.now()) {
    const override = state?.extras?.plus ? hazardStore(state) : null;
    if (override && HAZARDS[override.id] && Number(override.until) > now) return { id: override.id, until: Number(override.until), forced: true };
    const until = (Math.floor(now / 86400000) + 1) * 86400000;
    // Every other day it's one that members built and voted for (orbit-maps.js).
    const map = maps.mapOfDay(state, now);
    return map ? { id: 'map', map, until, forced: false } : { id: hazardOfDay(now), until, forced: false };
}
// Where a fight happens: the arena someone picked for it, or today's.
function stageFor(state, now = Date.now(), chosen = null) {
    if (chosen) return { map: chosen };
    const { id, map } = currentHazard(state, now);
    return map ? { map } : { hazard: id };
}
// Nobody should win because of which side of a lopsided map they started on.
const fairMap = map => (crypto.randomInt(2) ? maps.mirrored(map) : map);
const stageInfo = (id, map = null) => (id === 'map' && map
    ? { name: map.name, icon: '🏗️', blurb: `Built by ${map.by}.`, map }
    : HAZARDS[id]);
function setHazardOverride(state, id, until) {
    if (!HAZARDS[id]) throw httpError(400, 'Pick one of the arena hazards.');
    const store = hazardStore(state);
    store.id = id;
    store.until = Math.max(Date.now(), Number(until) || 0);
    return currentHazard(state);
}
function hazardView(state, now = Date.now()) {
    const hazard = currentHazard(state, now);
    const info = stageInfo(hazard.id, hazard.map);
    return {
        id: hazard.id, until: hazard.until, forced: hazard.forced, ...info,
        ...(hazard.map ? { blurb: `Built by ${hazard.map.by} and voted in by ${hazard.map.votes} members.` } : {})
    };
}

// Hybrid balls: two to five ordinary balls fused in the Colosseum's fusion lab. Each keeps one
// ability from every ball in it. Babies hatched from ball eggs are stored the same way. They live
// in storage and are put back into BALLS on load, and a scrapped hybrid stays registered (retired)
// so old replays of it still play.
const HYBRID_ID = /^hy-[a-f0-9]{6}$/;
const HYBRID_HP = 64;
const MAX_FUSED = 5;
// More abilities hit harder, so each extra ball fused in costs a little health and punch.
const FUSED_STATS = { 1: { hp: 92, power: 1 }, 2: { hp: HYBRID_HP, power: 1 }, 3: { hp: 59, power: 0.85 }, 4: { hp: 56, power: 0.77 }, 5: { hp: 52, power: 0.71 } };
const NORMAL_BALLS = () => Object.keys(BALLS).filter(id => !BALLS[id].devOnly && !BALLS[id].hidden && !BALLS[id].exclusive && !BALLS[id].abilities);
const hybridParts = item => (Array.isArray(item.parts) && item.parts.length ? item.parts : [item.a, item.b]);
function hybridStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.hybrids)) plus.hybrids = {};
    if (!Array.isArray(plus.hybrids.items)) plus.hybrids.items = [];
    return plus.hybrids;
}
function hybridBall(item) {
    const parts = hybridParts(item);
    const names = parts.map(id => BALLS[id].name);
    // A hybrid with a dev ball in it counts as a dev ball everywhere, and has that ball's whole kit.
    const dev = parts.some(id => BALLS[id].devOnly);
    const list = names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return {
        name: item.name, icon: item.icon, color: item.color, contact: item.contact, hp: item.hp || HYBRID_HP, fusedPower: item.power || 1,
        hidden: true, hybridOf: item.owner, hybrid: parts, retired: Boolean(item.retired), devOnly: dev || undefined, abilities: [...new Set([...parts.flatMap(id => [...abilitiesOf(id)]), ...(fusions.SECRETS[item.secret] ? [fusions.SECRETS[item.secret].ability] : [])])], egg: item.egg || undefined,
        // A secret fusion: it has an ability on top of the ones its balls brought (orbit-fusions.js).
        secret: fusions.SECRETS[item.secret] ? item.secret : undefined,
        blurb: item.egg
            ? `Hatched from an egg made by ${item.egg.parents.join(' and ')}. It has the ${list} ${names.length < 2 ? 'trait' : 'traits'}.`
            : dev ? `A dev hybrid fused from ${list} by ${item.ownerName || item.owner}. It fights with everything they can do.`
            : `A hybrid fused from ${list} by ${item.ownerName || item.owner}. ${parts.map(id => BALLS[id].blurb).join(' ')}`
    };
}
function ensureHybrids(state) {
    if (!state?.extras?.plus) return;
    const store = hybridStore(state);
    for (const item of store.items) {
        if (!plainObject(item) || !HYBRID_ID.test(item.id)) continue;
        const current = BALLS[item.id];
        if (current && current.retired === Boolean(item.retired) && current.name === item.name) continue;
        if (!hybridParts(item).every(id => BALLS[id] && !BALLS[id].hybridOf)) continue;
        BALLS[item.id] = hybridBall(item);
    }
}

// Only developers, and the people a developer has picked, can put dev balls in the fusion lab.
const canFuseDev = account => account?.role === 'developer' || account?.fuseDev === true;
// Every ball this member can fuse: the ordinary ones, plus the dev balls they have if they were picked for it.
const fusableBalls = account => [...NORMAL_BALLS(), ...(canFuseDev(account) ? Object.keys(BALLS).filter(id => BALLS[id].devOnly && !BALLS[id].hidden && canUseBall(account, id)) : [])];

// Dev balls are for developers, plus anyone a developer has given that ball to.
function canUseBall(account, id) {
    // A crafted hybrid belongs to whoever fused it, until they scrap it.
    if (BALLS[id]?.hybridOf) {
        if (!account || BALLS[id].retired || BALLS[id].hybridOf !== account.username?.toLowerCase()) return false;
        // One made with dev balls also needs its owner to still be allowed to fuse them, and to still have them.
        return !BALLS[id].devOnly || (canFuseDev(account) && BALLS[id].hybrid.every(part => canUseBall(account, part)));
    }
    if (!BALLS[id] || BALLS[id].hidden) return false;
    // Given out once and never sold, so it's kept with the balls this member was handed.
    if (BALLS[id].exclusive) return ['developer', 'codev'].includes(account?.role) || (Array.isArray(account?.devBalls) && account.devBalls.includes(id));
    if (!BALLS[id].devOnly || account?.role === 'developer' || account?.role === 'codev') return true;
    return Array.isArray(account?.devBalls) && account.devBalls.includes(id);
}

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function userId(account) {
    return account.username.toLowerCase();
}

function roster(account = null, all = false, include = null) {
    return Object.entries(BALLS)
        .filter(([id, ball]) => ball.hybridOf
            ? (all === 'hybrids' || include?.has(id) || (!ball.retired && account && canUseBall(account, id)))
            : all || (!ball.hidden && ((!ball.devOnly && !ball.exclusive) || canUseBall(account, id))))
        .map(([id, ball]) => ({ id, ...ball, abilities: [...abilitiesOf(id)], hp: ball.hp || 80, granted: Boolean(ball.devOnly && !ball.hybridOf && account && !['developer', 'codev'].includes(account.role)) }));
}

// A small seeded random number generator, so a fight can be replayed from its seed.
function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function segmentDistance(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function bladeEnds(ball) {
    const cos = Math.cos(ball.angle);
    const sin = Math.sin(ball.angle);
    return [ball.x + cos * ball.r, ball.y + sin * ball.r, ball.x + cos * (ball.r + 46), ball.y + sin * (ball.r + 46)];
}

// Runs a whole fight and returns its frames and the winning side (0 or 1).
// Each side is a list of balls: { type, hp, power }. Most fights are one ball a side;
// a squad fight puts up to four on the challengers' side.
// Every ability cooldown clock, ticked once per step for each fighter.
const TIMER_KEYS = ['guardian', 'bomber', 'archer', 'chain', 'static', 'dash', 'trail', 'nova', 'blink', 'burn', 'reflex', 'whip', 'rockets', 'slam', 'well', 'meteor', 'spit', 'timestop', 'afterimage', 'sands', 'laser', 'decree', 'phase', 'barrage', 'mines', 'boomerang', 'shell', 'hook', 'tar', 'airslash', 'parry', 'bladestorm', 'bladedash', 'shackle', 'tithe', 'scythe', 'bloodrain', 'penance', 'hellbolt', 'wrathnova', 'crimsondash', 'bloodlance', 'apocalypse', 'soulharvest', 'gravitypulse', 'solarflare', 'orbitbreaker', 'starfragment', 'nebulaveil', 'constellationlock', 'supernova', 'eventhorizon', 'photondash', 'meteorswarm', 'timedilation', 'dronegun', 'bluescythe', 'cobaltring', 'demisechain', 'chasecars', 'floorgrid', 'sweeplaser', 'glitchfreeze', 'bullethell', 'shocksmash', 'eyelock', 'dominion', 'lure', 'envyhex', 'devilsdeal', 'hellchains', 'infernopillar', 'crescendo', 'gavel', 'verdict', 'purgatory', 'blacksun', 'gravehands', 'doppel', 'bloodmoon', 'rift', 'siphon', 'deathbell', 'overclock', 'revolver2', 'burstpistol', 'scattergun', 'smartgun', 'monowire', 'icelance', 'blizzard', 'cyberskeleton', 'blinkaway', 'mend', 'heartspikes', 'heartburst', 'prismbeam', 'prismshield', 'prismraid', 'flameshot', 'emberorbit', 'cinderfield', 'risingblades', 'redstar', 'bloodgrapple', 'gridlasers', 'wilevade', 'futilegrab', 'fireburst', 'brimstonedash', 'hellcircle'];
// Clocks named differently from the ability that uses them.
const TIMER_OWNER = { mines: 'sapper', shell: 'turtle', hook: 'grappler' };
// A fighter's clocks all exist from the start, so the object keeps one fast shape.
const freshTimers = () => { const timers = { gun: 0, poisonTick: 0, burnTick: 0 }; for (const key of TIMER_KEYS) timers[key] = 0; return timers; };

function simulateFight(sides, seed = crypto.randomInt(2 ** 31), { size: ARENA_SIZE_OPTION = ARENA_SIZE, maxSeconds = MAX_SECONDS, deathSong, deathSongs, hazard: hazardId = null, map = null, favor = null, duo: pairs = false } = {}) {
    const SIZE = ARENA_SIZE_OPTION;
    const random = seededRandom(seed);
    // The hazard gets its own random stream, so it never changes how the balls themselves roll.
    const hazard = map ? 'map' : HAZARDS[hazardId] && hazardId !== 'calm' ? hazardId : null;
    const land = map ? maps.terrain(map, SIZE) : null;
    const hazardRandom = seededRandom((seed ^ 0x5bd1e995) >>> 0);
    const balls = [];
    sides.forEach((members, team) => {
        members.forEach((member, slot) => {
            const type = member.type;
            const heading = random() * Math.PI * 2;
            const has = abilitiesOf(type);
            const speed = (has.has('comet') ? 170 : has.has('plating') ? 165 : 210) * (member.speed || 1);
            const hp = member.hp || BALLS[type].hp || 80;
            const y = members.length === 1 ? SIZE / 2 + (random() - 0.5) * 100 : land ? maps.startY(slot, SIZE) : ((slot + 0.5) / members.length) * SIZE;
            balls.push({
                index: balls.length, team, type, has, power: (member.power || 1) * (BALLS[type].fusedPower || 1), timers: freshTimers(), tickKeys: TIMER_KEYS.filter(key => has.has(TIMER_OWNER[key] || key)),
                x: land ? maps.startX(team, SIZE) : team === 0 ? 90 : SIZE - 90, y,
                vx: Math.cos(heading) * speed, vy: Math.sin(heading) * speed,
                speed, r: members.length > 2 ? 26 : 30, hp, maxHp: hp,
                angle: random() * Math.PI * 2, spin: 4.5 * (random() < 0.5 ? -1 : 1),
                shieldUntil: 0, frozenUntil: 0, splitReady: 0, bladeReady: 0, flash: false,
                burnUntil: 0, burnBy: null, fireReady: 0, dashUntil: 0, rewound: false, rewindAt: -9, reflexUntil: 0, stunnedUntil: 0,
                shardReady: {}, poisonStacks: 0, poisonUntil: 0, poisonBy: null, laserUntil: 0, laserAngle: 0,
                overshield: has.has('overshield') ? OVERSHIELD : 0, overshieldReady: 0, regrowLeft: has.has('regrow') ? [0.6, 0.35, 0.15] : [],
                phaseUntil: 0, phaseHit: new Set(), moonAngle: 0, moonReady: {}, katanaAngle: 0, katanaReady: {}, parryUntil: 0,
                sinPhase: 1, reborn: false, shiftUntil: 0, brands: 0, shackled: null, shackleUntil: 0, shackleTick: 0, shackleLine: null, penanceStore: 0, crossAngle: 0, crossReady: {}, crossLine: null,
                hexedUntil: 0, rage: 0, undyingUsed: false, requiemAngle: 0, requiemReady: {}, requiemRing: null, crescentSpin: 0, moonBurst: 0, moonTick: 0,
                shellUntil: 0, hookedBoostUntil: 0, tarredUntil: 0, tarReady: 0,
                // Erebus: two cosmic phases, a movement scramble and one quantum split.
                erebusPhase: 1, scrambleUntil: 0, scrambleDir: 0, quantumUsed: false, slowedUntil: 0, slowFactor: 1,
                indigoPhase: 1, gridPhase: 1, auraTick: 0, heat: 0, unstableUntil: 0, dominionUntil: 0, dominionHeld: [],
                // Sable's one-time chrome roll, and a reflect flash for Prism.
                skeleton: false, skeletonRolled: false, overclockUntil: 0, reflectUntil: 0, secondHeartUsed: false,
                // Wil: phases, blood shield, a fire haste, a root while it charges, grabs, grapples and dash bursts.
                wilPhase: 1, bloodShield: 0, wardBrokenAt: -9, hasteUntil: 0, rootedUntil: 0, burstAt: 0, rush: 1,
                grab: null, grabbing: null, grapple: null, dashBursts: 0, nextBurstAt: 0, brimUntil: 0, brimReady: 0,
                wilSwords: null, wilSwordAngle: 0, wilSwordReady: {}, borderFx: null,
                // Arena hazards: lava burns on a clock, and a bumper gives a quick burst of speed.
                hazardReady: 0, bumpUntil: 0, portalFrom: null, portalReady: 0,
                // Set when it bounces off a wall this step, and while a Frog is in the air.
                walled: false, airUntil: 0, kit: null,
                // Mid combo move in a 2v2 (orbit-duo.js moves it), and a secret fusion's clocks.
                comboUntil: 0, secret: null,
                // The Nemesis practice bot: can't be hurt, just there to be survived.
                invincible: Boolean(member.invincible),
                // Raid enemies wait off the field and come in one at a time.
                waiting: Boolean(member.reserve)
            });
        });
    });
    const objects = []; // arrows, bombs, explosions, minis, sparks, lightning, fire, novas, puffs
    const frames = [];
    const contactReady = new Map();
    let hits = [];
    let time = 0;
    let winner = null;
    let kit = null; // what the newer balls do (orbit-balls.js), if any are in this fight
    let secretKit = null; // what secret fusions do (orbit-fusions.js), same idea
    let duoKit = null; // combo moves, in a 2v2 (orbit-duo.js)
    const kitOf = kind => (kind >= 140 ? duoKit : kind >= 120 ? secretKit : kit);
    // A death-phase rebirth (Solo the Sinner, Wil): armed when that ball is in the fight and has a death song set.
    const deathKit = ball => ball.has.has('deathphase') || ball.has.has('unyielding');
    const songFor = ball => (deathSongs && deathSongs[ball.type]) || (ball.has.has('deathphase') ? deathSong : null);
    const deathArmed = balls.some(ball => deathKit(ball) && songFor(ball));
    let deathType = null;
    let reborn = false;
    let deathMark = null;
    let finalStart = null;          // when the final battle began
    let finalLen = 0;               // how long it runs (the rest of the song)
    let sinnerTeam = null;          // Solo's side; everyone else respawns in the final battle

    const alive = ball => ball.hp > 0 && !ball.waiting;
    // Solo the Sinner fights in three phases: above 66% health, 66-33%, and below 33%.
    const sinPhase = ball => !ball.has.has('sinshift') ? 0 : ball.reborn ? 4 : ball.hp > ball.maxHp * 0.66 ? 1 : ball.hp > ball.maxHp * 0.33 ? 2 : 3;
    // Erebus fights in two phases: Stellar Instability above half health, Supernova Ascendant below.
    const erePhase = ball => !ball.has.has('erebusshift') ? 0 : ball.hp > ball.maxHp * 0.5 ? 1 : 2;
    const indigoPhaseOf = ball => !ball.has.has('indigoshift') ? 0 : ball.hp > ball.maxHp * 0.684 ? 1 : ball.hp > ball.maxHp * 0.368 ? 2 : 3;
    const gridPhaseOf = ball => !ball.has.has('gridshift') ? 0 : ball.hp > ball.maxHp * 0.5 ? 1 : 2;
    // Wil: It shall begin above 66%, Test your might to 33%, All shall be rendered to pieces below, then its death phase.
    const wilPhaseOf = ball => !ball.has.has('wilshift') ? 0 : ball.reborn ? 4 : ball.hp > ball.maxHp * 0.66 ? 1 : ball.hp > ball.maxHp * 0.33 ? 2 : 3;
    const wilOn = (ball, n) => { const phase = wilPhaseOf(ball); return phase === n || phase === 4; };
    // Which phase any phased boss is in (0 for everyone else), so the viewer can name it.
    const phaseNo = ball => sinPhase(ball) || erePhase(ball) || indigoPhaseOf(ball) || gridPhaseOf(ball) || wilPhaseOf(ball);
    const between = (low, high) => low + random() * (high - low);
    // Hazard layout: lava pools and bumpers sit away from where the balls start.
    const hazardBetween = (low, high) => low + hazardRandom() * (high - low);
    const pools = [];
    const bumpers = land ? land.bumpers : [];
    const storms = [];
    let stormNext = hazard === 'storm' ? 2.2 : Infinity;
    let inset = 0;
    if (hazard === 'lava') {
        for (let tries = 0; pools.length < 2 && tries < 40; tries++) {
            const pool = { x: hazardBetween(SIZE * 0.4, SIZE * 0.6), y: hazardBetween(SIZE * 0.2, SIZE * 0.8), r: hazardBetween(SIZE * 0.1, SIZE * 0.125) };
            if (pools.every(other => Math.hypot(other.x - pool.x, other.y - pool.y) > other.r + pool.r + 20)) pools.push(pool);
        }
    } else if (hazard === 'bumpers') {
        for (let tries = 0; bumpers.length < 3 && tries < 60; tries++) {
            const bumper = { x: hazardBetween(SIZE * 0.38, SIZE * 0.62), y: hazardBetween(SIZE * 0.16, SIZE * 0.84), r: 17 };
            if (bumpers.every(other => Math.hypot(other.x - bumper.x, other.y - bumper.y) > 80)) bumpers.push(bumper);
        }
    }
    // Mid jump or mid combo a ball is above everything on the map. It gets put somewhere sensible when it lands.
    const overhead = ball => ball.airUntil > time || ball.comboUntil > time;
    // A map somebody built: burn them in lava, send them through portals.
    const landStep = () => {
        for (const ball of balls) {
            if (!alive(ball) || overhead(ball)) continue;
            if (time >= ball.hazardReady && land.burning(ball)) {
                ball.hazardReady = time + 0.5;
                if (damage(ball, 3, null, 'hazard') > 0) objects.push({ kind: 92, x: ball.x, y: ball.y + ball.r * 0.6, life: 0.45 });
            }
            // Having come out of one, a ball has to roll clear of it before it can go back in.
            if (ball.portalFrom && time >= ball.portalReady && Math.hypot(ball.x - ball.portalFrom.x, ball.y - ball.portalFrom.y) > land.cell * 1.4) ball.portalFrom = null;
            if (ball.portalFrom) continue;
            const portal = land.portals.find(spot => Math.hypot(ball.x - spot.x, ball.y - spot.y) < land.cell * 0.75);
            if (!portal) continue;
            ball.x = portal.to.x;
            ball.y = portal.to.y;
            ball.portalFrom = portal.to;
            // Going round and round? It stays shut to this ball for longer each time.
            ball.portalTrips = time - (ball.portalLast ?? -9) < 3 ? ball.portalTrips + 1 : 0;
            ball.portalLast = time;
            ball.portalReady = time + 0.4 * 2 ** Math.min(3, ball.portalTrips);
            // It comes out leaning towards the middle, so it can't run up and down the side and straight back in.
            const speed = Math.hypot(ball.vx, ball.vy);
            if (speed > 1) {
                const x = ball.vx / speed + ((SIZE / 2 - ball.x) / SIZE) * 1.4, y = ball.vy / speed + ((SIZE / 2 - ball.y) / SIZE) * 1.4, length = Math.hypot(x, y);
                if (length > 0.05) { ball.vx = (x / length) * speed; ball.vy = (y / length) * speed; }
            }
            for (const end of [portal, portal.to]) objects.push({ kind: 95, x: end.x, y: end.y, life: 0.4 });
        }
    };
    // Shots that fly straight stop at a wall, homing ones slide along it. Beams, lobs and anything a dev ball throws go over.
    const STOPPED = new Set([1, 14, 17, 24, 100, 113]);
    const landShots = () => {
        for (const object of objects) {
            if (object.life <= 0 || object.vx === undefined || !land.inside(object.x, object.y)) continue;
            if (STOPPED.has(object.kind)) {
                if (!land.wall(object.x, object.y)) continue;
                object.life = 0;
                spark(object.x, object.y);
            } else if (object.kind === 12) {
                // A rocket goes off on its next step.
                if (land.wall(object.x, object.y)) object.life = Math.min(object.life, STEP / 2);
            } else if (object.kind === 4) {
                if (!land.wall(object.x, object.y)) continue;
                object.x -= object.vx * STEP * 1.5;
                object.y -= object.vy * STEP * 1.5;
                const flat = land.wall(object.x + object.vx * STEP * 2, object.y), tall = land.wall(object.x, object.y + object.vy * STEP * 2);
                if (flat || !tall) object.vx *= -1;
                if (tall || !flat) object.vy *= -1;
            }
        }
    };
    const hazardStep = () => {
        if (!hazard) return;
        if (hazard === 'shrink') inset = time > 12 ? Math.min(SIZE * 0.22, (time - 12) * 3.2) : 0;
        if (hazard === 'lava') {
            for (const ball of balls) {
                if (!alive(ball) || time < ball.hazardReady) continue;
                if (!pools.some(pool => Math.hypot(ball.x - pool.x, ball.y - pool.y) < pool.r + ball.r * 0.35)) continue;
                ball.hazardReady = time + 0.5;
                if (damage(ball, 3, null, 'hazard') > 0) objects.push({ kind: 92, x: ball.x, y: ball.y + ball.r * 0.6, life: 0.45 });
            }
        }
        if (hazard === 'storm') {
            if (time >= stormNext) {
                stormNext = time + hazardBetween(2.1, 3.2);
                const targets = balls.filter(alive);
                const aim = targets.length && hazardRandom() < 0.6 ? targets[Math.floor(hazardRandom() * targets.length)] : null;
                const x = aim ? Math.max(30, Math.min(SIZE - 30, aim.x + hazardBetween(-24, 24))) : hazardBetween(40, SIZE - 40);
                const y = aim ? Math.max(30, Math.min(SIZE - 30, aim.y + hazardBetween(-24, 24))) : hazardBetween(40, SIZE - 40);
                storms.push({ x, y, at: time + 0.9 });
                objects.push({ kind: 90, x, y, life: 0.9 });
            }
            for (let index = storms.length - 1; index >= 0; index--) {
                const strike = storms[index];
                if (time < strike.at) continue;
                storms.splice(index, 1);
                objects.push({ kind: 91, x: strike.x, y: strike.y, life: 0.4 });
                for (const ball of balls) {
                    if (!alive(ball) || Math.hypot(ball.x - strike.x, ball.y - strike.y) > 42 + ball.r * 0.5) continue;
                    damage(ball, 10, null, 'hazard');
                    ball.stunnedUntil = Math.max(ball.stunnedUntil, time + 0.2);
                }
            }
        }
        if (land) landStep();
        if (bumpers.length) {
            for (const ball of balls) {
                if (!alive(ball)) continue;
                if (land && overhead(ball)) continue;
                for (const bumper of bumpers) {
                    const dx = ball.x - bumper.x, dy = ball.y - bumper.y;
                    const distance = Math.hypot(dx, dy) || 0.01;
                    if (distance >= bumper.r + ball.r) continue;
                    const nx = dx / distance, ny = dy / distance;
                    ball.x = bumper.x + nx * (bumper.r + ball.r + 0.5);
                    ball.y = bumper.y + ny * (bumper.r + ball.r + 0.5);
                    const along = ball.vx * nx + ball.vy * ny;
                    if (along < 0) { ball.vx -= 2 * along * nx; ball.vy -= 2 * along * ny; }
                    if (ball.bumpUntil < time) objects.push({ kind: 93, x: bumper.x, y: bumper.y, life: 0.3 });
                    ball.bumpUntil = time + 0.4;
                }
            }
        }
    };
    for (const ball of balls) if (ball.has.has('musket') || ball.has.has('revolver')) ball.timers.gun = between(3, 5.5);
    for (const ball of balls) if (ball.has.has('wilevade')) ball.timers.wilevade = 8;
    const enemiesOf = ball => balls.filter(other => other.team !== ball.team && alive(other));
    const nearestEnemy = (ball, x = ball.x, y = ball.y) => {
        let best = null;
        let bestDistance = Infinity;
        for (const other of enemiesOf(ball)) {
            const distance = Math.hypot(other.x - x, other.y - y);
            if (distance < bestDistance) { best = other; bestDistance = distance; }
        }
        return best;
    };
    const addHit = (ball, amount) => {
        hits.push([Math.round(ball.x), Math.round(ball.y - ball.r - 6), Math.max(1, Math.round(amount)), ball.index]);
    };
    const spark = (x, y) => objects.push({ kind: 5, x, y, life: 0.25 });

    const damage = (target, amount, source, kind) => {
        if (!alive(target) || amount <= 0) return 0;
        // The Nemesis practice bot shrugs off everything — you're meant to just survive it.
        if (target.invincible) {
            spark(target.x, target.y - target.r);
            return 0;
        }
        if (source?.has.has('frost') && kind === 'body' && target.frozenUntil > time) amount *= 1.8;
        if (target.shieldUntil > time) {
            spark(target.x, target.y - target.r);
            // Prism's refract shield bounces the hit straight back.
            if (target.reflectUntil > time && source && source !== target && kind !== 'reflect') damage(source, amount * 0.6, target, 'reflect');
            return 0;
        }
        // Solo the Sinner can't be hurt while it shifts phase.
        if (target.shiftUntil > time) {
            spark(target.x, target.y - target.r);
            return 0;
        }
        // Wil, phase I: every so often it simply isn't there, dashing off in a random direction.
        if (target.has.has('wilevade') && source && source !== target && !['burn', 'poison', 'fire', 'tar', 'sands', 'reflect'].includes(kind)
            && wilOn(target, 1) && target.timers.wilevade >= 12 && random() < 0.5) {
            target.timers.wilevade = 0;
            const away = random() * Math.PI * 2;
            target.vx = Math.cos(away); target.vy = Math.sin(away); target.dashUntil = time + 0.45;
            objects.push({ kind: 76, x: target.x, y: target.y, life: 0.9 });
            return 0;
        }
        // Zyl's parry: a perfect block that cuts back at whoever swung.
        if (target.parryUntil > time) {
            spark(target.x, target.y - target.r);
            if (source && source !== target && (kind === 'body' || kind === 'sword')) damage(source, 7, target, 'reflect');
            return 0;
        }
        // Raid weapons deal exactly the damage they roll.
        amount *= (['bullet', 'bayonet'].includes(kind) ? 1 : 1.3) * (source ? source.power : 1);
        if (kit) { amount = kit.before(target, amount, source, kind); if (amount <= 0) return 0; }
        if (duoKit) amount = duoKit.before(target, amount);
        if (source?.has.has('timestop') && source.timeStopUntil > time) amount *= 1.5;
        // Solo the Sinner's Hex of Envy: a hexed fighter's hits land 40% softer.
        if (source?.hexedUntil > time) amount *= 0.6;
        if (target.has.has('plating')) amount *= 0.66;
        // Indigo Demise's glacial guard: a fifth off every hit while it's above half health.
        if (target.has.has('glacialguard') && target.hp > target.maxHp * 0.45) amount *= 0.78;
        // Gambler: every bump is a roll of the dice.
        if (source?.has.has('gambler') && kind === 'body') {
            const roll = random();
            amount *= roll < 1 / 6 ? 3 : roll < 0.4 ? 0.5 : roll < 0.75 ? 1.15 : 1.8;
            if (roll < 1 / 6) objects.push({ kind: 27, x: target.x, y: target.y, life: 0.6 });
        }
        // Grappler hits extra hard right after reeling an enemy in.
        if (source?.hookedBoostUntil > time && kind === 'body') amount *= 1.25;
        // Turtle in its shell takes a lot less and bounces some back.
        if (target.shellUntil > time) {
            amount *= 0.3;
            if (source && source !== target && kind === 'body') damage(source, amount * 1.2, target, 'reflect');
        }
        // Retired abilities (no ball uses these right now): phased bodies can't be bumped, wrath builds over the fight, aegis caps every hit.
        if (target.phaseUntil > time && kind === 'body') return 0;
        if (source?.has.has('wrath')) amount *= 1 + Math.min(0.6, Math.floor(time / 5) * 0.04);
        if (target.has.has('aegis')) amount = Math.min(amount, AEGIS_CAP);
        // Solo the Sinner, phase III: unbound, its body hits land 50% harder.
        if (source?.has.has('unbound') && sinPhase(source) === 3 && kind === 'body') amount *= 1.5;
        // Solo the Sinner, phase II: wrathfury, body blows hit 35% harder.
        if (source?.has.has('wrathfury') && sinPhase(source) === 2 && kind === 'body') amount *= 1.35;
        // Solo the Sinner, phase III: judgment, it deals 40% more and the mark on it softens 15% of every hit.
        if (source?.has.has('judgment') && sinPhase(source) === 3) amount *= 1.4;
        if (target.has.has('judgment') && sinPhase(target) === 3) amount *= 0.85;
        // Wil, phase III on: permanently enraged, it takes a quarter more and deals 40% more.
        if (target.has.has('enraged') && wilPhaseOf(target) >= 3) amount *= 1.25;
        if (source?.has.has('enraged') && wilPhaseOf(source) >= 3) amount *= 1.4;
        // Burning/bleeding balls hit softer the more stacks they carry (Emberflux's flames, Sable's bleed).
        if (source?.poisonUntil > time && source.poisonStacks > 0) amount *= Math.max(0.55, 1 - 0.05 * source.poisonStacks);
        // Solo the Sinner, death phase: last breath, it hits far harder and shrugs off a quarter of all damage.
        if (source?.has.has('lastbreath') && sinPhase(source) === 4 && kind === 'body') amount *= 1.6;
        if (target.has.has('lastbreath') && sinPhase(target) === 4) amount *= 0.75;
        // Final battle pacing: Solo hardens and holds back early, then cracks and rages late.
        if (finalStart !== null) {
            const p = Math.max(0, Math.min(1, (time - finalStart) / finalLen));
            if (deathKit(target)) amount *= DEATH_GUARD_START + (DEATH_GUARD_END - DEATH_GUARD_START) * p * p;
            if (source && deathKit(source)) amount *= DEATH_FURY_START + (DEATH_FURY_END - DEATH_FURY_START) * p;
        }
        if (target.has.has('malgorcore') && target.unstableUntil > time) amount *= 1.35;
        // Zyl below half health: steeled resolve, takes a third less and hits far harder.
        if (target.has.has('resolve') && target.hp < target.maxHp * 0.5) amount *= 0.66;
        if (source?.has.has('resolve') && source.hp < source.maxHp * 0.5) amount *= 1.45;
        // Zyl's vorpal blade: a sword strike finishes anyone nearly down.
        if (source?.has.has('vorpal') && source !== target && ['body', 'katana', 'slash', 'sword'].includes(kind) && target.hp - amount < target.maxHp * 0.18 && target.hp - amount > 0) {
            amount = target.hp;
            objects.push({ kind: 3, x: target.x, y: target.y, life: 0.4 });
        }
        if (source?.has.has('redline') && source.hp < source.maxHp * 0.4) amount *= 1.4;
        // Omega's overshield soaks hits first and recharges after a few quiet seconds.
        if (target.has.has('overshield')) {
            target.overshieldReady = time + 4;
            const soaked = Math.min(target.overshield, amount);
            target.overshield -= soaked;
            amount -= soaked;
            if (soaked > 0) spark(target.x, target.y - target.r);
            if (amount <= 0) return 0;
        }
        // Wil's blood shield soaks hits first. Once it breaks it takes a few seconds to start growing back.
        if (target.bloodShield > 0) {
            const soaked = Math.min(target.bloodShield, amount);
            target.bloodShield -= soaked;
            amount -= soaked;
            if (target.bloodShield <= 0) { target.bloodShield = 0; target.wardBrokenAt = time; }
            if (soaked > 0) spark(target.x, target.y - target.r);
            if (amount <= 0) return 0;
        }
        // Omega finishes off anything that's nearly down.
        if (source?.has.has('execute') && source !== target && target.hp - amount < target.maxHp * 0.15 && target.hp - amount > 0) {
            amount = target.hp;
            objects.push({ kind: 3, x: target.x, y: target.y, life: 0.4 });
        }
        target.hp = Math.max(0, target.hp - amount);
        target.flash = true;
        // Penance (phase III): half of every hit Solo takes is stored up to throw back.
        if (target.has.has('penance') && sinPhase(target) === 3) target.penanceStore += amount * 0.5;
        // Crescendo (phase II): every hit Solo takes builds rage for its next blade storm.
        if (target.has.has('crescendo') && sinPhase(target) === 2 && amount > 0) target.rage = Math.min(24, target.rage + 1);
        addHit(target, amount);
        if (kit) kit.after(target, amount, source, kind);
        if (duoKit) duoKit.after(target, amount, source, kind);
        // Eclipse cheats death once: dropping low rewinds it to 60% health.
        if (target.has.has('rewind') && !target.rewound && target.hp < target.maxHp * 0.3) {
            target.rewound = true;
            target.rewindAt = time;
            target.hp = target.maxHp * 0.6;
            objects.push({ kind: 10, x: target.x, y: target.y, life: 0.6 });
        }
        // Solo the Sinner, death phase: Undying. Once in the final battle, it refuses to fall,
        // bursting back up with a quarter of its health and blasting everyone near away.
        if (target.has.has('undying') && sinPhase(target) === 4 && !target.undyingUsed && target.hp < target.maxHp * 0.15) {
            target.undyingUsed = true;
            target.hp = Math.min(target.maxHp, target.hp + target.maxHp * 0.25);
            target.shieldUntil = time + 1.5;
            objects.push({ kind: 68, owner: target.index, x: target.x, y: target.y, life: 1.2 });
            for (const other of enemiesOf(target)) {
                const d = Math.hypot(other.x - target.x, other.y - target.y) || 1;
                if (d < 210 + other.r) {
                    damage(other, 18, target, 'undying');
                    other.vx = (other.x - target.x) / d; other.vy = (other.y - target.y) / d; other.yankUntil = time + 0.35;
                }
            }
        }
        // Sable's subdermal second heart: once, a lethal hit instead leaves it at just under half
        // health, briefly shielded, with a blast that throws everyone near it back.
        if (target.has.has('secondheart') && !target.secondHeartUsed && target.hp < target.maxHp * 0.12) {
            target.secondHeartUsed = true;
            target.hp = Math.round(target.maxHp * 0.48);
            target.shieldUntil = time + 1.2;
            target.overclockUntil = time + 2.4;
            objects.push({ kind: 41, owner: target.index, x: target.x, y: target.y, radius: target.r, life: 1, struck: new Set(), hurt: 0 });
            objects.push({ kind: 8, owner: target.index, x: target.x, y: target.y, radius: target.r, life: 1, struck: new Set() });
            for (const other of enemiesOf(target)) {
                const d = Math.hypot(other.x - target.x, other.y - target.y) || 1;
                if (d < 220 + other.r) { other.vx = (other.x - target.x) / d; other.vy = (other.y - target.y) / d; other.yankUntil = time + 0.35; }
            }
        }
        // Hydra regrows three times: a burst of health, a bit bigger and a bit stronger.
        while (target.regrowLeft.length && target.hp > 0 && target.hp < target.maxHp * target.regrowLeft[0]) {
            target.regrowLeft.shift();
            target.hp = Math.min(target.maxHp, target.hp + target.maxHp * 0.18);
            target.r = Math.min(50, target.r + 3);
            target.power += 0.12;
            objects.push({ kind: 21, x: target.x, y: target.y, life: 0.6 });
        }
        if (source && source !== target && !['reflect', 'burn', 'poison', 'sands', 'tar'].includes(kind)) {
            if (source.has.has('venom')) {
                target.poisonStacks = Math.min(5, target.poisonStacks + 1);
                target.poisonUntil = time + 4;
                target.poisonBy = source;
            }
            if (target.has.has('thorn')) damage(source, amount * 0.25, target, 'reflect');
            // Brand (phase I): every hit from Solo marks the target. The fourth mark bursts.
            if (source.has.has('brand') && sinPhase(source) === 1 && kind !== 'brand') {
                target.brands = (target.brands || 0) + 1;
                if (target.brands >= 4) {
                    target.brands = 0;
                    objects.push({ kind: 32, x: target.x, y: target.y, life: 0.5 });
                    damage(target, 18, source, 'brand');
                }
            }
            // Dev balls carry several abilities, so their lifesteal is weaker.
            if (source.has.has('leech')) source.hp = Math.min(source.maxHp, source.hp + amount * (BALLS[source.type].devOnly ? 0.12 : 0.4));
            // Solo the Sinner, phase I: leechaura, a sip of health from every mark it lands.
            if (source.has.has('leechaura') && sinPhase(source) === 1) source.hp = Math.min(source.maxHp, source.hp + amount * 0.3);
            if (source.has.has('frost') && !target.has.has('plating')) target.frozenUntil = time + 1.8;
            if (source.has.has('burn')) { target.burnUntil = time + 3; target.burnBy = source; }
            if (source.has.has('titan')) source.r = Math.min(50, source.r + 0.9);
        }
        if (target.has.has('titan')) target.r = Math.min(50, target.r + 0.9);
        if (target.has.has('splitter') && time >= target.splitReady && objects.filter(o => o.kind === 4 && o.owner === target.index).length < 4) {
            target.splitReady = time + 0.7;
            const heading = random() * Math.PI * 2;
            objects.push({ kind: 4, owner: target.index, x: target.x, y: target.y, vx: Math.cos(heading) * 200, vy: Math.sin(heading) * 200, life: 6 });
        }
        return amount;
    };

    const record = (mark = null) => {
        const frame = {
            b: balls.map(ball => { const row = [
                Math.round(ball.x), Math.round(ball.y), Math.round(ball.hp * 10) / 10, Math.round(ball.r * 10) / 10,
                Math.round(ball.angle * 100),
                (ball.shieldUntil > time ? 1 : 0) | (ball.frozenUntil > time ? 2 : 0) | (ball.flash ? 4 : 0)
                    | (ball.burnUntil > time ? 8 : 0) | (time - ball.rewindAt < 0.6 ? 16 : 0) | (ball.dashUntil > time ? 32 : 0)
                    | (ball.reflexUntil > time ? 64 : 0) | (ball.has.has('redline') && ball.hp < ball.maxHp * 0.4 ? 128 : 0)
                    | (ball.stunnedUntil > time ? 256 : 0) | (ball.waiting ? 512 : 0)
                    | (ball.poisonUntil > time ? 1024 : 0) | (ball.overshield > 0 ? 2048 : 0) | (ball.phaseUntil > time ? 4096 : 0)
                    | (ball.shellUntil > time ? 8192 : 0) | (ball.tarredUntil > time ? 16384 : 0) | (ball.parryUntil > time ? 32768 : 0)
                    | (ball.has.has('frenzy') && ball.hp < ball.maxHp * 0.4 ? 65536 : 0)
                    | (ball.brands > 0 ? 131072 : 0) | (ball.shiftUntil > time ? 262144 : 0)
                    | (sinPhase(ball) === 2 ? 524288 : sinPhase(ball) === 3 ? 1048576 : sinPhase(ball) === 4 ? 2097152 : 0)
                    | (ball.hexedUntil > time ? 4194304 : 0)
                    // Bits 23-25: the boss phase number. Then Wil's blood shield, fire haste, root and rage.
                    | (phaseNo(ball) << 23) | (ball.bloodShield > 0 ? 67108864 : 0) | (ball.hasteUntil > time ? 134217728 : 0)
                    | (ball.rootedUntil > time ? 268435456 : 0) | (ball.has.has('enraged') && wilPhaseOf(ball) >= 3 ? 536870912 : 0)
            ]; const more = kit ? kit.flags(ball) : 0; if (more) row.push(more); return row; }),
            o: objects.map(object => object.kind >= 100 ? kitOf(object.kind).encode(object) : object.kind === 6 || object.kind === 11 || object.kind === 19 || object.kind === 28 || object.kind === 33 || object.kind === 34 || object.kind === 54 || object.kind === 64 || object.kind === 65 || object.kind === 73 || object.kind === 74 || object.kind === 75
                ? [object.kind, Math.round(object.x), Math.round(object.y), Math.round(object.x2), Math.round(object.y2)]
                : object.kind === 94
                ? [94, Math.round(object.x), Math.round(object.y), Math.round(Math.max(0, object.life) * 100), object.band]
                : [
                    object.kind, Math.round(object.x), Math.round(object.y),
                    object.kind === 1 || object.kind === 12 || object.kind === 14 || object.kind === 17 || object.kind === 24 || object.kind === 31 || object.kind === 40 || object.kind === 47 || object.kind === 56 || object.kind === 62 || object.kind === 63 || object.kind === 71 ? Math.round(Math.atan2(object.vy, object.vx) * 100)
                        : object.kind === 30 || object.kind === 35 || object.kind === 38 || object.kind === 51 || object.kind === 69 || object.kind === 70 ? Math.round(object.angle * 100)
                        : object.kind === 2 ? Math.round(object.fuse * 100)
                            : object.kind === 4 || object.kind === 18 ? object.owner
                                : object.kind === 8 || object.kind === 37 || object.kind === 41 || object.kind === 43 || object.kind === 45 || object.kind === 59 || object.kind === 67 || object.kind === 72 || object.kind === 79 || object.kind === 80 ? Math.round(object.radius)
                                    : object.kind === 48 ? (object.armed ? 1 : 0)
                                        : object.kind === 49 ? object.axis
                                        // The devil's card: its life, plus 1000 for a blessing or 2000 for a curse once it flips.
                                        : object.kind === 53 ? Math.round(Math.max(0, object.life) * 100) + (object.outcome === 'bless' ? 1000 : object.outcome === 'curse' ? 2000 : 0)
                                            : Math.round((object.life || 0) * 100)
                ]),
            h: hits
        };
        if (mark) frame.d = mark;
        if (inset > 0) frame.w = Math.round(inset * 10) / 10;
        if (duoKit) frame.m = duoKit.meters();
        frames.push(frame);
        hits = [];
        for (const ball of balls) ball.flash = false;
    };

    // When the side's fighter in the field falls, the next one in line steps in.
    const bringInNext = () => {
        for (const team of [0, 1]) {
            if (balls.some(ball => ball.team === team && alive(ball))) continue;
            const next = balls.find(ball => ball.team === team && ball.waiting && ball.hp > 0);
            if (!next) continue;
            next.waiting = false;
            next.x = team === 0 ? 70 : SIZE - 70;
            next.y = between(next.r + 20, SIZE - next.r - 20);
            objects.push({ kind: 10, x: next.x, y: next.y, life: 0.4 });
        }
    };
    // Only fights with one of the newer balls in them pay for this.
    if (balls.some(ball => moreBalls.IDS.some(id => ball.has.has(id)))) {
        kit = moreBalls.createKit({
            STEP, SIZE, balls, objects, random, damage, enemiesOf, nearestEnemy, alive, spark,
            time: () => time, inset: () => inset,
            normalAbilities: new Set(NORMAL_BALLS()),
            relearn: ball => { ball.tickKeys = TIMER_KEYS.filter(key => ball.has.has(TIMER_OWNER[key] || key)); }
        });
    }
    const parts = { STEP, SIZE, BALLS, balls, objects, random, damage, enemiesOf, alive, spark, time: () => time, inset: () => inset };
    if (balls.some(ball => [...ball.has].some(ability => fusions.ABILITIES.has(ability)))) secretKit = fusions.createKit(parts);
    if (pairs) duoKit = duo.createKit(parts);
    bringInNext();
    record();
    for (let step = 1; time < maxSeconds; step++) {
        time += STEP;
        if (duoKit) duoKit.step();
        for (const ball of balls) {
            if (!alive(ball)) continue;
            const enemy = nearestEnemy(ball);
            if (!enemy) break;
            if (ball.comboUntil > time) continue; // busy with a combo move
            const timers = ball.timers;
            const tickKeys = ball.tickKeys;
            for (let k = 0; k < tickKeys.length; k++) { const key = tickKeys[k]; timers[key] = (timers[key] || 0) + STEP; }
            if (kit) kit.step(ball, enemy);
            if (secretKit) secretKit.step(ball, enemy);
            const has = ball.has;
            if (has.has('blade')) ball.angle += ball.spin * STEP;
            else if (has.has('guardian')) ball.angle += 2 * STEP;
            else if (has.has('shards')) ball.angle += 3.2 * STEP;
            if (has.has('comet')) ball.speed = Math.min(420, 170 + time * 12);
            if (has.has('medic')) ball.hp = Math.min(ball.maxHp, ball.hp + 1.2 * (BALLS[ball.type].devOnly ? 1 : ball.maxHp / 80) * STEP);
            if (has.has('magnet')) {
                const dx = ball.x - enemy.x;
                const dy = ball.y - enemy.y;
                const distance = Math.hypot(dx, dy) || 1;
                enemy.vx += (dx / distance) * 320 * STEP;
                enemy.vy += (dy / distance) * 320 * STEP;
            }
            if (has.has('guardian') && ball.timers.guardian >= 5.5) {
                ball.timers.guardian = 0;
                ball.shieldUntil = time + 1.2;
            }
            if (has.has('bomber') && ball.timers.bomber >= 1.8) {
                ball.timers.bomber = 0;
                objects.push({ kind: 2, owner: ball.index, x: ball.x, y: ball.y, fuse: 1 });
            }
            if (has.has('archer') && ball.timers.archer >= 1.3) {
                ball.timers.archer = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.25;
                if (!has.has('blade')) ball.angle = aim;
                objects.push({ kind: 1, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 430, vy: Math.sin(aim) * 430 });
            }
            // MAXTAC drone: a gun that fires a quick burst at the cyberpsycho.
            if (has.has('dronegun') && ball.timers.dronegun >= 1.1) {
                ball.timers.dronegun = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.12;
                objects.push({ kind: 14, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 520, vy: Math.sin(aim) * 520, hurt: 5 });
            }
            // Tempest: chain lightning, a static field and a dash.
            if (has.has('chain') && ball.timers.chain >= 1.8) {
                ball.timers.chain = 0;
                objects.push({ kind: 6, x: ball.x, y: ball.y, x2: enemy.x, y2: enemy.y, life: 0.25 });
                damage(enemy, 8, ball, 'zap');
                const next = enemiesOf(ball).filter(other => other !== enemy && Math.hypot(other.x - enemy.x, other.y - enemy.y) < 170)[0];
                if (next) {
                    objects.push({ kind: 6, x: enemy.x, y: enemy.y, x2: next.x, y2: next.y, life: 0.25 });
                    damage(next, 6, ball, 'zap');
                }
            }
            if (has.has('static') && ball.timers.static >= 1) {
                ball.timers.static = 0;
                for (const other of enemiesOf(ball)) {
                    if (Math.hypot(other.x - ball.x, other.y - ball.y) < 95 + other.r) damage(other, 2.4, ball, 'static');
                }
            }
            if (has.has('dash') && ball.timers.dash >= 3.2) {
                ball.timers.dash = 0;
                ball.dashUntil = time + 0.45;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                ball.vx = Math.cos(aim);
                ball.vy = Math.sin(aim);
            }
            // Inferno: a fire trail, burning hits and a fire nova.
            if (has.has('trail') && ball.timers.trail >= 0.22) {
                ball.timers.trail = 0;
                objects.push({ kind: 7, owner: ball.index, x: ball.x, y: ball.y, life: 2.4 });
            }
            if (has.has('nova') && ball.timers.nova >= 4) {
                ball.timers.nova = 0;
                objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
            }
            // Overclock: a reflex boost, an electric whip, and redline (see damage).
            if (has.has('reflex') && ball.timers.reflex >= 5) {
                ball.timers.reflex = 0;
                ball.reflexUntil = time + 1.3;
            }
            if (has.has('whip') && ball.timers.whip >= 1.4 && Math.hypot(enemy.x - ball.x, enemy.y - ball.y) < 130 + enemy.r) {
                ball.timers.whip = 0;
                objects.push({ kind: 11, x: ball.x, y: ball.y, x2: enemy.x, y2: enemy.y, life: 0.2 });
                damage(enemy, 7, ball, 'whip');
            }
            // Raid weapons: a musket (6s reload) or a revolver (8s), and a bayonet.
            if (has.has('musket') || has.has('revolver') || has.has('bayonet')) {
                if (!has.has('blade')) ball.angle = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
            }
            if (has.has('musket') || has.has('revolver')) {
                ball.timers.gun = (ball.timers.gun || 0) + STEP;
                const reload = has.has('revolver') ? 8 : 6;
                if (ball.timers.gun >= reload) {
                    ball.timers.gun = 0;
                    const aim = ball.angle + (random() - 0.5) * 0.08;
                    const hurt = has.has('revolver') ? between(20, 40) : between(20, 30);
                    objects.push({ kind: 14, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 650, vy: Math.sin(aim) * 650, hurt });
                    spark(ball.x + Math.cos(aim) * (ball.r + 8), ball.y + Math.sin(aim) * (ball.r + 8));
                }
            }
            if (has.has('bayonet') && time >= (ball.bayonetReady || 0)) {
                const x1 = ball.x + Math.cos(ball.angle) * ball.r;
                const y1 = ball.y + Math.sin(ball.angle) * ball.r;
                const x2 = ball.x + Math.cos(ball.angle) * (ball.r + 56);
                const y2 = ball.y + Math.sin(ball.angle) * (ball.r + 56);
                const stabbed = enemiesOf(ball).find(other => segmentDistance(other.x, other.y, x1, y1, x2, y2) < other.r);
                if (stabbed) {
                    ball.bayonetReady = time + 0.8;
                    damage(stabbed, 10, ball, 'bayonet');
                    spark(x2, y2);
                }
            }
            // Dreadnought: homing rockets and a stunning ground slam (plating is in damage).
            if (has.has('rockets') && ball.timers.rockets >= 2.2) {
                ball.timers.rockets = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 1.2;
                objects.push({ kind: 12, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 230, vy: Math.sin(aim) * 230, life: 3 });
            }
            if (has.has('slam') && ball.timers.slam >= 4.5) {
                ball.timers.slam = 0;
                objects.push({ kind: 13, x: ball.x, y: ball.y, life: 0.5 });
                for (const other of enemiesOf(ball)) {
                    if (Math.hypot(other.x - ball.x, other.y - ball.y) < 110 + other.r) {
                        damage(other, 12, ball, 'slam');
                        if (!other.has.has('plating')) other.stunnedUntil = time + 0.8;
                    }
                }
            }
            // Singularity: black holes and meteors (the slowing horizon is in movement).
            if (has.has('well') && ball.timers.well >= 5) {
                ball.timers.well = 0;
                objects.push({ kind: 15, owner: ball.index, x: enemy.x, y: enemy.y, life: 2.5, ready: {} });
            }
            if (has.has('meteor') && ball.timers.meteor >= 2.6) {
                ball.timers.meteor = 0;
                const x = Math.max(30, Math.min(SIZE - 30, enemy.x + enemy.vx * 0.6));
                const y = Math.max(30, Math.min(SIZE - 30, enemy.y + enemy.vy * 0.6));
                objects.push({ kind: 16, owner: ball.index, x, y, life: 0.8 });
            }
            // Hydra spits three acid globs.
            if (has.has('spit') && ball.timers.spit >= 2) {
                ball.timers.spit = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                for (const turn of [-0.3, 0, 0.3]) {
                    objects.push({ kind: 17, owner: ball.index, x: ball.x + Math.cos(aim + turn) * ball.r, y: ball.y + Math.sin(aim + turn) * ball.r, vx: Math.cos(aim + turn) * 330, vy: Math.sin(aim + turn) * 330, life: 1 });
                }
            }
            // Chronos: stops time, leaves echoes and drains anyone close.
            if (has.has('timestop') && ball.timers.timestop >= 5.5) {
                ball.timers.timestop = 0;
                objects.push({ kind: 20, x: ball.x, y: ball.y, life: 0.7 });
                for (const other of enemiesOf(ball)) other.stunnedUntil = Math.max(other.stunnedUntil, time + 1.5);
                ball.timeStopUntil = time + 1.5;
            }
            if (has.has('afterimage') && ball.timers.afterimage >= 1.6) {
                ball.timers.afterimage = 0;
                objects.push({ kind: 18, owner: ball.index, x: ball.x, y: ball.y, r: ball.r, life: 1.6, struck: new Set() });
            }
            if (has.has('sands') && ball.timers.sands >= 1) {
                ball.timers.sands = 0;
                for (const other of enemiesOf(ball)) {
                    if (Math.hypot(other.x - ball.x, other.y - ball.y) < 130 + other.r) {
                        const taken = damage(other, 3, ball, 'sands');
                        ball.hp = Math.min(ball.maxHp, ball.hp + taken);
                    }
                }
            }
            // Omega: a tracking laser beam.
            if (has.has('laser') && ball.timers.laser >= 3.5) {
                ball.timers.laser = 0;
                ball.laserUntil = time + 0.9;
                ball.laserAngle = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                ball.laserTick = 0;
                ball.laserBeam = { kind: 19, owner: ball.index, x: ball.x, y: ball.y, x2: ball.x, y2: ball.y, life: 1 };
                objects.push(ball.laserBeam);
            }
            // Prism's sweeping beam uses the same clock, so a hybrid of both can be mid-sweep without this beam.
            if (has.has('laser') && ball.laserUntil > time && ball.laserBeam) {
                const want = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                const turn = Math.atan2(Math.sin(want - ball.laserAngle), Math.cos(want - ball.laserAngle));
                ball.laserAngle += Math.max(-1.6 * STEP, Math.min(1.6 * STEP, turn));
                const beam = ball.laserBeam;
                beam.x = ball.x + Math.cos(ball.laserAngle) * ball.r;
                beam.y = ball.y + Math.sin(ball.laserAngle) * ball.r;
                beam.x2 = ball.x + Math.cos(ball.laserAngle) * SIZE * 1.5;
                beam.y2 = ball.y + Math.sin(ball.laserAngle) * SIZE * 1.5;
                beam.life = 1;
                ball.laserTick += STEP;
                if (ball.laserTick >= 0.1) {
                    ball.laserTick = 0;
                    for (const other of enemiesOf(ball)) {
                        if (segmentDistance(other.x, other.y, beam.x, beam.y, beam.x2, beam.y2) < other.r + 4) damage(other, 2.2, ball, 'laser');
                    }
                }
            } else if (ball.laserBeam) {
                ball.laserBeam.life = 0;
                ball.laserBeam = null;
            }
            if (has.has('overshield') && time >= ball.overshieldReady && ball.overshield < OVERSHIELD) {
                ball.overshield = Math.min(OVERSHIELD, ball.overshield + 30 * STEP);
            }
            // Retired: a royal decree strikes every enemy on the field at once.
            if (has.has('decree') && ball.timers.decree >= 7) {
                ball.timers.decree = 0;
                for (const other of enemiesOf(ball)) {
                    objects.push({ kind: 23, x: other.x, y: other.y, life: 0.6 });
                    damage(other, 7, ball, 'decree');
                    if (!other.has.has('plating')) other.stunnedUntil = Math.max(other.stunnedUntil, time + 0.6);
                }
            }
            // Retired: phases out and passes straight through enemies, hurting each one once.
            if (has.has('phase') && ball.timers.phase >= 6) {
                ball.timers.phase = 0;
                ball.phaseUntil = time + 1.3;
                ball.phaseHit = new Set();
            }
            // Wil: a new kit in each phase, with a shockwave between them (its swords are handled after movement).
            if (has.has('wilshift')) {
                const phase = wilPhaseOf(ball);
                const on = n => phase === n || phase === 4;
                if (phase !== ball.wilPhase) {
                    ball.wilPhase = phase;
                    ball.shiftUntil = time + 1.2;
                    objects.push({ kind: 39, x: ball.x, y: ball.y, life: 1.2 });
                    if (ball.grapple) { ball.grapple.line.life = 0; ball.grapple = null; }
                    if (phase === 2) Object.assign(timers, { futilegrab: 3.5, fireburst: 3 });
                    if (phase === 3) Object.assign(timers, { brimstonedash: 2.5, hellcircle: 4 });
                    for (const other of enemiesOf(ball)) {
                        const distance = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        if (distance > 300) continue;
                        other.vx = (other.x - ball.x) / distance;
                        other.vy = (other.y - ball.y) / distance;
                        other.yankUntil = time + 0.35;
                    }
                }
                const busy = ball.grab || ball.grapple || ball.burstAt;
                // Phase I: swords rise out of the floor and ricochet around the arena.
                if (on(1) && timers.risingblades >= 4.5) {
                    timers.risingblades = 0;
                    for (let n = 0; n < (phase === 4 ? 4 : 3); n++) {
                        const x = between(40, SIZE - 40), y = between(40, SIZE - 40), heading = random() * Math.PI * 2;
                        objects.push({ kind: 81, x, y, life: 0.5 });
                        objects.push({ kind: 71, owner: ball.index, x, y, vx: Math.cos(heading) * 250, vy: Math.sin(heading) * 250, life: 4.5, delay: 0.45, ready: {} });
                    }
                }
                // Phase I: a red star bursts out of it; whoever it catches is slowed or set alight (a coin flip).
                if (on(1) && timers.redstar >= 6) {
                    timers.redstar = 0;
                    objects.push({ kind: 72, owner: ball.index, x: ball.x, y: ball.y, radius: 10, life: 1.1, done: false });
                }
                // Phase I: a blood grapple reels it into a foe for a stab that heals it and builds a blood shield.
                if (on(1) && !busy && timers.bloodgrapple >= 5.5 && Math.hypot(enemy.x - ball.x, enemy.y - ball.y) < 400) {
                    timers.bloodgrapple = 0;
                    const line = { kind: 73, owner: ball.index, x: ball.x, y: ball.y, x2: enemy.x, y2: enemy.y, life: 1 };
                    objects.push(line);
                    ball.grapple = { target: enemy, until: time + 0.9, line };
                }
                if (ball.grapple) {
                    const grapple = ball.grapple, held = grapple.target;
                    const dx = held.x - ball.x, dy = held.y - ball.y, distance = Math.hypot(dx, dy) || 1;
                    if (!alive(held) || time > grapple.until) {
                        grapple.line.life = 0; ball.grapple = null;
                    } else if (distance < ball.r + held.r + 6) {
                        grapple.line.life = 0; ball.grapple = null;
                        damage(held, 14, ball, 'sword');
                        ball.hp = Math.min(ball.maxHp, ball.hp + 40);
                        ball.bloodShield = Math.min(150, ball.bloodShield + 60);
                        objects.push({ kind: 3, x: held.x, y: held.y, life: 0.4 });
                    } else {
                        ball.vx = dx / distance; ball.vy = dy / distance; ball.dashUntil = time + 0.1;
                        Object.assign(grapple.line, { x: ball.x, y: ball.y, x2: held.x, y2: held.y, life: 1 });
                    }
                }
                // Phase I: lasers split the arena, horizontally and vertically, after a short warning.
                if (on(1) && timers.gridlasers >= 7) {
                    timers.gridlasers = 0;
                    for (let n = 0; n < (phase === 4 ? 3 : 2); n++) {
                        const y = between(50, SIZE - 50), x = between(50, SIZE - 50);
                        objects.push({ kind: 74, owner: ball.index, x: 0, y, x2: SIZE, y2: y, life: 0.9 });
                        objects.push({ kind: 74, owner: ball.index, x, y: 0, x2: x, y2: SIZE, life: 0.9 });
                    }
                }
                // Phase II on: the border of the arena is ablaze and burns anyone who touches it.
                if (phase >= 2) {
                    if (!ball.borderFx || ball.borderFx.life <= 0) { ball.borderFx = { kind: 78, owner: ball.index, x: 0, y: 0, life: 1 }; objects.push(ball.borderFx); }
                    ball.borderFx.life = 1;
                    for (const other of enemiesOf(ball)) {
                        if (other.x > other.r + 10 && other.y > other.r + 10 && other.x < SIZE - other.r - 10 && other.y < SIZE - other.r - 10) continue;
                        if (other.burnUntil < time + 2.5) { other.burnUntil = time + 2.5; other.burnBy = ball; }
                        if (time >= other.fireReady) { other.fireReady = time + 0.5; damage(other, 3, ball, 'fire'); }
                    }
                }
                // Phase II: "Futile." It dashes off, grabs a random foe, slams them into the nearest wall and stabs them.
                if (on(2) && !busy && timers.futilegrab >= 6.5) {
                    timers.futilegrab = 0;
                    const foes = enemiesOf(ball);
                    ball.grab = { stage: 'dash', target: foes[Math.floor(random() * foes.length)], until: time + 0.3, heading: random() * Math.PI * 2 };
                    objects.push({ kind: 77, owner: ball.index, x: ball.x, y: ball.y, life: 1.1 });
                }
                if (ball.grab) {
                    const grab = ball.grab, held = grab.target;
                    if (!alive(held)) {
                        ball.grab = null; ball.grabbing = null;
                    } else if (grab.stage === 'dash') {
                        ball.vx = Math.cos(grab.heading); ball.vy = Math.sin(grab.heading); ball.dashUntil = time + 0.1;
                        if (time >= grab.until) { grab.stage = 'seek'; grab.until = time + 1.4; }
                    } else if (grab.stage === 'seek') {
                        const dx = held.x - ball.x, dy = held.y - ball.y, distance = Math.hypot(dx, dy) || 1;
                        if (distance < ball.r + held.r + 8) {
                            const walls = [[held.x, -1, 0], [SIZE - held.x, 1, 0], [held.y, 0, -1], [SIZE - held.y, 0, 1]].sort((p, q) => p[0] - q[0]);
                            Object.assign(grab, { stage: 'drag', wx: walls[0][1], wy: walls[0][2], until: time + 1.5 });
                            ball.grabbing = held;
                        } else if (time >= grab.until) {
                            ball.grab = null;
                        } else {
                            ball.vx = dx / distance; ball.vy = dy / distance; ball.dashUntil = time + 0.1;
                        }
                    } else {
                        ball.vx = grab.wx; ball.vy = grab.wy; ball.dashUntil = time + 0.1;
                        held.stunnedUntil = Math.max(held.stunnedUntil, time + 0.1);
                        held.x = Math.max(held.r, Math.min(SIZE - held.r, ball.x + grab.wx * (ball.r + held.r)));
                        held.y = Math.max(held.r, Math.min(SIZE - held.r, ball.y + grab.wy * (ball.r + held.r)));
                        const slammed = held.x <= held.r + 2 || held.x >= SIZE - held.r - 2 || held.y <= held.r + 2 || held.y >= SIZE - held.r - 2;
                        if (slammed || time >= grab.until) {
                            damage(held, 22, ball, 'slam');
                            damage(held, 12, ball, 'sword');
                            ball.hp = Math.min(ball.maxHp, ball.hp + 90);
                            held.stunnedUntil = time + 0.6;
                            objects.push({ kind: 3, x: held.x, y: held.y, life: 0.4 });
                            objects.push({ kind: 21, x: held.x, y: held.y, life: 0.6 });
                            ball.vx = -grab.wx; ball.vy = -grab.wy;
                            ball.grab = null; ball.grabbing = null;
                        }
                    }
                }
                // Phase II: it roots itself, then erupts in fire, hurting itself to blast everyone back and run faster.
                if (on(2) && !busy && timers.fireburst >= 8) {
                    timers.fireburst = 0;
                    ball.rootedUntil = time + 0.8;
                    ball.burstAt = time + 0.8;
                }
                if (ball.burstAt && time >= ball.burstAt) {
                    ball.burstAt = 0;
                    const self = Math.min(30, ball.hp - 1);
                    if (self > 0) { ball.hp -= self; addHit(ball, self); }
                    objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                    for (let n = 0; n < 8; n++) {
                        const angle = (n / 8) * Math.PI * 2;
                        objects.push({ kind: 7, owner: ball.index, x: ball.x + Math.cos(angle) * 70, y: ball.y + Math.sin(angle) * 70, life: 3 });
                    }
                    ball.hasteUntil = time + 5;
                }
                // Phase III: three dash bursts, each leaving a trail of burning brimstone.
                if (on(3) && !busy && !ball.dashBursts && timers.brimstonedash >= 5) {
                    timers.brimstonedash = 0;
                    ball.dashBursts = 3;
                    ball.nextBurstAt = time;
                }
                if (ball.dashBursts && time >= ball.nextBurstAt && !ball.grab && !ball.grapple) {
                    ball.dashBursts--;
                    ball.nextBurstAt = time + 0.5;
                    const heading = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 1.4;
                    ball.vx = Math.cos(heading); ball.vy = Math.sin(heading);
                    ball.dashUntil = time + 0.38;
                    ball.brimUntil = time + 0.38;
                }
                if (ball.brimUntil > time && time >= ball.brimReady) {
                    ball.brimReady = time + 0.05;
                    objects.push({ kind: 82, owner: ball.index, x: ball.x, y: ball.y, life: 3.5 });
                }
                // Phase III: its blood shield grows back on its own; while it's down, it gets faster and faster.
                if (on(3)) {
                    if (ball.bloodShield < 120 && time - ball.wardBrokenAt > 3) ball.bloodShield = Math.min(120, ball.bloodShield + 5 * STEP);
                    ball.rush = ball.bloodShield <= 0 ? Math.min(1.5, ball.rush + 0.1 * STEP) : Math.max(1, ball.rush - 0.3 * STEP);
                } else ball.rush = 1;
                // Phase III: a red circle marks the floor, then the arena inside it goes up in flames.
                if (on(3) && timers.hellcircle >= 7.5) {
                    timers.hellcircle = 0;
                    const x = Math.max(110, Math.min(SIZE - 110, enemy.x + between(-60, 60)));
                    const y = Math.max(110, Math.min(SIZE - 110, enemy.y + between(-60, 60)));
                    objects.push({ kind: 79, owner: ball.index, x, y, radius: 115, life: 1 });
                }
            }
            // Solo the Sinner: a new set of abilities in each phase, and a shockwave between them.
            if (has.has('sinshift')) {
                const phase = sinPhase(ball);
                if (phase !== ball.sinPhase) {
                    ball.sinPhase = phase;
                    ball.shiftUntil = time + 1.4;
                    ball.brands = 0;
                    objects.push({ kind: 39, x: ball.x, y: ball.y, life: 1.2 });
                    // A cinematic shockwave and the phase name slamming onto the screen.
                    objects.push({ kind: 94, x: ball.x, y: ball.y, life: 2, band: phase });
                    if (phase === 2) Object.assign(ball.timers, { hellchains: 2.5, infernopillar: 1.5, crescendo: 0 });
                    if (phase === 3) Object.assign(ball.timers, { gavel: 3.5, verdict: 2, purgatory: 5 });
                    for (const other of enemiesOf(ball)) {
                        const distance = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        if (distance > 320) continue;
                        other.vx = (other.x - ball.x) / distance;
                        other.vy = (other.y - ball.y) / distance;
                        other.yankUntil = time + 0.35;
                    }
                }
                // Phase I, Temptation: shackles and a tithe (brands are in damage).
                if (phase === 1 && has.has('shackle') && ball.timers.shackle >= 3.2 && Math.hypot(enemy.x - ball.x, enemy.y - ball.y) < 340) {
                    ball.timers.shackle = 0;
                    ball.shackled = enemy;
                    ball.shackleUntil = time + 1.6;
                    ball.shackleTick = 0;
                }
                if (ball.shackled && (ball.shackleUntil <= time || !alive(ball.shackled) || phase !== 1)) ball.shackled = null;
                if (ball.shackled) {
                    const held = ball.shackled;
                    const dx = ball.x - held.x;
                    const dy = ball.y - held.y;
                    const distance = Math.hypot(dx, dy) || 1;
                    held.vx += (dx / distance) * 520 * STEP;
                    held.vy += (dy / distance) * 520 * STEP;
                    ball.shackleTick += STEP;
                    if (ball.shackleTick >= 0.4) { ball.shackleTick = 0; damage(held, 2.5, ball, 'shackle'); }
                    if (!ball.shackleLine) { ball.shackleLine = { kind: 33, x: 0, y: 0, x2: 0, y2: 0, life: 1 }; objects.push(ball.shackleLine); }
                    Object.assign(ball.shackleLine, { x: ball.x, y: ball.y, x2: held.x, y2: held.y, life: 1 });
                } else if (ball.shackleLine) {
                    ball.shackleLine.life = 0;
                    ball.shackleLine = null;
                }
                if (phase === 1 && has.has('tithe') && ball.timers.tithe >= 5) {
                    ball.timers.tithe = 0;
                    for (const other of enemiesOf(ball)) {
                        const taken = damage(other, Math.max(2, other.hp * 0.05), ball, 'tithe');
                        if (taken > 0) {
                            ball.hp = Math.min(ball.maxHp * 0.999, ball.hp + Math.min(taken, 6));
                            objects.push({ kind: 34, x: other.x, y: other.y, x2: ball.x, y2: ball.y, life: 0.35 });
                        }
                    }
                }
                // Phase II, Wrath: a crimson scythe and blood rain.
                if (phase === 2 && has.has('scythe') && ball.timers.scythe >= 2.4) {
                    ball.timers.scythe = 0;
                    const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    objects.push({ kind: 35, x: ball.x, y: ball.y, angle: aim, life: 0.35 });
                    for (const other of enemiesOf(ball)) {
                        const distance = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        let off = Math.atan2(other.y - ball.y, other.x - ball.x) - aim;
                        off = Math.atan2(Math.sin(off), Math.cos(off));
                        if (distance < ball.r + 85 + other.r && Math.abs(off) < Math.PI / 2) {
                            damage(other, 13, ball, 'scythe');
                            other.vx = (other.x - ball.x) / distance;
                            other.vy = (other.y - ball.y) / distance;
                            other.yankUntil = time + 0.25;
                        }
                    }
                }
                if (phase === 2 && has.has('bloodrain') && ball.timers.bloodrain >= 3.5) {
                    ball.timers.bloodrain = 0;
                    const targets = enemiesOf(ball);
                    for (let drop = 0; targets.length && drop < 6; drop++) {
                        const near = targets[drop % targets.length];
                        objects.push({ kind: 36, owner: ball.index, x: Math.max(10, Math.min(SIZE - 10, near.x + between(-90, 90))), y: Math.max(10, Math.min(SIZE - 10, near.y + between(-90, 90))), life: 1, landed: false });
                    }
                }
                // Phase III, Judgment: penance throws stored pain back (the beams are drawn with the katanas).
                if (phase === 3 && has.has('penance') && ball.timers.penance >= 3) {
                    ball.timers.penance = 0;
                    if (ball.penanceStore >= 4) {
                        objects.push({ kind: 37, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: Math.min(40, ball.penanceStore) });
                        ball.penanceStore = 0;
                    }
                }
                // Phase I, Temptation: homing hellfire bolts (hellbolt). Speed and leech are passives in movement/damage.
                if (phase === 1 && has.has('hellbolt') && ball.timers.hellbolt >= 1.5) {
                    ball.timers.hellbolt = 0;
                    const foes = enemiesOf(ball);
                    for (let bolt = 0; foes.length && bolt < 3; bolt++) {
                        const foe = foes[bolt % foes.length];
                        const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x) + (random() - 0.5) * 0.25;
                        objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 300, vy: Math.sin(aim) * 300, life: 2, hurt: 9, homing: true });
                    }
                }
                // Phase II, Wrath: a shockwave nova, a burning charge and a triple blood lance.
                if (phase === 2 && has.has('wrathnova') && ball.timers.wrathnova >= 4.5) {
                    ball.timers.wrathnova = 0;
                    objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                    for (const other of enemiesOf(ball)) {
                        if (Math.hypot(other.x - ball.x, other.y - ball.y) < 150 + other.r) {
                            const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                            other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.3;
                        }
                    }
                }
                if (phase === 2 && has.has('crimsondash') && ball.timers.crimsondash >= 3.4) {
                    ball.timers.crimsondash = 0;
                    ball.dashUntil = time + 0.5;
                    const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    ball.vx = Math.cos(aim); ball.vy = Math.sin(aim);
                    objects.push({ kind: 7, owner: ball.index, x: ball.x, y: ball.y, life: 2.4 });
                }
                if (phase === 2 && has.has('bloodlance') && ball.timers.bloodlance >= 2.6) {
                    ball.timers.bloodlance = 0;
                    const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    for (const turn of [-0.22, 0, 0.22]) {
                        objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim + turn) * 460, vy: Math.sin(aim + turn) * 460, life: 1.4, hurt: 12, homing: false });
                    }
                }
                // Phase III, Judgment: apocalyptic meteors and a soul-draining aura. Judgment buff is in damage.
                if (phase === 3 && has.has('apocalypse') && ball.timers.apocalypse >= 3.2) {
                    ball.timers.apocalypse = 0;
                    const foes = enemiesOf(ball);
                    for (let drop = 0; foes.length && drop < 5; drop++) {
                        const near = foes[drop % foes.length];
                        objects.push({ kind: 16, owner: ball.index, x: Math.max(30, Math.min(SIZE - 30, near.x + between(-70, 70))), y: Math.max(30, Math.min(SIZE - 30, near.y + between(-70, 70))), life: 0.9 });
                    }
                }
                if (phase === 3 && has.has('soulharvest') && ball.timers.soulharvest >= 0.9) {
                    ball.timers.soulharvest = 0;
                    for (const other of enemiesOf(ball)) {
                        if (Math.hypot(other.x - ball.x, other.y - ball.y) < 150 + other.r) {
                            const taken = damage(other, 4, ball, 'soulharvest');
                            if (taken > 0) {
                                ball.hp = Math.min(ball.maxHp, ball.hp + taken * 0.6);
                                objects.push({ kind: 34, x: other.x, y: other.y, x2: ball.x, y2: ball.y, life: 0.3 });
                            }
                        }
                    }
                }
                // Phase I, Temptation: a golden lure, a hex of envy and the devil's deal.
                if (phase === 1 && has.has('lure') && ball.timers.lure >= 5.5) {
                    ball.timers.lure = 0;
                    const foes = enemiesOf(ball);
                    let x = 0, y = 0;
                    for (const foe of foes) { x += foe.x; y += foe.y; }
                    if (foes.length) objects.push({ kind: 52, owner: ball.index, x: x / foes.length, y: y / foes.length, life: 1.5, burst: false });
                }
                if (phase === 1 && has.has('envyhex') && ball.timers.envyhex >= 6) {
                    ball.timers.envyhex = 0;
                    const foes = enemiesOf(ball).sort((p, q) => Math.hypot(p.x - ball.x, p.y - ball.y) - Math.hypot(q.x - ball.x, q.y - ball.y));
                    for (const foe of foes.slice(0, 2)) foe.hexedUntil = time + 3;
                }
                if (phase === 1 && has.has('devilsdeal') && ball.timers.devilsdeal >= 7) {
                    ball.timers.devilsdeal = 0;
                    const foes = enemiesOf(ball);
                    if (foes.length) {
                        const mark = foes[Math.floor(random() * foes.length)];
                        objects.push({ kind: 53, owner: ball.index, target: mark.index, x: mark.x, y: mark.y - mark.r - 18, life: 1.4, outcome: null });
                    }
                }
                // Phase II, Wrath: hellchains, inferno pillars and a crescendo of blades.
                if (phase === 2 && has.has('hellchains') && ball.timers.hellchains >= 5) {
                    ball.timers.hellchains = 0;
                    const foes = enemiesOf(ball).sort((p, q) => Math.hypot(p.x - ball.x, p.y - ball.y) - Math.hypot(q.x - ball.x, q.y - ball.y)).slice(0, 4);
                    // Chain the foes to each other; a lone foe gets chained to Solo itself.
                    const links = foes.length > 1 ? foes.slice(1).map((foe, i) => [foes[i], foe]) : foes.map(foe => [foe, ball]);
                    for (const [first, second] of links) {
                        objects.push({ kind: 54, owner: ball.index, a: first.index, b: second.index, x: first.x, y: first.y, x2: second.x, y2: second.y, life: 2.5, tick: 0 });
                    }
                }
                if (phase === 2 && has.has('infernopillar') && ball.timers.infernopillar >= 4) {
                    ball.timers.infernopillar = 0;
                    for (const [ox, oy] of [[0, 0], [70, 0], [-70, 0], [0, 70], [0, -70]]) {
                        objects.push({ kind: 55, owner: ball.index, x: Math.max(20, Math.min(SIZE - 20, enemy.x + ox)), y: Math.max(20, Math.min(SIZE - 20, enemy.y + oy)), life: 1.2, erupted: false });
                    }
                }
                if (phase === 2 && has.has('crescendo') && ball.timers.crescendo >= 6) {
                    ball.timers.crescendo = 0;
                    const blades = 6 + Math.floor(ball.rage / 2);
                    ball.rage = 0;
                    const offset = random() * Math.PI * 2;
                    for (let blade = 0; blade < blades; blade++) {
                        const angle = offset + (blade / blades) * Math.PI * 2;
                        objects.push({ kind: 56, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(angle) * 380, vy: Math.sin(angle) * 380, life: 1.6, hurt: 6 });
                    }
                }
                // Phase III, Judgment: a gavel for the strongest, a verdict on the dying, and a ring of purgatory fire.
                if (phase === 3 && has.has('gavel') && ball.timers.gavel >= 6) {
                    ball.timers.gavel = 0;
                    let strongest = null;
                    for (const foe of enemiesOf(ball)) if (!strongest || foe.hp > strongest.hp) strongest = foe;
                    if (strongest) objects.push({ kind: 57, owner: ball.index, target: strongest.index, x: strongest.x, y: strongest.y, life: 1.2, slammed: false });
                }
                if (phase === 3 && has.has('verdict') && ball.timers.verdict >= 5) {
                    ball.timers.verdict = 0;
                    for (const foe of enemiesOf(ball)) {
                        if (foe.hp >= foe.maxHp * 0.35) continue;
                        damage(foe, 12, ball, 'verdict');
                        objects.push({ kind: 58, owner: ball.index, target: foe.index, x: foe.x, y: foe.y, life: 0.8 });
                    }
                }
                if (phase === 3 && has.has('purgatory') && ball.timers.purgatory >= 9) {
                    ball.timers.purgatory = 0;
                    objects.push({ kind: 59, owner: ball.index, x: ball.x, y: ball.y, radius: 40, life: 3.2, ready: {} });
                }
                // Death phase, the final battle: a whole kit that only exists for the length of the song.
                // (Requiem's greatswords spin with the other orbiting blades; Undying and Last Breath are in damage.)
                if (phase === 4) {
                    // Requiem's vortex: the circling greatswords drag every foe nearby into their reach.
                    if (has.has('requiem')) {
                        for (const other of enemiesOf(ball)) {
                            const d = Math.hypot(ball.x - other.x, ball.y - other.y) || 1;
                            if (d < 360) {
                                other.vx += ((ball.x - other.x) / d) * 520 * STEP;
                                other.vy += ((ball.y - other.y) / d) * 520 * STEP;
                            }
                        }
                    }
                    // Black Sun: a dead star swells over the middle of the arena, then collapses on every foe.
                    if (has.has('blacksun') && ball.timers.blacksun >= 10) {
                        ball.timers.blacksun = 0;
                        objects.push({ kind: 60, owner: ball.index, x: SIZE / 2, y: SIZE / 2, life: 2, collapsed: false });
                    }
                    // Grave Hands: the floor cracks where foes are heading, then hands burst up and hold them.
                    if (has.has('gravehands') && ball.timers.gravehands >= 3.2) {
                        ball.timers.gravehands = 0;
                        const foes = enemiesOf(ball);
                        for (let hand = 0; foes.length && hand < 3; hand++) {
                            const foe = foes[Math.floor(random() * foes.length)];
                            objects.push({ kind: 61, owner: ball.index, x: Math.max(20, Math.min(SIZE - 20, foe.x + foe.vx * 0.45)), y: Math.max(20, Math.min(SIZE - 20, foe.y + foe.vy * 0.45)), life: 1.1, grabbed: false });
                        }
                    }
                    // Doppelganger: two shadow copies of Solo tear across the arena.
                    if (has.has('doppel') && ball.timers.doppel >= 8) {
                        ball.timers.doppel = 0;
                        const foes = enemiesOf(ball);
                        const first = Math.floor(random() * foes.length);
                        for (let copy = 0; foes.length && copy < 2; copy++) {
                            const foe = foes[(first + copy) % foes.length];
                            const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x) + (copy ? 0.18 : -0.18);
                            objects.push({ kind: 62, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 520, vy: Math.sin(aim) * 520, life: 1.6, struck: new Set() });
                        }
                    }
                    // Blood Moon: a double spiral of crescents, two at a time.
                    if (has.has('bloodmoon') && ball.timers.bloodmoon >= 4) {
                        ball.timers.bloodmoon = 0;
                        ball.moonBurst = 5;
                        ball.moonTick = 0.16;
                    }
                    if (ball.moonBurst > 0) {
                        ball.moonTick += STEP;
                        if (ball.moonTick >= 0.16) {
                            ball.moonTick = 0;
                            ball.moonBurst -= 1;
                            ball.crescentSpin += 0.55;
                            for (const turn of [0, Math.PI]) {
                                const angle = ball.crescentSpin + turn;
                                objects.push({ kind: 63, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(angle) * 300, vy: Math.sin(angle) * 300, life: 2, hurt: 5 });
                            }
                        }
                    }
                    // Abyssal Rift: cracks split the arena through foes, then tear open.
                    if (has.has('rift') && ball.timers.rift >= 6.5) {
                        ball.timers.rift = 0;
                        const foes = enemiesOf(ball);
                        const marks = foes.length > 1 ? [enemy, foes[Math.floor(random() * foes.length)]] : [enemy];
                        for (const mark of marks) {
                            const angle = Math.atan2(mark.y - ball.y, mark.x - ball.x) + Math.PI / 2 + (random() - 0.5) * 0.8;
                            const dx = Math.cos(angle) * SIZE;
                            const dy = Math.sin(angle) * SIZE;
                            objects.push({ kind: 64, owner: ball.index, x: mark.x - dx, y: mark.y - dy, x2: mark.x + dx, y2: mark.y + dy, life: 1.3, torn: false });
                        }
                    }
                    // Soul Siphon: three obelisks rise and drain the nearest foe into Solo.
                    if (has.has('siphon') && ball.timers.siphon >= 8) {
                        ball.timers.siphon = 0;
                        for (let stone = 0; stone < 3; stone++) {
                            objects.push({ kind: 66, owner: ball.index, x: between(60, SIZE - 60), y: between(60, SIZE - 60), life: 4.5, tick: 0 });
                        }
                    }
                    // Death Knell: a slow toll rolls out, hurting and slowing everyone it passes.
                    if (has.has('deathbell') && ball.timers.deathbell >= 6) {
                        ball.timers.deathbell = 0;
                        objects.push({ kind: 67, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 2, struck: new Set() });
                    }
                }
            }
            // Erebus: a cosmic boss with two phases of its own.
            if (has.has('erebusshift')) {
                const phase = erePhase(ball);
                if (phase !== ball.erebusPhase) {
                    ball.erebusPhase = phase;
                    ball.shiftUntil = time + 1.2;
                    objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: 14 });
                    for (const other of enemiesOf(ball)) {
                        const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        if (d > 340) continue;
                        other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.4;
                    }
                }
                if (phase === 1) {
                    // Gravity Pulse: drag every enemy inward, with a visible ring.
                    if (has.has('gravitypulse') && ball.timers.gravitypulse >= 4.5) {
                        ball.timers.gravitypulse = 0;
                        objects.push({ kind: 43, owner: ball.index, x: ball.x, y: ball.y, radius: 20, life: 0.6 });
                        for (const other of enemiesOf(ball)) {
                            const d = Math.hypot(ball.x - other.x, ball.y - other.y) || 1;
                            other.vx += ((ball.x - other.x) / d) * 900 * STEP;
                            other.vy += ((ball.y - other.y) / d) * 900 * STEP;
                        }
                    }
                    // Solar Flare Burst: a shockwave that damages and knocks outward.
                    if (has.has('solarflare') && ball.timers.solarflare >= 4) {
                        ball.timers.solarflare = 0;
                        objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                        for (const other of enemiesOf(ball)) {
                            if (Math.hypot(other.x - ball.x, other.y - ball.y) < 170 + other.r) {
                                const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                                other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.3;
                            }
                        }
                    }
                    // Orbit Breaker: scramble one enemy's movement for a couple of seconds.
                    if (has.has('orbitbreaker') && ball.timers.orbitbreaker >= 6) {
                        ball.timers.orbitbreaker = 0;
                        enemy.scrambleUntil = time + 2.2;
                        enemy.scrambleDir = random() * Math.PI * 2;
                        objects.push({ kind: 44, x: enemy.x, y: enemy.y, life: 0.7 });
                    }
                    // Star Fragment Shot: fast ricocheting projectiles.
                    if (has.has('starfragment') && ball.timers.starfragment >= 1.6) {
                        ball.timers.starfragment = 0;
                        const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                        for (const turn of [-0.4, 0, 0.4]) {
                            objects.push({ kind: 24, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim + turn) * 420, vy: Math.sin(aim + turn) * 420, life: 2.4, bounces: 3 });
                        }
                    }
                    // Nebula Veil: a fog cloud that slows anyone inside.
                    if (has.has('nebulaveil') && ball.timers.nebulaveil >= 7) {
                        ball.timers.nebulaveil = 0;
                        objects.push({ kind: 45, owner: ball.index, x: enemy.x, y: enemy.y, radius: 95, life: 4.5, slow: 0.5, tick: 0 });
                    }
                    // Constellation Lock: mark a spot, then a beam strikes it.
                    if (has.has('constellationlock') && ball.timers.constellationlock >= 5) {
                        ball.timers.constellationlock = 0;
                        const x = Math.max(30, Math.min(SIZE - 30, enemy.x + enemy.vx * 0.4));
                        const y = Math.max(30, Math.min(SIZE - 30, enemy.y + enemy.vy * 0.4));
                        objects.push({ kind: 46, owner: ball.index, x, y, life: 1.6, struck: false, hurt: 22 });
                    }
                } else {
                    // Supernova Surge: a massive expanding blast.
                    if (has.has('supernova') && ball.timers.supernova >= 5) {
                        ball.timers.supernova = 0;
                        objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: 20 });
                    }
                    // Event Horizon: a black hole that drags players in.
                    if (has.has('eventhorizon') && ball.timers.eventhorizon >= 6) {
                        ball.timers.eventhorizon = 0;
                        objects.push({ kind: 15, owner: ball.index, x: enemy.x, y: enemy.y, life: 2.8, ready: {} });
                    }
                    // Photon Dash: charge in a line leaving a damaging trail of light.
                    if (has.has('photondash') && ball.timers.photondash >= 4) {
                        ball.timers.photondash = 0;
                        ball.dashUntil = time + 0.55;
                        const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                        ball.vx = Math.cos(aim); ball.vy = Math.sin(aim);
                        objects.push({ kind: 7, owner: ball.index, x: ball.x, y: ball.y, life: 2.4 });
                    }
                    // Meteor Swarm: fireballs rain where enemies are.
                    if (has.has('meteorswarm') && ball.timers.meteorswarm >= 2.6) {
                        ball.timers.meteorswarm = 0;
                        const foes = enemiesOf(ball);
                        for (let drop = 0; foes.length && drop < 4; drop++) {
                            const near = foes[drop % foes.length];
                            objects.push({ kind: 16, owner: ball.index, x: Math.max(30, Math.min(SIZE - 30, near.x + between(-90, 90))), y: Math.max(30, Math.min(SIZE - 30, near.y + between(-90, 90))), life: 0.9 });
                        }
                    }
                    // Quantum Split: once, split into two clone balls that chase.
                    if (has.has('quantumsplit') && !ball.quantumUsed) {
                        ball.quantumUsed = true;
                        for (let clone = 0; clone < 2; clone++) {
                            objects.push({ kind: 4, owner: ball.index, x: ball.x, y: ball.y, vx: between(-120, 120), vy: between(-120, 120), life: 7 });
                        }
                    }
                    // Time Dilation Field: a zone where enemies crawl in slow motion.
                    if (has.has('timedilation') && ball.timers.timedilation >= 8) {
                        ball.timers.timedilation = 0;
                        objects.push({ kind: 45, owner: ball.index, x: enemy.x, y: enemy.y, radius: 120, life: 5, slow: 0.35, tick: 0 });
                    }
                }
            }
            // Indigo Demise: Blue Sovereign, Cobalt Wrath, Final Stand.
            if (has.has('indigoshift')) {
                const phase = indigoPhaseOf(ball);
                if (phase !== ball.indigoPhase) {
                    ball.indigoPhase = phase;
                    ball.shiftUntil = time + 1.2;
                    objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: 16 });
                    for (const other of enemiesOf(ball)) {
                        const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        if (d > 320) continue;
                        other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.4;
                        other.frozenUntil = time + 0.9;
                    }
                }
                if (has.has('bluescythe') && ball.timers.bluescythe >= (phase >= 2 ? 1.3 : 1.7)) {
                    ball.timers.bluescythe = 0;
                    const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    const spreads = phase >= 2 ? [-0.35, 0, 0.35] : [-0.2, 0.2];
                    for (const turn of spreads) {
                        objects.push({ kind: 47, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim + turn) * 360, vy: Math.sin(aim + turn) * 360, life: 2.6, hurt: 12, homing: phase >= 2 });
                    }
                }
                if (has.has('icelance') && ball.timers.icelance >= 2.6) {
                    ball.timers.icelance = 0;
                    const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                    objects.push({ kind: 47, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 520, vy: Math.sin(aim) * 520, life: 2.2, hurt: 18, homing: false });
                }
                if (phase >= 2 && has.has('blizzard') && ball.timers.blizzard >= 3.8) {
                    ball.timers.blizzard = 0;
                    const foes = enemiesOf(ball);
                    for (let shard = 0; foes.length && shard < 4; shard++) {
                        const foe = foes[shard % foes.length];
                        const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x) + (random() - 0.5) * 0.8;
                        objects.push({ kind: 47, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 300, vy: Math.sin(aim) * 300, life: 2.8, hurt: 9, homing: true });
                    }
                }
                if (phase >= 2 && has.has('cobaltring') && ball.timers.cobaltring >= 2.6) {
                    ball.timers.cobaltring = 0;
                    objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                    for (const other of enemiesOf(ball)) {
                        if (Math.hypot(other.x - ball.x, other.y - ball.y) < 150 + other.r) { damage(other, 9, ball, 'cobalt'); other.frozenUntil = time + 1; }
                    }
                }
                if (phase === 3 && has.has('demisechain')) {
                    for (const other of enemiesOf(ball)) {
                        const d = Math.hypot(ball.x - other.x, ball.y - other.y) || 1;
                        if (d < 300) {
                            other.vx += ((ball.x - other.x) / d) * 260 * STEP;
                            other.vy += ((ball.y - other.y) / d) * 260 * STEP;
                            objects.push({ kind: 33, x: ball.x, y: ball.y, x2: other.x, y2: other.y, life: 0.12 });
                        }
                    }
                }
                if (phase === 3 && has.has('frostmist')) {
                    ball.auraTick = (ball.auraTick || 0) + STEP;
                    if (ball.auraTick >= 0.5) {
                        ball.auraTick = 0;
                        ball.hp = Math.min(ball.maxHp, ball.hp + 2);
                        for (const other of enemiesOf(ball)) {
                            if (Math.hypot(ball.x - other.x, ball.y - other.y) < 175 + other.r) { damage(other, 3, ball, 'mist'); other.frozenUntil = time + 0.6; }
                        }
                    }
                }
            }
            // Gridlock: Overdrive and Meltdown.
            if (has.has('gridshift')) {
                const phase = gridPhaseOf(ball);
                if (phase !== ball.gridPhase) {
                    ball.gridPhase = phase;
                    ball.shiftUntil = time + 1;
                    objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: 14 });
                }
                if (has.has('neonaura')) {
                    ball.auraTick = (ball.auraTick || 0) + STEP;
                    if (ball.auraTick >= 0.4) {
                        ball.auraTick = 0;
                        for (const other of enemiesOf(ball)) {
                            if (Math.hypot(ball.x - other.x, ball.y - other.y) < ball.r + 36 + other.r) damage(other, 3, ball, 'aura');
                        }
                    }
                }
                if (phase === 1) {
                    if (has.has('chasecars') && ball.timers.chasecars >= 6 && objects.filter(o => o.kind === 4 && o.owner === ball.index).length < 4) {
                        ball.timers.chasecars = 0;
                        for (let c = 0; c < 2; c++) objects.push({ kind: 4, owner: ball.index, x: ball.x, y: ball.y, vx: between(-140, 140), vy: between(-140, 140), life: 9 });
                    }
                    if (has.has('floorgrid') && ball.timers.floorgrid >= 9) {
                        ball.timers.floorgrid = 0;
                        for (let c = 0; c < 14; c++) objects.push({ kind: 48, owner: ball.index, x: between(44, SIZE - 44), y: between(44, SIZE - 44), life: 1.5, armed: false, blown: false, hurt: 16, size: 48 });
                    }
                } else {
                    if (has.has('sweeplaser') && ball.timers.sweeplaser >= 7) {
                        ball.timers.sweeplaser = 0;
                        objects.push({ kind: 49, owner: ball.index, axis: 0, x: 0, y: SIZE / 2, vx: 0, vy: 170, life: SIZE / 170 + 0.2, hurt: 14, struck: new Set() });
                        objects.push({ kind: 49, owner: ball.index, axis: 1, x: SIZE / 2, y: 0, vx: 170, vy: 0, life: SIZE / 170 + 0.2, hurt: 14, struck: new Set() });
                    }
                    if (has.has('glitchfreeze') && ball.timers.glitchfreeze >= 8) {
                        ball.timers.glitchfreeze = 0;
                        for (const other of enemiesOf(ball)) { other.frozenUntil = time + 1.8; other.stunnedUntil = time + 1.8; damage(other, 10, ball, 'glitch'); }
                    }
                    if (has.has('bullethell') && ball.timers.bullethell >= 5) {
                        ball.timers.bullethell = 0;
                        const mode = Math.floor(random() * 3);
                        if (mode === 0) {
                            for (let a = 0; a < 16; a++) { const ang = a / 16 * Math.PI * 2; objects.push({ kind: 14, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(ang) * 220, vy: Math.sin(ang) * 220, life: 2, hurt: 7 }); }
                        } else if (mode === 1) {
                            for (let a = 0; a < 14; a++) { const ang = a * 0.5; objects.push({ kind: 14, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(ang) * (150 + a * 9), vy: Math.sin(ang) * (150 + a * 9), life: 2, hurt: 7 }); }
                        } else {
                            const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                            for (let i = -3; i <= 3; i++) objects.push({ kind: 14, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim + i * 0.12) * 300, vy: Math.sin(aim + i * 0.12) * 300, life: 2, hurt: 7 });
                        }
                    }
                }
            }
            // Malgor the Dread: a heavy tyrant with an overheating core.
            if (has.has('malgorcore')) {
                ball.heat = Math.max(0, (ball.heat || 0) - 6 * STEP);
                const unstable = ball.unstableUntil > time;
                if (has.has('weightmalice') && !unstable) {
                    for (const other of enemiesOf(ball)) {
                        const d = Math.hypot(ball.x - other.x, ball.y - other.y) || 1;
                        if (d < 230) { other.vx += ((ball.x - other.x) / d) * 150 * STEP; other.vy += ((ball.y - other.y) / d) * 150 * STEP; }
                    }
                    const d = Math.hypot(enemy.x - ball.x, enemy.y - ball.y) || 1;
                    ball.vx += ((enemy.x - ball.x) / d) * 260 * STEP;
                    ball.vy += ((enemy.y - ball.y) / d) * 260 * STEP;
                }
                if (has.has('shocksmash') && ball.timers.shocksmash >= 3.6) {
                    ball.timers.shocksmash = 0;
                    ball.heat = Math.min(100, ball.heat + 34);
                    objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                    let landed = false;
                    for (const other of enemiesOf(ball)) {
                        const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                        if (d < 185 + other.r) {
                            landed = true;
                            damage(other, 15, ball, 'smash');
                            other.shieldUntil = 0; other.overshield = 0; other.parryUntil = 0;
                            other.slowedUntil = time + 2; other.slowFactor = 0.55;
                            other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.5;
                        }
                    }
                    if (!landed && ball.heat >= 100) ball.unstableUntil = time + 2.5;
                }
                if (has.has('eyelock') && ball.timers.eyelock >= 5.5) {
                    ball.timers.eyelock = 0;
                    ball.heat = Math.min(100, ball.heat + 18);
                    enemy.scrambleUntil = time + 2.4; enemy.scrambleDir = random() * Math.PI * 2;
                    objects.push({ kind: 50, owner: ball.index, target: enemy.index, x: enemy.x, y: enemy.y, life: 2.4 });
                }
                if (has.has('dominion') && ball.timers.dominion >= 11 && !ball.dominionUntil) {
                    ball.timers.dominion = 0;
                    ball.heat = Math.min(100, ball.heat + 40);
                    ball.dominionUntil = time + 1.6;
                    ball.dominionHeld = enemiesOf(ball).slice(0, 3).map(e => e.index);
                }
                if (ball.dominionUntil) {
                    if (time < ball.dominionUntil) {
                        for (const idx of ball.dominionHeld) {
                            const held = balls[idx];
                            if (!held || !alive(held)) continue;
                            const d = Math.hypot(ball.x - held.x, ball.y - held.y) || 1;
                            held.vx += ((ball.x - held.x) / d) * 360 * STEP;
                            held.vy += ((ball.y - held.y) / d) * 360 * STEP;
                            if (Math.floor(time * 8) % 2 === 0) damage(held, 1.4, ball, 'dominion');
                            objects.push({ kind: 33, x: ball.x, y: ball.y, x2: held.x, y2: held.y, life: 0.12 });
                        }
                    } else {
                        for (const idx of ball.dominionHeld) {
                            const held = balls[idx];
                            if (!held || !alive(held)) continue;
                            const d = Math.hypot(held.x - ball.x, held.y - ball.y) || 1;
                            held.vx = (held.x - ball.x) / d; held.vy = (held.y - ball.y) / d; held.yankUntil = time + 0.6;
                            damage(held, 10, ball, 'betrayal');
                            objects.push({ kind: 8, owner: ball.index, x: held.x, y: held.y, radius: held.r, life: 0.8, struck: new Set([held.index]) });
                        }
                        ball.dominionUntil = 0;
                        ball.dominionHeld = [];
                    }
                }
            }
            // Zyl: crescent wind slashes, twice as fast and doubled below a quarter health.
            const frenzy = has.has('frenzy') && ball.hp < ball.maxHp * 0.4;
            if (has.has('airslash') && ball.timers.airslash >= (frenzy ? 0.6 : 1.2)) {
                ball.timers.airslash = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                for (const spread of frenzy ? [-0.28, 0, 0.28] : [-0.12, 0.12]) {
                    const angle = aim + spread;
                    objects.push({ kind: 31, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(angle) * 460, vy: Math.sin(angle) * 460, life: 1.6, struck: new Set() });
                }
            }
            if (has.has('parry') && ball.timers.parry >= (frenzy ? 2.4 : 3.2)) {
                ball.timers.parry = 0;
                ball.parryUntil = time + 1;
            }
            // Zyl's bladestorm: a ring of eight wind slashes bursts out in every direction.
            if (has.has('bladestorm') && ball.timers.bladestorm >= (frenzy ? 3 : 4.5)) {
                ball.timers.bladestorm = 0;
                for (let i = 0; i < 8; i++) {
                    const angle = ball.katanaAngle + (i / 8) * Math.PI * 2;
                    objects.push({ kind: 31, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(angle) * 400, vy: Math.sin(angle) * 400, life: 1.5, struck: new Set() });
                }
                objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 0.5, struck: new Set(), hurt: 0 });
            }
            // Zyl's bladedash: a lightning lunge straight through the nearest foe, cutting a slash in its wake.
            if (has.has('bladedash') && ball.timers.bladedash >= (frenzy ? 2.2 : 3.4)) {
                ball.timers.bladedash = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                ball.vx = Math.cos(aim) * ball.speed * 3.4;
                ball.vy = Math.sin(aim) * ball.speed * 3.4;
                ball.dashUntil = time + 0.28;
                objects.push({ kind: 31, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 520, vy: Math.sin(aim) * 520, life: 1.4, struck: new Set() });
            }
            // Sable: a Night City edgerunner with a one-time chrome roll and three guns.
            if (has.has('cyberskeleton') && !ball.skeletonRolled && time >= 3.5) {
                ball.skeletonRolled = true;
                if (random() < 0.28) {
                    // Chrome skeleton: healed up, faster, firing twice as quick.
                    ball.skeleton = true;
                    ball.hp = ball.maxHp = Math.round(ball.maxHp * 2.1);
                    objects.push({ kind: 41, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set(), hurt: 0 });
                } else {
                    // Glitched out: a brief stagger.
                    ball.stunnedUntil = time + 1.1;
                    ball.flash = true;
                }
            }
            if (has.has('overclock')) {
                if (ball.timers.overclock >= (ball.skeleton ? 5 : 8)) {
                    ball.timers.overclock = 0;
                    ball.overclockUntil = time + 2.4;
                    ball.reflexUntil = time + 2.4; // afterimages while overclocked
                }
                if (ball.overclockUntil > time) ball.dashUntil = time + 0.1;
            }
            if (has.has('revolver2') && ball.timers.revolver2 >= (ball.skeleton ? 3.5 : 6.5)) {
                ball.timers.revolver2 = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                objects.push({ kind: 14, owner: ball.index, x: ball.x + Math.cos(aim) * ball.r, y: ball.y + Math.sin(aim) * ball.r, vx: Math.cos(aim) * 560, vy: Math.sin(aim) * 560, life: 1.4, hurt: 22, homing: false });
            }
            if (has.has('burstpistol') && ball.timers.burstpistol >= (ball.skeleton ? 2.5 : 4.5)) {
                ball.timers.burstpistol = 0;
                const foes = enemiesOf(ball);
                for (let shot = 0; foes.length && shot < 4; shot++) {
                    const foe = foes[shot % foes.length];
                    const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x) + (random() - 0.5) * 0.3;
                    objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 380, vy: Math.sin(aim) * 380, life: 1.6, hurt: 6.5, homing: true });
                }
            }
            if (has.has('smartgun') && ball.timers.smartgun >= (ball.skeleton ? 3 : 5)) {
                ball.timers.smartgun = 0;
                const foes = enemiesOf(ball);
                for (let round = 0; foes.length && round < 5; round++) {
                    const foe = foes[round % foes.length];
                    const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x) + (random() - 0.5) * 0.5;
                    objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 420, vy: Math.sin(aim) * 420, life: 2, hurt: 8.5, homing: true });
                }
            }
            if (has.has('monowire') && ball.timers.monowire >= (ball.skeleton ? 2.4 : 3.4)) {
                ball.timers.monowire = 0;
                const foes = enemiesOf(ball)
                    .filter(foe => Math.hypot(foe.x - ball.x, foe.y - ball.y) < 240)
                    .sort((p, q) => Math.hypot(p.x - ball.x, p.y - ball.y) - Math.hypot(q.x - ball.x, q.y - ball.y));
                for (const foe of foes.slice(0, 2)) {
                    damage(foe, 12, ball, 'monowire');
                    foe.slowedUntil = time + 0.9; foe.slowFactor = 0.6;
                    objects.push({ kind: 34, x: ball.x, y: ball.y, x2: foe.x, y2: foe.y, life: 0.3 });
                }
            }
            if (has.has('scattergun') && ball.timers.scattergun >= (ball.skeleton ? 9 : 13)) {
                ball.timers.scattergun = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                for (let pellet = -2.5; pellet <= 2.5; pellet++) {
                    const angle = aim + pellet * 0.12;
                    objects.push({ kind: 1, owner: ball.index, x: ball.x + Math.cos(angle) * ball.r, y: ball.y + Math.sin(angle) * ball.r, vx: Math.cos(angle) * 500, vy: Math.sin(angle) * 500, bleed: true });
                }
            }
            // Lovefool: blinks away, mends and fires lock-on hearts.
            if (has.has('blinkaway') && ball.timers.blinkaway >= 15) {
                ball.timers.blinkaway = 0;
                objects.push({ kind: 10, x: ball.x, y: ball.y, life: 0.4 });
                const away = Math.atan2(ball.y - enemy.y, ball.x - enemy.x);
                ball.x = Math.max(40, Math.min(SIZE - 40, enemy.x + Math.cos(away) * 320));
                ball.y = Math.max(40, Math.min(SIZE - 40, enemy.y + Math.sin(away) * 320));
                objects.push({ kind: 10, x: ball.x, y: ball.y, life: 0.4 });
            }
            if (has.has('mend') && ball.timers.mend >= 8) {
                ball.timers.mend = 0;
                ball.hp = Math.min(ball.maxHp, ball.hp + 5);
                objects.push({ kind: 21, x: ball.x, y: ball.y, life: 0.6 });
            }
            if (has.has('heartspikes') && ball.timers.heartspikes >= 3) {
                ball.timers.heartspikes = 0;
                const foes = enemiesOf(ball);
                for (let spike = 0; foes.length && spike < 2; spike++) {
                    const foe = foes[spike % foes.length];
                    const aim = Math.atan2(foe.y - ball.y, foe.x - ball.x);
                    objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 300, vy: Math.sin(aim) * 300, life: 2.2, hurt: 10, homing: true, heart: true });
                }
            }
            if (has.has('heartburst') && ball.hp < ball.maxHp * 0.4 && ball.timers.heartburst >= 6) {
                ball.timers.heartburst = 0;
                objects.push({ kind: 8, owner: ball.index, x: ball.x, y: ball.y, radius: ball.r, life: 1, struck: new Set() });
                for (const other of enemiesOf(ball)) {
                    const d = Math.hypot(other.x - ball.x, other.y - ball.y) || 1;
                    if (d < 220 + other.r) { other.vx = (other.x - ball.x) / d; other.vy = (other.y - ball.y) / d; other.yankUntil = time + 0.35; }
                }
            }
            // Prism: a light boss that sweeps a rainbow beam, flares a reflect shield and rains light.
            if (has.has('prismbeam') && ball.timers.prismbeam >= 4) {
                ball.timers.prismbeam = 0;
                ball.laserUntil = time + 1.6;
                ball.laserAngle = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) - 0.5;
            }
            if (ball.laserUntil > time && has.has('prismbeam')) {
                ball.laserAngle += 1.0 * STEP;
                objects.push({ kind: 51, owner: ball.index, x: ball.x, y: ball.y, angle: ball.laserAngle, life: 0.12 });
                for (const other of enemiesOf(ball)) {
                    const rel = Math.atan2(other.y - ball.y, other.x - ball.x);
                    let off = Math.atan2(Math.sin(rel - ball.laserAngle), Math.cos(rel - ball.laserAngle));
                    if (Math.abs(off) < 0.12) damage(other, 18 * STEP * (ball.hp < ball.maxHp * 0.5 ? 1.5 : 1), ball, 'prismbeam');
                }
            }
            if (has.has('prismshield') && ball.timers.prismshield >= 22) {
                ball.timers.prismshield = 0;
                ball.shieldUntil = time + 3;
                ball.reflectUntil = time + 3;
            }
            if (has.has('prismraid') && ball.timers.prismraid >= 45) {
                ball.timers.prismraid = 0;
                const foes = enemiesOf(ball);
                for (let beam = 0; foes.length && beam < 7; beam++) {
                    const near = foes[beam % foes.length];
                    objects.push({ kind: 16, owner: ball.index, x: Math.max(30, Math.min(SIZE - 30, near.x + between(-80, 80))), y: Math.max(30, Math.min(SIZE - 30, near.y + between(-80, 80))), life: 0.9 });
                }
            }
            // Emberflux: eternal flames that poison and heal, and pool on the ground when they miss.
            if (has.has('flameshot') && ball.timers.flameshot >= 1.5) {
                ball.timers.flameshot = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                objects.push({ kind: 40, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 330, vy: Math.sin(aim) * 330, life: 1.8, hurt: 7, homing: true, ember: true });
            }
            if (has.has('cinderfield')) {
                // Burn anyone standing in a flame pool, and let Emberflux heal from it.
                for (const object of objects) {
                    if (object.kind !== 7 || object.owner !== ball.index) continue;
                    for (const other of enemiesOf(ball)) {
                        if (Math.hypot(other.x - object.x, other.y - object.y) < other.r + 20) {
                            const taken = damage(other, 6 * STEP, ball, 'ember');
                            if (taken > 0) {
                                other.poisonStacks = Math.min(8, (other.poisonStacks || 0) + 0.02);
                                other.poisonUntil = time + 3;
                                ball.hp = Math.min(ball.maxHp, ball.hp + taken * 0.5);
                            }
                        }
                    }
                }
            }
            // Retired: a fan of five star bolts that bounce off a wall once.
            if (has.has('barrage') && ball.timers.barrage >= 3) {
                ball.timers.barrage = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x);
                for (let bolt = -2; bolt <= 2; bolt++) {
                    const angle = aim + bolt * 0.22;
                    objects.push({ kind: 24, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(angle) * 360, vy: Math.sin(angle) * 360, life: 2.4, bounces: 1 });
                }
            }
            // Sapper buries a mine; it arms after a moment (at most 4 down at once).
            if (has.has('sapper') && ball.timers.mines >= 2.6) {
                ball.timers.mines = 0;
                const mine = objects.filter(object => object.kind === 25 && object.owner === ball.index);
                if (mine.length >= 3) mine[0].life = 0;
                objects.push({ kind: 25, owner: ball.index, x: ball.x, y: ball.y, life: 10, arm: 0.6 });
            }
            // Boomerang: one in the air at a time.
            if (has.has('boomerang') && ball.timers.boomerang >= 1.7 && !objects.some(object => object.kind === 26 && object.owner === ball.index)) {
                ball.timers.boomerang = 0;
                const aim = Math.atan2(enemy.y - ball.y, enemy.x - ball.x) + (random() - 0.5) * 0.3;
                objects.push({ kind: 26, owner: ball.index, x: ball.x, y: ball.y, vx: Math.cos(aim) * 520, vy: Math.sin(aim) * 520, life: 3, back: false, struck: new Set() });
            }
            // Turtle pulls into its shell.
            if (has.has('turtle') && ball.timers.shell >= 4.5) {
                ball.timers.shell = 0;
                ball.shellUntil = time + 1.6;
            }
            // Grappler hooks the nearest enemy in range and reels it in.
            if (has.has('grappler') && ball.timers.hook >= 3.6 && Math.hypot(enemy.x - ball.x, enemy.y - ball.y) < 280 + enemy.r) {
                ball.timers.hook = 0;
                objects.push({ kind: 28, x: ball.x, y: ball.y, x2: enemy.x, y2: enemy.y, life: 0.3 });
                damage(enemy, 5, ball, 'hook');
                const reach = Math.hypot(ball.x - enemy.x, ball.y - enemy.y) || 1;
                if (!enemy.has.has('plating')) {
                    enemy.vx = (ball.x - enemy.x) / reach;
                    enemy.vy = (ball.y - enemy.y) / reach;
                    enemy.yankUntil = time + 0.35;
                }
                ball.hookedBoostUntil = time + 1.2;
            }
            // Tar drips puddles as it rolls (old ones dry up first).
            if (has.has('tar') && ball.timers.tar >= 0.45) {
                ball.timers.tar = 0;
                const puddles = objects.filter(object => object.kind === 29 && object.owner === ball.index);
                if (puddles.length >= 9) puddles[0].life = 0;
                objects.push({ kind: 29, owner: ball.index, x: ball.x, y: ball.y, life: 3.5 });
            }
            // Eclipse: blinks behind its target.
            if (has.has('blink') && ball.timers.blink >= 2.8) {
                ball.timers.blink = 0;
                objects.push({ kind: 10, x: ball.x, y: ball.y, life: 0.4 });
                const away = Math.hypot(enemy.vx, enemy.vy) || 1;
                const gap = enemy.r + ball.r + 6;
                ball.x = Math.max(ball.r, Math.min(SIZE - ball.r, enemy.x - (enemy.vx / away) * gap));
                ball.y = Math.max(ball.r, Math.min(SIZE - ball.r, enemy.y - (enemy.vy / away) * gap));
                ball.vx = enemy.x - ball.x;
                ball.vy = enemy.y - ball.y;
                objects.push({ kind: 10, x: ball.x, y: ball.y, life: 0.4 });
            }
        }

        // Poison ticks harder the more stacks there are.
        for (const ball of balls) {
            if (!alive(ball) || ball.poisonUntil <= time) { ball.poisonStacks = ball.poisonUntil <= time ? 0 : ball.poisonStacks; continue; }
            ball.timers.poisonTick = (ball.timers.poisonTick || 0) + STEP;
            if (ball.timers.poisonTick >= 0.5) {
                ball.timers.poisonTick = 0;
                damage(ball, 0.9 * ball.poisonStacks, ball.poisonBy, 'poison');
            }
        }
        // Burning balls take damage over time.
        for (const ball of balls) {
            if (!alive(ball) || ball.burnUntil <= time) continue;
            ball.timers.burnTick = (ball.timers.burnTick || 0) + STEP;
            if (ball.timers.burnTick >= 0.5) {
                ball.timers.burnTick = 0;
                damage(ball, 1.6, ball.burnBy, 'burn');
            }
        }

        // Move, keeping each ball at its own speed, and bounce off the walls.
        for (const ball of balls) {
            if (!alive(ball)) continue;
            // An enemy's reflex boost slows everyone else down while it lasts.
            const slowed = balls.some(other => other.team !== ball.team && other.reflexUntil > time && alive(other));
            // Singularity's event horizon drags on anyone close to it.
            const dragged = balls.some(other => other.team !== ball.team && other.has.has('horizon') && alive(other) && Math.hypot(other.x - ball.x, other.y - ball.y) < 90 + ball.r);
            if (ball.stunnedUntil > time || ball.rootedUntil > time || ball.airUntil > time || ball.comboUntil > time) continue;
            // Solo the Sinner, phase I: sinhaste keeps it a step quicker even before its later frenzies.
            const soloHaste = sinPhase(ball) === 3 ? 1.45 : sinPhase(ball) === 2 ? 1.2 : (sinPhase(ball) === 1 && ball.has.has('sinhaste') ? 1.12 : 1);
            const speed = ball.speed * (ball.frozenUntil > time ? 0.45 : 1) * (ball.dashUntil > time ? 2.3 : 1)
                * (ball.reflexUntil > time ? 1.9 : 1) * (slowed ? 0.35 : 1) * (dragged ? 0.55 : 1)
                * (ball.shellUntil > time ? 0.25 : 1) * (ball.yankUntil > time ? 2.6 : 1) * (ball.tarredUntil > time ? 0.5 : 1)
                * (ball.slowedUntil > time ? ball.slowFactor : 1)
                * soloHaste * (ball.hasteUntil > time ? 1.6 : 1) * ball.rush
                * (hazard === 'zerog' ? 1.3 : 1) * (ball.bumpUntil > time ? 1.5 : 1);
            const current = Math.hypot(ball.vx, ball.vy) || 1;
            // Erebus' Orbit Breaker scrambles the controls: the ball lurches off in a wrong direction.
            if (ball.scrambleUntil > time) {
                ball.scrambleDir += (random() - 0.5) * 0.6;
                ball.vx = Math.cos(ball.scrambleDir) * speed;
                ball.vy = Math.sin(ball.scrambleDir) * speed;
            } else {
                ball.vx = (ball.vx / current) * speed;
                ball.vy = (ball.vy / current) * speed;
            }
            ball.x += ball.vx * STEP;
            ball.y += ball.vy * STEP;
            // Closing walls (a hazard) pull every edge in by the same amount.
            const low = ball.r + inset, high = SIZE - ball.r - inset;
            if (ball.x < low) { ball.x = low; ball.vx = Math.abs(ball.vx); ball.walled = true; }
            if (ball.x > high) { ball.x = high; ball.vx = -Math.abs(ball.vx); ball.walled = true; }
            if (ball.y < low) { ball.y = low; ball.vy = Math.abs(ball.vy); ball.walled = true; }
            if (ball.y > high) { ball.y = high; ball.vy = -Math.abs(ball.vy); ball.walled = true; }
            if (land && land.walls(ball)) ball.walled = true;
        }

        // The balls bump into each other. Teammates bounce off; enemies also hurt each other.
        const hitPower = ball => {
            let power = BALLS[ball.type].contact + (ball.has.has('titan') ? (ball.r - 30) * 0.6 : 0);
            if (ball.has.has('comet')) power = Math.max(power, ball.speed / 27);
            if (ball.dashUntil > time) power *= 1.6;
            return power;
        };
        for (let i = 0; i < balls.length; i++) {
            for (let j = i + 1; j < balls.length; j++) {
                const a = balls[i];
                const b = balls[j];
                if (!alive(a) || !alive(b)) continue;
                if (a.grabbing === b || b.grabbing === a || a.airUntil > time || b.airUntil > time || a.comboUntil > time || b.comboUntil > time) continue;
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const distance = Math.hypot(dx, dy) || 0.01;
                if (distance >= a.r + b.r) continue;
                if (a.team !== b.team && (a.phaseUntil > time || b.phaseUntil > time)) {
                    for (const [phased, other] of [[a, b], [b, a]]) {
                        if (phased.phaseUntil > time && !phased.phaseHit.has(other.index)) {
                            phased.phaseHit.add(other.index);
                            damage(other, 12, phased, 'phase');
                            spark(other.x, other.y);
                        }
                    }
                    continue;
                }
                const nx = dx / distance;
                const ny = dy / distance;
                const overlap = a.r + b.r - distance;
                const massA = a.r * a.r;
                const massB = b.r * b.r;
                a.x -= nx * overlap * (massB / (massA + massB));
                a.y -= ny * overlap * (massB / (massA + massB));
                b.x += nx * overlap * (massA / (massA + massB));
                b.y += ny * overlap * (massA / (massA + massB));
                const relative = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
                if (relative > 0) {
                    const impulse = (2 * relative) / (massA + massB);
                    a.vx -= impulse * massB * nx;
                    a.vy -= impulse * massB * ny;
                    b.vx += impulse * massA * nx;
                    b.vy += impulse * massA * ny;
                }
                const key = i * 64 + j;
                if (a.team !== b.team && time >= (contactReady.get(key) || 0)) {
                    contactReady.set(key, time + 0.3);
                    const powerA = hitPower(a);
                    const powerB = hitPower(b);
                    damage(b, powerA, a, 'body');
                    damage(a, powerB, b, 'body');
                    spark(a.x + nx * a.r, a.y + ny * a.r);
                }
            }
        }

        // Blades.
        for (const ball of balls) {
            if (!alive(ball) || !ball.has.has('blade') || time < ball.bladeReady) continue;
            const [x1, y1, x2, y2] = bladeEnds(ball);
            for (const enemy of enemiesOf(ball)) {
                if (time < ball.bladeReady) break;
                if (enemy.has.has('blade')) {
                    const [ex1, ey1, ex2, ey2] = bladeEnds(enemy);
                    const close = Math.min(
                        segmentDistance(x2, y2, ex1, ey1, ex2, ey2),
                        segmentDistance(ex2, ey2, x1, y1, x2, y2)
                    );
                    if (close < 5) {
                        ball.spin *= -1;
                        enemy.spin *= -1;
                        ball.bladeReady = time + 0.3;
                        enemy.bladeReady = time + 0.3;
                        spark(x2, y2);
                        continue;
                    }
                }
                if (segmentDistance(enemy.x, enemy.y, x1, y1, x2, y2) < enemy.r) {
                    ball.bladeReady = time + 0.3;
                    damage(enemy, 11, ball, 'blade');
                    ball.spin = Math.sign(ball.spin) * Math.min(12, Math.abs(ball.spin) + 0.7);
                    spark(x2, y2);
                }
            }
            for (const object of objects) {
                if (object.kind === 4 && balls[object.owner].team !== ball.team && segmentDistance(object.x, object.y, x1, y1, x2, y2) < 9) object.life = 0;
            }
        }

        // Eclipse's orbiting shards.
        for (const ball of balls) {
            if (!alive(ball) || !ball.has.has('shards')) continue;
            for (let shard = 0; shard < 3; shard++) {
                const angle = ball.angle + (shard / 3) * Math.PI * 2;
                const sx = ball.x + Math.cos(angle) * (ball.r + 16);
                const sy = ball.y + Math.sin(angle) * (ball.r + 16);
                for (const enemy of enemiesOf(ball)) {
                    if (time < (ball.shardReady[enemy.index] || 0)) continue;
                    if (Math.hypot(enemy.x - sx, enemy.y - sy) < enemy.r + 7) {
                        ball.shardReady[enemy.index] = time + 0.35;
                        damage(enemy, 4.5, ball, 'shard');
                        spark(sx, sy);
                    }
                }
            }
        }

        // Retired: two moons circle far out and clip anything they pass.
        for (const ball of balls) {
            if (!alive(ball) || !ball.has.has('moons')) continue;
            ball.moonAngle += 2.4 * STEP;
            ball.moons ||= [0, 1].map(() => { const moon = { kind: 22, owner: ball.index, x: ball.x, y: ball.y, life: 1 }; objects.push(moon); return moon; });
            ball.moons.forEach((moon, index) => {
                const angle = ball.moonAngle + index * Math.PI;
                moon.x = ball.x + Math.cos(angle) * (ball.r + 40);
                moon.y = ball.y + Math.sin(angle) * (ball.r + 40);
                moon.life = 1;
                for (const enemy of enemiesOf(ball)) {
                    const key = `${index}:${enemy.index}`;
                    if (time < (ball.moonReady[key] || 0)) continue;
                    if (Math.hypot(enemy.x - moon.x, enemy.y - moon.y) < enemy.r + 10) {
                        ball.moonReady[key] = time + 0.4;
                        damage(enemy, 6, ball, 'moon');
                        spark(moon.x, moon.y);
                    }
                }
            });
        }
        for (const ball of balls) {
            if (ball.moons && !alive(ball)) { ball.moons.forEach(moon => { moon.life = 0; }); ball.moons = null; }
        }

        // Solo the Sinner, phase III: four burning beams spin around it.
        for (const ball of balls) {
            if (!ball.has.has('hellcross')) continue;
            if (!alive(ball) || sinPhase(ball) !== 3) {
                if (ball.crossLine) { ball.crossLine.life = 0; ball.crossLine = null; }
                continue;
            }
            ball.crossAngle += 0.9 * STEP;
            if (!ball.crossLine) { ball.crossLine = { kind: 38, x: ball.x, y: ball.y, angle: 0, life: 1 }; objects.push(ball.crossLine); }
            Object.assign(ball.crossLine, { x: ball.x, y: ball.y, angle: ball.crossAngle, life: 1 });
            for (let beam = 0; beam < 4; beam++) {
                const angle = ball.crossAngle + beam * Math.PI / 2;
                const x2 = ball.x + Math.cos(angle) * 250;
                const y2 = ball.y + Math.sin(angle) * 250;
                for (const enemy of enemiesOf(ball)) {
                    if (time < (ball.crossReady[enemy.index] || 0)) continue;
                    if (segmentDistance(enemy.x, enemy.y, ball.x, ball.y, x2, y2) < enemy.r + 4) {
                        ball.crossReady[enemy.index] = time + 0.3;
                        damage(enemy, 3.5, ball, 'hellcross');
                    }
                }
            }
        }

        // Solo the Sinner, death phase: Requiem, eight phantom greatswords circle it.
        for (const ball of balls) {
            if (!ball.has.has('requiem')) continue;
            if (!alive(ball) || sinPhase(ball) !== 4) {
                if (ball.requiemRing) { ball.requiemRing.life = 0; ball.requiemRing = null; }
                continue;
            }
            ball.requiemAngle += 2.2 * STEP;
            if (!ball.requiemRing) { ball.requiemRing = { kind: 69, owner: ball.index, x: ball.x, y: ball.y, angle: 0, life: 1 }; objects.push(ball.requiemRing); }
            Object.assign(ball.requiemRing, { x: ball.x, y: ball.y, angle: ball.requiemAngle, life: 1 });
            const foes = enemiesOf(ball);
            for (let sword = 0; sword < 8; sword++) {
                const angle = ball.requiemAngle + sword * Math.PI / 4;
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
                for (const foe of foes) {
                    if (time < (ball.requiemReady[foe.index] || 0)) continue;
                    if (segmentDistance(foe.x, foe.y, ball.x + cos * 62, ball.y + sin * 62, ball.x + cos * 128, ball.y + sin * 128) < foe.r + 5) {
                        ball.requiemReady[foe.index] = time + 0.4;
                        damage(foe, 3.5, ball, 'requiem');
                    }
                }
            }
        }

        // Zyl's katanas: three circle it, six once it's below a quarter health.
        for (const ball of balls) {
            if (!ball.has.has('katanas')) continue;
            if (!alive(ball)) {
                if (ball.katanas) { ball.katanas.forEach(katana => { katana.life = 0; }); ball.katanas = null; }
                continue;
            }
            const count = ball.has.has('frenzy') && ball.hp < ball.maxHp * 0.4 ? 7 : 4;
            ball.katanas ||= [];
            while (ball.katanas.length < count) {
                const katana = { kind: 30, owner: ball.index, x: ball.x, y: ball.y, life: 1, angle: 0 };
                objects.push(katana);
                ball.katanas.push(katana);
            }
            ball.katanaAngle += (count === 7 ? 5 : 3.6) * STEP;
            ball.katanas.forEach((katana, index) => {
                const angle = ball.katanaAngle + (index / count) * Math.PI * 2;
                katana.angle = angle;
                katana.x = ball.x + Math.cos(angle) * (ball.r + 24);
                katana.y = ball.y + Math.sin(angle) * (ball.r + 24);
                katana.life = 1;
                for (const enemy of enemiesOf(ball)) {
                    const key = `${index}:${enemy.index}`;
                    if (time < (ball.katanaReady[key] || 0)) continue;
                    if (Math.hypot(enemy.x - katana.x, enemy.y - katana.y) < enemy.r + 10) {
                        ball.katanaReady[key] = time + 0.35;
                        damage(enemy, 8, ball, 'katana');
                        spark(katana.x, katana.y);
                    }
                }
            });
        }

        // Wil's swords orbit it: two in phase I, four in phase II, six in phase III, eight in its death phase.
        for (const ball of balls) {
            if (!ball.has.has('wilblades')) continue;
            if (!alive(ball)) {
                if (ball.wilSwords) { ball.wilSwords.forEach(sword => { sword.life = 0; }); ball.wilSwords = null; }
                continue;
            }
            const count = [2, 2, 4, 6, 8][wilPhaseOf(ball)];
            ball.wilSwords ||= [];
            while (ball.wilSwords.length < count) {
                const sword = { kind: 70, owner: ball.index, x: ball.x, y: ball.y, life: 1, angle: 0 };
                objects.push(sword);
                ball.wilSwords.push(sword);
            }
            ball.wilSwordAngle += (count >= 8 ? 4.6 : 3.4) * STEP;
            ball.wilSwords.forEach((sword, index) => {
                const angle = ball.wilSwordAngle + (index / count) * Math.PI * 2;
                sword.angle = angle;
                sword.x = ball.x + Math.cos(angle) * (ball.r + 28);
                sword.y = ball.y + Math.sin(angle) * (ball.r + 28);
                sword.life = 1;
                for (const enemy of enemiesOf(ball)) {
                    const key = index * 64 + enemy.index;
                    if (time < (ball.wilSwordReady[key] || 0)) continue;
                    if (Math.hypot(enemy.x - sword.x, enemy.y - sword.y) < enemy.r + 10) {
                        ball.wilSwordReady[key] = time + 0.4;
                        damage(enemy, 6, ball, 'sword');
                        spark(sword.x, sword.y);
                    }
                }
            });
        }

        // Chronos turns incoming arrows, bullets, rockets, minis and acid back around.
        for (const ball of balls) {
            if (!alive(ball) || !ball.has.has('deflect')) continue;
            for (const object of objects) {
                if (![1, 4, 12, 14, 17].includes(object.kind) || object.owner === undefined || balls[object.owner].team === ball.team) continue;
                if (Math.hypot(object.x - ball.x, object.y - ball.y) > ball.r + 40) continue;
                object.owner = ball.index;
                object.vx = -object.vx;
                object.vy = -object.vy;
                spark(object.x, object.y);
            }
        }

        hazardStep();

        // Arrows, bombs, minis, fire, novas and effects.
        for (const object of objects) {
            const owner = object.owner === undefined ? null : balls[object.owner];
            if (object.kind >= 100) {
                kitOf(object.kind).move(object, owner);
            } else if (object.kind === 1) {
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const struck = enemiesOf(owner).find(enemy => Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r);
                if (struck) {
                    damage(struck, object.hurt || 6, owner, 'arrow');
                    // Sable's scattergun leaves a bleed.
                    if (object.bleed) { struck.poisonStacks = Math.min(8, (struck.poisonStacks || 0) + 1); struck.poisonUntil = time + 3; struck.poisonBy = owner; }
                    object.life = 0;
                } else if (object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE) {
                    object.life = 0;
                } else {
                    object.life = 1;
                }
            } else if (object.kind === 36) {
                // Blood rain: a warning circle, then the drop lands.
                object.life -= STEP;
                if (!object.landed && object.life <= 0.3) {
                    object.landed = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 38) damage(enemy, 7, owner, 'bloodrain');
                    }
                }
            } else if (object.kind === 37) {
                // Penance: a crimson shockwave carrying the pain Solo stored up.
                object.life -= STEP;
                object.radius = Math.min(220, object.radius + 340 * STEP);
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(enemy.index)) continue;
                    const distance = Math.hypot(enemy.x - object.x, enemy.y - object.y) || 1;
                    if (Math.abs(distance - object.radius) < enemy.r + 6) {
                        object.struck.add(enemy.index);
                        damage(enemy, object.hurt, owner, 'penance');
                    }
                }
                if (object.radius >= 220) object.life = 0;
            } else if (object.kind === 31) {
                // Zyl's wind slash cuts through everything in its path once.
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                object.life -= STEP;
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(enemy.index)) continue;
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 14) {
                        object.struck.add(enemy.index);
                        damage(enemy, 8, owner, 'slash');
                    }
                }
                if (object.x < -30 || object.y < -30 || object.x > SIZE + 30 || object.y > SIZE + 30) object.life = 0;
            } else if (object.kind === 24) {
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                object.life -= STEP;
                if ((object.x < 0 || object.x > SIZE) && object.bounces > 0) { object.vx = -object.vx; object.bounces -= 1; }
                if ((object.y < 0 || object.y > SIZE) && object.bounces > 0) { object.vy = -object.vy; object.bounces -= 1; }
                const struck = owner && enemiesOf(owner).find(enemy => Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 4);
                if (struck) {
                    damage(struck, 5, owner, 'star');
                    object.life = 0;
                } else if (object.x < -20 || object.y < -20 || object.x > SIZE + 20 || object.y > SIZE + 20) {
                    object.life = 0;
                }
            } else if (object.kind === 2) {
                object.fuse -= STEP;
                object.life = 1;
                if (object.fuse <= 0) {
                    for (const enemy of enemiesOf(owner)) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < 70 + enemy.r) damage(enemy, 16, owner, 'bomb');
                    }
                    object.life = 0;
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                }
            } else if (object.kind === 4) {
                const enemy = nearestEnemy(owner, object.x, object.y);
                object.life -= STEP;
                if (!enemy) continue;
                const ax = enemy.x - object.x;
                const ay = enemy.y - object.y;
                const reach = Math.hypot(ax, ay) || 1;
                object.vx += (ax / reach) * 600 * STEP;
                object.vy += (ay / reach) * 600 * STEP;
                const speed = Math.hypot(object.vx, object.vy) || 1;
                object.vx = (object.vx / speed) * 210;
                object.vy = (object.vy / speed) * 210;
                object.x = Math.max(8, Math.min(SIZE - 8, object.x + object.vx * STEP));
                object.y = Math.max(8, Math.min(SIZE - 8, object.y + object.vy * STEP));
                if (reach < enemy.r + 8 && object.life > 0) {
                    damage(enemy, 5, owner, 'mini');
                    object.life = 0;
                }
            } else if (object.kind === 14) {
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const struck = enemiesOf(owner).find(other => Math.hypot(object.x - other.x, object.y - other.y) < other.r);
                if (struck) {
                    damage(struck, object.hurt, owner, 'bullet');
                    object.life = 0;
                } else {
                    object.life = object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE ? 0 : 1;
                }
            } else if (object.kind === 12) {
                // A rocket steers toward the nearest enemy and blows up on contact.
                object.life -= STEP;
                const enemy = nearestEnemy(owner, object.x, object.y);
                if (enemy) {
                    const ax = enemy.x - object.x;
                    const ay = enemy.y - object.y;
                    const reach = Math.hypot(ax, ay) || 1;
                    object.vx += (ax / reach) * 700 * STEP;
                    object.vy += (ay / reach) * 700 * STEP;
                    const speed = Math.hypot(object.vx, object.vy) || 1;
                    object.vx = (object.vx / speed) * 260;
                    object.vy = (object.vy / speed) * 260;
                }
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const struck = enemiesOf(owner).find(other => Math.hypot(object.x - other.x, object.y - other.y) < other.r + 4);
                const outside = object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE;
                if (struck || outside || object.life <= 0) {
                    for (const other of enemiesOf(owner)) {
                        if (Math.hypot(object.x - other.x, object.y - other.y) < 45 + other.r) damage(other, other === struck ? 9 : 5, owner, 'rocket');
                    }
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                    object.life = 0;
                }
            } else if (object.kind === 15) {
                // A black hole pulls enemies in and crushes anything at its middle.
                object.life -= STEP;
                for (const enemy of enemiesOf(owner)) {
                    const dx = object.x - enemy.x;
                    const dy = object.y - enemy.y;
                    const reach = Math.hypot(dx, dy) || 1;
                    if (reach < 160) {
                        enemy.vx += (dx / reach) * 900 * STEP;
                        enemy.vy += (dy / reach) * 900 * STEP;
                    }
                    if (reach < 40 + enemy.r && time >= (object.ready[enemy.index] || 0)) {
                        object.ready[enemy.index] = time + 0.35;
                        damage(enemy, 4, owner, 'well');
                    }
                }
            } else if (object.kind === 16) {
                // A meteor lands after a short warning.
                object.life -= STEP;
                if (object.life <= 0) {
                    for (const enemy of enemiesOf(owner)) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < 55 + enemy.r) damage(enemy, 16, owner, 'meteor');
                    }
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                }
            } else if (object.kind === 17) {
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const struck = enemiesOf(owner).find(other => Math.hypot(object.x - other.x, object.y - other.y) < other.r + 5);
                if (struck) {
                    damage(struck, 5, owner, 'acid');
                    object.life = 0;
                } else {
                    object.life = object.x < 0 || object.y < 0 || object.x > SIZE || object.y > SIZE ? 0 : 1;
                }
            } else if (object.kind === 18) {
                // Chronos's echo hurts whoever touches it, once each.
                object.life -= STEP;
                for (const enemy of enemiesOf(owner)) {
                    if (object.struck.has(enemy.index)) continue;
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < object.r * 0.85 + enemy.r) {
                        object.struck.add(enemy.index);
                        damage(enemy, 9, owner, 'echo');
                    }
                }
            } else if (object.kind === 25) {
                // A mine arms, then blows up when an enemy rolls over it.
                object.life -= STEP;
                object.arm -= STEP;
                if (object.arm > 0 || !owner) continue;
                const struck = enemiesOf(owner).find(enemy => Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 10);
                if (struck) {
                    for (const enemy of enemiesOf(owner)) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < 50 + enemy.r) damage(enemy, enemy === struck ? 8 : 4, owner, 'mine');
                    }
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                    object.life = 0;
                }
            } else if (object.kind === 26) {
                // The boomerang slows, turns and flies home, hitting each enemy once per leg.
                object.life -= STEP;
                if (!owner || !alive(owner)) { object.life = 0; continue; }
                const hx = owner.x - object.x;
                const hy = owner.y - object.y;
                const home = Math.hypot(hx, hy) || 1;
                object.vx += (hx / home) * 1100 * STEP;
                object.vy += (hy / home) * 1100 * STEP;
                const speed = Math.hypot(object.vx, object.vy) || 1;
                if (speed > 560) { object.vx = (object.vx / speed) * 560; object.vy = (object.vy / speed) * 560; }
                if (!object.back && (object.vx * hx + object.vy * hy) > 0) { object.back = true; object.struck = new Set(); }
                object.x = Math.max(4, Math.min(SIZE - 4, object.x + object.vx * STEP));
                object.y = Math.max(4, Math.min(SIZE - 4, object.y + object.vy * STEP));
                for (const enemy of enemiesOf(owner)) {
                    if (object.struck.has(enemy.index)) continue;
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 10) {
                        object.struck.add(enemy.index);
                        damage(enemy, 9, owner, 'boomerang');
                        spark(object.x, object.y);
                    }
                }
                if (object.back && home < owner.r) object.life = 0;
            } else if (object.kind === 29) {
                // Tar sticks to enemies and slowly eats at them.
                object.life -= STEP;
                if (!owner) continue;
                for (const enemy of enemiesOf(owner)) {
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) >= enemy.r + 14) continue;
                    enemy.tarredUntil = time + 0.6;
                    if (time >= enemy.tarReady) {
                        enemy.tarReady = time + 0.5;
                        damage(enemy, 1.5, owner, 'tar');
                    }
                }
            } else if (object.kind === 71) {
                // Wil's rising sword: bursts out of the floor, then ricochets around the arena.
                object.life -= STEP;
                if (object.delay > 0) object.delay -= STEP;
                else {
                    object.x += object.vx * STEP;
                    object.y += object.vy * STEP;
                    if (object.x < 10 || object.x > SIZE - 10) { object.vx = -object.vx; object.x = Math.max(10, Math.min(SIZE - 10, object.x)); }
                    if (object.y < 10 || object.y > SIZE - 10) { object.vy = -object.vy; object.y = Math.max(10, Math.min(SIZE - 10, object.y)); }
                    for (const enemy of enemiesOf(owner)) {
                        if (time < (object.ready[enemy.index] || 0)) continue;
                        if (Math.hypot(enemy.x - object.x, enemy.y - object.y) < enemy.r + 12) {
                            object.ready[enemy.index] = time + 0.5;
                            damage(enemy, 9, owner, 'sword');
                            spark(object.x, object.y);
                        }
                    }
                }
            } else if (object.kind === 72) {
                // Wil's red star: grows out from it, then everyone inside is slowed or set alight.
                object.life -= STEP;
                if (alive(owner)) { object.x = owner.x; object.y = owner.y; }
                object.radius = Math.min(175, object.radius + 190 * STEP);
                if (object.life <= 0 && !object.done) {
                    object.done = true;
                    for (const enemy of enemiesOf(owner)) {
                        if (Math.hypot(enemy.x - object.x, enemy.y - object.y) > object.radius + enemy.r) continue;
                        damage(enemy, 6, owner, 'star');
                        if (random() < 0.5) { enemy.slowedUntil = time + 3; enemy.slowFactor = 0.5; spark(enemy.x, enemy.y); }
                        else { enemy.burnUntil = Math.max(enemy.burnUntil, time + 3.5); enemy.burnBy = owner; }
                    }
                }
            } else if (object.kind === 74) {
                // Wil's laser warning line, which then fires.
                object.life -= STEP;
                if (object.life <= 0) objects.push({ kind: 75, owner: object.owner, x: object.x, y: object.y, x2: object.x2, y2: object.y2, life: 0.35, struck: new Set() });
            } else if (object.kind === 75) {
                object.life -= STEP;
                const across = object.y === object.y2;
                for (const enemy of enemiesOf(owner)) {
                    if (object.struck.has(enemy.index)) continue;
                    if ((across ? Math.abs(enemy.y - object.y) : Math.abs(enemy.x - object.x)) < enemy.r + 7) {
                        object.struck.add(enemy.index);
                        damage(enemy, 16, owner, 'laser');
                    }
                }
            } else if (object.kind === 79) {
                // Wil's red circle: a warning on the floor, then a field of fire.
                object.life -= STEP;
                if (object.life <= 0) objects.push({ kind: 80, owner: object.owner, x: object.x, y: object.y, radius: object.radius, life: 4 });
            } else if (object.kind === 80 || object.kind === 82) {
                // Wil's hellfire circle and brimstone trail: burn anyone standing in them.
                object.life -= STEP;
                const reach = object.kind === 80 ? object.radius : 14;
                for (const enemy of enemiesOf(owner)) {
                    if (Math.hypot(enemy.x - object.x, enemy.y - object.y) > reach + enemy.r) continue;
                    if (enemy.burnUntil < time + 2) { enemy.burnUntil = time + 2; enemy.burnBy = owner; }
                    if (time >= enemy.fireReady) { enemy.fireReady = time + 0.5; damage(enemy, object.kind === 80 ? 3 : 2.5, owner, 'fire'); }
                }
            } else if (object.kind === 7) {
                object.life -= STEP;
                for (const enemy of enemiesOf(owner)) {
                    if (time >= enemy.fireReady && Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 12) {
                        enemy.fireReady = time + 0.4;
                        damage(enemy, 2.5, owner, 'fire');
                    }
                }
            } else if (object.kind === 8) {
                object.life -= STEP;
                object.radius = Math.min(140, object.radius + 280 * STEP);
                for (const enemy of enemiesOf(owner)) {
                    if (object.struck.has(enemy.index)) continue;
                    const distance = Math.hypot(enemy.x - object.x, enemy.y - object.y) || 1;
                    if (Math.abs(distance - object.radius) < enemy.r) {
                        object.struck.add(enemy.index);
                        damage(enemy, 10, owner, 'nova');
                        enemy.vx = (enemy.x - object.x) / distance;
                        enemy.vy = (enemy.y - object.y) / distance;
                    }
                }
                if (object.radius >= 140) object.life = 0;
            } else if (object.kind === 40) {
                // Hellfire bolt (Solo): homing blood bolts in phase I, a straight lance volley in phase II.
                object.life -= STEP;
                if (object.homing) {
                    const aim = nearestEnemy(owner, object.x, object.y);
                    if (aim) {
                        const ax = aim.x - object.x, ay = aim.y - object.y, reach = Math.hypot(ax, ay) || 1;
                        object.vx += (ax / reach) * 650 * STEP;
                        object.vy += (ay / reach) * 650 * STEP;
                        const sp = Math.hypot(object.vx, object.vy) || 1;
                        object.vx = (object.vx / sp) * 320; object.vy = (object.vy / sp) * 320;
                    }
                }
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                const hit = owner && enemiesOf(owner).find(other => Math.hypot(object.x - other.x, object.y - other.y) < other.r + 4);
                if (hit) {
                    const taken = damage(hit, object.hurt, owner, object.ember ? 'ember' : 'hellbolt');
                    // Emberflux: a flame that lands poisons, heals Emberflux and saps the victim's damage.
                    if (object.ember && owner) {
                        hit.poisonStacks = Math.min(8, (hit.poisonStacks || 0) + 1);
                        hit.poisonUntil = time + 4;
                        hit.poisonBy = owner;
                        if (taken > 0) owner.hp = Math.min(owner.maxHp, owner.hp + taken * 0.6);
                    }
                    objects.push({ kind: 5, x: object.x, y: object.y, life: 0.25 });
                    object.life = 0;
                } else if (object.x < -20 || object.y < -20 || object.x > SIZE + 20 || object.y > SIZE + 20) {
                    object.life = 0;
                } else if (object.ember && object.life <= 0 && owner) {
                    // A flame that misses pools on the ground, burning anyone who rolls through it.
                    objects.push({ kind: 7, owner: owner.index, x: object.x, y: object.y, life: 4 });
                }
            } else if (object.kind === 41) {
                // A great cosmic shockwave: Erebus' phase collapse and its Supernova Surge.
                object.life -= STEP;
                object.radius = Math.min(260, object.radius + 420 * STEP);
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(enemy.index)) continue;
                    const distance = Math.hypot(enemy.x - object.x, enemy.y - object.y) || 1;
                    if (Math.abs(distance - object.radius) < enemy.r + 8) {
                        object.struck.add(enemy.index);
                        damage(enemy, object.hurt, owner, 'supernova');
                        enemy.vx = (enemy.x - object.x) / distance; enemy.vy = (enemy.y - object.y) / distance;
                        enemy.yankUntil = time + 0.25;
                    }
                }
                if (object.radius >= 260) object.life = 0;
            } else if (object.kind === 43) {
                // Gravity Pulse ring: a brief visual implosion (the pull itself is applied when fired).
                object.life -= STEP;
                object.radius = Math.max(0, (object.radius || 0) + 520 * STEP);
            } else if (object.kind === 44) {
                // Orbit Breaker marker: a swirl over a scrambled enemy.
                object.life -= STEP;
            } else if (object.kind === 45) {
                // Nebula Veil / Time Dilation field: anyone enemy inside crawls in slow motion.
                object.life -= STEP;
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < object.radius + enemy.r) {
                        enemy.slowedUntil = time + 0.2;
                        enemy.slowFactor = object.slow;
                    }
                }
                object.tick += STEP;
                if (object.tick >= 0.5) {
                    object.tick = 0;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < object.radius + enemy.r) damage(enemy, 2, owner, 'nebula');
                    }
                }
            } else if (object.kind === 46) {
                // Constellation Lock: a glowing sigil, then a beam strikes the marked spot.
                object.life -= STEP;
                if (!object.struck && object.life <= 0.4) {
                    object.struck = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < 46 + enemy.r) damage(enemy, object.hurt, owner, 'constellation');
                    }
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                }
            } else if (object.kind === 47) {
                // Indigo's blue scythe: a spinning blade that flies, sometimes homing, and freezes on hit.
                object.life -= STEP;
                if (object.homing) {
                    const aim = nearestEnemy(owner, object.x, object.y);
                    if (aim) {
                        const ax = aim.x - object.x, ay = aim.y - object.y, reach = Math.hypot(ax, ay) || 1;
                        object.vx += (ax / reach) * 420 * STEP; object.vy += (ay / reach) * 420 * STEP;
                        const sp = Math.hypot(object.vx, object.vy) || 1;
                        object.vx = (object.vx / sp) * 360; object.vy = (object.vy / sp) * 360;
                    }
                }
                object.x += object.vx * STEP; object.y += object.vy * STEP;
                const cut = owner && enemiesOf(owner).find(other => Math.hypot(object.x - other.x, object.y - other.y) < other.r + 10);
                if (cut) { damage(cut, object.hurt, owner, 'scythe'); cut.frozenUntil = time + 1; object.life = 0; }
                else if (object.x < -20 || object.y < -20 || object.x > SIZE + 20 || object.y > SIZE + 20) object.life = 0;
            } else if (object.kind === 48) {
                // Gridlock floor square: lights up, then explodes on whatever enemy stands on it.
                object.life -= STEP;
                if (!object.armed && object.life <= 0.5) object.armed = true;
                if (object.armed && !object.blown && object.life <= 0.12) {
                    object.blown = true;
                    for (const e of owner ? enemiesOf(owner) : []) {
                        if (Math.abs(e.x - object.x) < object.size / 2 + e.r && Math.abs(e.y - object.y) < object.size / 2 + e.r) damage(e, object.hurt, owner, 'grid');
                    }
                    objects.push({ kind: 5, x: object.x, y: object.y, life: 0.3 });
                }
            } else if (object.kind === 49) {
                // Gridlock sweep laser: a full-width (or full-height) beam travelling across the arena.
                object.life -= STEP;
                object.x += object.vx * STEP; object.y += object.vy * STEP;
                for (const e of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(e.index)) continue;
                    const near = object.axis === 0 ? Math.abs(e.y - object.y) : Math.abs(e.x - object.x);
                    if (near < e.r + 11) { object.struck.add(e.index); damage(e, object.hurt, owner, 'laser'); }
                }
            } else if (object.kind === 50) {
                // Malgor's burning eye: a sigil that tracks its locked target.
                object.life -= STEP;
                const locked = balls[object.target];
                if (locked) { object.x = locked.x; object.y = locked.y; }
            } else if (object.kind === 52) {
                // Solo's golden lure drags every foe nearby toward it, then bursts.
                object.life -= STEP;
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    const dx = object.x - enemy.x;
                    const dy = object.y - enemy.y;
                    const reach = Math.hypot(dx, dy) || 1;
                    if (reach < 260) { enemy.vx += (dx / reach) * 430 * STEP; enemy.vy += (dy / reach) * 430 * STEP; }
                }
                if (!object.burst && object.life <= 0.3) {
                    object.burst = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 70) damage(enemy, 14, owner, 'lure');
                    }
                }
            } else if (object.kind === 53) {
                // The devil's deal: a card hangs over a foe, then flips. It's usually a curse.
                object.life -= STEP;
                const marked = balls[object.target];
                if (marked) { object.x = marked.x; object.y = marked.y - marked.r - 18; }
                if (!object.outcome && object.life <= 0.6) {
                    object.outcome = random() < 0.75 ? 'curse' : 'bless';
                    if (marked && alive(marked)) {
                        if (object.outcome === 'curse') {
                            damage(marked, 18, owner, 'deal');
                            if (!marked.has.has('plating')) marked.stunnedUntil = Math.max(marked.stunnedUntil, time + 0.9);
                        } else {
                            marked.hp = Math.min(marked.maxHp, marked.hp + 6);
                        }
                    }
                }
            } else if (object.kind === 54) {
                // Hellchains: bound foes are dragged together and burn while the chain holds.
                object.life -= STEP;
                const first = balls[object.a];
                const second = balls[object.b];
                if (!first || !second || !alive(first) || !alive(second)) { object.life = 0; continue; }
                object.x = first.x; object.y = first.y; object.x2 = second.x; object.y2 = second.y;
                const dx = second.x - first.x;
                const dy = second.y - first.y;
                const reach = Math.hypot(dx, dy) || 1;
                const ownTeam = owner ? owner.team : -1;
                if (first.team !== ownTeam) { first.vx += (dx / reach) * 380 * STEP; first.vy += (dy / reach) * 380 * STEP; }
                if (second.team !== ownTeam) { second.vx -= (dx / reach) * 380 * STEP; second.vy -= (dy / reach) * 380 * STEP; }
                object.tick += STEP;
                if (object.tick >= 0.5) {
                    object.tick = 0;
                    if (first.team !== ownTeam) damage(first, 2.5, owner, 'hellchains');
                    if (second.team !== ownTeam) damage(second, 2.5, owner, 'hellchains');
                }
            } else if (object.kind === 55) {
                // Inferno pillar: a glowing seal, then a column of fire that sets foes alight.
                object.life -= STEP;
                if (!object.erupted && object.life <= 0.6) {
                    object.erupted = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 30) {
                            damage(enemy, 9, owner, 'inferno');
                            enemy.burnUntil = time + 2.5;
                            enemy.burnBy = owner;
                        }
                    }
                }
            } else if (object.kind === 56 || object.kind === 63) {
                // Crescendo blades and blood-moon crescents fly straight and break on the first foe they hit.
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                object.life -= STEP;
                const struck = owner && enemiesOf(owner).find(enemy => Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 6);
                if (struck) {
                    damage(struck, object.hurt, owner, object.kind === 56 ? 'crescendo' : 'bloodmoon');
                    object.life = 0;
                } else if (object.x < -20 || object.y < -20 || object.x > SIZE + 20 || object.y > SIZE + 20) {
                    object.life = 0;
                }
            } else if (object.kind === 57) {
                // Judgment's gavel tracks the strongest foe, locks on, then slams down.
                object.life -= STEP;
                const marked = balls[object.target];
                if (marked && object.life > 0.7) { object.x = marked.x; object.y = marked.y; }
                if (!object.slammed && object.life <= 0.4) {
                    object.slammed = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(enemy.x - object.x, enemy.y - object.y) < enemy.r + 62) {
                            damage(enemy, 24, owner, 'gavel');
                            if (!enemy.has.has('plating')) enemy.stunnedUntil = Math.max(enemy.stunnedUntil, time + 0.8);
                        }
                    }
                    objects.push({ kind: 3, x: object.x, y: object.y, life: 0.4 });
                }
            } else if (object.kind === 58) {
                // The verdict's mark stays on the condemned for a moment.
                object.life -= STEP;
                const marked = balls[object.target];
                if (marked) { object.x = marked.x; object.y = marked.y; }
            } else if (object.kind === 59) {
                // Purgatory: a ring of fire walls foes in (or out). Touching it burns and throws them back.
                object.life -= STEP;
                object.radius = Math.min(200, object.radius + 400 * STEP);
                if (object.radius >= 200) {
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        const dx = enemy.x - object.x;
                        const dy = enemy.y - object.y;
                        const d = Math.hypot(dx, dy) || 1;
                        if (Math.abs(d - object.radius) >= enemy.r + 8) continue;
                        const side = d < object.radius ? -1 : 1;
                        enemy.vx = (dx / d) * side;
                        enemy.vy = (dy / d) * side;
                        if (time >= (object.ready[enemy.index] || 0)) {
                            object.ready[enemy.index] = time + 0.3;
                            damage(enemy, 3, owner, 'purgatory');
                        }
                    }
                }
            } else if (object.kind === 60) {
                // The black sun drags everyone toward it as it swells, then collapses on every foe at once.
                object.life -= STEP;
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.collapsed) break;
                    const dx = object.x - enemy.x;
                    const dy = object.y - enemy.y;
                    const reach = Math.hypot(dx, dy) || 1;
                    enemy.vx += (dx / reach) * 260 * STEP;
                    enemy.vy += (dy / reach) * 260 * STEP;
                }
                if (!object.collapsed && object.life <= 0.5) {
                    object.collapsed = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        damage(enemy, 10, owner, 'blacksun');
                        if (!enemy.has.has('plating')) enemy.stunnedUntil = Math.max(enemy.stunnedUntil, time + 0.5);
                    }
                }
            } else if (object.kind === 61) {
                // Grave hands: a crack in the floor, then hands burst up and hold whoever is standing there.
                object.life -= STEP;
                if (!object.grabbed && object.life <= 0.6) {
                    object.grabbed = true;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (Math.hypot(object.x - enemy.x, object.y - enemy.y) < enemy.r + 32) {
                            damage(enemy, 9, owner, 'gravehands');
                            if (!enemy.has.has('plating')) enemy.stunnedUntil = Math.max(enemy.stunnedUntil, time + 1.1);
                        }
                    }
                }
            } else if (object.kind === 62) {
                // Solo's shadow doubles tear across the arena, slamming into each foe once.
                object.x += object.vx * STEP;
                object.y += object.vy * STEP;
                object.life -= STEP;
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(enemy.index)) continue;
                    const d = Math.hypot(object.x - enemy.x, object.y - enemy.y) || 1;
                    if (d < enemy.r + 22) {
                        object.struck.add(enemy.index);
                        damage(enemy, 12, owner, 'doppel');
                        enemy.vx = (enemy.x - object.x) / d;
                        enemy.vy = (enemy.y - object.y) / d;
                        enemy.yankUntil = time + 0.3;
                    }
                }
                if (object.x < -40 || object.y < -40 || object.x > SIZE + 40 || object.y > SIZE + 40) object.life = 0;
            } else if (object.kind === 64 || object.kind === 65) {
                // An abyssal rift: a hairline crack across the arena, then it tears wide open.
                object.life -= STEP;
                if (!object.torn && object.life <= 0.55) {
                    object.torn = true;
                    object.kind = 65;
                    for (const enemy of owner ? enemiesOf(owner) : []) {
                        if (segmentDistance(enemy.x, enemy.y, object.x, object.y, object.x2, object.y2) < enemy.r + 18) damage(enemy, 15, owner, 'rift');
                    }
                }
            } else if (object.kind === 66) {
                // Soul-siphon obelisks drain the nearest foe and feed Solo.
                object.life -= STEP;
                object.tick += STEP;
                if (object.tick >= 0.5 && owner) {
                    object.tick = 0;
                    let near = null;
                    let best = 230;
                    for (const enemy of enemiesOf(owner)) {
                        const d = Math.hypot(enemy.x - object.x, enemy.y - object.y) - enemy.r;
                        if (d < best) { best = d; near = enemy; }
                    }
                    if (near) {
                        const taken = damage(near, 2.5, owner, 'siphon');
                        if (taken > 0 && alive(owner)) owner.hp = Math.min(owner.maxHp, owner.hp + taken * 0.4);
                        objects.push({ kind: 34, x: near.x, y: near.y, x2: object.x, y2: object.y, life: 0.3 });
                    }
                }
            } else if (object.kind === 67) {
                // The death knell rolls out, hurting and slowing everyone it passes.
                object.life -= STEP;
                object.radius = Math.min(330, object.radius + 230 * STEP);
                for (const enemy of owner ? enemiesOf(owner) : []) {
                    if (object.struck.has(enemy.index)) continue;
                    if (Math.abs(Math.hypot(enemy.x - object.x, enemy.y - object.y) - object.radius) < enemy.r + 6) {
                        object.struck.add(enemy.index);
                        damage(enemy, 8, owner, 'deathbell');
                        enemy.slowedUntil = time + 1.6;
                        enemy.slowFactor = 0.5;
                    }
                }
                if (object.radius >= 330) object.life = 0;
            } else {
                object.life -= STEP;
            }
        }
        if (land) {
            landShots();
            // Hooks, gusts and shoves happen after the balls have moved, so the walls get the last word.
            for (const ball of balls) if (alive(ball) && !overhead(ball)) land.walls(ball);
        }
        for (let index = objects.length - 1; index >= 0; index--) {
            if (objects[index].life <= 0 && objects[index].kind !== 2) objects.splice(index, 1);
            else if (objects[index].kind === 2 && objects[index].fuse <= 0) objects.splice(index, 1);
        }
        // Old fire burns out first when there is a lot of it.
        while (objects.filter(object => object.kind === 7).length > 24) objects.splice(objects.findIndex(object => object.kind === 7), 1);
        while (objects.filter(object => object.kind === 82).length > 40) objects.splice(objects.findIndex(object => object.kind === 82), 1);

        bringInNext();
        // Solo the Sinner's last stand. When Solo is actually beaten, the arena freezes
        // for a cinematic, everyone is reborn at full health, and a final battle rages
        // for the length of the song.
        if (deathArmed && !reborn) {
            const sinner = balls.find(ball => deathKit(ball) && songFor(ball) && ball.hp <= 0);
            if (sinner) {
                reborn = true;
                for (const ball of balls) { ball.vx = 0; ball.vy = 0; }
                deathMark = { x: Math.round(sinner.x), y: Math.round(sinner.y), i: sinner.index, hold: DEATH_CINEMATIC };
                const holdFrames = Math.max(1, Math.round(DEATH_CINEMATIC * (1 / (STEP * RECORD_EVERY))));
                for (let frame = 0; frame < holdFrames; frame++) record(deathMark);
                // Reborn: everyone back to full health, Solo returns stronger with a new kit.
                for (const ball of balls) {
                    ball.hp = ball.maxHp;
                    ball.frozenUntil = 0; ball.stunnedUntil = 0; ball.burnUntil = 0;
                    ball.poisonUntil = 0; ball.poisonStacks = 0; ball.shackled = null; ball.shackleLine = null;
                    ball.waiting = false;
                    ball.grabbing = null; ball.slowedUntil = 0;
                }
                sinner.reborn = true;
                deathType = sinner.type;
                if (sinner.has.has('deathphase')) {
                    sinner.sinPhase = 4;
                    Object.assign(sinner.timers, { deathbell: 5.7, bloodmoon: 2.5, gravehands: 0.7, rift: 2.5, doppel: 2.5, siphon: 1, blacksun: 1 });
                    sinner.undyingUsed = false;
                    sinner.moonBurst = 0;
                }
                if (sinner.has.has('unyielding')) {
                    // Wil's death phase: every ability from every phase at once, and eight swords.
                    sinner.wilPhase = 4;
                    Object.assign(sinner.timers, { risingblades: 3, redstar: 4, bloodgrapple: 4, gridlasers: 5, futilegrab: 4, fireburst: 5, brimstonedash: 3, hellcircle: 5, wilevade: 12 });
                    if (sinner.grapple) sinner.grapple.line.life = 0;
                    Object.assign(sinner, { grab: null, grapple: null, dashBursts: 0, burstAt: 0, rootedUntil: 0, bloodShield: 120, wardBrokenAt: -9, rush: 1 });
                }
                const songSeconds = Math.max(DEATH_SONG_MIN, Math.min(DEATH_SONG_CAP, songFor(sinner)?.seconds || DEATH_SONG_DEFAULT));
                // The song starts over the cinematic, so the final battle fills the rest of it.
                finalStart = time;
                finalLen = Math.max(20, songSeconds - DEATH_CINEMATIC);
                maxSeconds = time + finalLen;
                // Solo's health scales with the song, so any length of song stays a fair fight.
                sinner.maxHp = Math.round(DEATH_HP_PER_SECOND * finalLen);
                sinner.hp = sinner.maxHp;
                sinnerTeam = sinner.team;
                record();
                continue;
            }
        }
        // Final battle: anyone who falls really goes down, then rises again a few seconds
        // later. If Solo's whole opposition is down at once, Solo wins.
        if (finalStart !== null) {
            for (const ball of balls) {
                if (ball.team === sinnerTeam || ball.waiting) continue;
                if (ball.hp > 0) { ball.respawnAt = null; continue; }
                if (ball.respawnAt == null) { ball.respawnAt = time + DEATH_RESPAWN; continue; }
                if (ball.respawnAt > time) continue;
                const edge = Math.floor(random() * 4);
                const along = ball.r + random() * (SIZE - 2 * ball.r);
                ball.x = edge === 0 ? ball.r + 2 : edge === 1 ? SIZE - ball.r - 2 : along;
                ball.y = edge === 2 ? ball.r + 2 : edge === 3 ? SIZE - ball.r - 2 : edge < 2 ? along : ball.y;
                const angle = random() * Math.PI * 2;
                ball.vx = Math.cos(angle) * 120; ball.vy = Math.sin(angle) * 120;
                ball.hp = ball.maxHp * DEATH_RESPAWN_HP;
                ball.frozenUntil = 0; ball.stunnedUntil = 0; ball.burnUntil = 0;
                ball.poisonUntil = 0; ball.poisonStacks = 0; ball.shackled = null; ball.shackleLine = null;
                ball.shieldUntil = time + 1.5;
                ball.respawnAt = null;
            }
        }
        const standing = [0, 1].map(team => balls.some(ball => ball.team === team && ball.hp > 0));
        if (!standing[0] || !standing[1]) {
            winner = !standing[0] && !standing[1] ? (random() < 0.5 ? 0 : 1) : standing[0] ? 0 : 1;
            record();
            break;
        }
        if (step % RECORD_EVERY === 0) record();
    }
    let timeout = false;
    if (winner === null && finalStart !== null) {
        // The song ran out with Solo still standing: Solo wins the final battle.
        timeout = true;
        winner = favor ?? sinnerTeam;
    }
    if (winner === null) {
        timeout = true;
        const ratios = [0, 1].map(team => {
            const side = balls.filter(ball => ball.team === team);
            return side.reduce((sum, ball) => sum + ball.hp, 0) / side.reduce((sum, ball) => sum + ball.maxHp, 0);
        });
        winner = favor ?? (ratios[0] === ratios[1] ? (random() < 0.5 ? 0 : 1) : ratios[0] > ratios[1] ? 0 : 1);
    }
    return {
        seed,
        winner,
        timeout,
        fps: 1 / (STEP * RECORD_EVERY),
        size: SIZE,
        frames,
        team: balls.map(ball => ball.team),
        hp: balls.map(ball => Math.round(ball.hp)),
        maxHp: balls.map(ball => ball.maxHp),
        deathType,
        // What each Parrot copied, so the viewer can draw it.
        copied: kit?.copied.length ? kit.copied : undefined,
        // Which combo move each side of a 2v2 has.
        combos: duoKit ? duoKit.combos : undefined,
        hazard: land ? { id: hazard, name: map.name, by: map.by, cells: map.cells, bumpers: map.bumpers, portals: map.portals } : hazard ? {
            id: hazard,
            pools: pools.map(pool => [Math.round(pool.x), Math.round(pool.y), Math.round(pool.r)]),
            bumpers: bumpers.map(bumper => [Math.round(bumper.x), Math.round(bumper.y), bumper.r])
        } : null
    };
}

function simulateBattle(typeA, typeB, seed) {
    return simulateFight([[{ type: typeA }], [{ type: typeB }]], seed);
}

// ---- Storage ------------------------------------------------------------------------

function bountyStore(state) {
    const plus = state.extras.plus;
    if (!plainObject(plus.bounties)) plus.bounties = {};
    const store = plus.bounties;
    if (!Array.isArray(store.items)) store.items = [];
    store.items = store.items.filter(item => plainObject(item) && typeof item.target === 'string');
    if (!Number.isSafeInteger(store.nextId)) store.nextId = Math.max(1, ...store.items.map(item => (item.id || 0) + 1));
    if (!plainObject(store.records)) store.records = {};
    return store;
}

function arenaMemory(state) {
    state.arena ||= { battles: new Map(), challenges: new Map(), busy: new Map(), cooldowns: new Map() };
    state.arena.bets ||= new Map();
    return state.arena;
}

function openBounty(state, targetId) {
    return bountyStore(state).items.find(item => item.status === 'open' && item.target === targetId) || null;
}

function bountyView(state, item, deps) {
    const target = state.accounts.get(item.target);
    return {
        id: item.id,
        username: target?.username || item.target,
        avatar: target ? deps.mediaUrl(target, 'avatar') : null,
        amount: item.amount,
        reason: item.reason || '',
        by: item.by,
        at: item.at,
        escapes: item.escapes || 0,
        status: item.status,
        claimedBy: item.claimedBy || null
    };
}

function ballOf(account) {
    return canUseBall(account, account.arenaBall) ? account.arenaBall : DEFAULT_BALL;
}

function fighter(account, deps, state = null) {
    const worn = state ? styles.look(state, account) : undefined;
    return { username: account.username, ball: ballOf(account), avatar: deps.mediaUrl(account, 'avatar'), ...(worn ? { style: worn } : {}) };
}

function battleSummary(battle) {
    return {
        id: battle.id,
        players: battle.players,
        squad: battle.squad || null,
        fighters: battle.raid || battle.armies || battle.squad || battle.cyberpsycho || battle.nemesis || battle.duo ? battle.fighters : undefined,
        duo: battle.duo || undefined,
        armies: battle.armies || null,
        raid: battle.raid || null,
        cyberpsycho: battle.cyberpsycho || false,
        nemesis: battle.nemesis || false,
        winner: battle.winner,
        bounty: battle.bounty,
        practice: Boolean(battle.practice),
        boss: battle.boss || null,
        deathSong: battle.deathSong || null,
        hazard: battle.fight?.hazard?.id || null,
        arena: battle.fight?.hazard?.name,
        tournament: battle.tournament || null,
        relic: battle.relic || undefined,
        at: battle.at,
        endsAt: battle.endsAt
    };
}

function record(store, id) {
    store.records[id] ||= { wins: 0, losses: 0, bounties: 0, earned: 0 };
    return store.records[id];
}

// Ball leveling: every 5 wins with a ball is a level, up to level 5. Each level gives that
// ball 3% more health and 2% more damage, so a main feels earned without breaking fights.
// Dev balls and bot-only balls don't level.
const LEVEL_WINS = 5;
const MAX_BALL_LEVEL = 5;
function ballLevel(store, id, ball) {
    if (!BALLS[ball] || BALLS[ball].devOnly || BALLS[ball].hidden) return 0;
    const wins = Number(store.records[id]?.balls?.[ball]) || 0;
    return Math.min(MAX_BALL_LEVEL, Math.floor(wins / LEVEL_WINS));
}
function levelBoost(level, ball, { hp, power } = {}) {
    if (!level) return { hp, power };
    return {
        hp: Math.round((hp || BALLS[ball].hp || 80) * (1 + 0.03 * level)),
        power: Math.round((power || 1) * (1 + 0.02 * level) * 1000) / 1000
    };
}

// Folds an account's equipped cyberware into a ball's hp/power/speed. Resolves
// the ball's base health when none was passed (level 0), so the health buff has
// something to multiply. Overloaded chrome returns multipliers below 1, so this
// can also weaken a ball — that is the cyberpsychosis nerf.
function withChrome(account, ball, stats = {}) {
    const buffs = chrome.combatBuffs(account);
    return {
        hp: Math.round((stats.hp || BALLS[ball]?.hp || 80) * buffs.hp),
        power: Math.round(((stats.power || 1) * buffs.power) * 1000) / 1000,
        speed: buffs.speed
    };
}
// When someone's cyberpsychosis meter is maxed out, there's a chance a normal
// fight tips over into a cyberpsycho rampage: the challenger spawns juiced up and
// the person they called out answers as a MAXTAC with two gun drones backing them.
const CYBERPSYCHO_CHANCE = 45;
function cyberpsychoReady(account) {
    if (!account || !chrome.load) return false;
    try { return chrome.load(account).psychoRatio >= 1; } catch { return false; }
}
function rollCyberpsycho(account) {
    return cyberpsychoReady(account) && crypto.randomInt(100) < CYBERPSYCHO_CHANCE;
}
function cyberpsychoSides(challenger, target, players, store) {
    const cstats = withChrome(challenger, players[0].ball, levelBoost(ballLevel(store, userId(challenger), players[0].ball), players[0].ball));
    const tstats = withChrome(target, players[1].ball, levelBoost(ballLevel(store, userId(target), players[1].ball), players[1].ball));
    const left = {
        members: [{ type: players[0].ball, hp: Math.round(cstats.hp * 1.3), power: Math.round(cstats.power * 1.45 * 1000) / 1000, speed: cstats.speed * 1.15 }],
        fighters: [players[0]], army: 0
    };
    const drone = () => ({ username: 'MAXTAC Drone', ball: 'drone', avatar: null, bot: true });
    const right = {
        members: [
            { type: players[1].ball, hp: Math.round(tstats.hp * 1.6), power: Math.round(tstats.power * 1.5 * 1000) / 1000, speed: tstats.speed },
            { type: 'drone', hp: 50 },
            { type: 'drone', hp: 50 }
        ],
        fighters: [players[1], drone(), drone()], army: 0
    };
    return { left, right };
}
function countBallWin(store, id, ball) {
    const stats = record(store, id);
    stats.balls ||= {};
    stats.balls[ball] = (Number(stats.balls[ball]) || 0) + 1;
}

// ---- Betting ----------------------------------------------------------------------------
// While a 1v1 challenge waits for an answer, anyone else can put XP on who wins.
// Odds come from each fighter's record and lock in when you bet.
const MIN_BET = 10;
const MAX_BET = 500;
const winRate = (store, id) => {
    const stats = store.records[id] || {};
    return ((Number(stats.wins) || 0) + 1) / ((Number(stats.wins) || 0) + (Number(stats.losses) || 0) + 2);
};
function priceSides(a, b) {
    const price = chance => Math.max(1.1, Math.min(5, Math.round((0.95 / chance) * 100) / 100));
    return { from: price(a / (a + b)), to: price(b / (a + b)) };
}
// A pair's chances are the average of the two of them.
const teamOdds = (store, left, right) => priceSides(...[left, right].map(side => side.reduce((sum, id) => sum + winRate(store, id), 0) / side.length));
function oddsFor(store, fromId, toId) {
    const rate = id => winRate(store, id);
    const a = rate(fromId);
    const b = rate(toId);
    return priceSides(a, b);
}
function betBook(state, id) {
    return arenaMemory(state).bets.get(id) || null;
}
function betView(state, book, viewerId) {
    if (!book) return null;
    const total = side => book.bets.filter(bet => bet.side === side).reduce((sum, bet) => sum + bet.amount, 0);
    const mine = book.bets.find(bet => bet.user === viewerId);
    return {
        id: book.id,
        from: book.names?.from || state.accounts.get(book.from)?.username || book.from,
        to: book.names?.to || state.accounts.get(book.to)?.username || book.to,
        members: book.members?.map(id => state.accounts.get(id)?.username || id),
        odds: book.odds,
        totals: { from: total('from'), to: total('to') },
        count: book.bets.length,
        status: book.status,
        winner: book.winner || null,
        mine: mine ? { side: mine.side, amount: mine.amount, odds: mine.odds } : null
    };
}
async function refundBets(state, d, book, reason) {
    if (!book || book.status !== 'open') return;
    book.status = 'refunded';
    const changed = [];
    for (const bet of book.bets) {
        const account = state.accounts.get(bet.user);
        if (!account || !bet.paid) continue;
        features.addBalance(account, bet.paid);
        changed.push(bet.user);
    }
    if (changed.length) {
        await d.saveAccountsNow(changed).catch(() => {});
        state.usersCache = null;
        d.liveSend(state, changed, 'arenaBetResult', { ...betView(state, book), refunded: true, reason });
    }
    d.liveSend(state, null, 'arenaBets', betView(state, book));
}
async function settleBets(state, d, book, winnerSide) {
    if (!book || book.status !== 'locked') return;
    book.status = 'settled';
    book.winner = winnerSide;
    const changed = [];
    for (const bet of book.bets) {
        const account = state.accounts.get(bet.user);
        if (!account) continue;
        const won = bet.side === winnerSide;
        const payout = won ? Math.floor(bet.amount * bet.odds) : 0;
        if (payout && !d.hasUnlimitedXp(account)) features.addBalance(account, payout);
        changed.push(bet.user);
        d.liveSend(state, [bet.user], 'arenaBetResult', { ...betView(state, book, bet.user), won, payout });
    }
    if (changed.length) {
        await d.saveAccountsNow(changed).catch(() => {});
        state.usersCache = null;
    }
    d.liveSend(state, null, 'arenaBets', betView(state, book));
}

async function betRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const book = betBook(state, match[1]);
    if (!book) throw httpError(404, 'Betting on that fight is over.');
    const id = userId(account);
    if (request.method === 'GET') {
        d.sendJson(ctx.response, 200, { book: betView(state, book, id) });
        return true;
    }
    if (request.method !== 'POST') return false;
    if (book.status !== 'open') throw httpError(409, 'Bets are closed. The fight already started.');
    if (id === book.from || id === book.to || book.members?.includes(id)) throw httpError(400, 'You can’t bet on your own fight.');
    if (book.bets.some(bet => bet.user === id)) throw httpError(409, 'You already bet on this fight.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t bet while muted.');
    const body = await d.readJson(request);
    const side = body.side === 'to' ? 'to' : body.side === 'from' ? 'from' : null;
    if (!side) throw httpError(400, 'Pick a side.');
    const amount = Math.floor(Number(body.amount));
    if (!Number.isFinite(amount) || amount < MIN_BET || amount > MAX_BET) throw httpError(400, `Bets are ${MIN_BET} to ${MAX_BET} XP.`);
    let paid = 0;
    if (!d.hasUnlimitedXp(account)) {
        if (d.spendableXp(account) < amount) throw httpError(400, 'You don’t have that much XP.');
        account.spentXp = (Number(account.spentXp) || 0) + amount;
        try {
            await d.saveAccountsNow([id]);
        } catch (error) {
            account.spentXp -= amount;
            throw error;
        }
        state.usersCache = null;
        paid = amount;
    }
    book.bets.push({ user: id, side, amount, odds: book.odds[side], paid });
    d.liveSend(state, null, 'arenaBets', betView(state, book));
    d.sendJson(ctx.response, 200, { book: betView(state, book, id) });
    return true;
}

// ---- Battles ------------------------------------------------------------------------

// One side of a fight. General Grant never fights alone: his musketeers (4-10)
// come in one at a time first, and he steps in once the last one falls.
function sideFor(player, { hp, power, speed } = {}) {
    if (player.ball !== 'general') return { members: [{ type: player.ball, hp, power, speed }], fighters: [player], army: 0 };
    const army = 4 + crypto.randomInt(7);
    return {
        members: [
            ...Array.from({ length: army }, () => ({ type: 'musketeer', hp: RAID_ENEMY_HP, power, reserve: true })),
            { type: 'general', hp, power, speed, reserve: true }
        ],
        fighters: [
            ...Array.from({ length: army }, (_, index) => ({ username: `${player.username}’s musketeer ${index + 1}`, ball: 'musketeer', avatar: null, bot: true })),
            player
        ],
        army
    };
}

// Runs a fight between two sides built by sideFor; armies get the bigger arena and more time.
// The balls that rise again for a final battle when they have a death song uploaded.
const DEATH_SONG_BALLS = ['solosinned', 'wil'];
function deathSongsFor(state, types) {
    const settings = state.extras?.settings || {};
    const songs = {};
    const songOf = type => (type === 'solosinned' ? settings.deathSong : settings.deathSongs?.[type]);
    for (const type of new Set(types)) {
        // A hybrid with one of them in it rises again too, to that ball's song.
        const part = DEATH_SONG_BALLS.find(id => (BALLS[type]?.hybrid || [type]).includes(id) && songOf(id)?.data);
        if (part) songs[type] = { seconds: songOf(part).seconds, ...(part === type ? {} : { ball: part }) };
    }
    return Object.keys(songs).length ? songs : undefined;
}
const deathSongUrl = type => (type === 'solosinned' ? '/media/arena/death-song' : `/media/arena/death-song/${type}`);
// Runs a fight. With a side to favor (the "your bets win" dev power), it rolls again until that side wins, giving
// it a bigger push each time. On the last push it can't be hurt, and it also wins if time runs out.
const FAVORS = [{}, {}, { hp: 1.5, power: 1.6 }, { hp: 3, power: 4 }, { hp: 3, power: 9, invincible: true }];
function runFight(sides, options, favor = null) {
    for (let step = 0; ; step += 1) {
        const push = FAVORS[step];
        const used = !push.hp ? sides : sides.map((members, team) => team !== favor ? members : members.map(member => ({
            ...member,
            hp: Math.round((member.hp || BALLS[member.type]?.hp || 80) * push.hp),
            power: (member.power || 1) * push.power,
            ...(push.invincible ? { invincible: true } : {})
        })));
        const seed = crypto.randomInt(2 ** 31), rules = push.invincible ? { ...options, favor } : options;
        const fight = simulateFight(used, seed, rules);
        if (favor === null || fight.winner === favor || push.invincible) return { fight, seed, sides: used, options: rules };
    }
}
function fightSides(left, right, { size, maxSeconds, deathSong, deathSongs, hazard, map, favor = null } = {}) {
    const army = left.army || right.army;
    const options = { size: size || (army ? RAID_ARENA : ARENA_SIZE), maxSeconds: maxSeconds || (army ? RAID_MAX_SECONDS : MAX_SECONDS), deathSong, deathSongs };
    // Raids and armies keep their own rules; everything else can take today's hazard.
    if (hazard && hazard !== 'calm' && !army) options.hazard = hazard;
    // Built arenas have room for two a side.
    if (map && !army && left.members.length <= 2 && right.members.length <= 2) options.map = map;
    const { fight, seed, sides, options: used } = runFight([left.members, right.members], options, favor);
    // Enough to replay the exact same fight later without keeping every frame.
    Object.defineProperty(fight, 'recipe', { value: { sides, seed, options: used }, enumerable: false });
    return { fight, fighters: [...left.fighters, ...right.fighters], armies: army ? [left.army, right.army] : null };
}

async function startBattle(ctx, challenger, target, channelId, squad = null, squadRulesFor = null, betId = null, chosenMap = null) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    const now = Date.now();
    const store = bountyStore(state);
    const bounty = openBounty(state, userId(target));
    const team = squad?.length ? squad : [challenger];
    const players = [fighter(challenger, d, state), fighter(target, d, state)];
    const squadFighters = squad?.length ? team.map(member => fighter(member, d, state)) : null;
    const rules = squadRulesFor || squadRules(players[1].ball);
    // Ball levels from past wins.
    players[0].level = ballLevel(store, userId(challenger), players[0].ball);
    players[1].level = ballLevel(store, userId(target), players[1].ball);
    squadFighters?.forEach((member, index) => { member.level = ballLevel(store, userId(team[index]), member.ball); });
    // Cyberpsycho rampage: only on a plain 1v1 (not a squad, not a bounty hunt), and only when the challenger is maxed out.
    const cyberpsycho = !squadFighters && !bounty && players[1].ball !== 'general' && rollCyberpsycho(challenger);
    let left, right;
    if (cyberpsycho) {
        players[0].cyberpsycho = true;
        players[1].maxtac = true;
        ({ left, right } = cyberpsychoSides(challenger, target, players, store));
    } else {
        left = squadFighters
            ? { members: squadFighters.map((member, index) => ({ type: member.ball, ...withChrome(team[index], member.ball, levelBoost(member.level, member.ball, { hp: rules.hp, power: rules.power })) })), fighters: squadFighters, army: 0 }
            : sideFor(players[0], withChrome(challenger, players[0].ball, levelBoost(players[0].level, players[0].ball)));
        right = sideFor(players[1], withChrome(target, players[1].ball, squadFighters ? { power: rules.devPower, hp: rules.devHp } : levelBoost(players[1].level, players[1].ball)));
    }
    // Death songs (Solo the Sinner, Wil), if a developer has set them: they drive the final-battle length and play during it.
    const deathSongs = deathSongsFor(state, players.map(player => player.ball));
    const book = betId ? betBook(state, betId) : null;
    if (book?.status === 'open') {
        book.status = 'locked';
        d.liveSend(state, null, 'arenaBets', betView(state, book));
    }
    const stage = cyberpsycho ? {} : stageFor(state, now, chosenMap);
    if (stage.map) stage.map = fairMap(stage.map);
    // The "your bets win" power never touches a fight that person is in.
    const fixed = book?.bets.find(bet => powers.on(state.accounts.get(bet.user), 'bets') && ![...team, target].some(member => userId(member) === bet.user));
    const favor = fixed ? (fixed.side === 'from' ? 0 : 1) : null;
    const { fight, fighters, armies } = fightSides(left, right, squadFighters ? { size: rules.arena, maxSeconds: rules.maxSeconds, deathSongs, ...stage, favor } : { deathSongs, ...stage, favor });
    // In a plain one on one, both of them walk out first. Everything timed to the end of the fight waits for that.
    const walkouts = squadFighters || cyberpsycho ? null : [challenger, target].map((account, index) => styles.walkout(state, [account], [players[index]], d, store.records));
    const duration = Math.ceil((fight.frames.length / fight.fps) * 1000) + (walkouts ? walkouts.length * styles.WALKOUT_MS : 0);
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        walkouts,
        squad: squadFighters,
        fighters,
        armies,
        winner: fight.winner,
        fight,
        cyberpsycho,
        at: now,
        endsAt: now + duration + 2500,
        bounty: bounty ? { id: bounty.id, amount: bounty.amount, target: target.username } : null,
        deathSong: fight.deathType ? deathSongUrl(deathSongs?.[fight.deathType]?.ball || fight.deathType) : null,
        channel: channelId
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    for (const member of [...team, target]) memory.busy.set(userId(member), battle.endsAt);
    memory.cooldowns.set(userId(challenger), now);

    // The result is settled now, but only announced once the fight has played out.
    const teamWon = fight.winner === 0;
    for (const member of team) record(store, userId(member))[teamWon ? 'wins' : 'losses'] += 1;
    record(store, userId(target))[teamWon ? 'losses' : 'wins'] += 1;
    if (teamWon) team.forEach((member, index) => countBallWin(store, userId(member), (squadFighters ? squadFighters[index] : players[0]).ball));
    else countBallWin(store, userId(target), players[1].ball);
    // Night City turf for the winners' districts.
    for (const member of teamWon ? team : [target]) d.addTurf?.(state, member, 'fight');
    await chipBoss(state, d, [...team, target].map(userId));
    if (book?.status === 'locked') {
        // Pay out once the fight has played out, so nobody's balance spoils the ending.
        const payTimer = setTimeout(() => settleBets(state, d, book, teamWon ? 'from' : 'to').catch(error => console.error(`Bet payout failed: ${error.message}`)), duration + 2500);
        payTimer.unref?.();
    }
    let claimed = false;
    const paid = [];
    if (bounty) {
        if (teamWon) {
            claimed = true;
            bounty.status = 'claimed';
            bounty.claimedBy = team.map(member => member.username).join(', ');
            bounty.claimedAt = new Date(now).toISOString();
            // A squad splits the bounty; the leader keeps anything left over.
            const share = Math.floor(bounty.amount / team.length);
            team.forEach((member, index) => {
                const amount = share + (index === 0 ? bounty.amount - share * team.length : 0);
                features.addXp(member, amount);
                const stats = record(store, userId(member));
                stats.bounties += 1;
                stats.earned += amount;
                paid.push(userId(member));
            });
        } else {
            bounty.escapes = (bounty.escapes || 0) + 1;
        }
    }
    battle.claimed = claimed;
    await d.saveExtras(state);
    if (paid.length) {
        await d.saveAccountsNow(paid);
        state.usersCache = null;
    }
    const teamNames = team.map(member => member.username);
    const listNames = names => names.length < 2 ? `**${names[0]}**` : `${names.slice(0, -1).map(name => `**${name}**`).join(', ')} and **${names.at(-1)}**`;
    d.recordAudit?.(state, { actor: challenger.username, action: 'arena.battle', target: target.username, details: `${squadFighters ? `squad of ${team.length} vs ${players[1].ball}` : `${players[0].ball} vs ${players[1].ball}`}; ${teamWon ? teamNames.join(', ') : target.username} won${claimed ? `; claimed ${bounty.amount} XP bounty` : ''}` });

    const summary = battleSummary(battle);
    d.liveSend(state, [...team, target].map(userId), 'arenaBattle', summary);
    if (channelId) {
        const ballName = player => BALLS[player.ball].name;
        const intro = cyberpsycho
            ? `🔴 **${challenger.username}** went **CYBERPSYCHO**! **${target.username}** answers as a **MAXTAC** unit with two gun drones. Watch the rampage below.`
            : squadFighters
            ? `🛡️ ${listNames(teamNames)} team up against **${target.username}** (${ballName(players[1])})${bounty ? ` for the **${bounty.amount.toLocaleString()} XP** bounty` : ''}! Watch the fight below.`
            : bounty
                ? `🎯 **${challenger.username}** (${ballName(players[0])}) is going after the **${bounty.amount.toLocaleString()} XP** bounty on **${target.username}** (${ballName(players[1])})!`
                : `⚔️ **${challenger.username}** (${ballName(players[0])}) vs **${target.username}** (${ballName(players[1])})! Watch the fight below.`;
        await d.postChannelMessage(state, channelId, 'System', intro, 'system', { battleId: battle.id }).catch(() => {});
        const timer = setTimeout(() => {
            const overtime = fight.timeout ? ' on health when time ran out' : '';
            const text = squadFighters
                ? teamWon
                    ? `🏆 The squad took down **${target.username}**${claimed ? ` and split the **${bounty.amount.toLocaleString()} XP** bounty` : ''}${overtime}!`
                    : `👑 **${target.username}** held off the whole squad${overtime}!`
                : claimed
                    ? `🏆 **${challenger.username}** beat **${target.username}** and claimed the **${bounty.amount.toLocaleString()} XP** bounty!`
                    : bounty
                        ? `🏃 **${target.username}** survived **${challenger.username}**. The ${bounty.amount.toLocaleString()} XP bounty is still up for grabs.`
                        : `🏆 **${teamWon ? challenger.username : target.username}** won the fight against **${teamWon ? target.username : challenger.username}**${overtime}!`;
            d.postChannelMessage(state, channelId, 'System', text, 'system').catch(() => {});
        }, duration + 500);
        timer.unref?.();
    }
    return battle;
}

// Practice fights against the Orbit bot: instant, private, and nothing is at stake.
const BOT_NAME = 'Orbit';
function practiceBattle(ctx, account, botBall, force = false, nemesis = false, map = null) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    const ids = Object.keys(BALLS).filter(id => !BALLS[id].devOnly && !BALLS[id].hidden);
    const ball = nemesis ? 'nemesis' : (canUseBall(account, botBall) ? botBall : ids[crypto.randomInt(ids.length)]);
    const players = [fighter(account, d, state), { username: nemesis ? 'NEMESIS' : BOT_NAME, ball, avatar: null, bot: true }];
    const cyberpsycho = !nemesis && !map && ball !== 'general' && (force || rollCyberpsycho(account));
    let left, right, fightOpts;
    if (nemesis) {
        // An unkillable bot that hits hard: you take your normal ball + chrome in and try to last.
        left = sideFor(players[0], withChrome(account, players[0].ball));
        right = { members: [{ type: 'nemesis', hp: 9999, power: 1.9, invincible: true }], fighters: [players[1]], army: 0 };
        fightOpts = { maxSeconds: 60 };
    } else if (cyberpsycho) {
        players[0].cyberpsycho = true;
        players[1].maxtac = true;
        const cstats = withChrome(account, players[0].ball);
        const drone = () => ({ username: 'MAXTAC Drone', ball: 'drone', avatar: null, bot: true });
        left = { members: [{ type: players[0].ball, hp: Math.round(cstats.hp * 1.3), power: Math.round(cstats.power * 1.45 * 1000) / 1000, speed: cstats.speed * 1.15 }], fighters: [players[0]], army: 0 };
        right = { members: [{ type: ball, hp: Math.round((BALLS[ball]?.hp || 80) * 1.6), power: 1.5 }, { type: 'drone', hp: 50 }, { type: 'drone', hp: 50 }], fighters: [players[1], drone(), drone()], army: 0 };
    } else {
        left = sideFor(players[0], withChrome(account, players[0].ball));
        right = sideFor(players[1]);
        // Practice fights get today's arena hazard too; nemesis and cyberpsycho keep their own rules.
        fightOpts = stageFor(ctx.state, Date.now(), map);
    }
    const { fight, fighters, armies } = fightSides(left, right, fightOpts);
    const now = Date.now();
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        fighters,
        armies,
        winner: fight.winner,
        fight,
        cyberpsycho,
        nemesis,
        at: now,
        endsAt: now + Math.ceil((fight.frames.length / fight.fps) * 1000) + 2500,
        bounty: null,
        practice: true,
        owner: userId(account)
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    return battle;
}

// ---- Boss of the week ---------------------------------------------------------------
// One giant boss a week with a big shared health pool. Everyone attacks it once an hour
// (and every real fight chips a little off). Beat it and everyone who hit it gets paid.
const BOSS_HP = 15000;
const BOSS_ATTACK_MS = 60 * 60 * 1000;
const BOSS_MAX_HIT = 400;
const BOSS_FIGHT_HP = 3000;
const BOSS_FIGHT_CHIP = 25;
const BOSS_POOL = 3000;
const BOSS_BASE_REWARD = 100;
const BOSS_NAMES = ['The Behemoth', 'Grimjaw', 'The Molten King', 'Sir Crumbleton', 'The Hollow Giant', 'Mawthorn', 'The Gloomwyrm', 'Old Rustbelly'];

function weekKey(now = Date.now()) {
    const date = new Date(now);
    const day = (date.getUTCDay() + 6) % 7; // Monday = 0
    const monday = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day);
    return new Date(monday).toISOString().slice(0, 10);
}

function bossStore(state, now = Date.now()) {
    const plus = state.extras.plus;
    const week = weekKey(now);
    if (!plainObject(plus.boss) || plus.boss.week !== week) {
        const previous = plainObject(plus.boss) ? plus.boss : null;
        const number = (Number(previous?.number) || 0) + 1;
        plus.boss = {
            week,
            number,
            name: BOSS_NAMES[(number - 1) % BOSS_NAMES.length],
            hp: BOSS_HP,
            maxHp: BOSS_HP,
            hitters: {},
            lastAttack: {},
            defeatedAt: null,
            lastResult: previous ? { name: previous.name, defeated: Boolean(previous.defeatedAt), hitters: Object.keys(previous.hitters || {}).length } : null
        };
    }
    const boss = plus.boss;
    if (!plainObject(boss.hitters)) boss.hitters = {};
    if (!plainObject(boss.lastAttack)) boss.lastAttack = {};
    return boss;
}

function bossView(state, account, now = Date.now()) {
    const boss = bossStore(state, now);
    const id = account ? userId(account) : null;
    const top = Object.entries(boss.hitters)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([hitter, damage]) => ({ username: state.accounts.get(hitter)?.username || hitter, damage }));
    const next = id ? (Number(boss.lastAttack[id]) || 0) + BOSS_ATTACK_MS : 0;
    const monday = Date.parse(`${boss.week}T00:00:00Z`) + 7 * 86400000;
    return {
        name: boss.name,
        number: boss.number,
        hp: Math.max(0, Math.round(boss.hp)),
        maxHp: boss.maxHp,
        defeated: Boolean(boss.defeatedAt),
        top,
        hitters: Object.keys(boss.hitters).length,
        mine: id ? Math.round(boss.hitters[id] || 0) : 0,
        readyAt: id && !unlimitedAttacks(account) && next > now ? next : null,
        endsAt: monday,
        lastResult: boss.lastResult || null
    };
}

function unlimitedAttacks(account) {
    return account?.role === 'developer';
}

// Damage the boss; returns true when this hit finished it off.
function hurtBoss(state, id, amount) {
    const boss = bossStore(state);
    if (boss.defeatedAt || amount <= 0) return false;
    const dealt = Math.min(amount, boss.hp);
    boss.hp -= dealt;
    boss.hitters[id] = Math.round((Number(boss.hitters[id]) || 0) + dealt);
    if (boss.hp > 0) return false;
    boss.hp = 0;
    boss.defeatedAt = new Date().toISOString();
    return true;
}

async function rewardBoss(state, d) {
    const boss = bossStore(state);
    const total = Object.values(boss.hitters).reduce((sum, value) => sum + value, 0) || 1;
    const paid = [];
    for (const [id, damage] of Object.entries(boss.hitters)) {
        const account = state.accounts.get(id);
        if (!account) continue;
        const reward = BOSS_BASE_REWARD + Math.floor(BOSS_POOL * (damage / total));
        if (!d.hasUnlimitedXp(account)) features.addXp(account, reward);
        paid.push(id);
        d.liveSend(state, [id], 'arenaBossReward', { name: boss.name, reward, damage });
    }
    if (paid.length) {
        await d.saveAccountsNow(paid).catch(() => {});
        state.usersCache = null;
    }
    const top = Object.entries(boss.hitters).sort((a, b) => b[1] - a[1])[0];
    const general = d.getChannel(state, 'general') ? 'general' : null;
    if (general) {
        await d.postChannelMessage(state, general, 'System',
            `👹 **${boss.name}** has fallen! ${paid.length} fighter${paid.length === 1 ? '' : 's'} took it down together${top ? `, led by **${state.accounts.get(top[0])?.username || top[0]}** with ${top[1].toLocaleString()} damage` : ''}. Rewards are on their way. A new boss shows up on Monday.`,
            'system').catch(() => {});
    }
}

// Real fights between members chip a little off the boss too.
async function chipBoss(state, d, ids) {
    let killed = false;
    for (const id of ids) {
        killed = hurtBoss(state, id, BOSS_FIGHT_CHIP) || killed;
        d.gridPower?.(state, id, 'fight');
    }
    if (killed) await rewardBoss(state, d);
}

async function bossRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    const now = Date.now();
    if (request.method === 'GET' && !match[1]) {
        d.sendJson(ctx.response, 200, { boss: bossView(state, account, now) });
        return true;
    }
    if (request.method !== 'POST' || match[1] !== '/attack') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t fight while muted.');
    const boss = bossStore(state, now);
    if (boss.defeatedAt) throw httpError(409, `${boss.name} is already beaten. A new boss shows up on Monday.`);
    const id = userId(account);
    const wait = (Number(boss.lastAttack[id]) || 0) + BOSS_ATTACK_MS - now;
    if (wait > 0 && !unlimitedAttacks(account)) throw httpError(429, `You can attack again in ${Math.ceil(wait / 60000)} min.`);
    checkFighter(state, account, 'You’re');
    const memory = arenaMemory(state);
    const players = [fighter(account, d, state), { username: boss.name, ball: 'behemoth', avatar: null, bot: true }];
    players[0].level = ballLevel(bountyStore(state), id, players[0].ball);
    const startHp = Math.min(BOSS_FIGHT_HP, Math.max(1, Math.round(boss.hp)));
    const { fight, fighters, armies } = fightSides(
        sideFor(players[0], withChrome(account, players[0].ball, levelBoost(players[0].level, players[0].ball))),
        { members: [{ type: 'behemoth', hp: startHp }], fighters: [players[1]], army: 0 },
        { maxSeconds: 30 }
    );
    const last = fight.frames.at(-1).b;
    const bossBall = last[last.length - 1];
    const damage = Math.max(0, Math.min(BOSS_MAX_HIT, Math.round(startHp - Math.max(0, bossBall[2]))));
    boss.lastAttack[id] = now;
    const killed = hurtBoss(state, id, damage);
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players,
        fighters,
        armies,
        winner: fight.winner,
        fight,
        at: now,
        endsAt: now + Math.ceil((fight.frames.length / fight.fps) * 1000) + 2500,
        bounty: null,
        practice: true,
        boss: { name: boss.name, damage },
        owner: id
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    memory.busy.set(id, battle.endsAt);
    await d.saveExtras(state);
    if (killed) {
        const timer = setTimeout(() => rewardBoss(state, d).then(() => d.saveExtras(state)).catch(error => console.error(`Boss rewards failed: ${error.message}`)), battle.endsAt - now);
        timer.unref?.();
    }
    d.liveSend(state, null, 'arenaBoss', bossView(state, null));
    d.sendJson(ctx.response, 200, { battle: battleSummary(battle), damage, killed, boss: bossView(state, account) });
    return true;
}

function checkFighter(state, account, label) {
    const memory = arenaMemory(state);
    if ((memory.busy.get(userId(account)) || 0) > Date.now()) throw httpError(409, `${label} already in a fight.`);
}

async function challengeRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start fights while muted.');
    const body = await d.readJson(request);
    const wanted = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    if (wanted === BOT_NAME.toLowerCase() && !state.accounts.has(wanted)) {
        // Developers can force a cyberpsycho practice bout to try it out.
        const canForce = ['developer', 'owner', 'coowner'].includes(account.role);
        const battle = practiceBattle(ctx, account, body.botBall, canForce && Boolean(body.cyberpsycho), Boolean(body.nemesis), body.nemesis ? null : maps.pick(state, account, body.arena, { open: false }));
        d.sendJson(ctx.response, 200, { battle: battleSummary(battle), practice: true });
        return true;
    }
    const target = state.accounts.get(wanted);
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    if (userId(target) === userId(account)) throw httpError(400, 'You can’t fight yourself.');
    const memory = arenaMemory(state);
    const wait = CHALLENGE_COOLDOWN_MS - (Date.now() - (memory.cooldowns.get(userId(account)) || 0));
    if (wait > 0) throw httpError(429, `Catch your breath first. Try again in ${Math.ceil(wait / 1000)}s.`);
    checkFighter(state, account, 'You’re');
    checkFighter(state, target, `${target.username} is`);
    const channelId = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, userId(account))
        ? body.channel : '';
    const usingDevBall = BALLS[ballOf(target)].devOnly;
    // Squads have their own arena, sized for them.
    const map = body.squad ? null : maps.pick(state, account, body.arena);
    if (body.squad && !usingDevBall) throw httpError(400, `Squads can only take on someone using a developer ball, and ${target.username} isn’t.`);
    // Wanted members can't run from a challenge.
    if (!body.squad && openBounty(state, userId(target))) {
        const battle = await startBattle(ctx, account, target, channelId, null, null, null, map);
        d.sendJson(ctx.response, 200, { battle: battleSummary(battle) });
        return true;
    }
    for (const [id, item] of memory.challenges) {
        if (item.expires < Date.now()) memory.challenges.delete(id);
        else if (item.from === userId(account) && item.to === userId(target)) throw httpError(409, `You already challenged ${target.username}. Wait for them to answer.`);
    }
    const challenge = {
        id: crypto.randomBytes(6).toString('hex'),
        from: userId(account),
        to: userId(target),
        channel: channelId,
        expires: Date.now() + CHALLENGE_MS,
        opens: Date.now() + ANSWER_WAIT_MS,
        squad: body.squad ? [userId(account)] : null,
        rules: squadRules(ballOf(target)),
        map
    };
    memory.challenges.set(challenge.id, challenge);
    d.liveSend(state, [userId(target)], 'arenaChallenge', challengeView(state, challenge, d));
    if (!challenge.squad && channelId) {
        const store = bountyStore(state);
        const book = { id: challenge.id, from: challenge.from, to: challenge.to, odds: oddsFor(store, challenge.from, challenge.to), bets: [], status: 'open' };
        memory.bets.set(book.id, book);
        while (memory.bets.size > 200) memory.bets.delete(memory.bets.keys().next().value);
        const refundTimer = setTimeout(() => refundBets(state, d, book, `${target.username} never answered.`).catch(() => {}), CHALLENGE_MS + 3000);
        refundTimer.unref?.();
        await d.postChannelMessage(state, channelId, 'System',
            `⚔️ **${account.username}** (${BALLS[ballOf(account)].name}) challenged **${target.username}** (${BALLS[ballOf(target)].name})${map ? ` on **${map.name}**` : ''}! Place your bets! They can answer in ${ANSWER_WAIT_MS / 1000} seconds.`,
            'system', { betId: book.id }).catch(() => {});
    }
    if (challenge.squad) {
        // Wanted members can't run: the squad goes in when it's full or time runs out.
        if (openBounty(state, userId(target))) {
            const timer = setTimeout(() => {
                if (memory.challenges.get(challenge.id) !== challenge) return;
                launchSquad(ctx, challenge).catch(error => console.error(`Squad fight failed: ${error.message}`));
            }, CHALLENGE_MS);
            timer.unref?.();
        }
        if (channelId) {
            await d.postChannelMessage(state, channelId, 'System',
                `🛡️ **${account.username}** is putting a squad together to take on **${target.username}** and their ${BALLS[ballOf(target)].name} dev ball! Up to ${challenge.rules.size} can join, each with ${challenge.rules.hp} health and ${challenge.rules.power >= 2 ? 'double' : 'extra'} damage.`,
                'system', { squadId: challenge.id }).catch(() => {});
        }
        d.liveSend(state, null, 'arenaSquad', squadView(state, challenge));
    }
    d.sendJson(ctx.response, 200, { pending: true, target: target.username, expiresIn: CHALLENGE_MS, squad: Boolean(challenge.squad), squadId: challenge.squad ? challenge.id : null, squadHint: !challenge.squad && usingDevBall });
    return true;
}

function challengeView(state, challenge, d) {
    const from = state.accounts.get(challenge.from);
    return {
        id: challenge.id,
        from: fighter(from, d),
        expires: challenge.expires,
        opensIn: Math.max(0, challenge.opens - Date.now()),
        squad: challenge.squad ? challenge.squad.map(id => state.accounts.get(id)?.username).filter(Boolean) : null,
        wanted: Boolean(openBounty(state, challenge.to)),
        arena: challenge.map || undefined,
        rules: challenge.squad ? { size: challenge.rules.size, hp: challenge.rules.hp, power: challenge.rules.power } : undefined
    };
}

function squadView(state, challenge, closed = false) {
    return {
        id: challenge.id,
        leader: state.accounts.get(challenge.from)?.username,
        target: state.accounts.get(challenge.to)?.username,
        members: (challenge.squad || []).map(id => state.accounts.get(id)?.username).filter(Boolean),
        max: (challenge.rules || squadRules()).size,
        expires: challenge.expires,
        closed
    };
}

// Starts a squad fight with whoever is still free.
async function launchSquad(ctx, challenge) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    memory.challenges.delete(challenge.id);
    d.liveSend(state, null, 'arenaSquad', squadView(state, challenge, true));
    const target = state.accounts.get(challenge.to);
    const leader = state.accounts.get(challenge.from);
    if (!target || !leader) return null;
    const free = account => account && !account.banned && (memory.busy.get(userId(account)) || 0) <= Date.now();
    const squad = challenge.squad.map(id => state.accounts.get(id)).filter(free);
    if (!squad.length || !free(target)) return null;
    return startBattle(ctx, squad[0], target, challenge.channel, squad, challenge.rules);
}

async function joinSquadRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const memory = arenaMemory(state);
    const challenge = memory.challenges.get(match[1]);
    if (!challenge?.squad || challenge.expires < Date.now()) throw httpError(404, 'That squad already left.');
    if (challenge.to === userId(account)) throw httpError(400, 'You can’t join the squad that’s after you.');
    if (challenge.squad.includes(userId(account))) throw httpError(409, 'You’re already in this squad.');
    if (challenge.squad.length >= challenge.rules.size) throw httpError(409, 'The squad is full.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t fight while muted.');
    checkFighter(state, account, 'You’re');
    challenge.squad.push(userId(account));
    d.liveSend(state, null, 'arenaSquad', squadView(state, challenge));
    d.liveSend(state, [challenge.to], 'arenaChallenge', challengeView(state, challenge, d));
    let battle = null;
    if (challenge.squad.length >= challenge.rules.size && openBounty(state, challenge.to)) battle = await launchSquad(ctx, challenge);
    d.sendJson(ctx.response, 200, { squad: squadView(state, challenge, Boolean(battle)), battle: battle ? battleSummary(battle) : null });
    return true;
}

async function answerRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const memory = arenaMemory(state);
    const challenge = memory.challenges.get(match[1]);
    if (challenge && challenge.expires < Date.now()) memory.challenges.delete(match[1]);
    if (!challenge || challenge.to !== userId(account) || challenge.expires < Date.now()) throw httpError(404, 'That challenge has run out.');
    const early = challenge.opens - Date.now();
    if (early > 0) throw httpError(425, `Give people a chance to bet first. You can answer in ${Math.ceil(early / 1000)}s.`);
    if (challenge.squad && match[2] === 'decline' && openBounty(state, challenge.to)) throw httpError(403, 'You’re wanted, so you can’t turn down a squad.');
    memory.challenges.delete(challenge.id);
    const challenger = state.accounts.get(challenge.from);
    if (!challenger) throw httpError(404, 'That member is gone.');
    if (challenge.squad) {
        if (match[2] === 'decline') {
            d.liveSend(state, challenge.squad, 'arenaDeclined', { username: account.username });
            d.liveSend(state, null, 'arenaSquad', squadView(state, challenge, true));
            d.sendJson(ctx.response, 200, { declined: true });
            return true;
        }
        checkFighter(state, account, 'You’re');
        const battle = await launchSquad(ctx, challenge);
        if (!battle) throw httpError(409, 'The squad is busy in other fights.');
        d.sendJson(ctx.response, 200, { battle: battleSummary(battle) });
        return true;
    }
    if (match[2] === 'decline') {
        d.liveSend(state, [challenge.from], 'arenaDeclined', { username: account.username });
        await refundBets(state, d, betBook(state, challenge.id), `${account.username} turned down the fight.`);
        d.sendJson(ctx.response, 200, { declined: true });
        return true;
    }
    checkFighter(state, account, 'You’re');
    checkFighter(state, challenger, `${challenger.username} is`);
    const battle = await startBattle(ctx, challenger, account, challenge.channel, null, null, challenge.id, challenge.map);
    d.sendJson(ctx.response, 200, { battle: battleSummary(battle) });
    return true;
}

async function battleRoute(ctx, match) {
    const { state, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const battle = arenaMemory(state).battles.get(match[1]);
    if (!battle) throw httpError(404, 'That fight is too old to watch.');
    // Who has this fight open, so the crowd can throw things at each other's screens.
    if (ctx.account) (battle.crowd ||= new Map()).set(userId(ctx.account), { last: 0, thrown: 0 });
    const build = () => JSON.stringify({ battle: { ...battleSummary(battle), walkouts: battle.walkouts || undefined, fight: battle.fight, balls: roster(null, true, new Set((battle.fighters || battle.players).map(player => player.ball))) } });
    // Everyone watching gets the same replay, so it's built and compressed once.
    if (d.sendSharedJson) d.sendSharedJson(ctx.response, battle, build);
    else d.sendJson(ctx.response, 200, JSON.parse(build()));
    return true;
}

// The crowd: a tomato or a rose for everyone watching the same fight. It never touches the fight.
const THROWABLE = new Set(['tomato', 'rose']);
const THROW_GAP_MS = 350;
const THROWS_PER_FIGHT = 40;
async function throwRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const battle = arenaMemory(state).battles.get(match[1]);
    const seat = battle?.crowd?.get(userId(account));
    if (!seat) throw httpError(404, 'Open the fight first.');
    const body = await d.readJson(request);
    if (!THROWABLE.has(body.what)) throw httpError(400, 'You can throw a tomato or a rose.');
    const now = Date.now();
    if (seat.thrown >= THROWS_PER_FIGHT) throw httpError(429, 'You’re out of things to throw.');
    if (now - seat.last < THROW_GAP_MS) throw httpError(429, 'Easy! One at a time.');
    seat.last = now;
    seat.thrown += 1;
    const place = value => Math.round(Math.min(0.95, Math.max(0.05, Number(value) || 0.5)) * 100) / 100;
    // A ghosted member's throws only show up on their own screen.
    const others = d.accountIsGhosted?.(account) ? [] : [...battle.crowd.keys()].filter(id => id !== userId(account));
    if (others.length) d.liveSend(state, others, 'arenaThrow', { id: battle.id, what: body.what, x: place(body.x), y: place(body.y) });
    d.sendJson(ctx.response, 200, { ok: true, left: THROWS_PER_FIGHT - seat.thrown });
    return true;
}

async function ballRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    if (!BALLS[body.ball]) throw httpError(400, 'Pick one of the balls.');
    if (!canUseBall(account, body.ball)) throw httpError(403, 'That ball is for developers only. A developer can give you access.');
    const before = account.arenaBall;
    account.arenaBall = body.ball;
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        account.arenaBall = before;
        throw error;
    }
    state.usersCache = null;
    d.sendJson(ctx.response, 200, { ball: account.arenaBall });
    return true;
}

// ---- Raids ------------------------------------------------------------------------

function raidView(state, lobby, closed = false) {
    return {
        id: lobby.id,
        leader: state.accounts.get(lobby.leader)?.username,
        members: lobby.members.map(id => state.accounts.get(id)?.username).filter(Boolean),
        max: RAID_SIZE,
        expires: lobby.expires,
        closed
    };
}

async function launchRaid(ctx, lobby) {
    const { state, deps: d } = ctx;
    const memory = arenaMemory(state);
    if (memory.raid !== lobby) return null;
    memory.raid = null;
    clearTimeout(lobby.timer);
    d.liveSend(state, null, 'arenaRaid', raidView(state, lobby, true));
    const free = account => account && !account.banned && (memory.busy.get(userId(account)) || 0) <= Date.now();
    const party = lobby.members.map(id => state.accounts.get(id)).filter(free);
    if (!party.length) return null;
    const enemies = 4 + crypto.randomInt(7);
    const generalHp = 80 + crypto.randomInt(41);
    const partyFighters = party.map(account => ({ ...fighter(account, d, state), ball: 'musketeer' }));
    const general = { username: GENERAL_NAME, ball: 'general', avatar: null, bot: true };
    const fight = simulateFight([
        partyFighters.map(() => ({ type: 'musketeer', hp: RAID_PLAYER_HP })),
        [
            ...Array.from({ length: enemies }, () => ({ type: 'musketeer', hp: RAID_ENEMY_HP, reserve: true })),
            { type: 'general', hp: generalHp, reserve: true }
        ]
    ], undefined, { size: RAID_ARENA, maxSeconds: RAID_MAX_SECONDS });
    const now = Date.now();
    const duration = Math.ceil((fight.frames.length / fight.fps) * 1000);
    const battle = {
        id: crypto.randomBytes(6).toString('hex'),
        players: [partyFighters[0], general],
        squad: partyFighters,
        fighters: [
            ...partyFighters,
            ...Array.from({ length: enemies }, (_, index) => ({ username: `Musketeer ${index + 1}`, ball: 'musketeer', avatar: null, bot: true })),
            general
        ],
        raid: { enemies, generalHp },
        winner: fight.winner,
        fight,
        at: now,
        endsAt: now + duration + 2500,
        bounty: null,
        channel: lobby.channel
    };
    memory.battles.set(battle.id, battle);
    while (memory.battles.size > MAX_BATTLES_KEPT) memory.battles.delete(memory.battles.keys().next().value);
    const store = bountyStore(state);
    for (const account of party) {
        memory.busy.set(userId(account), battle.endsAt);
        record(store, userId(account))[fight.winner === 0 ? 'wins' : 'losses'] += 1;
    }
    await d.saveExtras(state).catch(() => {});
    const names = party.map(account => `**${account.username}**`).join(', ');
    d.recordAudit?.(state, { actor: party[0].username, action: 'arena.raid', target: GENERAL_NAME, details: `${party.length} vs ${enemies} musketeers and the General (${generalHp} HP); ${fight.winner === 0 ? 'won' : 'lost'}` });
    d.liveSend(state, party.map(userId), 'arenaBattle', battleSummary(battle));
    if (lobby.channel) {
        await d.postChannelMessage(state, lobby.channel, 'System', `🎖️ ${names} march on **${GENERAL_NAME}**! ${enemies} musketeers stand in the way, one at a time. Watch the raid below.`, 'system', { battleId: battle.id }).catch(() => {});
        const timer = setTimeout(() => {
            const text = fight.winner === 0
                ? `🏆 ${names} cut through ${enemies} musketeers and brought down **${GENERAL_NAME}**!`
                : `💀 **${GENERAL_NAME}**'s army held the line against ${names}.`;
            d.postChannelMessage(state, lobby.channel, 'System', text, 'system').catch(() => {});
        }, duration + 500);
        timer.unref?.();
    }
    return battle;
}

async function raidRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t start raids while muted.');
    const memory = arenaMemory(state);
    if (memory.raid) throw httpError(409, 'A raid is already gathering. Join it instead.');
    checkFighter(state, account, 'You’re');
    const body = await d.readJson(request);
    const channel = typeof body.channel === 'string' && d.getChannel(state, body.channel) && d.canAccessChannel(state, body.channel, userId(account))
        ? body.channel : '';
    const lobby = { id: crypto.randomBytes(6).toString('hex'), leader: userId(account), members: [userId(account)], channel, expires: Date.now() + RAID_LOBBY_MS };
    lobby.timer = setTimeout(() => launchRaid(ctx, lobby).catch(error => console.error(`Raid failed: ${error.message}`)), RAID_LOBBY_MS);
    lobby.timer.unref?.();
    memory.raid = lobby;
    if (channel) {
        await d.postChannelMessage(state, channel, 'System',
            `🎖️ **${account.username}** is raising a party to take on **${GENERAL_NAME}**! Everyone fights as a musketeer with ${RAID_PLAYER_HP} health. Up to ${RAID_SIZE} can join, and the party marches in ${RAID_LOBBY_MS / 1000} seconds.`,
            'system', { raidId: lobby.id }).catch(() => {});
    }
    d.liveSend(state, null, 'arenaRaid', raidView(state, lobby));
    d.sendJson(ctx.response, 200, { raid: raidView(state, lobby) });
    return true;
}

async function raidActionRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const memory = arenaMemory(state);
    const lobby = memory.raid;
    if (!lobby || lobby.id !== match[1]) throw httpError(404, 'That raid already marched.');
    if (match[2] === 'start') {
        if (lobby.leader !== userId(account)) throw httpError(403, 'Only the raid leader can march early.');
        const battle = await launchRaid(ctx, lobby);
        d.sendJson(ctx.response, 200, { battle: battle ? battleSummary(battle) : null });
        return true;
    }
    if (lobby.members.includes(userId(account))) throw httpError(409, 'You’re already in this raid.');
    if (lobby.members.length >= RAID_SIZE) throw httpError(409, 'The raid party is full.');
    if (d.accountIsMuted(account)) throw httpError(403, 'You can’t fight while muted.');
    checkFighter(state, account, 'You’re');
    lobby.members.push(userId(account));
    d.liveSend(state, null, 'arenaRaid', raidView(state, lobby));
    let battle = null;
    if (lobby.members.length >= RAID_SIZE) battle = await launchRaid(ctx, lobby);
    d.sendJson(ctx.response, 200, { raid: raidView(state, lobby, Boolean(battle)), battle: battle ? battleSummary(battle) : null });
    return true;
}

// Developers can give (or take back) a dev ball for any member.
async function accessRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can give out dev balls.');
    const body = await d.readJson(request);
    const target = state.accounts.get(String(body.username || '').trim().replace(/^@/, '').toLowerCase());
    if (!target) throw httpError(404, 'No member has that username.');
    if (typeof body.fuse === 'boolean') {
        if (target.role === 'developer') throw httpError(400, `${target.username} can already fuse dev balls.`);
        const had = target.fuseDev;
        if (body.fuse) target.fuseDev = true; else delete target.fuseDev;
        try {
            await d.saveAccountsNow([userId(target)]);
        } catch (error) {
            if (had) target.fuseDev = had; else delete target.fuseDev;
            throw error;
        }
        state.usersCache = null;
        d.recordAudit?.(state, { actor: account.username, action: body.fuse ? 'arena.fusedev.grant' : 'arena.fusedev.revoke', target: target.username });
        if (body.fuse !== Boolean(had)) d.liveSend(state, [userId(target)], 'arenaGranted', { fuse: body.fuse, by: account.username });
        d.sendJson(ctx.response, 200, { username: target.username, fuse: body.fuse, access: accessList(state), fusers: fuserList(state) });
        return true;
    }
    if (!BALLS[body.ball]?.devOnly || BALLS[body.ball].hybridOf) throw httpError(400, 'Pick one of the dev balls.');
    if (['developer', 'codev'].includes(target.role)) throw httpError(400, `${target.username} already has every dev ball.`);
    const before = Array.isArray(target.devBalls) ? [...target.devBalls] : [];
    const after = body.grant === false ? before.filter(id => id !== body.ball) : [...new Set([...before, body.ball])];
    target.devBalls = after;
    try {
        await d.saveAccountsNow([userId(target)]);
    } catch (error) {
        target.devBalls = before;
        throw error;
    }
    state.usersCache = null;
    d.recordAudit?.(state, { actor: account.username, action: body.grant === false ? 'arena.ball.revoke' : 'arena.ball.grant', target: target.username, details: BALLS[body.ball].name });
    if (body.grant !== false) d.liveSend(state, [userId(target)], 'arenaGranted', { ball: body.ball, name: BALLS[body.ball].name, by: account.username });
    d.sendJson(ctx.response, 200, { username: target.username, balls: target.devBalls, access: accessList(state) });
    return true;
}

function accessList(state) {
    return [...state.accounts.values()]
        .filter(account => Array.isArray(account.devBalls) && account.devBalls.length && !['developer', 'codev'].includes(account.role))
        .map(account => ({ username: account.username, balls: account.devBalls.filter(id => BALLS[id]?.devOnly) }))
        .filter(entry => entry.balls.length)
        .sort((a, b) => a.username.localeCompare(b.username));
}

// Who has been picked to fuse dev balls, and how many dev balls each of them has to fuse.
function fuserList(state) {
    const total = Object.values(BALLS).filter(ball => ball.devOnly && !ball.hidden).length;
    return [...state.accounts.values()]
        .filter(account => account.fuseDev === true && account.role !== 'developer')
        .map(account => ({ username: account.username, balls: account.role === 'codev' ? total : (account.devBalls || []).filter(id => BALLS[id]?.devOnly).length }))
        .sort((a, b) => a.username.localeCompare(b.username));
}

async function overviewRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const store = bountyStore(state);
    const memory = arenaMemory(state);
    const leaders = Object.entries(store.records)
        .map(([id, stats]) => ({ username: state.accounts.get(id)?.username, ...stats }))
        .filter(entry => entry.username)
        .sort((a, b) => b.wins - a.wins || a.losses - b.losses)
        .slice(0, 10);
    d.sendJson(ctx.response, 200, {
        balls: roster(account),
        ball: ballOf(account),
        boss: bossView(state, account),
        levels: Object.fromEntries(Object.keys(BALLS).filter(ball => !BALLS[ball].devOnly && !BALLS[ball].hidden).map(ball => {
            const wins = Number(store.records[userId(account)]?.balls?.[ball]) || 0;
            const level = ballLevel(store, userId(account), ball);
            return [ball, { level, wins, next: level >= MAX_BALL_LEVEL ? null : (level + 1) * LEVEL_WINS }];
        })),
        record: store.records[userId(account)] || { wins: 0, losses: 0, bounties: 0, earned: 0 },
        wanted: store.items.filter(item => item.status === 'open').map(item => bountyView(state, item, d)).sort((a, b) => b.amount - a.amount),
        claimed: store.items.filter(item => item.status === 'claimed').slice(-10).reverse().map(item => bountyView(state, item, d)),
        battles: [...memory.battles.values()].filter(battle => !battle.practice || battle.owner === userId(account)).reverse().slice(0, 10).map(battleSummary),
        leaders,
        canPlaceBounties: account.role === 'developer',
        hazard: hazardView(state),
        arenas: maps.choices(state, account),
        access: account.role === 'developer' ? accessList(state) : undefined,
        fusers: account.role === 'developer' ? fuserList(state) : undefined
    });
    return true;
}

// ---- Bounties ------------------------------------------------------------------------

async function placeBountyRoute(ctx) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can put bounties on people.');
    const body = await d.readJson(request);
    const target = state.accounts.get(String(body.username || '').trim().replace(/^@/, '').toLowerCase());
    if (!target || target.banned) throw httpError(404, 'No member has that username.');
    const amount = Math.floor(Number(body.amount));
    if (!Number.isFinite(amount) || amount < MIN_BOUNTY || amount > MAX_BOUNTY) throw httpError(400, `Bounties are ${MIN_BOUNTY}–${MAX_BOUNTY.toLocaleString()} XP.`);
    const reason = String(body.reason || '').trim().replace(/\s+/g, ' ');
    if (reason.length > 120) throw httpError(400, 'Keep the reason under 120 characters.');
    const store = bountyStore(state);
    const before = structuredClone(store.items);
    let item = openBounty(state, userId(target));
    if (item) {
        item.amount = Math.min(MAX_BOUNTY, item.amount + amount);
        if (reason) item.reason = reason;
    } else {
        item = { id: store.nextId++, target: userId(target), amount, reason, by: account.username, at: new Date().toISOString(), status: 'open', escapes: 0 };
        store.items.push(item);
        store.items = store.items.slice(-200);
    }
    try {
        await d.saveExtras(state);
    } catch (error) {
        store.items = before;
        throw error;
    }
    d.recordAudit?.(state, { actor: account.username, action: 'bounty.place', target: target.username, details: `${amount} XP${reason ? `: ${reason}` : ''}` });
    const view = bountyView(state, item, d);
    d.liveSend(state, null, 'wanted', view);
    d.sendJson(ctx.response, 200, { bounty: view });
    return true;
}

async function cancelBountyRoute(ctx, match) {
    const { state, account, request, deps: d } = ctx;
    if (request.method !== 'DELETE') return false;
    if (account.role !== 'developer') throw httpError(403, 'Only developers can take bounties down.');
    const item = bountyStore(state).items.find(entry => entry.id === Number(match[1]) && entry.status === 'open');
    if (!item) throw httpError(404, 'That bounty isn’t open.');
    item.status = 'cancelled';
    try {
        await d.saveExtras(state);
    } catch (error) {
        item.status = 'open';
        throw error;
    }
    const target = state.accounts.get(item.target);
    d.recordAudit?.(state, { actor: account.username, action: 'bounty.cancel', target: target?.username || item.target, details: `${item.amount} XP` });
    d.liveSend(state, null, 'wantedCleared', { id: item.id, username: target?.username || item.target });
    d.sendJson(ctx.response, 200, { ok: true });
    return true;
}

async function handle(ctx) {
    const { pathname } = ctx;
    if (!pathname.startsWith('/api/arena')) return false;
    ensureHybrids(ctx.state);
    const routes = [
        [/^\/api\/arena$/, overviewRoute],
        [/^\/api\/arena\/ball$/, ballRoute],
        [/^\/api\/arena\/access$/, accessRoute],
        [/^\/api\/arena\/raid$/, raidRoute],
        [/^\/api\/arena\/raids\/([a-f0-9]{12})\/(join|start)$/, raidActionRoute],
        [/^\/api\/arena\/challenge$/, challengeRoute],
        [/^\/api\/arena\/challenges\/([a-f0-9]{12})\/(accept|decline)$/, answerRoute],
        [/^\/api\/arena\/battles\/([a-f0-9]{12})$/, battleRoute],
        [/^\/api\/arena\/battles\/([a-f0-9]{12})\/throw$/, throwRoute],
        [/^\/api\/arena\/squads\/([a-f0-9]{12})\/join$/, joinSquadRoute],
        [/^\/api\/arena\/bets\/([a-f0-9]{12})$/, betRoute],
        [/^\/api\/arena\/boss(\/attack)?$/, bossRoute],
        [/^\/api\/arena\/bounties$/, placeBountyRoute],
        [/^\/api\/arena\/bounties\/(\d{1,9})$/, cancelBountyRoute]
    ];
    for (const [pattern, route] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        try {
            if (await route(ctx, match) !== false) return true;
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
    settleBets,
    refundBets,
    betView,
    teamOdds,
    record,
    countBallWin,
    chipBoss,
    checkFighter,
    runFight,
    arenaMemory,
    battleSummary,
    roster,
    squadRules,
    deathSongsFor,
    HAZARDS,
    HAZARD_IDS,
    currentHazard,
    stageFor,
    fairMap,
    stageInfo,
    practiceBattle,
    hazardView,
    setHazardOverride,
    HYBRID_HP,
    HYBRID_ID,
    MAX_FUSED,
    FUSED_STATS,
    hybridParts,
    NORMAL_BALLS,
    hybridStore,
    hybridBall,
    ensureHybrids,
    canUseBall,
    canFuseDev,
    fusableBalls,
    ballOf,
    fighter,
    sideFor,
    withChrome,
    levelBoost,
    ballLevel,
    bountyStore,
    fightSides,
    MAX_BATTLES_KEPT,
    ARENA_SIZE,
    BALLS,
    DEFAULT_BALL,
    BOT_NAME,
    roster,
    simulateBattle,
    simulateFight,
    openBounty,
    handle
};
