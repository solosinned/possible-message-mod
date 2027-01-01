'use strict';

// Community features that sit alongside the core chat server: XP and
// streaks, chat commands and trivia, community-wide data (settings, appeals,
// scheduled items, analytics) and helpers for validating new profile fields.

const crypto = require('node:crypto');

const XP_MIN = 15;
const XP_MAX = 25;
const XP_COOLDOWN_MS = 60 * 1000;
const TRIVIA_WIN_XP = 50;
const TRIVIA_DURATION_MS = 45 * 1000;
const TRIVIA_COOLDOWN_MS = 60 * 1000;
const STATS_DAYS_KEPT = 90;
const MAX_ACTIVE_USERS_PER_DAY = 5000;
const MAX_NICKNAME_LENGTH = 32;
const MAX_NOW_LISTENING_LENGTH = 80;
const MAX_SHOWCASE_LENGTH = 300;
const MAX_KUDOS_NOTE_LENGTH = 140;
const KUDOS_LOG_LIMIT = 20;
const KUDOS_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_APPEAL_LENGTH = 1000;
const MAX_APPEALS = 500;
const MAX_SCHEDULED_PER_USER = 25;
const MAX_SCHEDULED_TOTAL = 2000;
const MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_QOTD_QUEUE = 100;
const MAX_QOTD_LENGTH = 300;
const MAX_VOICE_BYTES = 1024 * 1024;
const MAX_VOICE_SECONDS = 120;
const NOTIFY_LEVELS = new Set(['all', 'mentions', 'none']);
const EXTRA_SECTIONS = ['settings', 'appeals', 'scheduled', 'stats', 'plus', 'audit', 'emoji'];

const EIGHT_BALL_ANSWERS = [
    'It is certain.', 'It is decidedly so.', 'Without a doubt.', 'Yes, definitely.',
    'You may rely on it.', 'As I see it, yes.', 'Most likely.', 'Outlook good.',
    'Yes.', 'Signs point to yes.', 'Reply hazy, try again.', 'Ask again later.',
    'Better not tell you now.', 'Cannot predict now.', 'Concentrate and ask again.',
    "Don't count on it.", 'My reply is no.', 'My sources say no.',
    'Outlook not so good.', 'Very doubtful.'
];

const TRIVIA_QUESTIONS = [
    ['What is the largest planet in our solar system?', ['Saturn', 'Jupiter', 'Neptune', 'Earth'], 1],
    ['How many sides does a hexagon have?', ['5', '6', '7', '8'], 1],
    ['Which element has the chemical symbol O?', ['Gold', 'Osmium', 'Oxygen', 'Oganesson'], 2],
    ['What is the capital of Japan?', ['Kyoto', 'Osaka', 'Tokyo', 'Sapporo'], 2],
    ['Which ocean is the largest?', ['Atlantic', 'Indian', 'Arctic', 'Pacific'], 3],
    ['How many minutes are in a day?', ['1,440', '1,240', '1,600', '960'], 0],
    ['Which planet is known as the Red Planet?', ['Venus', 'Mars', 'Mercury', 'Jupiter'], 1],
    ['What is the hardest natural substance?', ['Quartz', 'Iron', 'Diamond', 'Granite'], 2],
    ['Which language has the most native speakers?', ['English', 'Spanish', 'Hindi', 'Mandarin Chinese'], 3],
    ['How many legs does a spider have?', ['6', '8', '10', '12'], 1],
    ['What is the freezing point of water in Fahrenheit?', ['0°F', '32°F', '100°F', '-10°F'], 1],
    ['Who painted the Mona Lisa?', ['Michelangelo', 'Raphael', 'Leonardo da Vinci', 'Donatello'], 2],
    ['What is the smallest prime number?', ['0', '1', '2', '3'], 2],
    ['Which gas do plants absorb from the air?', ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], 2],
    ['How many continents are there?', ['5', '6', '7', '8'], 2],
    ['What is the longest river in Africa?', ['Congo', 'Niger', 'Zambezi', 'Nile'], 3],
    ['In computing, what does CPU stand for?', ['Central Processing Unit', 'Core Power Unit', 'Computer Program Utility', 'Central Peripheral Unit'], 0],
    ['Which animal is the largest mammal?', ['African elephant', 'Blue whale', 'Giraffe', 'Orca'], 1],
    ['What is 12 × 12?', ['124', '144', '132', '156'], 1],
    ['Which country is home to the kangaroo?', ['New Zealand', 'South Africa', 'Australia', 'Argentina'], 2],
    ['How many strings does a standard guitar have?', ['4', '5', '6', '7'], 2],
    ['Which planet has the most known moons?', ['Jupiter', 'Saturn', 'Uranus', 'Mars'], 1],
    ['What color do you get by mixing blue and yellow?', ['Purple', 'Orange', 'Green', 'Brown'], 2],
    ['What is the main language of Brazil?', ['Spanish', 'Portuguese', 'French', 'Italian'], 1],
    ['How many bones are in the adult human body?', ['186', '206', '226', '256'], 1],
    ['What is the tallest mountain on Earth above sea level?', ['K2', 'Kangchenjunga', 'Mount Everest', 'Denali'], 2],
    ['Which instrument has 88 keys?', ['Organ', 'Piano', 'Accordion', 'Harpsichord'], 1],
    ['Which metal is liquid at room temperature?', ['Mercury', 'Lead', 'Tin', 'Aluminium'], 0],
    ['What is the square root of 81?', ['7', '8', '9', '11'], 2],
    ['Which video game character is a plumber in a red cap?', ['Link', 'Mario', 'Sonic', 'Kirby'], 1],
    ['How many players are on a soccer team on the field?', ['9', '10', '11', '12'], 2],
    ['What is the capital of Canada?', ['Toronto', 'Vancouver', 'Montreal', 'Ottawa'], 3],
    ['Which is the fastest land animal?', ['Lion', 'Cheetah', 'Pronghorn', 'Greyhound'], 1],
    ['What does "HTML" stand for?', ['HyperText Markup Language', 'High Transfer Mode Link', 'Home Tool Markup Language', 'Hyperlink Text Media Language'], 0],
    ['Which year did the first person walk on the Moon?', ['1965', '1969', '1972', '1959'], 1],
    ['What is the largest desert in the world?', ['Sahara', 'Gobi', 'Antarctic', 'Arabian'], 2],
    ['How many hearts does an octopus have?', ['1', '2', '3', '4'], 2],
    ['Which shape has three sides?', ['Square', 'Triangle', 'Pentagon', 'Circle'], 1],
    ['What is the currency of the United Kingdom?', ['Euro', 'Dollar', 'Pound sterling', 'Franc'], 2],
    ['Which organ pumps blood around the body?', ['Lungs', 'Liver', 'Heart', 'Kidneys'], 2]
];

const QUESTIONS_OF_THE_DAY = [
    'What is something small that made your day better recently?',
    'If you could master any skill overnight, what would it be?',
    'What song have you had on repeat lately?',
    'What is the best game you have played this year?',
    'What is a hobby you would love to get into?',
    'If you could live anywhere for a year, where would you go?',
    'What is your go-to comfort food?',
    'What is a movie you can rewatch forever?',
    'What is the most useful thing you have learned online?',
    'Early bird or night owl? Why?',
    'What is a project you are working on right now?',
    'What is your favorite way to spend a rainy day?',
    'If you could have dinner with any fictional character, who would it be?',
    'What is an underrated app or tool everyone should know about?',
    'What was your favorite show as a kid?',
    'What is one thing on your bucket list?',
    'Cats, dogs, or something else entirely?',
    'What is the best piece of advice you have ever been given?',
    'What would your perfect weekend look like?',
    'What is a skill you are proud of?',
    'If you could instantly learn a language, which one would you pick?',
    'What is the last thing that made you laugh out loud?',
    'Which three songs describe you best?',
    'What is something you changed your mind about recently?',
    'What is your favorite season and why?',
    'If you could design a new holiday, what would it celebrate?',
    'What is a game everyone should play at least once?',
    'What is your current desktop or phone wallpaper?',
    'What is the most interesting fact you know?',
    'If you started a YouTube channel tomorrow, what would it be about?',
    'What is your favorite snack while gaming or studying?',
    'What is a small goal you have for this week?',
    'Which superpower would be the most fun for one day?',
    'What is the best concert or event you have been to?',
    'What is your favorite emoji and why?',
    'What is something you are looking forward to?',
    'Tea, coffee, or neither?',
    'What is a book, show, or game you would recommend to everyone here?',
    'What is the weirdest food combination you secretly enjoy?',
    'If you could teleport anywhere right now, where would you go?'
];

// ---- Dates ---------------------------------------------------------------

// Building an Intl formatter is slow, and these run on most requests, so each
// time zone's formatter is made once and reused.
const timezoneChecks = new Map();
const dayFormatters = new Map();

function validTimezone(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false;
    let valid = timezoneChecks.get(value);
    if (valid === undefined) {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: value });
            valid = true;
        } catch {
            valid = false;
        }
        if (timezoneChecks.size > 500) timezoneChecks.clear();
        timezoneChecks.set(value, valid);
    }
    return valid;
}

function dayKey(time, timeZone = 'UTC') {
    const zone = validTimezone(timeZone) ? timeZone : 'UTC';
    let formatter = dayFormatters.get(zone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
        if (dayFormatters.size > 500) dayFormatters.clear();
        dayFormatters.set(zone, formatter);
    }
    const parts = formatter.formatToParts(new Date(time));
    const get = type => parts.find(part => part.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

function previousDayKey(key) {
    const date = new Date(`${key}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - 1);
    return date.toISOString().slice(0, 10);
}

function weekKey(time) {
    const date = new Date(time);
    const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const dayNumber = target.getUTCDay() || 7;
    target.setUTCDate(target.getUTCDate() + 4 - dayNumber);
    const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
    const week = Math.ceil(((target - yearStart) / 86400000 + 1) / 7);
    return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function validBirthday(value) {
    if (typeof value !== 'string' || !/^\d{2}-\d{2}$/.test(value)) return false;
    const [month, day] = value.split('-').map(Number);
    if (month < 1 || month > 12 || day < 1) return false;
    const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    return day <= daysInMonth;
}

// ---- XP, levels and streaks ---------------------------------------------

function xpForLevel(level) {
    return 50 * level * (level + 1);
}

function levelForXp(xp) {
    let level = 0;
    while (xpForLevel(level + 1) <= xp) level += 1;
    return level;
}

// What someone can spend is what they earned minus what they spent. Spending more than
// they have isn't possible, but taking XP off someone used to leave them having spent
// more than they'd earned: stuck at 0, with everything they earned after that going into
// the hole. A balance never sits below zero, so the next XP always counts.
function settleBalance(account) {
    if (Number(account.spentXp) > account.xp) account.spentXp = account.xp;
}

function ensureProgress(account) {
    if (!Number.isFinite(account.xp) || account.xp < 0) account.xp = 0;
    if (!Number.isFinite(account.weeklyXp) || account.weeklyXp < 0) account.weeklyXp = 0;
    // XP is whole numbers; older multipliers left fractions behind.
    account.xp = Math.floor(account.xp);
    account.weeklyXp = Math.floor(account.weeklyXp);
    settleBalance(account);
    if (typeof account.weeklyXpWeek !== 'string') account.weeklyXpWeek = null;
    if (!account.streak || typeof account.streak !== 'object') account.streak = { count: 0, best: 0, lastDay: null };
}

// The one account that can read what ghosted members write. Other developers and staff
// can't, not even whoever did the ghosting.
const GHOST_READER = 'solosinned';
function readsGhosts(viewerId) {
    return viewerId === GHOST_READER;
}

function addXp(account, amount, now = Date.now()) {
    ensureProgress(account);
    const week = weekKey(now);
    if (account.weeklyXpWeek !== week) {
        account.weeklyXpWeek = week;
        account.weeklyXp = 0;
    }
    const levelBefore = levelForXp(account.xp);
    account.xp += amount;
    account.weeklyXp += amount;
    const levelAfter = levelForXp(account.xp);
    return { gained: amount, levelUp: levelAfter > levelBefore ? levelAfter : null };
}

// Adds to what someone can spend without touching their level or the weekly
// board. Everything won by gambling goes through here: losses only ever come out
// of the spendable balance, so counting wins as earned XP made levels go up even
// while the player was losing.
function addBalance(account, amount) {
    settleBalance(account);
    account.spentXp = (Number(account.spentXp) || 0) - Math.max(0, Math.floor(Number(amount) || 0));
}

// Awards XP for a message at most once per cooldown, so spamming doesn't pay.
function awardMessageXp(account, now = Date.now()) {
    ensureProgress(account);
    const since = now - (Number(account.lastXpAt) || 0);
    if (since >= 0 && since < XP_COOLDOWN_MS) return { gained: 0, levelUp: null };
    account.lastXpAt = now;
    return addXp(account, crypto.randomInt(XP_MIN, XP_MAX + 1), now);
}

// While the site was down nobody could keep a streak going, so days in this window never break one.
// Set by orbit-comeback.js: { from, to } as day keys.
let streakPause = null;
function setStreakPause(pause) { streakPause = pause; }
function streakHeld(lastDay, today) {
    return Boolean(streakPause && lastDay && lastDay >= streakPause.from && lastDay < today && today <= streakPause.to);
}

function updateStreak(account, now = Date.now()) {
    ensureProgress(account);
    const today = dayKey(now, account.timezone || 'UTC');
    const streak = account.streak;
    if (streak.lastDay === today) return false;
    streak.count = streak.lastDay === previousDayKey(today) || streakHeld(streak.lastDay, today) ? streak.count + 1 : 1;
    streak.best = Math.max(streak.best || 0, streak.count);
    streak.lastDay = today;
    return true;
}

function currentStreak(account, now = Date.now()) {
    const streak = account.streak;
    if (!streak?.lastDay) return 0;
    const today = dayKey(now, account.timezone || 'UTC');
    return streak.lastDay === today || streak.lastDay === previousDayKey(today) || streakHeld(streak.lastDay, today) ? streak.count : 0;
}

function progressSummary(account, now = Date.now()) {
    const xp = Number.isFinite(account.xp) ? Math.floor(account.xp) : 0;
    const level = levelForXp(xp);
    return {
        xp,
        level,
        levelXp: xp - xpForLevel(level),
        nextLevelXp: xpForLevel(level + 1) - xpForLevel(level),
        weeklyXp: account.weeklyXpWeek === weekKey(now) ? Math.floor(account.weeklyXp || 0) : 0,
        streak: currentStreak(account, now),
        bestStreak: account.streak?.best || 0
    };
}

// ---- Profile field validation --------------------------------------------

function cleanDisplayText(value, maxLength) {
    if (typeof value !== 'string') return null;
    const text = value.normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim();
    return text.length <= maxLength ? text : null;
}

function validAudio(value) {
    if (typeof value !== 'string') return false;
    const match = /^data:audio\/(webm|ogg|mp4|mpeg|aac|x-m4a)(;codecs=[a-z0-9.,]+)?;base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if (!match) return false;
    return Buffer.byteLength(match[3], 'base64') <= MAX_VOICE_BYTES;
}

// ---- Chat commands ---------------------------------------------------------

function parseCommand(content) {
    const match = /^\/([a-z0-9]+)(?:\s+([\s\S]*))?$/i.exec(content);
    if (!match) return null;
    return { name: match[1].toLowerCase(), args: (match[2] || '').trim() };
}

// Returns null when the text is not a known command, { error } for bad input,
// or the message fields to post.
// `rig` is a dev power: the person typing decides how dice, coins and the wheel land.
function runCommand(content, { people = () => [], rig = false } = {}) {
    const command = parseCommand(content);
    if (!command) return null;
    const { name, args } = command;
    if (name === 'roll') {
        const [, plain, wish] = (rig && /^(.*?)\s*=\s*(\d{1,5})$/.exec(args)) || [null, args, null];
        const input = plain || '1d6';
        const match = /^(\d{1,2})?d(\d{1,4})$/i.exec(input) || (/^\d{1,4}$/.test(input) ? [input, '1', input] : null);
        const count = match ? Number(match[1] || 1) : 0;
        const sides = match ? Number(match[2]) : 0;
        if (!match || count < 1 || count > 20 || sides < 2 || sides > 1000) {
            return { error: 'Use /roll, /roll 20, or /roll 2d6 (up to 20 dice with 2–1000 sides).' };
        }
        const rolls = Array.from({ length: count }, () => crypto.randomInt(1, sides + 1));
        if (wish !== null) rollTo(rolls, sides, Number(wish));
        const total = rolls.reduce((sum, value) => sum + value, 0);
        const dice = `${count}d${sides}`;
        return {
            content: count === 1 ? `🎲 rolled ${dice}: ${total}` : `🎲 rolled ${dice}: ${rolls.join(' + ')} = ${total}`,
            game: { type: 'roll', dice, rolls, total }
        };
    }
    if (name === 'wheel' || name === 'spin') {
        const everyone = /^(people|everyone|us)$/i.test(args);
        let typed = args.split(/[,\n|]/).map(option => option.replace(/\s+/g, ' ').trim().slice(0, 40)).filter(Boolean);
        const starred = rig ? typed.find(option => /[^*]\*$/.test(option))?.slice(0, -1).trim().toLowerCase() : undefined;
        if (starred) typed = typed.map(option => option.replace(/\s*\*$/, ''));
        const options = [...new Map((everyone ? people() : typed).map(option => [option.toLowerCase(), option])).values()].slice(0, 12);
        if (options.length < 2) {
            return { error: everyone ? 'Not enough people have talked here lately to spin for one.' : 'Give the wheel 2 to 12 choices, like /wheel pizza, tacos, burgers. Or try /wheel people.' };
        }
        const wanted = starred ? options.findIndex(option => option.toLowerCase() === starred) : -1;
        const index = wanted >= 0 ? wanted : crypto.randomInt(options.length);
        return { content: `🎡 spun the wheel: ${options[index]}`, game: { type: 'wheel', options, index } };
    }
    if (name === 'coinflip' || name === 'flip') {
        const called = rig ? /^(heads|tails)$/i.exec(args)?.[1].toLowerCase() : null;
        const result = called ? (called === 'heads' ? 'Heads' : 'Tails') : crypto.randomInt(0, 2) === 0 ? 'Heads' : 'Tails';
        return { content: `🪙 flipped a coin: ${result}`, game: { type: 'coinflip', result } };
    }
    if (name === '8ball') {
        if (args.length < 3) return { error: 'Ask the 8-ball a question, like /8ball will it rain tomorrow?' };
        const answer = EIGHT_BALL_ANSWERS[crypto.randomInt(0, EIGHT_BALL_ANSWERS.length)];
        return { content: `🎱 ${args.slice(0, 200)} — ${answer}`, game: { type: '8ball', question: args.slice(0, 200), answer } };
    }
    if (name === 'shrug') {
        return { content: `${args} ¯\\_(ツ)_/¯`.trim() };
    }
    if (name === 'me') {
        if (!args) return { error: 'Add an action, like /me waves hello.' };
        return { content: args, action: true };
    }
    if (name === 'trivia') {
        return { trivia: true };
    }
    return null;
}

// Nudges random dice, one at a time, until they add up to the wanted total.
function rollTo(rolls, sides, wanted) {
    const goal = Math.max(rolls.length, Math.min(rolls.length * sides, wanted));
    let gap = goal - rolls.reduce((sum, value) => sum + value, 0);
    for (let i = 0; gap; i = (i + 1) % rolls.length) {
        const room = gap > 0 ? sides - rolls[i] : rolls[i] - 1;
        if (!room) continue;
        const step = Math.min(room, Math.abs(gap), rolls.length === 1 ? room : crypto.randomInt(1, room + 1));
        rolls[i] += Math.sign(gap) * step;
        gap -= Math.sign(gap) * step;
    }
}

function createTriviaRound(now = Date.now()) {
    const [question, options, answer] = TRIVIA_QUESTIONS[crypto.randomInt(0, TRIVIA_QUESTIONS.length)];
    return {
        question,
        trivia: { options, answer, answers: {}, winner: null, closed: false, endsAt: new Date(now + TRIVIA_DURATION_MS).toISOString() }
    };
}

// ---- Hiding secrets in API responses -----------------------------------

// Polls can be anonymous or hide results until they close, and trivia keeps
// its answer secret until the round ends. Every API response passes through
// this replacer so no route can leak those details.
function messagePrivacyReplacer(viewerName, { peek = false } = {}) {
    const viewer = String(viewerName || '').toLowerCase();
    return function replacer(key, value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        if (value.kind === 'poll' && value.poll && (value.poll.anonymous || value.poll.hideResults)) {
            const poll = value.poll;
            const revealCounts = poll.closed || !poll.hideResults;
            const totalVotes = poll.options.reduce((sum, option) => sum + option.votes.length, 0);
            return {
                ...value,
                poll: {
                    ...poll,
                    totalVotes,
                    resultsHidden: !revealCounts,
                    options: poll.options.map(option => ({
                        text: option.text,
                        votes: revealCounts
                            ? option.votes.map(voter => voter.toLowerCase() === viewer ? voter : poll.anonymous ? 'anonymous' : voter)
                            : option.votes.filter(voter => voter.toLowerCase() === viewer)
                    }))
                }
            };
        }
        if (value.kind === 'trivia' && value.trivia) {
            const trivia = value.trivia;
            const answers = Object.entries(trivia.answers || {});
            const counts = trivia.options.map((_, index) => answers.filter(([, choice]) => choice === index).length);
            const mine = answers.find(([name]) => name === viewer);
            return {
                ...value,
                trivia: {
                    options: trivia.options,
                    closed: trivia.closed,
                    endsAt: trivia.endsAt,
                    winner: trivia.winner,
                    answer: trivia.closed ? trivia.answer : null,
                    ...(peek && !trivia.closed ? { peek: trivia.answer } : {}),
                    counts: trivia.closed ? counts : null,
                    totalAnswers: answers.length,
                    myAnswer: mine ? mine[1] : null
                }
            };
        }
        return value;
    };
}

// ---- Community data (settings, appeals, scheduled items, stats) ----------

function createExtras() {
    return {
        settings: {
            maintenance: { enabled: false, message: '', lockChat: false, startedAt: null, by: null },
            qotd: { enabled: false, channelId: 'general', lastPostedDay: null, lastMessageId: null, index: 0, queue: [] },
            birthdays: { enabled: true, channelId: 'general', postedDay: null },
            deathSong: null
        },
        appeals: { items: [], nextId: 1 },
        scheduled: { messages: [], announcements: [], nextId: 1 },
        stats: { days: {} }
    };
}

function normalizeExtras(raw) {
    const extras = createExtras();
    if (!raw || typeof raw !== 'object') return extras;
    const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    for (const section of ['maintenance', 'qotd', 'birthdays']) {
        if (settings[section] && typeof settings[section] === 'object') {
            Object.assign(extras.settings[section], settings[section]);
        }
    }
    if (!Array.isArray(extras.settings.qotd.queue)) extras.settings.qotd.queue = [];
    // Solo the Sinner's death song survives reloads.
    if (settings.deathSong && typeof settings.deathSong === 'object' && typeof settings.deathSong.data === 'string') {
        extras.settings.deathSong = { data: settings.deathSong.data, seconds: Number(settings.deathSong.seconds) || 0, at: Number(settings.deathSong.at) || Date.now() };
    }
    if (raw.appeals && Array.isArray(raw.appeals.items)) {
        extras.appeals.items = raw.appeals.items.filter(item => item && Number.isSafeInteger(item.id));
        extras.appeals.nextId = Math.max(Number(raw.appeals.nextId) || 1, ...extras.appeals.items.map(item => item.id + 1), 1);
    }
    if (raw.scheduled && typeof raw.scheduled === 'object') {
        extras.scheduled.messages = Array.isArray(raw.scheduled.messages) ? raw.scheduled.messages.filter(item => item && Number.isSafeInteger(item.id)) : [];
        extras.scheduled.announcements = Array.isArray(raw.scheduled.announcements) ? raw.scheduled.announcements.filter(item => item && Number.isSafeInteger(item.id)) : [];
        const ids = [...extras.scheduled.messages, ...extras.scheduled.announcements].map(item => item.id + 1);
        extras.scheduled.nextId = Math.max(Number(raw.scheduled.nextId) || 1, ...ids, 1);
    }
    if (raw.stats && raw.stats.days && typeof raw.stats.days === 'object') {
        extras.stats.days = raw.stats.days;
    }
    return extras;
}

function recordStat(extras, { kind, userId, channelId = null, now = Date.now() }) {
    const key = dayKey(now, 'UTC');
    const days = extras.stats.days;
    const day = days[key] ||= { messages: 0, dms: 0, signups: 0, active: [], hours: Array(24).fill(0), channels: {} };
    if (kind === 'message') {
        day.messages += 1;
        day.hours[new Date(now).getUTCHours()] += 1;
        if (channelId) day.channels[channelId] = (day.channels[channelId] || 0) + 1;
    } else if (kind === 'dm') {
        day.dms += 1;
        day.hours[new Date(now).getUTCHours()] += 1;
    } else if (kind === 'signup') {
        day.signups += 1;
    }
    if (userId && !day.active.includes(userId) && day.active.length < MAX_ACTIVE_USERS_PER_DAY) day.active.push(userId);
    const keys = Object.keys(days).sort();
    while (keys.length > STATS_DAYS_KEPT) delete days[keys.shift()];
}

function analyticsSummary(extras, accounts, channelNames, now = Date.now(), days = 14) {
    const series = [];
    const hours = Array(24).fill(0);
    const channels = {};
    const activeEver = new Set();
    for (let offset = days - 1; offset >= 0; offset -= 1) {
        const key = dayKey(now - offset * 86400000, 'UTC');
        const day = extras.stats.days[key];
        series.push({
            day: key,
            messages: day?.messages || 0,
            dms: day?.dms || 0,
            activeUsers: day?.active?.length || 0,
            signups: day?.signups || 0
        });
        if (day) {
            day.hours.forEach((count, hour) => { hours[hour] += count; });
            for (const [channelId, count] of Object.entries(day.channels || {})) {
                channels[channelId] = (channels[channelId] || 0) + count;
            }
            day.active.forEach(userId => activeEver.add(userId));
        }
    }
    const accountList = [...accounts.values()];
    const weekAgo = now - 7 * 86400000;
    const topMembers = accountList
        .map(account => ({ username: account.username, weeklyXp: account.weeklyXpWeek === weekKey(now) ? Math.floor(account.weeklyXp || 0) : 0, messages: account.messageCount || 0 }))
        .sort((a, b) => b.weeklyXp - a.weeklyXp || b.messages - a.messages)
        .slice(0, 5);
    return {
        days: series,
        hours,
        channels: Object.entries(channels)
            .map(([id, count]) => ({ id, name: channelNames(id), count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 8),
        totals: {
            accounts: accountList.length,
            messages: accountList.reduce((sum, account) => sum + (account.messageCount || 0), 0),
            newThisWeek: accountList.filter(account => Date.parse(account.createdAt) >= weekAgo).length,
            activeInPeriod: activeEver.size,
            banned: accountList.filter(account => account.banned).length
        },
        topMembers
    };
}

module.exports = {
    setStreakPause,
    streakHeld,
    XP_COOLDOWN_MS,
    TRIVIA_WIN_XP,
    TRIVIA_DURATION_MS,
    TRIVIA_COOLDOWN_MS,
    MAX_NICKNAME_LENGTH,
    MAX_NOW_LISTENING_LENGTH,
    MAX_SHOWCASE_LENGTH,
    MAX_KUDOS_NOTE_LENGTH,
    KUDOS_LOG_LIMIT,
    KUDOS_COOLDOWN_MS,
    MAX_APPEAL_LENGTH,
    MAX_APPEALS,
    MAX_SCHEDULED_PER_USER,
    MAX_SCHEDULED_TOTAL,
    MAX_SCHEDULE_AHEAD_MS,
    MAX_QOTD_QUEUE,
    MAX_QOTD_LENGTH,
    MAX_VOICE_BYTES,
    MAX_VOICE_SECONDS,
    NOTIFY_LEVELS,
    EXTRA_SECTIONS,
    QUESTIONS_OF_THE_DAY,
    TRIVIA_QUESTIONS,
    validTimezone,
    validBirthday,
    validAudio,
    dayKey,
    previousDayKey,
    weekKey,
    xpForLevel,
    levelForXp,
    addXp,
    addBalance,
    settleBalance,
    readsGhosts,
    awardMessageXp,
    updateStreak,
    currentStreak,
    progressSummary,
    cleanDisplayText,
    parseCommand,
    runCommand,
    createTriviaRound,
    messagePrivacyReplacer,
    createExtras,
    normalizeExtras,
    recordStat,
    analyticsSummary
};
