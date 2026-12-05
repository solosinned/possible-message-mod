'use strict';

// "Now playing" from Last.fm. Members link their Last.fm username (Spotify,
// Apple Music and others can scrobble to Last.fm), and Orbit looks up what
// online members are playing. Lookups happen when the member list is
// requested, at most once per member every REFRESH_MS, a few at a time.

const API_URL = 'https://ws.audioscrobbler.com/2.0/';
const REFRESH_MS = 30 * 1000;
const STALE_MS = 3 * 60 * 1000;
const MAX_CONCURRENT = 4;
const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,14}$/;

function validLastfmUsername(value) {
    return typeof value === 'string' && USERNAME_PATTERN.test(value);
}

function clip(value, max) {
    const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Pulls the track that is playing right now out of a user.getrecenttracks reply.
function parseNowPlaying(data) {
    const tracks = data?.recenttracks?.track;
    const track = Array.isArray(tracks) ? tracks[0] : tracks;
    if (!track || track['@attr']?.nowplaying !== 'true') return null;
    const name = clip(track.name, 120);
    const artist = clip(track.artist?.['#text'] ?? track.artist?.name ?? '', 120);
    if (!name) return null;
    const url = typeof track.url === 'string' && /^https:\/\/www\.last\.fm\//.test(track.url) ? track.url : null;
    return { track: name, artist, url };
}

class LastfmTracker {
    constructor({ apiKey, fetchImpl = fetch, now = Date.now } = {}) {
        this.apiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
        this.fetch = fetchImpl;
        this.now = now;
        this.entries = new Map();
        this.queue = [];
        this.active = 0;
    }

    get enabled() {
        return Boolean(this.apiKey);
    }

    url(params) {
        const query = new URLSearchParams({ ...params, api_key: this.apiKey, format: 'json' });
        return `${API_URL}?${query}`;
    }

    // What this Last.fm user is playing, or null.
    current(username) {
        if (!validLastfmUsername(username)) return null;
        const entry = this.entries.get(username.toLowerCase());
        if (!entry?.playing || this.now() - entry.fetchedAt > STALE_MS) return null;
        return { ...entry.playing };
    }

    // Queues lookups for any of these usernames that are due for one.
    refresh(usernames) {
        if (!this.enabled) return;
        const now = this.now();
        for (const name of usernames) {
            if (!validLastfmUsername(name)) continue;
            const key = name.toLowerCase();
            const entry = this.entries.get(key);
            if (entry && (entry.pending || now - entry.fetchedAt < REFRESH_MS)) continue;
            this.entries.set(key, { ...entry, playing: entry?.playing || null, fetchedAt: entry?.fetchedAt || 0, pending: true });
            this.queue.push(key);
        }
        this.pump();
    }

    pump() {
        while (this.active < MAX_CONCURRENT && this.queue.length) {
            const key = this.queue.shift();
            this.active += 1;
            this.lookup(key).finally(() => {
                this.active -= 1;
                this.pump();
            });
        }
    }

    async lookup(key) {
        let playing = this.entries.get(key)?.playing || null;
        try {
            const response = await this.fetch(this.url({ method: 'user.getrecenttracks', user: key, limit: '1' }), {
                headers: { 'User-Agent': 'Orbit-Chat/1.0' },
                signal: AbortSignal.timeout(8000)
            });
            if (response.ok) playing = parseNowPlaying(await response.json());
            else if (response.status === 404) playing = null;
        } catch {
            // Keep the last answer; it goes stale on its own.
        }
        const before = JSON.stringify(this.entries.get(key)?.playing || null);
        this.entries.set(key, { playing, fetchedAt: this.now(), pending: false });
        if (JSON.stringify(playing) !== before) this.onChange?.();
    }

    // Checks that a Last.fm account exists. Returns true, false, or null when
    // Last.fm can't be reached (callers then accept the name).
    async userExists(username) {
        if (!this.enabled) return null;
        try {
            const response = await this.fetch(this.url({ method: 'user.getinfo', user: username }), {
                headers: { 'User-Agent': 'Orbit-Chat/1.0' },
                signal: AbortSignal.timeout(8000)
            });
            const data = await response.json().catch(() => null);
            if (data?.user) return true;
            if (data?.error === 6 || response.status === 404) return false;
            return null;
        } catch {
            return null;
        }
    }

    forget(username) {
        if (typeof username === 'string') this.entries.delete(username.toLowerCase());
    }
}

module.exports = { LastfmTracker, parseNowPlaying, validLastfmUsername };
