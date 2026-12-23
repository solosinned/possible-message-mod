'use strict';

// Dev powers: switches that bend the rules of the games for one account. Every game asks
// powers.on(account, id) on the server at the moment it matters, so nobody else can turn one on
// from their browser, and the addresses here don't exist for anyone else.
// The switches are saved on the account under `powers`.

// Nobody else can register or rename to this name.
const POWERS_FOR = 'solosinned';

// `where` lists the game windows that get a switch for it.
const POWERS = [
    { id: 'casino', where: ['casino-dialog'], group: 'Casino', name: 'Always win', note: 'Every spin, roll, hand and rocket goes your way.' },
    { id: 'casino-sight', where: ['casino-dialog'], group: 'Casino', name: 'See through it', note: 'Shows the mines, the dealer’s hidden card, the next card and where the rocket crashes.' },
    { id: 'roulette', where: ['cyber-dialog'], group: 'Night City', name: 'The bullet skips you', note: 'You see which chamber it’s in, and your pull is always a click.' },
    { id: 'breach', where: ['cyber-dialog'], group: 'Night City', name: 'Show the breach path', note: 'Numbers the squares to press, in the daily breach and in duels.' },
    { id: 'exchange', where: ['exchange-dialog'], group: 'Night City', name: 'See future prices', note: 'The next ten prices of every company.' },
    { id: 'heist', where: ['heist-dialog'], group: 'Night City', name: 'Heists never fail', note: 'Any crew you’re in gets away with it.' },
    { id: 'jail', where: ['crime-dialog'], group: 'Night City', name: 'Always break out', note: 'Every jailbreak works, as often as you like.' },
    { id: 'arena', where: ['arena-dialog', 'tourney-dialog'], group: 'Ball fights', name: 'Always win fights', note: 'Duels, squads, practice, raids, tournaments and the weekly boss.' },
    { id: 'bets', where: ['arena-dialog'], group: 'Ball fights', name: 'Your bets win', note: 'Whoever you bet on wins the fight.' },
    { id: 'mystery-sight', where: ['mystery-dialog'], group: 'Hollow Night', name: 'See every role', note: 'Everyone’s role, plus the secret night chats.' },
    { id: 'mystery-shield', where: ['mystery-dialog'], group: 'Hollow Night', name: 'Can’t be killed at night', note: 'You can still be voted out.' },
    { id: 'mystery-role', where: ['mystery-dialog'], group: 'Hollow Night', name: 'Pick your role', note: 'What you get dealt in the next game.', pick: true },
    { id: 'minefield', where: ['parlor-dialog'], group: 'Quick games', name: 'Show the mines', note: 'Marks every mine in Minefield.' },
    { id: 'race', where: ['parlor-dialog'], group: 'Quick games', name: 'Type for me', note: 'Finishes type races on its own.' },
    { id: 'vote', where: ['parlor-dialog'], group: 'Quick games', name: 'See the votes first', note: 'Shows the This or That split before you pick.' },
    { id: 'decoder', where: ['decoder-dialog'], group: 'Quick games', name: 'Show the word', note: 'Today’s word in the Decoder.' },
    { id: 'sketch', where: ['sketch-dialog'], group: 'Quick games', name: 'Show the drawing’s word', note: 'You see what they’re drawing in Sketchy.' },
    { id: 'fishing', where: ['dock-dialog'], group: 'Quick games', name: 'Legendary fish only', note: 'Instant bites, no bait used, and you can’t miss.' },
    { id: 'trivia', where: [], group: 'Chat', name: 'Show trivia answers', note: 'Marks the right answer in chat trivia.' },
    { id: 'chat', where: [], group: 'Chat', name: 'Rig dice, coins and the wheel', note: 'Type /flip heads, /roll 20 = 7, or put a * after a wheel choice.' },
    { id: 'boxes', where: ['events-dialog', 'shop-dialog'], group: 'Everything else', name: 'Best mystery boxes', note: 'Always the top prize, with no daily limit.' },
    { id: 'snowballs', where: ['holiday-dialog'], group: 'Everything else', name: 'Never miss a snowball', note: 'Every throw hits, with almost no wait.' },
    { id: 'secrets', where: ['secrets-dialog'], group: 'Everything else', name: 'Unlock secrets', note: 'Shows every secret in the hunt with a button to claim it.' }
];
const BY_ID = new Map(POWERS.map(power => [power.id, power]));

const owns = account => typeof account?.username === 'string' && account.username.toLowerCase() === POWERS_FOR;
const saved = account => account.powers && typeof account.powers === 'object' && !Array.isArray(account.powers) ? account.powers : {};

// Is this power switched on for this account right now?
function on(account, id) {
    return owns(account) && BY_ID.has(id) && saved(account)[id] === true;
}
// The role picked for Hollow Night, or '' for whatever gets dealt.
function pickedRole(account) {
    const role = owns(account) ? saved(account)['mystery-role'] : '';
    return typeof role === 'string' ? role : '';
}

function view(account, roles) {
    const mine = saved(account), role = pickedRole(account);
    return {
        powers: POWERS.map(power => power.pick
            ? { ...power, value: role, valueName: roles.find(item => item.id === role)?.name || '' }
            : { ...power, value: mine[power.id] === true }),
        roles
    };
}

async function handle({ request, response, account, deps: d, roles }) {
    if (!owns(account)) { d.sendJson(response, 404, { error: 'Not found.' }); return true; }
    if (request.method === 'GET') { d.sendJson(response, 200, view(account, roles)); return true; }
    if (request.method !== 'POST') { d.sendJson(response, 405, { error: 'Method not allowed.' }); return true; }
    const body = await d.readJson(request).catch(() => ({}));
    const next = { ...saved(account) };
    if (typeof body.all === 'boolean') {
        for (const power of POWERS) if (!power.pick) next[power.id] = body.all;
        if (!body.all) next['mystery-role'] = '';
    } else {
        const power = BY_ID.get(String(body.id || ''));
        if (!power) { d.sendJson(response, 400, { error: 'That power doesn’t exist.' }); return true; }
        if (power.pick) {
            if (body.value && !roles.some(role => role.id === body.value)) { d.sendJson(response, 400, { error: 'Pick a role from the list.' }); return true; }
            next[power.id] = body.value || '';
        } else next[power.id] = body.value === true;
    }
    const before = account.powers;
    account.powers = next;
    try {
        await d.saveAccountsNow([POWERS_FOR]);
    } catch (error) {
        account.powers = before;
        console.error(`Could not save powers: ${error.message}`);
        d.sendJson(response, 500, { error: 'That didn’t save. Try again.' });
        return true;
    }
    d.sendJson(response, 200, view(account, roles));
    return true;
}

// Finds a legal breach path that spells the target: start in the top row, then go down a
// column, along a row, down a column… without using a square twice.
function breachPath(grid, target, size) {
    const walk = path => {
        const step = path.length;
        if (step === target.length) return path;
        const last = path[step - 1];
        for (let i = 0; i < size; i += 1) {
            const cell = step === 0 ? i : step % 2 ? i * size + last % size : Math.floor(last / size) * size + i;
            if (grid[cell] !== target[step] || path.includes(cell)) continue;
            const found = walk([...path, cell]);
            if (found) return found;
        }
        return null;
    };
    return walk([]);
}

module.exports = { view, POWERS_FOR, POWERS, owns, on, pickedRole, handle, breachPath };
