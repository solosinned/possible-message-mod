'use strict';

// Song search for the music player, using Audius (free, no key needed).
// Results are cached briefly to stay well under Audius's rate limits.
// Songs play straight from Audius's stream URL in an <audio> element.

const API_BASE = 'https://api.audius.co/v1';
const APP_NAME = 'Orbit';
const CACHE_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 300;
const TRACK_ID = /^[A-Za-z0-9]{1,24}$/;
const PERMALINK = /^\/[A-Za-z0-9_.-]{1,60}\/[^\s"'<>?#]{1,200}$/;

function clip(value, max) {
    const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanQuery(value) {
    return clip(typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/g, ' ') : '', 100);
}

function validTrackId(id) {
    return typeof id === 'string' && TRACK_ID.test(id);
}

function streamUrl(id) {
    return `${API_BASE}/tracks/${encodeURIComponent(id)}/stream?app_name=${APP_NAME}`;
}

function pageUrl(permalink) {
    return typeof permalink === 'string' && PERMALINK.test(permalink) ? `https://audius.co${permalink}` : null;
}

// Keeps only tracks anyone can stream in full.
function toResults(data) {
    const tracks = Array.isArray(data?.data) ? data.data : [];
    const results = [];
    for (const track of tracks) {
        if (!track || !validTrackId(track.id)) continue;
        if (track.is_streamable === false || track.is_stream_gated === true || track.is_delete === true) continue;
        const title = clip(track.title, 120);
        if (!title) continue;
        const art = track.artwork?.['150x150'] || track.artwork?.['480x480'] || '';
        results.push({
            id: track.id,
            title,
            artist: clip(track.user?.name || track.user?.handle, 80),
            url: pageUrl(track.permalink),
            artwork: /^https:\/\/[^\s"'<>]{1,400}$/.test(art) ? art : null,
            duration: Number.isFinite(track.duration) ? Math.round(track.duration) : null,
            stream: streamUrl(track.id)
        });
    }
    return results;
}

class AudiusSearch {
    constructor({ fetchImpl = fetch, now = Date.now } = {}) {
        this.fetch = fetchImpl;
        this.now = now;
        this.cache = new Map();
    }

    get enabled() {
        return true;
    }

    async search(query) {
        const q = cleanQuery(query);
        if (q.length < 2) return [];
        const key = q.toLowerCase();
        const cached = this.cache.get(key);
        if (cached && this.now() - cached.at < CACHE_MS) return cached.results;
        let response;
        try {
            response = await this.fetch(`${API_BASE}/tracks/search?${new URLSearchParams({ query: q, limit: '20', app_name: APP_NAME })}`, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(10000)
            });
        } catch {
            throw Object.assign(new Error('Song search isn’t responding. Try again soon.'), { statusCode: 502 });
        }
        if (response.status === 429) throw Object.assign(new Error('Song search is busy. Try again in a minute.'), { statusCode: 429 });
        if (!response.ok) throw Object.assign(new Error('Song search isn’t responding. Try again soon.'), { statusCode: 502 });
        const results = toResults(await response.json().catch(() => null));
        this.cache.set(key, { results, at: this.now() });
        if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
        return results;
    }
}

module.exports = { AudiusSearch, toResults, cleanQuery, validTrackId, streamUrl, pageUrl };
