'use strict';

// A small chess engine that finds the strongest moves in a position. It runs on its own
// thread for about a second, so the site never waits for it.
// Only orbit-tables.js uses it, and only for one account.

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const THINK_MS = 1200;
const BEST = 3;
const INFINITE = 32000;
const MATE = 30000;
const MAX_PLY = 64;

// Pieces are 1-6 for white (pawn, knight, bishop, rook, queen, king) and negative for black.
// Squares are row * 16 + column with row 0 at the top, so "off the board" is just & 0x88.
const LETTERS = 'pnbrqk';
const FILES = 'abcdefgh';
const toSquare = index => (index >> 3) * 16 + (index & 7);
const nameOf = square => FILES[square & 7] + (8 - (square >> 4));
const KNIGHT = [-33, -31, -18, -14, 14, 18, 31, 33];
const KING = [-17, -16, -15, -1, 1, 15, 16, 17];
const BISHOP = [-17, -15, 15, 17];
const ROOK = [-16, -1, 1, 16];
const SLIDES = [null, null, null, BISHOP, ROOK, KING];
const VALUE = [0, 100, 320, 330, 500, 900, 0];
const END_VALUE = [0, 120, 300, 320, 530, 940, 0];
const PHASE = [0, 0, 1, 1, 2, 4, 0];
const EP = 1, CASTLE = 2, DOUBLE = 3;

// How good each square is, seen from white's side with the top row first.
const PLACES = [null,
    [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5, 0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
    [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30, -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
    [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10, -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
    [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
    [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10, -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20],
    [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10, 20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20]
];
const KING_END = [-50, -40, -30, -20, -20, -30, -40, -50, -30, -20, -10, 0, 0, -10, -20, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -30, 0, 0, 0, 0, -30, -30, -50, -30, -30, -30, -30, -30, -30, -50];
const PASSED = [0, 0, 110, 70, 40, 20, 10, 0];

// Score of a piece on a square, for the middle game and the endgame, from white's side.
const MIDDLE = new Int16Array(13 * 128), ENDING = new Int16Array(13 * 128);
for (let kind = 1; kind <= 6; kind++) {
    for (let index = 0; index < 64; index++) {
        const middle = VALUE[kind] + PLACES[kind][index];
        const ending = END_VALUE[kind] + (kind === 6 ? KING_END[index] : PLACES[kind][index] >> (kind === 1 ? 0 : 1));
        const mirror = (7 - (index >> 3)) * 16 + (index & 7);
        MIDDLE[(kind + 6) * 128 + toSquare(index)] = middle;
        ENDING[(kind + 6) * 128 + toSquare(index)] = ending;
        MIDDLE[(6 - kind) * 128 + mirror] = -middle;
        ENDING[(6 - kind) * 128 + mirror] = -ending;
    }
}

// Random numbers that turn a position into a 64-bit fingerprint (two 32-bit halves).
let seed = 0x9e3779b9;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; };
const KEYS_A = Int32Array.from({ length: 13 * 128 }, random), KEYS_B = Int32Array.from({ length: 13 * 128 }, random);
const RIGHTS_A = Int32Array.from({ length: 16 }, random), RIGHTS_B = Int32Array.from({ length: 16 }, random);
const PASS_A = Int32Array.from({ length: 128 }, random), PASS_B = Int32Array.from({ length: 128 }, random);
const TURN_A = random(), TURN_B = random();

function createEngine(tableBits = 19) {
    const board = new Int8Array(128);
    const keeps = new Uint8Array(128).fill(15);
    keeps[116] = 12; keeps[119] = 14; keeps[112] = 13; keeps[4] = 3; keeps[7] = 11; keeps[0] = 7;
    const kings = new Int32Array(3); // kings[side + 1]
    let side = 1, rights = 0, pass = -1, half = 0, middle = 0, ending = 0, phase = 0, keyA = 0, keyB = 0, depthNow = 0;
    const undo = [];
    for (let i = 0; i < 1024; i++) undo.push({ taken: 0, rights: 0, pass: 0, half: 0, middle: 0, ending: 0, phase: 0, keyA: 0, keyB: 0 });
    // Fingerprints of every position so far, including the real game's, to spot repeats.
    let trail = [];

    const size = 1 << tableBits, mask = size - 1;
    const tableA = new Int32Array(size), tableB = new Int32Array(size), tableMove = new Int32Array(size);
    const tableScore = new Int16Array(size), tableDepth = new Int8Array(size), tableKind = new Uint8Array(size);

    function put(square, piece) {
        const at = (piece + 6) * 128 + square;
        board[square] = piece;
        middle += MIDDLE[at]; ending += ENDING[at]; phase += PHASE[piece < 0 ? -piece : piece];
        keyA ^= KEYS_A[at]; keyB ^= KEYS_B[at];
    }
    function lift(square) {
        const piece = board[square], at = (piece + 6) * 128 + square;
        board[square] = 0;
        middle -= MIDDLE[at]; ending -= ENDING[at]; phase -= PHASE[piece < 0 ? -piece : piece];
        keyA ^= KEYS_A[at]; keyB ^= KEYS_B[at];
    }
    function load(position) {
        board.fill(0);
        side = position.white ? 1 : -1;
        rights = [...'KQkq'].reduce((sum, letter, bit) => sum + (position.castle.includes(letter) ? 1 << bit : 0), 0);
        pass = position.ep >= 0 ? toSquare(position.ep) : -1;
        half = position.half || 0;
        middle = ending = phase = keyA = keyB = depthNow = 0;
        for (let index = 0; index < 64; index++) {
            const letter = position.board[index];
            if (letter === '.') continue;
            const kind = LETTERS.indexOf(letter.toLowerCase()) + 1, piece = letter < 'a' ? kind : -kind;
            put(toSquare(index), piece);
            if (kind === 6) kings[(piece > 0 ? 1 : -1) + 1] = toSquare(index);
        }
        keyA ^= RIGHTS_A[rights]; keyB ^= RIGHTS_B[rights];
        if (pass >= 0) { keyA ^= PASS_A[pass]; keyB ^= PASS_B[pass]; }
        if (side < 0) { keyA ^= TURN_A; keyB ^= TURN_B; }
    }
    function attacked(square, by) {
        const pawn = square + by * 16;
        if (!((pawn - 1) & 0x88) && board[pawn - 1] === by) return true;
        if (!((pawn + 1) & 0x88) && board[pawn + 1] === by) return true;
        for (let i = 0; i < 8; i++) { const to = square + KNIGHT[i]; if (!(to & 0x88) && board[to] === 2 * by) return true; }
        for (let i = 0; i < 8; i++) {
            const step = KING[i];
            let to = square + step;
            if (to & 0x88) continue;
            if (board[to] === 6 * by) return true;
            const slider = (step === 1 || step === -1 || step === 16 || step === -16 ? 4 : 3) * by;
            while (!(to & 0x88)) {
                const piece = board[to];
                if (piece) { if (piece === slider || piece === 5 * by) return true; break; }
                to += step;
            }
        }
        return false;
    }
    // A move packs from, to, what a pawn becomes, and a special kind into one number.
    function moves(captures) {
        const list = [];
        const pawnStep = -16 * side, last = side > 0 ? 0 : 7, first = side > 0 ? 6 : 1;
        for (let from = 0; from < 128; from++) {
            if (from & 0x88) { from += 7; continue; }
            const piece = board[from] * side;
            if (piece <= 0) continue;
            if (piece === 1) {
                const next = from + pawnStep, promotes = next >> 4 === last;
                if (!board[next]) {
                    if (promotes) for (let kind = 5; kind >= 2; kind--) list.push(from | next << 7 | kind << 14);
                    else if (!captures) {
                        list.push(from | next << 7);
                        if (from >> 4 === first && !board[next + pawnStep]) list.push(from | next + pawnStep << 7 | DOUBLE << 17);
                    }
                }
                for (let way = -1; way <= 1; way += 2) {
                    const to = next + way;
                    if (to & 0x88) continue;
                    if (board[to] * side < 0) {
                        if (promotes) for (let kind = 5; kind >= 2; kind--) list.push(from | to << 7 | kind << 14);
                        else list.push(from | to << 7);
                    } else if (to === pass) list.push(from | to << 7 | EP << 17);
                }
            } else if (piece === 2 || piece === 6) {
                const steps = piece === 2 ? KNIGHT : KING;
                for (let i = 0; i < 8; i++) {
                    const to = from + steps[i];
                    if (to & 0x88) continue;
                    const there = board[to] * side;
                    if (there < 0 || (there === 0 && !captures)) list.push(from | to << 7);
                }
                if (piece === 6 && !captures) {
                    const home = side > 0 ? 116 : 4, short = side > 0 ? 1 : 4, long = side > 0 ? 2 : 8;
                    if (from !== home || !(rights & (short | long)) || attacked(home, -side)) continue;
                    if (rights & short && !board[home + 1] && !board[home + 2] && board[home + 3] === 4 * side && !attacked(home + 1, -side)) list.push(home | home + 2 << 7 | CASTLE << 17);
                    if (rights & long && !board[home - 1] && !board[home - 2] && !board[home - 3] && board[home - 4] === 4 * side && !attacked(home - 1, -side)) list.push(home | home - 2 << 7 | CASTLE << 17);
                }
            } else {
                const steps = SLIDES[piece];
                for (let i = 0; i < steps.length; i++) {
                    for (let to = from + steps[i]; !(to & 0x88); to += steps[i]) {
                        const there = board[to] * side;
                        if (there > 0) break;
                        if (there < 0 || !captures) list.push(from | to << 7);
                        if (there < 0) break;
                    }
                }
            }
        }
        return list;
    }
    function remember() {
        const slot = undo[depthNow++];
        slot.rights = rights; slot.pass = pass; slot.half = half; slot.middle = middle; slot.ending = ending; slot.phase = phase; slot.keyA = keyA; slot.keyB = keyB;
        trail.push(keyA, keyB);
        return slot;
    }
    // Plays a move. Returns false, with nothing changed, if it leaves your own king in check.
    function make(move) {
        const from = move & 127, to = move >> 7 & 127, becomes = move >> 14 & 7, special = move >> 17;
        const slot = remember(), piece = board[from];
        slot.taken = special === EP ? -side : board[to];
        half++;
        if (slot.taken) { lift(special === EP ? to + 16 * side : to); half = 0; }
        lift(from);
        put(to, becomes ? becomes * side : piece);
        if (piece === side) half = 0;
        else if (piece === 6 * side) kings[side + 1] = to;
        if (special === CASTLE) { const rook = to > from ? to + 1 : to - 2; lift(rook); put(to > from ? to - 1 : to + 1, 4 * side); }
        if (pass >= 0) { keyA ^= PASS_A[pass]; keyB ^= PASS_B[pass]; }
        pass = special === DOUBLE ? from + to >> 1 : -1;
        if (pass >= 0) { keyA ^= PASS_A[pass]; keyB ^= PASS_B[pass]; }
        const left = rights & keeps[from] & keeps[to];
        if (left !== rights) { keyA ^= RIGHTS_A[rights] ^ RIGHTS_A[left]; keyB ^= RIGHTS_B[rights] ^ RIGHTS_B[left]; rights = left; }
        side = -side;
        keyA ^= TURN_A; keyB ^= TURN_B;
        if (attacked(kings[-side + 1], side)) { unmake(move); return false; }
        return true;
    }
    function unmake(move) {
        const from = move & 127, to = move >> 7 & 127, becomes = move >> 14 & 7, special = move >> 17;
        const slot = undo[--depthNow];
        trail.length -= 2;
        side = -side;
        const piece = becomes ? side : board[to];
        board[from] = piece;
        board[to] = 0;
        if (slot.taken) board[special === EP ? to + 16 * side : to] = slot.taken;
        if (piece === 6 * side) kings[side + 1] = from;
        if (special === CASTLE) { board[to > from ? to + 1 : to - 2] = 4 * side; board[to > from ? to - 1 : to + 1] = 0; }
        rights = slot.rights; pass = slot.pass; half = slot.half; middle = slot.middle; ending = slot.ending; phase = slot.phase; keyA = slot.keyA; keyB = slot.keyB;
    }

    const pawnsUp = new Int8Array(10), pawnsDown = new Int8Array(10), pawnCount = new Int8Array(20);
    function evaluate() {
        let extra = 0, bishopsUp = 0, bishopsDown = 0, open = 0;
        // Furthest-back pawn of each side per column, to find passed and doubled pawns.
        pawnsUp.fill(0); pawnsDown.fill(7); pawnCount.fill(0);
        for (let square = 16; square < 112; square++) {
            if (square & 0x88) { square += 7; continue; }
            const piece = board[square];
            if (piece === 1) { const column = (square & 7) + 1; pawnCount[column]++; if (square >> 4 > pawnsUp[column]) pawnsUp[column] = square >> 4; }
            else if (piece === -1) { const column = (square & 7) + 1; pawnCount[column + 10]++; if (square >> 4 < pawnsDown[column]) pawnsDown[column] = square >> 4; }
        }
        for (let square = 0; square < 120; square++) {
            if (square & 0x88) { square += 7; continue; }
            const piece = board[square];
            if (!piece) continue;
            const row = square >> 4, column = (square & 7) + 1;
            if (piece === 1) {
                if (pawnsDown[column - 1] >= row && pawnsDown[column] >= row && pawnsDown[column + 1] >= row) extra += PASSED[row + 1] || 110;
                if (pawnCount[column] > 1) extra -= 9;
                if (!pawnCount[column - 1] && !pawnCount[column + 1]) extra -= 12;
            } else if (piece === -1) {
                if (pawnsUp[column - 1] <= row && pawnsUp[column] <= row && pawnsUp[column + 1] <= row) extra -= PASSED[8 - row] || 110;
                if (pawnCount[column + 10] > 1) extra += 9;
                if (!pawnCount[column + 9] && !pawnCount[column + 11]) extra += 12;
            } else if (piece === 3) bishopsUp++;
            else if (piece === -3) bishopsDown++;
            else if (piece === 4) { if (!pawnCount[column]) extra += pawnCount[column + 10] ? 10 : 20; }
            else if (piece === -4) { if (!pawnCount[column + 10]) extra -= pawnCount[column] ? 10 : 20; }
            if (piece === 3 || piece === 4 || piece === -3 || piece === -4) {
                const steps = piece === 3 || piece === -3 ? BISHOP : ROOK;
                let room = 0;
                for (let i = 0; i < 4; i++) for (let to = square + steps[i]; !(to & 0x88); to += steps[i]) { room++; if (board[to]) break; }
                open += piece > 0 ? room * 3 : -room * 3;
            }
        }
        if (bishopsUp > 1) extra += 35;
        if (bishopsDown > 1) extra -= 35;
        // Pawns in front of a castled king.
        for (let who = -1; who <= 1; who += 2) {
            const king = kings[who + 1], column = king & 7;
            if (phase < 10 || (column > 2 && column < 5) || king >> 4 !== (who > 0 ? 7 : 0)) continue;
            for (let way = -1; way <= 1; way++) { const near = king - 16 * who + way; if (!(near & 0x88) && board[near] === who) extra += 10 * who; }
        }
        const part = phase > 24 ? 24 : phase;
        let score = (middle * part + ending * (24 - part)) / 24 + extra + open;
        // With a won endgame, chase the losing king to the edge and bring yours closer.
        if (phase <= 6 && (score > 300 || score < -300)) {
            const winner = score > 0 ? 1 : -1, lost = kings[1 - winner], won = kings[winner + 1];
            const edge = Math.max(3 - (lost & 7), (lost & 7) - 4) + Math.max(3 - (lost >> 4), (lost >> 4) - 4);
            const apart = Math.max(Math.abs((lost & 7) - (won & 7)), Math.abs((lost >> 4) - (won >> 4)));
            score += winner * (edge * 12 + (7 - apart) * 10);
        }
        return Math.round(score) * side + 8;
    }

    const history = new Int32Array(13 * 128), killers = new Int32Array(MAX_PLY * 2 + 4);
    let nodes = 0, deadline = 0, stop = false, limitNodes = Infinity;
    const orderScores = [];
    function order(list, first, ply) {
        const scores = orderScores[ply] ||= [];
        for (let i = 0; i < list.length; i++) {
            const move = list[i], from = move & 127, to = move >> 7 & 127, taken = board[to], piece = board[from];
            scores[i] = move === first ? 1e9
                : taken || move >> 17 === EP ? 1e7 + VALUE[taken ? Math.abs(taken) : 1] * 16 - VALUE[Math.abs(piece)]
                    : move >> 14 & 7 ? 9e6 + (move >> 14 & 7)
                        : move === killers[ply * 2] ? 8e6 : move === killers[ply * 2 + 1] ? 7e6 : history[(piece + 6) * 128 + to];
        }
        return scores;
    }
    // Picks the best move left, which is quicker than sorting a list we rarely finish.
    function pick(list, scores, start) {
        let best = start;
        for (let i = start + 1; i < list.length; i++) if (scores[i] > scores[best]) best = i;
        const move = list[best];
        if (best !== start) { list[best] = list[start]; list[start] = move; scores[best] = scores[start]; }
        return move;
    }
    function repeated() {
        for (let i = trail.length - 4, back = 0; i >= 0 && back < half; i -= 4, back += 2) if (trail[i] === keyA && trail[i + 1] === keyB) return true;
        return false;
    }
    function outOfTime() {
        if ((++nodes & 1023) === 0 && (Date.now() > deadline || nodes > limitNodes)) stop = true;
        return stop;
    }
    // Plays out captures until the position is calm, so nothing is judged mid-trade.
    function settle(alpha, beta, ply) {
        if (outOfTime() || ply >= MAX_PLY) return stop ? 0 : evaluate();
        const checked = attacked(kings[side + 1], -side);
        let best = -INFINITE;
        if (!checked) {
            best = evaluate();
            if (best >= beta) return best;
            if (best > alpha) alpha = best;
        }
        const list = moves(!checked), scores = order(list, 0, ply);
        const stand = best;
        let any = false;
        for (let i = 0; i < list.length; i++) {
            const move = pick(list, scores, i);
            if (!checked && !(move >> 14 & 7) && stand + VALUE[Math.abs(board[move >> 7 & 127]) || 1] + 180 < alpha) continue;
            if (!make(move)) continue;
            any = true;
            const score = -settle(-beta, -alpha, ply + 1);
            unmake(move);
            if (stop) return 0;
            if (score > best) { best = score; if (score > alpha) alpha = score; if (alpha >= beta) break; }
        }
        return checked && !any ? ply - MATE : best;
    }
    function search(depth, alpha, beta, ply, canPass) {
        if (outOfTime()) return 0;
        if (half >= 100 || repeated()) return 0;
        const checked = attacked(kings[side + 1], -side);
        if (checked) depth++;
        if (depth <= 0 || ply >= MAX_PLY) return settle(alpha, beta, ply);
        const slot = keyA & mask, wide = beta - alpha > 1;
        let first = 0;
        if (tableKind[slot] && tableA[slot] === keyA && tableB[slot] === keyB) {
            first = tableMove[slot];
            if (!wide && tableDepth[slot] >= depth) {
                let score = tableScore[slot];
                if (score > MATE - 200) score -= ply; else if (score < 200 - MATE) score += ply;
                const kind = tableKind[slot];
                if (kind === 1 || (kind === 2 && score >= beta) || (kind === 3 && score <= alpha)) return score;
            }
        }
        const worth = checked ? 0 : evaluate();
        // Far enough ahead that a quiet move won't let them back in.
        if (!wide && !checked && depth <= 3 && worth - 110 * depth >= beta && beta > 200 - MATE) return worth;
        // If skipping a turn is still good enough, a real move will be too.
        if (canPass && !wide && !checked && depth >= 3 && worth >= beta && phase > 2) {
            remember();
            if (pass >= 0) { keyA ^= PASS_A[pass]; keyB ^= PASS_B[pass]; pass = -1; }
            side = -side; keyA ^= TURN_A; keyB ^= TURN_B; half = 0;
            const score = -search(depth - 3 - (depth > 6 ? 1 : 0), -beta, 1 - beta, ply + 1, false);
            const back = undo[--depthNow];
            trail.length -= 2;
            side = -side; pass = back.pass; half = back.half; keyA = back.keyA; keyB = back.keyB;
            if (stop) return 0;
            if (score >= beta) return score > MATE - 200 ? beta : score;
        }
        const list = moves(false), scores = order(list, first, ply), start = alpha;
        let best = -INFINITE, bestMove = 0, played = 0;
        for (let i = 0; i < list.length; i++) {
            const move = pick(list, scores, i);
            const calm = !board[move >> 7 & 127] && !(move >> 14);
            const piece = board[move & 127];
            if (!make(move)) continue;
            played++;
            let score;
            if (played === 1) score = -search(depth - 1, -beta, -alpha, ply + 1, true);
            else {
                // Later moves are usually worse: look at them more briefly first.
                const less = calm && !checked && depth >= 3 && played > 3 ? (played > 10 && depth > 5 ? 2 : 1) : 0;
                score = -search(depth - 1 - less, -alpha - 1, -alpha, ply + 1, true);
                if (less && score > alpha) score = -search(depth - 1, -alpha - 1, -alpha, ply + 1, true);
                if (score > alpha && score < beta) score = -search(depth - 1, -beta, -alpha, ply + 1, true);
            }
            unmake(move);
            if (stop) return 0;
            if (score > best) {
                best = score; bestMove = move;
                if (score > alpha) alpha = score;
                if (alpha >= beta) {
                    if (calm) {
                        if (killers[ply * 2] !== move) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = move; }
                        history[(piece + 6) * 128 + (move >> 7 & 127)] += depth * depth;
                    }
                    break;
                }
            }
        }
        if (!played) return checked ? ply - MATE : 0;
        tableA[slot] = keyA; tableB[slot] = keyB; tableMove[slot] = bestMove; tableDepth[slot] = Math.min(depth, 100);
        tableScore[slot] = best > MATE - 200 ? best + ply : best < 200 - MATE ? best - ply : best;
        tableKind[slot] = best >= beta ? 2 : best > start ? 1 : 3;
        return best;
    }
    const legal = () => moves(false).filter(move => { if (!make(move)) return false; unmake(move); return true; });
    const code = move => nameOf(move & 127) + nameOf(move >> 7 & 127) + (move >> 14 & 7 ? LETTERS[(move >> 14 & 7) - 1] : '');

    // The best few moves, strongest first, with scores from the mover's side in hundredths of a pawn.
    function think(position, { ms = THINK_MS, count = BEST, maxDepth = 40, maxNodes = Infinity } = {}) {
        trail = [];
        for (const key of position.seen || []) {
            const [, squares, turn, castle, ep] = /^(.{64})([wb])([KQkq]*)(-?\d+)$/.exec(key) || [];
            if (!squares) continue;
            load({ board: squares, white: turn === 'w', castle, ep: Number(ep), half: 0 });
            trail.push(keyA, keyB);
        }
        load(position);
        // The current position is the last one seen; it goes back on when a move is made.
        if (trail.length && trail.at(-2) === keyA && trail.at(-1) === keyB) trail.length -= 2;
        nodes = 0; stop = false; deadline = Date.now() + ms; limitNodes = maxNodes;
        history.fill(0); killers.fill(0); tableKind.fill(0);
        let ranked = legal().map(move => ({ move, score: -INFINITE })), reached = 0;
        const wanted = Math.min(count, ranked.length);
        for (let depth = 1; depth <= maxDepth && ranked.length; depth++) {
            const round = ranked.map(item => ({ move: item.move, score: -INFINITE }));
            const top = [];
            for (const item of round) {
                const floor = top.length < wanted ? -INFINITE : top[wanted - 1];
                make(item.move);
                let score = floor === -INFINITE ? floor : -search(depth - 1, -floor - 1, -floor, 1, true);
                if (score > floor || floor === -INFINITE) score = -search(depth - 1, -INFINITE, -floor, 1, true);
                unmake(item.move);
                if (stop) break;
                item.score = score;
                if (score > floor) { top.push(score); top.sort((a, b) => b - a); top.length = Math.min(top.length, wanted); }
            }
            if (stop) break;
            ranked = round.sort((a, b) => b.score - a.score);
            reached = depth;
            // A forced mate this short won't get any shorter by looking further.
            if (depth >= 5 && ranked[0].score > MATE - 200 && MATE - ranked[0].score <= depth) break;
            if (depth >= 5 && ranked.length === 1) break;
        }
        return {
            depth: reached,
            moves: ranked.slice(0, wanted).map(({ move, score }) => ({
                move: code(move),
                score: Math.abs(score) > MATE - 200 ? null : score,
                mate: score > MATE - 200 ? Math.ceil((MATE - score) / 2) : score < 200 - MATE ? -Math.ceil((MATE + score) / 2) : null
            }))
        };
    }
    // Counts every line of play to a depth. Used to check the rules against known numbers.
    function count(position, depth) {
        load(position);
        const walk = left => {
            let total = 0;
            for (const move of moves(false)) { if (!make(move)) continue; total += left > 1 ? walk(left - 1) : 1; unmake(move); }
            return total;
        };
        const total = walk(depth), before = [keyA, keyB, middle, ending, phase].join();
        load(position);
        if (before !== [keyA, keyB, middle, ending, phase].join()) throw new Error('A move was not undone cleanly.');
        return total;
    }
    return { think, count };
}

// Runs the engine on its own thread and gives up if it ever takes far too long.
function bestMoves(position, ms = THINK_MS) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { chessPosition: position, ms }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('Thinking took too long.')); }, ms + 4000);
        worker.once('message', result => { clearTimeout(timer); resolve(result); });
        worker.once('error', error => { clearTimeout(timer); reject(error); });
        worker.once('exit', () => { clearTimeout(timer); reject(new Error('The engine stopped early.')); });
    });
}

if (!isMainThread && workerData?.chessPosition) parentPort.postMessage(createEngine().think(workerData.chessPosition, { ms: workerData.ms }));

module.exports = { bestMoves, createEngine };
