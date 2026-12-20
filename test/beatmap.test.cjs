const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { analyzeBeats } = require('../public/beat-worker.js');
const { createChatState, createChatServer } = require('../bot.js');

const RATE = 11025;

// A small made-up song: a kick on every beat, a snare on 2 and 4, hi-hats in between, a bass line and
// some noise. Returns the samples and the true beat times.
function song({ bpm, seconds = 30, offset = 0.2, hats = 2, seed = 7 }) {
    let random = seed;
    const noise = () => ((random = (random * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    const samples = new Float32Array(Math.round(seconds * RATE));
    const add = (at, length, voice) => {
        const start = Math.round(at * RATE);
        for (let i = 0; i < length * RATE && start + i < samples.length; i++) samples[start + i] += voice(i / RATE);
    };
    const beat = 60 / bpm, truth = [];
    for (let n = 0, at = offset; at < seconds - 0.5; n++, at += beat) {
        truth.push(at);
        add(at, 0.25, t => 0.9 * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-t * 30)) * t) * Math.exp(-t * 14));
        if (n % 2 === 1) add(at, 0.18, t => 0.5 * noise() * Math.exp(-t * 22));
        for (let h = 1; h < hats; h++) add(at + (beat * h) / hats, 0.05, t => 0.12 * noise() * Math.exp(-t * 90));
        add(at, beat * 0.9, t => 0.15 * Math.sin(2 * Math.PI * (n % 4 < 2 ? 82 : 98) * t));
    }
    for (let i = 0; i < samples.length; i++) samples[i] += 0.01 * noise();
    return { samples, truth };
}

// How many true beats have a found beat within 40 ms, and the average timing error of those.
function score(found, truth) {
    let matched = 0, error = 0;
    for (const at of truth) {
        let best = Infinity;
        for (const beat of found) if (Math.abs(beat - at) < Math.abs(best)) best = beat - at;
        if (Math.abs(best) <= 0.04) { matched++; error += Math.abs(best); }
    }
    return { recall: matched / truth.length, error: matched ? error / matched : Infinity };
}

test('the beat finder lands on the beat, to within a few milliseconds', () => {
    for (const bpm of [96, 124, 140]) {
        const { samples, truth } = song({ bpm });
        const map = analyzeBeats(samples, RATE);
        assert.ok(map, `no beat map at ${bpm} BPM`);
        assert.ok(Math.abs(map.bpm - bpm) < 1.5, `found ${map.bpm} BPM, expected ${bpm}`);
        const { recall, error } = score(Array.from(map.beats), truth);
        assert.ok(recall >= 0.9, `only ${Math.round(recall * 100)}% of beats found at ${bpm} BPM`);
        assert.ok(error < 0.012, `beats off by ${Math.round(error * 1000)} ms on average at ${bpm} BPM`);
        assert.equal(map.strength.length, map.beats.length);
        assert.ok(map.clarity > 2.2);
        assert.equal(map.levels.length % 3, 0);
    }
});

test('very fast songs are pulsed at half speed, on the harder-hitting beats', () => {
    // 176 BPM, with a snare on top of every other kick: felt at 88, on the kick + snare beats.
    const { samples, truth } = song({ bpm: 176, hats: 1 });
    const map = analyzeBeats(samples, RATE);
    assert.ok(Math.abs(map.bpm - 88) < 1.5, `a 176 BPM song should pulse at half speed, got ${map.bpm}`);
    const { recall, error } = score(Array.from(map.beats), truth.filter((_, i) => i % 2 === 1));
    assert.ok(recall >= 0.9, `only ${Math.round(recall * 100)}% of the kick + snare beats found`);
    assert.ok(error < 0.012);
});

test('a song with no beat at all is not given one with any confidence', () => {
    let random = 3;
    const noise = () => ((random = (random * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    const samples = new Float32Array(20 * RATE);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.2 * noise() * (0.6 + 0.4 * Math.sin(i / RATE / 3));
    const map = analyzeBeats(samples, RATE);
    assert.ok(!map || map.clarity < 2.2, `steady noise got a beat (clarity ${map && map.clarity})`);
    assert.equal(analyzeBeats(new Float32Array(RATE), RATE), null);
});

test('the beat finder is served to the page and the visualizer keeps its sync choice', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-beat-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const server = await createChatServer({ host: '127.0.0.1', port: 0, userStorePath: path.join(directory, 'users.json'), state: createChatState(), supabaseClients: null });
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    const base = `http://127.0.0.1:${server.address().port}`;
    const worker = await fetch(`${base}/beat-worker.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type'), /javascript/);
    assert.match(await worker.text(), /function analyzeBeats/);
    const page = await fetch(`${base}/`);
    assert.match(page.headers.get('content-security-policy'), /worker-src 'self'/);
});
