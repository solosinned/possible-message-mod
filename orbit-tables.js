'use strict';

// Board games: chess and four in a row. Play another member (with eddies on it if you
// both want), or practice against Orbit. Games are turn based and saved, so nobody has to
// stay online. Shared state lives in extras.plus.tables; win counts live on the account.

const crypto = require('node:crypto');
const features = require('./features.js');
const cyber = require('./orbit-cyber.js');
const plus = require('./orbit-plus.js');
const hints = require('./orbit-hints.js');

const HOUR_MS = 3600000;
const INVITE_MS = 24 * HOUR_MS;
const TURN_MS = 48 * HOUR_MS;
const KEEP_MS = 72 * HOUR_MS;
const MAX_OPEN = 8;
const MAX_GAMES = 400;
const MAX_STAKE = 5000;
const WIN_XP = 25;
const WIN_XP_PER_DAY = 4;
const MIN_REWARD_MOVES = 8;
const CPU = '*orbit';
const NAMES = { chess: 'chess', four: 'four in a row' };
// The one account that can see the best moves. Nobody else can register or rename to it.
const HINTS_FOR = 'solosinned';

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}
function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function userId(account) {
    return account.username.toLowerCase();
}

// ============================================================================
// Chess. The board is 64 characters, a8 first; upper case is white, '.' is empty.
// ============================================================================
const START = 'rnbqkbnrpppppppp................................PPPPPPPPRNBQKBNR';
const KNIGHT = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ALL_DIRS = [...STRAIGHT, ...DIAGONAL];
const FILES = 'abcdefgh';

const squareName = index => FILES[index % 8] + (8 - Math.floor(index / 8));
const squareIndex = name => (8 - Number(name[1])) * 8 + FILES.indexOf(name[0]);
const isWhite = piece => piece !== '.' && piece < 'a';

function newChess() {
    return { board: START, white: true, castle: 'KQkq', ep: -1, half: 0, seen: [] };
}
// Compact position key: same pieces, same side to move, same castling and en passant rights.
function chessKey(position) {
    return `${position.board}${position.white ? 'w' : 'b'}${position.castle}${position.ep}`;
}
function attacked(board, square, byWhite) {
    const row = square >> 3, column = square & 7;
    const at = (r, c) => r < 0 || c < 0 || r > 7 || c > 7 ? '' : board[r * 8 + c];
    const own = letter => byWhite ? letter.toUpperCase() : letter;
    const pawnRow = byWhite ? row + 1 : row - 1;
    if (at(pawnRow, column - 1) === own('p') || at(pawnRow, column + 1) === own('p')) return true;
    if (KNIGHT.some(([r, c]) => at(row + r, column + c) === own('n'))) return true;
    if (ALL_DIRS.some(([r, c]) => at(row + r, column + c) === own('k'))) return true;
    for (const [dirs, slider] of [[STRAIGHT, own('r')], [DIAGONAL, own('b')]]) {
        for (const [r, c] of dirs) {
            for (let step = 1; step < 8; step++) {
                const piece = at(row + r * step, column + c * step);
                if (piece === '') break;
                if (piece === '.') continue;
                if (piece === slider || piece === own('q')) return true;
                break;
            }
        }
    }
    return false;
}
function inCheck(board, white) {
    return attacked(board, board.indexOf(white ? 'K' : 'k'), !white);
}
// A move is { from, to, promo, ep, castle, double }.
function applyChess(position, move) {
    const board = [...position.board];
    const piece = board[move.from];
    const capture = board[move.to] !== '.' || move.ep;
    board[move.to] = move.promo ? (position.white ? move.promo.toUpperCase() : move.promo) : piece;
    board[move.from] = '.';
    if (move.ep) board[move.to + (position.white ? 8 : -8)] = '.';
    if (move.castle) {
        const rookFrom = move.to > move.from ? move.to + 1 : move.to - 2;
        const rookTo = move.to > move.from ? move.to - 1 : move.to + 1;
        board[rookTo] = board[rookFrom];
        board[rookFrom] = '.';
    }
    let castle = position.castle;
    for (const [square, rights] of [[60, 'KQ'], [4, 'kq'], [63, 'K'], [56, 'Q'], [7, 'k'], [0, 'q']]) {
        if (move.from === square || move.to === square) castle = [...castle].filter(right => !rights.includes(right)).join('');
    }
    const pawn = piece === 'p' || piece === 'P';
    return {
        board: board.join(''),
        white: !position.white,
        castle,
        ep: move.double ? (move.from + move.to) / 2 : -1,
        half: pawn || capture ? 0 : position.half + 1,
        seen: position.seen
    };
}
function chessMoves(position, capturesOnly = false) {
    const { board, white } = position;
    const found = [];
    const add = move => {
        if (capturesOnly && board[move.to] === '.' && !move.ep && !move.promo) return;
        // Never leave your own king in check.
        if (!inCheck(applyChess(position, move).board, white)) found.push(move);
    };
    for (let from = 0; from < 64; from++) {
        const piece = board[from];
        if (piece === '.' || isWhite(piece) !== white) continue;
        const row = from >> 3, column = from & 7, kind = piece.toLowerCase();
        const target = (r, c) => {
            if (r < 0 || c < 0 || r > 7 || c > 7) return false;
            const there = board[r * 8 + c];
            if (there !== '.' && isWhite(there) === white) return false;
            add({ from, to: r * 8 + c });
            return there === '.';
        };
        if (kind === 'n') KNIGHT.forEach(([r, c]) => target(row + r, column + c));
        else if (kind === 'k') {
            ALL_DIRS.forEach(([r, c]) => target(row + r, column + c));
            const home = white ? 60 : 4;
            if (from !== home || attacked(board, home, !white)) continue;
            const rook = white ? 'R' : 'r';
            if (position.castle.includes(white ? 'K' : 'k') && board[home + 1] === '.' && board[home + 2] === '.' && board[home + 3] === rook
                && !attacked(board, home + 1, !white)) add({ from, to: home + 2, castle: true });
            if (position.castle.includes(white ? 'Q' : 'q') && board[home - 1] === '.' && board[home - 2] === '.' && board[home - 3] === '.' && board[home - 4] === rook
                && !attacked(board, home - 1, !white)) add({ from, to: home - 2, castle: true });
        } else if (kind === 'p') {
            const ahead = white ? -1 : 1, last = white ? 0 : 7, first = white ? 6 : 1;
            const push = move => (move.to >> 3) === last ? ['q', 'r', 'b', 'n'].forEach(promo => add({ ...move, promo })) : add(move);
            const next = from + ahead * 8;
            if (board[next] === '.') {
                push({ from, to: next });
                if (row === first && board[next + ahead * 8] === '.') add({ from, to: next + ahead * 8, double: true });
            }
            for (const side of [-1, 1]) {
                if (column + side < 0 || column + side > 7) continue;
                const to = next + side;
                if (board[to] !== '.' && isWhite(board[to]) !== white) push({ from, to });
                else if (to === position.ep) add({ from, to, ep: true });
            }
        } else {
            for (const [r, c] of kind === 'r' ? STRAIGHT : kind === 'b' ? DIAGONAL : ALL_DIRS) {
                for (let step = 1; step < 8 && target(row + r * step, column + c * step); step++);
            }
        }
    }
    return found;
}
const moveCode = move => squareName(move.from) + squareName(move.to) + (move.promo || '');

// Standard short notation: Nf3, exd5, O-O, e8=Q+, Raxd1#
function moveText(position, move, legal, after) {
    const piece = position.board[move.from].toLowerCase();
    const capture = position.board[move.to] !== '.' || move.ep;
    let text;
    if (move.castle) text = move.to > move.from ? 'O-O' : 'O-O-O';
    else if (piece === 'p') text = (capture ? `${FILES[move.from % 8]}x` : '') + squareName(move.to) + (move.promo ? `=${move.promo.toUpperCase()}` : '');
    else {
        const rivals = legal.filter(other => other.to === move.to && other.from !== move.from && position.board[other.from] === position.board[move.from]);
        let from = '';
        if (rivals.length) {
            if (!rivals.some(other => other.from % 8 === move.from % 8)) from = FILES[move.from % 8];
            else if (!rivals.some(other => other.from >> 3 === move.from >> 3)) from = String(8 - (move.from >> 3));
            else from = squareName(move.from);
        }
        text = piece.toUpperCase() + from + (capture ? 'x' : '') + squareName(move.to);
    }
    if (!inCheck(after.board, after.white)) return text;
    return text + (chessMoves(after).length ? '+' : '#');
}
// Neither side has enough left to ever force checkmate.
function tooFewPieces(board) {
    const left = [...board].map((piece, index) => ({ kind: piece.toLowerCase(), index })).filter(item => item.kind !== '.' && item.kind !== 'k');
    if (left.length === 0) return true;
    if (left.length === 1) return left[0].kind === 'n' || left[0].kind === 'b';
    return left.every(item => item.kind === 'b' && ((item.index >> 3) + item.index) % 2 === ((left[0].index >> 3) + left[0].index) % 2);
}
function chessEnd(position) {
    if (!chessMoves(position).length) return inCheck(position.board, position.white) ? { winner: position.white ? 1 : 0, reason: 'checkmate' } : { winner: null, reason: 'stalemate' };
    if (tooFewPieces(position.board)) return { winner: null, reason: 'not enough pieces left' };
    if (position.half >= 100) return { winner: null, reason: 'fifty moves without progress' };
    if (position.seen.filter(key => key === chessKey(position)).length >= 3) return { winner: null, reason: 'the same position three times' };
    return null;
}

const WORTH = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0, '.': 0 };
function chessScore(board, white) {
    let score = 0;
    for (let i = 0; i < 64; i++) {
        const piece = board[i];
        if (piece === '.') continue;
        const kind = piece.toLowerCase(), row = i >> 3, column = i & 7;
        const center = 3.5 - Math.max(Math.abs(row - 3.5), Math.abs(column - 3.5));
        const advance = kind === 'p' ? (isWhite(piece) ? 6 - row : row - 1) * 6 : 0;
        const value = WORTH[kind] + (kind === 'n' || kind === 'b' ? center * 9 : kind === 'p' ? center * 5 + advance : 0);
        score += isWhite(piece) === white ? value : -value;
    }
    return score;
}
function quiet(position, alpha, beta, depth) {
    const stand = chessScore(position.board, position.white);
    if (stand >= beta || depth === 0) return stand;
    alpha = Math.max(alpha, stand);
    const captures = chessMoves(position, true).sort((a, b) => WORTH[position.board[b.to].toLowerCase()] - WORTH[position.board[a.to].toLowerCase()]);
    for (const move of captures) {
        const score = -quiet(applyChess(position, move), -beta, -alpha, depth - 1);
        if (score >= beta) return score;
        alpha = Math.max(alpha, score);
    }
    return alpha;
}
// Looks at every reply, then settles captures. Quick enough to answer inside the request.
function chessCpu(position) {
    let best = null, bestScore = -Infinity;
    const moves = chessMoves(position).sort((a, b) => WORTH[position.board[b.to].toLowerCase()] - WORTH[position.board[a.to].toLowerCase()]);
    for (const move of moves) {
        const next = applyChess(position, move);
        const replies = chessMoves(next);
        let score;
        if (!replies.length) score = inCheck(next.board, next.white) ? 100000 : 0;
        else {
            score = Infinity;
            for (const reply of replies) {
                score = Math.min(score, quiet(applyChess(next, reply), -Infinity, Infinity, 2));
                if (score < bestScore - 12) break;
            }
        }
        score += Math.random() * 12;
        if (score > bestScore) { bestScore = score; best = move; }
    }
    return best;
}

// ============================================================================
// Four in a row: 7 columns, 6 rows, '.', '0' or '1', top row first
// ============================================================================
const COLS = 7;
const ROWS = 6;
const LINES = (() => {
    const lines = [];
    for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) {
        for (const [r, c] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
            const endRow = row + r * 3, endCol = col + c * 3;
            if (endRow < ROWS && endCol < COLS && endCol >= 0) lines.push([0, 1, 2, 3].map(step => (row + r * step) * COLS + col + c * step));
        }
    }
    return lines;
})();
const newFour = () => ({ board: '.'.repeat(COLS * ROWS) });

function dropFour(board, col, side) {
    for (let row = ROWS - 1; row >= 0; row--) {
        const index = row * COLS + col;
        if (board[index] === '.') return { index, board: board.slice(0, index) + side + board.slice(index + 1) };
    }
    return null;
}
function fourLine(board) {
    return LINES.find(line => board[line[0]] !== '.' && line.every(index => board[index] === board[line[0]])) || null;
}
function fourScore(board, side) {
    let score = 0;
    for (const line of LINES) {
        let mine = 0, theirs = 0;
        for (const index of line) if (board[index] !== '.') { if (board[index] === String(side)) mine++; else theirs++; }
        if (mine && theirs) continue;
        score += [0, 1, 6, 30, 0][mine] - [0, 1, 6, 30, 0][theirs];
    }
    return score;
}
const FOUR_ORDER = [3, 2, 4, 1, 5, 0, 6];
function fourSearch(board, side, depth, alpha, beta) {
    if (fourLine(board)) return -10000 - depth;
    if (!board.includes('.')) return 0;
    if (!depth) return fourScore(board, side);
    for (const col of FOUR_ORDER) {
        const next = dropFour(board, col, side);
        if (!next) continue;
        const score = -fourSearch(next.board, 1 - side, depth - 1, -beta, -alpha);
        if (score > alpha) alpha = score;
        if (alpha >= beta) break;
    }
    return alpha;
}
function fourCpu(board, side) {
    let best = null, bestScore = -Infinity;
    for (const col of FOUR_ORDER) {
        const next = dropFour(board, col, side);
        if (!next) continue;
        const score = -fourSearch(next.board, 1 - side, 4, -Infinity, Infinity) + Math.random();
        if (score > bestScore) { bestScore = score; best = col; }
    }
    return best;
}

// The three best columns, with how soon each wins or loses.
const FOUR_LOOK = 6;
function fourHints(board, side) {
    const moves = [];
    for (const col of FOUR_ORDER) {
        const next = dropFour(board, col, side);
        if (!next) continue;
        const score = -fourSearch(next.board, 1 - side, FOUR_LOOK, -Infinity, Infinity);
        const left = Math.abs(score) - 10000;
        const mate = left < 0 ? null : score > 0 ? (FOUR_LOOK - left) / 2 + 1 : -((FOUR_LOOK - 1 - left) / 2 + 1);
        moves.push({ move: col, text: `Column ${col + 1}`, score, mate });
    }
    return moves.sort((a, b) => b.score - a.score).slice(0, 3);
}

// ============================================================================
// Games
// ============================================================================
function tablesStore(state) {
    const extras = state.extras.plus;
    if (!plainObject(extras.tables)) extras.tables = {};
    if (!Array.isArray(extras.tables.games)) extras.tables.games = [];
    return extras.tables;
}
function statsOf(account) {
    if (!plainObject(account.tables)) account.tables = {};
    for (const kind of Object.keys(NAMES)) {
        if (!plainObject(account.tables[kind])) account.tables[kind] = { w: 0, l: 0, d: 0 };
    }
    return account.tables;
}
const nameOf = (state, uid) => uid === CPU ? 'Orbit' : state.accounts.get(uid)?.username || uid;

// Plays one move for whoever's turn it is. Returns false if it isn't legal.
function playMove(game, code) {
    if (game.kind === 'four') {
        const col = Number(code);
        if (!Number.isInteger(col) || col < 0 || col >= COLS) return false;
        const next = dropFour(game.position.board, col, game.turn);
        if (!next) return false;
        game.position.board = next.board;
        game.last = [next.index];
        game.moves.push(String(col + 1));
        const line = fourLine(next.board);
        if (line) { game.line = line; finish(game, game.turn, 'four in a row'); }
        else if (!next.board.includes('.')) finish(game, null, 'the board is full');
    } else {
        const legal = chessMoves(game.position);
        const move = legal.find(item => moveCode(item) === String(code));
        if (!move) return false;
        const after = applyChess(game.position, move);
        game.moves.push(moveText(game.position, move, legal, after));
        // Earlier positions can't come back once a pawn moves or something is taken.
        after.seen = [...(after.half === 0 ? [] : game.position.seen), chessKey(after)];
        game.position = after;
        game.last = [move.from, move.to];
        const end = chessEnd(after);
        if (end) finish(game, end.winner, end.reason);
    }
    game.turn = 1 - game.turn;
    game.offer = null;
    game.movedAt = Date.now();
    return true;
}
function finish(game, winner, reason) {
    game.status = 'over';
    game.winner = winner;
    game.reason = reason;
    game.endedAt = Date.now();
}
// Pays out stakes, counts the result and says who changed. Safe to call once per finished game.
function settle(state, d, game) {
    if (game.settled) return [];
    game.settled = true;
    state.extrasDirty = true;
    const people = game.players.map(uid => state.accounts.get(uid));
    if (game.players.includes(CPU)) return [];
    if (game.stake && game.paid) {
        if (game.winner === null) people.forEach(account => account && cyber.grantEddies(account, game.stake));
        else if (people[game.winner]) cyber.grantEddies(people[game.winner], game.stake * 2);
    }
    if (game.reason !== 'called off') {
        people.forEach((account, side) => {
            if (!account) return;
            statsOf(account)[game.kind][game.winner === null ? 'd' : game.winner === side ? 'w' : 'l'] += 1;
        });
    }
    const winner = game.winner === null ? null : people[game.winner];
    if (winner && game.moves.length >= MIN_REWARD_MOVES) {
        const stats = statsOf(winner);
        const day = new Date().toISOString().slice(0, 10);
        if (stats.day !== day) { stats.day = day; stats.paid = 0; }
        if (stats.paid < WIN_XP_PER_DAY) {
            stats.paid += 1;
            game.xp = WIN_XP;
            if (!d.hasUnlimitedXp?.(winner)) features.addXp(winner, WIN_XP);
        }
    }
    return game.players;
}
function gameView(state, game, uid) {
    const side = game.players.indexOf(uid);
    const yours = game.status === 'on' && side === game.turn;
    const view = {
        id: game.id,
        kind: game.kind,
        players: game.players.map(player => nameOf(state, player)),
        cpu: game.players.includes(CPU),
        side,
        status: game.status,
        stake: game.stake,
        turn: game.turn,
        yours,
        board: game.position.board,
        last: game.last || [],
        line: game.line || [],
        moves: game.moves,
        winner: game.winner ?? null,
        reason: game.reason || '',
        xp: game.winner === side ? game.xp || 0 : 0,
        offer: game.offer === null || game.offer === undefined ? null : game.offer === side ? 'mine' : 'theirs',
        movedAt: game.movedAt,
        deadline: game.status === 'invite' ? game.createdAt + INVITE_MS : game.status === 'on' && !game.players.includes(CPU) ? game.movedAt + TURN_MS : null,
        invitedBy: game.status === 'invite' ? nameOf(state, game.from) : null
    };
    if (game.kind === 'chess' && game.status === 'on') {
        view.check = inCheck(game.position.board, game.position.white);
        if (yours) view.legal = chessMoves(game.position).map(moveCode);
    }
    if (game.status === 'on' && side >= 0 && uid === HINTS_FOR) view.hints = true;
    return view;
}
function tell(state, game, extra = {}) {
    plus.liveSend(state, game.players.filter(uid => uid !== CPU), 'tables', { id: game.id, status: game.status, ...extra });
}
function pushTurn(state, game, body) {
    const target = state.accounts.get(game.players[game.turn]);
    if (target) plus.pushToAccount(state, target, { title: `Your turn in ${NAMES[game.kind]}`, body, tag: `table-${game.id}`, url: '/' });
}
// An invite the other person must not find out about (they blocked the sender).
const hiddenInvite = (game, uid) => Boolean(game.quiet) && game.from !== uid;
function openGames(state, uid) {
    return tablesStore(state).games.filter(game => game.status !== 'over' && game.players.includes(uid) && !hiddenInvite(game, uid));
}

async function save(state, d, uids) {
    state.extrasDirty = true;
    const known = uids.filter(uid => state.accounts.has(uid));
    if (known.length) await d.saveAccountsNow(known);
}

async function tablesRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'GET') return false;
    const uid = userId(account);
    const games = tablesStore(state).games;
    const mine = games.filter(game => game.players.includes(uid) && !hiddenInvite(game, uid) && !(game.status === 'over' && game.hiddenBy?.includes(uid)));
    const board = kind => [...state.accounts.values()]
        .filter(person => !person.banned && plainObject(person.tables) && person.tables[kind]?.w > 0)
        .map(person => ({ username: person.username, w: person.tables[kind].w, l: person.tables[kind].l, d: person.tables[kind].d }))
        .sort((a, b) => b.w - a.w || a.l - b.l).slice(0, 5);
    d.sendJson(response, 200, {
        games: mine.map(game => gameView(state, game, uid)).sort((a, b) => (a.status === 'over') - (b.status === 'over') || b.yours - a.yours || b.movedAt - a.movedAt),
        watch: games.filter(game => game.status === 'on' && !game.players.includes(uid) && !game.players.includes(CPU))
            .sort((a, b) => b.movedAt - a.movedAt).slice(0, 8)
            .map(game => ({ id: game.id, kind: game.kind, players: game.players.map(player => nameOf(state, player)), moves: game.moves.length, stake: game.stake })),
        stats: statsOf(account),
        best: { chess: board('chess'), four: board('four') },
        eddies: cyber.eddies(account),
        maxStake: MAX_STAKE
    });
}

function newGame(kind, players, from, stake) {
    const now = Date.now();
    return {
        id: crypto.randomBytes(6).toString('hex'), kind, players, from, stake,
        status: 'invite', turn: 0, position: kind === 'chess' ? newChess() : newFour(),
        moves: [], last: [], createdAt: now, movedAt: now
    };
}
function trimGames(store) {
    if (store.games.length <= MAX_GAMES) return;
    // Only finished games are ever dropped, oldest first.
    const finished = store.games.filter(game => game.status === 'over').sort((a, b) => a.endedAt - b.endedAt).slice(0, store.games.length - MAX_GAMES);
    store.games = store.games.filter(game => !finished.includes(game));
}

async function challengeRoute(ctx) {
    const { request, response, state, account, deps: d } = ctx;
    if (request.method !== 'POST') return false;
    const body = await d.readJson(request);
    const uid = userId(account);
    const kind = Object.hasOwn(NAMES, body.game) ? body.game : null;
    if (!kind) throw httpError(400, 'Pick chess or four in a row.');
    if (openGames(state, uid).length >= MAX_OPEN) throw httpError(409, `You already have ${MAX_OPEN} games going. Finish one first.`);
    const store = tablesStore(state);
    const first = body.first === 'them' ? false : body.first === 'me' ? true : Math.random() < 0.5;
    if (body.cpu === true) {
        if (openGames(state, uid).some(game => game.players.includes(CPU) && game.kind === kind)) throw httpError(409, `You already have a practice game of ${NAMES[kind]}.`);
        const game = newGame(kind, first ? [uid, CPU] : [CPU, uid], uid, 0);
        game.status = 'on';
        if (!first) cpuMove(game);
        store.games.push(game);
        trimGames(store);
        await save(state, d, [uid]);
        d.sendJson(response, 201, { game: gameView(state, game, uid) });
        return;
    }
    const blocked = d.postBlockReason(state, account, 'general');
    if (blocked) throw httpError(403, blocked);
    const rivalId = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    const rival = state.accounts.get(rivalId);
    if (!rival || rival.banned || rival.isBot) throw httpError(404, 'That member wasn’t found.');
    if (rivalId === uid) throw httpError(400, 'Pick someone else, or practice against Orbit.');
    const stake = Math.floor(Number(body.stake) || 0);
    if (stake < 0 || stake > MAX_STAKE) throw httpError(400, `Stakes go up to €$${MAX_STAKE.toLocaleString('en-US')}.`);
    if (cyber.eddies(account) < stake) throw httpError(400, 'You don’t have that many eddies.');
    if (openGames(state, uid).some(game => game.players.includes(rivalId) && game.kind === kind)) throw httpError(409, `You already have a game of ${NAMES[kind]} with ${rival.username}.`);
    if (openGames(state, rivalId).length >= MAX_OPEN) throw httpError(409, `${rival.username} has too many games going right now.`);
    const game = newGame(kind, first ? [uid, rivalId] : [rivalId, uid], uid, stake);
    const unseen = rival.blockedUsers?.includes(uid) || d.accountIsGhosted?.(account);
    store.games.push(game);
    trimGames(store);
    await save(state, d, []);
    // Someone who blocked you never hears about it; the invite just runs out.
    if (unseen) game.quiet = true;
    else {
        plus.liveSend(state, [rivalId], 'tables', { id: game.id, status: 'invite', from: account.username, kind, stake });
        plus.pushToAccount(state, rival, { title: `${account.username} challenged you`, body: `${kind === 'chess' ? 'Chess' : 'Four in a row'}${stake ? ` for €$${stake}` : ''}`, tag: `table-${game.id}`, url: '/' });
    }
    d.sendJson(response, 201, { game: gameView(state, game, uid) });
}

function cpuMove(game) {
    if (game.status !== 'on' || game.players[game.turn] !== CPU) return;
    const move = game.kind === 'chess' ? chessCpu(game.position) : fourCpu(game.position.board, game.turn);
    if (move !== null) playMove(game, game.kind === 'chess' ? moveCode(move) : move);
}

// Works out the best moves once per position, however often they're asked for.
const thinking = new WeakMap();
function hintFor(game) {
    const known = thinking.get(game);
    if (known?.ply === game.moves.length) return known.answer;
    const { position } = game;
    const answer = game.kind === 'four' ? Promise.resolve(fourHints(position.board, game.turn)) : hints.bestMoves(position).then(result => {
        const legal = chessMoves(position);
        return result.moves.map(item => {
            const move = legal.find(option => moveCode(option) === item.move);
            return { ...item, text: moveText(position, move, legal, applyChess(position, move)) };
        });
    });
    thinking.set(game, { ply: game.moves.length, answer });
    answer.catch(() => thinking.delete(game));
    return answer;
}
async function hintRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    // For everyone else this address doesn't exist.
    if (request.method !== 'GET' || uid !== HINTS_FOR) throw httpError(404, 'Not found.');
    const game = tablesStore(state).games.find(item => item.id === match[1]);
    if (!game || !game.players.includes(uid)) throw httpError(404, 'That game is gone.');
    if (game.status !== 'on' || game.players[game.turn] !== uid) throw httpError(409, 'It’s not your turn.');
    const ply = game.moves.length;
    d.sendJson(response, 200, { ply, moves: await hintFor(game) });
}

async function gameRoute(ctx, match) {
    const { request, response, state, account, deps: d } = ctx;
    const uid = userId(account);
    const game = tablesStore(state).games.find(item => item.id === match[1]);
    const side = game ? game.players.indexOf(uid) : -1;
    if (!game || (side < 0 && (game.status === 'invite' || game.players.includes(CPU))) || hiddenInvite(game, uid)) throw httpError(404, 'That game is gone.');
    const action = match[2];
    if (request.method === 'GET' && !action) {
        d.sendJson(response, 200, { game: gameView(state, game, uid) });
        return;
    }
    if (request.method !== 'POST' || !action) return false;
    if (side < 0) throw httpError(403, 'You’re watching this one.');
    const body = await d.readJson(request);
    const rivalId = game.players[1 - side];
    let touched = [];
    if (action === 'accept') {
        if (game.status !== 'invite') throw httpError(409, 'This game already started.');
        if (game.from === uid) throw httpError(400, 'Waiting for them to accept.');
        const host = state.accounts.get(game.from);
        if (game.stake) {
            if (cyber.eddies(account) < game.stake) throw httpError(400, `You need €$${game.stake.toLocaleString('en-US')} to play this one.`);
            if (!host || cyber.eddies(host) < game.stake) throw httpError(409, `${nameOf(state, game.from)} can’t cover the stake anymore.`);
            cyber.chargeEddies(account, game.stake);
            cyber.chargeEddies(host, game.stake);
            game.paid = true;
            touched = game.players;
        }
        game.status = 'on';
        game.movedAt = Date.now();
        await save(state, d, touched);
        tell(state, game, { started: true, by: account.username });
    } else if (action === 'decline') {
        if (game.status !== 'invite') throw httpError(409, 'This game already started.');
        const store = tablesStore(state);
        store.games = store.games.filter(item => item !== game);
        await save(state, d, []);
        tell(state, game, { gone: true, by: account.username });
        d.sendJson(response, 200, { gone: true });
        return;
    } else if (action === 'hide') {
        if (game.status !== 'over') throw httpError(409, 'Finish the game first.');
        game.hiddenBy = [...new Set([...(game.hiddenBy || []), uid])];
        await save(state, d, []);
        d.sendJson(response, 200, { hidden: true });
        return;
    } else {
        if (game.status !== 'on') throw httpError(409, game.status === 'over' ? 'This game is over.' : 'They haven’t accepted yet.');
        if (action === 'move') {
            if (game.turn !== side) throw httpError(409, 'It’s not your turn.');
            if (!playMove(game, body.move)) throw httpError(400, 'That move isn’t allowed.');
            cpuMove(game);
        } else if (action === 'resign') {
            // Nobody loses a game that hasn't really started.
            if (game.moves.length < 2) finish(game, null, 'called off');
            else finish(game, 1 - side, 'resignation');
        } else if (action === 'draw') {
            if (rivalId === CPU) throw httpError(400, 'Orbit doesn’t take draws. Resign or play on.');
            if (game.offer === 1 - side) finish(game, null, 'agreement');
            else game.offer = side;
        }
        if (game.status === 'over') touched = settle(state, d, game);
        await save(state, d, touched);
        tell(state, game, { by: account.username, move: action === 'move' ? game.moves.at(-1) : undefined, offer: action === 'draw' && game.status === 'on' });
        if (game.status === 'on' && action === 'move' && rivalId !== CPU) pushTurn(state, game, `${account.username} played ${game.kind === 'chess' ? game.moves.at(-1) : `column ${game.moves.at(-1)}`}.`);
    }
    d.sendJson(response, 200, { game: gameView(state, game, uid), eddies: cyber.eddies(account) });
}

function summary(state, uid) {
    const open = openGames(state, uid);
    return {
        turns: open.filter(game => game.status === 'on' && game.players[game.turn] === uid && !game.players.includes(CPU)).length,
        invites: open.filter(game => game.status === 'invite' && game.from !== uid).length
    };
}

async function tick(state, d, now = Date.now()) {
    const store = tablesStore(state);
    if (!store.games.length) return;
    const touched = new Set();
    const before = store.games.length;
    store.games = store.games.filter(game => !(game.status === 'invite' && now - game.createdAt > INVITE_MS)
        && !(game.status === 'over' && now - game.endedAt > KEEP_MS)
        && !(game.players.includes(CPU) && now - game.movedAt > 7 * 24 * HOUR_MS));
    if (store.games.length !== before) state.extrasDirty = true;
    for (const game of store.games) {
        if (game.status !== 'on' || game.players.includes(CPU) || now - game.movedAt <= TURN_MS) continue;
        if (game.moves.length < 2) finish(game, null, 'called off');
        else finish(game, 1 - game.turn, 'time ran out');
        settle(state, d, game).forEach(uid => touched.add(uid));
        tell(state, game, { timeout: true });
    }
    if (touched.size) await save(state, d, [...touched]);
}

const ROUTES = [
    [/^\/api\/play\/tables$/, tablesRoute],
    [/^\/api\/play\/tables\/challenge$/, challengeRoute],
    [/^\/api\/play\/tables\/([a-f0-9]{12})\/hint$/, hintRoute],
    [/^\/api\/play\/tables\/([a-f0-9]{12})(?:\/(accept|decline|move|resign|draw|hide))?$/, gameRoute]
];

module.exports = {
    ROUTES, tick, summary, tablesStore, newChess, chessMoves, applyChess, chessEnd, chessCpu, moveCode, moveText,
    squareIndex, chessKey, newFour, dropFour, fourLine, fourCpu, fourHints, playMove, INVITE_MS, TURN_MS, MAX_STAKE, WIN_XP
};
