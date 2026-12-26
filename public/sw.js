/* Orbit service worker: offline fallback and push notifications. */
'use strict';

const SHELL_CACHE = 'orbit-shell-v1';
const OFFLINE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Orbit is offline</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111018;color:#e9e7f2;
font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 20px;color:#a7a3b8}button{font:inherit;border:0;border-radius:8px;
padding:10px 18px;background:#7057aa;color:#fff;cursor:pointer}</style></head>
<body><main><h1>You’re offline</h1><p>Orbit will reconnect when your internet is back.</p>
<button onclick="location.reload()">Try again</button></main></body></html>`;

self.addEventListener('install', event => {
    event.waitUntil(self.skipWaiting());
    // Nothing here ever answers an /api/ call, so browsers that allow it send those straight to the
    // server. Going through here only slowed them down, and lost the ones sent while closing the page.
    try {
        const routed = event.addRoutes?.({ condition: { urlPattern: '/api/*' }, source: 'network' });
        if (routed) event.waitUntil(routed.catch(() => {}));
    } catch { /* An older browser: everything still works the long way round. */ }
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter(name => name !== SHELL_CACHE).map(name => caches.delete(name)));
        await self.clients.claim();
    })());
});

// Pages always come from the network; the cached copy is only used offline.
self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.method !== 'GET' || request.mode !== 'navigate') return;
    event.respondWith((async () => {
        try {
            const response = await fetch(request);
            if (response.ok && new URL(request.url).pathname === '/') {
                const cache = await caches.open(SHELL_CACHE);
                await cache.put('/', response.clone());
            }
            return response;
        } catch {
            const cached = await caches.match('/');
            return cached || new Response(OFFLINE_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
    })());
});

self.addEventListener('push', event => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch {
        data = { body: event.data ? event.data.text() : '' };
    }
    const url = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';
    event.waitUntil(self.registration.showNotification(data.title || 'Orbit', {
        body: data.body || 'You have a new message.',
        icon: '/icons/orbit-192.png',
        badge: '/icons/orbit-192.png',
        tag: data.tag || undefined,
        renotify: Boolean(data.tag),
        data: { url }
    }));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const url = event.notification.data?.url || '/';
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
        if (existing) {
            existing.postMessage({ type: 'orbit-open', url });
            return existing.focus();
        }
        return self.clients.openWindow(url);
    })());
});
