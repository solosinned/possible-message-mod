'use strict';

// Secret hunt: hidden easter eggs around the site. Each one pays XP once and counts toward
// a leaderboard. The page notices most of them and reports the secret's code word here.

const features = require('./features.js');
const powers = require('./orbit-powers.js');

const SECRETS = [
    { id: 'cheat-code', name: 'Cheat code', hint: 'Old-school gamers know the sequence. ↑↑…', xp: 150 },
    { id: 'logo-spin', name: 'Dizzy', hint: 'Some logos like attention. A lot of attention.', xp: 75 },
    { id: 'magic-word', name: 'Magic word', hint: 'A very old adventure game word. Try it as a command.', xp: 100 },
    { id: 'meaning', name: 'Deep thought', hint: 'Ask chat for the meaning of life, as a command.', xp: 100 },
    { id: 'backwards', name: 'Mirror world', hint: 'Say the name of this place backwards.', xp: 75 },
    { id: 'night-owl', name: 'Night owl', hint: 'Talk when the clock rolls over to a new day.', xp: 125 },
    { id: 'bot-poke', name: 'Bot whisperer', hint: 'Orbit doesn’t like being poked. Poke it anyway.', xp: 100 },
    { id: 'archaeologist', name: 'Archaeologist', hint: 'Dig all the way to the very first message.', xp: 125 },
    { id: 'speedrun', name: 'Speedrunner', hint: 'Switch channels really, really fast.', xp: 75 },
    { id: 'self-high-five', name: 'Self high five', hint: 'Challenge the toughest opponent there is: you.', xp: 50 },
    { id: 'hidden-door', name: 'Hidden door', hint: 'Not every command shows up in the list. Knock knock.', xp: 100 },
    { id: 'collector', name: 'Completionist', hint: 'Find every other secret.', xp: 500 }
];

// Commands are checked here so they don't show up in the page's command list.
const COMMANDS = new Map([
    ['/xyzzy', 'magic-word'],
    ['/plugh', 'magic-word'],
    ['/meaning', 'meaning'],
    ['/42', 'meaning'],
    ['/knock', 'hidden-door'],
    ['/opensesame', 'hidden-door']
]);
const COMMAND_REPLIES = {
    'magic-word': 'Nothing happens. …Just kidding, here’s some XP.',
    meaning: 'The answer is 42. The question is still loading.',
    'hidden-door': 'Who’s there? …A secret, apparently.'
};

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function userId(account) {
    return account.username.toLowerCase();
}

function found(account) {
    return Array.isArray(account.secretsFound) ? account.secretsFound.filter(id => SECRETS.some(secret => secret.id === id)) : [];
}

function view(state, account) {
    const mine = new Set(found(account));
    const board = [...state.accounts.values()]
        .map(entry => ({ username: entry.username, count: found(entry).length }))
        .filter(entry => entry.count > 0)
        .sort((a, b) => b.count - a.count || a.username.localeCompare(b.username))
        .slice(0, 10);
    return {
        total: SECRETS.length,
        found: mine.size,
        secrets: SECRETS.map(secret => mine.has(secret.id)
            ? { id: secret.id, name: secret.name, hint: secret.hint, xp: secret.xp, found: true }
            : { id: secret.id, name: '???', hint: secret.hint, xp: secret.xp, found: false, ...(powers.on(account, 'secrets') ? { name: secret.name, claimable: secret.id !== 'collector' } : {}) }),
        leaderboard: board
    };
}

async function claim(state, account, id, d) {
    const secret = SECRETS.find(entry => entry.id === id);
    if (!secret || secret.id === 'collector') throw httpError(404, 'That’s not a secret.');
    const list = found(account);
    if (list.includes(id)) return { already: true, secret: { id, name: secret.name, xp: 0 }, hunt: view(state, account) };
    const before = { secretsFound: account.secretsFound, xp: account.xp, weeklyXp: account.weeklyXp, weeklyXpWeek: account.weeklyXpWeek };
    const next = [...list, id];
    let xp = secret.xp;
    let bonus = null;
    const collector = SECRETS.find(entry => entry.id === 'collector');
    if (next.length === SECRETS.length - 1) {
        next.push(collector.id);
        xp += collector.xp;
        bonus = { id: collector.id, name: collector.name, xp: collector.xp };
    }
    account.secretsFound = next;
    const result = d.hasUnlimitedXp(account) ? { levelUp: false } : features.addXp(account, xp);
    try {
        await d.saveAccountsNow([userId(account)]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    state.usersCache = null;
    d.recordAudit?.(state, { actor: account.username, action: 'secret.found', target: account.username, details: secret.name });
    return { already: false, secret: { id, name: secret.name, xp: secret.xp }, bonus, levelUp: result.levelUp, hunt: view(state, account) };
}

async function handle(ctx) {
    const { pathname, request, state, account, deps: d } = ctx;
    if (!pathname.startsWith('/api/secrets')) return false;
    try {
        if (pathname === '/api/secrets' && request.method === 'GET') {
            d.sendJson(ctx.response, 200, view(state, account));
            return true;
        }
        if (pathname === '/api/secrets/claim' && request.method === 'POST') {
            const body = await d.readJson(request);
            let id = String(body.id || '');
            let reply = null;
            if (body.command) {
                const command = String(body.command).trim().toLowerCase().replace(/\s+/g, '');
                id = COMMANDS.get(command) || '';
                if (!id) throw httpError(404, 'That’s not a secret.');
                reply = COMMAND_REPLIES[id] || null;
            }
            const result = await claim(state, account, id, d);
            d.sendJson(ctx.response, 200, { ...result, reply });
            return true;
        }
        d.sendJson(ctx.response, 404, { error: 'Not found.' });
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(ctx.response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    }
    return true;
}

module.exports = { SECRETS, COMMANDS, claim, handle };
