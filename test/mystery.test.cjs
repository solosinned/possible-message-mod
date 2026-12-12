'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mystery = require('../orbit-mystery.js');
const { createChatState, createChatServer } = require('../bot.js');

// Builds a game that has already started, with exactly the roles given.
function rigged(roles) {
    const state = {};
    const game = mystery.createGame(state, { username: 'P0' }, 7);
    game.players = roles.map((role, seat) => ({
        id: `p${seat}`, name: `P${seat}`, seat, alive: true, role, startRole: role,
        uses: mystery.ROLES[role].uses ?? null, selfHealed: false, immunityUsed: false,
        diedHow: null, revealedAs: null, grudgeTarget: null, won: false
    }));
    mystery.startNight(game);
    return { state, game };
}

const said = (game, id) => game.log.filter(line => line.to?.player === id).map(line => line.text).join('\n');

test('role lists fit every game size and always have a Hollow Lord, Constable and Physician', () => {
    for (let count = mystery.MIN_PLAYERS; count <= mystery.MAX_PLAYERS; count++) {
        const roles = mystery.roleList(count, () => 0.42);
        assert.equal(roles.length, count);
        assert.ok(roles.includes('hollowlord'));
        assert.ok(roles.includes('constable'));
        assert.ok(roles.includes('physician'));
        const hollow = roles.filter(role => mystery.ROLES[role].faction === 'hollow').length;
        assert.ok(hollow >= 1 && hollow < count / 2, `${count} players got ${hollow} Hollow`);
        for (const role of roles) assert.ok(mystery.ROLES[role], role);
    }
    assert.equal(Object.keys(mystery.ROLES).length, 41);
});

test('the Hollow kills at night, and a Physician can save the target', () => {
    const { game } = rigged(['hollowlord', 'physician', 'villager', 'villager', 'constable']);
    game.actions = { p0: 'p2', p1: 'p2' };
    assert.deepEqual(mystery.resolveNight(game), []);
    assert.match(said(game, 'p2'), /Physician saved/);
    game.actions = { p0: 'p3', p1: 'p2' };
    const deaths = mystery.resolveNight(game);
    assert.deepEqual(deaths.map(player => player.id), ['p3']);
    assert.equal(game.players[3].alive, false);
    assert.equal(game.players[3].revealedAs, 'villager');
});

test('a Sentinel dies fighting off the attacker, and the Constable sees the Lord as clear', () => {
    const { game } = rigged(['hollowlord', 'hollowblade', 'sentinel', 'villager', 'constable', 'villager', 'villager']);
    game.actions = { p0: 'p3', p2: 'p3', p4: 'p0' };
    const deaths = mystery.resolveNight(game).map(player => player.id).sort();
    assert.deepEqual(deaths, ['p1', 'p2']); // the Blade did the killing and was cut down
    assert.equal(game.players[3].alive, true);
    assert.match(said(game, 'p4'), /P0\*\* seems clear/);
    // With the Blade gone, the Lord takes over the killing.
    game.actions = { p0: 'p5', p4: 'p0' };
    assert.deepEqual(mystery.resolveNight(game).map(player => player.id), ['p5']);
});

test('locks stop abilities and keep attackers out; forged papers hide a role', () => {
    const { game } = rigged(['hollowlord', 'forger', 'locksmith', 'villager', 'nightwatch', 'villager', 'villager']);
    game.actions = { p0: 'p3', p2: 'p3', p4: 'p3' };
    assert.deepEqual(mystery.resolveNight(game), []);
    assert.match(said(game, 'p0'), /door was locked/);
    game.actions = { p0: 'p5', p1: 'p5', p4: 'p5' };
    const [victim] = mystery.resolveNight(game);
    assert.equal(victim.id, 'p5');
    assert.equal(victim.revealedAs, null);
    assert.match(said(game, 'p4'), /P0\*\*.*visited \*\*P5|P1\*\*.*visited \*\*P5/);
});

test('a majority vote sends someone away, and a voted-out Trickster wins', () => {
    const { game } = rigged(['hollowlord', 'trickster', 'villager', 'villager', 'constable']);
    game.phase = 'day';
    game.votes = { p0: 'p1', p2: 'p1' };
    assert.equal(mystery.tallyVotes(game), null);
    game.votes.p3 = 'p1';
    const out = mystery.tallyVotes(game);
    assert.equal(out.id, 'p1');
    mystery.executePlayer(game, out);
    assert.equal(game.players[1].won, true);
    assert.ok(game.haunt, 'the Trickster haunts a voter');
});

test('the town wins once the Hollow is gone, and the Hollow wins once it is even with the town', () => {
    const town = rigged(['hollowlord', 'villager', 'villager', 'villager', 'constable']).game;
    town.players[0].alive = false;
    assert.equal(mystery.checkWinner(town), 'town');

    const hollow = rigged(['hollowlord', 'hollowblade', 'villager', 'villager', 'constable', 'drifter']).game;
    hollow.players[3].alive = false;
    hollow.players[4].alive = false;
    assert.equal(mystery.checkWinner(hollow), 'hollow');
});

test('players only see their own role, fellow Hollow, and the roles of the dead', () => {
    const { state, game } = rigged(['hollowlord', 'hollowblade', 'villager', 'villager', 'constable', 'physician', 'villager']);
    game.players[6].alive = false;
    game.players[6].revealedAs = 'villager';
    const asVillager = mystery.view(state, { username: 'p2' }).game;
    const roles = Object.fromEntries(asVillager.players.map(player => [player.id, player.role?.id || null]));
    assert.deepEqual(roles, { p0: null, p1: null, p2: 'villager', p3: null, p4: null, p5: null, p6: 'villager' });
    const asLord = mystery.view(state, { username: 'p0' }).game;
    assert.equal(asLord.players.find(player => player.id === 'p1').role.id, 'hollowblade');
    assert.equal(asLord.players.find(player => player.id === 'p2').role, null);
});

test('a full game runs over HTTP: open, join, start, act at night and keep secrets', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mystery-'));
    const state = createChatState();
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(dir, 'users.json'), state, supabaseClients: null });
    t.after(() => { clearTimeout(state.mystery?.timer); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookies = {};
    for (const name of ['Ada', 'Ben', 'Cal', 'Dee', 'Eve']) {
        const response = await fetch(`${base}/api/auth/register`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: name, email: `${name.toLowerCase()}@example.com`, password: 'safe-password-123' })
        });
        assert.equal(response.status, 201, await response.clone().text());
        cookies[name] = response.headers.get('set-cookie').split(';')[0];
        await new Promise(resolve => setTimeout(resolve, 1100));
    }
    const call = async (name, route, body) => {
        const response = await fetch(`${base}/api/mystery${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookies[name] },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
    };
    assert.equal((await call('Ada', '/open', {})).status, 200);
    assert.equal((await call('Ben', '/start', {})).status, 403, 'only the host can start');
    for (const name of ['Ben', 'Cal', 'Dee']) assert.equal((await call(name, '/join', {})).status, 200);
    assert.equal((await call('Ada', '/start', {})).status, 409, 'four is not enough');
    assert.equal((await call('Eve', '/join', {})).status, 200);
    const started = await call('Ada', '/start', {});
    assert.equal(started.status, 200);
    assert.equal(started.data.game.phase, 'night');

    const game = state.mystery.game;
    const lord = game.players.find(player => player.role === 'hollowlord');
    const victim = game.players.find(player => player !== lord);
    const lordName = lord.name;
    // Nobody but the Lord knows who the Lord is.
    for (const player of game.players) {
        if (player === lord) continue;
        const seen = (await call(player.name, '')).data.game.players.find(entry => entry.id === lord.id);
        assert.equal(seen.role, null);
    }
    // Villagers can't talk at night, but the Hollow can.
    const quiet = game.players.find(player => ['villager', 'physician', 'constable'].includes(player.role) && player !== victim) || victim;
    if (!['spiritualist'].includes(quiet.role) && quiet !== lord) assert.equal((await call(quiet.name, '/chat', { text: 'hello?' })).status, 409);
    assert.equal((await call(lordName, '/chat', { text: 'who shall it be' })).status, 200);
    assert.equal((await call(lordName, '/act', { target: victim.id })).status, 200);
    assert.equal((await call(lordName, '/act', { target: lord.id })).status, 400, 'cannot target yourself');
    mystery.advance(game); // dawn
    mystery.advance(game); // day
    assert.equal(game.phase, 'day');
    const villagerView = (await call(victim.name, '')).data.game;
    assert.ok(villagerView.log.every(line => !line.text.includes('who shall it be')), 'Hollow chat stays secret');
});

test('a diary is read out on death, forged papers tear it out, and the end shows a full timeline and stats', () => {
    const { state, game } = rigged(['hollowlord', 'forger', 'villager', 'villager', 'constable', 'villager', 'villager']);
    game.players[2].diary = 'P0 is sus';
    game.players[3].diary = 'secret notes';
    game.actions = { p0: 'p2', p4: 'p0' };
    mystery.advance(game); // night -> dawn
    assert.ok(game.log.some(line => line.text.includes('P2**’s diary: “P0 is sus”')));
    assert.equal(game.lastDeaths.list[0].id, 'p2');
    assert.equal(mystery.view(state, { username: 'p4' }).game.timeline, null, 'the timeline stays secret until the game is over');
    mystery.advance(game); // dawn -> day
    game.votes = { p0: 'p5', p1: 'p5' };
    mystery.advance(game); // day -> night (P5 voted out)
    game.actions = { p0: 'p3', p1: 'p3' };
    mystery.advance(game);
    assert.ok(game.log.some(line => line.text.includes('P3**’s diary were torn out')));
    assert.ok(!game.log.some(line => line.text.includes('secret notes')));
    // Two Hollow against two Townsfolk: the Hollow has drawn level and wins.
    assert.equal(game.phase, 'over');
    assert.equal(game.result, 'hollow');
    const done = mystery.view(state, { username: 'p4' }).game;
    assert.equal(done.timeline.length, 3);
    assert.ok(done.timeline[0].moves.some(move => move.who === 'P0' && move.target === 'P2'));
    assert.equal(done.timeline[1].vote.name, 'P5');
});

test('Avenger drags its killer down, Lamplighter exposes visitors, Coroner sees through forgeries', () => {
    const { game } = rigged(['hollowlord', 'forger', 'avenger', 'lamplighter', 'coroner', 'villager', 'villager']);
    game.actions = { p0: 'p2', p3: 'p2' };
    const dead = mystery.resolveNight(game).map(player => player.id).sort();
    assert.deepEqual(dead, ['p0', 'p2']);
    assert.ok(game.log.some(line => line.to === 'all' && line.text.includes('By lamplight, **P0** was seen at **P2**')));
    const forged = rigged(['hollowlord', 'forger', 'villager', 'coroner', 'villager', 'villager', 'villager']).game;
    forged.actions = { p0: 'p2', p1: 'p2' };
    mystery.resolveNight(forged);
    assert.equal(forged.players[2].revealedAs, null);
    forged.actions = { p3: 'p2' };
    mystery.resolveNight(forged);
    assert.match(said(forged, 'p3'), /truly the \*\*Villager\*\*/);
});

test('Hushkeeper silences a vote, Magistrate pardons, Recruiter turns a townsperson', () => {
    const { game } = rigged(['hollowlord', 'hushkeeper', 'recruiter', 'magistrate', 'villager', 'villager', 'villager', 'villager', 'constable']);
    game.actions = { p1: 'p4', p2: 'p5' };
    mystery.advance(game); // dawn
    mystery.advance(game); // day
    assert.ok(game.hushed.has('p4'));
    assert.equal(game.players[5].role, 'hollowblade', 'the Recruiter turned P5');
    game.votes = { p4: 'p6', p0: 'p6', p1: 'p6', p2: 'p6', p5: 'p6' };
    // P4's vote doesn't count: 4 of 9 is short of a majority (5).
    assert.equal(mystery.tallyVotes(game), null);
    game.pardoned = 'p6';
    game.votes.p7 = 'p6';
    assert.equal(mystery.tallyVotes(game), null, 'a pardoned player can’t be voted out');
});

test('a Doomsayer wins after two right predictions, and a Collector after four trinkets', () => {
    const { game } = rigged(['hollowlord', 'doomsayer', 'collector', 'villager', 'villager', 'villager', 'villager', 'villager', 'constable']);
    for (const [day, target] of [[1, 'p3'], [2, 'p4']]) {
        game.phase = 'day';
        game.players[1].prediction = target;
        mystery.executePlayer(game, game.players.find(player => player.id === target));
    }
    assert.equal(game.players[1].won, true);
    for (const target of ['p5', 'p6', 'p7', 'p8']) {
        game.phase = 'night';
        game.actions = { p2: target };
        mystery.resolveNight(game);
    }
    assert.equal(game.players[2].won, true);
});

test('Twins see each other and share a secret night chat', () => {
    const { state, game } = rigged(['hollowlord', 'twin', 'twin', 'villager', 'villager', 'villager', 'constable', 'physician']);
    const view = mystery.view(state, { username: 'p1' }).game;
    assert.equal(view.players.find(player => player.id === 'p2').role.id, 'twin');
    assert.equal(view.players.find(player => player.id === 'p3').role, null);
    assert.equal(view.me.chat, 'twins');
});

test('Impostor wears a mask: Constables see clear, Fortune Tellers and the town see the mask', () => {
    const { state, game } = rigged(['hollowlord', 'impostor', 'constable', 'fortuneteller', 'physician', 'villager']);
    game.players[1].cover = 'locksmith';
    game.actions = { p2: 'p1', p3: 'p1', p0: 'p5' };
    mystery.advance(game);
    assert.match(said(game, 'p2'), /P1\*\* seems clear/);
    assert.match(said(game, 'p3'), /Locksmith/);
    assert.doesNotMatch(said(game, 'p3'), /Impostor/);
    mystery.advance(game);
    mystery.executePlayer(game, game.players[1]);
    assert.equal(game.players[1].revealedAs, 'locksmith');
    assert.equal(mystery.view(state, { username: 'P2' }).game.players[1].role.id, 'locksmith');
});

test('Houndmaster bites visitors so they cannot act, and a Shade kills through a cure', () => {
    const { state, game } = rigged(['hollowlord', 'shade', 'houndmaster', 'physician', 'elder', 'villager', 'villager']);
    game.actions = { p2: 'p5', p0: 'p5', p1: 'p3', p3: 'p3' };
    mystery.advance(game);
    assert.equal(game.players[3].alive, false, 'the Shade ignores the Physician');
    assert.equal(game.players[5].alive, false);
    assert.match(said(game, 'p2'), /bit \*\*P0\*\*/);
    assert.equal(game.players[1].uses, 0);
    mystery.advance(game);
    mystery.advance(game);
    const view = mystery.view(state, { username: 'P0' }).game.me;
    assert.equal(view.bitten, true);
    assert.equal(view.canAct, false);
    game.actions = { p0: 'p4' };
    mystery.advance(game);
    assert.equal(game.players[4].alive, true, 'a bitten Lord cannot kill');
});

test('Elder survives one attack and votes twice, Mesmer steers a vote, Raven wins on 3 fallen marks', () => {
    const { state, game } = rigged(['hollowlord', 'mesmer', 'elder', 'villager', 'villager', 'villager', 'raven']);
    game.actions = { p0: 'p2', p1: 'p3', p6: 'p4' };
    mystery.advance(game);
    assert.equal(game.players[2].alive, true);
    assert.match(said(game, 'p2'), /fought them off/);
    mystery.advance(game);
    assert.equal(mystery.view(state, { username: 'P3' }).game.me.mesmerized, true);
    game.votes = { p1: 'p4', p3: 'p5', p2: 'p4' };
    const players = mystery.view(state, { username: 'P5' }).game.players;
    assert.equal(players[4].votes, 4, 'Mesmer 1 + entranced 1 + Elder 2');
    assert.equal(players[3].votedFor, 'p4');
    const out = mystery.tallyVotes(game);
    assert.equal(out?.id, 'p4');
    game.players[6].marks = ['p3', 'p5', 'p4'];
    game.players[3].alive = false;
    game.players[5].alive = false;
    mystery.executePlayer(game, out);
    assert.equal(game.players[6].won, true);
});

test('Devotee dies of a broken heart, Scholar counts the living, Eavesdropper hears the Hollow without names', () => {
    const { state, game } = rigged(['hollowlord', 'hollowblade', 'devotee', 'eavesdropper', 'scholar', 'villager', 'villager']);
    game.log.push({ id: ++game.logSeq, at: Date.now(), text: '🩸 **P0:** go for P6', to: 'hollow', from: 'p0', day: 1, phase: 'night' });
    const overheard = mystery.view(state, { username: 'P3' }).game.log.map(line => line.text).join('\n');
    assert.match(overheard, /A voice in the dark:\*\* go for P6/);
    assert.doesNotMatch(overheard, /P0:/);
    assert.doesNotMatch(mystery.view(state, { username: 'P5' }).game.log.map(line => line.text).join('\n'), /go for P6/);
    game.actions = { p2: 'p5', p4: 'p4', p0: 'p6' };
    mystery.advance(game);
    assert.match(said(game, 'p4'), /3 Townsfolk, 2 of the Hollow and 1 Wanderers/);
    mystery.advance(game);
    game.votes = { p0: 'p5', p1: 'p5', p3: 'p5', p4: 'p5' };
    const out = mystery.tallyVotes(game);
    assert.equal(out?.id, 'p5');
    mystery.executePlayer(game, out);
    assert.equal(game.players[2].alive, false);
    assert.equal(game.players[2].diedHow, 'died of a broken heart');
    assert.equal(game.lastDeaths.list.length, 2);
});

test('a finished game clears itself so a new one can be opened', () => {
    const { state, game } = rigged(['hollowlord', 'constable', 'physician', 'villager', 'villager']);
    game.votes = { p1: 'p0', p2: 'p0', p3: 'p0', p4: 'p0' };
    game.phase = 'day';
    mystery.advance(game);
    assert.equal(game.phase, 'over');
    assert.ok(game.closesAt > Date.now());
    assert.ok(mystery.view(state, { username: 'P1' }).game.closesAt);
    mystery.tick(state, { liveSend() {} }, game.closesAt + 1);
    assert.equal(mystery.store(state).game, null);
});
