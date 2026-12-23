'use strict';

// Quick games: three small things to do in a couple of minutes.
//   This or That: one question a day, and you see the split once you've picked a side
//   Minefield: the same board for everyone each day, always solvable without guessing
//   Type race: whoever joins in the next 20 seconds races on the same sentence
// Votes and scores live in extras.plus.thisOrThat, .minefield and .typeRecords; your own
// progress is on the account under `parlor`. Races only live in memory.

const crypto = require('node:crypto');
const features = require('./features.js');
const plus = require('./orbit-plus.js');
const powers = require('./orbit-powers.js');

const DAY_MS = 86400000;
const dayNumber = now => Math.floor(now / DAY_MS);

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
const userId = account => account.username.toLowerCase();
function store(state, key, make) {
    const extras = state.extras.plus;
    if (!plainObject(extras[key])) extras[key] = make();
    return extras[key];
}
function mine(account) {
    if (!plainObject(account.parlor)) account.parlor = {};
    for (const key of ['vote', 'field', 'race']) if (!plainObject(account.parlor[key])) account.parlor[key] = {};
    return account.parlor;
}
function memory(state) {
    state.parlor ||= { races: new Map() };
    return state.parlor;
}
function reward(d, account, xp, now) {
    if (xp > 0 && !d.hasUnlimitedXp?.(account)) features.addXp(account, xp, now);
    return xp;
}
// People who shouldn't show up on a public list.
function listed(state, d, uid, viewer) {
    const account = state.accounts.get(uid);
    return Boolean(account) && (uid === viewer || (!account.banned && !d.accountIsGhosted?.(account)));
}
const nameOf = (state, uid) => state.accounts.get(uid)?.username || uid;

// ============================================================================
// This or That
// ============================================================================
const VOTE_XP = 15;
const VOTE_PAST = 7;
const QUESTIONS = [
    ['Sunrise', '🌅', 'Sunset', '🌇'], ['Pizza forever', '🍕', 'Tacos forever', '🌮'], ['Fly', '🕊️', 'Turn invisible', '👻'],
    ['Never sleep again', '☕', 'Sleep 12 hours a day', '😴'], ['Live in space', '🚀', 'Live underwater', '🐠'], ['Text', '💬', 'Call', '📞'],
    ['Always 10 minutes late', '🏃', 'Always 20 minutes early', '⏰'], ['Cats', '🐈', 'Dogs', '🐕'], ['Summer all year', '☀️', 'Winter all year', '❄️'],
    ['Read minds', '🧠', 'See the future', '🔮'], ['No music', '🔇', 'No movies', '📺'], ['Ketchup on everything', '🍅', 'Ketchup on nothing', '🚫'],
    ['Fight one giant duck', '🦆', 'Fight fifty tiny horses', '🐎'], ['Window seat', '🪟', 'Aisle seat', '💺'], ['Big party', '🎉', 'Movie night', '🍿'],
    ['Know every language', '🗣️', 'Play every instrument', '🎻'], ['Beach', '🏖️', 'Mountains', '🏔️'], ['Sweet', '🍭', 'Salty', '🥨'],
    ['Pause time', '⏸️', 'Rewind time', '⏪'], ['Night owl', '🦉', 'Early bird', '🐦'], ['Win a small lottery now', '💵', 'A big one in ten years', '💰'],
    ['Pancakes', '🥞', 'Waffles', '🧇'], ['Robot best friend', '🤖', 'Dragon best friend', '🐉'], ['Lose your phone', '📱', 'Lose your keys', '🔑'],
    ['Always whisper', '🤫', 'Always shout', '📢'], ['Books', '📚', 'Games', '🎮'], ['Rain', '🌧️', 'Snow', '🌨️'],
    ['Meet your ancestors', '🏛️', 'Meet your grandkids’ grandkids', '👽'], ['Free food for life', '🍔', 'Free travel for life', '✈️'], ['Dark mode', '🌙', 'Light mode', '💡'],
    ['Headphones', '🎧', 'Speakers', '🔊'], ['Cereal first', '🥣', 'Milk first', '🥛'], ['Haunted house', '🏚️', 'Deserted island', '🏝️'],
    ['Super strength', '💪', 'Super speed', '⚡'], ['Remember every dream', '💭', 'Never have a nightmare', '🛌'], ['Hot drinks only', '🍵', 'Cold drinks only', '🧊'],
    ['Be famous', '🌟', 'Be rich and unknown', '🕶️'], ['Tiny house, great city', '🏙️', 'Huge house, nowhere', '🏡'], ['Talk to animals', '🦜', 'Talk to plants', '🌵'],
    ['Comedy', '😂', 'Horror', '😱'], ['Fries', '🍟', 'Onion rings', '🧅'], ['Teleport anywhere', '🌀', 'Breathe anywhere', '🫧'],
    ['One long holiday', '🧳', 'Four short ones', '🎒'], ['Sing every sentence', '🎤', 'Dance everywhere you go', '💃'], ['Ice cream cone', '🍦', 'Ice cream cup', '🍨'],
    ['Zombies', '🧟', 'Aliens', '🛸'], ['Socks with sandals', '🧦', 'Wet socks all day', '💧'], ['Old memories back', '📷', 'New talents now', '🎨'],
    ['Crunchy peanut butter', '🥜', 'Smooth peanut butter', '🧈'], ['Four arms', '🦾', 'Two extra eyes', '👀'], ['Ride a train', '🚆', 'Ride a boat', '⛵'],
    ['Always be too hot', '🥵', 'Always be too cold', '🥶'], ['Pineapple on pizza', '🍍', 'Pineapple nowhere near pizza', '🙅'], ['Chess', '♟️', 'Poker', '🃏'],
    ['Cook every meal', '👩‍🍳', 'Wash every dish', '🧽'], ['Know when', '📅', 'Know how', '🧭'], ['Roller coaster', '🎢', 'Water slide', '🛝'],
    ['Loud neighbour', '🥁', 'Nosy neighbour', '🔭'], ['Work four long days', '🗓️', 'Work six short days', '📆']
];
// A fixed walk through the list, so nothing repeats until everything has been asked.
const questionFor = day => QUESTIONS[(((day * 23) % QUESTIONS.length) + QUESTIONS.length) % QUESTIONS.length];
const questionView = ([a, aIcon, b, bIcon]) => ({ a, aIcon, b, bIcon });

function voteStore(state, now) {
    const today = dayNumber(now);
    const data = store(state, 'thisOrThat', () => ({ day: today, votes: {}, past: [] }));
    if (!plainObject(data.votes)) data.votes = {};
    if (!Array.isArray(data.past)) data.past = [];
    if (data.day !== today) {
        const sides = Object.values(data.votes);
        if (sides.length) data.past.unshift({ day: data.day, a: sides.filter(side => side === 'a').length, b: sides.filter(side => side === 'b').length });
        data.past.length = Math.min(data.past.length, VOTE_PAST);
        Object.assign(data, { day: today, votes: {} });
        state.extrasDirty = true;
    }
    return data;
}
function voteView(state, d, account, now) {
    const data = voteStore(state, now);
    const uid = userId(account);
    const own = mine(account).vote;
    const vote = data.votes[uid] || null;
    const voters = side => Object.keys(data.votes).filter(id => data.votes[id] === side && listed(state, d, id, uid)).map(id => nameOf(state, id));
    const a = voters('a'), b = voters('b');
    return {
        day: data.day,
        endsAt: (data.day + 1) * DAY_MS,
        question: questionView(questionFor(data.day)),
        total: a.length + b.length,
        vote,
        // The split stays hidden until you pick, so nobody just follows the crowd.
        ...(vote ? { a: a.slice(0, 60), b: b.slice(0, 60), counts: [a.length, b.length] } : powers.on(account, 'vote') ? { peek: [a.length, b.length] } : {}),
        streak: own.day >= data.day - 1 ? own.streak || 0 : 0,
        xp: VOTE_XP,
        past: data.past.map(item => ({ ...questionView(questionFor(item.day)), day: item.day, counts: [item.a, item.b] }))
    };
}
async function voteRoute({ request, response, state, account, deps: d }) {
    const now = Date.now();
    if (request.method === 'GET') { d.sendJson(response, 200, voteView(state, d, account, now)); return; }
    if (request.method !== 'POST') return false;
    const { side } = await d.readJson(request);
    if (side !== 'a' && side !== 'b') throw httpError(400, 'Pick one of the two.');
    const data = voteStore(state, now);
    const uid = userId(account);
    if (data.votes[uid]) throw httpError(409, 'You already picked today. No take-backs.');
    data.votes[uid] = side;
    state.extrasDirty = true;
    const own = mine(account).vote;
    // If a crash lost the shared votes but not the account, voting again counts but isn't paid twice.
    const paid = own.day === data.day;
    if (!paid) Object.assign(own, { day: data.day, streak: own.day === data.day - 1 ? (own.streak || 0) + 1 : 1 });
    const xp = paid ? 0 : reward(d, account, VOTE_XP, now);
    await d.saveAccountsNow([uid]);
    if (!d.accountIsGhosted?.(account)) {
        plus.liveSend(state, Object.keys(data.votes).filter(id => id !== uid), 'parlor', { kind: 'vote', day: data.day, side, username: account.username });
    }
    d.sendJson(response, 200, { ...voteView(state, d, account, now), gained: xp });
}

// ============================================================================
// Minefield
// ============================================================================
const FIELD_W = 10;
const FIELD_H = 12;
const FIELD_CELLS = FIELD_W * FIELD_H;
const FIELD_MINES = 20;
const FIELD_LIVES = 3;
const FIELD_XP = [70, 50, 35];
const NEAR = Array.from({ length: FIELD_CELLS }, (_, cell) => {
    const x = cell % FIELD_W, y = Math.floor(cell / FIELD_W), list = [];
    for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
            if ((dx || dy) && x + dx >= 0 && x + dx < FIELD_W && y + dy >= 0 && y + dy < FIELD_H) list.push((y + dy) * FIELD_W + x + dx);
        }
    }
    return list;
});
const countNear = (mines, cell) => NEAR[cell].reduce((total, next) => total + (mines.has(next) ? 1 : 0), 0);

// Opens a safe cell, and everything around it when there's nothing nearby.
function openFrom(mines, open, cell) {
    const queue = [cell];
    while (queue.length) {
        const next = queue.pop();
        if (open.has(next) || mines.has(next)) continue;
        open.add(next);
        if (countNear(mines, next) === 0) queue.push(...NEAR[next]);
    }
}
// Plays the board using only what the numbers prove. True when that is enough to finish it.
function solvable(mines, start) {
    const open = new Set(), known = new Set();
    openFrom(mines, open, start);
    while (open.size < FIELD_CELLS - mines.size) {
        const rules = [];
        for (const cell of open) {
            const hidden = NEAR[cell].filter(next => !open.has(next) && !known.has(next));
            if (hidden.length) rules.push({ cells: new Set(hidden), left: countNear(mines, cell) - NEAR[cell].filter(next => known.has(next)).length });
        }
        const safe = new Set(), bombs = new Set();
        const learn = (cells, left) => {
            if (left === 0) for (const cell of cells) safe.add(cell);
            else if (left === cells.length) for (const cell of cells) bombs.add(cell);
        };
        for (const rule of rules) learn([...rule.cells], rule.left);
        if (!safe.size && !bombs.size) {
            for (const small of rules) {
                for (const big of rules) {
                    if (small === big || small.cells.size >= big.cells.size) continue;
                    if ([...small.cells].every(cell => big.cells.has(cell))) learn([...big.cells].filter(cell => !small.cells.has(cell)), big.left - small.left);
                }
            }
        }
        if (!safe.size && !bombs.size) return false;
        for (const cell of bombs) known.add(cell);
        for (const cell of safe) openFrom(mines, open, cell);
    }
    return true;
}
function makeField() {
    const start = 5 * FIELD_W + 4;
    const clear = new Set([start, ...NEAR[start]]);
    let mines;
    for (let tries = 0; tries < 4000; tries += 1) {
        const spots = Array.from({ length: FIELD_CELLS }, (_, cell) => cell).filter(cell => !clear.has(cell));
        for (let i = 0; i < FIELD_MINES; i += 1) {
            const other = crypto.randomInt(i, spots.length);
            [spots[i], spots[other]] = [spots[other], spots[i]];
        }
        mines = new Set(spots.slice(0, FIELD_MINES));
        if (solvable(mines, start)) break;
    }
    return { id: crypto.randomBytes(6).toString('hex'), start, mines: [...mines].sort((a, b) => a - b) };
}
// The board is random and stays on the server: the code is public, so a board worked out
// from the date could be looked up.
function fieldStore(state, now) {
    const today = dayNumber(now);
    const data = store(state, 'minefield', () => ({ day: today, ...makeField(), done: {} }));
    if (data.day !== today || !Array.isArray(data.mines) || data.mines.length !== FIELD_MINES) {
        Object.assign(data, { day: today, ...makeField(), done: {} });
        state.extrasDirty = true;
    }
    if (!plainObject(data.done)) data.done = {};
    return data;
}
function fieldRun(account, data) {
    const own = mine(account).field;
    if (own.day !== data.day || own.board !== data.id) {
        const open = new Set();
        openFrom(new Set(data.mines), open, data.start);
        mine(account).field = { day: data.day, board: data.id, open: [...open], hits: [], startedAt: 0, endedAt: 0, streak: own.day === data.day - 1 && own.won ? own.streak || 0 : 0, won: false };
    }
    return mine(account).field;
}
function fieldView(state, d, account, now) {
    const data = fieldStore(state, now);
    const run = fieldRun(account, data);
    const uid = userId(account);
    const mines = new Set(data.mines), open = new Set(run.open), hits = new Set(run.hits);
    const ended = Boolean(run.endedAt);
    let cells = '';
    for (let cell = 0; cell < FIELD_CELLS; cell += 1) {
        cells += hits.has(cell) ? '*' : open.has(cell) ? countNear(mines, cell) : ended && mines.has(cell) ? '!' : '.';
    }
    const ranking = Object.entries(data.done).filter(([id]) => listed(state, d, id, uid)).sort(([, a], [, b]) => a.hits - b.hits || a.ms - b.ms);
    return {
        width: FIELD_W, height: FIELD_H, mines: FIELD_MINES, lives: FIELD_LIVES - run.hits.length, maxLives: FIELD_LIVES,
        cells, ...(!ended && powers.on(account, 'minefield') ? { peek: data.mines } : {}), day: data.day, endsAt: (data.day + 1) * DAY_MS,
        elapsed: run.startedAt ? (run.endedAt || now) - run.startedAt : 0,
        started: Boolean(run.startedAt), over: ended ? (run.won ? 'won' : 'lost') : null,
        streak: run.streak || 0, xp: FIELD_XP[Math.min(run.hits.length, FIELD_XP.length - 1)],
        ranking: ranking.slice(0, 8).map(([id, score]) => ({ username: nameOf(state, id), ms: score.ms, hits: score.hits })),
        place: ranking.findIndex(([id]) => id === uid) + 1, finished: ranking.length
    };
}
async function fieldRoute({ request, response, state, account, deps: d }) {
    const now = Date.now();
    if (request.method === 'GET') { d.sendJson(response, 200, fieldView(state, d, account, now)); return; }
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const data = fieldStore(state, now);
    // A tab left open overnight still shows yesterday's board.
    if (body.day !== data.day) throw httpError(409, 'A new board is out. Reload to play it.');
    const run = fieldRun(account, data);
    if (run.endedAt) throw httpError(409, 'You’ve finished today’s board. A new one comes tomorrow.');
    const wanted = (Array.isArray(body.cells) ? body.cells : []).slice(0, 8).filter(cell => Number.isInteger(cell) && cell >= 0 && cell < FIELD_CELLS);
    if (!wanted.length) throw httpError(400, 'Pick a square.');
    const mines = new Set(data.mines), open = new Set(run.open);
    if (!run.startedAt) run.startedAt = now;
    let hit = false;
    for (const cell of wanted) {
        if (open.has(cell) || run.hits.includes(cell)) continue;
        if (mines.has(cell)) {
            run.hits.push(cell);
            hit = true;
            if (run.hits.length >= FIELD_LIVES) { run.endedAt = now; break; }
        } else openFrom(mines, open, cell);
    }
    run.open = [...open];
    let gained = 0;
    if (!run.endedAt && open.size === FIELD_CELLS - FIELD_MINES) {
        run.endedAt = now;
        run.won = true;
        run.streak = (run.streak || 0) + 1;
        data.done[userId(account)] = { ms: now - run.startedAt, hits: run.hits.length };
        state.extrasDirty = true;
        gained = reward(d, account, FIELD_XP[Math.min(run.hits.length, FIELD_XP.length - 1)], now);
    }
    await d.saveAccountsNow([userId(account)]);
    d.sendJson(response, 200, { ...fieldView(state, d, account, now), hit, gained });
}

// ============================================================================
// Type race
// ============================================================================
const RACE_WAIT_MS = 20000;
const RACE_SOON_MS = 4000;
const RACE_MS = 120000;
const RACE_SEATS = 12;
const RACE_TOP_WPM = 260;
const RACE_XP = [40, 25, 15];
const RACE_XP_REST = 10;
const RACE_XP_SOLO = 5;
const RACE_XP_DAY = 300;
const RACE_BOARD = 10;
const PASSAGES = [
    'The last train out of the city was empty except for a man with a birdcage and a bird who clearly knew the way home.',
    'Nobody noticed the lighthouse had moved until the boats started turning up in the middle of a wheat field.',
    'She kept a jar of borrowed time on the kitchen shelf, right between the sugar and the coffee, and never once lent it out.',
    'If you listen closely to an old computer at night, you can hear it quietly wondering what all those cat pictures were for.',
    'The robot had only one rule, which was never to be late, and so it spent most of its life waiting politely outside.',
    'Every town has a street that nobody remembers walking down, and ours had a very good bakery on it.',
    'He wrote the answer on the back of his hand, washed his hands for dinner, and that is why we still do not know.',
    'The moon came up slightly crooked that evening, so everybody tilted their heads and carried on with the picnic.',
    'There were nine keys on the ring and only eight doors in the house, which bothered him more than he ever admitted.',
    'A small orange cat ran the whole shipping company, although officially she was only listed as assistant manager.',
    'When the power went out, the whole block came outside and found out that they actually quite liked each other.',
    'The map was perfect in every way except that it showed next week, so we packed umbrellas and set off early.',
    'Grandma won the race by eleven minutes, then pretended to be surprised so that nobody would ask about the engine.',
    'It is hard to look mysterious while eating noodles, but the stranger in the corner was doing a remarkable job.',
    'The signal had been travelling for four hundred years, and when we finally decoded it, it was a recipe for soup.',
    'They built the bridge from both sides at once and met in the middle, off by about the width of one sandwich.',
    'On quiet nights the vending machine hums an old song, and if you hum along it sometimes gives you two.',
    'Our spaceship had plenty of fuel, a brave crew and a brilliant captain, but nobody had remembered to bring snacks.',
    'The library stayed open during the storm because the books had already seen far worse and were not impressed.',
    'He practised his speech for a month, stood up in front of the crowd, and said the only thing he could remember: thanks.',
    'The clock in the square runs backwards on Sundays, which is why the whole town is so well rested by Monday.',
    'We followed the river for three days before we realised that it was very politely following us.',
    'The dragon had retired years ago, but she still lit the candles whenever somebody in the village had a birthday.',
    'Good ideas arrive in the shower, great ones arrive on the bus, and the best ones arrive just after you fall asleep.'
];
let racePassage = -1;

function raceView(state, race, uid, now) {
    const players = [...race.players.entries()].map(([id, player]) => ({
        username: nameOf(state, id), done: player.done / race.text.length, wpm: player.wpm || 0, place: player.place || 0,
        accuracy: player.accuracy ?? null, left: Boolean(player.left), xp: id === uid ? player.xp || 0 : undefined, record: id === uid ? Boolean(player.record) : undefined
    }));
    return {
        id: race.id, status: race.status, players, joined: race.players.has(uid),
        startsIn: race.status === 'waiting' ? Math.max(0, race.startsAt - now) : 0,
        elapsed: race.status === 'waiting' ? 0 : now - race.startedAt,
        endsIn: race.status === 'running' ? Math.max(0, race.startedAt + RACE_MS - now) : 0,
        // Nobody gets to read ahead.
        ...(race.status === 'waiting' ? {} : { text: race.text })
    };
}
function tellRace(state, race) {
    const now = Date.now();
    for (const [uid, player] of race.players) if (!player.left) plus.liveSend(state, [uid], 'parlor', { kind: 'race', race: raceView(state, race, uid, now) });
}
// Progress arrives a few times a second from everyone, so it goes out in small batches.
function tellRaceSoon(state, race) {
    if (race.tellTimer) return;
    race.tellTimer = setTimeout(() => { race.tellTimer = null; if (race.status === 'running') tellRace(state, race); }, 250);
    race.tellTimer.unref?.();
}
function waitingRace(state) {
    return [...memory(state).races.values()].find(race => race.status === 'waiting' && race.players.size < RACE_SEATS) || null;
}
function announceRace(state, race) {
    plus.liveSend(state, null, 'parlor', { kind: 'raceOpen', startsIn: race && race.status === 'waiting' ? Math.max(0, race.startsAt - Date.now()) : 0 });
}
function armRace(state, d, race) {
    clearTimeout(race.timer);
    const wait = race.status === 'waiting' ? race.startsAt - Date.now() : race.startedAt + RACE_MS - Date.now();
    race.timer = setTimeout(() => {
        try {
            if (race.status === 'waiting') startRace(state, d, race);
            else endRace(state, race);
        } catch (error) {
            console.error(`Type race failed: ${error.message}`);
        }
    }, Math.max(0, wait));
    race.timer.unref?.();
}
function startRace(state, d, race) {
    race.status = 'running';
    race.startedAt = Date.now();
    armRace(state, d, race);
    tellRace(state, race);
    announceRace(state, null);
}
function endRace(state, race) {
    if (race.status === 'done') return;
    clearTimeout(race.timer);
    race.status = 'done';
    tellRace(state, race);
    const timer = setTimeout(() => memory(state).races.delete(race.id), 60000);
    timer.unref?.();
}
const racing = race => [...race.players.values()].filter(player => !player.left && !player.place);

function raceOverview(state, d, account, now) {
    const uid = userId(account);
    const own = mine(account).race;
    const races = [...memory(state).races.values()];
    const current = races.find(race => race.status !== 'done' && race.players.has(uid) && !race.players.get(uid).left);
    const open = waitingRace(state);
    const records = store(state, 'typeRecords', () => ({ best: {} }));
    if (!plainObject(records.best)) records.best = {};
    return {
        race: current ? raceView(state, current, uid, now) : null,
        open: open && !current ? { startsIn: Math.max(0, open.startsAt - now), players: [...open.players.keys()].filter(id => listed(state, d, id, uid)).map(id => nameOf(state, id)) } : null,
        best: own.best || 0, races: own.races || 0, wins: own.wins || 0,
        ranking: Object.entries(records.best).filter(([id]) => listed(state, d, id, uid)).sort(([, a], [, b]) => b - a).slice(0, RACE_BOARD)
            .map(([id, wpm]) => ({ username: nameOf(state, id), wpm }))
    };
}
function raceOf(state, uid, id) {
    const race = memory(state).races.get(String(id || ''));
    const player = race?.players.get(uid);
    if (!player || player.left) throw httpError(404, 'That race is over.');
    return { race, player };
}
async function raceRoute({ request, response, state, account, deps: d }, match) {
    const now = Date.now();
    const uid = userId(account);
    const send = race => d.sendJson(response, 200, { race: raceView(state, race, uid, Date.now()) });
    if (request.method === 'GET' && !match[1]) { d.sendJson(response, 200, raceOverview(state, d, account, now)); return; }
    if (request.method !== 'POST' || !match[1]) return false;
    const body = await d.readJson(request);
    const { races } = memory(state);
    if (match[1] === 'join') {
        const current = [...races.values()].find(race => race.status !== 'done' && race.players.has(uid) && !race.players.get(uid).left);
        if (current) { send(current); return; }
        let race = waitingRace(state);
        const opened = !race;
        if (!race) {
            let next = crypto.randomInt(PASSAGES.length);
            if (next === racePassage) next = (next + 1) % PASSAGES.length;
            racePassage = next;
            race = { id: crypto.randomBytes(6).toString('hex'), status: 'waiting', text: PASSAGES[next], startsAt: now + RACE_WAIT_MS, startedAt: 0, players: new Map(), timer: null, tellTimer: null };
            races.set(race.id, race);
            armRace(state, d, race);
        }
        race.players.set(uid, { done: 0 });
        send(race);
        tellRace(state, race);
        if (opened && !d.accountIsGhosted?.(account)) announceRace(state, race);
        return;
    }
    const { race, player } = raceOf(state, uid, body.id);
    if (match[1] === 'leave') {
        if (race.status === 'waiting') race.players.delete(uid);
        else player.left = true;
        if (race.status === 'waiting' && !race.players.size) {
            clearTimeout(race.timer);
            races.delete(race.id);
            announceRace(state, null);
        } else if (race.status === 'running' && !racing(race).length) endRace(state, race);
        else tellRace(state, race);
        d.sendJson(response, 200, raceOverview(state, d, account, now));
        return;
    }
    if (match[1] === 'start') {
        if (race.status !== 'waiting') throw httpError(409, 'This race has already started.');
        if (race.startsAt - now > RACE_SOON_MS) {
            race.startsAt = now + RACE_SOON_MS;
            armRace(state, d, race);
            tellRace(state, race);
        }
        send(race);
        return;
    }
    if (race.status !== 'running' || player.place) throw httpError(409, 'This race isn’t running.');
    // The most anyone could have typed by now, with a little slack for the network.
    const possible = (now - race.startedAt + 300) / 60000 * RACE_TOP_WPM * 5 + 5;
    if (match[1] === 'progress') {
        const done = Number(body.done);
        if (!Number.isInteger(done) || done < 0) throw httpError(400, 'That isn’t a position in the text.');
        player.done = Math.min(done, race.text.length - 1, Math.floor(possible));
        tellRaceSoon(state, race);
        d.sendJson(response, 200, { ok: true });
        return;
    }
    if (body.typed !== race.text) throw httpError(400, 'There’s still a typo in there.');
    if (race.text.length > possible) throw httpError(400, 'That was faster than anyone can type.');
    const elapsed = Math.max(1, now - race.startedAt);
    const errors = Math.min(10000, Math.max(0, Math.floor(Number(body.errors) || 0)));
    player.done = race.text.length;
    player.wpm = Math.round(race.text.length / 5 / (elapsed / 60000));
    player.accuracy = Math.round(race.text.length / (race.text.length + errors) * 100);
    player.place = [...race.players.values()].filter(other => other.place).length + 1;
    const own = mine(account).race;
    const today = dayNumber(now);
    if (own.day !== today) Object.assign(own, { day: today, xp: 0 });
    const company = race.players.size > 1;
    const prize = Math.min(Math.max(0, RACE_XP_DAY - (own.xp || 0)), company ? RACE_XP[player.place - 1] || RACE_XP_REST : RACE_XP_SOLO);
    player.xp = reward(d, account, prize, now);
    player.record = player.wpm > (own.best || 0);
    Object.assign(own, { xp: (own.xp || 0) + prize, races: (own.races || 0) + 1, wins: (own.wins || 0) + (company && player.place === 1 ? 1 : 0), best: Math.max(own.best || 0, player.wpm) });
    if (player.record) {
        const records = store(state, 'typeRecords', () => ({ best: {} }));
        if (!plainObject(records.best)) records.best = {};
        records.best[uid] = player.wpm;
        state.extrasDirty = true;
    }
    if (!racing(race).length) endRace(state, race);
    else tellRace(state, race);
    await d.saveAccountsNow([uid]);
    send(race);
}

// ============================================================================
async function overviewRoute({ request, response, state, account, deps: d }) {
    if (request.method !== 'GET') return false;
    const now = Date.now();
    const open = waitingRace(state);
    d.sendJson(response, 200, { voted: Boolean(voteStore(state, now).votes[userId(account)]), raceIn: open ? Math.max(0, open.startsAt - now) : 0 });
}
const ROUTES = [
    [/^\/api\/parlor$/, overviewRoute],
    [/^\/api\/parlor\/vote$/, voteRoute],
    [/^\/api\/parlor\/field$/, fieldRoute],
    [/^\/api\/parlor\/race(?:\/(join|start|leave|progress|finish))?$/, raceRoute]
];
async function handle(ctx) {
    const { pathname, response, account, deps: d } = ctx;
    if (pathname !== '/api/parlor' && !pathname.startsWith('/api/parlor/')) return false;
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

module.exports = {
    handle, QUESTIONS, questionFor, VOTE_XP, makeField, solvable, FIELD_W, FIELD_H, FIELD_MINES, FIELD_LIVES, PASSAGES, RACE_XP_DAY
};
