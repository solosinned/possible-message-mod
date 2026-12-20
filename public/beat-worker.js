/* Orbit beat finder. Runs in a Web Worker: it listens to a whole song once and works out where
   every beat lands, so the profile visualizer can pulse right on the beat instead of reacting late.

   How it works:
   1. Onsets: the song is cut into short overlapping slices (about 46 ms each, every 11.6 ms). Each
      slice is split into ~20 frequency bands; a sudden rise in any band counts as "something hit".
   2. Tempo: the onset curve is compared with shifted copies of itself to find a few likely beat
      lengths. Each one is then laid over every 6-second stretch of the song as a rigid grid, and
      scored on how many of the song's strong hits land on it. The best tempo through the song is
      picked stretch by stretch, so a song that changes tempo halfway is followed too.
   3. Beats: a dynamic-programming pass picks the chain of beats that lands on the strongest hits
      while keeping the spacing close to that beat length (the method from Ellis, 2007). It carries on
      through quiet parts and follows small tempo drifts. Past ~150 BPM only every other beat is kept
      (the half that hits harder), since songs that fast are felt at half speed.
   4. Each beat is moved onto the exact start of its hit in the raw audio (to the millisecond), and
      given a strength for how hard it hits.
   It also keeps a coarse bass / mid / treble level curve, so the visuals can follow the real song
   even when the browser won't let the page analyse the live audio. */
'use strict';

const BEAT_ANALYSIS_VERSION = 2;

function fftSetup(size) {
    const bits = Math.round(Math.log2(size));
    const reverse = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
        reverse[i] = r;
    }
    const cos = new Float64Array(size / 2), sin = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / size); sin[i] = -Math.sin((2 * Math.PI * i) / size); }
    return { size, reverse, cos, sin };
}

// In-place radix-2 FFT.
function fft(re, im, setup) {
    const { size, reverse, cos, sin } = setup;
    for (let i = 0; i < size; i++) {
        const j = reverse[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= size; len <<= 1) {
        const half = len >> 1, step = size / len;
        for (let start = 0; start < size; start += len) {
            for (let k = 0; k < half; k++) {
                const wr = cos[k * step], wi = sin[k * step];
                const a = start + k, b = a + half;
                const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                re[b] = re[a] - xr; im[b] = im[a] - xi;
                re[a] += xr; im[a] += xi;
            }
        }
    }
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = Float64Array.from(values).sort();
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))];
}

// samples: mono Float32Array. Returns null when the song is too short to say anything useful.
function analyzeBeats(samples, sampleRate) {
    const sr = sampleRate;
    const hop = Math.max(16, Math.round(sr * 0.0116));
    let size = 64;
    while (size < sr * 0.046) size *= 2;
    const fps = sr / hop;
    const frames = Math.floor(samples.length / hop) + 1;
    if (frames < fps * 6) return null;

    // Loudness doesn't change where the beats are; scale so quiet and loud masters behave the same.
    let peak = 0;
    for (let i = 0; i < samples.length; i += 7) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
    const scale = peak > 1e-6 ? 1 / peak : 1;

    // ~20 log-spaced bands from 30 Hz up to 6 kHz (or the top of the audio).
    const binHz = sr / size, topHz = Math.min(6000, sr / 2 - binHz);
    const edges = [];
    for (let i = 0; i <= 20; i++) edges.push(Math.round((30 * Math.pow(topHz / 30, i / 20)) / binHz));
    const bands = [];
    for (let i = 0; i < 20; i++) {
        const lo = Math.max(1, edges[i]), hi = Math.max(lo + 1, edges[i + 1]);
        if (bands.length && lo < bands[bands.length - 1][1]) { bands[bands.length - 1][1] = Math.max(bands[bands.length - 1][1], hi); continue; }
        bands.push([lo, hi]);
    }
    const B = bands.length;
    const bandHz = band => ((band[0] + band[1]) / 2) * binHz;
    const kickBands = bands.map((band, i) => (bandHz(band) < 160 ? i : -1)).filter(i => i >= 0);
    const levelBand = band => (bandHz(band) < 250 ? 0 : bandHz(band) < 2000 ? 1 : 2);

    const setup = fftSetup(size);
    const window = new Float64Array(size);
    for (let i = 0; i < size; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
    const re = new Float64Array(size), im = new Float64Array(size);
    const db = new Float32Array(frames * B);
    const level = new Float32Array(frames * 3);
    const loud = new Float32Array(frames);
    let maxDb = -Infinity;
    for (let t = 0; t < frames; t++) {
        const start = t * hop - size / 2;
        for (let i = 0; i < size; i++) {
            const at = start + i;
            re[i] = at >= 0 && at < samples.length ? samples[at] * scale * window[i] : 0;
            im[i] = 0;
        }
        fft(re, im, setup);
        const lv = [0, 0, 0], lc = [0, 0, 0];
        let total = 0;
        for (let k = 1; k < size / 2; k++) total += re[k] * re[k] + im[k] * im[k];
        loud[t] = Math.sqrt(total);
        for (let b = 0; b < B; b++) {
            const [lo, hi] = bands[b];
            let power = 0;
            for (let k = lo; k < hi; k++) power += re[k] * re[k] + im[k] * im[k];
            power /= hi - lo;
            const value = 10 * Math.log10(power + 1e-12);
            db[t * B + b] = value;
            if (value > maxDb) maxDb = value;
            const which = levelBand(bands[b]);
            lv[which] += power; lc[which]++;
        }
        for (let i = 0; i < 3; i++) level[t * 3 + i] = 10 * Math.log10(lv[i] / Math.max(1, lc[i]) + 1e-12);
    }

    // Onset strength: how much the bands rose since the last slice (only rises count), with
    // anything more than 80 dB below the loudest moment treated as silence.
    const floor = maxDb - 80;
    const env = new Float32Array(frames), kick = new Float32Array(frames);
    for (let t = 1; t < frames; t++) {
        let sum = 0, low = 0;
        for (let b = 0; b < B; b++) {
            const rise = Math.max(floor, db[t * B + b]) - Math.max(floor, db[(t - 1) * B + b]);
            if (rise > 0) sum += rise;
        }
        for (const b of kickBands) {
            const rise = Math.max(floor, db[t * B + b]) - Math.max(floor, db[(t - 1) * B + b]);
            if (rise > 0) low += rise;
        }
        env[t] = sum / B;
        kick[t] = kickBands.length ? low / kickBands.length : 0;
    }
    // The first slices hang off the start of the song (filled with silence), so their jump is fake.
    for (let t = 0; t < frames && t * hop - size / 2 < 0; t++) { env[t] = 0; kick[t] = 0; }
    // Attack curve: how fast the plain loudness jumps. Kicks and snares dominate it, so it marks
    // where the beat is even when hi-hats or an off-beat bass line make more changes across bands.
    const attack = new Float32Array(frames);
    for (let t = 1; t < frames; t++) attack[t] = Math.max(0, loud[t] - loud[t - 1]);
    for (let t = 0; t < frames && t * hop - size / 2 < 0; t++) attack[t] = 0;
    // Each curve loses its slow swell (a long crescendo isn't a beat) and is scaled to unit spread;
    // the beat finder uses both together.
    const smoothWidth = Math.max(1, Math.round(fps * 0.25));
    const normalise = curve => {
        const out = new Float32Array(frames), prefix = new Float64Array(frames + 1);
        for (let t = 0; t < frames; t++) prefix[t + 1] = prefix[t] + curve[t];
        let mean = 0, sq = 0;
        for (let t = 0; t < frames; t++) {
            const a = Math.max(0, t - smoothWidth), b = Math.min(frames, t + smoothWidth + 1);
            out[t] = Math.max(0, curve[t] - (prefix[b] - prefix[a]) / (b - a));
            mean += out[t];
        }
        mean /= frames;
        for (let t = 0; t < frames; t++) sq += (out[t] - mean) ** 2;
        const std = Math.sqrt(sq / frames) || 1;
        for (let t = 0; t < frames; t++) out[t] /= std;
        return out;
    };
    const onset = normalise(env);
    {
        const hits = normalise(attack);
        for (let t = 0; t < frames; t++) onset[t] += hits[t];
    }

    // Tempo. The onset curve is compared with shifted copies of itself (autocorrelation): a shift
    // scores by how well it lines up, helped by its double (so the beat wins over the half-beat),
    // times a gentle preference for tempos near 120 BPM. This runs over the whole song, and in
    // 10-second windows so a song that changes tempo partway through is followed too.
    const lagMin = Math.max(2, Math.floor((fps * 60) / 220)), lagMax = Math.ceil((fps * 60) / 50);
    const centered = new Float32Array(frames);
    {
        let mean = 0;
        for (let t = 0; t < frames; t++) mean += onset[t];
        mean /= frames;
        for (let t = 0; t < frames; t++) centered[t] = onset[t] - mean;
    }
    const prior = lag => Math.exp(-0.5 * (Math.log2((60 * fps) / lag / 120) / 0.9) ** 2);
    const tempoScores = (from, to) => {
        const top = Math.min(to - from - 1, lagMax * 2 + 2);
        const ac = new Float64Array(top + 2);
        for (let lag = lagMin; lag <= top; lag++) {
            let sum = 0;
            for (let t = from + lag; t < to; t++) sum += centered[t] * centered[t - lag];
            ac[lag] = sum / (to - from - lag);
        }
        const at = lag => { const i = Math.floor(lag), f = lag - i; return i + 1 > top ? 0 : ac[i] * (1 - f) + ac[i + 1] * f; };
        const scores = new Float64Array(lagMax + 2);
        for (let lag = lagMin; lag <= lagMax + 1; lag++) scores[lag] = (Math.max(0, at(lag)) + 0.5 * Math.max(0, at(lag * 2))) * prior(lag);
        return scores;
    };
    const refineLag = (scores, lag) => {
        const a = scores[lag - 1] || 0, b = scores[lag], c = scores[lag + 1] || 0;
        const curve = a - 2 * b + c;
        return curve < 0 ? lag + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / curve)) : lag;
    };
    const globalScores = tempoScores(0, frames);
    let bestLag = lagMin;
    for (let lag = lagMin; lag <= lagMax; lag++) if (globalScores[lag] > globalScores[bestLag]) bestLag = lag;
    if (!(globalScores[bestLag] > 0)) return null;
    // The strongest few tempo peaks, plus double and half of each, are the candidates.
    const candidates = [];
    {
        const tops = [];
        for (let lag = lagMin + 1; lag < lagMax; lag++) if (globalScores[lag] > globalScores[lag - 1] && globalScores[lag] >= globalScores[lag + 1]) tops.push(lag);
        tops.sort((a, b) => globalScores[b] - globalScores[a]);
        const add = lag => { if (lag >= lagMin && lag <= lagMax && !candidates.some(c => Math.abs(c - lag) / c < 0.04)) candidates.push(lag); };
        for (const lag of tops.slice(0, 4)) { const exactLag = refineLag(globalScores, lag); add(exactLag); add(exactLag * 2); add(exactLag / 2); }
        if (!candidates.length) add(refineLag(globalScores, bestLag));
    }
    const medianOf = values => percentile(Array.from(values), 0.5);

    // Beat tracking (dynamic programming). Each frame's score is how hard it hits plus the best
    // chain of beats before it, minus a cost for spacing that strays from the beat length there.
    const smoothed = beatLength => {
        const out = new Float32Array(frames);
        const sigma = Math.max(0.6, beatLength / 32), reach = Math.ceil(sigma * 3);
        const kernel = [];
        for (let i = -reach; i <= reach; i++) kernel.push(Math.exp(-0.5 * (i / sigma) ** 2));
        for (let t = 0; t < frames; t++) {
            let sum = 0;
            for (let i = -reach; i <= reach; i++) { const at = t + i; if (at >= 0 && at < frames) sum += onset[at] * kernel[i + reach]; }
            out[t] = sum;
        }
        return out;
    };
    const track = beatPeriods => {
        const local = smoothed(medianOf(beatPeriods));
        const tightness = 100;
        let longest = 0;
        for (let t = 0; t < frames; t++) if (beatPeriods[t] > longest) longest = beatPeriods[t];
        const logGap = Float64Array.from({ length: Math.ceil(longest * 2) + 2 }, (_, g) => (g ? Math.log(g) : 0));
        let localMax = 0;
        for (let t = 0; t < frames; t++) if (local[t] > localMax) localMax = local[t];
        const cumulative = new Float64Array(frames), back = new Int32Array(frames).fill(-1);
        let started = false;
        for (let t = 0; t < frames; t++) {
            const P = beatPeriods[t], logP = Math.log(P);
            const minGap = Math.max(1, Math.round(P / 2)), maxGap = Math.round(P * 2);
            let best = -Infinity, bestFrom = -1;
            for (let gap = minGap; gap <= maxGap; gap++) {
                const at = t - gap;
                if (at < 0) break;
                const d = logGap[gap] - logP;
                const value = cumulative[at] - tightness * d * d;
                if (value > best) { best = value; bestFrom = at; }
            }
            if (bestFrom < 0) best = 0;
            cumulative[t] = local[t] + best;
            if (!started && local[t] < 0.01 * localMax) { back[t] = -1; cumulative[t] = local[t]; }
            else { back[t] = bestFrom; started = true; }
        }
        // The chain ends on the last strong peak of the cumulative score.
        const tops = [];
        for (let t = 1; t < frames - 1; t++) if (cumulative[t] > cumulative[t - 1] && cumulative[t] >= cumulative[t + 1]) tops.push(t);
        if (!tops.length) return null;
        const median = percentile(tops.map(t => cumulative[t]), 0.5);
        let last = tops[tops.length - 1];
        for (let i = tops.length - 1; i >= 0; i--) if (cumulative[tops[i]] >= 0.5 * median) { last = tops[i]; break; }
        let chain = [];
        for (let t = last; t >= 0; t = back[t]) { chain.push(t); if (back[t] < 0) break; }
        chain.reverse();
        // Drop weak beats at the very start and end (silence or a fade before the music really starts).
        if (chain.length > 4) {
            const strength = chain.map(t => local[t]);
            const smooth = strength.map((v, i) => 0.5 * (strength[i - 1] || 0) + v + 0.5 * (strength[i + 1] || 0));
            const threshold = 0.5 * Math.sqrt(smooth.reduce((sum, v) => sum + v * v, 0) / smooth.length);
            // A beat at the edge with barely any hit of its own is the chain running on into silence.
            const faint = 0.15 * percentile(strength, 0.5);
            let a = 0, b = chain.length - 1;
            while (a < b && (smooth[a] <= threshold || strength[a] < faint)) a++;
            while (b > a && (smooth[b] <= threshold || strength[b] < faint)) b--;
            chain = chain.slice(a, b + 1);
        }
        return { chain, local };
    };
    // Each candidate tempo is judged with a rigid beat grid, re-aligned every 6 seconds (so slow
    // drift doesn't matter): how hard the grid's beats hit, times how much of the song's strong
    // hitting lands on the grid. Double time adds weak beats, half time misses half the hits, and a
    // wrong tempo (2:3, 3:4) only meets the hits now and then, so the real tempo scores best.
    const strong = [];
    {
        const all = [];
        for (let t = 1; t < frames - 1; t++) if (onset[t] > onset[t - 1] && onset[t] >= onset[t + 1] && onset[t] > 0) all.push(t);
        const cut = percentile(all.map(t => onset[t]), 0.7);
        for (const t of all) if (onset[t] >= cut) strong.push(t);
    }
    const near = t => {
        let best = 0;
        for (let i = Math.max(0, t - 1); i <= Math.min(frames - 1, t + 1); i++) if (onset[i] > best) best = onset[i];
        return best;
    };
    const segment = Math.round(fps * 6);
    const segmentStarts = [];
    for (let start = 0; start < frames; start += segment) if (Math.min(frames, start + segment) - start >= segment / 2) segmentStarts.push(start);
    // Per 6-second piece: grid quality for this beat length (0 where nothing hits hard).
    const gridQuality = P => segmentStarts.map(start => {
        const end = Math.min(frames, start + segment);
        let bestMean = 0, bestPhase = 0;
        for (let phase = 0; phase < P; phase++) {
            let sum = 0, n = 0;
            for (let x = start + phase; x < end; x += P) { sum += near(Math.round(x)); n++; }
            if (n && sum / n > bestMean) { bestMean = sum / n; bestPhase = phase; }
        }
        let all = 0, covered = 0;
        for (const t of strong) {
            if (t < start || t >= end) continue;
            const offset = (((t - start - bestPhase) % P) + P) % P;
            all += onset[t];
            if (Math.min(offset, P - offset) <= 2) covered += onset[t];
        }
        return all > 0 ? bestMean * (covered / all) : 0;
    });
    const qualities = candidates.map(lag => gridQuality(lag).map(q => q * Math.pow(prior(lag), 0.3)));
    let best = 0;
    const meanOf = list => list.reduce((sum, v) => sum + v, 0) / Math.max(1, list.length);
    for (let c = 1; c < candidates.length; c++) if (meanOf(qualities[c]) > meanOf(qualities[best])) best = c;
    const periods = new Float32Array(frames).fill(candidates[best]);
    // A song that really changes tempo: the steadiest path through the pieces (switching costs
    // about as much as a piece fitting 7 times worse), and the beat length follows it.
    if (segmentStarts.length >= 4 && candidates.length > 1) {
        const S = segmentStarts.length, C = candidates.length;
        const emit = Array.from({ length: S }, (_, i) => {
            let top = 0;
            for (let c = 0; c < C; c++) top = Math.max(top, qualities[c][i]);
            return candidates.map((_, c) => Math.log((qualities[c][i] + 1e-3) / (top + 1e-3)));
        });
        let score = emit[0].slice();
        score[best] += 0.5;
        const from = [];
        for (let i = 1; i < S; i++) {
            const next = new Array(C), back = new Array(C);
            for (let c = 0; c < C; c++) {
                let top = -Infinity, arg = c;
                for (let d = 0; d < C; d++) { const v = score[d] - (d === c ? 0 : 2); if (v > top) { top = v; arg = d; } }
                next[c] = top + emit[i][c];
                back[c] = arg;
            }
            from.push(back);
            score = next;
        }
        let state = 0;
        for (let c = 1; c < C; c++) if (score[c] > score[state]) state = c;
        const path = new Array(S);
        for (let i = S - 1; i >= 0; i--) { path[i] = state; if (i > 0) state = from[i - 1][state]; }
        if (path.some(c => c !== best)) {
            const blend = Math.round(fps);
            for (let i = 0; i < S; i++) {
                const start = segmentStarts[i], end = i + 1 < S ? segmentStarts[i + 1] : frames;
                for (let t = start; t < end; t++) periods[t] = candidates[path[i]];
            }
            // Ease between pieces over about a second.
            for (let i = 1; i < S; i++) {
                if (path[i] === path[i - 1]) continue;
                const at = segmentStarts[i], a = candidates[path[i - 1]], b = candidates[path[i]];
                for (let t = Math.max(0, at - blend); t < Math.min(frames, at + blend); t++) {
                    const f = (t - (at - blend)) / (2 * blend);
                    periods[t] = a * (1 - f) + b * f;
                }
            }
        }
    }
    const tracked = track(periods);
    if (!tracked || tracked.chain.length < 8) return null;
    let chain = tracked.chain;
    const local = tracked.local;
    let period = periods[0];

    // Past ~150 BPM a song is almost always felt at half that speed (hip-hop over its hi-hats, piano
    // runs, drum & bass), and a pulse on every one of those hits just flickers. So only every other
    // beat is kept: whichever half hits harder (the kick and snare), switching halves only where the
    // song clearly does (a two-state Viterbi pass with a cost for switching).
    {
        const gaps = [];
        for (let i = 1; i < chain.length; i++) gaps.push(chain[i] - chain[i - 1]);
        const beatFrames = percentile(gaps, 0.5);
        if (chain.length >= 16 && beatFrames > 0 && (60 * fps) / beatFrames > 150) {
            const hit = chain.map(t => {
                let best = 0;
                for (let i = Math.max(0, t - 2); i <= Math.min(frames - 1, t + 2); i++) best = Math.max(best, onset[i] + 0.5 * kick[i]);
                return best;
            });
            const cost = 4 * (percentile(hit, 0.5) || 1);
            let score = [0, 0];
            const from = [];
            for (let i = 0; i < chain.length; i++) {
                const next = [0, 0], back = [0, 0];
                for (let s = 0; s < 2; s++) {
                    const stay = score[s], swap = score[1 - s] - cost;
                    back[s] = stay >= swap ? s : 1 - s;
                    next[s] = Math.max(stay, swap) + (i % 2 === s ? hit[i] : 0);
                }
                from.push(back);
                score = next;
            }
            let state = score[1] > score[0] ? 1 : 0;
            const keep = new Array(chain.length);
            for (let i = chain.length - 1; i >= 0; i--) { keep[i] = i % 2 === state; state = from[i][state]; }
            chain = chain.filter((_, i) => keep[i]);
            period *= 2;
        }
    }

    // Put each beat on the exact attack of its hit: the steepest rise in the raw audio's energy
    // (measured to the millisecond) just around where the slices placed it. The slices see a hit a
    // little early, so the search reaches further after the beat than before it. Without a clear
    // attack there (a quiet bar), the beat stays where it was, shifted by the slices' usual lead.
    const SLICE_LEAD = 0.8;
    const box = Math.max(4, Math.round(sr * 0.003)), stepD = Math.max(2, Math.round(sr * 0.002));
    const exact = frame => {
        const guess = (frame * hop) / sr;
        const a = Math.max(box + stepD + 1, Math.round((guess - 0.03) * sr));
        const z = Math.min(samples.length - box - 3 * stepD - 2, Math.round((guess + 0.06) * sr));
        if (z <= a) return guess + (SLICE_LEAD * hop) / sr;
        const from = a - box - 3 * stepD, to = z + box + 3 * stepD;
        const prefix = new Float64Array(to - from + 2);
        for (let i = from; i <= to; i++) { const v = samples[i] * scale; prefix[i - from + 1] = prefix[i - from] + v * v; }
        const energy = i => (prefix[i + (box >> 1) - from + 1] - prefix[i - (box >> 1) - from]) / box;
        let best = -1, bestRise = 0;
        for (let i = a; i <= z; i++) {
            const rise = energy(i + stepD) - energy(i - stepD);
            if (rise > bestRise) { bestRise = rise; best = i; }
        }
        if (best < 0 || energy(best + 3 * stepD) < 2 * energy(best - 3 * stepD) + 1e-9) return guess + (SLICE_LEAD * hop) / sr;
        return best / sr;
    };
    // Two beats can't end up on the same hit.
    const minSpacing = ((period * hop) / sr) * 0.4;
    const kept = [];
    for (const frame of chain) {
        const time = exact(frame);
        if (!kept.length || time - kept[kept.length - 1].time > minSpacing) kept.push({ frame, time });
    }
    chain = kept.map(item => item.frame);
    let beats = Float32Array.from(kept, item => Math.max(0, item.time));

    // How hard each beat hits (0-255), against the song's own strong beats.
    const hitOf = t => { let best = 0; for (let i = Math.max(0, t - 2); i <= Math.min(frames - 1, t + 2); i++) best = Math.max(best, onset[i] + 0.5 * kick[i]); return best; };
    let hits = chain.map(hitOf);
    const strongHit = percentile(hits, 0.9) || 1;
    // Beats at either end that barely hit at all are the chain running on past the music.
    {
        let a = 0, b = hits.length - 1;
        while (b - a > 8 && hits[a] < strongHit * 0.12) a++;
        while (b - a > 8 && hits[b] < strongHit * 0.12) b--;
        if (a > 0 || b < hits.length - 1) { chain = chain.slice(a, b + 1); hits = hits.slice(a, b + 1); beats = beats.slice(a, b + 1); }
    }
    const strength = Uint8Array.from(hits, v => Math.round(Math.min(1, v / strongHit) * 255));

    // How clearly the song has a beat: onset strength on the beats against everywhere else.
    let onBeats = 0;
    for (const t of chain) onBeats += local[t];
    onBeats /= chain.length;
    let overall = 0;
    for (let t = 0; t < frames; t++) overall += local[t];
    overall /= frames;
    const clarity = overall > 0 ? onBeats / overall : 0;

    const gaps = [];
    for (let i = 1; i < beats.length; i++) gaps.push(beats[i] - beats[i - 1]);
    const beatLength = percentile(gaps, 0.5);
    const bpm = beatLength > 0 ? 60 / beatLength : (60 * fps) / period;

    // Bass / mid / treble curves at half the slice rate, each spread over its own range for this song.
    const levelStep = 2, levelFrames = Math.ceil(frames / levelStep);
    const levels = new Uint8Array(levelFrames * 3);
    for (let band = 0; band < 3; band++) {
        const values = [];
        for (let t = 0; t < frames; t += levelStep) values.push(level[t * 3 + band]);
        const lo = percentile(values, 0.1), hi = percentile(values, 0.99);
        const span = Math.max(6, hi - lo);
        for (let i = 0; i < levelFrames; i++) {
            const t = Math.min(frames - 1, i * levelStep);
            let value = level[t * 3 + band];
            if (levelStep > 1 && t + 1 < frames) value = Math.max(value, level[(t + 1) * 3 + band]);
            levels[i * 3 + band] = Math.round(Math.max(0, Math.min(1, (value - lo) / span)) * 255);
        }
    }

    return {
        version: BEAT_ANALYSIS_VERSION,
        bpm: Math.round(bpm * 10) / 10,
        beats,
        strength,
        clarity: Math.round(clarity * 100) / 100,
        levels,
        levelFps: fps / levelStep,
        duration: samples.length / sr
    };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { analyzeBeats, BEAT_ANALYSIS_VERSION };
} else if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.onmessage = event => {
        const { id, samples, sampleRate } = event.data || {};
        try {
            const result = samples ? analyzeBeats(samples, sampleRate) : null;
            if (!result) { self.postMessage({ id, result: null }); return; }
            self.postMessage({ id, result }, [result.beats.buffer, result.strength.buffer, result.levels.buffer]);
        } catch (error) {
            self.postMessage({ id, error: String((error && error.message) || error) });
        }
    };
}
