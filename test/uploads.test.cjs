const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { UploadStore, sniffType, cleanFileName, parseRange } = require('../uploads.js');

test('file types are sniffed from the bytes, not trusted from the name', () => {
    assert.deepEqual(sniffType(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom')])), { type: 'video/mp4', kind: 'video' });
    assert.deepEqual(sniffType(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypqt  ')])), { type: 'video/quicktime', kind: 'video' });
    assert.deepEqual(sniffType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), { type: 'video/webm', kind: 'video' });
    assert.deepEqual(sniffType(Buffer.from('<html><script>')), { type: 'application/octet-stream', kind: 'file' });
    assert.equal(cleanFileName(encodeURIComponent('../../etc/passwd')), '....etcpasswd');
    assert.equal(cleanFileName(''), 'file');
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=200-', 100), { invalid: true });
});

function fakeRequest(bytes, headers = {}) {
    const request = Readable.from([bytes]);
    request.headers = { 'content-length': String(bytes.length), ...headers };
    return request;
}

test('with Supabase, files go to a private Storage bucket and stream back with ranges', async t => {
    const calls = [];
    const stored = new Map();
    const fakeFetch = async (url, options = {}) => {
        calls.push({ url, method: options.method || 'GET', headers: options.headers || {} });
        if (url.endsWith('/storage/v1/bucket')) return new Response('{"message":"The resource already exists"}', { status: 409 });
        const match = url.match(/\/object\/(?:authenticated\/)?orbit-files\/([a-f0-9]+)$/);
        if (options.method === 'POST' && match) {
            stored.set(match[1], Buffer.from(options.body));
            return new Response('{}', { status: 200 });
        }
        if (match) {
            const bytes = stored.get(match[1]);
            if (!bytes) return new Response('not found', { status: 404 });
            const range = parseRange(options.headers.Range, bytes.length);
            if (range && !range.invalid) {
                return new Response(bytes.subarray(range.start, range.end + 1), {
                    status: 206,
                    headers: { 'content-length': String(range.end - range.start + 1), 'content-range': `bytes ${range.start}-${range.end}/${bytes.length}` }
                });
            }
            return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
        }
        return new Response('?', { status: 500 });
    };
    const store = UploadStore.create({ supabaseUrl: 'https://project.supabase.co', supabaseKey: 'service-key', fetchImpl: fakeFetch });
    const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.from('rest-of-video')]);
    const meta = await store.accept(fakeRequest(mp4, { 'x-file-name': 'clip.mp4' }), 'alice');
    assert.equal(meta.kind, 'video');
    assert.ok(calls.some(call => call.url.endsWith('/bucket')), 'creates the bucket if needed');
    assert.equal(calls.find(call => call.method === 'POST' && call.url.includes('/object/')).headers.Authorization, 'Bearer service-key');
    assert.equal(store.claim(meta.id, 'bob'), null, 'someone else cannot claim it');
    assert.deepEqual(store.claim(meta.id, 'alice'), meta);

    const server = http.createServer((request, response) => store.serve(request, response, meta));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const whole = await fetch(base);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), mp4);
    const part = await fetch(base, { headers: { Range: 'bytes=4-11' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 4-11/${mp4.length}`);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString('ascii'), 'ftypisom');
});

test('Supabase files are downloaded once, then served from this disk', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-file-cache-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    t.mock.method(console, 'error', () => {});
    const files = new Map();
    let downloads = 0;
    let cutOff = false;
    const fakeFetch = async (url, options = {}) => {
        const id = url.split('/').pop();
        if (options.method === 'POST') { files.set(id, options.body && Buffer.from(options.body)); return new Response('{}', { status: 200 }); }
        if (options.method === 'DELETE') { files.delete(id); return new Response('{}', { status: 200 }); }
        downloads += 1;
        await new Promise(resolve => setTimeout(resolve, 20));
        const bytes = files.get(id);
        if (!bytes) return new Response('{}', { status: 400 });
        return new Response(cutOff ? bytes.subarray(0, 10) : bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    };
    const create = cacheMaxBytes => UploadStore.create({
        supabaseUrl: 'https://project.supabase.co', supabaseKey: 'service-key', fetchImpl: fakeFetch, cacheDirectory: directory, cacheMaxBytes
    });
    const ids = ['a', 'b', 'c'].map(letter => letter.repeat(24));
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
    for (const id of ids) files.set(id, bytes);
    const meta = id => ({ id, name: 'clip.mp4', type: 'video/mp4', kind: 'video', size: bytes.length });
    let store = create(2500);
    const server = http.createServer(async (request, response) => {
        if (!await store.serve(request, response, meta(request.url.slice(1)))) response.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const view = async (id, headers = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/${id}`, { headers });
        return { status: response.status, range: response.headers.get('content-range'), body: Buffer.from(await response.arrayBuffer()) };
    };

    cutOff = true;
    await view(ids[0]).catch(() => {});
    assert.deepEqual(fs.readdirSync(directory), [], 'half a file is never kept');
    cutOff = false;
    downloads = 0;

    const crowd = await Promise.all(Array.from({ length: 12 }, () => view(ids[0])));
    assert.ok(crowd.every(({ status, body }) => status === 200 && body.equals(bytes)));
    assert.equal(downloads, 1, 'twelve people opening it at once is one download');
    const part = await view(ids[0], { Range: 'bytes=100-199' });
    assert.deepEqual([part.status, part.range], [206, 'bytes 100-199/1000']);
    assert.ok(part.body.equals(bytes.subarray(100, 200)));
    assert.equal(downloads, 1, 'skipping around in a video downloads nothing');

    await view(ids[1]);
    await view(ids[0]);
    await view(ids[2]);
    assert.deepEqual(fs.readdirSync(directory).sort(), [ids[0], ids[2]], 'over the limit, the one nobody opened lately goes');
    store = create(2500);
    downloads = 0;
    assert.ok((await view(ids[0])).body.equals(bytes));
    assert.equal(downloads, 0, 'kept across a restart');

    await store.backend.remove(ids[0]);
    assert.equal((await view(ids[0])).status, 404, 'a deleted file is gone from here too');
    store = create(500);
    assert.ok((await view(ids[1])).body.equals(bytes), 'a file bigger than the space is passed straight through');
    assert.deepEqual(fs.readdirSync(directory), []);
});

test('with a volume, chat files live on the disk and Supabase only gets a copy', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-files-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    t.mock.method(console, 'error', () => {});
    const files = new Map(['a', 'b', 'c'].map(letter => [letter.repeat(24), Buffer.from(`old ${letter}`)]));
    let blocked = false;
    let downloads = 0;
    const store = UploadStore.create({
        supabaseUrl: 'https://project.supabase.co', supabaseKey: 'service-key', cacheDirectory: directory, cacheMaxBytes: 1, permanent: true,
        fetchImpl: async (url, options = {}) => {
            if (blocked) return new Response('{}', { status: 402 });
            const id = url.split('/').pop();
            if (url.includes('/object/list/')) return Response.json([...files.keys(), '.emptyFolderPlaceholder'].slice(JSON.parse(options.body).offset).map(name => ({ name })));
            if (options.method === 'POST') { files.set(id, options.body && Buffer.from(options.body)); return new Response('{}'); }
            if (options.method === 'DELETE') { files.delete(id); return new Response('{}'); }
            downloads += 1;
            return files.has(id) ? new Response(files.get(id)) : new Response('{}', { status: 404 });
        }
    });
    await store.backend.copyAll();
    await store.backend.copyAll();
    assert.equal(downloads, 3, 'each file is copied once');
    assert.equal(fs.readdirSync(directory).length, 3);

    const upload = Object.assign(Readable.from([Buffer.from('new file')]), { headers: { 'x-file-name': 'note.txt' } });
    const meta = await store.accept(upload, 'alice');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(String(files.get(meta.id)), 'new file', 'new files are backed up');
    blocked = true;
    const offline = await store.accept(Object.assign(Readable.from([Buffer.from('still works')]), { headers: {} }), 'alice');
    assert.equal(String(fs.readFileSync(path.join(directory, offline.id))), 'still works', 'Supabase being blocked doesn’t stop anyone');

    blocked = false;
    await store.backend.backUpMissing();
    assert.equal(String(files.get(offline.id)), 'still works', 'and its backup copy is made later');

    store.backend.freeBytes = async () => 100 * 1024 * 1024;
    await assert.rejects(store.accept(Object.assign(Readable.from([Buffer.from('x')]), { headers: {} }), 'alice'), { statusCode: 507 });
});
