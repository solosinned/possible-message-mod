'use strict';

// Song search for the music player, using the SoundCloud API with an app's
// client ID and secret (client-credentials sign-in). Results are cached
// briefly, and the access token is reused until it expires, because
// SoundCloud limits how often new tokens can be requested.

const TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
const API_URL = 'https://api.soundcloud.com';
const CACHE_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 300;
const SOUNDCLOUD_PAGE = /^https:\/\/(?:www\.|m\.)?soundcloud\.com\/[^\s"'<>]{1,400}$/;
const ARTWORK_URL = /^https:\/\/[a-z0-9-]+\.sndcdn\.com\/[^\s"'<>]{1,300}$/;

function clip(value, max) {
    const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanQuery(value) {
    return clip(typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/g, ' ') : '', 100);
}

// Keeps only tracks the embedded player can play in full.
function toResults(data) {
    const tracks = Array.isArray(data) ? data : Array.isArray(data?.collection) ? data.collection : [];
    const results = [];
    for (const track of tracks) {
        if (!track || track.kind && track.kind !== 'track') continue;
        if (track.access && track.access !== 'playable') continue;
        if (track.streamable === false || track.embeddable_by === 'none') continue;
        const url = typeof track.permalink_url === 'string' ? track.permalink_url : '';
        const title = clip(track.title, 120);
        if (!title || !SOUNDCLOUD_PAGE.test(url)) continue;
        const artwork = String(track.artwork_url || track.user?.avatar_url || '');
        results.push({
            title,
            artist: clip(track.user?.username, 80),
            url,
            artwork: ARTWORK_URL.test(artwork) ? artwork : null,
            duration: Number.isFinite(track.duration) ? Math.round(track.duration / 1000) : null
        });
    }
    return results;
}

class SoundcloudSearch {
    constructor({ clientId, clientSecret, fetchImpl = fetch, now = Date.now } = {}) {
        this.clientId = typeof clientId === 'string' ? clientId.trim() : '';
        this.clientSecret = typeof clientSecret === 'string' ? clientSecret.trim() : '';
        this.fetch = fetchImpl;
        this.now = now;
        this.token = null;
        this.tokenExpiresAt = 0;
        this.tokenPromise = null;
        this.cache = new Map();
    }

    get enabled() {
        return Boolean(this.clientId && this.clientSecret);
    }

    async accessToken(force = false) {
        if (!force && this.token && this.now() < this.tokenExpiresAt - 60000) return this.token;
        this.tokenPromise ||= (async () => {
            const response = await this.fetch(TOKEN_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json; charset=utf-8'
                },
                body: 'grant_type=client_credentials',
                signal: AbortSignal.timeout(10000)
            });
            const data = await response.json().catch(() => null);
            if (!response.ok || typeof data?.access_token !== 'string') {
                throw Object.assign(new Error('SoundCloud sign-in failed. Check the client ID and secret.'), { statusCode: 502 });
            }
            this.token = data.access_token;
            this.tokenExpiresAt = this.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) * 1000 : 3600000);
            return this.token;
        })().finally(() => {
            this.tokenPromise = null;
        });
        return this.tokenPromise;
    }

    async search(query) {
        if (!this.enabled) throw Object.assign(new Error('Song search isn’t switched on yet.'), { statusCode: 503 });
        const q = cleanQuery(query);
        if (q.length < 2) return [];
        const key = q.toLowerCase();
        const cached = this.cache.get(key);
        if (cached && this.now() - cached.at < CACHE_MS) return cached.results;

        const url = `${API_URL}/tracks?${new URLSearchParams({ q, limit: '20', access: 'playable', linked_partitioning: 'true' })}`;
        const request = async token => this.fetch(url, {
            headers: { Authorization: `OAuth ${token}`, Accept: 'application/json; charset=utf-8' },
            signal: AbortSignal.timeout(10000)
        });
        let response = await request(await this.accessToken());
        if (response.status === 401) response = await request(await this.accessToken(true));
        if (response.status === 429) throw Object.assign(new Error('Song search is busy. Try again in a minute.'), { statusCode: 429 });
        if (!response.ok) throw Object.assign(new Error('SoundCloud search isn’t responding. Try again soon.'), { statusCode: 502 });
        const results = toResults(await response.json().catch(() => null));

        this.cache.set(key, { results, at: this.now() });
        if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
        return results;
    }
}

module.exports = { SoundcloudSearch, toResults, cleanQuery };
