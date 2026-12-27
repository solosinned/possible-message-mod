'use strict';

// Chat attachments (videos and files). The bytes never live in app state:
// with Supabase they go to a private Storage bucket, otherwise to a folder on
// disk. Messages keep only small metadata ({ id, name, size, type, kind }).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, pipeline } = require('node:stream');
const { pipeline: pipelineDone } = require('node:stream/promises');

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const PENDING_TTL_MS = 60 * 60 * 1000;
const BUCKET = 'orbit-files';
const UPLOAD_ID_PATTERN = /^[a-f0-9]{24}$/;
// Uploads stop before the disk is full, and Supabase's free gigabyte is shared with the daily backup.
const KEEP_FREE_BYTES = 400 * 1024 * 1024;
const MAX_BACKED_UP_BYTES = 500 * 1024 * 1024;

// Only these sniffed types are shown inline; everything else downloads.
function sniffType(bytes) {
    const ascii = (start, end) => bytes.toString('ascii', start, end);
    if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
        const brand = ascii(8, 12);
        return { type: brand === 'qt  ' ? 'video/quicktime' : 'video/mp4', kind: 'video' };
    }
    if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return { type: 'video/webm', kind: 'video' };
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { type: 'image/png', kind: 'image' };
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: 'image/jpeg', kind: 'image' };
    if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return { type: 'image/gif', kind: 'image' };
    if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { type: 'image/webp', kind: 'image' };
    return { type: 'application/octet-stream', kind: 'file' };
}

function cleanFileName(value) {
    let name = '';
    try {
        name = decodeURIComponent(String(value || ''));
    } catch {
        name = String(value || '');
    }
    name = name.normalize('NFKC').replace(/[\u0000-\u001f\u007f"\\/:*?<>|\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim();
    if (name.length > 120) {
        const ext = path.extname(name).slice(0, 12);
        name = `${name.slice(0, 120 - ext.length)}${ext}`;
    }
    return name || 'file';
}

function readBody(request, maxBytes) {
    return new Promise((resolve, reject) => {
        const declared = Number(request.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
            request.resume();
            reject(Object.assign(new Error('Files can be up to 25 MB.'), { statusCode: 413 }));
            return;
        }
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        request.on('data', chunk => {
            size += chunk.length;
            if (size > maxBytes) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            if (!tooLarge) chunks.push(chunk);
        });
        request.on('end', () => {
            if (tooLarge) reject(Object.assign(new Error('Files can be up to 25 MB.'), { statusCode: 413 }));
            else resolve(Buffer.concat(chunks));
        });
        request.on('error', reject);
    });
}

function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match || (!match[1] && !match[2])) return null;
    let start;
    let end;
    if (!match[1]) {
        start = Math.max(0, size - Number(match[2]));
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    }
    if (start > end || start >= size) return { invalid: true };
    return { start, end };
}

function fileHeaders(meta, download) {
    const inline = !download && (meta.kind === 'video' || meta.kind === 'image' || meta.kind === 'audio');
    const encoded = encodeURIComponent(meta.name).replace(/['()]/g, escape);
    return {
        'Content-Type': inline ? meta.type : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Accept-Ranges': 'bytes'
    };
}

class DiskBackend {
    constructor(directory) {
        this.directory = directory;
    }

    filePath(id) {
        return path.join(this.directory, id);
    }

    async put(id, bytes) {
        await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(this.filePath(id), bytes, { mode: 0o600 });
    }

    async remove(id) {
        await fs.promises.rm(this.filePath(id), { force: true });
    }

    async serve(request, response, meta, download) {
        let stat;
        try {
            stat = await fs.promises.stat(this.filePath(meta.id));
        } catch {
            return false;
        }
        const headers = fileHeaders(meta, download);
        const range = request.headers.range ? parseRange(request.headers.range, stat.size) : null;
        if (range?.invalid) {
            response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            response.end();
            return true;
        }
        const start = range ? range.start : 0;
        const end = range ? range.end : stat.size - 1;
        response.writeHead(range ? 206 : 200, {
            ...headers,
            'Content-Length': stat.size === 0 ? 0 : end - start + 1,
            ...(range ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {})
        });
        if (request.method === 'HEAD' || stat.size === 0) {
            response.end();
            return true;
        }
        // pipeline (not pipe) closes the file when someone skips around in a video or leaves.
        pipeline(fs.createReadStream(this.filePath(meta.id), { start, end }), response, () => {});
        return true;
    }
}

// Talks to Supabase Storage over its REST API and streams downloads through,
// passing Range along so videos can seek without loading the whole file.
class SupabaseBackend {
    constructor(url, key, fetchImpl = fetch) {
        this.base = `${url.replace(/\/+$/, '')}/storage/v1`;
        this.key = key;
        this.fetch = fetchImpl;
        this.bucketReady = null;
    }

    headers(extra = {}) {
        return { Authorization: `Bearer ${this.key}`, apikey: this.key, ...extra };
    }

    ensureBucket() {
        this.bucketReady ||= (async () => {
            const response = await this.fetch(`${this.base}/bucket`, {
                method: 'POST',
                headers: this.headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false, file_size_limit: MAX_UPLOAD_BYTES })
            });
            if (!response.ok && response.status !== 409) {
                const text = await response.text().catch(() => '');
                if (!/already exists|Duplicate/i.test(text)) throw new Error(`Could not create the file bucket (${response.status}).`);
            }
        })().catch(error => {
            this.bucketReady = null;
            throw error;
        });
        return this.bucketReady;
    }

    async put(id, bytes, type) {
        await this.ensureBucket();
        const response = await this.fetch(`${this.base}/object/${BUCKET}/${id}`, {
            method: 'POST',
            headers: this.headers({ 'Content-Type': type, 'x-upsert': 'false' }),
            body: bytes
        });
        if (!response.ok) throw new Error(`Could not store the file (${response.status}).`);
    }

    async list() {
        const ids = [];
        while (true) {
            const response = await this.fetch(`${this.base}/object/list/${BUCKET}`, {
                method: 'POST',
                headers: this.headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ prefix: '', limit: 1000, offset: ids.length, sortBy: { column: 'name', order: 'asc' } })
            });
            if (!response.ok) throw new Error(`Could not list the files (${response.status}).`);
            const page = await response.json();
            if (!page.length) return ids.filter(id => UPLOAD_ID_PATTERN.test(id));
            ids.push(...page.map(file => file.name));
        }
    }

    async remove(id) {
        await this.fetch(`${this.base}/object/${BUCKET}/${id}`, { method: 'DELETE', headers: this.headers() }).catch(() => {});
    }

    async serve(request, response, meta, download) {
        const upstream = await this.fetch(`${this.base}/object/authenticated/${BUCKET}/${meta.id}`, {
            headers: this.headers(request.headers.range ? { Range: request.headers.range } : {})
        });
        if (upstream.status === 404 || upstream.status === 400) return false;
        if (!upstream.ok && upstream.status !== 206) {
            response.writeHead(upstream.status === 416 ? 416 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end(upstream.status === 416 ? '' : 'File storage is unavailable.');
            return true;
        }
        const headers = fileHeaders(meta, download);
        for (const name of ['content-length', 'content-range']) {
            const value = upstream.headers.get(name);
            if (value) headers[name === 'content-length' ? 'Content-Length' : 'Content-Range'] = value;
        }
        response.writeHead(upstream.status, headers);
        if (request.method === 'HEAD' || !upstream.body) {
            upstream.body?.cancel?.().catch(() => {});
            response.end();
            return true;
        }
        pipeline(Readable.fromWeb(upstream.body), response, () => {});
        return true;
    }

    // Saves the whole file to disk. Returns the status Supabase answered with.
    async download(id, filePath) {
        const upstream = await this.fetch(`${this.base}/object/authenticated/${BUCKET}/${id}`, { headers: this.headers() });
        if (upstream.status !== 200 || !upstream.body) {
            upstream.body?.cancel?.().catch(() => {});
            return upstream.status;
        }
        await pipelineDone(Readable.fromWeb(upstream.body), fs.createWriteStream(filePath, { mode: 0o600 }));
        const expected = Number(upstream.headers.get('content-length'));
        if (expected && !upstream.headers.get('content-encoding') && (await fs.promises.stat(filePath)).size !== expected) {
            throw new Error('the download was cut off');
        }
        return 200;
    }
}

// Keeps files on the server's own disk once they've been fetched. Supabase only allows so much
// downloading a month, and every person who opened a video used to download it from there again.
// `permanent` is for a disk that survives updates: files live there for good, with no limit, and
// Supabase only gets a copy as a backup.
class CachedBackend {
    constructor(remote, directory, { maxBytes = 512 * 1024 * 1024, permanent = false } = {}) {
        this.remote = remote;
        this.permanent = permanent;
        this.disk = new DiskBackend(directory);
        this.maxBytes = permanent ? Infinity : maxBytes;
        // File ID to its size, least recently used first.
        this.files = new Map();
        this.total = 0;
        this.fetching = new Map();
        this.ready = null;
    }

    // Picks up what an earlier run left behind, and never plans to fill more than half the free space.
    start() {
        this.ready ||= (async () => {
            const { directory } = this.disk;
            await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
            const found = [];
            for (const name of await fs.promises.readdir(directory)) {
                const file = path.join(directory, name);
                if (UPLOAD_ID_PATTERN.test(name)) found.push({ name, ...await fs.promises.stat(file).then(({ size, mtimeMs }) => ({ size, mtimeMs })) });
                else if (name.endsWith('.part')) await fs.promises.rm(file, { force: true });
            }
            for (const { name, size } of found.sort((a, b) => a.mtimeMs - b.mtimeMs)) this.remember(name, size);
            if (this.permanent) return;
            this.maxBytes = Math.min(this.maxBytes, Math.floor((await this.freeBytes() + this.total) / 2));
            await this.trim();
        })().catch(error => {
            this.ready = null;
            throw error;
        });
        return this.ready;
    }

    async freeBytes() {
        const { bavail, bsize } = await fs.promises.statfs(this.disk.directory);
        return bavail * bsize;
    }

    // Brings over whatever is still only in Supabase, one file at a time. Until then, serve() fetches them as they're opened.
    async copyAll() {
        await this.start();
        for (const id of await this.remote.list()) {
            if (this.files.has(id) || this.fetching.has(id)) continue;
            const status = await this.keep(id, part => this.remote.download(id, part));
            if (status !== 200 && status !== 400 && status !== 404) throw new Error(`Could not copy a file (${status}).`);
        }
    }

    // Files sent while Supabase was unavailable have no backup copy yet.
    async backUpMissing() {
        const there = new Set(await this.remote.list());
        let room = MAX_BACKED_UP_BYTES;
        for (const [id, size] of this.files) if (there.has(id)) room -= size;
        for (const [id, size] of [...this.files]) {
            if (there.has(id) || size > room || !this.files.has(id)) continue;
            await this.remote.put(id, await fs.promises.readFile(this.disk.filePath(id)), 'application/octet-stream');
            room -= size;
        }
    }

    remember(id, size) {
        this.total += size - (this.files.get(id) || 0);
        this.files.delete(id);
        this.files.set(id, size);
    }

    async forget(id) {
        this.total -= this.files.get(id) || 0;
        this.files.delete(id);
        await this.disk.remove(id);
    }

    async trim() {
        for (const id of this.files.keys()) {
            if (this.total <= this.maxBytes) return;
            await this.forget(id);
        }
    }

    // Writes under a temporary name first, so a half-finished file is never served.
    async keep(id, write) {
        await this.start();
        const part = `${this.disk.filePath(id)}.part`;
        try {
            const status = await write(part);
            if (status !== 200) return status;
            const { size } = await fs.promises.stat(part);
            await fs.promises.rename(part, this.disk.filePath(id));
            this.remember(id, size);
            await this.trim();
            return 200;
        } catch (error) {
            await fs.promises.rm(part, { force: true }).catch(() => {});
            if (error.code === 'ENOSPC' && !this.permanent) {
                // Something else needs the room: make do with half of what's kept now.
                this.maxBytes = Math.floor(this.total / 2);
                await this.trim();
            }
            throw error;
        }
    }

    async put(id, bytes, type) {
        const toDisk = () => this.keep(id, async part => {
            await fs.promises.writeFile(part, bytes, { mode: 0o600 });
            return 200;
        });
        if (!this.permanent) {
            await this.remote.put(id, bytes, type);
            await toDisk().catch(() => {});
            return;
        }
        await this.start();
        // The database is on the same disk and can't be allowed to run out of room.
        if (await this.freeBytes() - bytes.length < KEEP_FREE_BYTES) {
            throw Object.assign(new Error('File storage is full right now.'), { statusCode: 507 });
        }
        await toDisk();
        if (this.total <= MAX_BACKED_UP_BYTES) {
            this.remote.put(id, bytes, type).catch(error => console.error(`Could not back up a chat file: ${error.message}`));
        }
    }

    async remove(id) {
        await this.fetching.get(id)?.catch(() => {});
        await this.forget(id).catch(() => {});
        await this.remote.remove(id);
    }

    async serve(request, response, meta, download) {
        const { id } = meta;
        let status = 0;
        try {
            await this.start();
            if (!this.files.has(id) && !(meta.size > this.maxBytes)) {
                // However many people open it at once, it's fetched once.
                if (!this.fetching.has(id)) {
                    this.fetching.set(id, this.keep(id, part => this.remote.download(id, part)).finally(() => this.fetching.delete(id)));
                }
                status = await this.fetching.get(id);
            }
            if (this.files.has(id)) {
                this.remember(id, this.files.get(id));
                if (await this.disk.serve(request, response, meta, download)) return true;
                await this.forget(id);
            }
        } catch (error) {
            console.error(`Could not keep a file on this disk: ${error.message}`);
        }
        if (status === 404 || status === 400) return false;
        if (status && status !== 200) {
            response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end('File storage is unavailable.');
            return true;
        }
        // The disk is full or broken, or the file is bigger than the space for it: pass it straight through.
        return this.remote.serve(request, response, meta, download);
    }
}

const MAX_SOUND_BYTES = 3 * 1024 * 1024;

// Soundboard clips: only real audio files are kept.
function sniffAudio(bytes) {
    const ascii = (start, end) => bytes.toString('ascii', start, end);
    if (bytes.length < 12) return null;
    if (ascii(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (ascii(0, 4) === 'OggS') return 'audio/ogg';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
    if (ascii(0, 4) === 'fLaC') return 'audio/flac';
    if (ascii(4, 8) === 'ftyp') return 'audio/mp4';
    if (bytes.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
    return null;
}

class UploadStore {
    constructor(backend) {
        this.backend = backend;
        this.pending = new Map();
    }

    static create({ supabaseUrl, supabaseKey, directory, fetchImpl, cacheDirectory = null, cacheMaxBytes, permanent = false }) {
        if (supabaseUrl && supabaseKey) {
            const remote = new SupabaseBackend(supabaseUrl, supabaseKey, fetchImpl);
            return new UploadStore(cacheDirectory ? new CachedBackend(remote, cacheDirectory, { maxBytes: cacheMaxBytes, permanent }) : remote);
        }
        return new UploadStore(new DiskBackend(directory));
    }

    // Saves the request body and returns metadata for a pending upload that
    // only its owner can attach to a message within the hour.
    async accept(request, ownerId) {
        this.prune();
        const bytes = await readBody(request, MAX_UPLOAD_BYTES);
        if (!bytes.length) throw Object.assign(new Error('That file is empty.'), { statusCode: 400 });
        const { type, kind } = sniffType(bytes);
        const meta = {
            id: crypto.randomBytes(12).toString('hex'),
            name: cleanFileName(request.headers['x-file-name']),
            size: bytes.length,
            type,
            kind
        };
        await this.backend.put(meta.id, bytes, type);
        this.pending.set(meta.id, { meta, ownerId, createdAt: Date.now() });
        return meta;
    }

    // Stores a soundboard clip for good (it isn't attached to a message).
    async acceptSound(request) {
        const bytes = await readBody(request, MAX_SOUND_BYTES).catch(error => {
            if (error.statusCode === 413) error.message = 'Sounds can be up to 3 MB.';
            throw error;
        });
        const type = sniffAudio(bytes);
        if (!type) throw Object.assign(new Error('Upload an MP3, OGG, WAV, M4A or FLAC file.'), { statusCode: 400 });
        const meta = { id: crypto.randomBytes(12).toString('hex'), name: 'sound', size: bytes.length, type, kind: 'audio' };
        await this.backend.put(meta.id, bytes, type);
        return meta;
    }

    remove(id) {
        return this.backend.remove(id).catch(() => {});
    }

    peek(id, ownerId) {
        const entry = typeof id === 'string' ? this.pending.get(id) : null;
        if (!entry || entry.ownerId !== ownerId || Date.now() - entry.createdAt > PENDING_TTL_MS) return null;
        return { ...entry.meta };
    }

    // Takes a pending upload for a message; returns null if it isn't the owner's.
    claim(id, ownerId) {
        const entry = typeof id === 'string' ? this.pending.get(id) : null;
        if (!entry || entry.ownerId !== ownerId || Date.now() - entry.createdAt > PENDING_TTL_MS) return null;
        this.pending.delete(id);
        return { ...entry.meta };
    }

    release(meta, ownerId) {
        if (meta) this.pending.set(meta.id, { meta, ownerId, createdAt: Date.now() });
    }

    prune(now = Date.now()) {
        for (const [id, entry] of this.pending) {
            if (now - entry.createdAt > PENDING_TTL_MS) {
                this.pending.delete(id);
                this.backend.remove(id).catch(() => {});
            }
        }
    }

    serve(request, response, meta, download = false) {
        return this.backend.serve(request, response, meta, download);
    }
}

module.exports = { UploadStore, MAX_BACKED_UP_BYTES, MAX_UPLOAD_BYTES, MAX_SOUND_BYTES, sniffAudio, UPLOAD_ID_PATTERN, sniffType, cleanFileName, parseRange };
