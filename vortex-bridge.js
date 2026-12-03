'use strict';

// Live bridge between Orbit's #vortex-global channel and one Vortex guild
// channel. Inbound messages arrive over the SDK's realtime connection (as the
// app); outbound messages are sent by each person through their own Vortex
// session, so nothing is ever posted on someone else's behalf.

const ORBIT_CHANNEL_ID = 'vortex-global';
const HISTORY_BACKFILL = 50;
const TAG_CACHE_MS = 10 * 60 * 1000;
const EMOTE_CACHE_MS = 60 * 60 * 1000;
const NAME_CACHE_LIMIT = 5000;
const ECHO_WINDOW_MS = 15 * 1000;
const REPORT_REASONS = new Set(['spam', 'harassment', 'hate_speech', 'nsfw', 'self_harm', 'other']);

function createBridgeState() {
    return {
        realtime: null,
        connecting: false,
        connected: false,
        backfilled: false,
        channel: null,
        guild: null,
        seen: new Set(),
        names: new Map(),
        guildTags: new Map(),
        emotes: { at: 0, map: {} },
        inFlight: new Map(),
        lastError: null
    };
}

function remember(bridge, id) {
    if (!id) return false;
    const key = String(id);
    if (bridge.seen.has(key)) return true;
    bridge.seen.add(key);
    if (bridge.seen.size > 4000) bridge.seen.delete(bridge.seen.values().next().value);
    return false;
}

function cacheName(bridge, id, username) {
    if (!id || !username) return;
    bridge.names.set(String(id), username);
    if (bridge.names.size > NAME_CACHE_LIMIT) bridge.names.delete(bridge.names.keys().next().value);
}

// Errors from Vortex become messages people can act on.
function describeVortexError(error) {
    const status = Number(error?.status) || 0;
    const detail = typeof error?.body?.message === 'string' ? error.body.message : '';
    if (status === 401) return { status: 401, code: 'VORTEX_RECONNECT', error: 'Your Vortex connection expired. Reconnect Vortex to keep chatting here.' };
    if ((status === 403 || status === 428) && /rule/i.test(detail)) return { status: 428, code: 'VORTEX_RULES', error: detail || 'Accept the channel rules before chatting.' };
    if (status === 428) return { status: 428, code: 'VORTEX_RULES', error: detail || 'Accept the channel rules before chatting.' };
    if (status === 403) return { status: 403, code: 'VORTEX_FORBIDDEN', error: detail || 'Vortex won’t let you send here right now. You may be muted, timed out, or missing permission.' };
    if (status === 404) return { status: 404, code: 'VORTEX_NOT_FOUND', error: 'That message no longer exists on Vortex.' };
    if (status === 429) return { status: 429, code: 'VORTEX_SLOWMODE', error: detail || 'Slow down: this channel has slowmode or you hit a rate limit. Try again in a few seconds.' };
    if (status === 400) return { status: 400, code: 'VORTEX_BAD_REQUEST', error: detail || 'Vortex rejected that message.' };
    return { status: 502, code: 'VORTEX_UNAVAILABLE', error: 'Couldn’t reach Vortex. Please try again.' };
}

function hasChatScope(tokens) {
    const scopes = Array.isArray(tokens?.scopes) ? tokens.scopes : [];
    // Tokens from before scopes were tracked are treated as capable; Vortex will reply 403 otherwise.
    return scopes.length === 0 || scopes.includes('chat.write');
}

class VortexBridge {
    constructor({ state, getClient, getUserSession, channelId, hooks }) {
        this.state = state;
        this.getClient = getClient;
        this.getUserSession = getUserSession;
        this.channelId = channelId;
        this.hooks = hooks;
        this.bridge = createBridgeState();
        this.app = null;
    }

    // With no channel ID configured, the bridge picks the guild's shared channel
    // (or its only channel) when it starts.
    get configured() {
        return Boolean(this.getClient());
    }

    pickChannel(channels) {
        const list = channels || [];
        return list.find(channel => channel.type === 'global') || (list.length === 1 ? list[0] : null) || list[0] || null;
    }

    status() {
        const { connected, channel, guild, lastError } = this.bridge;
        return {
            configured: this.configured,
            connected,
            channel: channel ? {
                name: channel.name,
                type: channel.type,
                shared: channel.type === 'global',
                slowmodeSeconds: channel.slowmodeSeconds || 0,
                locked: Boolean(channel.locked)
            } : null,
            guild: guild ? { name: guild.name, tag: guild.tag, icon: guild.icon } : null,
            lastError
        };
    }

    async start() {
        if (!this.configured || this.bridge.connecting || this.bridge.realtime) return;
        this.bridge.connecting = true;
        try {
            this.app = this.getClient().app();
            try {
                const { guild, channels } = await this.app.guild();
                this.bridge.guild = guild || null;
                if (!this.channelId) {
                    const picked = this.pickChannel(channels);
                    if (picked) {
                        this.channelId = picked.id;
                        console.log(`[vortex-bridge] No VORTEX_BRIDGE_CHANNEL_ID set; using "${picked.name}" (${picked.id}).`);
                    }
                }
                this.bridge.channel = (channels || []).find(channel => channel.id === this.channelId) || null;
            } catch (error) {
                console.error(`[vortex-bridge] Could not load guild: ${error.message}`);
            }
            if (!this.channelId) throw new Error('No Vortex channel found. Turn on a guild with at least one channel, or set VORTEX_BRIDGE_CHANNEL_ID.');
            const realtime = await this.app.connect({ channels: [this.channelId] });
            this.bridge.realtime = realtime;
            realtime.on('ready', () => {
                this.bridge.connected = true;
                this.bridge.lastError = null;
                console.log(`[vortex-bridge] Connected to Vortex channel ${this.channelId}`);
                this.backfill().catch(error => console.error(`[vortex-bridge] backfill failed: ${error.message}`));
            });
            realtime.on('message', message => this.guard(() => this.onMessage(message)));
            realtime.on('edit', message => this.guard(() => this.onEdit(message)));
            realtime.on('delete', event => this.guard(() => this.onDelete([event?.id], event?.channelId)));
            // The SDK doesn't surface bulk deletes, so listen on its socket.
            realtime.socket?.on?.('chatMessagesPurged', payload => this.guard(() => this.onDelete(payload?.messageIds || [], payload?.channelId)));
            realtime.socket?.on?.('guildChannelsUpdated', () => this.guard(() => this.refreshChannel()));
            realtime.on('error', error => {
                this.bridge.lastError = error?.message || String(error);
                console.error(`[vortex-bridge] ${this.bridge.lastError}`);
            });
            realtime.on('disconnect', reason => {
                this.bridge.connected = false;
                console.warn(`[vortex-bridge] disconnected: ${reason}`);
                // socket.io reconnects on its own, except when the server closed the connection.
                if (reason === 'io server disconnect') setTimeout(() => realtime.socket?.connect?.(), 3000).unref?.();
            });
        } catch (error) {
            this.bridge.lastError = error.message;
            console.error(`[vortex-bridge] Could not connect: ${error.message}`);
            this.bridge.realtime = null;
            setTimeout(() => this.start().catch(() => {}), 30000).unref?.();
        } finally {
            this.bridge.connecting = false;
        }
    }

    stop() {
        this.bridge.realtime?.close?.();
        this.bridge.realtime = null;
        this.bridge.connected = false;
    }

    guard(task) {
        Promise.resolve().then(task).catch(error => console.error(`[vortex-bridge] ${error.message}`));
    }

    async refreshChannel() {
        if (!this.app) return;
        const { guild, channels } = await this.app.guild();
        this.bridge.guild = guild || this.bridge.guild;
        this.bridge.channel = (channels || []).find(channel => channel.id === this.channelId) || this.bridge.channel;
    }

    // Loads recent history once per connection so the channel isn't empty after a restart.
    async backfill() {
        if (!this.app) return;
        const { messages } = await this.app.messages(this.channelId, { limit: HISTORY_BACKFILL });
        const local = this.state.messages.get(ORBIT_CHANNEL_ID) || [];
        const known = new Set(local.map(message => message.vortexMessageId).filter(Boolean));
        const newest = local.filter(message => message.vortexMessageId)
            .reduce((latest, message) => Math.max(latest, Date.parse(message.createdAt) || 0), 0);
        const missing = (messages || [])
            .filter(message => message.id && !known.has(message.id) && new Date(message.createdAt).getTime() > newest)
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        await this.prepare(missing);
        for (const message of missing) {
            if (remember(this.bridge, message.id)) continue;
            await this.hooks.insert(this.toOrbit(message));
        }
        this.bridge.backfilled = true;
    }

    // Look up guild tags, mention names and emotes in batches before converting.
    async prepare(messages) {
        if (!this.app || !messages.length) return;
        const guildIds = [...new Set(messages.map(message => message.raw?.guildId).filter(Boolean).map(String))]
            .filter(id => {
                const cached = this.bridge.guildTags.get(id);
                return !cached || Date.now() - cached.at > TAG_CACHE_MS;
            });
        if (guildIds.length) {
            try {
                const result = await this.app.request('GET', `/guild-tags?ids=${guildIds.slice(0, 100).join(',')}`);
                for (const id of guildIds) {
                    const guild = result?.guilds?.[id];
                    this.bridge.guildTags.set(id, {
                        at: Date.now(),
                        value: guild ? { id, name: guild.name || '', tag: guild.tag || '', icon: guild.icon ? this.getClient().asset(guild.icon) : '' } : null
                    });
                }
            } catch (error) {
                console.error(`[vortex-bridge] guild tags: ${error.message}`);
            }
        }
        const unknownUsers = new Set();
        for (const message of messages) {
            cacheName(this.bridge, message.author?.id, message.author?.username);
            for (const id of message.mentions?.users || []) if (!this.bridge.names.has(String(id))) unknownUsers.add(String(id));
        }
        if (unknownUsers.size) {
            try {
                const result = await this.app.request('GET', `/guild/users?ids=${[...unknownUsers].slice(0, 100).join(',')}`);
                for (const [id, user] of Object.entries(result?.users || {})) cacheName(this.bridge, id, user?.username);
            } catch (error) {
                console.error(`[vortex-bridge] user lookup: ${error.message}`);
            }
        }
        if (messages.some(message => /:[A-Za-z0-9_]+:/.test(message.content || '')) && Date.now() - this.bridge.emotes.at > EMOTE_CACHE_MS) {
            try {
                const result = await this.app.emotes();
                const map = {};
                for (const [name, emote] of Object.entries(result || {})) {
                    if (emote?.src && emote.inPack !== false) map[name] = this.getClient().asset(emote.src);
                }
                this.bridge.emotes = { at: Date.now(), map };
            } catch (error) {
                console.error(`[vortex-bridge] emotes: ${error.message}`);
                this.bridge.emotes.at = Date.now();
            }
        }
    }

    // Replaces <@id>, <@everyone>, <@here> and <#channel> tokens with readable text.
    resolveTokens(content) {
        return String(content || '')
            .replace(/<@everyone>/g, '@everyone')
            .replace(/<@here>/g, '@here')
            .replace(/<@!?([a-f0-9]{24})>/gi, (match, id) => {
                // Linked members are mentioned by their Orbit name so Orbit highlights and notifies them.
                const linked = this.hooks.linkedAccount(id);
                return `@${linked?.username || this.bridge.names.get(id) || 'unknown'}`;
            })
            .replace(/<#([a-f0-9]{24})>/gi, (match, id) => `#${id === this.channelId && this.bridge.channel ? this.bridge.channel.name : 'channel'}`);
    }

    toOrbit(message) {
        const linked = message.author?.id ? this.hooks.linkedAccount(message.author.id) : null;
        const guildId = message.raw?.guildId ? String(message.raw.guildId) : null;
        const content = this.resolveTokens(message.content);
        const emotes = {};
        for (const [, name] of content.matchAll(/:([A-Za-z0-9_]+):/g)) {
            if (this.bridge.emotes.map[name]) emotes[name] = this.bridge.emotes.map[name];
        }
        const replyTo = message.replyTo ? (() => {
            const local = (this.state.messages.get(ORBIT_CHANNEL_ID) || []).find(item => item.vortexMessageId === message.replyTo.id);
            return {
                id: local?.id || 0,
                author: local?.author || message.replyTo.author,
                content: this.resolveTokens(message.replyTo.content).slice(0, 300),
                image: false
            };
        })() : null;
        const system = message.system || Boolean(message.kind);
        return {
            author: system ? 'Vortex' : linked ? linked.username : `Vortex:${message.author?.username || 'unknown'}`,
            kind: system ? 'system' : 'user',
            content: (content || (message.attachments?.length || message.gif ? '' : ' ')).slice(0, 2000),
            createdAt: (message.createdAt instanceof Date && !Number.isNaN(message.createdAt.getTime()) ? message.createdAt : new Date()).toISOString(),
            editedAt: message.editedAt ? new Date(message.editedAt).toISOString() : undefined,
            replyTo,
            source: 'vortex',
            vortexMessageId: message.id,
            vortexAuthor: {
                id: message.author?.id || '',
                username: message.author?.username || 'unknown',
                avatar: message.author?.avatar || '',
                color: /^#[0-9a-f]{6}$/i.test(String(message.author?.color || '').trim()) ? message.author.color.trim()
                    : (String(message.author?.color || '').match(/#[0-9a-f]{6}/i)?.[0] || ''),
                rank: message.author?.rank || '',
                linkedUsername: linked?.username || null
            },
            vortexSource: message.source === 'discord' ? 'discord' : 'vortex',
            vortexGuild: guildId ? this.bridge.guildTags.get(guildId)?.value || null : null,
            vortexKind: message.kind || '',
            vortexAttachments: (message.attachments || []).filter(url => /^https:\/\//.test(url)).slice(0, 4),
            vortexGif: message.gif?.url && /^https:\/\//.test(message.gif.url)
                ? { url: message.gif.url, width: message.gif.width || null, height: message.gif.height || null } : null,
            vortexEmotes: emotes,
            vortexMentions: { users: message.mentions?.users || [], everyone: Boolean(message.mentions?.everyone) }
        };
    }

    async onMessage(message) {
        if (!message?.id || message.channelId !== this.channelId) return;
        if (this.bridge.seen.has(message.id)) return;
        // An echo of a message an Orbit member is sending right now: the send call records it.
        const pending = this.bridge.inFlight.get(message.author?.id);
        if (pending?.some(entry => entry.content === message.content && Date.now() - entry.at < ECHO_WINDOW_MS)) {
            pending.find(entry => entry.content === message.content).echo = message;
            return;
        }
        if (remember(this.bridge, message.id)) return;
        await this.prepare([message]);
        await this.hooks.insert(this.toOrbit(message));
    }

    async onEdit(message) {
        if (!message?.id || message.channelId !== this.channelId) return;
        const local = (this.state.messages.get(ORBIT_CHANNEL_ID) || []).find(item => item.vortexMessageId === message.id);
        if (!local || local.deleted) return;
        await this.prepare([message]);
        const updated = this.toOrbit(message);
        await this.hooks.update(local, {
            content: updated.content,
            editedAt: updated.editedAt || new Date().toISOString(),
            vortexAttachments: updated.vortexAttachments,
            vortexGif: updated.vortexGif,
            vortexEmotes: updated.vortexEmotes
        });
    }

    async onDelete(ids, channelId) {
        if (channelId && channelId !== this.channelId) return;
        const wanted = new Set((ids || []).filter(Boolean).map(String));
        if (!wanted.size) return;
        for (const local of this.state.messages.get(ORBIT_CHANNEL_ID) || []) {
            if (local.vortexMessageId && wanted.has(local.vortexMessageId) && !local.deleted) {
                await this.hooks.update(local, {
                    deleted: true, content: '', image: null, pinned: false, reactions: [],
                    vortexAttachments: [], vortexGif: null, vortexEmotes: {}
                });
            }
        }
    }

    // ---- Actions by Orbit members, through their own Vortex session -------

    session(account) {
        if (!this.channelId) {
            const error = new Error('Vortex chat is still connecting. Try again in a few seconds.');
            error.vortex = { status: 503, code: 'VORTEX_CONNECTING', error: error.message };
            throw error;
        }
        const session = this.getUserSession(account);
        if (!session) {
            const error = new Error('Connect your Vortex account in Settings to chat in #vortex-global.');
            error.vortex = { status: 403, code: 'VORTEX_NOT_LINKED', error: error.message };
            throw error;
        }
        if (!hasChatScope(account.vortex?.tokens)) {
            const error = new Error('Reconnect Vortex to give Orbit permission to chat.');
            error.vortex = { status: 403, code: 'VORTEX_RECONNECT', error: error.message };
            throw error;
        }
        return session;
    }

    async send(account, content, replyToVortexId) {
        const session = this.session(account);
        const vortexUserId = String(account.vortex.userId || '');
        const entry = { content, at: Date.now(), echo: null };
        const pending = this.bridge.inFlight.get(vortexUserId) || [];
        pending.push(entry);
        this.bridge.inFlight.set(vortexUserId, pending);
        try {
            const sent = await session.send(this.channelId, content, replyToVortexId ? { replyTo: replyToVortexId } : {});
            if (sent?.id) remember(this.bridge, sent.id);
            return sent;
        } catch (error) {
            error.vortex = describeVortexError(error);
            if (error.vortex.code === 'VORTEX_RULES') account.vortex.rulesAccepted = undefined;
            throw error;
        } finally {
            const remaining = (this.bridge.inFlight.get(vortexUserId) || []).filter(item => item !== entry);
            if (remaining.length) this.bridge.inFlight.set(vortexUserId, remaining);
            else this.bridge.inFlight.delete(vortexUserId);
        }
    }

    // Slash text is a Vortex command. The reply is shown only to the person who ran it.
    async command(account, content) {
        const session = this.session(account);
        let result;
        try {
            result = await session.request('POST', `/chat/channels/${this.channelId}/messages`, { content });
        } catch (error) {
            const body = error?.body;
            if (body && body.command === true) return { ok: false, message: String(body.message || 'That command didn’t work.') };
            error.vortex = describeVortexError(error);
            throw error;
        }
        if (result?.command) return { ok: Boolean(result.ok), message: String(result.message || (result.ok ? 'Done.' : 'That command didn’t work.')) };
        // Not a command after all: Vortex posted it as a normal message.
        const posted = result?.message ? session.normalize(result.message, this.channelId) : null;
        if (posted?.id) {
            remember(this.bridge, posted.id);
            await this.prepare([posted]);
            await this.hooks.insert(this.toOrbit(posted));
        }
        return { ok: true, message: '', posted: Boolean(posted) };
    }

    async edit(account, vortexMessageId, content) {
        try {
            await this.session(account).edit(this.channelId, vortexMessageId, content);
        } catch (error) {
            error.vortex ||= describeVortexError(error);
            throw error;
        }
    }

    async remove(account, vortexMessageId) {
        try {
            await this.session(account).delete(this.channelId, vortexMessageId);
        } catch (error) {
            if (error?.status === 404) return;
            error.vortex ||= describeVortexError(error);
            throw error;
        }
    }

    async report(account, vortexMessageId, reason, note) {
        const session = this.getUserSession(account);
        if (!session) {
            const error = new Error('Connect your Vortex account to report messages in #vortex-global.');
            error.vortex = { status: 403, code: 'VORTEX_NOT_LINKED', error: error.message };
            throw error;
        }
        try {
            await session.report(this.channelId, vortexMessageId, REPORT_REASONS.has(reason) ? reason : 'other', String(note || '').slice(0, 500));
        } catch (error) {
            error.vortex = describeVortexError(error);
            throw error;
        }
    }

    // Rules, standing and channel permissions for one member.
    async memberStatus(account) {
        const session = this.session(account);
        let data;
        try {
            data = await session.request('GET', '/guild');
        } catch (error) {
            error.vortex = describeVortexError(error);
            throw error;
        }
        const channel = (data?.channels || []).find(item => item.id === this.channelId) || null;
        const rules = data?.rules || data?.guild?.rules || {};
        // Only an explicit false means "not accepted"; a missing value stays unknown.
        const accepted = rules.accepted === true || account.vortex.rulesAccepted === true
            ? true : rules.accepted === false ? false : null;
        if (rules.accepted === true) account.vortex.rulesAccepted = true;
        return {
            rules: {
                accepted,
                items: (rules.items || []).slice(0, 50).map(item => ({
                    id: String(item.id || ''),
                    title: String(item.title || '').slice(0, 200),
                    description: String(item.description || '').slice(0, 2000),
                    locked: Boolean(item.locked),
                    links: Array.isArray(item.links) ? item.links.filter(link => /^https:\/\//.test(link?.url || link)).slice(0, 5)
                        .map(link => typeof link === 'string' ? { url: link, label: link } : { url: link.url, label: String(link.label || link.url) }) : []
                }))
            },
            canSend: channel ? Boolean(channel.canSend) : false,
            slowmodeSeconds: channel?.slowmodeSeconds || 0,
            standing: {
                muted: Boolean(data?.standing?.muted),
                mutedUntil: data?.standing?.mutedUntil || null,
                timedOut: Boolean(data?.standing?.timedOut),
                timeoutUntil: data?.standing?.timeoutUntil || null
            }
        };
    }

    async acceptRules(account) {
        const session = this.session(account);
        try {
            await session.request('POST', '/guild/rules/accept');
        } catch (error) {
            error.vortex = describeVortexError(error);
            throw error;
        }
        account.vortex.rulesAccepted = true;
    }

    async guildCard(guildId) {
        if (!this.app) throw Object.assign(new Error('Vortex isn’t connected.'), { vortex: { status: 503, code: 'VORTEX_UNAVAILABLE', error: 'Vortex isn’t connected.' } });
        try {
            const { guild } = await this.app.request('GET', `/guild-card/${encodeURIComponent(guildId)}`);
            const asset = path => (path ? this.getClient().asset(path) : '');
            return {
                id: guild.id, name: guild.name, slug: guild.slug, tag: guild.tag,
                icon: asset(guild.icon), logo: asset(guild.logo || guild.icon),
                themeColor: guild.themeColor || '', themeColorSecondary: guild.themeColorSecondary || '',
                description: String(guild.description || '').slice(0, 500),
                official: Boolean(guild.official), members: guild.members || 0, online: guild.online || 0
            };
        } catch (error) {
            error.vortex ||= describeVortexError(error);
            throw error;
        }
    }
}

module.exports = { VortexBridge, ORBIT_CHANNEL_ID, describeVortexError, hasChatScope };
