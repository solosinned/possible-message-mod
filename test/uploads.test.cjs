const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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
