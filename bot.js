const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { createSupabaseClients, SupabaseStore } = require('./supabase-store.js');
const { openDatabase, hasMoved } = require('./database-move.js');
const { Backups } = require('./database-backup.js');
const { PostgresSource } = require('./postgres-source.js');
const logins = require('./orbit-logins.js');
const features = require('./features.js');
const { VortexBridge } = require('./vortex-bridge.js');
const plus = require('./orbit-plus.js');
const fun = require('./orbit-fun.js');
const alts = require('./orbit-alts.js');
const court = require('./orbit-court.js');
const clubs = require('./orbit-clubs.js');
const holiday = require('./orbit-holiday.js');
const arena = require('./orbit-arena.js');
const heist = require('./orbit-heist.js');
const mystery = require('./orbit-mystery.js');
const crime = require('./orbit-crime.js');
const secrets = require('./orbit-secrets.js');
const serverEvents = require('./orbit-events.js');
const calendar = require('./orbit-dailies.js');
const devtools = require('./orbit-devtools.js');
const rename = require('./orbit-rename.js');
const chrome = require('./orbit-chrome.js');
const cyber = require('./orbit-cyber.js');
const casino = require('./orbit-casino.js');
const toolkit = require('./orbit-toolkit.js');
const playroom = require('./orbit-playroom.js');
const parlor = require('./orbit-parlor.js');
const swap = require('./orbit-swap.js');
const wild = require('./orbit-wild.js');
const powers = require('./orbit-powers.js');
const mirrors = require('./orbit-mirrors.js');
const nexus = require('./orbit-nexus.js');
const colosseum = require('./orbit-colosseum.js');
const tagteam = require('./orbit-tagteam.js');
const ballStyle = require('./orbit-style.js');
const builder = require('./orbit-builder.js');
const comeback = require('./orbit-comeback.js');
const ads = require('./orbit-ads.js');
const ballRaces = require('./orbit-races.js');
const trips = require('./orbit-trips.js');
const { UploadStore, UPLOAD_ID_PATTERN, MAX_BACKED_UP_BYTES } = require('./uploads.js');
const { LastfmTracker, validLastfmUsername } = require('./lastfm.js');
const { AudiusSearch, validTrackId: validAudiusId, streamUrl: audiusStreamUrl } = require('./audius.js');
const vortexSdk = require('@vortex-chat/sdk');
const { Vortex, VortexError } = vortexSdk;

const HOST = resolveHost();
const PORT = resolvePort();
const MAX_BODY_BYTES = 9 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_MESSAGE_XP_MULTIPLIER = 3; // implants, XP events and Double XP days together
const MESSAGE_HISTORY_LIMIT = 200;
// The page offers Undo for 6 seconds; the rest is for slow connections.
const UNDO_SEND_MS = 15 * 1000;
const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_BANNER_BYTES = 512 * 1024;
// Animated GIF avatars and banners get a larger cap since they can't be shrunk.
const MAX_AVATAR_GIF_BYTES = 2 * 1024 * 1024;
const MAX_BANNER_GIF_BYTES = 4 * 1024 * 1024;
const MAX_BACKGROUND_BYTES = 512 * 1024;
const MAX_BACKGROUND_GIF_BYTES = 2 * 1024 * 1024;
const MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_MUSIC_BYTES = 6 * 1024 * 1024;
const MAX_BIO_LENGTH = 160;
const OWNER_USERNAME = (process.env.OWNER_USERNAME || 'solosinned').toLowerCase();
const DEVELOPER_USERNAMES = new Set(['solosinned', OWNER_USERNAME]);
// Ranks from highest to lowest. Staff can only act on accounts ranked below them.
const ROLE_ORDER = {
    developer: 0, codev: 0.5, owner: 1, coowner: 2, manager: 3, admin: 4,
    headmod: 5, seniormod: 6, moderator: 7, judge: 8, trialmod: 9, member: 10
};
const ACCOUNT_ROLES = new Set(Object.keys(ROLE_ORDER));
// Judges rank above Trial Mods but aren't staff: no staff tools, just #staff-general,
// the staff action log and court. Co-Devs get the developer fun (trolling, dev balls,
// bounties, dev commands) but no moderation or owner tools.
const STAFF_ROLES = new Set(Object.keys(ROLE_ORDER).filter(role => !['member', 'judge', 'codev'].includes(role)));
const STAFF_CHAT_ROLES = new Set([...STAFF_ROLES, 'judge']);
// Owner tools (the full account directory) vs. the Staff actions panel.
const OWNER_TOOL_ROLES = new Set(['developer', 'owner', 'coowner']);
const STAFF_PANEL_ROLES = new Set(['manager', 'admin', 'headmod', 'seniormod', 'moderator', 'trialmod']);
// Admins and up: the owner tools plus the two top staff ranks. These get alt
// detection, full warning details, and the power to excuse warnings.
const ADMIN_PLUS_ROLES = new Set([...OWNER_TOOL_ROLES, 'manager', 'admin']);
// What each rank can do from the Staff actions panel.
const STAFF_PERMISSIONS = (() => {
    const trialmod = ['warn', 'mute'];
    const moderator = [...trialmod, 'unmute'];
    const seniormod = [...moderator, 'timeout', 'untimeout'];
    const headmod = [...seniormod, 'ghost', 'unghost'];
    // Admins and up can also lift warnings off a record ("excuse").
    const manager = [...headmod, 'ban', 'unban', 'excusewarn', 'role'];
    const admin = [...headmod, 'ban', 'unban', 'excusewarn'];
    return Object.fromEntries(Object.entries({ trialmod, moderator, seniormod, headmod, admin, manager })
        .map(([role, actions]) => [role, new Set(actions)]));
})();
// Trial mods can only mute for up to an hour.
const TRIAL_MOD_MAX_MINUTES = 60;

function roleRank(role) {
    return ROLE_ORDER[role] ?? ROLE_ORDER.member;
}

// True when `role` is `minimum` or higher.
function roleAtLeast(role, minimum) {
    return roleRank(role) <= ROLE_ORDER[minimum];
}

// Developer accounts are untouchable, owners only answer to developers, and
// co-owners only to owners and developers.
function rankProtected(actor, target) {
    if (target.role === 'developer') return true;
    if (target.role === 'codev') return actor.role !== 'developer';
    if (target.role === 'owner') return actor.role !== 'developer';
    if (target.role === 'coowner') return !['developer', 'owner'].includes(actor.role);
    return false;
}
// Images, videos and files unlock at this much lifetime XP (staff are exempt).
const MEDIA_UNLOCK_XP = 1500;
const IP_BANNED_MESSAGE = 'This device or network is banned from Orbit.';
// Signing in from a banned device or network only works for the top ranks.
const IP_BAN_SIGN_IN_ROLES = new Set(['developer', 'codev', 'owner', 'coowner']);
const MAX_ANNOUNCEMENTS = 100;
const MAX_ANNOUNCEMENT_TITLE_LENGTH = 100;
// No practical limit on announcement text; the request size cap still applies.
const MAX_ANNOUNCEMENT_BODY_LENGTH = 1000000;
const MAX_ANNOUNCEMENT_IMAGE_BYTES = 512 * 1024;
const MAX_CHANNEL_NAME_LENGTH = 32;
const MAX_CHANNEL_TOPIC_LENGTH = 120;
const MAX_PRIVATE_CHANNELS = 200;
const MAX_PRIVATE_CHANNELS_PER_OWNER = 20;
const MAX_VOICE_PARTICIPANTS = 25;
const UNREAD_SCAN_LIMIT = 300;
// Standalone voice channels (like Discord's), separate from text channels.
const VOICE_CHANNELS = [
    { id: 'voice-lounge', name: 'Lounge' },
    { id: 'voice-gaming', name: 'Gaming' },
    { id: 'voice-chill', name: 'Chill & music' },
    { id: 'voice-staff', name: 'Staff VC', staffOnly: true }
];
const VOICE_CHANNEL_IDS = new Set(VOICE_CHANNELS.map(channel => channel.id));

// Private 1-on-1 calls live in "dm:<a>:<b>" rooms (names sorted, lower case).
function dmCallRoom(a, b) {
    return `dm:${[String(a).toLowerCase(), String(b).toLowerCase()].sort().join(':')}`;
}

function dmRoomUsers(roomId) {
    const match = /^dm:([^:]{1,40}):([^:]{1,40})$/.exec(String(roomId || ''));
    return match && match[1] < match[2] ? [match[1], match[2]] : null;
}

function isStaffId(state, userId) {
    return STAFF_ROLES.has(state.accounts.get(userId)?.role);
}

function canSeeVoiceChannel(state, channel, userId) {
    return !channel.staffOnly || isStaffId(state, userId);
}

// Staff may join a call only while someone in it has an open report on it, and only
// while the call is still going: never any call at any time, and never to start one.
function openCallReport(state, roomId) {
    return state.reports.find(report => report.kind === 'call' && report.room === roomId && report.status === 'open') || null;
}

function canReviewVoiceRoom(state, roomId, userId) {
    return isStaffId(state, userId) && Boolean(state.voiceRooms.get(roomId)?.size) && Boolean(openCallReport(state, roomId));
}

function canUseVoiceRoom(state, roomId, userId) {
    return canJoinVoiceRoomNormally(state, roomId, userId) || canReviewVoiceRoom(state, roomId, userId);
}

function canJoinVoiceRoomNormally(state, roomId, userId) {
    const builtIn = VOICE_CHANNELS.find(channel => channel.id === roomId);
    if (builtIn) return canSeeVoiceChannel(state, builtIn, userId);
    const dmUsers = dmRoomUsers(roomId);
    if (dmUsers) {
        const other = dmUsers.find(id => id !== userId);
        const me = state.accounts.get(userId);
        const them = state.accounts.get(other);
        return dmUsers.includes(userId) && Boolean(me && them && !them.banned)
            && !me.blockedUsers?.includes(other) && !them.blockedUsers?.includes(userId);
    }
    return canAccessChannel(state, roomId, userId);
}

// Who may hear about a room: everyone for public voice channels, else just its members.
function voiceRoomAudience(state, roomId) {
    if (VOICE_CHANNEL_IDS.has(roomId)) {
        return VOICE_CHANNELS.find(channel => channel.id === roomId).staffOnly
            ? [...state.accounts.keys()].filter(id => isStaffId(state, id))
            : null;
    }
    const dmUsers = dmRoomUsers(roomId);
    if (dmUsers) return dmUsers;
    return plus.channelAudience(state, roomId) || null;
}

// The voice channel list; staff-only rooms are left out unless staff is asking.
function publicVoiceRooms(state, now = Date.now(), staff = false) {
    return VOICE_CHANNELS.filter(channel => staff || !channel.staffOnly).map(channel => {
        const room = state.voiceRooms.get(channel.id);
        if (room) pruneVoiceRoom(room, now);
        return { ...channel, members: room ? voiceMembers(state, room) : [], limit: MAX_VOICE_PARTICIPANTS };
    });
}

// Pushes a room's participant list to the people in it (and the public list to everyone).
function announceVoiceRoom(state, roomId) {
    const room = state.voiceRooms.get(roomId);
    const members = room ? voiceMembers(state, room) : [];
    const inRoom = room ? [...room.keys()] : [];
    if (inRoom.length) plus.liveSend(state, inRoom, 'voiceRoom', { room: roomId, members });
    if (VOICE_CHANNEL_IDS.has(roomId)) {
        // Everyone gets the public list, then staff get the list with the staff room in it.
        const staffIds = [...state.accounts.keys()].filter(id => isStaffId(state, id));
        const staffSet = new Set(staffIds);
        const everyoneElse = [...(state.live?.clients?.keys() || [])].filter(id => !staffSet.has(id));
        plus.liveSend(state, everyoneElse, 'voiceRooms', { rooms: publicVoiceRooms(state) });
        if (staffIds.length) plus.liveSend(state, staffIds, 'voiceRooms', { rooms: publicVoiceRooms(state, Date.now(), true) });
    }
    // A call nobody is in any more stops ringing.
    const ring = state.voiceRings?.get(roomId);
    if (ring && !inRoom.length) {
        plus.liveSend(state, [...ring.targets], 'callEnded', { room: roomId });
        state.voiceRings.delete(roomId);
    }
}

// A ghosted member can join calls and hears everyone, but nothing they send gets through.
// They stay on the call list like anyone else, so being ghosted never hides a listener.
// Bumping `link` makes the others rebuild their connection to them, which is what cuts
// (or restores) the sound when a ghost starts or runs out in the middle of a call.
function syncVoiceHush(state, userId) {
    const account = state.accounts.get(userId);
    const hushed = Boolean(account && accountIsGhosted(account));
    for (const [roomId, room] of state.voiceRooms) {
        const participant = room.get(userId);
        if (!participant || Boolean(participant.hushed) === hushed) continue;
        participant.hushed = hushed;
        participant.link = (participant.link || 0) + 1;
        announceVoiceRoom(state, roomId);
    }
}

// Rewrites a call offer or answer to say its sender isn't sending ('send') or isn't
// receiving ('recv') any sound or video. Both are needed for a ghosted member: telling
// them nobody is receiving is what stops their browser from sending in the first place
// (Chrome plays whatever arrives, even when it was told to expect nothing).
const QUIET_SDP = {
    send: { sendrecv: 'recvonly', sendonly: 'inactive', missing: 'recvonly' },
    recv: { sendrecv: 'sendonly', recvonly: 'inactive', missing: 'sendonly' }
};
function quietSdp(sdp, side) {
    const quiet = QUIET_SDP[side];
    return sdp.split(/^(?=m=)/m).map(part => {
        // No direction at all means both ways.
        const full = /^m=(audio|video)/.test(part) && !/^a=(sendrecv|sendonly|recvonly|inactive)\r?$/m.test(part)
            ? `${part.replace(/[\r\n]+$/, '')}\r\na=${quiet.missing}\r\n` : part;
        return full.replace(/^a=(sendrecv|sendonly|recvonly)(?=\r?$)/gm, (line, direction) => `a=${quiet[direction] || direction}`);
    }).join('');
}

function pruneVoiceRoom(room, now = Date.now()) {
    for (const [userId, participant] of room) {
        if (now - participant.lastSeenAt > 30000) room.delete(userId);
    }
}

// A room carries its own start time and the names of everyone who passed through it
// (set as plain properties on the Map, which `size` and iteration ignore). When it
// empties we move it to the call history so developers can see past calls.
const CALL_HISTORY_LIMIT = 200;
function finalizeVoiceRoom(state, roomId, room) {
    if (room && room.callStartedAt && room.callNames && room.callNames.size) {
        state.callHistory ||= [];
        const channel = VOICE_CHANNELS.find(item => item.id === roomId);
        const endedAt = room.callLastActive || Date.now();
        state.callHistory.push({
            id: roomId,
            kind: channel ? 'channel' : dmRoomUsers(roomId) ? 'call' : 'group',
            name: channel ? channel.name : dmRoomUsers(roomId) ? 'Private call' : 'Group call',
            participants: [...room.callNames],
            startedAt: room.callStartedAt,
            endedAt,
            durationMs: Math.max(0, endedAt - room.callStartedAt)
        });
        if (state.callHistory.length > CALL_HISTORY_LIMIT) state.callHistory.shift();
    }
    state.voiceRooms.delete(roomId);
}

// Who is in a room, with their mic / deafen / screen-share state.
function voiceMembers(state, room, exceptUserId = null) {
    return [...room.entries()]
        .filter(([userId]) => userId !== exceptUserId)
        .map(([userId, participant]) => {
            const account = state.accounts.get(userId);
            return {
                username: participant.username,
                nickname: account?.nickname || '',
                avatar: account ? mediaUrl(account, 'avatar') : null,
                muted: Boolean(participant.muted),
                deafened: Boolean(participant.deafened),
                sharing: Boolean(participant.sharing) && !participant.hushed,
                camera: Boolean(participant.camera) && !participant.hushed,
                link: participant.link || 0,
                serverMuted: Boolean(state.voiceServerMutes?.has(userId)),
                reviewing: Boolean(participant.reviewing),
                joinedAt: participant.joinedAt
            };
        });
}
const MAX_POLL_OPTIONS = 6;
const MAX_REPORT_REASON_LENGTH = 500;
const MAX_REPORTS = 1000;
const DEFAULT_VOICE_ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const ANNOUNCEMENT_CATEGORIES = new Set(['update', 'event', 'urgent']);
const MAX_REACTION_KINDS = 20;
// Any real emoji, one at a time. Older Node versions don't know the exact list, so they
// fall back to a close check.
const ONE_EMOJI = (() => {
    try {
        return new RegExp('^\\p{RGI_Emoji}$', 'v');
    } catch {
        return /^(?:\p{Regional_Indicator}{2}|[#*0-9]\ufe0f?\u20e3|\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?(?:\u200d\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?)*)$/u;
    }
})();
const isReactionEmoji = value => typeof value === 'string' && value.length <= 40 && ONE_EMOJI.test(value);
const TYPING_TTL_MS = 5000;
// "invisible" shows you as offline to everyone else; a developer decides who may use it.
const PROFILE_STATUSES = new Set(['online', 'away', 'busy', 'invisible']);
const PROFILE_DECORATION_FILES = [
    'animated',
    'animated (1)',
    'animated (2)',
    'animated (3)',
    'animated (4)',
    'animated (5)',
    'animated (6)',
    'animated (8)',
    'animated (9)',
    'animated (10)'
];
const PROFILE_EXTRA_DECORATION_FILES = Array.from(
    { length: 31 },
    (_, index) => index === 0 ? 'animated' : `animated (${index})`
);
const PROFILE_EFFECT_FILES = [
    '3b74ba84c8941ad0d91afafd00d169b8124cd2956fcaa7fda3b784a6edafcba6',
    '4049f02d5fe6eda17cf66dc047480e02c669b7022255203a996557086da2c44f.png',
    '4394a572d2d2b1eddbc253c6c77e3725ea55a379ace4a998267afe37b2fe352b',
    '66c89674b16a76da71de09b35d219e09da3aa9f7f808247e4e36c7ab5e293aa6',
    '84168a5adc7db3805121683b85f398b21ebfd9e0396bc9a2bbf70591acb482fb',
    '8d3e81b35093e2b431fa53eaaa575bf32522316f56054f7a81fa0ddfa689b7ad',
    'b3e6eeebda58d89cbd81b5a521f8f05c7bb4dd0e2d94fa02ef18e3ec865963f9',
    'be67d92063f863236b59b19e84ab4a82c43d9cf99b1640636c69cfecad3dbcb2',
    'fa8b3fac80a88fcf24cfee30e5f0b814880bde1fb466d5835aa573aa718d2862'
];
const PROFILE_EXTRA_EFFECT_FILES = [
    ['/profile-assets/effect-10.png', 'b2e45ecdec429dc2cf69952dbb7e3894fffb179f6849a972b90d0061e6ba9a65'],
    ['/profile-assets/effect-video.webm', 'video']
];
const PROFILE_DECORATIONS = new Set([
    'none',
    'orbit',
    'halo',
    'aurora',
    ...PROFILE_DECORATION_FILES.map((_, index) => `discord-decoration-${index + 1}`),
    ...PROFILE_EXTRA_DECORATION_FILES.map((_, index) => `discord-decoration-${index + 11}`)
]);
// Member-list glows: the effect and a #rrggbb color the member picks.
const MEMBER_GLOW_EFFECTS = new Set(['soft', 'pulse', 'aurora', 'neon', 'shimmer']);

function parseMemberGlow(value) {
    if (value === null) return { glow: null };
    if (!value || typeof value !== 'object' || !MEMBER_GLOW_EFFECTS.has(value.effect)
        || typeof value.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(value.color)) {
        return { error: 'Choose a glow effect and a color.' };
    }
    return { glow: { effect: value.effect, color: value.color.toLowerCase() } };
}

// Where to anchor an avatar inside its round frame, so members can nudge and zoom
// their picture. x and y are object-position percentages (0..100), zoom 1..3.
// A centered, un-zoomed picture (the default) stores nothing.
function parseAvatarPos(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') return null;
    const clamp = (n, lo, hi, dflt) => {
        const num = Number(n);
        if (!Number.isFinite(num)) return dflt;
        return Math.max(lo, Math.min(hi, num));
    };
    const x = Math.round(clamp(value.x, 0, 100, 50));
    const y = Math.round(clamp(value.y, 0, 100, 50));
    const zoom = Math.round(clamp(value.zoom, 1, 3, 1) * 100) / 100;
    // Nothing to store if it's just a centered, full-frame picture.
    if (x === 50 && y === 50 && zoom === 1) return null;
    return { x, y, zoom };
}

const PROFILE_EFFECTS = new Set([
    'none',
    'aurora',
    'starlight',
    'ember',
    ...PROFILE_EFFECT_FILES.map((_, index) => `discord-effect-${index + 1}`),
    'discord-effect-10',
    'discord-effect-video'
]);
const PROFILE_ASSET_FILES = Object.fromEntries([
    ...PROFILE_DECORATION_FILES.map((file, index) => [
        `/profile-assets/decoration-${index + 1}.png`,
        path.join(__dirname, 'assets', 'discord stuff', file)
    ]),
    ...PROFILE_EFFECT_FILES.map((file, index) => [
        `/profile-assets/effect-${index + 1}.png`,
        path.join(__dirname, 'assets', 'discord stuff', file)
    ]),
    ...PROFILE_EXTRA_DECORATION_FILES.map((file, index) => [
        `/profile-assets/decoration-${index + 11}.png`,
        path.join(__dirname, 'assets', 'discord stuff', 'animations and stuff#2', file)
    ]),
    ...PROFILE_EXTRA_EFFECT_FILES.map(([pathname, file]) => [
        pathname,
        path.join(__dirname, 'assets', 'discord stuff', 'animations and stuff#2', file)
    ]),
    // Chat reaction sounds (hi, bye, woah, grr, cry, scared, evil, huss).
    ...['hi', 'bye', 'woah', 'grr', 'cry', 'scared', 'evil', 'huss'].map(name => [
        `/sound-assets/${name}.mp3`,
        path.join(__dirname, 'assets', 'sounds', `${name}.mp3`)
    ]),
    // The troll gift jumpscare: the scream and a 14-frame sprite of the animation.
    ['/sound-assets/jumpscare.mp3', path.join(__dirname, 'assets', 'sounds', 'jumpscare.mp3')],
    ['/sound-assets/jumpscare.webp', path.join(__dirname, 'assets', 'sounds', 'jumpscare.webp')],
    // Small animated WebP copies (160px) of every decoration. The originals are
    // 288px APNGs of 1–6 MB each; dozens of them on one screen made the page lag.
    ...Array.from({ length: PROFILE_DECORATION_FILES.length + PROFILE_EXTRA_DECORATION_FILES.length }, (_, index) => [
        `/profile-assets/decoration-${index + 1}.webp`,
        path.join(__dirname, 'assets', 'decorations', `decoration-${index + 1}.webp`)
    ]),
    // A still frame of each: the member list and chat show these and only animate on hover,
    // so a busy screen isn't decoding dozens of animations at once.
    ...Array.from({ length: PROFILE_DECORATION_FILES.length + PROFILE_EXTRA_DECORATION_FILES.length }, (_, index) => [
        `/profile-assets/decoration-${index + 1}-still.webp`,
        path.join(__dirname, 'assets', 'decorations', `decoration-${index + 1}-still.webp`)
    ])
]);
const ONBOARDING_STEPS = new Set(['channels', 'profile', 'message']);
const ONBOARDING_INTERESTS = new Set(['conversation', 'ideas', 'games', 'music']);
const ONBOARDING_NOTIFICATIONS = new Set(['all', 'mentions', 'quiet']);
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VORTEX_CLIENT_ID = process.env.VORTEX_CLIENT_ID || 'vtx_4d21b21ace36baeb7916';
const VORTEX_CLIENT_SECRET = process.env.VORTEX_CLIENT_SECRET || '';
const VORTEX_REDIRECT_URI = process.env.VORTEX_REDIRECT_URI || 'http://localhost:3000/auth/vortex/callback';
const VORTEX_BRIDGE_CHANNEL_ID = process.env.VORTEX_BRIDGE_CHANNEL_ID || '';
const ORBIT_VORTEX_CHANNEL_ID = 'vortex-global';
const VORTEX_OAUTH_TTL_MS = 10 * 60 * 1000;
const VORTEX_PENDING_LINK_TTL_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_LIMIT = 10;
const scrypt = promisify(crypto.scrypt);
const DUMMY_PASSWORD_HASH = crypto.scryptSync('not-a-real-password', 'orbit-dummy-salt', 64);
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
// The page is big, so it's compressed once at startup and revalidated by ETag.
const PAGE_BYTES = Buffer.from(PAGE);
const PAGE_ETAG = `"${crypto.createHash('sha1').update(PAGE_BYTES).digest('base64url')}"`;
// The gzip and brotli copies are different bytes under the same URL, so each
// gets its own ETag; otherwise a shared cache could hand a client a body in an
// encoding it didn't ask for.
const pageEtagFor = encoding => encoding ? `${PAGE_ETAG.slice(0, -1)}-${encoding}"` : PAGE_ETAG;
let pageEncodings = null;
function pageEncoded() {
    pageEncodings ||= {
        br: zlib.brotliCompressSync(PAGE_BYTES, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: PAGE_BYTES.length } }),
        gzip: zlib.gzipSync(PAGE_BYTES, { level: 9 })
    };
    return pageEncodings;
}

// Picks br or gzip from the request's Accept-Encoding, or null for none.
function acceptedEncoding(request) {
    const header = String(request?.headers?.['accept-encoding'] || '');
    if (/\bbr\b/.test(header)) return 'br';
    if (/\bgzip\b/.test(header)) return 'gzip';
    return null;
}

// Compresses larger JSON bodies; small ones aren't worth it.
function compressBody(request, body) {
    const bytes = Buffer.from(body);
    if (bytes.length < 1400) return { bytes, encoding: null };
    const encoding = acceptedEncoding(request);
    if (encoding === 'br') {
        return { bytes: zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }), encoding };
    }
    if (encoding === 'gzip') return { bytes: zlib.gzipSync(bytes, { level: 5 }), encoding };
    return { bytes, encoding: null };
}
// Sends the same large JSON to many viewers (like a fight replay), building and
// compressing it only once per encoding.
const sharedBodies = new WeakMap();
function sendSharedJson(response, holder, build) {
    let cached = sharedBodies.get(holder);
    if (!cached) { cached = { body: Buffer.from(build()), encoded: {} }; sharedBodies.set(holder, cached); }
    const encoding = cached.body.length < 1400 ? null : acceptedEncoding(response.req);
    if (encoding && !cached.encoded[encoding]) cached.encoded[encoding] = compressBody(response.req, cached.body).bytes;
    const bytes = encoding ? cached.encoded[encoding] : cached.body;
    response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Vary': 'Accept-Encoding',
        'Content-Length': bytes.length,
        ...(encoding ? { 'Content-Encoding': encoding } : {})
    });
    response.end(bytes);
}
const STATIC_FILES = new Map();

// Small files the PWA needs (service worker and icons), read once and cached.
function readStaticFile(pathname) {
    if (!/^\/(sw\.js|beat-worker\.js|fight-extras\.js|arena-builder\.js|back-online\.js|fonts\/permanent-marker\.woff2|icons\/orbit-(192|512|maskable-512)\.png)$/.test(pathname)) return null;
    if (!STATIC_FILES.has(pathname)) {
        try {
            STATIC_FILES.set(pathname, fs.readFileSync(path.join(__dirname, 'public', pathname.slice(1))));
        } catch (error) {
            console.error(`Could not read ${pathname}: ${error.message}`);
            return null;
        }
    }
    return STATIC_FILES.get(pathname);
}
const CHANNELS = [
    { id: 'rules', name: 'rules', topic: 'Read these before chatting. Only staff can post here.', staffPost: true },
    { id: plus.STAFF_CHANNEL_ID, name: 'staff-general', topic: 'Chat for the whole staff team.', staffOnly: true, staffRoles: STAFF_CHAT_ROLES },
    { id: plus.STAFF_PRIVATE_CHANNEL_ID, name: 'staff-private', topic: 'Private staff chat for Admins and up.', staffOnly: true, staffRoles: plus.STAFF_PRIVATE_ROLES },
    { id: 'general', name: 'general', topic: 'The place for everyday conversation.' },
    { id: 'ai-lab', name: 'ideas', topic: 'Share projects, ideas, and things you’re curious about.' },
    { id: 'off-topic', name: 'off-topic', topic: 'Games, music, and everything else.' },
    { id: plus.FORUM_CHANNEL_ID, name: 'forum', topic: 'Longer posts with tags. Replies go in each post’s thread.', forum: true },
    { id: ORBIT_VORTEX_CHANNEL_ID, name: 'vortex-global', topic: 'Live chat shared with Vortex. Connect Vortex to join in.' },
    { id: crime.JAIL_CHANNEL_ID, name: 'jail', topic: 'Prisoners can only talk here. Pay a friend’s bail, or try a jailbreak from the Prison window.' }
];

// A disk that keeps its files between updates, when there is one. With it, everything but logins
// lives there. ORBIT_DATABASE=supabase goes back to keeping the data in Supabase.
function dataVolume(environment = process.env) {
    return environment.ORBIT_DATABASE === 'supabase' ? null : environment.RAILWAY_VOLUME_MOUNT_PATH || null;
}

// Decides where the data is: on this disk (moving it there the first time), or in Supabase.
async function openStore(state) {
    const { admin } = state.supabaseClients;
    const volume = dataVolume();
    if (volume) {
        state.backups = new Backups(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
        const source = process.env.SUPABASE_DB_URL ? new PostgresSource(process.env.SUPABASE_DB_URL) : null;
        try {
            state.database = await openDatabase({
                file: path.join(volume, 'orbit.db'),
                admin: source || admin,
                backups: state.backups,
                verify: database => new SupabaseStore(database).load()
            });
            return new SupabaseStore(state.database);
        } catch (error) {
            if (!error.canStay) throw error;
            console.error(`Could not move the data to this disk, so it stays in Supabase for now: ${error.message}`);
        } finally {
            await source?.close();
        }
    } else if (process.env.ORBIT_DATABASE !== 'supabase' && await hasMoved(admin)) {
        throw new Error('This site’s data is on its Railway volume, and that volume isn’t attached. What’s in Supabase is an old copy.');
    }
    return new SupabaseStore(admin);
}

// Copies over chat files that are still only in Supabase, and makes the daily backup.
async function lookAfterDisk(state) {
    if (!state.database || state.closing) return;
    const { backend } = state.uploads;
    if (!state.database.get('files-copied') && !state.copyingFiles) {
        state.copyingFiles = backend.copyAll()
            .then(() => state.database.set('files-copied', true))
            .catch(error => console.error(`Some chat files are still to be copied: ${error.message}`))
            .finally(() => { state.copyingFiles = null; });
    }
    await state.copyingFiles;
    await state.backups.tick(state.database, {
        chatFileBytes: Math.min(backend.total, MAX_BACKED_UP_BYTES),
        first: () => backend.backUpMissing()
    });
}

function getUserStorePath(environment = process.env) {
    const dataDirectory = environment.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
    return environment.USER_STORE_PATH || path.join(dataDirectory, 'users.json');
}

function normalizeHost(value) {
    const host = String(value ?? '').trim();
    if (!host) return '0.0.0.0';
    if (/^https?:\/\//i.test(host)) {
        try {
            return new URL(host).hostname || '0.0.0.0';
        } catch {
            // Fall back to the raw value below.
        }
    }
    if (host.includes(':') && !host.startsWith('[')) {
        const lastColon = host.lastIndexOf(':');
        const suffix = host.slice(lastColon + 1);
        const prefix = host.slice(0, lastColon);
        if (/^\d+$/.test(suffix) && prefix) return prefix;
    }
    return host;
}

function resolveHost(environment = process.env) {
    return normalizeHost(environment.HOST || '0.0.0.0');
}

function resolvePort(environment = process.env) {
    const candidate = environment.PORT ?? 3000;
    if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (/^\d+$/.test(trimmed)) return Number(trimmed);
        const match = trimmed.match(/:(\d+)\)?$/);
        if (match) return Number(match[1]);
        const urlMatch = trimmed.match(/https?:\/\/[^:/]+:(\d+)/i);
        if (urlMatch) return Number(urlMatch[1]);
    }
    const value = Number(candidate);
    return Number.isInteger(value) && value > 0 && value <= 65535 ? value : 3000;
}

function normalizeEmail(value) {
    return String(value || '').normalize('NFKC').trim().toLowerCase();
}

function validEmail(email) {
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function extractMentionNames(content) {
    const mentions = new Set();
    const pattern = /(^|[^A-Za-z0-9_.-])@([A-Za-z0-9_.-]+)/g;
    let match;
    while ((match = pattern.exec(String(content || ''))) !== null) {
        mentions.add(match[2].toLowerCase());
    }
    return mentions;
}

function cleanUsername(value) {
    return String(value || '').normalize('NFKC').trim();
}

function validUsername(username) {
    return username.length >= 3 && username.length <= 24 && /^[A-Za-z0-9_.-]+$/.test(username);
}

// Sessions are keyed by a SHA-256 hash of the cookie token and saved, so a
// restart or deploy doesn't sign everyone out. Raw tokens are never stored.
const SESSION_PERSIST_INTERVAL_MS = 60 * 60 * 1000;

class SessionMap extends Map {
    constructor() {
        super();
        this.dirty = new Set();
        this.persistedSeen = new Map();
        this.onChange = null;
    }

    set(key, value) {
        super.set(key, value);
        this.markDirty(key);
        return this;
    }

    delete(key) {
        const existed = super.delete(key);
        if (existed) this.markDirty(key);
        return existed;
    }

    // Keeps the saved expiry sliding without a write on every request.
    touch(key) {
        const session = super.get(key);
        if (session && session.lastSeenAt - (this.persistedSeen.get(key) || 0) > SESSION_PERSIST_INTERVAL_MS) this.markDirty(key);
    }

    markDirty(key) {
        this.dirty.add(key);
        this.onChange?.();
    }
}

function sessionKey(token) {
    return crypto.createHash('sha256').update(`orbit-session:${token}`).digest('hex');
}

function sessionRecord(session) {
    return {
        userId: session.userId,
        name: session.name,
        createdAt: session.createdAt || null,
        lastSeenAt: session.lastSeenAt,
        userAgent: session.userAgent || ''
    };
}

function sessionFilePath(userStorePath) {
    return `${userStorePath}.sessions.json`;
}

function validSessionRecord(record, now = Date.now()) {
    return Boolean(record && typeof record.userId === 'string' && record.userId
        && Number.isFinite(record.lastSeenAt) && now - record.lastSeenAt <= SESSION_TTL_MS);
}

async function loadSessions(state, userStorePath) {
    let records = {};
    if (state.supabaseStore) {
        records = state.supabaseStore.snapshot?.sessions || {};
    } else if (userStorePath) {
        try {
            records = JSON.parse(await fs.promises.readFile(sessionFilePath(userStorePath), 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') console.error(`Could not read saved sessions: ${error.message}`);
        }
    }
    const now = Date.now();
    for (const [key, record] of Object.entries(records && typeof records === 'object' ? records : {})) {
        if (!/^[a-f0-9]{64}$/.test(key)) continue;
        if (validSessionRecord(record, now) && state.accounts.has(record.userId) && !state.accounts.get(record.userId).banned) {
            // Restored sign-ins count as offline until that person makes a request.
            Map.prototype.set.call(state.sessions, key, {
                ...sessionRecord(record),
                lastSeenAt: Math.min(record.lastSeenAt, now - 60000),
                userAgent: String(record.userAgent || '').slice(0, 200)
            });
            state.sessions.persistedSeen.set(key, record.lastSeenAt);
        } else {
            state.sessions.dirty.add(key);
        }
    }
    state.sessions.onChange = () => scheduleSessionSave(state);
    if (state.sessions.dirty.size) scheduleSessionSave(state);
}

function scheduleSessionSave(state) {
    if (state.sessionSaveTimer || state.closing) return;
    state.sessionSaveTimer = setTimeout(() => {
        state.sessionSaveTimer = null;
        void flushSessions(state);
    }, 1500);
    state.sessionSaveTimer.unref?.();
}

async function flushSessions(state) {
    clearTimeout(state.sessionSaveTimer);
    state.sessionSaveTimer = null;
    const sessions = state.sessions;
    if (!(sessions instanceof SessionMap) || !sessions.dirty.size) return;
    const keys = [...sessions.dirty];
    sessions.dirty.clear();
    try {
        if (state.supabaseStore) {
            const records = new Map();
            const removed = [];
            for (const key of keys) {
                const session = sessions.get(key);
                if (session) records.set(key, sessionRecord(session));
                else removed.push(key);
            }
            await state.supabaseStore.saveSessions(records, removed);
        } else if (state.userStorePath) {
            const all = Object.fromEntries([...sessions].map(([key, session]) => [key, sessionRecord(session)]));
            const file = sessionFilePath(state.userStorePath);
            const temporary = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify(all), { mode: 0o600 });
            fs.renameSync(temporary, file);
        } else {
            return;
        }
        for (const key of keys) {
            const session = sessions.get(key);
            if (session) sessions.persistedSeen.set(key, session.lastSeenAt);
            else sessions.persistedSeen.delete(key);
        }
    } catch (error) {
        if (error.code === 'ENOENT') return;
        for (const key of keys) sessions.dirty.add(key);
        console.error(`Could not save sign-in sessions: ${error.message}`);
        if (!state.closing) scheduleSessionSave(state);
    }
}

function createChatState() {
    return {
        accounts: new Map(),
        sessions: new SessionMap(),
        activityDirtyAccounts: new Set(),
        messages: new Map(CHANNELS.map(channel => [channel.id, []])),
        nextMessageId: 1,
        messageRevisions: new Map(CHANNELS.map(channel => [channel.id, 1])),
        typing: new Map(CHANNELS.map(channel => [channel.id, new Map()])),
        announcements: [],
        nextAnnouncementId: Date.now() * 1000,
        announcementStorePath: null,
        vortexClient: null,
        pendingVortexOAuth: new Map(),
        pendingVortexLinks: new Map(),
        vortexUserIdToAccount: new Map(),
        vortexBridge: null,
        vortexBridgeChannelId: VORTEX_BRIDGE_CHANNEL_ID,
        privateChannels: new Map(),
        reports: [],
        voiceRooms: new Map(),
        callHistory: [],
        voiceServerMutes: new Set(),
        broadcast: null,
        voiceSignals: [],
        nextVoiceSignalId: 1,
        messageStorePath: null,
        directMessages: new Map(),
        nextDirectMessageId: 1,
        authAttempts: new Map(),
        authQueue: Promise.resolve(),
        messageQueue: Promise.resolve(),
        activityTimer: null,
        userStorePath: null,
        supabaseClients: null,
        supabaseStore: null,
        extras: plus.normalizeExtras(features.createExtras()),
        extrasStorePath: null,
        extrasDirty: false,
        extrasQueue: Promise.resolve(),
        appealTokens: new Map(),
        schedulerTimer: null,
        schedulerRunning: false,
        live: { clients: new Map(), timer: null },
        pendingTotp: new Map(),
        watch: new Map(),
        linkPreviewCache: new Map(),
        previewRate: new Map(),
        spamTracker: new Map()
    };
}

async function loadAccounts(state, userStorePath, ownerBootstrapPassword) {
    state.userStorePath = state.supabaseStore ? null : userStorePath;
    let records;
    if (state.supabaseStore) {
        records = state.supabaseStore.snapshot.accounts || [];
    } else {
        let contents;
        try {
            contents = await fs.promises.readFile(userStorePath, 'utf8');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        records = contents === undefined ? [] : JSON.parse(contents);
    }
    if (!Array.isArray(records)) throw new Error(`Account store at ${userStorePath} must contain a JSON array.`);
    let migrated = false;
    for (const account of records) {
        if (!account || typeof account.username !== 'string' || typeof account.email !== 'string'
            || !validUsername(account.username) || !validEmail(account.email)
            || (!state.supabaseStore
                && (typeof account.salt !== 'string' || !/^[a-f0-9]{32}$/.test(account.salt)
                    || typeof account.passwordHash !== 'string' || !/^[a-f0-9]{128}$/.test(account.passwordHash)))) {
            throw new Error(`Account store at ${userStorePath} contains an invalid account record.`);
        }
        if (!ACCOUNT_ROLES.has(account.role)) {
            account.role = 'member';
            migrated = true;
        }
        if (account.createdAt === undefined) {
            account.createdAt = null;
            migrated = true;
        }
        if (!Number.isSafeInteger(account.announcementReadId) || account.announcementReadId < 0) {
            account.announcementReadId = 0;
            migrated = true;
        }
        if (!Array.isArray(account.blockedUsers)
            || account.blockedUsers.some(username => typeof username !== 'string')) {
            account.blockedUsers = [];
            migrated = true;
        }
        if (!account.mutedChannels || typeof account.mutedChannels !== 'object'
            || Array.isArray(account.mutedChannels)) {
            account.mutedChannels = {};
            migrated = true;
        }
        if (!account.channelReadIds || typeof account.channelReadIds !== 'object'
            || Array.isArray(account.channelReadIds)) {
            account.channelReadIds = {};
            migrated = true;
        }
        if (DEVELOPER_USERNAMES.has(account.username.toLowerCase()) && account.role !== 'developer') {
            account.role = 'developer';
            migrated = true;
        }
        if (!Number.isSafeInteger(account.messageCount) || account.messageCount < 0) {
            account.messageCount = 0;
            migrated = true;
        }
        if (!Number.isFinite(account.activeSeconds) || account.activeSeconds < 0) {
            account.activeSeconds = 0;
            migrated = true;
        }
        if (account.muted !== true && account.muted !== false) {
            account.muted = false;
            migrated = true;
        }
        if (account.mutedUntil !== null && account.mutedUntil !== undefined
            && (!Number.isFinite(account.mutedUntil) || account.mutedUntil < 0)) {
            account.mutedUntil = null;
            migrated = true;
        }
        if (account.muteUntil !== null && account.muteUntil !== undefined
            && (!Number.isFinite(account.muteUntil) || account.muteUntil < 0)) {
            account.muteUntil = null;
            migrated = true;
        }
        if (account.muteUntil === undefined) {
            account.muteUntil = null;
            migrated = true;
        }
        if (typeof account.banned !== 'boolean') {
            account.banned = false;
            migrated = true;
        }
        if (typeof account.ghosted !== 'boolean') {
            account.ghosted = false;
            migrated = true;
        }
        if (account.ghostedUntil !== null && account.ghostedUntil !== undefined
            && (!Number.isFinite(account.ghostedUntil) || account.ghostedUntil < 0)) {
            account.ghostedUntil = null;
            migrated = true;
        }
        if (!Array.isArray(account.ghostedBy) || account.ghostedBy.some(id => typeof id !== 'string')) account.ghostedBy = [];

        if (account.ghostedUntil === undefined) {
            account.ghostedUntil = null;
            migrated = true;
        }
        account.bio ??= '';
        account.avatar ??= null;
        account.avatarPos ??= null;
        account.music ??= null;
        account.status ??= 'online';
        account.banner ??= null;
        account.bgImage ??= null;
        account.decoration ??= 'none';
        account.profileEffect ??= 'none';
        if (account.profileEffect === 'discord-effect-nameplate') {
            account.profileEffect = 'none';
            migrated = true;
        }
        if (Object.hasOwn(account, 'nameplate')) {
            delete account.nameplate;
            migrated = true;
        }
        account.onboarding ??= { completed: false, steps: [], interests: [], notifications: 'mentions' };
        if (!account.vortex || typeof account.vortex !== 'object' || Array.isArray(account.vortex)) {
            account.vortex = { linked: false, userId: null, username: null, avatar: null, linkedAt: null, tokens: null };
            migrated = true;
        } else {
            account.vortex.linked = account.vortex.linked === true;
            account.vortex.userId = typeof account.vortex.userId === 'string' ? account.vortex.userId : null;
            account.vortex.username = typeof account.vortex.username === 'string' ? account.vortex.username : null;
            account.vortex.avatar = typeof account.vortex.avatar === 'string' ? account.vortex.avatar : null;
            account.vortex.linkedAt = typeof account.vortex.linkedAt === 'string' ? account.vortex.linkedAt : null;
            if (!account.vortex.tokens || typeof account.vortex.tokens !== 'object' || Array.isArray(account.vortex.tokens)) {
                account.vortex.tokens = null;
            }
            if (!account.vortex.linked) {
                account.vortex.userId = null;
                account.vortex.username = null;
                account.vortex.avatar = null;
                account.vortex.linkedAt = null;
                account.vortex.tokens = null;
            }
        }
        if (account.onboarding && typeof account.onboarding === 'object'
            && !Array.isArray(account.onboarding)) {
            if (Array.isArray(account.onboarding.steps) && account.onboarding.steps.includes('bot')) {
                account.onboarding.steps = account.onboarding.steps.filter(step => step !== 'bot');
                migrated = true;
            }
            if (Array.isArray(account.onboarding.interests) && account.onboarding.interests.includes('ai')) {
                const interests = account.onboarding.interests.filter(interest => interest !== 'ai');
                if (!interests.includes('ideas')) interests.push('ideas');
                account.onboarding.interests = interests;
                migrated = true;
            }
        }
        if (Object.hasOwn(account, 'decorationImage')) {
            delete account.decorationImage;
            migrated = true;
        }
        // Any profile field that no longer passes the checks is reset to a safe default
        // with a warning, so one bad value can never stop the whole site from starting.
        for (const [field, ok, fallback] of [
            ['avatar', value => value === null || validAvatar(value), null],
            ['banner', value => value === null || validProfileImage(value, MAX_BANNER_BYTES, MAX_BANNER_GIF_BYTES), null],
            ['bgImage', value => value === null || validProfileImage(value, MAX_BACKGROUND_BYTES, MAX_BACKGROUND_GIF_BYTES), null],
            ['music', value => value === null || validMusic(value), null],
            ['bio', value => typeof value === 'string' && value.length <= MAX_BIO_LENGTH, ''],
            ['status', value => PROFILE_STATUSES.has(value), 'online'],
            ['decoration', value => PROFILE_DECORATIONS.has(value), 'none'],
            ['profileEffect', value => PROFILE_EFFECTS.has(value), 'none'],
            ['profileBg', value => value === null || value === undefined || Boolean(parseProfileBg(value)), null],
            ['onboarding', value => validOnboarding(value), { completed: false, steps: [], interests: [], notifications: 'mentions' }]
        ]) {
            if (!ok(account[field])) {
                console.warn(`Reset an invalid ${field} on ${account.username || 'an account'} while loading accounts.`);
                account[field] = fallback;
                migrated = true;
            }
        }
        if (!Array.isArray(account.warnings) || account.warnings.some(warning =>
            !warning || typeof warning.reason !== 'string' || typeof warning.by !== 'string'
            || typeof warning.createdAt !== 'string'
        )) {
            account.warnings = [];
            migrated = true;
        }
        plus.ensureAccount(account);
        state.accounts.set(account.username.toLowerCase(), account);
    }
    if (migrated && !state.supabaseStore) await saveAccounts(state, userStorePath);
    if (migrated && state.supabaseStore) state.supabaseStore.needsSave = true;
    unblockStaff(state);

    if (ownerBootstrapPassword && !state.supabaseStore && !state.accounts.has(OWNER_USERNAME)) {
        if (ownerBootstrapPassword.length < 8 || ownerBootstrapPassword.length > 128) {
            throw new Error('OWNER_BOOTSTRAP_PASSWORD must be between 8 and 128 characters.');
        }
        if (!validUsername(OWNER_USERNAME)) throw new Error('OWNER_USERNAME is invalid.');
        const passwordDetails = await hashPassword(ownerBootstrapPassword);
        state.accounts.set(OWNER_USERNAME, {
            username: OWNER_USERNAME,
            email: `${OWNER_USERNAME}@localhost.invalid`,
            ...passwordDetails,
            bio: '',
            avatar: null,
            music: null,
            status: 'online',
            banner: null,
            bgImage: null,
            decoration: 'none',
            profileEffect: 'none',
            onboarding: { completed: false, steps: [], interests: [], notifications: 'mentions' },
            role: 'developer',
            createdAt: null,
            announcementReadId: 0,
            blockedUsers: [],
            mutedChannels: {},
            channelReadIds: {},
            messageCount: 0,
            activeSeconds: 0,
            muted: false,
            muteUntil: null,
            mutedUntil: null,
            banned: false,
            ghosted: false,
            ghostedUntil: null,
            ghostedBy: [],
            warnings: [],
            vortex: { linked: false, userId: null, username: null, avatar: null, linkedAt: null, tokens: null }
        });
        await saveAccounts(state, userStorePath);
    }
    rebuildVortexLookup(state);
}

function validAvatar(value) {
    return validProfileImage(value, MAX_AVATAR_BYTES, MAX_AVATAR_GIF_BYTES);
}

// Animated GIFs weigh more than a cropped still, so they get a bigger allowance.
function validProfileImage(value, maxBytes, gifMaxBytes = maxBytes) {
    if (typeof value !== 'string') return false;
    const match = value.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) return false;
    const encoded = match[2];
    const bytes = Buffer.from(encoded, 'base64');
    const cap = match[1] === 'gif' ? gifMaxBytes : maxBytes;
    if (bytes.length === 0 || bytes.length > cap || bytes.toString('base64') !== encoded) return false;
    if (match[1] === 'png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (match[1] === 'jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (match[1] === 'gif') return bytes.length >= 6 && (bytes.toString('ascii', 0, 6) === 'GIF89a' || bytes.toString('ascii', 0, 6) === 'GIF87a');
    return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
        && bytes.toString('ascii', 8, 12) === 'WEBP';
}

function validOnboarding(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.completed === 'boolean'
        && Array.isArray(value.steps) && value.steps.every(step => ONBOARDING_STEPS.has(step))
        && new Set(value.steps).size === value.steps.length
        && Array.isArray(value.interests) && value.interests.every(interest => ONBOARDING_INTERESTS.has(interest))
        && new Set(value.interests).size === value.interests.length
        && ONBOARDING_NOTIFICATIONS.has(value.notifications));
}

function validMusic(value) {
    if (typeof value !== 'string') return false;
    const match = value.match(/^data:audio\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i);
    if (!match) return false;
    const encoded = match[2];
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_MUSIC_BYTES || bytes.toString('base64') !== encoded) return false;
    const mime = match[1].toLowerCase();
    return ['mpeg', 'mp3', 'wav', 'ogg', 'webm', 'aac', 'm4a', 'mp4', 'x-m4a'].includes(mime);
}

function validChatImage(value) {
    if (typeof value !== 'string') return false;
    const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) return false;
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length === 0 || bytes.length > MAX_CHAT_IMAGE_BYTES || bytes.toString('base64') !== match[2]) return false;
    if (match[1] === 'png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (match[1] === 'jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
        && bytes.toString('ascii', 8, 12) === 'WEBP';
}

function messageReply(messages, replyToId, viewerUserId = null, ghosted = false) {
    if (replyToId === undefined || replyToId === null || replyToId === '') return null;
    if (!Number.isSafeInteger(replyToId) || replyToId < 1) return undefined;
    const original = messages.find(message => message.id === replyToId);
    if (!original || original.deleted || (original.recipientUserId && original.recipientUserId !== viewerUserId)) {
        return undefined;
    }
    // Quoting something you said while ghosted would show it to everyone once the ghost is over.
    if (original.ghost && !ghosted) return null;
    return {
        id: original.id,
        author: original.author,
        content: original.content,
        image: Boolean(original.image)
    };
}

// Profile pictures, banners and songs are sent as links instead of inline
// data, so lists of members stay small. A 6 MB song inlined into every
// member list is what ran the server out of memory.
const MEDIA_FIELDS = new Set(['avatar', 'banner', 'bgImage', 'music']);

function mediaVersion(value) {
    return `${value.length.toString(36)}${crypto.createHash('sha1').update(value.slice(-512)).digest('hex').slice(0, 10)}`;
}

function mediaUrl(account, field) {
    const value = account?.[field];
    if (typeof value !== 'string' || !value.startsWith('data:')) return null;
    return `/media/${encodeURIComponent(account.username.toLowerCase())}/${field}?v=${mediaVersion(value)}`;
}

// The profile editor sends back the links it was given when a picture or
// song didn't change; treat those as "keep what's there".
function keepUnchangedMedia(body) {
    if (!body || typeof body !== 'object') return body;
    for (const field of MEDIA_FIELDS) {
        if (typeof body[field] === 'string' && body[field].startsWith('/media/')) delete body[field];
    }
    return body;
}

// Decoding a big data: URL (a song can be several MB) on every request stalls the whole server, so
// decoded files stay in a small memory cache: most recently used kept, oldest dropped past the cap.
const DECODED_MEDIA_CACHE_BYTES = 48 * 1024 * 1024;
function decodedMedia(state, id, value, typePattern) {
    if (typeof value !== 'string' || !value.startsWith('data:')) return null;
    const cache = state.decodedMedia ||= { entries: new Map(), bytes: 0 };
    const hit = cache.entries.get(id);
    if (hit && hit.value === value) {
        cache.entries.delete(id);
        cache.entries.set(id, hit);
        return hit;
    }
    const comma = value.indexOf(',');
    const header = /^([a-z]+\/[a-z0-9.+-]+);base64$/.exec(comma > 5 ? value.slice(5, comma) : '');
    if (!header || !typePattern.test(header[1])) return null;
    if (hit) {
        cache.entries.delete(id);
        cache.bytes -= hit.bytes.length;
    }
    const entry = { value, type: header[1], bytes: Buffer.from(value.slice(comma + 1), 'base64') };
    cache.entries.set(id, entry);
    cache.bytes += entry.bytes.length;
    for (const [oldId, old] of cache.entries) {
        if (cache.bytes <= DECODED_MEDIA_CACHE_BYTES || cache.entries.size <= 1) break;
        cache.entries.delete(oldId);
        cache.bytes -= old.bytes.length;
    }
    return entry;
}

function serveAccountMedia(state, request, response, pathname) {
    const match = pathname.match(/^\/media\/([^/]{1,80})\/(avatar|banner|bgImage|music)$/);
    if (!match || !['GET', 'HEAD'].includes(request.method)) return false;
    let key;
    try {
        key = decodeURIComponent(match[1]).toLowerCase();
    } catch {
        key = '';
    }
    const account = state.accounts.get(key);
    const value = account && !account.banned ? account[match[2]] : null;
    const media = decodedMedia(state, `account:${key}:${match[2]}`, value, /^/);
    if (!media) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end('Not found');
        return true;
    }
    const bytes = media.bytes;
    response.writeHead(200, {
        'Content-Type': media.type,
        'Content-Length': bytes.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Accept-Ranges': 'none'
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
    return true;
}

// The profile-music visualizer: how the border around someone's picture moves to their song.
const MUSIC_VIZ_STYLES = ['pulse', 'bars', 'wave', 'orbit', 'flame', 'spikes', 'aurora', 'lightning', 'stardust', 'neon'];
const MUSIC_VIZ_INTENSITIES = ['low', 'medium', 'high'];
const MUSIC_VIZ_PLACEMENTS = ['avatar', 'card', 'both'];
const MUSIC_VIZ_PALETTES = ['accent', 'rainbow', 'fire', 'ice', 'neon', 'blood', 'gold', 'sunset', 'toxic', 'vapor', 'ocean', 'custom'];
function parseMusicViz(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!MUSIC_VIZ_STYLES.includes(value.style) || !MUSIC_VIZ_PALETTES.includes(value.palette)) return null;
    const hex = color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);
    if (value.placement !== undefined && !MUSIC_VIZ_PLACEMENTS.includes(value.placement)) return null;
    if (value.intensity !== undefined && !MUSIC_VIZ_INTENSITIES.includes(value.intensity)) return null;
    if (value.beatFx !== undefined && typeof value.beatFx !== 'boolean') return null;
    // "Sync to song": pulses follow a beat map worked out from the whole song (on unless turned off).
    if (value.sync !== undefined && typeof value.sync !== 'boolean') return null;
    if (value.palette === 'custom' && !(Array.isArray(value.colors) && value.colors.length === 2 && value.colors.every(hex))) return null;
    return { style: value.style, palette: value.palette, placement: value.placement || 'avatar', intensity: value.intensity || 'medium', beatFx: value.beatFx !== false, sync: value.sync !== false, colors: value.palette === 'custom' ? value.colors.map(color => color.toLowerCase()) : null };
}

// The color behind a profile: one color, or two with the angle the gradient runs at.
function parseProfileBg(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { colors, angle = 180 } = value;
    if (!Array.isArray(colors) || colors.length < 1 || colors.length > 2
        || !colors.every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))) return null;
    if (!Number.isInteger(angle) || angle < 0 || angle > 359) return null;
    return { colors: colors.map(color => color.toLowerCase()), angle };
}

// Other people never see "invisible": to them you look like an ordinary offline member.
function publicProfile(account, self = false) {
    return {
        username: account.username,
        bio: account.bio,
        avatar: mediaUrl(account, 'avatar'),
        avatarPos: account.avatarPos || null,
        music: mediaUrl(account, 'music'),
        status: account.status === 'invisible' && !self ? 'online' : account.status,
        role: account.role || 'member',
        banner: mediaUrl(account, 'banner'),
        decoration: account.decoration || 'none',
        profileEffect: account.profileEffect || 'none',
        memberGlow: account.memberGlow || null,
        musicViz: account.musicViz || null,
        profileBg: account.profileBg || null,
        bgImage: mediaUrl(account, 'bgImage'),
        nickname: account.nickname || '',
        timezone: account.timezone || null,
        birthday: account.birthday || null,
        nowListening: account.nowListening || '',
        mood: activeMood(account),
        lastfm: account.lastfmUser || '',
        nowPlaying: currentNowPlaying(account),
        showcase: account.showcase || null,
        kudos: {
            count: account.kudos?.count || 0,
            recent: (account.kudos?.recent || []).slice(-5).reverse()
        },
        progress: features.progressSummary(account),
        createdAt: account.createdAt || null,
        ...plusFields(account),
        ...(currentState ? fun.profileFields(currentState, account) : {}),
        ...(currentState ? { nexus: nexus.profileFields(account, currentState) } : {})
    };
}

function plusFields(account) {
    const fields = plus.profileFields(account, currentExtras);
    return currentState?.extras?.plus ? { ...fields, ...clubs.profileFields(currentState, account, fields.achievements) } : fields;
}

// publicProfile has no state argument; the plus fields only need the role list.
let currentExtras = null;
let currentLastfm = null;
let currentState = null;
// What members are playing in Orbit's own SoundCloud player: userId -> track.
const sitePlaying = new Map();
const SITE_PLAYING_TTL_MS = 150 * 1000;
const SOUNDCLOUD_URL = /^https:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/[^\s"'<>]{1,400}$/;
const AUDIUS_URL = /^https:\/\/audius\.co\/[^\s"'<>]{1,300}$/;

// The site player wins over Last.fm; both only count while fresh.
function currentNowPlaying(account) {
    const entry = sitePlaying.get(account.username.toLowerCase());
    if (entry && Date.now() - entry.at < SITE_PLAYING_TTL_MS) {
        return entry.source === 'audius'
            ? { track: entry.track, artist: entry.artist, url: entry.url, source: 'audius', id: entry.id, stream: audiusStreamUrl(entry.id) }
            : { track: entry.track, artist: entry.artist, url: entry.url, source: 'soundcloud' };
    }
    const lastfm = currentLastfm?.current(account.lastfmUser);
    return lastfm ? { ...lastfm, source: 'lastfm' } : null;
}

const MOOD_TEXT_LENGTH = 60;
const MOOD_CLEAR_MINUTES = new Set([0, 30, 60, 240, 1440, 10080]);

// A mood is an emoji and/or a short line, like a custom status. It can clear itself.
function activeMood(account) {
    const mood = account.mood;
    if (!mood || typeof mood !== 'object') return null;
    if (mood.expiresAt && Date.parse(mood.expiresAt) <= Date.now()) return null;
    if (!mood.emoji && !mood.text) return null;
    return { emoji: mood.emoji || '', text: mood.text || '', expiresAt: mood.expiresAt || null };
}

// Returns { mood } (null clears it) or { error }.
function parseMood(value) {
    if (value === null) return { mood: null };
    if (!value || typeof value !== 'object') return { error: 'Choose a mood.' };
    const emoji = typeof value.emoji === 'string' ? value.emoji.trim() : '';
    if (emoji && (emoji.length > 16 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(emoji) || /[\p{L}\p{N}<>]/u.test(emoji))) {
        return { error: 'Pick one emoji for your mood.' };
    }
    const text = features.cleanDisplayText(typeof value.text === 'string' ? value.text : '', MOOD_TEXT_LENGTH);
    if (text === null) return { error: `Moods can be up to ${MOOD_TEXT_LENGTH} characters.` };
    const minutes = Number(value.clearAfter ?? 0);
    if (!MOOD_CLEAR_MINUTES.has(minutes)) return { error: 'Choose when your mood clears.' };
    if (!emoji && !text) return { mood: null };
    return { mood: { emoji, text, expiresAt: minutes ? new Date(Date.now() + minutes * 60000).toISOString() : null } };
}

function memberDirectoryProfile(account) {
    const { music, banner, bgImage, profileBg, showcase, showcasePins, kudos, birthday, achievements, invitesCount, anthem, guestbookCount, ...profile } = publicProfile(account);
    return profile;
}

function compareMembersByRole(a, b) {
    return roleRank(a.role) - roleRank(b.role)
        || a.username.localeCompare(b.username);
}

function accountIsMuted(account, now = Date.now()) {
    return Boolean(account.muted || account.muteUntil > now || account.mutedUntil > now);
}

function accountIsGhosted(account, now = Date.now()) {
    return account.ghosted && (!account.ghostedUntil || account.ghostedUntil > now);
}

// Ghosting is secret. Only the person who did it can tell, plus the site's owner, who is
// also the only one who can read the messages. `by` is who ghosted them (empty on older ones).
function knowsGhost(viewerId, by = []) {
    return features.readsGhosts(viewerId) || by.includes(viewerId);
}

function seesGhosted(state, viewer, account, now = Date.now()) {
    return Boolean(accountIsGhosted(account, now) && knowsGhost(viewer.username.toLowerCase(), account.ghostedBy));
}

// Whether anyone has a page open right now (the same rule as the member list).
function activeUserIds(state, now = Date.now()) {
    return new Set([...state.sessions.values()].filter(item => now - item.lastSeenAt < 45000).map(item => item.userId));
}

// The status other people see: offline when they're away from the site or invisible.
function visibleStatus(account, active) {
    return account.status === 'invisible' || !active.has(account.username.toLowerCase()) ? 'offline' : account.status || 'online';
}

// Nobody can block staff, so anyone on staff comes off everyone's block list.
function unblockStaff(state) {
    for (const account of state.accounts.values()) {
        if (!account.blockedUsers?.length) continue;
        const kept = account.blockedUsers.filter(id => !STAFF_ROLES.has(state.accounts.get(id)?.role));
        if (kept.length !== account.blockedUsers.length) account.blockedUsers = kept;
    }
}

function adminAccount(account, state, viewer) {
    const now = Date.now();
    return {
        ...publicProfile(account),
        email: account.email,
        createdAt: account.createdAt,
        messageCount: account.messageCount,
        activeSeconds: Math.floor(account.activeSeconds),
        muteUntil: account.muteUntil,
        mutedUntil: account.mutedUntil,
        muted: account.muted || account.muteUntil > now,
        banned: account.banned,
        ghosted: seesGhosted(state, viewer, account, now),
        warnings: account.warnings,
        // Owners see every role they gave, including ones the member hid.
        customRoles: plus.allMemberCustomRoles(account, currentExtras)
    };
}

// The list in Developer/Owner tools: only what the panel shows (the full profile
// is fetched when someone opens Edit profile), so it stays small with many members.
function adminListAccount(account, state, viewer) {
    const now = Date.now();
    return {
        username: account.username,
        nickname: account.nickname || '',
        avatar: mediaUrl(account, 'avatar'),
        role: account.role || 'member',
        status: account.status === 'invisible' ? 'online' : account.status,
        email: account.email,
        createdAt: account.createdAt,
        messageCount: account.messageCount,
        xp: Math.max(0, Math.floor(Number(account.xp) || 0)),
        activeSeconds: Math.floor(account.activeSeconds),
        muteUntil: account.muteUntil,
        mutedUntil: account.mutedUntil,
        muted: account.muted || account.muteUntil > now,
        banned: account.banned,
        ghosted: seesGhosted(state, viewer, account, now),
        warnings: account.warnings,
        customRoles: plus.allMemberCustomRoles(account, currentExtras)
    };
}

function staffAccount(account, state, viewer, { warnings = false } = {}) {
    const now = Date.now();
    return {
        username: account.username,
        avatar: mediaUrl(account, 'avatar'),
        role: account.role || 'member',
        muted: account.muted || account.muteUntil > now,
        muteUntil: account.muteUntil,
        mutedUntil: account.mutedUntil,
        ghosted: seesGhosted(state, viewer, account, now),
        banned: account.banned,
        warningCount: account.warnings.length,
        // Admins and up see the actual warning reasons, not just the count.
        ...(warnings ? { warnings: account.warnings } : {}),
        customRoles: plus.allMemberCustomRoles(account, currentExtras)
    };
}

// Device and network notes for alt detection are saved in small batches.
function queueAltSave(state, userId, userStorePath) {
    state.altDirty ||= new Set();
    state.altDirty.add(userId);
    if (state.altSaveTimer) return;
    state.altSaveTimer = setTimeout(() => {
        state.altSaveTimer = null;
        const keys = [...state.altDirty];
        state.altDirty.clear();
        withAuthLock(state, () => saveAccounts(state, userStorePath, keys))
            .catch(error => console.error(`Could not save alt signals: ${error.message}`));
    }, 5000);
    state.altSaveTimer.unref?.();
}

function trackActivity(state, session, now = Date.now()) {
    const account = state.accounts.get(session.userId);
    if (!account) return;
    if (session.lastActiveAt) {
        account.activeSeconds += Math.min(Math.max(0, now - session.lastActiveAt), 30000) / 1000;
    }
    session.lastActiveAt = now;
    session.lastSeenAt = now;
    state.activityDirty = true;
    state.activityDirtyAccounts.add(account.username.toLowerCase());
}

function persistActivity(state) {
    if (!state.activityDirty || (!state.userStorePath && !state.supabaseStore)) return Promise.resolve();
    state.activityDirty = false;
    const dirtyAccountKeys = [...state.activityDirtyAccounts];
    state.activityDirtyAccounts.clear();
    const saving = withAuthLock(state, () => state.supabaseStore
        ? state.supabaseStore.saveAccountActivity(dirtyAccountKeys
            .map(key => state.accounts.get(key))
            .filter(Boolean))
        : saveAccounts(state, state.userStorePath));
    state.activitySave = saving.catch(error => {
            state.activityDirty = true;
            dirtyAccountKeys.forEach(key => state.activityDirtyAccounts.add(key));
            console.error(`Could not save account activity: ${error.message}`);
            throw error;
        });
    return state.activitySave;
}

const ACTIVITY_SAVE_DELAY_MS = 4000;

function scheduleActivitySave(state) {
    if (state.activitySaveTimer) return;
    state.activitySaveTimer = setTimeout(() => {
        state.activitySaveTimer = null;
        persistActivity(state).catch(() => {});
    }, state.activitySaveDelayMs ?? ACTIVITY_SAVE_DELAY_MS);
    state.activitySaveTimer.unref?.();
}

// What's unread in each channel this member can see.
function unreadChannels(state, account) {
    const userId = account.username.toLowerCase();
    return [...CHANNELS, ...state.privateChannels.values()]
        .filter(channel => canAccessChannel(state, channel.id, userId))
        .map(channel => {
            const afterId = Number(account.channelReadIds?.[channel.id] || 0);
            // Messages are in id order, so only walk back from the end to what you've read
            // (at most UNREAD_SCAN_LIMIT), instead of scanning the whole history every time.
            const history = state.messages.get(channel.id) || [];
            const unread = [];
            for (let index = history.length - 1, scanned = 0; index >= 0 && scanned < UNREAD_SCAN_LIMIT; index -= 1, scanned += 1) {
                const message = history[index];
                if (message.id <= afterId) break;
                if (message.author.toLowerCase() !== userId && !message.deleted
                    && (!message.recipientUserId || message.recipientUserId === userId)
                    && !isBlockedByViewer(state, userId, message)) unread.push(message);
            }
            unread.reverse();
            const mentioned = unread.filter(message =>
                plus.mentionsAccount(state.extras, message.content, account)
                || String(message.replyTo?.author || '').toLowerCase() === userId);
            return {
                id: channel.id,
                count: unread.length,
                mentions: mentioned.length,
                firstMessageId: unread[0]?.id || 0,
                firstMentionId: mentioned[0]?.id || 0,
                readId: afterId,
                muted: account.mutedChannels?.[channel.id] === true,
                notify: features.NOTIFY_LEVELS.has(account.channelNotify?.[channel.id])
                    ? account.channelNotify[channel.id] : 'default'
            };
        });
}

// Who this member can see typing in a channel. Staff see real names during a body swap.
function typingNames(state, account, channelId) {
    const channelTyping = state.typing.get(channelId);
    if (!channelTyping?.size) return [];
    const now = Date.now(), viewer = account.username.toLowerCase();
    for (const [userId, expiresAt] of channelTyping) if (expiresAt <= now) channelTyping.delete(userId);
    return [...channelTyping.keys()]
        .filter(userId => userId !== viewer && !account.blockedUsers.includes(userId))
        .map(userId => STAFF_ROLES.has(account.role) ? state.accounts.get(userId)?.username
            : swap.typingName(state, userId, isPublicChatChannel(state, getChannel(state, channelId))))
        .filter(Boolean);
}

async function markMessageCount(state, account, message = null) {
    account.messageCount += 1;
    const unlocked = message ? plus.progressAfterMessage(state, account, message) : [];
    state.activityDirty = true;
    state.activityDirtyAccounts.add(account.username.toLowerCase());
    // Saved in the background a few seconds later, together with everyone else's
    // changes. Saving on every message made each send queue a write of every
    // active member, which slowed chat down as more people came online. A failed
    // save marks the account dirty again and the next save retries it.
    scheduleActivitySave(state);
    return unlocked;
}

async function saveAccounts(state, userStorePath, onlyKeys = null) {
    if (state.supabaseStore) {
        return onlyKeys ? state.supabaseStore.saveAccountsFor(state, onlyKeys) : state.supabaseStore.saveAccounts(state);
    }
    const directory = path.dirname(userStorePath);
    const temporaryPath = `${userStorePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(temporaryPath, JSON.stringify([...state.accounts.values()]), {
            encoding: 'utf8',
            mode: 0o600
        });
        await fs.promises.rename(temporaryPath, userStorePath);
        await fs.promises.chmod(userStorePath, 0o600);
    } catch (error) {
        await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
        error.statusCode ||= 500;
        throw error;
    }
}

async function loadAnnouncements(state, userStorePath) {
    if (state.supabaseStore) {
        const records = state.supabaseStore.snapshot.announcements || [];
        if (!Array.isArray(records) || records.some(announcement =>
            !announcement || !Number.isSafeInteger(announcement.id) || announcement.id < 1
            || typeof announcement.title !== 'string' || announcement.title.length < 1
            || announcement.title.length > MAX_ANNOUNCEMENT_TITLE_LENGTH
            || typeof announcement.body !== 'string' || announcement.body.length < 1
            || announcement.body.length > MAX_ANNOUNCEMENT_BODY_LENGTH
            || (announcement.image != null && !validProfileImage(announcement.image, MAX_ANNOUNCEMENT_IMAGE_BYTES))
            || !ANNOUNCEMENT_CATEGORIES.has(announcement.category || 'update')
            || typeof announcement.author !== 'string' || typeof announcement.createdAt !== 'string'
        )) {
            throw new Error('Supabase app data contains invalid announcements.');
        }
        state.announcements = records.sort((a, b) => a.id - b.id).slice(-MAX_ANNOUNCEMENTS);
        state.nextAnnouncementId = Math.max(
            state.nextAnnouncementId,
            ...state.announcements.map(announcement => announcement.id + 1)
        );
        if (records.length !== state.announcements.length) state.supabaseStore.needsSave = true;
        return;
    }
    const announcementStorePath = `${userStorePath}.announcements.json`;
    state.announcementStorePath = announcementStorePath;
    let contents;
    try {
        contents = await fs.promises.readFile(announcementStorePath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    if (contents === undefined) return;
    const records = JSON.parse(contents);
    if (!Array.isArray(records) || records.some(announcement =>
        !announcement || !Number.isSafeInteger(announcement.id) || announcement.id < 1
        || typeof announcement.title !== 'string' || announcement.title.length < 1
        || announcement.title.length > MAX_ANNOUNCEMENT_TITLE_LENGTH
        || typeof announcement.body !== 'string' || announcement.body.length < 1
        || announcement.body.length > MAX_ANNOUNCEMENT_BODY_LENGTH
        || (announcement.image != null && !validProfileImage(announcement.image, MAX_ANNOUNCEMENT_IMAGE_BYTES))
        || !ANNOUNCEMENT_CATEGORIES.has(announcement.category || 'update')
        || typeof announcement.author !== 'string' || typeof announcement.createdAt !== 'string'
    )) {
        throw new Error(`Announcement store at ${announcementStorePath} contains invalid data.`);
    }
    state.announcements = records.sort((a, b) => a.id - b.id).slice(-MAX_ANNOUNCEMENTS);
    state.nextAnnouncementId = Math.max(
        state.nextAnnouncementId,
        ...state.announcements.map(announcement => announcement.id + 1)
    );
}

async function saveAnnouncements(state) {
    if (state.supabaseStore) return state.supabaseStore.saveAnnouncements(state);
    const announcementStorePath = state.announcementStorePath;
    if (!announcementStorePath) throw new Error('Announcement store path is not configured.');
    const directory = path.dirname(announcementStorePath);
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${announcementStorePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        await fs.promises.writeFile(temporaryPath, JSON.stringify(state.announcements, null, 2), {
            encoding: 'utf8',
            mode: 0o600
        });
        await fs.promises.rename(temporaryPath, announcementStorePath);
        await fs.promises.chmod(announcementStorePath, 0o600);
    } catch (error) {
        await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
        error.statusCode ||= 500;
        throw error;
    }
}

function validStoredMessage(message) {
    const validBase = message && Number.isSafeInteger(message.id) && message.id > 0
        && typeof message.author === 'string' && typeof message.content === 'string'
        && typeof message.createdAt === 'string' && typeof message.kind === 'string';
    if (!validBase) return false;
    if (message.kind === 'poll') {
        return message.poll && Array.isArray(message.poll.options)
            && message.poll.options.length >= 2 && message.poll.options.length <= MAX_POLL_OPTIONS
            && message.poll.options.every(option => option && typeof option.text === 'string'
                && option.text.length <= 100 && Array.isArray(option.votes)
                && option.votes.every(voter => typeof voter === 'string'))
            && typeof message.poll.closed === 'boolean';
    }
    if (message.kind === 'event') {
        return message.event && typeof message.event.startsAt === 'string'
            && Number.isFinite(Date.parse(message.event.startsAt))
            && typeof message.event.details === 'string';
    }
    return true;
}

async function loadMessages(state, userStorePath) {
    if (state.supabaseStore) {
        const stored = state.supabaseStore.snapshot;
        if (!stored.messages || typeof stored.messages !== 'object' || Array.isArray(stored.messages)
            || !stored.directMessages || typeof stored.directMessages !== 'object' || Array.isArray(stored.directMessages)
            || !Array.isArray(stored.privateChannels || []) || !Array.isArray(stored.reports || [])) {
            throw new Error('Supabase app data contains invalid message data.');
        }
        return loadStoredMessages(state, stored);
    }
    const messageStorePath = `${userStorePath}.messages.json`;
    state.messageStorePath = messageStorePath;
    let contents;
    try {
        contents = await fs.promises.readFile(messageStorePath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    if (contents === undefined) return;
    const stored = JSON.parse(contents);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)
        || !stored.messages || typeof stored.messages !== 'object' || Array.isArray(stored.messages)
        || !stored.directMessages || typeof stored.directMessages !== 'object' || Array.isArray(stored.directMessages)
        || !Array.isArray(stored.privateChannels) || !Array.isArray(stored.reports)) {
        throw new Error(`Message store at ${messageStorePath} contains invalid data.`);
    }
    return loadStoredMessages(state, stored, messageStorePath);
}

function loadStoredMessages(state, stored, messageStorePath = 'Supabase app data') {
    if (stored.privateChannels.filter(channel => !channel?.court).length > MAX_PRIVATE_CHANNELS
        || stored.privateChannels.filter(channel => channel?.court).length > court.MAX_COURTROOMS) {
        throw new Error(`Message store at ${messageStorePath} contains too many private channels.`);
    }
    for (const channel of stored.privateChannels) {
        if (!channel || typeof channel.id !== 'string' || !/^private-[a-f0-9]{12}$/.test(channel.id)
            || typeof channel.name !== 'string' || typeof channel.topic !== 'string'
            || (channel.owner !== null && typeof channel.owner !== 'string') || !Array.isArray(channel.members)
            || channel.members.some(member => typeof member !== 'string')) {
            throw new Error(`Message store at ${messageStorePath} contains an invalid private channel.`);
        }
        state.privateChannels.set(channel.id, channel);
        state.messages.set(channel.id, []);
        state.messageRevisions.set(channel.id, 1);
        state.typing.set(channel.id, new Map());
    }
    let migratedBotMessages = false;
    const migrateBotMessages = messages => messages.map(message => {
        if (message.kind === 'bot') {
            message.author = 'System';
            message.kind = 'system';
            migratedBotMessages = true;
        }
        return message;
    });
    for (const channel of [...CHANNELS, ...state.privateChannels.values()]) {
        const messages = stored.messages[channel.id] || [];
        if (!Array.isArray(messages) || messages.some(message =>
            !validStoredMessage(message) || message.channelId !== channel.id
        )) {
            throw new Error(`Message store at ${messageStorePath} contains invalid messages for ${channel.id}.`);
        }
        const retainedMessages = messages.slice(-MESSAGE_HISTORY_LIMIT);
        if (state.supabaseStore && (messages.length !== retainedMessages.length)) {
            state.supabaseStore.needsSave = true;
        }
        state.messages.set(channel.id, migrateBotMessages(retainedMessages));
        state.messageRevisions.set(channel.id, Math.max(
            1,
            ...messages.map(message => Number.isSafeInteger(message.revision) ? message.revision + 1 : 1)
        ));
    }
    for (const [key, messages] of Object.entries(stored.directMessages)) {
        if (!/^[a-z0-9_.-]+:[a-z0-9_.-]+$/.test(key) || !Array.isArray(messages)
            || messages.some(message => !validStoredMessage(message))) {
            throw new Error(`Message store at ${messageStorePath} contains invalid direct messages.`);
        }
        const retainedMessages = messages.slice(-MESSAGE_HISTORY_LIMIT);
        if (state.supabaseStore && messages.length !== retainedMessages.length) {
            state.supabaseStore.needsSave = true;
        }
        state.directMessages.set(key, migrateBotMessages(retainedMessages));
    }
    if (migratedBotMessages && state.supabaseStore) state.supabaseStore.needsSave = true;
    if (stored.reports.length > MAX_REPORTS || stored.reports.some(report => !report || !Number.isSafeInteger(report.id)
        || typeof report.channelId !== 'string' || !Number.isSafeInteger(report.messageId)
        || typeof report.reporter !== 'string' || typeof report.reason !== 'string'
        || !['open', 'resolved', 'dismissed'].includes(report.status))) {
        throw new Error(`Message store at ${messageStorePath} contains invalid reports.`);
    }
    state.reports = stored.reports;
    const allMessages = [...state.messages.values(), ...state.directMessages.values()].flat();
    state.nextMessageId = allMessages.reduce((latest, message) => Math.max(latest, message.id + 1), 1);
    state.nextDirectMessageId = [...state.directMessages.values()].flat()
        .reduce((latest, message) => Math.max(latest, message.id + 1), 1);
    if (migratedBotMessages && !state.supabaseStore) return saveMessages(state);
}

function saveMessages(state, changes) {
    const save = async () => {
        if (state.supabaseStore) return state.supabaseStore.saveMessages(state, changes);
        if (!state.messageStorePath) throw new Error('Message store path is not configured.');
        const stored = {
            messages: Object.fromEntries(state.messages),
            directMessages: Object.fromEntries(state.directMessages),
            privateChannels: [...state.privateChannels.values()],
            reports: state.reports
        };
        const directory = path.dirname(state.messageStorePath);
        const temporaryPath = `${state.messageStorePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(temporaryPath, JSON.stringify(stored), {
                encoding: 'utf8',
                mode: 0o600
            });
            await fs.promises.rename(temporaryPath, state.messageStorePath);
            await fs.promises.chmod(state.messageStorePath, 0o600);
        } catch (error) {
            await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
            error.statusCode ||= 500;
            throw error;
        }
    };
    const result = (state.messageQueue || Promise.resolve()).then(save).then(value => {
        plus.notifyChanges(state, changes);
        return value;
    });
    state.messageQueue = result.catch(() => {});
    return result;
}

async function loadExtras(state, userStorePath) {
    if (state.supabaseStore) {
        state.extras = plus.normalizeExtras(features.normalizeExtras(state.supabaseStore.snapshot.extras), state.supabaseStore.snapshot.extras);
        return;
    }
    state.extrasStorePath = `${userStorePath}.extras.json`;
    let contents;
    try {
        contents = await fs.promises.readFile(state.extrasStorePath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const raw = contents === undefined ? null : JSON.parse(contents);
    state.extras = plus.normalizeExtras(features.normalizeExtras(raw), raw);
}

// Saves that pile up while one is running merge into a single next save (it writes the latest state,
// which includes every change made while waiting), so a burst of actions doesn't queue a save each.
function saveExtras(state) {
    if (state.extrasPending) return state.extrasPending;
    const save = async () => {
        state.extrasPending = null;
        state.extrasDirty = false;
        if (state.supabaseStore) return state.supabaseStore.saveExtras(state);
        if (!state.extrasStorePath) return;
        const directory = path.dirname(state.extrasStorePath);
        const temporaryPath = `${state.extrasStorePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(temporaryPath, JSON.stringify(state.extras), { encoding: 'utf8', mode: 0o600 });
            await fs.promises.rename(temporaryPath, state.extrasStorePath);
            await fs.promises.chmod(state.extrasStorePath, 0o600);
        } catch (error) {
            await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
            state.extrasDirty = true;
            error.statusCode ||= 500;
            throw error;
        }
    };
    const result = state.extrasQueue.then(save);
    state.extrasPending = result;
    state.extrasQueue = result.catch(() => {});
    return result;
}

function recordStat(state, details) {
    features.recordStat(state.extras, details);
    toolkit.countMessage(state, details);
    state.extrasDirty = true;
}

// Creates a channel message, saves it, and rolls back on failure. Used by the
// scheduler and the community features; the chat routes keep their own flow.
async function postChannelMessage(state, channelId, author, content, kind = 'user', fields = {}) {
    const channelMessages = state.messages.get(channelId);
    if (!channelMessages) throw new Error(`Unknown channel ${channelId}.`);
    const previousMessages = [...channelMessages];
    const previousNextMessageId = state.nextMessageId;
    const previousRevision = state.messageRevisions.get(channelId);
    const evictedMessage = channelMessages.length >= MESSAGE_HISTORY_LIMIT ? channelMessages[0] : null;
    const message = createMessage(state, channelId, author, content, kind);
    Object.assign(message, fields);
    try {
        await saveMessages(state, {
            messages: [message],
            removedMessages: evictedMessage ? [{ channelId, id: evictedMessage.id }] : []
        });
    } catch (error) {
        channelMessages.splice(0, channelMessages.length, ...previousMessages);
        state.nextMessageId = previousNextMessageId;
        state.messageRevisions.set(channelId, previousRevision);
        throw error;
    }
    return message;
}

async function saveTouchedMessage(state, message) {
    touchMessage(state, message);
    await saveMessages(state, { messages: [message] });
}

// An ordinary channel everyone can read: not private, not staff-only, not a courtroom, not Vortex.
function isPublicChatChannel(state, channel) {
    return Boolean(channel) && !state.privateChannels.has(channel.id) && !channel.staffPost && !channel.court
        && ![ORBIT_VORTEX_CHANNEL_ID, plus.STAFF_CHANNEL_ID, plus.STAFF_PRIVATE_CHANNEL_ID].includes(channel.id);
}

function maintenanceBlocks(state, account) {
    const maintenance = state.extras.settings.maintenance;
    return Boolean(maintenance.enabled && maintenance.lockChat && !STAFF_ROLES.has(account?.role));
}

// Runs auto-moderation for a message. On a spam trip it mutes the sender,
// posts a notice where it happened and writes the audit log.
async function applyAutomod(state, account, content, channelId = null) {
    const verdict = plus.automodCheck(state, account, content);
    if (!verdict) return null;
    if (verdict.mute) {
        const until = Date.now() + verdict.mute * 60000;
        try {
            await updateAccountFields(state, account, { muteUntil: until }, state.userStorePath);
        } catch (error) {
            console.error(`Could not save auto-mute: ${error.message}`);
        }
        if (channelId && state.messages.has(channelId)) {
            await postChannelMessage(state, channelId, 'System',
                `${account.username} was muted for ${verdict.mute} minutes for sending messages too quickly.`, 'system')
                .catch(error => console.error(`Could not post auto-mute notice: ${error.message}`));
        }
    }
    plus.recordAudit(state, {
        actor: 'Auto-mod',
        action: `automod.${verdict.rule}`,
        target: account.username,
        details: verdict.mute ? `Muted for ${verdict.mute} minutes` : String(content || '').slice(0, 120)
    });
    return verdict;
}

function maintenanceStatus(state) {
    const { enabled, message, lockChat, startedAt } = state.extras.settings.maintenance;
    return enabled ? { enabled: true, message: message || 'Orbit is being updated. Back shortly.', lockChat: Boolean(lockChat), startedAt } : { enabled: false };
}

function birthdayMatches(birthday, now) {
    if (!birthday) return false;
    const today = features.dayKey(now, 'UTC').slice(5);
    if (birthday === today) return true;
    // Leap-day birthdays are celebrated on Feb 28 in other years.
    const year = new Date(now).getUTCFullYear();
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return birthday === '02-29' && !leap && today === '02-28';
}

function channelDisplayName(state, channelId) {
    return getChannel(state, channelId)?.name || channelId;
}

// Runs time-based community work: scheduled messages and announcements,
// event reminders, poll and trivia deadlines, birthdays, question of the day
// and periodic analytics saves. Safe to call often; overlapping runs are skipped.
async function runScheduledWork(state, now = Date.now()) {
    if (state.schedulerRunning) return;
    state.schedulerRunning = true;
    let extrasChanged = false;
    try {
        const scheduled = state.extras.scheduled;

        for (const item of [...scheduled.messages]) {
            if (Date.parse(item.sendAt) > now) continue;
            scheduled.messages = scheduled.messages.filter(entry => entry.id !== item.id);
            extrasChanged = true;
            const account = state.accounts.get(item.userId);
            if (!account || account.banned || accountIsMuted(account, now) || maintenanceBlocks(state, account)) continue;
            try {
                if (item.channelId) {
                    if (!getChannel(state, item.channelId) || !canAccessChannel(state, item.channelId, item.userId)
                        || item.channelId === ORBIT_VORTEX_CHANNEL_ID
                        || (getChannel(state, item.channelId).staffPost && !STAFF_ROLES.has(account.role))) continue;
                    await postChannelMessage(state, item.channelId, account.username, item.content, 'user', {
                        image: null, replyTo: null, scheduled: true
                    });
                    recordStat(state, { kind: 'message', userId: item.userId, channelId: item.channelId, now });
                } else if (item.recipientId) {
                    const recipient = state.accounts.get(item.recipientId);
                    if (!recipient || recipient.banned
                        || account.blockedUsers.includes(item.recipientId)
                        || recipient.blockedUsers.includes(item.userId)) continue;
                    const key = directMessageKey(item.userId, item.recipientId);
                    const conversation = state.directMessages.get(key) || [];
                    const message = {
                        id: state.nextDirectMessageId++, author: account.username, content: item.content,
                        image: null, replyTo: null, kind: 'user', scheduled: true,
                        createdAt: new Date(now).toISOString(), senderId: item.userId, recipientId: item.recipientId,
                        ...(accountIsGhosted(account, now) ? { ghost: true, ghostedBy: [...account.ghostedBy || []] } : {})
                    };
                    conversation.push(message);
                    const removed = conversation.length > MESSAGE_HISTORY_LIMIT ? conversation.shift() : null;
                    state.directMessages.set(key, conversation);
                    await saveMessages(state, {
                        directMessages: [{ key, message }],
                        removedDirectMessages: removed ? [{ key, id: removed.id }] : []
                    });
                    recordStat(state, { kind: 'dm', userId: item.userId, now });
                }
                account.messageCount += 1;
                state.activityDirty = true;
                state.activityDirtyAccounts.add(item.userId);
            } catch (error) {
                console.error(`Could not send scheduled message ${item.id}: ${error.message}`);
            }
        }

        for (const item of [...scheduled.announcements]) {
            if (Date.parse(item.publishAt) > now) continue;
            scheduled.announcements = scheduled.announcements.filter(entry => entry.id !== item.id);
            extrasChanged = true;
            try {
                await withAuthLock(state, async () => {
                    const id = Math.max(state.nextAnnouncementId, now * 1000);
                    state.nextAnnouncementId = id + 1;
                    const { id: scheduledId, publishAt, ...announcement } = item;
                    state.announcements.push({ ...announcement, id, createdAt: new Date(now).toISOString() });
                    if (state.announcements.length > MAX_ANNOUNCEMENTS) {
                        state.announcements.splice(0, state.announcements.length - MAX_ANNOUNCEMENTS);
                    }
                    await saveAnnouncements(state);
                });
            } catch (error) {
                console.error(`Could not publish scheduled announcement: ${error.message}`);
            }
        }

        for (const [channelId, messages] of state.messages) {
            for (const message of messages) {
                if (message.deleted) continue;
                try {
                    if (message.kind === 'poll' && message.poll && !message.poll.closed
                        && message.poll.endsAt && Date.parse(message.poll.endsAt) <= now) {
                        message.poll.closed = true;
                        await saveTouchedMessage(state, message);
                    } else if (message.kind === 'trivia' && message.trivia && !message.trivia.closed
                        && Date.parse(message.trivia.endsAt) <= now) {
                        message.trivia.closed = true;
                        await saveTouchedMessage(state, message);
                    } else if (message.kind === 'event' && message.event && !message.event.reminded) {
                        const startsAt = Date.parse(message.event.startsAt);
                        if (startsAt - now <= 15 * 60 * 1000) {
                            message.event.reminded = true;
                            await saveTouchedMessage(state, message);
                            if (startsAt > now - 5 * 60 * 1000) {
                                const going = (message.event.going || []).filter(name => {
                                    const account = state.accounts.get(name.toLowerCase());
                                    return account && !account.banned;
                                });
                                const minutes = Math.max(1, Math.round((startsAt - now) / 60000));
                                const mentionText = going.length ? ` ${going.map(name => `@${name}`).join(' ')}` : '';
                                await postChannelMessage(state, channelId, 'System',
                                    `⏰ "${message.content}" starts in ${minutes} minute${minutes === 1 ? '' : 's'}.${mentionText}`,
                                    'system', { reminderFor: message.id });
                            }
                        }
                    }
                } catch (error) {
                    console.error(`Could not update ${message.kind} ${message.id}: ${error.message}`);
                }
            }
        }

        const today = features.dayKey(now, 'UTC');
        const birthdays = state.extras.settings.birthdays;
        if (birthdays.enabled && birthdays.postedDay !== today && getChannel(state, birthdays.channelId)) {
            birthdays.postedDay = today;
            extrasChanged = true;
            const celebrating = [...state.accounts.values()]
                .filter(account => !account.banned && birthdayMatches(account.birthday, now))
                .map(account => `@${account.username}`);
            if (celebrating.length) {
                const names = celebrating.length === 1 ? celebrating[0]
                    : `${celebrating.slice(0, -1).join(', ')} and ${celebrating.at(-1)}`;
                try {
                    await postChannelMessage(state, birthdays.channelId, 'System', `🎂 Happy birthday ${names}! 🎉`, 'system', { birthday: true });
                } catch (error) {
                    console.error(`Could not post birthday message: ${error.message}`);
                }
            }
        }

        await fun.tick(state, now);
        try {
            if (calendar.tick(state, now)) extrasChanged = true;
        } catch (error) {
            console.error(`Events calendar tick failed: ${error.message}`);
        }
        await holiday.tick(state, now).catch(error => console.error(`Holiday tick failed: ${error.message}`));

        const qotd = state.extras.settings.qotd;
        const qotdHour = Number.isInteger(qotd.hourUtc) ? qotd.hourUtc : 15;
        if (qotd.enabled && qotd.lastPostedDay !== today && new Date(now).getUTCHours() >= qotdHour
            && getChannel(state, qotd.channelId)) {
            await postQuestionOfTheDay(state, now);
            extrasChanged = true;
        }

        if (extrasChanged || state.extrasDirty) await saveExtras(state);
        // Starts the comeback event and puts right what the outage broke, before anything below can act on it.
        if (state.nexusDeps) await comeback.tick(state, state.nexusDeps, now).catch(error => console.error(`Comeback event failed: ${error.message}`));
        // Overdue loans and the black market's opening hours.
        await crime.tick(state, now);
        // Roulette turn timeouts and stale-table cleanup.
        await cyber.tick(state, now);
        // Time capsules, the weekly turf war and song of the week, contracts, the event director.
        if (state.nexusDeps) await nexus.tick(state, state.nexusDeps, now);
        // Tournament rounds (a fallback for the round timers, e.g. after a restart).
        if (state.nexusDeps) await colosseum.tick(state, state.nexusDeps, now);
        // Reminders that are due, the monthly pixel wall and Exchange prices.
        if (state.nexusDeps) await toolkit.tick(state, state.nexusDeps, now);
        if (state.nexusDeps) await playroom.tick(state, state.nexusDeps, now);
        // Ball eggs, the Relic, fading graffiti and body swap hour.
        if (state.nexusDeps) await wild.tick(state, state.nexusDeps, now);
        // Tells everyone when a member's arena becomes the arena of the day.
        if (state.nexusDeps) await builder.tick(state, state.nexusDeps, now);
        // Balls back from a trip, and bets from a race that a restart cut short.
        if (state.nexusDeps) await trips.tick(state, state.nexusDeps, now);
        if (state.nexusDeps) await ballRaces.tick(state, state.nexusDeps, now);
    } catch (error) {
        console.error(`Scheduled work failed: ${error.message}`);
    } finally {
        state.schedulerRunning = false;
    }
}

async function postQuestionOfTheDay(state, now = Date.now()) {
    const qotd = state.extras.settings.qotd;
    let question;
    if (qotd.queue.length) {
        question = qotd.queue.shift();
    } else {
        const index = Number.isSafeInteger(qotd.index) && qotd.index >= 0 ? qotd.index : 0;
        question = features.QUESTIONS_OF_THE_DAY[index % features.QUESTIONS_OF_THE_DAY.length];
        qotd.index = index + 1;
    }
    qotd.lastPostedDay = features.dayKey(now, 'UTC');
    if (qotd.lastMessageId) {
        for (const messages of state.messages.values()) {
            const previous = messages.find(message => message.id === qotd.lastMessageId);
            if (previous?.pinned) {
                previous.pinned = false;
                await saveTouchedMessage(state, previous).catch(() => {});
            }
        }
    }
    const message = await postChannelMessage(state, qotd.channelId, 'System', question, 'system', { qotd: true, pinned: true });
    qotd.lastMessageId = message.id;
    return message;
}

function getChannel(state, channelId) {
    return CHANNELS.find(channel => channel.id === channelId) || state.privateChannels.get(channelId) || null;
}

// Developers can see every private channel (not group DMs) without joining.
function isDeveloperId(state, userId) {
    return state.accounts.get(userId)?.role === 'developer';
}

function canAccessChannel(state, channelId, userId) {
    const builtIn = CHANNELS.find(channel => channel.id === channelId);
    if (builtIn) {
        if (!builtIn.staffOnly) return true;
        return (builtIn.staffRoles || STAFF_ROLES).has(state.accounts.get(userId)?.role);
    }
    const channel = state.privateChannels.get(channelId);
    if (!channel || channel.court?.deleted) return false;
    return channel.members.includes(userId) || (!channel.group && isDeveloperId(state, userId));
}

function canSendMedia(account) {
    return Boolean(account && (STAFF_ROLES.has(account.role) || (Number(account.xp) || 0) >= MEDIA_UNLOCK_XP));
}

const MEDIA_LOCKED_ERROR = `Images, videos and files unlock at ${MEDIA_UNLOCK_XP.toLocaleString('en-US')} XP. Keep chatting to earn more!`;

// Where each attachment lives, so /files/<id> can check who may see it.
function attachmentIndex(state) {
    if (!state.attachmentIndex) {
        state.attachmentIndex = new Map();
        for (const [channelId, messages] of state.messages) {
            for (const message of messages) {
                if (message.attachment?.id) state.attachmentIndex.set(message.attachment.id, { channelId, messageId: message.id });
            }
        }
        for (const [key, messages] of state.directMessages) {
            for (const message of messages) {
                if (message.attachment?.id) state.attachmentIndex.set(message.attachment.id, { dmKey: key, messageId: message.id });
            }
        }
    }
    return state.attachmentIndex;
}

function findAttachment(state, id, userId) {
    const location = attachmentIndex(state).get(id);
    if (!location) return null;
    if (location.channelId) {
        if (!canAccessChannel(state, location.channelId, userId)) return null;
        const message = (state.messages.get(location.channelId) || []).find(item => item.id === location.messageId);
        if (!message || message.deleted || message.attachment?.id !== id) return null;
        if (!canSeeChannelMessage(state, message, userId)) return null;
        return message.attachment;
    }
    if (!location.dmKey.split(':').includes(userId)) return null;
    const message = (state.directMessages.get(location.dmKey) || []).find(item => item.id === location.messageId);
    return message && !message.deleted && message.attachment?.id === id && canSeeDirectMessage(message, userId) ? message.attachment : null;
}

function canManageChannel(state, channel, userId) {
    return Boolean(channel && !channel.group && (channel.owner === userId || isDeveloperId(state, userId)));
}

const INVITE_CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;

function visibleChannel(state, channel, userId) {
    const visible = {
        id: channel.id,
        name: channel.name,
        topic: channel.topic,
        private: Boolean(state.privateChannels.has(channel.id))
    };
    if (visible.private) visible.canInvite = canManageChannel(state, channel, userId);
    if (visible.private && !channel.group) {
        visible.member = channel.members.includes(userId);
        visible.owner = state.accounts.get(channel.owner)?.username || null;
        visible.members = channel.members.map(id => state.accounts.get(id)?.username || id);
        if (!visible.member) visible.devView = true;
    }
    if (channel.forum) visible.forum = true;
    if (channel.court) {
        visible.court = { caseId: channel.court.caseId, closed: Boolean(channel.court.closed) };
        visible.canInvite = false;
        if (channel.court.closed) visible.readOnly = true;
    }
    if (channel.staffOnly) visible.staffOnly = true;
    if (channel.staffPost) {
        visible.staffPost = true;
        visible.readOnly = !STAFF_ROLES.has(state.accounts.get(userId)?.role);
    }
    if (channel.group) {
        visible.group = true;
        visible.members = channel.members.map(id => state.accounts.get(id)?.username || id);
        visible.customName = Boolean(channel.customName);
    }
    return visible;
}

function withAuthLock(state, operation) {
    const result = state.authQueue.then(operation);
    state.authQueue = result.catch(() => {});
    return result;
}

function updateAccountFields(state, account, changes, userStorePath) {
    return withAuthLock(state, async () => {
        const previous = Object.fromEntries(Object.keys(changes).map(key => [key, account[key]]));
        Object.assign(account, changes);
        try {
            await saveAccounts(state, userStorePath, [account.username.toLowerCase()]);
        } catch (error) {
            Object.assign(account, previous);
            throw error;
        }
    });
}

function rebuildVortexLookup(state) {
    state.vortexUserIdToAccount = new Map();
    for (const account of state.accounts.values()) {
        const vx = account.vortex;
        if (vx?.linked && typeof vx.userId === 'string' && vx.userId) {
            state.vortexUserIdToAccount.set(vx.userId, account.username.toLowerCase());
        }
    }
}

function getVortexClient(state) {
    if (state.vortexClient) return state.vortexClient;
    if (!VORTEX_CLIENT_SECRET) return null;
    state.vortexClient = new Vortex({
        clientId: VORTEX_CLIENT_ID,
        clientSecret: VORTEX_CLIENT_SECRET
    });
    return state.vortexClient;
}

function safeVortexProfile(account) {
    const vx = account?.vortex;
    if (!vx?.linked) {
        return { linked: false };
    }
    return {
        linked: true,
        userId: vx.userId || null,
        username: vx.username || null,
        avatar: vx.avatar || null,
        linkedAt: vx.linkedAt || null
    };
}

function getLinkedVortexAccount(state, vortexUserId) {
    const username = state.vortexUserIdToAccount.get(vortexUserId);
    return username ? state.accounts.get(username) || null : null;
}

async function saveVortexAccount(state, account) {
    // Vortex token/profile updates are account data; persist through normal account save.
    await saveAccounts(state, state.userStorePath);
}

function clearExpiredVortexOAuth(state) {
    const now = Date.now();
    for (const [key, pending] of state.pendingVortexOAuth.entries()) {
        if (now - pending.createdAt > VORTEX_OAUTH_TTL_MS) state.pendingVortexOAuth.delete(key);
    }
}

function clearExpiredPendingVortexLinks(state) {
    const now = Date.now();
    for (const [id, pending] of state.pendingVortexLinks.entries()) {
        if (now - pending.createdAt > VORTEX_PENDING_LINK_TTL_MS) state.pendingVortexLinks.delete(id);
    }
}

function getPendingVortexLinkFromRequest(state, request) {
    clearExpiredPendingVortexLinks(state);
    const cookieHeader = String(request.headers.cookie || '');
    const pendingCookie = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('vortex_link='));
    const pendingId = pendingCookie ? pendingCookie.slice('vortex_link='.length) : '';
    if (!pendingId) return null;
    const pending = state.pendingVortexLinks.get(pendingId);
    if (!pending) return null;
    return { pendingId, pending };
}

function clearPendingVortexLinkCookie() {
    const cookie = ['vortex_link=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
    if (process.env.COOKIE_SECURE === 'true') cookie.push('Secure');
    return cookie.join('; ');
}

async function consumePendingVortexLink(state, request, account) {
    const entry = getPendingVortexLinkFromRequest(state, request);
    if (!entry) return { linked: false };
    const { pendingId, pending } = entry;
    if (Date.now() - pending.createdAt > VORTEX_PENDING_LINK_TTL_MS) {
        state.pendingVortexLinks.delete(pendingId);
        return { linked: false, error: 'Your Vortex connection request expired. Please connect Vortex again.' };
    }

    const existing = getLinkedVortexAccount(state, pending.userId);
    if (existing && existing.username.toLowerCase() !== account.username.toLowerCase()) {
        state.pendingVortexLinks.delete(pendingId);
        return { linked: false, error: 'That Vortex account is already linked to another site account.' };
    }

    account.vortex = {
        linked: true,
        userId: pending.userId,
        username: pending.username || null,
        avatar: pending.avatar || null,
        linkedAt: account.vortex?.linkedAt || new Date().toISOString(),
        tokens: pending.tokens || null
    };
    rebuildVortexLookup(state);
    await saveVortexAccount(state, account);
    state.pendingVortexLinks.delete(pendingId);
    return { linked: true };
}

function getUserVortexSession(state, account) {
    const client = getVortexClient(state);
    const vx = account?.vortex;
    if (!client || !vx?.linked || !vx.tokens) return null;
    return client.forUser(vx.tokens, {
        onRefresh: async (newTokens) => {
            vx.tokens = newTokens;
            try {
                await saveVortexAccount(state, account);
            } catch (error) {
                console.error(`Could not save refreshed Vortex tokens for ${account.username}: ${error.message}`);
            }
        }
    });
}

function checkAuthLimit(state, key) {
    const now = Date.now();
    let attempt = state.authAttempts.get(key);
    if (!attempt || now >= attempt.resetAt) {
        attempt = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
        state.authAttempts.set(key, attempt);
    }
    if (attempt.count >= LOGIN_ATTEMPT_LIMIT) return false;
    attempt.count += 1;
    return true;
}

// A readable one-time password for developer resets (no look-alike characters).
function generateTemporaryPassword() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const pick = count => Array.from({ length: count }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    return `${pick(4)}-${pick(4)}-${pick(4)}`;
}

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const derived = await scrypt(password, salt, 64);
    return { salt, passwordHash: derived.toString('hex') };
}

function createAccountRecord(username, email, passwordDetails = {}, authUserId = null) {
    return plus.ensureAccount({
        username,
        email,
        ...passwordDetails,
        ...(authUserId ? { authUserId } : {}),
        bio: '',
        avatar: null,
        music: null,
        status: 'online',
        banner: null,
        bgImage: null,
        decoration: 'none',
        profileEffect: 'none',
        onboarding: { completed: false, steps: [], interests: [], notifications: 'mentions' },
        role: DEVELOPER_USERNAMES.has(username.toLowerCase()) ? 'developer' : 'member',
        createdAt: new Date().toISOString(),
        announcementReadId: 0,
        blockedUsers: [],
        mutedChannels: {},
        channelReadIds: {},
        messageCount: 0,
        activeSeconds: 0,
        muted: false,
        muteUntil: null,
        mutedUntil: null,
        banned: false,
        ghosted: false,
        ghostedUntil: null,
        ghostedBy: [],
        warnings: [],
        nickname: '',
        timezone: null,
        birthday: null,
        nowListening: '',
        showcase: null,
        kudos: { count: 0, recent: [], given: {} },
        channelNotify: {},
        readReceipts: true,
        dmReadIds: {},
        xp: 0,
        weeklyXp: 0,
        weeklyXpWeek: null,
        lastXpAt: 0,
        streak: { count: 0, best: 0, lastDay: null },
        vortex: {
            linked: false,
            userId: null,
            username: null,
            avatar: null,
            linkedAt: null,
            tokens: null
        }
    });
}

function bannedLoginResponse(state, account) {
    const now = Date.now();
    for (const [token, entry] of state.appealTokens) {
        if (entry.expiresAt <= now) state.appealTokens.delete(token);
    }
    const token = crypto.randomBytes(24).toString('hex');
    state.appealTokens.set(token, { userId: account.username.toLowerCase(), expiresAt: now + 30 * 60 * 1000 });
    const latest = state.extras.appeals.items.filter(item => item.userId === account.username.toLowerCase()).at(-1) || null;
    return {
        error: 'This account is banned from the chat.',
        banned: true,
        appealToken: token,
        appeal: latest ? { status: latest.status, createdAt: latest.createdAt, reviewedAt: latest.reviewedAt, note: latest.note || '' } : null
    };
}

function createSession(state, account, request = null) {
    const id = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    state.sessions.set(sessionKey(id), {
        userId: account.username.toLowerCase(),
        name: account.username,
        lastSeenAt: now,
        createdAt: now,
        userAgent: String(request?.headers?.['user-agent'] || '').slice(0, 200)
    });
    const cookie = [`chat_session=${id}`, 'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${SESSION_TTL_MS / 1000}`];
    if (process.env.COOKIE_SECURE === 'true') cookie.push('Secure');
    return { 'Set-Cookie': cookie.join('; ') };
}

// Signs the account in and links a pending Vortex account, if there is one.
async function completeLogin(state, request, account) {
    const headers = createSession(state, account, request);
    const linkResult = await consumePendingVortexLink(state, request, account).catch(error => {
        console.error(`Could not consume pending Vortex link: ${error.message}`);
        return { linked: false, error: 'Vortex account could not be linked automatically. You can connect it in Settings.' };
    });
    if (linkResult.linked || linkResult.error || getPendingVortexLinkFromRequest(state, request)) {
        headers['Set-Cookie'] = [headers['Set-Cookie'], clearPendingVortexLinkCookie()];
    }
    return {
        headers,
        payload: {
            user: { name: account.username, username: account.username },
            vortex: safeVortexProfile(account),
            vortexLinkError: linkResult.error || null
        }
    };
}

function readJson(request) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let body = '';
        let tooLarge = false;
        request.setEncoding('utf8');
        request.on('data', chunk => {
            size += Buffer.byteLength(chunk);
            if (size > MAX_BODY_BYTES) {
                tooLarge = true;
                return;
            }
            body += chunk;
        });
        request.on('end', () => {
            if (tooLarge) {
                reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }));
                return;
            }
            try {
                const value = body ? JSON.parse(body) : {};
                if (!value || typeof value !== 'object' || Array.isArray(value)) {
                    reject(Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 }));
                    return;
                }
                resolve(value);
            } catch {
                reject(Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }));
            }
        });
        request.on('error', reject);
    });
}

function sendJson(response, statusCode, payload, headers = {}) {
    // Strips anonymous poll voters, hidden results and trivia answers for this viewer,
    // and swaps stored chat images for links so they aren't re-sent with every poll.
    const privacy = features.messagePrivacyReplacer(response.orbitViewer, { peek: response.orbitPeek });
    const state = response.orbitState;
    const viewerName = String(response.orbitViewer || '').toLowerCase();
    let viewerIsStaff = null;
    const replacer = state ? function replacer(key, value) {
        // Body swap hour: a swapped message goes out under the borrowed name, except to its author and staff.
        if (value && typeof value === 'object' && value.swap?.as && typeof value.author === 'string') {
            if (viewerIsStaff === null) viewerIsStaff = STAFF_ROLES.has(state.accounts.get(viewerName)?.role);
            value = swap.view(state, value, viewerName, viewerIsStaff);
        }
        // A /sudo message shows who really sent it only to the member it's pinned on and to staff.
        if (key === 'forcedBy') {
            if (viewerIsStaff === null) viewerIsStaff = STAFF_ROLES.has(state.accounts.get(viewerName)?.role);
            const pinnedOn = String(this?.author || '').toLowerCase();
            return viewerIsStaff || (viewerName && pinnedOn === viewerName) ? value : undefined;
        }
        // Being ghosted is never mentioned to anyone who isn't meant to know, the member included.
        if (key === 'ghostedBy') return undefined;
        if ((key === 'ghost' || key === 'recipientUserId') && this?.ghost === true && (this.ghostedBy || this.recipientUserId)) {
            return features.readsGhosts(viewerName) ? value : undefined;
        }
        // A time capsule's text stays on the server until it opens.
        if (key === 'sealed' && this && this.unlockAt) return undefined;
        if (key === 'image' && typeof value === 'string' && value.startsWith('data:')) {
            const url = messageImageUrl(state, this, value);
            if (url) return url;
        }
        return privacy.call(this, key, value);
    } : privacy;
    const body = JSON.stringify(payload, replacer);
    sendJsonBody(response, statusCode, body, headers);
}

// ---- Chat images served by URL -------------------------------------------------------
// Chat images are stored as data URLs. Sending them inside every messages reply made
// each poll (and every reaction on a picture) copy megabytes per viewer, which ran the
// server out of memory. Replies now carry a short link; the image itself is fetched once
// and cached by the browser.

function imageVersion(value) {
    let hash = 2166136261;
    const step = Math.max(1, Math.floor(value.length / 512));
    for (let index = 0; index < value.length; index += step) {
        hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    }
    return `${value.length.toString(36)}${(hash >>> 0).toString(36)}`;
}

function findStoredMessage(state, holder) {
    if (!holder || typeof holder !== 'object' || !Number.isSafeInteger(holder.id)) return null;
    if (typeof holder.channelId === 'string' && !holder.senderId) {
        const message = (state.messages.get(holder.channelId) || []).find(item => item.id === holder.id);
        return message ? { message, path: `c/${encodeURIComponent(holder.channelId)}` } : null;
    }
    if (typeof holder.senderId === 'string' && typeof holder.recipientId === 'string') {
        const key = directMessageKey(holder.senderId, holder.recipientId);
        const message = (state.directMessages.get(key) || []).find(item => item.id === holder.id);
        return message ? { message, path: `d/${encodeURIComponent(key)}` } : null;
    }
    return null;
}

// A direct message as its participants see it: no ids, image as a link.
function directMessageView({ senderId, recipientId, ghost, ghostedBy, ...message }) {
    if (typeof message.image === 'string' && message.image.startsWith('data:') && senderId && recipientId) {
        message.image = `/media/msg/d/${encodeURIComponent(directMessageKey(senderId, recipientId))}/${message.id}?v=${imageVersion(message.image)}`;
    }
    return message;
}

function messageImageUrl(state, holder, value) {
    const found = findStoredMessage(state, holder);
    if (!found || found.message.image !== value) return null;
    return `/media/msg/${found.path}/${holder.id}?v=${imageVersion(value)}`;
}

function serveMessageImage(state, request, response, pathname, userId, role) {
    const match = pathname.match(/^\/media\/msg\/(c|d)\/([^/]{1,200})\/(\d{1,15})$/);
    if (!match || !['GET', 'HEAD'].includes(request.method)) return false;
    let key;
    try {
        key = decodeURIComponent(match[2]);
    } catch {
        key = '';
    }
    const id = Number(match[3]);
    let message = null;
    if (match[1] === 'c') {
        if (getChannel(state, key) && canAccessChannel(state, key, userId)) {
            message = (state.messages.get(key) || []).find(item => item.id === id && canSeeChannelMessage(state, item, userId)) || null;
        }
    } else if (key.split(':').includes(userId) || role === 'developer') {
        // Participants see their own DM images; developers can also see them in the read-only Messages tool.
        message = (state.directMessages.get(key) || []).find(item => item.id === id
            && (features.readsGhosts(userId) || canSeeDirectMessage(item, userId))) || null;
    }
    const media = message && !message.deleted
        ? decodedMedia(state, `message:${match[1]}:${key}:${id}`, message.image, /^image\/(?:png|jpeg|webp|gif)$/) : null;
    if (!media) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end('Not found');
        return true;
    }
    const bytes = media.bytes;
    response.writeHead(200, {
        'Content-Type': media.type,
        'Content-Length': bytes.length,
        // The link changes when the image does, so browsers can keep it.
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Accept-Ranges': 'none'
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
    return true;
}

const USERS_CACHE_MS = 2000;

function sendUsersResponse(request, response, cached) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'ETag': cached.etag, 'Vary': 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
    if (String(request.headers['if-none-match'] || '') === cached.etag) {
        response.writeHead(304, headers);
        response.end();
        return;
    }
    const key = acceptedEncoding(request) || 'identity';
    cached.encoded[key] ||= compressBody(request, cached.body);
    const { bytes, encoding } = cached.encoded[key];
    response.writeHead(200, { ...headers, 'Content-Length': bytes.length, ...(encoding ? { 'Content-Encoding': encoding } : {}) });
    response.end(bytes);
}

function sendJsonBody(response, statusCode, body, headers = {}) {
    const { bytes, encoding } = compressBody(response.req, body);
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Vary': 'Accept-Encoding',
        'Content-Length': bytes.length,
        ...(encoding ? { 'Content-Encoding': encoding } : {}),
        ...headers
    });
    response.end(bytes);
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
}

function readSessionId(request) {
    const cookies = String(request.headers.cookie || '').split(';');
    const sessionCookie = cookies.map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith('chat_session='));
    const token = sessionCookie ? sessionCookie.slice('chat_session='.length) : '';
    return /^[a-f0-9]{48}$/.test(token) ? sessionKey(token) : '';
}

function createMessage(state, channelId, author, content, kind = 'user') {
    const message = {
        id: state.nextMessageId++,
        channelId,
        revision: state.messageRevisions.get(channelId) || 1,
        author,
        content,
        kind,
        reactions: [],
        pinned: false,
        createdAt: new Date().toISOString()
    };
    // Whatever a ghosted member posts (messages, polls, events) only shows up for them.
    const writer = kind === 'system' ? null : state.accounts.get(String(author).toLowerCase());
    if (writer && accountIsGhosted(writer)) {
        Object.assign(message, { recipientUserId: writer.username.toLowerCase(), ghost: true, ghostedBy: [...writer.ghostedBy || []] });
    }
    const channelMessages = state.messages.get(channelId);
    channelMessages.push(message);
    state.messageRevisions.set(channelId, message.revision + 1);
    if (channelMessages.length > MESSAGE_HISTORY_LIMIT) channelMessages.shift();
    return message;
}

// The people who talked in a channel most recently, for /wheel people.
function recentTalkers(state, channelId, viewerId) {
    const names = new Map();
    for (const message of [...getVisibleChannelHistory(state, channelId, viewerId)].reverse()) {
        const id = message.author.toLowerCase();
        const account = state.accounts.get(id);
        if (message.kind === 'system' || !account || account.banned || (message.ghost && id !== viewerId)) continue;
        names.set(id, swap.shownNameFor(state, message, viewerId));
        if (names.size === 12) break;
    }
    return [...names.values()];
}

// What a message can be searched for with "has:".
const SEARCH_HAS = {
    image: message => Boolean(message.image) || message.attachment?.kind === 'image',
    video: message => message.attachment?.kind === 'video',
    file: message => Boolean(message.attachment),
    link: message => /https?:\/\//i.test(message.content || ''),
    voice: message => Boolean(message.audio),
    poll: message => message.kind === 'poll'
};

function getMessages(state, channelId, after, before = 0, limit = 50) {
    const channelMessages = state.messages.get(channelId) || [];
    if (after > 0) return channelMessages.filter(message => message.id > after);
    if (before > 0) return channelMessages.filter(message => message.id < before).slice(-limit);
    return channelMessages.slice(-limit);
}

// Messages meant for one person (a ghosted member's own posts, bot replies) stay hidden
// from everyone else, except that the site's owner can still read a ghosted member's.
function canSeeChannelMessage(state, message, viewerUserId) {
    if (!message.recipientUserId || message.recipientUserId === viewerUserId) return true;
    return Boolean(message.ghost) && features.readsGhosts(viewerUserId);
}

// A ghosted member's direct messages only show up on their own side.
function canSeeDirectMessage(message, viewerUserId) {
    return !message.ghost || message.senderId === viewerUserId;
}

function getVisibleMessages(state, channelId, after, viewerUserId, before = 0, limit = 50) {
    return getMessages(state, channelId, after, before, limit).filter(message =>
        canSeeChannelMessage(state, message, viewerUserId)
        && !isBlockedByViewer(state, viewerUserId, message)
    );
}

function getVisibleChannelHistory(state, channelId, viewerUserId) {
    return (state.messages.get(channelId) || []).filter(message =>
        canSeeChannelMessage(state, message, viewerUserId)
        && !isBlockedByViewer(state, viewerUserId, message)
    );
}

// Tells everyone looking at a channel to fetch its changes. Bursts (a busy poll,
// a soundboard spree) collapse into one nudge per channel every 700 ms.
function notifyChannelChanged(state, channelId) {
    state.channelNudges ||= new Map();
    if (state.channelNudges.has(channelId)) return;
    const timer = setTimeout(() => {
        state.channelNudges.delete(channelId);
        plus.liveSend(state, plus.channelAudience(state, channelId), 'messages', { channel: channelId });
    }, 700);
    timer.unref?.();
    state.channelNudges.set(channelId, timer);
}

function isBlockedByViewer(state, viewerUserId, message) {
    const viewer = state.accounts.get(viewerUserId);
    return Boolean(viewer?.blockedUsers?.includes(message.author.toLowerCase()));
}

function getChannelMessage(state, channelId, messageId) {
    return (state.messages.get(channelId) || []).find(message => message.id === messageId);
}

// The message a report is about, unless it's hidden from whoever is looking.
function visibleReported(state, report, viewerUserId) {
    const message = getChannelMessage(state, report.channelId, report.messageId);
    return message && canSeeChannelMessage(state, message, viewerUserId) ? message : null;
}

function touchMessage(state, message) {
    message.revision = state.messageRevisions.get(message.channelId) || 1;
    state.messageRevisions.set(message.channelId, message.revision + 1);
}

function canModerateMessage(state, actor, message) {
    // Every staff rank can remove messages from lower ranks (never from their own rank or above).
    if (!STAFF_ROLES.has(actor.role)) return false;
    const author = state.accounts.get(message.author.toLowerCase());
    if (author) return roleRank(actor.role) < roleRank(author.role);
    return message.kind !== 'system';
}

function directMessageKey(firstUserId, secondUserId) {
    return [firstUserId, secondUserId].sort().join(':');
}

async function createChatServer({
    host = resolveHost(),
    port = resolvePort(),
    state = createChatState(),
    userStorePath = getUserStorePath(),
    ownerBootstrapPassword = process.env.OWNER_BOOTSTRAP_PASSWORD,
    supabaseClients = createSupabaseClients(),
    vortexClient = null,
    vortexBridgeChannelId = state.vortexBridgeChannelId,
    lastfm = new LastfmTracker({ apiKey: process.env.LASTFM_API_KEY }),
    musicSearch = new AudiusSearch()
} = {}) {
    state.supabaseClients = supabaseClients;
    state.musicSearch = musicSearch;
    state.lastfm = lastfm;
    if (lastfm) lastfm.onChange = () => { state.usersCache = null; };
    currentLastfm = lastfm;
    if (vortexClient) state.vortexClient = vortexClient;
    state.vortexBridgeChannelId = vortexBridgeChannelId || '';
    state.vortexBridge = new VortexBridge({
        state,
        channelId: state.vortexBridgeChannelId,
        getClient: () => getVortexClient(state),
        getUserSession: account => getUserVortexSession(state, account),
        hooks: {
            linkedAccount: vortexUserId => getLinkedVortexAccount(state, vortexUserId),
            insert: fields => {
                const { author, content, kind, ...rest } = fields;
                return postChannelMessage(state, ORBIT_VORTEX_CHANNEL_ID, author, content, kind, rest);
            },
            update: (message, changes) => {
                Object.assign(message, changes);
                return saveTouchedMessage(state, message);
            }
        }
    });
    state.uploads = UploadStore.create({
        supabaseUrl: state.supabaseClients ? process.env.SUPABASE_URL : null,
        supabaseKey: state.supabaseClients ? process.env.SUPABASE_SECRET_KEY : null,
        directory: userStorePath ? `${userStorePath}.uploads` : path.join(require('node:os').tmpdir(), 'orbit-uploads'),
        // On a volume files stay for good; without one, this still saves every repeat view until the next restart.
        cacheDirectory: dataVolume() ? path.join(dataVolume(), 'orbit-files') : path.join(require('node:os').tmpdir(), 'orbit-file-cache'),
        permanent: Boolean(dataVolume())
    });
    let importingJson = false;
    if (state.supabaseClients) {
        state.supabaseStore = await openStore(state);
        if (!dataVolume() && process.env.RAILWAY_ENVIRONMENT) {
            console.warn('This service has no Railway volume, so every restart downloads the whole database from Supabase. Add one at /data to fix that.');
        }
        await state.supabaseStore.load();
        importingJson = !state.supabaseStore.hasState && process.env.SUPABASE_IMPORT_JSON === 'true';
        if (importingJson) {
            const sourceFiles = [
                userStorePath,
                `${userStorePath}.messages.json`,
                `${userStorePath}.announcements.json`
            ];
            let sourceFound = false;
            for (const sourceFile of sourceFiles) {
                try {
                    await fs.promises.access(sourceFile);
                    sourceFound = true;
                    break;
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
            }
            if (!sourceFound) {
                throw new Error('SUPABASE_IMPORT_JSON is enabled, but no local JSON data files were found.');
            }
            state.supabaseStore = null;
        }
    }
    await loadAccounts(state, userStorePath, ownerBootstrapPassword);
    await loadAnnouncements(state, userStorePath);
    await loadMessages(state, userStorePath);
    await loadExtras(state, userStorePath);
    // Crafted hybrid balls go back into the ball list before anyone asks for theirs.
    arena.ensureHybrids(state);
    await loadSessions(state, userStorePath);
    currentExtras = state.extras;
    const ROLE_LABELS = { developer: 'Developer', owner: 'Owner', coowner: 'Co-Owner', manager: 'Manager', admin: 'Admin', headmod: 'Head Mod', seniormod: 'Senior Mod', moderator: 'Moderator', judge: 'Judge', trialmod: 'Trial Mod', member: 'Member' };
    const courtDeps = {
        sendJson,
        readJson,
        saveMessages,
        postChannelMessage,
        liveSend: (...args) => plus.liveSend(...args),
        recordAudit: (...args) => plus.recordAudit(...args),
        canSeeAudit: plus.canSeeAudit,
        saveAccounts: (current, keys) => saveAccounts(current, userStorePath, keys),
        isStaff: role => STAFF_ROLES.has(role),
        isOnline: (current, userId) => Boolean(current.live?.clients?.get(userId)?.size),
        roleLabel: role => ROLE_LABELS[role] || 'Staff'
    };
    court.cleanupClosedCourts(state, courtDeps);
    const plusDeps = {
        sendJson,
        readJson,
        saveExtras,
        saveMessages,
        postChannelMessage,
        getChannel,
        canAccessChannel,
        visibleChannel,
        getVisibleChannelHistory,
        accountIsMuted,
        accountIsGhosted,
        maintenanceBlocks,
        staticFile: readStaticFile,
        checkAuthLimit: key => checkAuthLimit(state, key),
        bannedLoginResponse: account => bannedLoginResponse(state, account),
        completeLogin: (request, account) => completeLogin(state, request, account),
        updateAccountFields: (account, changes) => updateAccountFields(state, account, changes, userStorePath),
        saveAccountsNow: (keys = null) => withAuthLock(state, () => saveAccounts(state, userStorePath, keys)),
        saveAccounts: (keys = null) => withAuthLock(state, () => saveAccounts(state, userStorePath, keys))
    };
    plus.attach(state, plusDeps);
    currentState = state;
    // Created once at startup so the first request doesn't trigger an extra save.
    alts.ensureSecret(state, saveExtras);
    fun.attach(state, {
        ...plusDeps,
        liveSend: plus.liveSend,
        queueXpGift: plus.queueXpGift,
        giftView: plus.giftView,
        recordAudit: plus.recordAudit,
        channelAudience: plus.channelAudience,
        hasUnlimitedXp: plus.hasUnlimitedXp,
        spendableXp: plus.spendableXp,
        shopItems: plus.SHOP_ITEMS,
        ownerToolRoles: OWNER_TOOL_ROLES,
        isStaff: role => STAFF_ROLES.has(role),
        validAudiusId,
        audiusStreamUrl,
        birthdayMatches,
        mediaUrl,
        onlineUserIds: current => activeUserIds(current)
    });
    state.renameDeps = {
        sendJson,
        readJson,
        cleanUsername,
        validUsername,
        isOwnerTool: account => OWNER_TOOL_ROLES.has(account.role),
        reservedUsername: name => DEVELOPER_USERNAMES.has(name),
        saveAccountsNow: keys => withAuthLock(state, () => saveAccounts(state, userStorePath, keys)),
        liveSend: (ids, event, data) => plus.liveSend(state, ids, event, data),
        recordAudit: (actor, action, target, details = '') => plus.recordAudit(state, { actor, action, target, details }),
        notifyOwners(event, data) {
            const owners = [...state.accounts.values()]
                .filter(item => OWNER_TOOL_ROLES.has(item.role))
                .map(item => item.username.toLowerCase());
            plus.liveSend(state, owners, event, data);
        },
        // Every place a username lives is saved: all accounts (the old row is
        // removed), touched messages and DMs, extras, alts and sessions.
        async persistRename(changes) {
            await withAuthLock(state, () => saveAccounts(state, userStorePath));
            await saveMessages(state, changes);
            await saveExtras(state);
            scheduleSessionSave(state);
            state.usersCache = null;
            state.clubIndexVersion = null;
        }
    };
    state.arenaDeps = { ...state.funDeps, mediaUrl, sendSharedJson, isFixer: account => OWNER_TOOL_ROLES.has(account.role), 
        // Most of what earns turf also puts power in the comeback grid. Fights are counted in the arena itself.
        addTurf: (current, who, source, extra) => { if (source !== 'fight') comeback.power(current, who, source); return nexus.addTurf(current, who, source, extra); },
        gridPower: comeback.power };
    state.nexusDeps = {
        ...state.arenaDeps,
        mysteryRoles: mystery.pickableRoles,
        getChannelMessage,
        canAccessChannel,
        canSeeMessage: (current, channelId, message, viewerId) => canAccessChannel(current, channelId, viewerId)
            && canSeeChannelMessage(current, message, viewerId) && !isBlockedByViewer(current, viewerId, message),
        visibleHistory: getVisibleChannelHistory,
        accountIsGhosted,
        channelDisplayName,
        touchMessage,
        saveMessages,
        saveTouchedMessage,
        notifyChannelChanged,
        // Same rules as sending a normal message.
        postBlockReason(current, account, channelId) {
            const channel = getChannel(current, channelId);
            const id = account.username.toLowerCase();
            if (!channel || !canAccessChannel(current, channelId, id)) return 'Channel not found.';
            if (channel.id === ORBIT_VORTEX_CHANNEL_ID) return 'That isn’t available in #vortex-global.';
            if (channel.court?.closed) return 'Court is adjourned. This courtroom is read-only now.';
            if (channel.staffPost && !STAFF_ROLES.has(account.role)) return 'Only staff can post in this channel.';
            if (accountIsMuted(account)) return account.muted ? 'Your account is muted.' : 'Your account is timed out.';
            if (maintenanceBlocks(current, account)) return 'Orbit is in maintenance mode. Chat is read-only for a few minutes.';
            return crime.blocksChannel(account, channelId) || null;
        },
        startBlackout(current, minutes, by) {
            serverEvents.eventStore(current).blackout = { until: Date.now() + minutes * 60000, by };
            saveExtras(current).catch(() => {});
            plus.liveSend(current, null, 'serverEvents', serverEvents.publicView(current));
            const timer = setTimeout(() => plus.liveSend(current, null, 'serverEvents', serverEvents.publicView(current)), minutes * 60000 + 500);
            timer.unref?.();
        },
        async startXpEvent(current, { multiplier, minutes, title, by }) {
            const funStore = fun.funState(current);
            funStore.xpEvent = {
                multiplier,
                title: title || (multiplier === 3 ? 'Triple XP' : 'Double XP'),
                startedAt: new Date().toISOString(),
                endsAt: new Date(Date.now() + minutes * 60000).toISOString(),
                by
            };
            await saveExtras(current);
            postChannelMessage(current, 'general', 'System', `⚡ **${funStore.xpEvent.title}** is on! Messages earn ${multiplier}× XP for a limited time.`, 'system').catch(() => {});
            plus.liveSend(current, null, 'fun', { what: 'xpEvent' });
        },
        arenaHazards: () => arena.HAZARD_IDS || [],
        arenaHazardList: () => arena.HAZARD_IDS.map(id => ({ id, name: arena.HAZARDS[id].name, icon: arena.HAZARDS[id].icon })),
        setArenaHazard: (current, id, until) => arena.setHazardOverride(current, id, until)
    };
    serverEvents.resume(state, state.funDeps);
    calendar.attach(state, state.funDeps);
    // Streaks have to be safe before the first visitor, so this can't wait for the timer.
    comeback.begin(state);
    // Make sure today's events exist from the first request, not 20s later.
    try { calendar.tick(state); } catch (error) { console.error(`Events calendar init failed: ${error.message}`); }
    state.clubDeps = {
        ...state.funDeps,
        profileAchievements: account => plus.profileFields(account, state.extras).achievements,
        // A pinned message must be your own text message in a public channel.
        showcaseMessage(current, account, channelId, messageId) {
            const id = typeof channelId === 'string' ? channelId : '';
            const message = CHANNELS.some(channel => channel.id === id && !channel.staffOnly)
                ? getChannelMessage(current, id, Number(messageId))
                : null;
            if (!message || message.deleted || message.kind !== 'user' || !message.content
                || message.author.toLowerCase() !== account.username.toLowerCase() || message.recipientUserId) {
                throw Object.assign(new Error('You can pin one of your own text messages from a public channel.'), { statusCode: 400 });
            }
            return {
                messageId: message.id,
                channelId: id,
                channelName: channelDisplayName(current, id),
                content: message.content.slice(0, features.MAX_SHOWCASE_LENGTH),
                createdAt: message.createdAt
            };
        }
    };
    if (importingJson) {
        for (const account of state.accounts.values()) {
            delete account.salt;
            delete account.passwordHash;
        }
        state.supabaseStore = new SupabaseStore(state.database || state.supabaseClients.admin);
        state.supabaseStore.hasState = false;
        state.supabaseStore.snapshot = {};
        state.userStorePath = null;
        state.messageStorePath = null;
        state.announcementStorePath = null;
        await state.supabaseStore.save(state);
    } else if (state.supabaseStore && (state.supabaseStore.legacyState || state.supabaseStore.needsSave)) {
        await state.supabaseStore.save(state);
    }
    const handleRequest = async (request, response) => {
        const pathname = new URL(request.url || '/', 'http://localhost').pathname;
        // Profile, role and status changes show in the member list right away;
        // chat traffic doesn't rebuild it (the 2-second cache covers that).
        if (request.method !== 'GET' && request.method !== 'HEAD' && !/^\/api\/(?:messages|dms|typing|voice|live)\b/.test(pathname)) {
            state.usersCache = null;
        }
        response.setHeader('X-Frame-Options', 'DENY');
        response.setHeader('Referrer-Policy', 'same-origin');
        if (!mirrors.isServedHost(state, request)) {
            response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            response.end(request.method === 'HEAD' ? undefined : mirrors.notFoundPage());
            return;
        }
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' stun: turn: turns:; img-src 'self' data: https:; media-src 'self' data: blob: https:; frame-src https://www.youtube-nocookie.com https://w.soundcloud.com 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'");

        if (request.method === 'GET' && pathname === '/') {
            const deviceCookie = alts.ensureDeviceCookie(request);
            if (deviceCookie) response.setHeader('Set-Cookie', deviceCookie);
            const encoding = acceptedEncoding(request);
            const etag = pageEtagFor(encoding);
            const baseHeaders = {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache',
                'ETag': etag,
                'Vary': 'Accept-Encoding',
                'X-Content-Type-Options': 'nosniff'
            };
            if (String(request.headers['if-none-match'] || '').split(/\s*,\s*/).includes(etag)) {
                response.writeHead(304, baseHeaders);
                response.end();
                return;
            }
            const bytes = encoding ? pageEncoded()[encoding] : PAGE_BYTES;
            response.writeHead(200, { ...baseHeaders, 'Content-Length': bytes.length, ...(encoding ? { 'Content-Encoding': encoding } : {}) });
            response.end(bytes);
            return;
        }

        if (request.method === 'GET' && Object.hasOwn(PROFILE_ASSET_FILES, pathname)) {
            const assetPath = PROFILE_ASSET_FILES[pathname];
            let size;
            try {
                size = fs.statSync(assetPath).size;
            } catch (error) {
                console.error(`Could not read profile asset ${pathname}: ${error.message}`);
                sendJson(response, 500, { error: 'Profile asset could not be loaded.' });
                return;
            }
            response.writeHead(200, {
                'Content-Type': pathname.endsWith('.webm') ? 'video/webm' : pathname.endsWith('.webp') ? 'image/webp'
                    : pathname.endsWith('.mp3') ? 'audio/mpeg' : 'image/png',
                'Content-Length': size,
                'Cache-Control': 'public, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff'
            });
            const stream = fs.createReadStream(assetPath);
            stream.on('error', error => {
                console.error(`Could not stream profile asset ${pathname}: ${error.message}`);
                response.destroy(error);
            });
            stream.pipe(response);
            return;
        }

        if (pathname.startsWith('/api/')) {
            response.setHeader('X-Content-Type-Options', 'nosniff');
            response.setHeader('Cache-Control', 'no-store');
        }

        if (ads.serveFrame({ request, response, pathname, state })) return;
        if (await plus.handlePublic({ request, response, pathname, state, deps: plusDeps })) return;

        const sessionId = readSessionId(request);
        let session = state.sessions.get(sessionId);
        if (session && Date.now() - session.lastSeenAt > SESSION_TTL_MS) {
            state.sessions.delete(sessionId);
            session = null;
        }
        if (session) {
            trackActivity(state, session);
            state.sessions.touch?.(sessionId);
            if (alts.record(state, session, state.accounts.get(session.userId), request, { saveExtras })) {
                queueAltSave(state, session.userId, userStorePath);
            }
        }
        // IP bans: a banned device or network can't use the API (sign-in checks it itself,
        // so the people running Orbit can still sign in if their network was caught).
        if (pathname.startsWith('/api/') && !['/api/auth/login', '/api/auth/logout'].includes(pathname)
            && state.accounts.get(session?.userId)?.role !== 'developer' && alts.bannedRequest(state, request)) {
            alts.tightenBan(state, request, { saveExtras });
            sendJson(response, 403, { error: IP_BANNED_MESSAGE, ipBanned: true });
            return;
        }
        const soundMatch = pathname.match(/^\/sounds\/([a-f0-9]{24})$/);
        if (soundMatch && ['GET', 'HEAD'].includes(request.method)) {
            const meta = session ? fun.findSound(state, soundMatch[1]) : null;
            try {
                if (meta && await state.uploads.serve(request, response, meta, false)) return;
            } catch (error) {
                console.error(`Could not serve sound: ${error.message}`);
                if (response.headersSent) {
                    response.destroy();
                    return;
                }
            }
            sendJson(response, 404, { error: 'Not found.' });
            return;
        }
        const fileMatch = pathname.match(/^\/files\/([a-f0-9]{24})$/);
        if (fileMatch && ['GET', 'HEAD'].includes(request.method)) {
            const meta = session ? findAttachment(state, fileMatch[1], session.userId) : null;
            const download = new URL(request.url || '/', 'http://localhost').searchParams.get('download') === '1';
            try {
                if (meta && await state.uploads.serve(request, response, meta, download)) return;
            } catch (error) {
                console.error(`Could not serve file: ${error.message}`);
                if (response.headersSent) {
                    response.destroy();
                    return;
                }
            }
            response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            response.end('Not found');
            return;
        }
        if (pathname.startsWith('/media/')) {
            // A death song (Solo the Sinner's, or Wil's at /wil) plays during that ball's final battle, for everyone watching.
            const deathSongMatch = pathname.match(/^\/media\/arena\/death-song(?:\/(wil))?$/);
            if (deathSongMatch) {
                const settings = state.extras?.settings || {};
                const song = deathSongMatch[1] ? settings.deathSongs?.[deathSongMatch[1]] : settings.deathSong;
                const parsed = song?.data && song.data.match(/^data:([^;]+);base64,(.*)$/);
                if (!parsed) {
                    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
                    response.end('Not found');
                    return;
                }
                const buffer = Buffer.from(parsed[2], 'base64');
                response.writeHead(200, { 'Content-Type': parsed[1], 'Content-Length': buffer.length, 'Cache-Control': 'private, max-age=60' });
                response.end(request.method === 'HEAD' ? undefined : buffer);
                return;
            }
            if (session && serveMessageImage(state, request, response, pathname, session.userId, state.accounts.get(session.userId)?.role)) return;
            if (session && serveAccountMedia(state, request, response, pathname)) return;
            response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            response.end('Not found');
            return;
        }
        response.orbitViewer = session ? state.accounts.get(session.userId)?.username || null : null;
        response.orbitState = state;
        response.orbitPeek = Boolean(session) && powers.on(state.accounts.get(session.userId), 'trivia');

        if (request.method === 'GET' && pathname === '/api/session') {
            const sessionAccount = session ? state.accounts.get(session.userId) : null;
            sendJson(response, 200, {
                user: sessionAccount ? { name: sessionAccount.username, username: sessionAccount.username } : null,
                vortex: sessionAccount ? safeVortexProfile(sessionAccount) : { linked: false }
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/auth/register') {
            try {
                const body = await readJson(request);
                const username = cleanUsername(body.username);
                const email = normalizeEmail(body.email);
                const password = typeof body.password === 'string' ? body.password : '';
                if (!checkAuthLimit(state, `register:${request.socket.remoteAddress || 'unknown'}`)) {
                    sendJson(response, 429, { error: 'Too many sign-up attempts. Please wait 15 minutes and try again.' });
                    return;
                }
                if (!validUsername(username)) {
                    sendJson(response, 400, { error: 'Username must be 3–24 characters using letters, numbers, dots, dashes, or underscores.' });
                    return;
                }
                if (!validEmail(email)) {
                    sendJson(response, 400, { error: 'Enter a valid email address.' });
                    return;
                }
                if (password.length < 8 || password.length > 128) {
                    sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' });
                    return;
                }
                if (state.supabaseClients) {
                    const result = await withAuthLock(state, async () => {
                        const account = state.accounts.get(username.toLowerCase());
                        const emailAccount = [...state.accounts.values()].find(item => item.email === email);
                        const canRecoverProfile = account && account.email === email && !account.authUserId;
                        if ((account && !canRecoverProfile) || (emailAccount && emailAccount !== account)) {
                            return { status: 409, error: 'That username or email is already registered.' };
                        }
                        const { data, error } = await state.supabaseClients.admin.auth.admin.createUser({
                            email,
                            password,
                            email_confirm: true,
                            user_metadata: { username }
                        });
                        if (logins.isUnavailable(error)) {
                            return { status: 503, error: 'New accounts can’t be made right now. Please try again later.' };
                        }
                        if (error) {
                            const duplicate = /already registered|already exists/i.test(error.message);
                            return {
                                status: duplicate ? 409 : 400,
                                error: duplicate
                                    ? 'That email is already registered. Sign in or reset your password.'
                                    : error.message
                            };
                        }
                        if (!data.user || data.user.identities?.length === 0) {
                            return { status: 409, error: 'That email is already registered. Sign in or reset your password.' };
                        }
                        const previousAccount = account ? { ...account } : null;
                        const newAccount = account || createAccountRecord(username, email);
                        if (!account) plus.applyInvite(state, newAccount, body.invite);
                        newAccount.email = email;
                        newAccount.authUserId = data.user.id;
                        delete newAccount.salt;
                        delete newAccount.passwordHash;
                        state.accounts.set(username.toLowerCase(), newAccount);
                        try {
                            await saveAccounts(state, userStorePath);
                        } catch (saveError) {
                            if (previousAccount) Object.assign(newAccount, previousAccount);
                            else state.accounts.delete(username.toLowerCase());
                            try {
                                await state.supabaseClients.admin.auth.admin.deleteUser(data.user.id);
                            } catch (rollbackError) {
                                console.error(`Could not remove Supabase account after profile save failure: ${rollbackError.message}`);
                            }
                            throw saveError;
                        }
                        return { status: 201, account: newAccount };
                    });
                    if (result.error) {
                        sendJson(response, result.status, { error: result.error });
                        return;
                    }
                    state.authAttempts.delete(`register:${request.socket.remoteAddress || 'unknown'}`);
                    const headers = createSession(state, result.account, request);
                    const linkResult = await consumePendingVortexLink(state, request, result.account).catch(error => {
                        console.error(`Could not consume pending Vortex link: ${error.message}`);
                        return { linked: false, error: 'Vortex account could not be linked automatically. You can connect it in Settings.' };
                    });
                    if (getPendingVortexLinkFromRequest(state, request)) {
                        headers['Set-Cookie'] = [headers['Set-Cookie'], clearPendingVortexLinkCookie()];
                    } else if (linkResult.linked || linkResult.error) {
                        headers['Set-Cookie'] = [headers['Set-Cookie'], clearPendingVortexLinkCookie()];
                    }
                    recordStat(state, { kind: 'signup', userId: result.account.username.toLowerCase() });
                    sendJson(response, 201, {
                        user: { name: result.account.username, username: result.account.username },
                        vortex: safeVortexProfile(result.account),
                        vortexLinkError: linkResult.error || null
                    }, headers);
                    return;
                }
                const passwordDetails = await hashPassword(password);
                const result = await withAuthLock(state, async () => {
                    const emailTaken = [...state.accounts.values()].some(account => account.email === email);
                    if (state.accounts.has(username.toLowerCase()) || emailTaken) {
                        return { status: 409, error: 'That username or email is already registered.' };
                    }
                    const account = createAccountRecord(username, email, passwordDetails);
                    plus.applyInvite(state, account, body.invite);
                    state.accounts.set(username.toLowerCase(), account);
                    try {
                        await saveAccounts(state, userStorePath);
                    } catch (error) {
                        state.accounts.delete(username.toLowerCase());
                        console.error(`Could not save account data: ${error.message}`);
                        return { status: 500, error: 'Your account could not be saved. Please try again.' };
                    }
                    return { status: 201, account };
                });
                if (result.error) {
                    sendJson(response, result.status, { error: result.error });
                    return;
                }
                state.authAttempts.delete(`register:${request.socket.remoteAddress || 'unknown'}`);
                const headers = createSession(state, result.account, request);
                const linkResult = await consumePendingVortexLink(state, request, result.account).catch(error => {
                    console.error(`Could not consume pending Vortex link: ${error.message}`);
                    return { linked: false, error: 'Vortex account could not be linked automatically. You can connect it in Settings.' };
                });
                if (linkResult.linked || linkResult.error || getPendingVortexLinkFromRequest(state, request)) {
                    headers['Set-Cookie'] = [headers['Set-Cookie'], clearPendingVortexLinkCookie()];
                }
                recordStat(state, { kind: 'signup', userId: result.account.username.toLowerCase() });
                sendJson(response, 201, {
                    user: { name: result.account.username, username: result.account.username },
                    vortex: safeVortexProfile(result.account),
                    vortexLinkError: linkResult.error || null
                }, headers);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/auth/login') {
            try {
                const body = await readJson(request);
                const identifier = String(body.identifier || '').normalize('NFKC').trim().toLowerCase();
                const password = typeof body.password === 'string' ? body.password : '';
                const key = `login:${request.socket.remoteAddress || 'unknown'}`;
                if (!checkAuthLimit(state, key)) {
                    sendJson(response, 429, { error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' });
                    return;
                }
                const account = [...state.accounts.values()].find(item =>
                    item.username.toLowerCase() === identifier || item.email === identifier
                );
                if (state.supabaseClients) {
                    if (!account?.authUserId) {
                        sendJson(response, 401, {
                            error: 'Username/email or password is incorrect. If this account came from older data, create an account with the same username and email to set a new password.'
                        });
                        return;
                    }
                    const { data, error } = await state.supabaseClients.auth.auth.signInWithPassword({
                        email: account.email,
                        password
                    });
                    const known = logins.isUnavailable(error) ? await logins.check(state, account.authUserId, password) : null;
                    if (known === null && logins.isUnavailable(error)) {
                        sendJson(response, 503, { error: 'Signing in isn’t working right now. Please try again later.' });
                        return;
                    }
                    if (!known && (error || data.user?.id !== account.authUserId)) {
                        sendJson(response, 401, { error: 'Username/email or password is incorrect.' });
                        return;
                    }
                    if (!known) void logins.remember(state, account.authUserId, password);
                    if (account.banned) {
                        state.authAttempts.delete(key);
                        sendJson(response, 403, bannedLoginResponse(state, account));
                        return;
                    }
                    if (!IP_BAN_SIGN_IN_ROLES.has(account.role) && alts.bannedRequest(state, request)) {
                        alts.tightenBan(state, request, { saveExtras });
                        sendJson(response, 403, { error: IP_BANNED_MESSAGE, ipBanned: true });
                        return;
                    }
                    state.authAttempts.delete(key);
                    if (account.totp?.enabled) {
                        sendJson(response, 200, { needsTotp: true, totpToken: plus.createPendingTotp(state, account) });
                        return;
                    }
                    const { headers, payload } = await completeLogin(state, request, account);
                    sendJson(response, 200, payload, headers);
                    return;
                }
                const salt = account?.salt || 'orbit-dummy-salt';
                const expected = account ? Buffer.from(account.passwordHash, 'hex') : DUMMY_PASSWORD_HASH;
                const actual = await scrypt(password.slice(0, 128), salt, expected.length);
                if (!account || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
                    sendJson(response, 401, { error: 'Username/email or password is incorrect.' });
                    return;
                }
                if (account.banned) {
                    state.authAttempts.delete(key);
                    sendJson(response, 403, bannedLoginResponse(state, account));
                    return;
                }
                if (!IP_BAN_SIGN_IN_ROLES.has(account.role) && alts.bannedRequest(state, request)) {
                    alts.tightenBan(state, request, { saveExtras });
                    sendJson(response, 403, { error: IP_BANNED_MESSAGE, ipBanned: true });
                    return;
                }
                state.authAttempts.delete(key);
                if (account.totp?.enabled) {
                    sendJson(response, 200, { needsTotp: true, totpToken: plus.createPendingTotp(state, account) });
                    return;
                }
                const { headers, payload } = await completeLogin(state, request, account);
                sendJson(response, 200, payload, headers);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/auth/reset-password') {
            try {
                if (!state.supabaseClients) {
                    sendJson(response, 503, { error: 'Password recovery is not configured.' });
                    return;
                }
                const resetKey = `reset:${request.socket.remoteAddress || 'unknown'}`;
                if (!checkAuthLimit(state, resetKey)) {
                    sendJson(response, 429, { error: 'Too many recovery attempts. Please wait 15 minutes and try again.' });
                    return;
                }
                const body = await readJson(request);
                const identifier = String(body.identifier || '').normalize('NFKC').trim().toLowerCase();
                const account = [...state.accounts.values()].find(item =>
                    item.username.toLowerCase() === identifier || item.email === identifier
                );
                if (account?.authUserId) {
                    const redirectTo = process.env.SUPABASE_AUTH_REDIRECT_URL || 'https://esakura.lol/';
                    const { error } = await state.supabaseClients.auth.auth.resetPasswordForEmail(
                        account.email,
                        { redirectTo }
                    );
                    if (error) throw new Error(`Could not send password reset email: ${error.message}`);
                }
                state.authAttempts.delete(resetKey);
                sendJson(response, 200, {
                    message: account && !account.authUserId
                        ? 'This older profile needs to be linked first. Create an account with the same username and email to set a new password.'
                        : 'If that account can be recovered, password reset instructions have been sent to its email.'
                });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/auth/update-password') {
            try {
                if (!state.supabaseClients) {
                    sendJson(response, 503, { error: 'Password recovery is not configured.' });
                    return;
                }
                const resetKey = `reset:${request.socket.remoteAddress || 'unknown'}`;
                if (!checkAuthLimit(state, resetKey)) {
                    sendJson(response, 429, { error: 'Too many recovery attempts. Please wait 15 minutes and try again.' });
                    return;
                }
                const body = await readJson(request);
                const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
                const password = typeof body.password === 'string' ? body.password : '';
                if (password.length < 8 || password.length > 128) {
                    sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' });
                    return;
                }
                const { data, error } = await state.supabaseClients.auth.auth.getUser(accessToken);
                if (error || !data.user) {
                    sendJson(response, 401, { error: 'That password reset link is invalid or has expired.' });
                    return;
                }
                const { error: updateError } = await state.supabaseClients.admin.auth.admin.updateUserById(
                    data.user.id,
                    { password }
                );
                if (updateError) throw new Error(`Could not update password: ${updateError.message}`);
                await logins.remember(state, data.user.id, password);
                state.authAttempts.delete(resetKey);
                sendJson(response, 200, { message: 'Your password has been updated. Sign in with your new password.' });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/auth/logout') {
            if (session) state.sessions.delete(sessionId);
            sendJson(response, 200, { user: null }, {
                'Set-Cookie': 'chat_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/api/vortex/pending') {
            clearExpiredPendingVortexLinks(state);
            const cookieHeader = String(request.headers.cookie || '');
            const pendingCookie = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('vortex_link='));
            const pendingId = pendingCookie ? pendingCookie.slice('vortex_link='.length) : '';
            const pending = pendingId ? state.pendingVortexLinks.get(pendingId) : null;
            if (!pending || Date.now() - pending.createdAt > VORTEX_PENDING_LINK_TTL_MS) {
                if (pendingId) state.pendingVortexLinks.delete(pendingId);
                sendJson(response, 200, { pending: null });
                return;
            }
            sendJson(response, 200, {
                pending: {
                    username: pending.username,
                    avatar: pending.avatar,
                    userId: pending.userId
                }
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/auth/vortex') {
            try {
                const vortexClient = getVortexClient(state);
                if (!vortexClient) {
                    sendJson(response, 503, { error: 'Vortex login is not configured on this server.' });
                    return;
                }
                clearExpiredVortexOAuth(state);
                const url = new URL(request.url || '/', 'http://localhost');
                const intent = url.searchParams.get('intent') === 'link' ? 'link' : 'login';
                if (intent === 'link' && !session) {
                    response.writeHead(302, { Location: '/?vortex_error=sign_in_first', 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }
                const { url: authorizeUrl, state: oauthState, codeVerifier } = vortexClient.getAuthorizeUrl({
                    redirectUri: VORTEX_REDIRECT_URI
                });
                state.pendingVortexOAuth.set(oauthState, {
                    intent,
                    orbitUserId: intent === 'link' ? session.userId : null,
                    sessionId,
                    codeVerifier,
                    createdAt: Date.now()
                });
                response.writeHead(302, { Location: authorizeUrl, 'Cache-Control': 'no-store' });
                response.end();
            } catch (error) {
                console.error(`Vortex OAuth start failed: ${error.message}`);
                response.writeHead(302, { Location: '/?vortex_error=start_failed', 'Cache-Control': 'no-store' });
                response.end();
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/auth/vortex/callback') {
            try {
                const vortexClient = getVortexClient(state);
                if (!vortexClient) {
                    response.writeHead(302, { Location: '/?vortex_error=not_configured', 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }
                const url = new URL(request.url || '/', 'http://localhost');
                const code = url.searchParams.get('code');
                const oauthState = url.searchParams.get('state');
                const oauthError = url.searchParams.get('error');
                if (oauthError) {
                    response.writeHead(302, { Location: `/?vortex_error=${encodeURIComponent(oauthError)}`, 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }
                const pending = oauthState ? state.pendingVortexOAuth.get(oauthState) : null;
                if (oauthState) state.pendingVortexOAuth.delete(oauthState);
                if (!pending || typeof code !== 'string' || !code) {
                    response.writeHead(302, { Location: '/?vortex_error=invalid_state', 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }
                if (Date.now() - pending.createdAt > VORTEX_OAUTH_TTL_MS) {
                    response.writeHead(302, { Location: '/?vortex_error=expired', 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }
                const tokens = await vortexClient.exchangeCode({
                    code,
                    redirectUri: VORTEX_REDIRECT_URI,
                    codeVerifier: pending.codeVerifier
                });
                let vxUser = tokens.user;
                if (!vxUser?.id) vxUser = await vortexClient.getUser(tokens.accessToken);
                const vxProfile = {
                    userId: String(vxUser.id),
                    username: vxUser.username || 'Vortex user',
                    avatar: vxUser.avatar || null,
                    tokens
                };

                const linkedAccount = getLinkedVortexAccount(state, vxProfile.userId);

                if (pending.intent === 'link') {
                    const linkSession = state.sessions.get(pending.sessionId);
                    const orbitAccount = linkSession ? state.accounts.get(linkSession.userId) : null;
                    if (!orbitAccount || orbitAccount.banned) {
                        response.writeHead(302, { Location: '/?vortex_error=sign_in_first', 'Cache-Control': 'no-store' });
                        response.end();
                        return;
                    }
                    if (linkedAccount && linkedAccount.username.toLowerCase() !== orbitAccount.username.toLowerCase()) {
                        response.writeHead(302, { Location: '/?vortex_error=already_linked', 'Cache-Control': 'no-store' });
                        response.end();
                        return;
                    }
                    orbitAccount.vortex = {
                        linked: true,
                        userId: vxProfile.userId,
                        username: vxProfile.username,
                        avatar: vxProfile.avatar,
                        linkedAt: orbitAccount.vortex?.linkedAt || new Date().toISOString(),
                        tokens: vxProfile.tokens
                    };
                    rebuildVortexLookup(state);
                    await saveVortexAccount(state, orbitAccount);
                    response.writeHead(302, { Location: '/?vortex_linked=1', 'Cache-Control': 'no-store' });
                    response.end();
                    return;
                }

                // intent === 'login'
                if (linkedAccount && !linkedAccount.banned) {
                    // Keep the newest tokens: older ones may predate chat scopes.
                    linkedAccount.vortex = { ...linkedAccount.vortex, tokens: vxProfile.tokens, username: vxProfile.username, avatar: vxProfile.avatar, rulesAccepted: undefined };
                    await saveVortexAccount(state, linkedAccount).catch(error => console.error(`Could not save Vortex tokens: ${error.message}`));
                    if (linkedAccount.totp?.enabled) {
                        const token = plus.createPendingTotp(state, linkedAccount, 'vortex');
                        response.writeHead(302, { Location: `/?totp=${token}`, 'Cache-Control': 'no-store' });
                        response.end();
                        return;
                    }
                    const headers = createSession(state, linkedAccount, request);
                    headers.Location = '/?vortex_login=1';
                    headers['Cache-Control'] = 'no-store';
                    response.writeHead(302, headers);
                    response.end();
                    return;
                }

                // No linked Orbit account: store pending link and prompt user to sign in/create account.
                clearExpiredPendingVortexLinks(state);
                const pendingId = crypto.randomBytes(24).toString('hex');
                state.pendingVortexLinks.set(pendingId, {
                    ...vxProfile,
                    createdAt: Date.now()
                });
                const cookie = [
                    `vortex_link=${pendingId}`,
                    'HttpOnly',
                    'SameSite=Lax',
                    'Path=/',
                    `Max-Age=${Math.floor(VORTEX_PENDING_LINK_TTL_MS / 1000)}`
                ];
                if (process.env.COOKIE_SECURE === 'true') cookie.push('Secure');
                response.writeHead(302, {
                    Location: '/?vortex_pending=1',
                    'Cache-Control': 'no-store',
                    'Set-Cookie': cookie.join('; ')
                });
                response.end();
            } catch (error) {
                console.error(`Vortex OAuth callback failed: ${error.message}`);
                response.writeHead(302, { Location: '/?vortex_error=callback_failed', 'Cache-Control': 'no-store' });
                response.end();
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/status') {
            sendJson(response, 200, { maintenance: maintenanceStatus(state) });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/appeals') {
            try {
                const body = await readJson(request);
                const now = Date.now();
                for (const [token, entry] of state.appealTokens) {
                    if (entry.expiresAt <= now) state.appealTokens.delete(token);
                }
                const ticket = typeof body.token === 'string' ? state.appealTokens.get(body.token) : null;
                const message = features.cleanDisplayText(typeof body.message === 'string' ? body.message : '', features.MAX_APPEAL_LENGTH);
                const account = ticket ? state.accounts.get(ticket.userId) : null;
                if (!ticket || !account || !account.banned) {
                    sendJson(response, 401, { error: 'Your appeal session expired. Sign in again to appeal.' });
                    return;
                }
                if (!message || message.length < 10) {
                    sendJson(response, 400, { error: `Explain your appeal in 10–${features.MAX_APPEAL_LENGTH} characters.` });
                    return;
                }
                const appeals = state.extras.appeals;
                if (appeals.items.some(item => item.userId === ticket.userId && item.status === 'open')) {
                    sendJson(response, 409, { error: 'You already have an appeal waiting for review.' });
                    return;
                }
                const recentDenial = appeals.items.find(item => item.userId === ticket.userId && item.status === 'denied'
                    && now - Date.parse(item.reviewedAt) < 7 * 24 * 60 * 60 * 1000);
                if (recentDenial) {
                    sendJson(response, 429, { error: 'Your last appeal was denied. You can appeal again 7 days after that decision.' });
                    return;
                }
                const appeal = {
                    id: appeals.nextId++,
                    userId: ticket.userId,
                    username: account.username,
                    message,
                    status: 'open',
                    createdAt: new Date(now).toISOString(),
                    reviewedBy: null,
                    reviewedAt: null,
                    note: ''
                };
                appeals.items.push(appeal);
                if (appeals.items.length > features.MAX_APPEALS) appeals.items.splice(0, appeals.items.length - features.MAX_APPEALS);
                try {
                    await saveExtras(state);
                } catch (error) {
                    appeals.items = appeals.items.filter(item => item !== appeal);
                    throw error;
                }
                state.appealTokens.delete(body.token);
                sendJson(response, 201, { appeal: { id: appeal.id, status: appeal.status, createdAt: appeal.createdAt } });
            } catch (error) {
                sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Your appeal could not be sent.' });
            }
            return;
        }

        if (!session) {
            sendJson(response, 401, { error: 'Please sign in to continue.' });
            return;
        }

        const signedInAccount = state.accounts.get(session.userId);
        if (!signedInAccount || signedInAccount.banned) {
            state.sessions.delete(sessionId);
            sendJson(response, 403, { error: 'This account is banned from the chat.' }, {
                'Set-Cookie': 'chat_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/uploads') {
            if (!canSendMedia(signedInAccount)) {
                request.resume();
                sendJson(response, 403, { error: MEDIA_LOCKED_ERROR, code: 'MEDIA_LOCKED', unlockXp: MEDIA_UNLOCK_XP });
                return;
            }
            if (accountIsMuted(signedInAccount)) {
                request.resume();
                sendJson(response, 403, { error: 'Your account is muted.' });
                return;
            }
            const now = Date.now();
            session.uploadTimes = (session.uploadTimes || []).filter(time => now - time < 10 * 60000);
            if (session.uploadTimes.length >= 20) {
                request.resume();
                sendJson(response, 429, { error: 'Too many uploads. Try again in a few minutes.' });
                return;
            }
            session.uploadTimes.push(now);
            try {
                const upload = await state.uploads.accept(request, session.userId);
                sendJson(response, 201, { upload });
            } catch (error) {
                if (!error.statusCode) console.error(`Upload failed: ${error.message}`);
                sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'The file could not be uploaded. Please try again.' });
            }
            return;
        }

        // Death songs: a developer sets the track that plays during a ball's final battle
        // (Solo the Sinner by default, or Wil with ?ball=wil).
        if (pathname === '/api/arena/death-song') {
            const songBall = new URL(request.url || '/', 'http://localhost').searchParams.get('ball') === 'wil' ? 'wil' : 'solosinned';
            const settings = state.extras.settings;
            const setSong = value => {
                if (songBall === 'solosinned') settings.deathSong = value;
                else settings.deathSongs = { ...(settings.deathSongs && typeof settings.deathSongs === 'object' ? settings.deathSongs : {}), [songBall]: value };
            };
            const current = songBall === 'solosinned' ? settings.deathSong : settings.deathSongs?.[songBall];
            if (request.method === 'GET') {
                sendJson(response, 200, { set: Boolean(current), seconds: current?.seconds || 0 });
                return;
            }
            if (!signedInAccount || signedInAccount.role !== 'developer') {
                sendJson(response, 403, { error: 'Developer access is required.' });
                return;
            }
            if (request.method === 'DELETE') {
                setSong(null);
                try { await saveExtras(state); } catch {}
                sendJson(response, 200, { set: false });
                return;
            }
            if (request.method === 'POST') {
                let body;
                try { body = await readJson(request); } catch { sendJson(response, 400, { error: 'Bad request.' }); return; }
                if (!validMusic(body.data)) {
                    sendJson(response, 400, { error: 'That file isn’t a valid audio clip under 6MB.' });
                    return;
                }
                const seconds = Math.round(Number(body.seconds) || 0);
                if (!(seconds > 0) || seconds > 600) {
                    sendJson(response, 400, { error: 'The song length looks off. Try the upload again.' });
                    return;
                }
                setSong({ data: body.data, seconds, at: Date.now() });
                try { await saveExtras(state); } catch {}
                sendJson(response, 200, { set: true, seconds });
                return;
            }
            sendJson(response, 405, { error: 'Method not allowed.' });
            return;
        }
        // Before /api/arena, which would take these too.
        if (pathname.startsWith('/api/arenas')) {
            if (await builder.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/arena')) {
            if (await arena.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/devtools')) {
            if (await devtools.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/chrome')) {
            if (await chrome.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/cyber')) {
            if (await cyber.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/casino')) {
            if (await casino.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname === '/api/kit' || pathname.startsWith('/api/kit/')) {
            if (await toolkit.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname === '/api/play' || pathname.startsWith('/api/play/')) {
            if (await playroom.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        // Only one account has these; for everyone else the address doesn't exist.
        if (pathname === '/api/powers' && powers.owns(signedInAccount)) {
            if (await powers.handle({ request, response, account: signedInAccount, deps: state.nexusDeps, roles: mystery.pickableRoles() })) return;
        }
        if (pathname === '/api/parlor' || pathname.startsWith('/api/parlor/')) {
            if (await parlor.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/wild/')) {
            if (await wild.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/comeback')) {
            if (await comeback.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/banner')) {
            if (await ads.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/races')) {
            if (await ballRaces.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/trips')) {
            if (await trips.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/nexus/')) {
            if (await nexus.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/colosseum')) {
            if (await colosseum.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/duos')) {
            if (await tagteam.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/style')) {
            if (await ballStyle.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.nexusDeps })) return;
        }
        if (pathname.startsWith('/api/secrets')) {
            if (await secrets.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/crime')) {
            if (await crime.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/server-events')) {
            if (await serverEvents.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/calendar')) {
            if (await calendar.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/mystery')) {
            if (await mystery.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.arenaDeps })) return;
        }
        if (pathname.startsWith('/api/heist')) {
            if (await heist.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.funDeps })) return;
        }
        if (pathname.startsWith('/api/holiday')) {
            if (await holiday.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.funDeps })) return;
        }
        if (pathname.startsWith('/api/me/username') || pathname.startsWith('/api/admin/username-requests')) {
            if (await rename.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.renameDeps })) return;
        }
        if (pathname.startsWith('/api/clubs') || pathname.startsWith('/api/me/showcase')) {
            if (await clubs.handle({ request, response, pathname, state, session, account: signedInAccount, deps: state.clubDeps })) return;
        }
        if (await plus.handle({
            request, response, pathname, state, session, sessionId, account: signedInAccount, deps: plusDeps
        })) return;
        if (await fun.handle({
            request, response, pathname, state, session, account: signedInAccount, deps: state.funDeps
        })) return;

        // ---- Community features ------------------------------------------
        const isCommunityManager = OWNER_TOOL_ROLES.has(signedInAccount.role);

        if (request.method === 'GET' && pathname === '/api/vortex/channel') {
            const bridge = state.vortexBridge;
            const linked = Boolean(signedInAccount.vortex?.linked && signedInAccount.vortex.tokens);
            const payload = { bridge: bridge.status(), linked, member: null };
            if (bridge.configured && linked) {
                try {
                    payload.member = await bridge.memberStatus(signedInAccount);
                } catch (error) {
                    payload.memberError = error.vortex || { status: 502, error: 'Couldn’t reach Vortex.' };
                }
            }
            sendJson(response, 200, payload);
            return;
        }

        if (request.method === 'POST' && pathname === '/api/vortex/rules/accept') {
            try {
                await state.vortexBridge.acceptRules(signedInAccount);
                await saveVortexAccount(state, signedInAccount).catch(() => {});
                sendJson(response, 200, { accepted: true });
            } catch (error) {
                const info = error.vortex || { status: 502, error: 'Couldn’t reach Vortex. Please try again.' };
                sendJson(response, info.status, { error: info.error, code: info.code });
            }
            return;
        }

        const guildCardMatch = pathname.match(/^\/api\/vortex\/guild-card\/([a-f0-9]{24})$/i);
        if (request.method === 'GET' && guildCardMatch) {
            try {
                sendJson(response, 200, { guild: await state.vortexBridge.guildCard(guildCardMatch[1]) });
            } catch (error) {
                const info = error.vortex || { status: 502, error: 'Couldn’t load that guild.' };
                sendJson(response, info.status, { error: info.error });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/leaderboard') {
            const now = Date.now();
            // Developers have unlimited XP, so they stay off the leaderboards.
            const eligible = [...state.accounts.values()].filter(account => !account.banned && account.role !== 'developer');
            const entry = account => {
                const progress = features.progressSummary(account, now);
                return {
                    username: account.username,
                    nickname: account.nickname || '',
                    avatar: mediaUrl(account, 'avatar'),
                    role: account.role || 'member',
                    level: progress.level,
                    xp: progress.xp,
                    weeklyXp: progress.weeklyXp,
                    streak: progress.streak
                };
            };
            const entries = eligible.map(entry);
            const weekly = entries.filter(item => item.weeklyXp > 0)
                .sort((a, b) => b.weeklyXp - a.weeklyXp || a.username.localeCompare(b.username));
            const allTime = entries.filter(item => item.xp > 0)
                .sort((a, b) => b.xp - a.xp || a.username.localeCompare(b.username));
            const rankOf = list => {
                const index = list.findIndex(item => item.username.toLowerCase() === session.userId);
                return index < 0 ? null : index + 1;
            };
            const listeners = eligible
                .map(account => ({ ...entry(account), listenSeconds: fun.weeklyListenSeconds(account, now) }))
                .filter(item => item.listenSeconds >= 60)
                .sort((a, b) => b.listenSeconds - a.listenSeconds || a.username.localeCompare(b.username));
            sendJson(response, 200, {
                weekly: weekly.slice(0, 10),
                allTime: allTime.slice(0, 10),
                listeners: listeners.slice(0, 10),
                me: { ...entry(signedInAccount), weeklyRank: rankOf(weekly), allTimeRank: rankOf(allTime) },
                week: features.weekKey(now)
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/api/music') {
            sendJson(response, 200, { searchEnabled: Boolean(state.musicSearch?.enabled) });
            return;
        }

        // Song search for the music player (Audius).
        if (request.method === 'GET' && pathname === '/api/music/search') {
            if (!state.musicSearch?.enabled) {
                sendJson(response, 503, { error: 'Song search isn’t available. Paste a SoundCloud link instead.', code: 'SEARCH_OFF' });
                return;
            }
            const now = Date.now();
            session.musicSearches = (session.musicSearches || []).filter(time => now - time < 60000);
            if (session.musicSearches.length >= 20) {
                sendJson(response, 429, { error: 'You’re searching a lot. Wait a moment and try again.' });
                return;
            }
            session.musicSearches.push(now);
            try {
                const query = new URL(request.url || '/', 'http://localhost').searchParams.get('q') || '';
                sendJson(response, 200, { results: await state.musicSearch.search(query) });
            } catch (error) {
                if (!error.statusCode) console.error(`Music search failed: ${error.message}`);
                sendJson(response, error.statusCode || 502, { error: error.statusCode ? error.message : 'Search failed. Please try again.' });
            }
            return;
        }

        // The site's SoundCloud player reports what's playing (and heartbeats while it plays).
        if (request.method === 'POST' && pathname === '/api/me/playing') {
            try {
                const body = await readJson(request);
                const previousReport = sitePlaying.get(session.userId);
                if (previousReport) fun.recordListening(state, signedInAccount, (Date.now() - previousReport.at) / 1000);
                if (!body.playing) {
                    sitePlaying.delete(session.userId);
                    sendJson(response, 200, { ok: true });
                    return;
                }
                const track = features.cleanDisplayText(typeof body.track === 'string' ? body.track.slice(0, 120) : '', 120);
                const artist = features.cleanDisplayText(typeof body.artist === 'string' ? body.artist.slice(0, 80) : '', 80);
                const url = typeof body.url === 'string' ? body.url.trim() : '';
                const audius = body.source === 'audius';
                const valid = audius
                    ? validAudiusId(body.id) && (!url || AUDIUS_URL.test(url))
                    : SOUNDCLOUD_URL.test(url);
                if (!track || artist === null || !valid) {
                    sendJson(response, 400, { error: 'That doesn’t look like a song from the music player.' });
                    return;
                }
                sitePlaying.set(session.userId, audius
                    ? { track, artist, url: url || null, source: 'audius', id: body.id, at: Date.now() }
                    : { track, artist, url, source: 'soundcloud', at: Date.now() });
                sendJson(response, 200, { ok: true });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/kudos') {
            try {
                const body = await readJson(request);
                const targetId = cleanUsername(body.username).toLowerCase();
                const target = state.accounts.get(targetId);
                const note = features.cleanDisplayText(typeof body.note === 'string' ? body.note : '', features.MAX_KUDOS_NOTE_LENGTH);
                if (!target || target.banned) {
                    sendJson(response, 404, { error: 'That member could not be found.' });
                    return;
                }
                if (targetId === session.userId) {
                    sendJson(response, 400, { error: 'You can’t give kudos to yourself.' });
                    return;
                }
                if (note === null) {
                    sendJson(response, 400, { error: `Kudos notes can be up to ${features.MAX_KUDOS_NOTE_LENGTH} characters.` });
                    return;
                }
                if (maintenanceBlocks(state, signedInAccount) || accountIsMuted(signedInAccount)) {
                    sendJson(response, 403, { error: 'You can’t give kudos right now.' });
                    return;
                }
                const now = Date.now();
                const given = signedInAccount.kudos?.given || {};
                const lastGiven = Number(given[targetId]) || 0;
                if (now - lastGiven < features.KUDOS_COOLDOWN_MS) {
                    const hours = Math.ceil((features.KUDOS_COOLDOWN_MS - (now - lastGiven)) / 3600000);
                    sendJson(response, 429, { error: `You already gave ${target.username} kudos today. Try again in ${hours} hour${hours === 1 ? '' : 's'}.` });
                    return;
                }
                const result = await withAuthLock(state, async () => {
                    const previousTarget = structuredClone(target.kudos || { count: 0, recent: [], given: {} });
                    const previousGiver = structuredClone(signedInAccount.kudos || { count: 0, recent: [], given: {} });
                    const previousInbox = target.kudosInbox;
                    // A ghosted member can still give kudos, but nothing they write gets through.
                    const entry = { from: signedInAccount.username, note: accountIsGhosted(signedInAccount) ? '' : note, at: new Date(now).toISOString() };
                    target.kudos = { count: 0, recent: [], given: {}, ...target.kudos };
                    target.kudos.count += 1;
                    target.kudos.recent = [...(target.kudos.recent || []), entry].slice(-features.KUDOS_LOG_LIMIT);
                    const announcement = plus.queueKudos(target, entry);
                    signedInAccount.kudos = { count: 0, recent: [], given: {}, ...signedInAccount.kudos };
                    // Drop cooldown entries that have expired so this map stays small.
                    signedInAccount.kudos.given = Object.fromEntries(Object.entries({ ...signedInAccount.kudos.given, [targetId]: now })
                        .filter(([, at]) => now - at < features.KUDOS_COOLDOWN_MS));
                    plus.evaluateAchievements(target);
                    try {
                        await saveAccounts(state, userStorePath, [targetId, session.userId]);
                        plus.liveSend(state, [targetId], 'kudos', announcement);
                        return { kudos: { count: target.kudos.count } };
                    } catch (error) {
                        target.kudos = previousTarget;
                        signedInAccount.kudos = previousGiver;
                        target.kudosInbox = previousInbox;
                        console.error(`Could not save kudos: ${error.message}`);
                        return null;
                    }
                });
                if (!result) {
                    sendJson(response, 500, { error: 'Your kudos could not be saved. Please try again.' });
                    return;
                }
                sendJson(response, 201, result);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/scheduled' && request.method === 'GET') {
            const items = state.extras.scheduled.messages
                .filter(item => item.userId === session.userId)
                .sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt))
                .map(({ userId, ...item }) => ({
                    ...item,
                    channelName: item.channelId ? channelDisplayName(state, item.channelId) : null,
                    recipient: item.recipientId ? state.accounts.get(item.recipientId)?.username || item.recipientId : null
                }));
            sendJson(response, 200, { scheduled: items });
            return;
        }

        if (pathname === '/api/scheduled' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const content = typeof body.content === 'string' ? body.content.trim() : '';
                const sendAt = typeof body.sendAt === 'string' ? Date.parse(body.sendAt) : NaN;
                const now = Date.now();
                if (!content || content.length > MAX_MESSAGE_LENGTH) {
                    sendJson(response, 400, { error: `Scheduled messages need text of up to ${MAX_MESSAGE_LENGTH} characters.` });
                    return;
                }
                if (!Number.isFinite(sendAt) || sendAt < now + 30 * 1000 || sendAt > now + features.MAX_SCHEDULE_AHEAD_MS) {
                    sendJson(response, 400, { error: 'Pick a time at least a minute from now and within 30 days.' });
                    return;
                }
                const item = { id: 0, userId: session.userId, content, sendAt: new Date(sendAt).toISOString(), createdAt: new Date(now).toISOString() };
                if (typeof body.channel === 'string' && body.channel) {
                    if (!getChannel(state, body.channel) || !canAccessChannel(state, body.channel, session.userId)) {
                        sendJson(response, 404, { error: 'Channel not found.' });
                        return;
                    }
                    if (body.channel === ORBIT_VORTEX_CHANNEL_ID) {
                        sendJson(response, 400, { error: 'Messages can’t be scheduled in #vortex-global.' });
                        return;
                    }
                    if (getChannel(state, body.channel).staffPost && !STAFF_ROLES.has(state.accounts.get(session.userId)?.role)) {
                        sendJson(response, 403, { error: 'Only staff can post there.' });
                        return;
                    }
                    item.channelId = body.channel;
                } else if (typeof body.recipient === 'string' && body.recipient) {
                    const recipientId = cleanUsername(body.recipient).toLowerCase();
                    const recipient = state.accounts.get(recipientId);
                    if (!recipient || recipient.banned || recipientId === session.userId) {
                        sendJson(response, 404, { error: 'That direct message recipient is unavailable.' });
                        return;
                    }
                    item.recipientId = recipientId;
                } else {
                    sendJson(response, 400, { error: 'Choose a channel or a direct message recipient.' });
                    return;
                }
                const mine = state.extras.scheduled.messages.filter(entry => entry.userId === session.userId).length;
                if (mine >= features.MAX_SCHEDULED_PER_USER || state.extras.scheduled.messages.length >= features.MAX_SCHEDULED_TOTAL) {
                    sendJson(response, 409, { error: `You can have up to ${features.MAX_SCHEDULED_PER_USER} scheduled messages at once.` });
                    return;
                }
                item.id = state.extras.scheduled.nextId++;
                state.extras.scheduled.messages.push(item);
                try {
                    await saveExtras(state);
                } catch (error) {
                    state.extras.scheduled.messages = state.extras.scheduled.messages.filter(entry => entry.id !== item.id);
                    throw error;
                }
                const { userId, ...visible } = item;
                sendJson(response, 201, { scheduled: visible });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : 'Your message could not be scheduled.' });
            }
            return;
        }

        const scheduledMatch = pathname.match(/^\/api\/scheduled\/(\d+)$/);
        if (scheduledMatch && request.method === 'DELETE') {
            const id = Number(scheduledMatch[1]);
            const item = state.extras.scheduled.messages.find(entry => entry.id === id && entry.userId === session.userId);
            if (!item) {
                sendJson(response, 404, { error: 'That scheduled message could not be found.' });
                return;
            }
            const previous = state.extras.scheduled.messages;
            state.extras.scheduled.messages = previous.filter(entry => entry !== item);
            try {
                await saveExtras(state);
                sendJson(response, 200, { removed: id });
            } catch {
                state.extras.scheduled.messages = previous;
                sendJson(response, 500, { error: 'The scheduled message could not be removed.' });
            }
            return;
        }

        const interactionMatch = pathname.match(/^\/api\/messages\/(\d+)\/(rsvp|trivia)$/);
        if (interactionMatch && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const channelId = typeof body.channel === 'string' ? body.channel : '';
                const message = getChannelMessage(state, channelId, Number(interactionMatch[1]));
                const kind = interactionMatch[2] === 'rsvp' ? 'event' : 'trivia';
                if (!canAccessChannel(state, channelId, session.userId) || !message || message.kind !== kind
                    || message.deleted || isBlockedByViewer(state, session.userId, message)
                    || (message.recipientUserId && message.recipientUserId !== session.userId)) {
                    sendJson(response, 404, { error: kind === 'event' ? 'Event not found.' : 'Trivia round not found.' });
                    return;
                }
                if (maintenanceBlocks(state, signedInAccount) || accountIsMuted(signedInAccount)) {
                    sendJson(response, 403, { error: 'You can’t do that right now.' });
                    return;
                }
                const username = signedInAccount.username;
                const before = structuredClone(message[kind]);
                const previousRevision = message.revision;
                const previousChannelRevision = state.messageRevisions.get(channelId);
                let awardedXp = 0;
                if (kind === 'event') {
                    if (typeof body.going !== 'boolean') {
                        sendJson(response, 400, { error: 'Choose whether you are going.' });
                        return;
                    }
                    if (Date.parse(message.event.startsAt) < Date.now() - 6 * 60 * 60 * 1000) {
                        sendJson(response, 400, { error: 'This event has already happened.' });
                        return;
                    }
                    const going = (message.event.going || []).filter(name => name.toLowerCase() !== session.userId);
                    if (body.going) going.push(username);
                    message.event.going = going.slice(0, 500);
                } else {
                    const trivia = message.trivia;
                    if (trivia.closed || Date.parse(trivia.endsAt) <= Date.now()) {
                        sendJson(response, 400, { error: 'This trivia round has ended.' });
                        return;
                    }
                    if (!Number.isSafeInteger(body.option) || body.option < 0 || body.option >= trivia.options.length) {
                        sendJson(response, 400, { error: 'Choose one of the answers.' });
                        return;
                    }
                    if (message.author.toLowerCase() === session.userId) {
                        sendJson(response, 403, { error: 'You started this round, so let someone else answer.' });
                        return;
                    }
                    if (Object.hasOwn(trivia.answers, session.userId)) {
                        sendJson(response, 409, { error: 'You already answered this round.' });
                        return;
                    }
                    trivia.answers[session.userId] = body.option;
                    if (body.option === trivia.answer) {
                        trivia.winner = username;
                        trivia.closed = true;
                        awardedXp = features.TRIVIA_WIN_XP;
                    }
                }
                touchMessage(state, message);
                try {
                    await saveMessages(state, { messages: [message] });
                } catch (error) {
                    message[kind] = before;
                    message.revision = previousRevision;
                    state.messageRevisions.set(channelId, previousChannelRevision);
                    throw error;
                }
                let levelUp = null;
                let unlocked = [];
                if (awardedXp) {
                    levelUp = features.addXp(signedInAccount, awardedXp).levelUp;
                    signedInAccount.triviaWins = (signedInAccount.triviaWins || 0) + 1;
                    unlocked = plus.evaluateAchievements(signedInAccount);
                    state.activityDirty = true;
                    state.activityDirtyAccounts.add(session.userId);
                    void persistActivity(state).catch(() => {});
                }
                sendJson(response, 200, { message, correct: kind === 'trivia' ? awardedXp > 0 : undefined, xp: awardedXp, levelUp, achievements: unlocked });
            } catch (error) {
                sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'That could not be saved.' });
            }
            return;
        }

        if (pathname === '/api/developer/announcements/scheduled') {
            if (signedInAccount.role !== 'developer') {
                sendJson(response, 403, { error: 'Developer access is required.' });
                return;
            }
            sendJson(response, 200, { scheduled: [...state.extras.scheduled.announcements].sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt)) });
            return;
        }
        const scheduledAnnouncementMatch = pathname.match(/^\/api\/developer\/announcements\/scheduled\/(\d+)$/);
        if (scheduledAnnouncementMatch && request.method === 'DELETE') {
            if (signedInAccount.role !== 'developer') {
                sendJson(response, 403, { error: 'Developer access is required.' });
                return;
            }
            const id = Number(scheduledAnnouncementMatch[1]);
            const previous = state.extras.scheduled.announcements;
            if (!previous.some(item => item.id === id)) {
                sendJson(response, 404, { error: 'That scheduled announcement could not be found.' });
                return;
            }
            state.extras.scheduled.announcements = previous.filter(item => item.id !== id);
            try {
                await saveExtras(state);
                sendJson(response, 200, { removed: id });
            } catch {
                state.extras.scheduled.announcements = previous;
                sendJson(response, 500, { error: 'The scheduled announcement could not be removed.' });
            }
            return;
        }

        if (pathname.startsWith('/api/community/')) {
            if (!isCommunityManager) {
                sendJson(response, 403, { error: 'Owner or developer access is required.' });
                return;
            }
            if (request.method === 'GET' && pathname === '/api/community/analytics') {
                const days = Number(new URL(request.url || '/', 'http://localhost').searchParams.get('days') || 14);
                const range = [7, 14, 30, 90].includes(days) ? days : 14;
                sendJson(response, 200, {
                    analytics: features.analyticsSummary(state.extras, state.accounts, id => channelDisplayName(state, id), Date.now(), range),
                    online: new Set([...state.sessions.values()].filter(current => Date.now() - current.lastSeenAt < 45000).map(current => current.userId)).size
                });
                return;
            }
            if (request.method === 'GET' && pathname === '/api/community/settings') {
                const { qotd, birthdays, maintenance } = state.extras.settings;
                sendJson(response, 200, {
                    settings: {
                        maintenance,
                        qotd: { ...qotd, hourUtc: Number.isInteger(qotd.hourUtc) ? qotd.hourUtc : 15, queueLength: qotd.queue.length },
                        birthdays
                    },
                    channels: CHANNELS.filter(channel => channel.id !== ORBIT_VORTEX_CHANNEL_ID).map(channel => ({ id: channel.id, name: channel.name }))
                });
                return;
            }
            if (request.method === 'PUT' && pathname === '/api/community/settings') {
                try {
                    const body = await readJson(request);
                    const settings = state.extras.settings;
                    const previous = structuredClone(settings);
                    const validChannel = id => CHANNELS.some(channel => channel.id === id && channel.id !== ORBIT_VORTEX_CHANNEL_ID);
                    if (body.maintenance !== undefined) {
                        const message = features.cleanDisplayText(body.maintenance.message ?? '', 200);
                        if (typeof body.maintenance.enabled !== 'boolean' || message === null) {
                            sendJson(response, 400, { error: 'Maintenance needs an on/off value and a message of up to 200 characters.' });
                            return;
                        }
                        const turningOn = body.maintenance.enabled && !settings.maintenance.enabled;
                        Object.assign(settings.maintenance, {
                            enabled: body.maintenance.enabled,
                            message,
                            lockChat: Boolean(body.maintenance.lockChat),
                            startedAt: body.maintenance.enabled ? (turningOn ? new Date().toISOString() : settings.maintenance.startedAt) : null,
                            by: body.maintenance.enabled ? signedInAccount.username : null
                        });
                    }
                    if (body.qotd !== undefined) {
                        const { enabled, channelId, hourUtc, addQuestion } = body.qotd;
                        if ((enabled !== undefined && typeof enabled !== 'boolean')
                            || (channelId !== undefined && !validChannel(channelId))
                            || (hourUtc !== undefined && (!Number.isInteger(hourUtc) || hourUtc < 0 || hourUtc > 23))) {
                            Object.assign(settings, previous);
                            sendJson(response, 400, { error: 'Question of the day settings are invalid.' });
                            return;
                        }
                        if (enabled !== undefined) settings.qotd.enabled = enabled;
                        if (channelId !== undefined) settings.qotd.channelId = channelId;
                        if (hourUtc !== undefined) settings.qotd.hourUtc = hourUtc;
                        if (addQuestion !== undefined) {
                            const question = features.cleanDisplayText(addQuestion, features.MAX_QOTD_LENGTH);
                            if (!question || question.length < 5 || settings.qotd.queue.length >= features.MAX_QOTD_QUEUE) {
                                Object.assign(settings, previous);
                                sendJson(response, 400, { error: `Questions need 5–${features.MAX_QOTD_LENGTH} characters, and the queue holds up to ${features.MAX_QOTD_QUEUE}.` });
                                return;
                            }
                            settings.qotd.queue.push(question);
                        }
                        if (body.qotd.clearQueue === true) settings.qotd.queue = [];
                    }
                    if (body.birthdays !== undefined) {
                        const { enabled, channelId } = body.birthdays;
                        if ((enabled !== undefined && typeof enabled !== 'boolean') || (channelId !== undefined && !validChannel(channelId))) {
                            Object.assign(settings, previous);
                            sendJson(response, 400, { error: 'Birthday settings are invalid.' });
                            return;
                        }
                        if (enabled !== undefined) settings.birthdays.enabled = enabled;
                        if (channelId !== undefined) settings.birthdays.channelId = channelId;
                    }
                    try {
                        await saveExtras(state);
                    } catch (error) {
                        Object.assign(settings, previous);
                        throw error;
                    }
                    plus.recordAudit(state, {
                        actor: signedInAccount.username,
                        action: 'settings.update',
                        details: ['maintenance', 'qotd', 'birthdays'].filter(key => body[key] !== undefined).join(', ')
                    });
                    sendJson(response, 200, { settings });
                } catch (error) {
                    sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : 'Settings could not be saved.' });
                }
                return;
            }
            if (request.method === 'POST' && pathname === '/api/community/qotd/post') {
                const qotd = state.extras.settings.qotd;
                if (!getChannel(state, qotd.channelId)) {
                    sendJson(response, 400, { error: 'Choose a channel for the question of the day first.' });
                    return;
                }
                try {
                    const message = await postQuestionOfTheDay(state);
                    await saveExtras(state);
                    sendJson(response, 201, { message });
                } catch (error) {
                    console.error(`Could not post question of the day: ${error.message}`);
                    sendJson(response, 500, { error: 'The question could not be posted.' });
                }
                return;
            }
            if (request.method === 'GET' && pathname === '/api/community/appeals') {
                const appeals = [...state.extras.appeals.items]
                    .sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || b.id - a.id)
                    .map(appeal => {
                        const account = state.accounts.get(appeal.userId);
                        return {
                            ...appeal,
                            stillBanned: Boolean(account?.banned),
                            warnings: account?.warnings?.length || 0
                        };
                    });
                sendJson(response, 200, { appeals });
                return;
            }
            const appealMatch = pathname.match(/^\/api\/community\/appeals\/(\d+)$/);
            if (request.method === 'POST' && appealMatch) {
                try {
                    const body = await readJson(request);
                    const appeal = state.extras.appeals.items.find(item => item.id === Number(appealMatch[1]));
                    const note = features.cleanDisplayText(typeof body.note === 'string' ? body.note : '', 300);
                    if (!appeal) {
                        sendJson(response, 404, { error: 'Appeal not found.' });
                        return;
                    }
                    if (!['accepted', 'denied'].includes(body.decision) || note === null) {
                        sendJson(response, 400, { error: 'Choose accept or deny, with an optional note of up to 300 characters.' });
                        return;
                    }
                    if (appeal.status !== 'open') {
                        sendJson(response, 409, { error: 'That appeal has already been reviewed.' });
                        return;
                    }
                    const account = state.accounts.get(appeal.userId);
                    if (body.decision === 'accepted' && account
                        && rankProtected(signedInAccount, account)) {
                        sendJson(response, 403, { error: 'Your role cannot unban that account.' });
                        return;
                    }
                    const previousAppeal = { ...appeal };
                    Object.assign(appeal, { status: body.decision, reviewedBy: signedInAccount.username, reviewedAt: new Date().toISOString(), note });
                    try {
                        if (body.decision === 'accepted' && account?.banned) {
                            await updateAccountFields(state, account, { banned: false }, userStorePath);
                        }
                        await saveExtras(state);
                    } catch (error) {
                        Object.assign(appeal, previousAppeal);
                        throw error;
                    }
                    plus.recordAudit(state, { actor: signedInAccount.username, action: `appeal.${body.decision}`, target: appeal.username, details: note || '' });
                    sendJson(response, 200, { appeal });
                } catch (error) {
                    sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'The appeal could not be updated.' });
                }
                return;
            }
            if (request.method === 'GET' && pathname === '/api/community/backup/daily') {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can see backups.' });
                    return;
                }
                sendJson(response, 200, { onDisk: Boolean(state.database), last: state.database?.get('backup') || null });
                return;
            }
            if (request.method === 'GET' && pathname === '/api/community/backup') {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can download backups.' });
                    return;
                }
                const includeMedia = new URL(request.url || '/', 'http://localhost').searchParams.get('media') !== '0';
                const stripMedia = message => includeMedia ? message : { ...message, image: message.image ? '[image omitted]' : null, audio: message.audio ? '[audio omitted]' : undefined };
                // Other developers' backups leave out ghosts and what ghosted members wrote.
                const everything = features.readsGhosts(session.userId);
                const shown = list => (everything ? list : list.filter(message => !message.ghost)).map(stripMedia);
                const accounts = [...state.accounts.values()].map(account => {
                    // `kit` holds private notes and reminders, which are for that member's eyes only.
                    const { salt, passwordHash, vortex, totp, pushSubscriptions, kit, ...rest } = account;
                    const safe = { ...rest, vortex: vortex ? { ...vortex, tokens: null } : vortex, totpEnabled: Boolean(totp?.enabled) };
                    if (!everything) {
                        delete safe.ghosted;
                        delete safe.ghostedUntil;
                        delete safe.ghostedBy;
                        if (Array.isArray(safe.guestbook)) safe.guestbook = safe.guestbook.filter(entry => !entry.ghost);
                    }
                    if (!includeMedia) {
                        for (const field of MEDIA_FIELDS) if (safe[field]) safe[field] = `[${field} omitted]`;
                    }
                    return safe;
                });
                const backup = {
                    format: 'orbit-backup',
                    version: 1,
                    createdAt: new Date().toISOString(),
                    createdBy: signedInAccount.username,
                    includesMedia: includeMedia,
                    accounts,
                    announcements: state.announcements.map(item => includeMedia ? item : { ...item, image: item.image ? '[image omitted]' : null }),
                    messages: Object.fromEntries([...state.messages].map(([id, list]) => [id, shown(list)])),
                    directMessages: Object.fromEntries([...state.directMessages].map(([id, list]) => [id, shown(list)])),
                    privateChannels: [...state.privateChannels.values()],
                    reports: state.reports,
                    community: everything
                        ? { ...state.extras, plus: { ...state.extras.plus, vapid: null } }
                        : nexus.withoutGhosts({
                            ...state.extras,
                            audit: { ...state.extras.audit, items: state.extras.audit.items.filter(item => plus.canSeeAudit(state, signedInAccount, item)) },
                            plus: { ...state.extras.plus, vapid: null }
                        })
                };
                const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
                // Bypass the privacy replacer: a backup must keep every vote and answer.
                response.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Disposition': `attachment; filename="orbit-backup-${stamp}.json"`,
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff'
                });
                response.end(JSON.stringify(backup));
                return;
            }
            sendJson(response, 404, { error: 'Community tool not found.' });
            return;
        }

        if (request.method === 'GET' && (pathname === '/api/settings/vortex' || pathname === '/api/vortex/status')) {
            sendJson(response, 200, { vortex: safeVortexProfile(signedInAccount) });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/settings/vortex/disconnect') {
            try {
                const current = signedInAccount.vortex;
                if (current?.tokens?.refreshToken) {
                    const client = getVortexClient(state);
                    await client.revoke(current.tokens.refreshToken).catch(error => {
                        console.warn(`Could not revoke Vortex token for ${signedInAccount.username}: ${error.message}`);
                    });
                }
                signedInAccount.vortex = { linked: false };
                rebuildVortexLookup(state);
                await saveVortexAccount(state, signedInAccount);
                sendJson(response, 200, { ok: true, vortex: safeVortexProfile(signedInAccount) });
            } catch (error) {
                console.error(`Vortex disconnect failed: ${error.message}`);
                sendJson(response, 500, { error: 'Could not disconnect Vortex right now. Please try again.' });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/notifications') {
            const after = Number(new URL(request.url || '/', 'http://localhost').searchParams.get('after') || 0);
            if (!Number.isSafeInteger(after) || after < 0) {
                sendJson(response, 400, { error: 'Notification cursor is invalid.' });
                return;
            }
            sendJson(response, 200, {
                notifications: state.announcements.filter(announcement => announcement.id > after
                    && (!announcement.expiresAt || Date.parse(announcement.expiresAt) > Date.now())),
                readId: signedInAccount.announcementReadId || 0
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/notifications/read') {
            try {
                const body = await readJson(request);
                const latestId = state.announcements.at(-1)?.id || 0;
                if (!Number.isSafeInteger(body.id) || body.id < 0 || body.id > latestId) {
                    sendJson(response, 400, { error: 'Notification read position is invalid.' });
                    return;
                }
                let readId;
                try {
                    readId = await withAuthLock(state, async () => {
                        const previousReadId = signedInAccount.announcementReadId || 0;
                        signedInAccount.announcementReadId = Math.max(previousReadId, body.id);
                        try {
                            await saveAccounts(state, userStorePath, [session.userId]);
                        } catch (error) {
                            signedInAccount.announcementReadId = previousReadId;
                            throw error;
                        }
                        return signedInAccount.announcementReadId;
                    });
                } catch (error) {
                    console.error(`Could not save notification read state: ${error.message}`);
                    sendJson(response, 500, { error: 'Your notification read state could not be saved.' });
                    return;
                }
                sendJson(response, 200, { readId });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/developer/announcements') {
            if (signedInAccount.role !== 'developer') {
                sendJson(response, 403, { error: 'Developer access is required to send announcements.' });
                return;
            }
            if (request.method !== 'POST') {
                sendJson(response, 405, { error: 'Method not allowed.' });
                return;
            }
            try {
                const body = await readJson(request);
                const title = typeof body.title === 'string' ? body.title.trim() : '';
                const content = typeof body.body === 'string' ? body.body.trim() : '';
                const category = body.category || 'update';
                const image = body.image === undefined || body.image === null ? null : body.image;
                const publishAt = body.publishAt ? Date.parse(body.publishAt) : null;
                const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
                const nowTime = Date.now();
                if ((publishAt !== null && (!Number.isFinite(publishAt) || publishAt < nowTime + 30000 || publishAt > nowTime + features.MAX_SCHEDULE_AHEAD_MS))
                    || (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= (publishAt || nowTime) + 60000))) {
                    sendJson(response, 400, { error: 'Schedule it at least a minute ahead and within 30 days, and make it expire after it is published.' });
                    return;
                }
                if (!title || title.length > MAX_ANNOUNCEMENT_TITLE_LENGTH
                    || !content || content.length > MAX_ANNOUNCEMENT_BODY_LENGTH
                    || (image !== null && !validProfileImage(image, MAX_ANNOUNCEMENT_IMAGE_BYTES))
                    || !ANNOUNCEMENT_CATEGORIES.has(category)) {
                    sendJson(response, 400, {
                        error: 'Enter a title and message, choose a valid category, and attach a supported image up to 512 KB.'
                    });
                    return;
                }
                if (publishAt !== null) {
                    const item = {
                        id: state.extras.scheduled.nextId++,
                        title, body: content, image, category,
                        author: signedInAccount.username,
                        publishAt: new Date(publishAt).toISOString(),
                        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null
                    };
                    state.extras.scheduled.announcements.push(item);
                    try {
                        await saveExtras(state);
                    } catch (error) {
                        state.extras.scheduled.announcements = state.extras.scheduled.announcements.filter(entry => entry !== item);
                        console.error(`Could not schedule announcement: ${error.message}`);
                        sendJson(response, 500, { error: 'The announcement could not be scheduled. Please try again.' });
                        return;
                    }
                    sendJson(response, 201, { scheduled: item });
                    return;
                }
                let announcement;
                try {
                    announcement = await withAuthLock(state, async () => {
                        const previousAnnouncements = [...state.announcements];
                        const previousNextId = state.nextAnnouncementId;
                        const id = Math.max(state.nextAnnouncementId, Date.now() * 1000);
                        announcement = {
                            id,
                            title,
                            body: content,
                            image,
                            category,
                            author: signedInAccount.username,
                            createdAt: new Date().toISOString(),
                            expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null
                        };
                        state.nextAnnouncementId = id + 1;
                        state.announcements.push(announcement);
                        if (state.announcements.length > MAX_ANNOUNCEMENTS) {
                            state.announcements.splice(0, state.announcements.length - MAX_ANNOUNCEMENTS);
                        }
                        try {
                            await saveAnnouncements(state);
                        } catch (error) {
                            state.announcements = previousAnnouncements;
                            state.nextAnnouncementId = previousNextId;
                            throw error;
                        }
                        return announcement;
                    });
                } catch (error) {
                    console.error(`Could not save developer announcement: ${error.message}`);
                    error.statusCode = 500;
                    error.message = 'The announcement could not be saved. Please try again.';
                    throw error;
                }
                plus.liveSend(state, null, 'announcement', { id: announcement.id });
                sendJson(response, 201, { announcement });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        const isStaffRoute = pathname.startsWith('/api/staff/');
        if (pathname.startsWith('/api/admin/') || isStaffRoute) {
            if (isStaffRoute
                ? !STAFF_PANEL_ROLES.has(signedInAccount.role)
                : !OWNER_TOOL_ROLES.has(signedInAccount.role)) {
                sendJson(response, 403, {
                    error: isStaffRoute
                        ? 'A staff rank is required for staff actions.'
                        : 'Owner access is required for developer tools.'
                });
                return;
            }
            // Alt detection: admins and up (owner tools, plus managers/admins on the
            // staff panel). The outer gate already let the right ranks into each path.
            if (request.method === 'GET' && (pathname === '/api/admin/alts' || pathname === '/api/staff/alts')) {
                if (!ADMIN_PLUS_ROLES.has(signedInAccount.role)) {
                    sendJson(response, 403, { error: 'Admins and up can see connected accounts.' });
                    return;
                }
                sendJson(response, 200, { alts: alts.findAlts(state), busyNetworkAccounts: alts.BUSY_NETWORK_ACCOUNTS });
                return;
            }
            // Developer-only: who is in which call right now (voice channels and private calls).
            if (request.method === 'GET' && pathname === '/api/admin/calls') {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can see who is in calls.' });
                    return;
                }
                const now = Date.now();
                const calls = [];
                for (const [roomId, room] of state.voiceRooms) {
                    pruneVoiceRoom(room, now);
                    if (!room.size) { finalizeVoiceRoom(state, roomId, room); continue; }
                    const channel = VOICE_CHANNELS.find(item => item.id === roomId);
                    const dmUsers = dmRoomUsers(roomId);
                    calls.push({
                        id: roomId,
                        kind: channel ? 'channel' : dmUsers ? 'call' : 'group',
                        name: channel ? channel.name : dmUsers ? 'Private call' : 'Group call',
                        members: voiceMembers(state, room)
                    });
                }
                calls.sort((a, b) => b.members.length - a.members.length);
                const history = [...(state.callHistory || [])].reverse().slice(0, 60);
                sendJson(response, 200, { calls, history });
                return;
            }
            // Developer-only: read-only look at direct messages between members.
            if (request.method === 'GET' && pathname === '/api/admin/dms') {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can read direct messages.' });
                    return;
                }
                const conversations = [];
                for (const [key, messages] of state.directMessages) {
                    const real = messages.filter(message => !message.deleted && (!message.ghost || features.readsGhosts(session.userId)));
                    if (!real.length) continue;
                    const [a, b] = key.split(':');
                    const last = real.at(-1);
                    conversations.push({
                        key,
                        users: [state.accounts.get(a)?.username || a, state.accounts.get(b)?.username || b],
                        count: real.length,
                        lastAt: Date.parse(last.createdAt) || 0,
                        preview: String(last.content || (last.image ? '📷 Photo' : last.attachment ? '📎 File' : '')).slice(0, 80)
                    });
                }
                conversations.sort((a, b) => b.lastAt - a.lastAt);
                sendJson(response, 200, { conversations });
                return;
            }
            const dmPeekMatch = pathname.match(/^\/api\/admin\/dms\/([^/]{1,90})$/);
            if (request.method === 'GET' && dmPeekMatch) {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can read direct messages.' });
                    return;
                }
                let key;
                try {
                    key = decodeURIComponent(dmPeekMatch[1]).toLowerCase();
                } catch {
                    sendJson(response, 400, { error: 'Invalid conversation.' });
                    return;
                }
                const [a, b] = key.split(':');
                if (!a || !b || a >= b) {
                    sendJson(response, 400, { error: 'Invalid conversation.' });
                    return;
                }
                const full = new URL(request.url || '/', 'http://localhost').searchParams.get('full') === '1';
                const kept = (state.directMessages.get(key) || [])
                    .filter(message => !message.deleted && (!message.ghost || features.readsGhosts(session.userId)));
                const messages = (full ? kept : kept.slice(-200))
                    .map(message => ({
                        id: message.id,
                        from: state.accounts.get(message.senderId)?.username || message.senderId,
                        text: String(message.content || ''),
                        image: message.image ? directMessageView({ ...message }).image : null,
                        attachment: message.attachment ? (message.attachment.name || 'file') : null,
                        hidden: Boolean(message.ghost),
                        at: Date.parse(message.createdAt) || 0
                    }));
                sendJson(response, 200, {
                    key,
                    users: [state.accounts.get(a)?.username || a, state.accounts.get(b)?.username || b],
                    messages,
                    total: kept.length,
                    hasMore: !full && kept.length > messages.length
                });
                return;
            }
            // IP bans: owner tools can list and lift them.
            if (!isStaffRoute && pathname === '/api/admin/ip-bans' && request.method === 'GET') {
                sendJson(response, 200, { bans: alts.ipBans(state).map(alts.banView).reverse() });
                return;
            }
            const ipBanMatch = !isStaffRoute && pathname.match(/^\/api\/admin\/ip-bans\/([a-f0-9]{12})$/);
            if (ipBanMatch && request.method === 'DELETE') {
                const bans = alts.ipBans(state);
                const index = bans.findIndex(ban => ban.id === ipBanMatch[1]);
                if (index < 0) {
                    sendJson(response, 404, { error: 'That IP ban was already lifted.' });
                    return;
                }
                const [lifted] = bans.splice(index, 1);
                try {
                    await saveExtras(state);
                } catch (error) {
                    bans.splice(index, 0, lifted);
                    sendJson(response, 500, { error: 'The IP ban could not be lifted. Please try again.' });
                    return;
                }
                plus.recordAudit(state, { actor: signedInAccount.username, action: 'member.unipban', target: lifted.username, details: 'IP ban lifted' });
                sendJson(response, 200, { ok: true });
                return;
            }
            const accountsPath = isStaffRoute ? '/api/staff/members' : '/api/admin/accounts';
            const accountPathPrefix = `${accountsPath}/`;
            if (request.method === 'GET' && pathname === accountsPath) {
                const adminPlus = ADMIN_PLUS_ROLES.has(signedInAccount.role);
                const accounts = [...state.accounts.values()]
                    .filter(account => !isStaffRoute || (
                        // Admins and up see banned accounts too, so they can unban them.
                        (adminPlus || !account.banned)
                        && roleRank(account.role) > roleRank(signedInAccount.role)
                    ))
                    .map(account => isStaffRoute
                        ? staffAccount(account, state, signedInAccount, { warnings: adminPlus })
                        : adminListAccount(account, state, signedInAccount))
                    .sort(compareMembersByRole);
                sendJson(response, 200, { accounts });
                return;
            }
            if (request.method === 'POST' && pathname.startsWith(accountPathPrefix)) {
                let username;
                try {
                    username = decodeURIComponent(pathname.slice(accountPathPrefix.length)).toLowerCase();
                } catch {
                    sendJson(response, 400, { error: 'Invalid account name.' });
                    return;
                }
                const target = state.accounts.get(username);
                if (!target) {
                    sendJson(response, 404, { error: 'Account not found.' });
                    return;
                }
                try {
                    const body = keepUnchangedMedia(await readJson(request));
                    const action = body.action;
                    if (roleRank(target.role) <= roleRank(signedInAccount.role) && signedInAccount.role !== 'developer'
                        && (isStaffRoute || (target.username.toLowerCase() !== session.userId && rankProtected(signedInAccount, target)))) {
                        sendJson(response, 403, { error: 'Staff can only take action on accounts with a lower rank.' });
                        return;
                    }
                    if (isStaffRoute && !STAFF_PERMISSIONS[signedInAccount.role]?.has(action)) {
                        sendJson(response, 403, { error: 'Your staff rank cannot perform that action.' });
                        return;
                    }
                    if (signedInAccount.role === 'trialmod' && action === 'mute' && Number(body.minutes) > TRIAL_MOD_MAX_MINUTES) {
                        sendJson(response, 403, { error: `Trial mods can mute for up to ${TRIAL_MOD_MAX_MINUTES} minutes.` });
                        return;
                    }
                    if (action === 'password') {
                        // Developers can set a new password for someone who forgot theirs.
                        // The old password is never shown (it's only stored as a hash).
                        const targetId = target.username.toLowerCase();
                        if (isStaffRoute || signedInAccount.role !== 'developer') {
                            sendJson(response, 403, { error: 'Only developers can reset passwords.' });
                            return;
                        }
                        if (targetId === session.userId || target.role === 'developer') {
                            sendJson(response, 403, { error: 'Developer passwords can only be changed by their owner (use Forgot password).' });
                            return;
                        }
                        const generated = body.password === undefined || body.password === null || body.password === '';
                        const password = generated ? generateTemporaryPassword() : body.password;
                        if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
                            sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' });
                            return;
                        }
                        if (state.supabaseClients) {
                            if (!target.authUserId) {
                                sendJson(response, 409, { error: 'This account came from older data and has no sign-in yet. Ask them to sign up again with the same username and email.' });
                                return;
                            }
                            const { error: updateError } = await state.supabaseClients.admin.auth.admin.updateUserById(target.authUserId, { password });
                            if (updateError) throw new Error(`Could not reset the password: ${updateError.message}`);
                            await logins.remember(state, target.authUserId, password);
                        } else {
                            await updateAccountFields(state, target, await hashPassword(password), userStorePath);
                        }
                        // Sign them out everywhere so only the new password works.
                        for (const [id, activeSession] of state.sessions) {
                            if (activeSession.userId === targetId) state.sessions.delete(id);
                        }
                        console.log(`${signedInAccount.username} reset the password for ${target.username}.`);
                        sendJson(response, 200, { ok: true, username: target.username, password, generated });
                        return;
                    }
                    const previous = { ...target, warnings: [...target.warnings] };
                    let warningAlert = null;
                    let ipBan = null;
                    if (action === 'role') {
                        // Ranks can be handed out up to just below your own (owners can
                        // name other owners; only developers make developers elsewhere).
                        const actorRank = roleRank(signedInAccount.role);
                        // Only developers hand out Co-Dev.
                        const canAssign = ACCOUNT_ROLES.has(body.role) && body.role !== 'developer'
                            && (signedInAccount.role === 'developer'
                                || signedInAccount.role === 'owner' && body.role !== 'codev'
                                || roleRank(body.role) > actorRank);
                        if (!canAssign || rankProtected(signedInAccount, target)) {
                            sendJson(response, 400, { error: 'That account rank cannot be changed by your role.' });
                            return;
                        }
                        target.role = body.role;
                    } else if (action === 'profile') {
                        const bio = typeof body.bio === 'string' ? body.bio.trim() : null;
                        const avatar = body.avatar === undefined ? (target.avatar ?? null) : body.avatar === null ? null : body.avatar;
                        const music = body.music === undefined ? (target.music ?? null) : body.music === null ? null : body.music;
                        const status = body.status ?? target.status;
                        const banner = body.banner === undefined ? (target.banner ?? null) : body.banner === null ? null : body.banner;
                        const decoration = body.decoration ?? target.decoration ?? 'none';
                        const profileEffect = body.profileEffect ?? target.profileEffect ?? 'none';
                        if (bio === null || bio.length > MAX_BIO_LENGTH
                            || (avatar !== null && !validAvatar(avatar))
                            || (music !== null && !validMusic(music))
                            || !PROFILE_STATUSES.has(status)
                            || (status === 'invisible' && target.status !== 'invisible')
                            || (banner !== null && !validProfileImage(banner, MAX_BANNER_BYTES, MAX_BANNER_GIF_BYTES))
                            || !PROFILE_DECORATIONS.has(decoration)
                            || !PROFILE_EFFECTS.has(profileEffect)
                            || (body.profileBg && !parseProfileBg(body.profileBg))
                            || (body.bgImage && !validProfileImage(body.bgImage, MAX_BACKGROUND_BYTES, MAX_BACKGROUND_GIF_BYTES))) {
                            sendJson(response, 400, { error: 'Profile details are invalid.' });
                            return;
                        }
                        if (body.decorationImage !== undefined && body.decorationImage !== null) {
                            sendJson(response, 400, { error: 'Custom avatar decorations are not supported. Choose a preset instead.' });
                            return;
                        }
                        const avatarPos = body.avatarPos === undefined ? (target.avatarPos ?? null) : parseAvatarPos(body.avatarPos);
                        const profileBg = body.profileBg === undefined ? (target.profileBg ?? null) : parseProfileBg(body.profileBg);
                        const bgImage = body.bgImage === undefined ? (target.bgImage ?? null) : body.bgImage || null;
                        Object.assign(target, { bio, avatar, avatarPos, music, status, banner, decoration, profileEffect, profileBg, bgImage });
                    } else if (action === 'ghost') {
                        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
                        const minutes = Number(body.minutes);
                        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080 || reason.length > 240) {
                            sendJson(response, 400, { error: 'Choose a duration from 1 minute to 7 days, and keep the note under 240 characters.' });
                            return;
                        }
                        // Someone else may have ghosted them already; both last, and neither is told about the other.
                        const now = Date.now();
                        const active = accountIsGhosted(target, now);
                        const alone = !active || (target.ghostedBy || []).every(id => id === session.userId);
                        const until = now + minutes * 60000;
                        target.ghostedBy = [...new Set([...(active ? target.ghostedBy || [] : []), session.userId])];
                        target.ghostedUntil = alone ? until : target.ghostedUntil && Math.max(target.ghostedUntil, until);
                        target.ghosted = true;
                    } else if (action === 'mute' || action === 'timeout') {
                        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
                        const minutes = Number(body.minutes);
                        const channel = CHANNELS.find(item => item.id === body.channel);
                        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080
                            || reason.length < 3 || reason.length > 240 || !channel) {
                            sendJson(response, 400, { error: 'Choose a duration from 1 minute to 7 days, enter a reason of 3–240 characters, and select a valid channel.' });
                            return;
                        }
                        const until = Date.now() + minutes * 60000;
                        if (action === 'mute') {
                            target.muteUntil = until;
                        } else {
                            target.muted = false;
                            target.mutedUntil = until;
                        }
                    } else if (action === 'unmute') {
                        target.muted = false;
                        target.muteUntil = null;
                    } else if (action === 'untimeout') {
                        target.mutedUntil = null;
                    } else if (action === 'warn') {
                        const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
                        if (reason.length < 3) {
                            sendJson(response, 400, { error: 'Add a warning reason of at least 3 characters.' });
                            return;
                        }
                        const warning = { reason, by: signedInAccount.username, createdAt: new Date().toISOString() };
                        target.warnings.push(warning);
                        target.warnings = target.warnings.slice(-50);
                        warningAlert = plus.queueWarning(target, warning);
                    } else if (action === 'excusewarn') {
                        // Admins and up can lift a warning (or all of them) off a record.
                        if (!ADMIN_PLUS_ROLES.has(signedInAccount.role)) {
                            sendJson(response, 403, { error: 'Admins and up can excuse warnings.' });
                            return;
                        }
                        if (!target.warnings.length) {
                            sendJson(response, 400, { error: `${target.username} has no warnings to excuse.` });
                            return;
                        }
                        if (body.all === true) {
                            body.excused = target.warnings.length;
                            target.warnings = [];
                        } else {
                            const at = typeof body.warningAt === 'string' ? body.warningAt : null;
                            const index = at ? target.warnings.findIndex(warning => warning.createdAt === at) : -1;
                            if (index < 0) {
                                sendJson(response, 404, { error: 'That warning was already excused.' });
                                return;
                            }
                            target.warnings.splice(index, 1);
                            body.excused = 1;
                        }
                    } else if (action === 'ipban') {
                        if (isStaffRoute || rankProtected(signedInAccount, target) || target.username.toLowerCase() === session.userId) {
                            sendJson(response, 400, { error: 'That account cannot be IP banned by your role.' });
                            return;
                        }
                        ipBan = alts.buildBan(state, target, { by: signedInAccount.username, reason: body.reason, network: body.network === true });
                        if (!ipBan.devices.length && !ipBan.prints.length && !ipBan.networks.length) {
                            sendJson(response, 400, { error: `There’s no device or network on record for ${target.username} yet, so there’s nothing to IP ban. A normal ban still works.` });
                            return;
                        }
                        target.banned = true;
                    } else if (action === 'ban' || action === 'unban') {
                        if (rankProtected(signedInAccount, target)) {
                            sendJson(response, 400, { error: 'That account cannot be banned by your role.' });
                            return;
                        }
                        target.banned = action === 'ban';
                    } else if (action === 'giftXp') {
                        const amount = Number(body.amount);
                        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
                        if (signedInAccount.role !== 'developer') {
                            sendJson(response, 403, { error: 'Only developers can gift XP.' });
                            return;
                        }
                        if (target.username.toLowerCase() === session.userId) {
                            sendJson(response, 400, { error: 'You already have unlimited XP.' });
                            return;
                        }
                        if (!Number.isInteger(amount) || amount < 1 || amount > 100000) {
                            sendJson(response, 400, { error: 'Gift between 1 and 100,000 XP.' });
                            return;
                        }
                        const pending = Array.isArray(target.xpGifts) ? target.xpGifts : [];
                        if (pending.length >= 50) {
                            sendJson(response, 400, { error: `${target.username} has 50 unclaimed gifts. Wait for them to claim some first.` });
                            return;
                        }
                        // The XP is added when they press "Claim".
                        plus.queueXpGift(state, target, { amount, from: signedInAccount.username, note });
                    } else if (action === 'removeXp') {
                        const amount = Number(body.amount);
                        if (signedInAccount.role !== 'developer') {
                            sendJson(response, 403, { error: 'Only developers can remove XP.' });
                            return;
                        }
                        if (!Number.isInteger(amount) || amount < 1 || amount > 1000000000) {
                            sendJson(response, 400, { error: 'Remove a whole number of XP, at least 1.' });
                            return;
                        }
                        const current = Math.max(0, Math.floor(Number(target.xp) || 0));
                        if (!current) {
                            sendJson(response, 400, { error: `${target.username} has no XP to remove.` });
                            return;
                        }
                        const removed = Math.min(amount, current);
                        target.xp = current - removed;
                        features.settleBalance(target);
                        target.weeklyXp = Math.max(0, Math.floor(Number(target.weeklyXp) || 0) - removed);
                        body.removed = removed;
                    } else if (action === 'unghost') {
                        // Lifts your own ghost (the site's owner lifts anyone's). One you can't see stays.
                        const by = target.ghostedBy || [];
                        const left = features.readsGhosts(session.userId) ? []
                            : by.includes(session.userId) ? by.filter(id => id !== session.userId) : null;
                        if (left?.length) target.ghostedBy = left;
                        else if (left) Object.assign(target, { ghosted: false, ghostedUntil: null, ghostedBy: [] });
                    } else {
                        sendJson(response, 400, { error: 'Unknown developer action.' });
                        return;
                    }
                    const result = await withAuthLock(state, async () => {
                        try {
                            await saveAccounts(state, userStorePath, [target.username.toLowerCase()]);
                            return true;
                        } catch (error) {
                            Object.assign(target, previous);
                            console.error(`Could not save developer action: ${error.message}`);
                            return false;
                        }
                    });
                    if (!result) {
                        sendJson(response, 500, { error: 'The change could not be saved. Please try again.' });
                        return;
                    }
                    if (action === 'role') unblockStaff(state);
                    if (action === 'ghost' || action === 'unghost') syncVoiceHush(state, target.username.toLowerCase());
                    plus.recordAudit(state, {
                        actor: signedInAccount.username,
                        action: `member.${action}`,
                        target: target.username,
                        details: [
                            action === 'role' ? `Now ${body.role}` : '',
                            action === 'giftXp' ? `+${Number(body.amount).toLocaleString('en-US')} XP` : '',
                            action === 'removeXp' ? `-${Number(body.removed).toLocaleString('en-US')} XP` : '',
                            action === 'excusewarn' ? `Excused ${body.excused} warning${body.excused === 1 ? '' : 's'}` : '',
                            Number.isInteger(Number(body.minutes)) && ['mute', 'ghost', 'timeout'].includes(action) ? `${body.minutes} min` : '',
                            typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : ''
                        ].filter(Boolean).join(' · ')
                    });
                    if (warningAlert) plus.liveSend(state, [target.username.toLowerCase()], 'warning', warningAlert);
                    if (court.COURT_ACTIONS.has(action)) {
                        court.offerCourt(state, courtDeps, {
                            actor: signedInAccount,
                            target,
                            action,
                            reason: body.reason,
                            minutes: action === 'warn' ? null : Number(body.minutes),
                            warningAt: action === 'warn' ? target.warnings.at(-1)?.createdAt : null
                        });
                    }
                    if (action === 'giftXp') {
                        plus.liveSend(state, [target.username.toLowerCase()], 'xpGift', plus.giftView(target.xpGifts.at(-1)));
                        sendJson(response, 200, { ok: true, pending: true });
                        return;
                    }
                    if (action === 'removeXp') {
                        state.usersCache = null;
                        sendJson(response, 200, { ok: true, removed: body.removed, xp: target.xp });
                        return;
                    }
                    if (action === 'ban' || action === 'ipban') {
                        // When the developer bans someone, everyone online gets the ban animation
                        // (the banned person sees it too, right before they're signed out).
                        if (signedInAccount.role === 'developer') {
                            plus.liveSend(state, null, 'banHammer', {
                                username: target.username,
                                // Sent inline: banned accounts' pictures aren't served any more.
                                avatar: typeof target.avatar === 'string' && target.avatar.startsWith('data:image/') ? target.avatar : null,
                                kind: action === 'ipban' ? 'device' : 'ban',
                                by: signedInAccount.username
                            });
                        }
                        for (const [id, activeSession] of state.sessions) {
                            if (activeSession.userId === target.username.toLowerCase()) state.sessions.delete(id);
                        }
                    }
                    if (ipBan) {
                        const bans = alts.ipBans(state);
                        const replaced = bans.filter(ban => ban.userId === ipBan.userId);
                        // One IP ban per member: a new one replaces the old.
                        state.extras.plus.ipBans = [...bans.filter(ban => ban.userId !== ipBan.userId), ipBan].slice(-alts.MAX_IP_BANS);
                        try {
                            await saveExtras(state);
                        } catch (error) {
                            state.extras.plus.ipBans = bans;
                            console.error(`Could not save IP ban: ${error.message}`);
                            sendJson(response, 500, { error: 'The account was banned, but the IP ban could not be saved. Please try again.' });
                            return;
                        }
                        void replaced;
                        sendJson(response, 200, { ok: true, ipBan: alts.banView(ipBan) });
                        return;
                    }
                    if (action === 'mute' || action === 'timeout') {
                        const minutes = Number(body.minutes);
                        const duration = minutes % 1440 === 0
                            ? `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`
                            : minutes % 60 === 0
                                ? `${minutes / 60} hour${minutes === 60 ? '' : 's'}`
                                : `${minutes} minute${minutes === 1 ? '' : 's'}`;
                        const actionText = action === 'timeout' ? 'timed out' : 'muted';
                        const channelMessages = state.messages.get(body.channel);
                        const previousMessages = [...channelMessages];
                        const previousNextMessageId = state.nextMessageId;
                        const previousRevision = state.messageRevisions.get(body.channel);
                        const evictedMessage = channelMessages.length >= MESSAGE_HISTORY_LIMIT
                            ? channelMessages[0]
                            : null;
                        const message = createMessage(
                            state,
                            body.channel,
                            'System',
                            `${target.username} was ${actionText} for ${duration}. Reason: ${body.reason.trim()}`,
                            'system'
                        );
                        try {
                            await saveMessages(state, {
                                messages: [message],
                                removedMessages: evictedMessage
                                    ? [{ channelId: body.channel, id: evictedMessage.id }]
                                    : []
                            });
                        } catch (error) {
                            channelMessages.splice(0, channelMessages.length, ...previousMessages);
                            state.nextMessageId = previousNextMessageId;
                            state.messageRevisions.set(body.channel, previousRevision);
                            throw error;
                        }
                        sendJson(response, 200, {
                            account: isStaffRoute ? staffAccount(target, state, signedInAccount) : adminAccount(target, state, signedInAccount),
                            message
                        });
                        return;
                    }
                    sendJson(response, 200, {
                        account: isStaffRoute
                            ? staffAccount(target, state, signedInAccount, { warnings: ADMIN_PLUS_ROLES.has(signedInAccount.role) })
                            : adminAccount(target, state, signedInAccount),
                        excused: action === 'excusewarn' ? body.excused : undefined
                    });
                } catch (error) {
                    sendJson(response, error.statusCode || 400, { error: error.message });
                }
                return;
            }
            sendJson(response, 404, { error: 'Developer tool not found.' });
            return;
        }

        if (request.method === 'GET' && pathname === '/api/profile/me') {
            const account = state.accounts.get(session.userId);
            if (!account) {
                sendJson(response, 401, { error: 'Your account could not be found. Please sign in again.' });
                return;
            }
            sendJson(response, 200, {
                profile: publicProfile(account, true),
                vortex: safeVortexProfile(account),
                settings: { readReceipts: account.readReceipts !== false }
            });
            return;
        }

        if (pathname === '/api/onboarding/me') {
            const account = state.accounts.get(session.userId);
            if (!account) {
                sendJson(response, 401, { error: 'Your account could not be found. Please sign in again.' });
                return;
            }
            if (request.method === 'GET') {
                sendJson(response, 200, { onboarding: account.onboarding });
                return;
            }
            if (request.method !== 'PUT') {
                sendJson(response, 405, { error: 'Method not allowed.' });
                return;
            }
            try {
                const body = await readJson(request);
                const onboarding = {
                    ...account.onboarding,
                    ...(body.completed === undefined ? {} : { completed: body.completed }),
                    ...(body.steps === undefined ? {} : { steps: body.steps }),
                    ...(body.interests === undefined ? {} : { interests: body.interests }),
                    ...(body.notifications === undefined ? {} : { notifications: body.notifications })
                };
                if (!validOnboarding(onboarding)) {
                    sendJson(response, 400, { error: 'Onboarding progress or preferences are invalid.' });
                    return;
                }
                const result = await withAuthLock(state, async () => {
                    const previous = account.onboarding;
                    account.onboarding = onboarding;
                    try {
                        await saveAccounts(state, userStorePath, [session.userId]);
                        return { onboarding };
                    } catch (error) {
                        account.onboarding = previous;
                        console.error(`Could not save onboarding progress: ${error.message}`);
                        return { error: 'Your onboarding progress could not be saved. Please try again.' };
                    }
                });
                if (result.error) {
                    sendJson(response, 500, { error: result.error });
                    return;
                }
                sendJson(response, 200, result);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && pathname.startsWith('/api/profile/')) {
            let username;
            try {
                username = decodeURIComponent(pathname.slice('/api/profile/'.length)).toLowerCase();
            } catch {
                sendJson(response, 400, { error: 'Invalid profile name.' });
                return;
            }
            const account = state.accounts.get(username);
            if (!account) {
                sendJson(response, 404, { error: 'Profile not found.' });
                return;
            }
            const profile = publicProfile(account);
            if (username !== session.userId) profile.status = visibleStatus(account, activeUserIds(state));
            sendJson(response, 200, { profile });
            return;
        }

        if (request.method === 'PUT' && pathname === '/api/profile/me') {
            try {
                const body = keepUnchangedMedia(await readJson(request));
                const account = state.accounts.get(session.userId);
                if (!account) {
                    sendJson(response, 401, { error: 'Your account could not be found. Please sign in again.' });
                    return;
                }
                const bio = body.bio === undefined ? (account.bio || '') : typeof body.bio === 'string' ? body.bio.trim() : null;
                const avatar = body.avatar === undefined ? (account.avatar ?? null) : body.avatar === null ? null : body.avatar;
                const music = body.music === undefined ? (account.music ?? null) : body.music === null ? null : body.music;
                const status = body.status ?? account.status;
                const banner = body.banner === undefined ? (account.banner ?? null) : body.banner === null ? null : body.banner;
                const decoration = body.decoration ?? account.decoration ?? 'none';
                const profileEffect = body.profileEffect ?? account.profileEffect ?? 'none';
                if (bio === null || bio.length > MAX_BIO_LENGTH) {
                    sendJson(response, 400, { error: `Bio must be no more than ${MAX_BIO_LENGTH} characters.` });
                    return;
                }
                if (avatar !== null && !validAvatar(avatar)) {
                    sendJson(response, 400, { error: 'Profile picture must be a PNG, JPEG, WebP, or GIF image (up to 256 KB, or 2 MB for a GIF).' });
                    return;
                }
                if (music !== null && !validMusic(music)) {
                    sendJson(response, 400, { error: 'Profile music must be an audio file up to 6 MB.' });
                    return;
                }
                if (!PROFILE_STATUSES.has(status)) {
                    sendJson(response, 400, { error: 'Choose online, away, or busy status.' });
                    return;
                }
                if (status === 'invisible' && !fun.canGoInvisible(state, account)) {
                    sendJson(response, 403, { error: 'A developer has to give you invisible mode first.' });
                    return;
                }
                if (banner !== null && !validProfileImage(banner, MAX_BANNER_BYTES, MAX_BANNER_GIF_BYTES)) {
                    sendJson(response, 400, { error: 'Profile banner must be a PNG, JPEG, WebP, or GIF image (up to 512 KB, or 4 MB for a GIF).' });
                    return;
                }
                if (!PROFILE_DECORATIONS.has(decoration)) {
                    sendJson(response, 400, { error: 'Choose a supported profile decoration.' });
                    return;
                }
                // Shop decorations need buying first (one already worn is kept).
                if (decoration !== account.decoration && plus.decorationLocked(account, decoration)) {
                    sendJson(response, 403, { error: 'That decoration is in the XP shop. Buy it there to wear it.' });
                    return;
                }
                if (body.decorationImage !== undefined && body.decorationImage !== null) {
                    sendJson(response, 400, { error: 'Custom avatar decorations are not supported. Choose a preset instead.' });
                    return;
                }
                if (!PROFILE_EFFECTS.has(profileEffect)) {
                    sendJson(response, 400, { error: 'Choose a supported profile effect.' });
                    return;
                }
                const extra = {};
                if (decoration !== account.decoration) extra.equipped = plus.equippedForDecoration(account, decoration);
                if (body.nickname !== undefined) {
                    const nickname = features.cleanDisplayText(body.nickname ?? '', features.MAX_NICKNAME_LENGTH);
                    if (nickname === null) {
                        sendJson(response, 400, { error: `Nicknames can be up to ${features.MAX_NICKNAME_LENGTH} characters.` });
                        return;
                    }
                    const lower = nickname.toLowerCase();
                    const clash = lower && [...state.accounts.values()].some(other => other !== account
                        && (other.username.toLowerCase() === lower || (other.nickname || '').toLowerCase() === lower));
                    if (clash) {
                        sendJson(response, 409, { error: 'That nickname matches another member’s name. Choose a different one.' });
                        return;
                    }
                    extra.nickname = nickname;
                }
                if (body.timezone !== undefined) {
                    if (body.timezone !== null && body.timezone !== '' && !features.validTimezone(body.timezone)) {
                        sendJson(response, 400, { error: 'Choose a valid time zone.' });
                        return;
                    }
                    extra.timezone = body.timezone || null;
                }
                if (body.birthday !== undefined) {
                    if (body.birthday !== null && body.birthday !== '' && !features.validBirthday(body.birthday)) {
                        sendJson(response, 400, { error: 'Enter your birthday as a month and day.' });
                        return;
                    }
                    extra.birthday = body.birthday || null;
                }
                if (body.nowListening !== undefined) {
                    const nowListening = features.cleanDisplayText(body.nowListening ?? '', features.MAX_NOW_LISTENING_LENGTH);
                    if (nowListening === null) {
                        sendJson(response, 400, { error: `"Now listening" can be up to ${features.MAX_NOW_LISTENING_LENGTH} characters.` });
                        return;
                    }
                    extra.nowListening = nowListening;
                }
                if (body.mood !== undefined) {
                    const parsed = parseMood(body.mood);
                    if (parsed.error) {
                        sendJson(response, 400, { error: parsed.error });
                        return;
                    }
                    extra.mood = parsed.mood;
                }
                if (body.lastfm !== undefined) {
                    const lastfmUser = typeof body.lastfm === 'string' ? body.lastfm.trim() : '';
                    if (lastfmUser && !validLastfmUsername(lastfmUser)) {
                        sendJson(response, 400, { error: 'Enter your Last.fm username (2–15 letters, numbers, _ or -).' });
                        return;
                    }
                    if (lastfmUser && lastfmUser.toLowerCase() !== (account.lastfmUser || '').toLowerCase()
                        && await state.lastfm?.userExists(lastfmUser) === false) {
                        sendJson(response, 400, { error: `There’s no Last.fm account called “${lastfmUser}”.` });
                        return;
                    }
                    extra.lastfmUser = lastfmUser || null;
                    if (lastfmUser) state.lastfm?.refresh([lastfmUser]);
                }
                if (body.memberGlow !== undefined) {
                    const parsed = parseMemberGlow(body.memberGlow);
                    if (parsed.error) {
                        sendJson(response, 400, { error: parsed.error });
                        return;
                    }
                    extra.memberGlow = parsed.glow;
                }
                if (body.readReceipts !== undefined) {
                    if (typeof body.readReceipts !== 'boolean') {
                        sendJson(response, 400, { error: 'Read receipts must be on or off.' });
                        return;
                    }
                    extra.readReceipts = body.readReceipts;
                }
                if (body.avatarPos !== undefined) {
                    extra.avatarPos = parseAvatarPos(body.avatarPos);
                }
                if (body.musicViz !== undefined) {
                    const viz = parseMusicViz(body.musicViz);
                    if (body.musicViz !== null && !viz) {
                        sendJson(response, 400, { error: 'Pick a visualizer style and colors from the list.' });
                        return;
                    }
                    extra.musicViz = viz;
                }
                if (body.profileBg !== undefined) {
                    const background = parseProfileBg(body.profileBg);
                    if (body.profileBg !== null && !background) {
                        sendJson(response, 400, { error: 'Pick one or two colors for your profile background.' });
                        return;
                    }
                    extra.profileBg = background;
                }
                if (body.bgImage !== undefined) {
                    if (body.bgImage !== null && !validProfileImage(body.bgImage, MAX_BACKGROUND_BYTES, MAX_BACKGROUND_GIF_BYTES)) {
                        sendJson(response, 400, { error: 'Profile background must be a PNG, JPEG, WebP, or GIF image (up to 512 KB, or 2 MB for a GIF).' });
                        return;
                    }
                    extra.bgImage = body.bgImage;
                }
                if (body.showcase !== undefined) {
                    if (body.showcase === null) {
                        extra.showcase = null;
                    } else {
                        const channelId = typeof body.showcase?.channelId === 'string' ? body.showcase.channelId : '';
                        const message = CHANNELS.some(channel => channel.id === channelId && !channel.staffOnly)
                            ? getChannelMessage(state, channelId, Number(body.showcase.messageId))
                            : null;
                        if (!message || message.deleted || message.kind !== 'user' || !message.content
                            || message.author.toLowerCase() !== session.userId || message.recipientUserId) {
                            sendJson(response, 400, { error: 'You can showcase one of your own text messages from a public channel.' });
                            return;
                        }
                        extra.showcase = {
                            messageId: message.id,
                            channelId,
                            channelName: channelDisplayName(state, channelId),
                            content: message.content.slice(0, features.MAX_SHOWCASE_LENGTH),
                            createdAt: message.createdAt
                        };
                    }
                }
                const result = await withAuthLock(state, async () => {
                    const previous = {
                        bio: account.bio,
                        avatar: account.avatar,
                        music: account.music,
                        status: account.status,
                        banner: account.banner,
                        decoration: account.decoration,
                        profileEffect: account.profileEffect,
                        ...Object.fromEntries(Object.keys(extra).map(key => [key, account[key]]))
                    };
                    account.bio = bio;
                    account.avatar = avatar;
                    account.music = music;
                    account.status = status;
                    account.banner = banner;
                    account.decoration = decoration;
                    account.profileEffect = profileEffect;
                    Object.assign(account, extra);
                    try {
                        await saveAccounts(state, userStorePath, [session.userId]);
                        return { profile: publicProfile(account, true), settings: { readReceipts: account.readReceipts !== false } };
                    } catch (error) {
                        Object.assign(account, previous);
                        console.error(`Could not save profile data: ${error.message}`);
                        return { error: 'Your profile could not be saved. Please try again.' };
                    }
                });
                if (result.error) {
                    sendJson(response, 500, { error: result.error });
                    return;
                }
                // Going invisible (or coming back) shows up in everyone's member list right away.
                state.usersCache = null;
                plus.liveSend(state, null, 'presence', {});
                sendJson(response, 200, result);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/channels') {
            const channels = [...CHANNELS, ...state.privateChannels.values()]
                .filter(channel => canAccessChannel(state, channel.id, session.userId))
                .map(channel => visibleChannel(state, channel, session.userId));
            sendJson(response, 200, { channels });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/channels') {
            try {
                const body = await readJson(request);
                const name = typeof body.name === 'string' ? body.name.trim() : '';
                const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
                if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/.test(name)
                    || name.length > MAX_CHANNEL_NAME_LENGTH
                    || topic.length > MAX_CHANNEL_TOPIC_LENGTH) {
                    sendJson(response, 400, {
                        error: `Channel names must be 2–${MAX_CHANNEL_NAME_LENGTH} letters, numbers, or dashes; topics can be up to ${MAX_CHANNEL_TOPIC_LENGTH} characters.`
                    });
                    return;
                }
                const regularChannels = [...state.privateChannels.values()].filter(channel => !channel.group && !channel.court);
                const ownedChannels = regularChannels.filter(channel => channel.owner === session.userId).length;
                if (regularChannels.length >= MAX_PRIVATE_CHANNELS
                    || ownedChannels >= MAX_PRIVATE_CHANNELS_PER_OWNER) {
                    sendJson(response, 429, { error: 'You have reached the private channel limit.' });
                    return;
                }
                const id = `private-${crypto.randomBytes(6).toString('hex')}`;
                const channel = {
                    id,
                    name,
                    topic,
                    owner: session.userId,
                    members: [session.userId],
                    inviteCode: crypto.randomBytes(12).toString('hex'),
                    createdAt: new Date().toISOString()
                };
                state.privateChannels.set(id, channel);
                state.messages.set(id, []);
                state.messageRevisions.set(id, 1);
                state.typing.set(id, new Map());
                try {
                    await saveMessages(state, { privateChannels: [channel] });
                } catch (error) {
                    state.privateChannels.delete(id);
                    state.messages.delete(id);
                    state.messageRevisions.delete(id);
                    state.typing.delete(id);
                    throw error;
                }
                sendJson(response, 201, {
                    channel: visibleChannel(state, channel, session.userId),
                    inviteCode: channel.inviteCode
                });
            } catch (error) {
                console.error(`Could not create private channel: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The private channel could not be saved.'
                });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/channels/join') {
            try {
                const body = await readJson(request);
                const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim().toLowerCase() : '';
                const channel = inviteCode ? [...state.privateChannels.values()]
                    .find(item => !item.group && String(item.inviteCode).toLowerCase() === inviteCode) : null;
                if (!channel || !state.accounts.has(session.userId)) {
                    sendJson(response, 404, { error: 'That channel invite is invalid.' });
                    return;
                }
                if (!channel.members.includes(session.userId)) {
                    channel.members.push(session.userId);
                    try {
                        await saveMessages(state, { privateChannels: [channel] });
                    } catch (error) {
                        channel.members.pop();
                        throw error;
                    }
                }
                sendJson(response, 200, { channel: visibleChannel(state, channel, session.userId) });
            } catch (error) {
                console.error(`Could not join private channel: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The channel invite could not be used.'
                });
            }
            return;
        }

        const channelInviteMatch = pathname.match(/^\/api\/channels\/(private-[a-f0-9]{12})\/invite$/);
        if (request.method === 'GET' && channelInviteMatch) {
            const channel = state.privateChannels.get(channelInviteMatch[1]);
            if (!canManageChannel(state, channel, session.userId)) {
                sendJson(response, 404, { error: 'Channel invite management is unavailable.' });
                return;
            }
            sendJson(response, 200, { inviteCode: channel.inviteCode });
            return;
        }
        if (request.method === 'POST' && channelInviteMatch) {
            const channel = state.privateChannels.get(channelInviteMatch[1]);
            if (!canManageChannel(state, channel, session.userId)) {
                sendJson(response, 404, { error: 'Channel invite management is unavailable.' });
                return;
            }
            let body = {};
            try {
                body = await readJson(request);
            } catch {
                body = {};
            }
            let nextCode = crypto.randomBytes(12).toString('hex');
            if (typeof body?.code === 'string') {
                nextCode = body.code.trim().toLowerCase();
                if (!INVITE_CODE_PATTERN.test(nextCode)) {
                    sendJson(response, 400, { error: 'Invite codes need 3–32 letters, numbers, dashes or underscores.' });
                    return;
                }
                const taken = [...state.privateChannels.values()]
                    .some(item => item !== channel && String(item.inviteCode).toLowerCase() === nextCode);
                if (taken) {
                    sendJson(response, 409, { error: 'That invite code is already used by another channel.' });
                    return;
                }
            }
            const previousInviteCode = channel.inviteCode;
            channel.inviteCode = nextCode;
            try {
                await saveMessages(state, { privateChannels: [channel] });
            } catch (error) {
                channel.inviteCode = previousInviteCode;
                console.error(`Could not rotate channel invite: ${error.message}`);
                sendJson(response, 500, { error: 'The channel invite could not be saved.' });
                return;
            }
            sendJson(response, 200, { inviteCode: channel.inviteCode });
            return;
        }

        const channelLeaveMatch = pathname.match(/^\/api\/channels\/(private-[a-f0-9]{12})\/leave$/);
        if (request.method === 'POST' && channelLeaveMatch) {
            const channel = state.privateChannels.get(channelLeaveMatch[1]);
            if (!channel || channel.group || !channel.members.includes(session.userId)) {
                sendJson(response, 404, { error: 'You are not in that channel.' });
                return;
            }
            const previous = { members: [...channel.members], owner: channel.owner };
            channel.members = channel.members.filter(id => id !== session.userId);
            // The owner hands the channel to the next member; an empty channel keeps no owner.
            if (channel.owner === session.userId) channel.owner = channel.members[0] || null;
            try {
                await saveMessages(state, { privateChannels: [channel] });
            } catch (error) {
                Object.assign(channel, previous);
                console.error(`Could not leave private channel: ${error.message}`);
                sendJson(response, 500, { error: 'Could not leave the channel. Please try again.' });
                return;
            }
            sendJson(response, 200, { left: channel.id });
            return;
        }

        if (request.method === 'POST' && (pathname === '/api/polls' || pathname === '/api/events')) {
            try {
                const body = await readJson(request);
                const channel = getChannel(state, body.channel);
                if (!channel || !canAccessChannel(state, channel.id, session.userId)) {
                    sendJson(response, 404, { error: 'Channel not found.' });
                    return;
                }
                const account = state.accounts.get(session.userId);
                if (channel.id === ORBIT_VORTEX_CHANNEL_ID) {
                    sendJson(response, 400, { error: 'Polls and events aren’t available in #vortex-global.' });
                    return;
                }
                if (!STAFF_ROLES.has(account.role) && channel.owner !== session.userId) {
                    sendJson(response, 403, { error: 'Only channel owners and staff can start polls or events.' });
                    return;
                }
                if (accountIsMuted(account)) {
                    sendJson(response, 403, { error: account.muted ? 'Your account is muted.' : 'Your account is timed out.' });
                    return;
                }
                if (maintenanceBlocks(state, account)) {
                    sendJson(response, 403, { error: 'Orbit is in maintenance mode. Chat is read-only for a few minutes.' });
                    return;
                }
                let message;
                const channelMessages = state.messages.get(channel.id);
                const previousMessages = [...channelMessages];
                const previousNextMessageId = state.nextMessageId;
                const previousRevision = state.messageRevisions.get(channel.id);
                const evictedMessage = channelMessages.length >= MESSAGE_HISTORY_LIMIT
                    ? channelMessages[0]
                    : null;
                if (pathname === '/api/polls') {
                    const question = typeof body.question === 'string' ? body.question.trim() : '';
                    const options = Array.isArray(body.options)
                        ? [...new Set(body.options.map(option => typeof option === 'string' ? option.trim() : ''))]
                            .filter(Boolean)
                        : [];
                    if (!question || question.length > MAX_MESSAGE_LENGTH
                        || options.length < 2 || options.length > MAX_POLL_OPTIONS
                        || options.some(option => option.length > 100)) {
                        sendJson(response, 400, {
                            error: `Polls need a question and 2–${MAX_POLL_OPTIONS} distinct options of up to 100 characters.`
                        });
                        return;
                    }
                    const durationMinutes = body.durationMinutes === undefined || body.durationMinutes === null
                        ? null : Number(body.durationMinutes);
                    if (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 10080)) {
                        sendJson(response, 400, { error: 'Poll length must be between 5 minutes and 7 days.' });
                        return;
                    }
                    if (body.hideResults === true && durationMinutes === null) {
                        sendJson(response, 400, { error: 'Polls that hide results until the end need an end time.' });
                        return;
                    }
                    message = createMessage(state, channel.id, account.username, question, 'poll');
                    message.poll = {
                        options: options.map(text => ({ text, votes: [] })),
                        closed: false,
                        anonymous: body.anonymous === true,
                        hideResults: body.hideResults === true,
                        endsAt: durationMinutes === null ? null : new Date(Date.now() + durationMinutes * 60000).toISOString()
                    };
                } else {
                    const title = typeof body.title === 'string' ? body.title.trim() : '';
                    const details = typeof body.details === 'string' ? body.details.trim() : '';
                    const startsAt = typeof body.startsAt === 'string' ? Date.parse(body.startsAt) : NaN;
                    if (!title || title.length > 100 || details.length > MAX_MESSAGE_LENGTH
                        || !Number.isFinite(startsAt) || startsAt <= Date.now()
                        || startsAt > Date.now() + 366 * 24 * 60 * 60 * 1000) {
                        sendJson(response, 400, {
                            error: 'Events need a title, a future date within one year, and details of up to 1000 characters.'
                        });
                        return;
                    }
                    message = createMessage(state, channel.id, account.username, title, 'event');
                    message.event = { startsAt: new Date(startsAt).toISOString(), details, going: [account.username], reminded: false };
                }
                try {
                    await saveMessages(state, {
                        messages: [message],
                        removedMessages: evictedMessage
                            ? [{ channelId: channel.id, id: evictedMessage.id }]
                            : []
                    });
                    await markMessageCount(state, account);
                } catch (error) {
                    channelMessages.splice(0, channelMessages.length, ...previousMessages);
                    state.nextMessageId = previousNextMessageId;
                    state.messageRevisions.set(channel.id, previousRevision);
                    throw error;
                }
                sendJson(response, 201, { message });
            } catch (error) {
                console.error(`Could not create chat item: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The chat item could not be saved.'
                });
            }
            return;
        }

        const voteMatch = pathname.match(/^\/api\/messages\/(\d+)\/votes$/);
        if (request.method === 'POST' && voteMatch) {
            try {
                const body = await readJson(request);
                const channelId = typeof body.channel === 'string' ? body.channel : '';
                const message = getChannelMessage(state, channelId, Number(voteMatch[1]));
                if (!canAccessChannel(state, channelId, session.userId)
                    || !message || message.kind !== 'poll' || !message.poll || message.deleted
                    || !canSeeChannelMessage(state, message, session.userId)
                    || isBlockedByViewer(state, session.userId, message)) {
                    sendJson(response, 404, { error: 'Poll not found.' });
                    return;
                }
                if (message.poll.endsAt && Date.parse(message.poll.endsAt) <= Date.now()) {
                    sendJson(response, 400, { error: 'This poll has ended.' });
                    return;
                }
                if (message.poll.closed || !Number.isSafeInteger(body.option)
                    || body.option < 0 || body.option >= message.poll.options.length) {
                    sendJson(response, 400, { error: 'Choose an available poll option.' });
                    return;
                }
                const username = state.accounts.get(session.userId).username;
                const previousVotes = message.poll.options.map(option => [...option.votes]);
                const previousRevision = message.revision;
                const previousChannelRevision = state.messageRevisions.get(channelId);
                for (const option of message.poll.options) {
                    option.votes = option.votes.filter(voter => voter.toLowerCase() !== username.toLowerCase());
                }
                message.poll.options[body.option].votes.push(username);
                touchMessage(state, message);
                try {
                    await saveMessages(state, { messages: [message] });
                } catch (error) {
                    message.poll.options.forEach((option, index) => {
                        option.votes = previousVotes[index];
                    });
                    message.revision = previousRevision;
                    state.messageRevisions.set(channelId, previousChannelRevision);
                    throw error;
                }
                notifyChannelChanged(state, channelId);
                sendJson(response, 200, { message });
            } catch (error) {
                console.error(`Could not save poll vote: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Your vote could not be saved.'
                });
            }
            return;
        }

        if (pathname === '/api/voice/config' && request.method === 'GET') {
            try {
                const servers = process.env.VOICE_ICE_SERVERS
                    ? JSON.parse(process.env.VOICE_ICE_SERVERS)
                    : DEFAULT_VOICE_ICE_SERVERS;
                if (!Array.isArray(servers) || servers.some(server =>
                    !server || typeof server !== 'object'
                    || !(typeof server.urls === 'string'
                        || Array.isArray(server.urls) && server.urls.every(url => typeof url === 'string'))
                )) {
                    throw new Error('VOICE_ICE_SERVERS must be a JSON array of ICE server objects.');
                }
                sendJson(response, 200, { iceServers: servers });
            } catch (error) {
                console.error(`Invalid voice ICE configuration: ${error.message}`);
                sendJson(response, 500, { error: 'Voice network configuration is invalid.' });
            }
            return;
        }

        if (pathname === '/api/voice/join' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const roomId = typeof body.channel === 'string' ? body.channel : '';
                if (!VOICE_CHANNEL_IDS.has(roomId) && !dmRoomUsers(roomId) && !getChannel(state, roomId)
                    || !canUseVoiceRoom(state, roomId, session.userId)) {
                    sendJson(response, 404, { error: 'Channel not found.' });
                    return;
                }
                const now = Date.now();
                // You can only be in one call at a time.
                for (const [otherId, otherRoom] of state.voiceRooms) {
                    if (otherId !== roomId && otherRoom.delete(session.userId)) {
                        otherRoom.callLastActive = now;
                        if (!otherRoom.size) finalizeVoiceRoom(state, otherId, otherRoom);
                        announceVoiceRoom(state, otherId);
                    }
                }
                state.voiceRings?.get(roomId)?.targets.delete(session.userId);
                let room = state.voiceRooms.get(roomId);
                if (!room) {
                    room = new Map();
                    state.voiceRooms.set(roomId, room);
                }
                if (!room.callStartedAt) { room.callStartedAt = now; room.callNames = new Set(); }
                room.callNames.add(signedInAccount.username);
                room.callLastActive = now;
                pruneVoiceRoom(room, now);
                if (!room.has(session.userId) && room.size >= MAX_VOICE_PARTICIPANTS) {
                    sendJson(response, 429, { error: `This voice channel is full (${MAX_VOICE_PARTICIPANTS} people).` });
                    return;
                }
                const previous = room.get(session.userId);
                const reviewing = !canJoinVoiceRoomNormally(state, roomId, session.userId);
                room.set(session.userId, {
                    username: signedInAccount.username,
                    lastSeenAt: now,
                    joinedAt: previous?.joinedAt || now,
                    hushed: accountIsGhosted(signedInAccount),
                    link: previous?.link || 0,
                    reviewing,
                    muted: reviewing || Boolean(body.muted) || Boolean(state.voiceServerMutes?.has(session.userId)),
                    deafened: Boolean(body.deafened),
                    sharing: false,
                    camera: false
                });
                const others = voiceMembers(state, room, session.userId);
                sendJson(response, 200, {
                    participants: others.map(member => member.username),
                    members: others,
                    serverMuted: Boolean(state.voiceServerMutes?.has(session.userId)),
                    cursor: state.nextVoiceSignalId - 1
                });
                if (!previous) announceVoiceRoom(state, roomId);
                if (reviewing && !previous) {
                    const report = openCallReport(state, roomId);
                    plus.liveSend(state, [...room.keys()].filter(id => id !== session.userId), 'voiceReviewer', {
                        room: roomId, username: signedInAccount.username, reportId: report?.id || null
                    });
                    plus.recordAudit(state, {
                        actor: signedInAccount.username,
                        action: 'voice.review',
                        target: voiceMembers(state, room, session.userId).map(member => member.username).join(', ') || null,
                        details: `Joined a reported call (report #${report?.id || '?'})`
                    });
                }
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/voice' && request.method === 'GET') {
            const url = new URL(request.url || '/', 'http://localhost');
            const channelId = url.searchParams.get('channel') || '';
            const after = Number(url.searchParams.get('after') || 0);
            if (!canUseVoiceRoom(state, channelId, session.userId)
                || !state.voiceRooms.get(channelId)?.has(session.userId)) {
                sendJson(response, 404, { error: 'You are not in this voice room.' });
                return;
            }
            if (!Number.isSafeInteger(after) || after < 0) {
                sendJson(response, 400, { error: 'Voice signal cursor is invalid.' });
                return;
            }
            const room = state.voiceRooms.get(channelId);
            const now = Date.now();
            room.get(session.userId).lastSeenAt = now;
            room.callLastActive = now;
            syncVoiceHush(state, session.userId);
            const sizeBefore = room.size;
            pruneVoiceRoom(room, now);
            if (room.size !== sizeBefore) announceVoiceRoom(state, channelId);
            const others = voiceMembers(state, room, session.userId);
            sendJson(response, 200, {
                participants: others.map(member => member.username),
                members: others,
                link: room.get(session.userId)?.link || 0,
                signals: state.voiceSignals.filter(signal =>
                    signal.channelId === channelId && signal.to === session.userId && signal.id > after
                )
            });
            return;
        }

        // The voice channel list with who's in each call (shown before you join).
        if (pathname === '/api/voice/rooms' && request.method === 'GET') {
            sendJson(response, 200, { rooms: publicVoiceRooms(state, Date.now(), isStaffId(state, session.userId)) });
            return;
        }

        // Ring the other person (DM) or the group's members to join your call.
        if (pathname === '/api/voice/ring' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const roomId = typeof body.channel === 'string' ? body.channel : '';
                const room = state.voiceRooms.get(roomId);
                const audience = voiceRoomAudience(state, roomId);
                if (!room?.has(session.userId) || !audience || VOICE_CHANNEL_IDS.has(roomId)) {
                    sendJson(response, 400, { error: 'Start the call before ringing anyone.' });
                    return;
                }
                const group = getChannel(state, roomId);
                const targets = audience.filter(userId => userId !== session.userId && !room.has(userId)
                    && canUseVoiceRoom(state, roomId, userId)
                    && !state.accounts.get(userId)?.blockedUsers?.includes(session.userId));
                // A ghosted member's call never rings anyone; to them it just goes unanswered.
                if (accountIsGhosted(signedInAccount)) {
                    sendJson(response, 200, { ringing: targets.length });
                    return;
                }
                state.voiceRings ||= new Map();
                state.voiceRings.set(roomId, { from: session.userId, targets: new Set(targets), at: Date.now() });
                plus.liveSend(state, targets, 'call', {
                    room: roomId,
                    kind: dmRoomUsers(roomId) ? 'dm' : 'group',
                    from: signedInAccount.username,
                    fromName: signedInAccount.nickname || signedInAccount.username,
                    avatar: mediaUrl(signedInAccount, 'avatar'),
                    title: group ? channelDisplayName(state, roomId) : ''
                });
                sendJson(response, 200, { ringing: targets.length });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/voice/decline' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const ring = state.voiceRings?.get(body.channel);
                if (ring?.targets.delete(session.userId)) {
                    plus.liveSend(state, [ring.from], 'callDeclined', { room: body.channel, by: signedInAccount.nickname || signedInAccount.username });
                }
                sendJson(response, 200, { ok: true });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        // Mic, deafen and screen-share state, shown to everyone in the call.
        if (pathname === '/api/voice/state' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const participant = state.voiceRooms.get(body.channel)?.get(session.userId);
                if (!participant) {
                    sendJson(response, 404, { error: 'You are not in this voice room.' });
                    return;
                }
                for (const key of ['muted', 'deafened', 'sharing', 'camera']) {
                    if (typeof body[key] === 'boolean') participant[key] = body[key];
                }
                // Someone a developer muted stays muted until they're unmuted.
                if (state.voiceServerMutes?.has(session.userId)) participant.muted = true;
                participant.lastSeenAt = Date.now();
                sendJson(response, 200, { ok: true });
                announceVoiceRoom(state, body.channel);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname.startsWith('/api/court')) {
            if (await court.handleCourtRoute({ request, response, pathname, state, session, account: signedInAccount, deps: courtDeps })) return;
        }

        // ---- Broadcast: a developer talks live to everyone on the site ----
        // The host's browser sends audio straight to each listener; the server only
        // passes the connection messages between them over the live stream.
        if (pathname === '/api/broadcast' && request.method === 'GET') {
            const live = state.broadcast;
            // A host who closed the page without stopping ends it.
            if (live && !state.live?.clients?.get(live.hostId)?.size && Date.now() - live.startedAt > 15000) {
                state.broadcast = null;
                plus.liveSend(state, null, 'broadcast', { active: false });
            }
            sendJson(response, 200, state.broadcast
                ? { active: true, host: state.broadcast.host, startedAt: new Date(state.broadcast.startedAt).toISOString(), isHost: state.broadcast.hostId === session.userId }
                : { active: false });
            return;
        }
        if ((pathname === '/api/broadcast/start' || pathname === '/api/broadcast/stop') && request.method === 'POST') {
            if (signedInAccount.role !== 'developer') {
                sendJson(response, 403, { error: 'Only developers can broadcast.' });
                return;
            }
            if (pathname.endsWith('/start')) {
                if (state.broadcast && state.broadcast.hostId !== session.userId) {
                    sendJson(response, 409, { error: `${state.broadcast.host} is already broadcasting.` });
                    return;
                }
                state.broadcast = { hostId: session.userId, host: signedInAccount.username, startedAt: Date.now() };
                plus.recordAudit(state, { actor: signedInAccount.username, action: 'broadcast.start', target: null, details: 'Live voice broadcast' });
                plus.liveSend(state, null, 'broadcast', { active: true, host: signedInAccount.username });
            } else if (state.broadcast?.hostId === session.userId) {
                state.broadcast = null;
                plus.liveSend(state, null, 'broadcast', { active: false });
            }
            sendJson(response, 200, { active: Boolean(state.broadcast) });
            return;
        }
        if (pathname === '/api/broadcast/signal' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const live = state.broadcast;
                const type = typeof body.type === 'string' ? body.type : '';
                const target = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
                if (!live || !['join', 'offer', 'answer', 'candidate', 'leave'].includes(type)) {
                    sendJson(response, 404, { error: 'Nobody is broadcasting.' });
                    return;
                }
                const fromHost = live.hostId === session.userId;
                // Listeners can only talk to the host; the host can talk to anyone.
                const to = fromHost ? target : live.hostId;
                if (!to || to === session.userId || !state.accounts.has(to)) {
                    sendJson(response, 400, { error: 'Unknown listener.' });
                    return;
                }
                const data = body.data && typeof body.data === 'object' ? body.data : null;
                if (data && JSON.stringify(data).length > 20000) {
                    sendJson(response, 413, { error: 'Signal too large.' });
                    return;
                }
                plus.liveSend(state, [to], 'broadcastSignal', { from: signedInAccount.username, type, data });
                sendJson(response, 200, { ok: true });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        // Developers can mute anyone in a voice room for everyone.
        if (pathname === '/api/voice/moderate' && request.method === 'POST') {
            try {
                if (signedInAccount.role !== 'developer') {
                    sendJson(response, 403, { error: 'Only developers can mute people in voice.' });
                    return;
                }
                const body = await readJson(request);
                const room = state.voiceRooms.get(typeof body.channel === 'string' ? body.channel : '');
                const targetId = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
                const participant = room?.get(targetId);
                if (!participant || typeof body.muted !== 'boolean') {
                    sendJson(response, 404, { error: 'That person is not in this voice room.' });
                    return;
                }
                if (!state.voiceServerMutes) state.voiceServerMutes = new Set();
                if (body.muted) {
                    state.voiceServerMutes.add(targetId);
                    participant.muted = true;
                } else {
                    state.voiceServerMutes.delete(targetId);
                }
                plus.recordAudit(state, {
                    actor: signedInAccount.username,
                    action: body.muted ? 'voice.mute' : 'voice.unmute',
                    target: participant.username,
                    details: body.channel
                });
                plus.liveSend(state, [targetId], 'voiceServerMute', { room: body.channel, muted: body.muted, by: signedInAccount.username });
                sendJson(response, 200, { ok: true, muted: body.muted });
                announceVoiceRoom(state, body.channel);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/voice/leave' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const room = state.voiceRooms.get(body.channel);
                if (room) {
                    room.delete(session.userId);
                    room.callLastActive = Date.now();
                }
                state.voiceSignals = state.voiceSignals.filter(signal =>
                    signal.channelId !== body.channel
                    || (signal.to !== session.userId && signal.from !== session.userId)
                );
                if (room && !room.size) finalizeVoiceRoom(state, body.channel, room);
                sendJson(response, 200, { left: true });
                if (room) announceVoiceRoom(state, body.channel);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (pathname === '/api/voice/signal' && request.method === 'POST') {
            try {
                const body = await readJson(request);
                const room = state.voiceRooms.get(body.channel);
                const recipientId = cleanUsername(body.to).toLowerCase();
                const target = room?.get(recipientId);
                const validSignal = ['offer', 'answer', 'candidate'].includes(body.type)
                    && body.data && typeof body.data === 'object'
                    && JSON.stringify(body.data).length <= 32000
                    && (body.type === 'candidate'
                        ? typeof body.data.candidate === 'string' && body.data.candidate.length <= 4096
                        : typeof body.data.sdp === 'string' && body.data.sdp.length <= 30000);
                if (!room?.has(session.userId) || !canUseVoiceRoom(state, body.channel, session.userId)
                    || !target || recipientId === session.userId || !validSignal) {
                    sendJson(response, 400, { error: 'That voice signal is invalid or its recipient left the room.' });
                    return;
                }
                const signal = {
                    id: state.nextVoiceSignalId++,
                    channelId: body.channel,
                    from: session.userId,
                    type: body.type,
                    data: body.data
                };
                if (body.type !== 'candidate') {
                    let { sdp } = body.data;
                    const other = state.accounts.get(recipientId);
                    if (accountIsGhosted(signedInAccount)) sdp = quietSdp(sdp, 'send');
                    if (other && accountIsGhosted(other)) sdp = quietSdp(sdp, 'recv');
                    signal.data = { ...body.data, sdp };
                }
                state.voiceSignals.push({ ...signal, to: recipientId });
                if (state.voiceSignals.length > 1000) state.voiceSignals.splice(0, state.voiceSignals.length - 1000);
                sendJson(response, 201, { sent: true });
                // Delivered right away over the live connection; polling is the fallback.
                plus.liveSend(state, [recipientId], 'voiceSignal', signal);
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/unread') {
            sendJson(response, 200, { channels: unreadChannels(state, signedInAccount) });
            return;
        }

        const channelReadMatch = pathname.match(/^\/api\/channels\/([a-z0-9-]+)\/read$/);
        if (request.method === 'POST' && channelReadMatch) {
            const channelId = channelReadMatch[1];
            if (!canAccessChannel(state, channelId, session.userId)) {
                sendJson(response, 404, { error: 'Channel not found.' });
                return;
            }
            try {
                const body = await readJson(request);
                const latestId = (state.messages.get(channelId) || []).at(-1)?.id || 0;
                const requestedId = body.id === undefined ? latestId : body.id;
                if (!Number.isSafeInteger(requestedId) || requestedId < 0 || requestedId > latestId) {
                    sendJson(response, 400, { error: 'Channel read position is invalid.' });
                    return;
                }
                const previousId = Number(signedInAccount.channelReadIds?.[channelId]) || 0;
                const readId = Math.max(previousId, requestedId);
                // Everyone in a channel reads every message, so these are saved together a few seconds later.
                // One save each held up everything else that saves (games, shops, profiles) after every message.
                if (readId !== previousId) {
                    signedInAccount.channelReadIds = { ...(signedInAccount.channelReadIds || {}), [channelId]: readId };
                    state.activityDirty = true;
                    state.activityDirtyAccounts.add(session.userId);
                    scheduleActivitySave(state);
                }
                sendJson(response, 200, { readId, channels: unreadChannels(state, signedInAccount) });
            } catch (error) {
                console.error(`Could not save channel read position: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The channel read position could not be saved.'
                });
            }
            return;
        }

        if (pathname === '/api/mirrors' && (request.method === 'GET' || request.method === 'POST')) {
            if (request.method === 'GET') {
                sendJson(response, 200, mirrors.summary(signedInAccount));
                return;
            }
            try {
                const body = await readJson(request).catch(() => ({}));
                const result = await mirrors.generate(state, signedInAccount,
                    (account, changes) => updateAccountFields(state, account, changes, userStorePath),
                    typeof body.domain === 'string' ? body.domain : undefined);
                sendJson(response, 200, result);
            } catch (error) {
                if (!error.status) throw error;
                sendJson(response, error.status, { error: error.message, nextAvailableAt: error.nextAvailableAt ?? null });
            }
            return;
        }

        if (request.method === 'PATCH' && pathname === '/api/preferences') {
            try {
                const body = await readJson(request);
                if (typeof body.channel !== 'string' || !canAccessChannel(state, body.channel, session.userId)) {
                    sendJson(response, 400, { error: 'Choose a channel and a valid mute setting.' });
                    return;
                }
                if (body.notify !== undefined) {
                    if (body.notify !== 'default' && !features.NOTIFY_LEVELS.has(body.notify)) {
                        sendJson(response, 400, { error: 'Choose all messages, mentions only, nothing, or the default.' });
                        return;
                    }
                    const channelNotify = { ...(signedInAccount.channelNotify || {}) };
                    if (body.notify === 'default') delete channelNotify[body.channel];
                    else channelNotify[body.channel] = body.notify;
                    // "Nothing" also mutes the channel so its unread badge stays quiet.
                    const mutedChannels = { ...(signedInAccount.mutedChannels || {}), [body.channel]: body.notify === 'none' };
                    await updateAccountFields(state, signedInAccount, { channelNotify, mutedChannels }, userStorePath);
                    sendJson(response, 200, { notify: body.notify, muted: body.notify === 'none' });
                    return;
                }
                if (typeof body.muted !== 'boolean') {
                    sendJson(response, 400, { error: 'Choose a channel and a valid mute setting.' });
                    return;
                }
                const mutedChannels = { ...(signedInAccount.mutedChannels || {}), [body.channel]: body.muted };
                const channelNotify = { ...(signedInAccount.channelNotify || {}) };
                if (!body.muted && channelNotify[body.channel] === 'none') delete channelNotify[body.channel];
                await updateAccountFields(state, signedInAccount, { mutedChannels, channelNotify }, userStorePath);
                sendJson(response, 200, { muted: body.muted });
            } catch (error) {
                console.error(`Could not save notification preferences: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Your notification preference could not be saved.'
                });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/blocks') {
            sendJson(response, 200, { users: signedInAccount.blockedUsers || [] });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/blocks') {
            try {
                const body = await readJson(request);
                const username = cleanUsername(body.username).toLowerCase();
                const target = state.accounts.get(username);
                if (!target || username === session.userId || typeof body.block !== 'boolean') {
                    sendJson(response, 400, { error: 'Choose another valid account and a block setting.' });
                    return;
                }
                if (body.block && STAFF_ROLES.has(target.role)) {
                    sendJson(response, 403, { error: 'Staff can’t be blocked.' });
                    return;
                }
                const previous = signedInAccount.blockedUsers || [];
                const next = body.block
                    ? [...new Set([...previous, username])]
                    : previous.filter(item => item !== username);
                await updateAccountFields(state, signedInAccount, { blockedUsers: next }, userStorePath);
                sendJson(response, 200, { users: next });
            } catch (error) {
                console.error(`Could not save block list: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Your block list could not be saved.'
                });
            }
            return;
        }

        // Report the call you're in. While the report is open, staff can join that call
        // (and only that call) to see what's happening; everyone in it is told they joined.
        if (request.method === 'POST' && pathname === '/api/reports/call') {
            try {
                const body = await readJson(request);
                const roomId = typeof body.room === 'string' ? body.room : '';
                const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
                const room = state.voiceRooms.get(roomId);
                if (!room?.has(session.userId) || !canJoinVoiceRoomNormally(state, roomId, session.userId)) {
                    sendJson(response, 400, { error: 'You can only report a call you are in.' });
                    return;
                }
                if (reason.length < 3 || reason.length > MAX_REPORT_REASON_LENGTH) {
                    sendJson(response, 400, { error: `Give a reason of 3–${MAX_REPORT_REASON_LENGTH} characters.` });
                    return;
                }
                if (state.reports.some(report => report.kind === 'call' && report.room === roomId
                    && report.reporter === session.userId && report.status === 'open')) {
                    sendJson(response, 409, { error: 'You already reported this call. Staff can see it.' });
                    return;
                }
                const previousReports = [...state.reports];
                if (state.reports.length >= MAX_REPORTS) {
                    const oldestClosed = state.reports.findIndex(item => item.status !== 'open');
                    if (oldestClosed < 0) {
                        sendJson(response, 429, { error: 'The staff report queue is full. Please try again later.' });
                        return;
                    }
                    state.reports.splice(oldestClosed, 1);
                }
                const channel = VOICE_CHANNELS.find(item => item.id === roomId);
                const report = {
                    id: state.reports.reduce((latest, item) => Math.max(latest, item.id), 0) + 1,
                    kind: 'call',
                    // Kept so older versions of the site still load this report.
                    channelId: '',
                    messageId: 0,
                    room: roomId,
                    roomName: channel ? channel.name : dmRoomUsers(roomId) ? 'Private call' : (getChannel(state, roomId)?.name || 'Group call'),
                    participants: voiceMembers(state, room).map(member => member.username),
                    reporter: session.userId,
                    reason,
                    status: 'open',
                    createdAt: new Date().toISOString()
                };
                state.reports.push(report);
                try {
                    await saveMessages(state, { reports: true });
                } catch (error) {
                    state.reports.splice(0, state.reports.length, ...previousReports);
                    throw error;
                }
                const staffIds = [...state.accounts.keys()].filter(id => isStaffId(state, id) && id !== session.userId);
                plus.liveSend(state, staffIds, 'callReport', {
                    id: report.id, room: roomId, roomName: report.roomName, participants: report.participants,
                    reporter: signedInAccount.username, reason
                });
                sendJson(response, 201, { report });
            } catch (error) {
                console.error(`Could not save call report: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The report could not be saved.'
                });
            }
            return;
        }

        if (request.method === 'POST' && pathname === '/api/reports') {
            try {
                const body = await readJson(request);
                const channelId = typeof body.channel === 'string' ? body.channel : '';
                const messageId = Number(body.messageId);
                const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
                const message = getChannelMessage(state, channelId, messageId);
                if (!canAccessChannel(state, channelId, session.userId) || !message || message.deleted
                    || !canSeeChannelMessage(state, message, session.userId)
                    || message.author.toLowerCase() === session.userId
                    || reason.length < 3 || reason.length > MAX_REPORT_REASON_LENGTH) {
                    sendJson(response, 400, {
                        error: `Choose a message you did not write and give a reason of 3–${MAX_REPORT_REASON_LENGTH} characters.`
                    });
                    return;
                }
                const duplicate = state.reports.find(report => report.channelId === channelId
                    && report.messageId === messageId && report.reporter === session.userId
                    && report.status === 'open');
                if (duplicate) {
                    sendJson(response, 409, { error: 'You already reported this message.' });
                    return;
                }
                if (channelId === ORBIT_VORTEX_CHANNEL_ID && message.vortexMessageId) {
                    try {
                        await state.vortexBridge.report(state.accounts.get(session.userId), message.vortexMessageId,
                            typeof body.vortexReason === 'string' ? body.vortexReason : 'other', reason);
                    } catch (error) {
                        const info = error.vortex || { status: 502, error: 'Couldn’t reach Vortex. Please try again.' };
                        sendJson(response, info.status, { error: info.error, code: info.code });
                        return;
                    }
                }
                const previousReports = [...state.reports];
                if (state.reports.length >= MAX_REPORTS) {
                    const oldestClosed = state.reports.findIndex(item => item.status !== 'open');
                    if (oldestClosed < 0) {
                        sendJson(response, 429, { error: 'The staff report queue is full. Please try again later.' });
                        return;
                    }
                    state.reports.splice(oldestClosed, 1);
                }
                const report = {
                    id: state.reports.reduce((latest, item) => Math.max(latest, item.id), 0) + 1,
                    channelId,
                    messageId,
                    reporter: session.userId,
                    reason,
                    status: 'open',
                    createdAt: new Date().toISOString()
                };
                state.reports.push(report);
                try {
                    await saveMessages(state, { reports: true });
                } catch (error) {
                    state.reports.splice(0, state.reports.length, ...previousReports);
                    throw error;
                }
                sendJson(response, 201, { report });
            } catch (error) {
                console.error(`Could not save message report: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The report could not be saved.'
                });
            }
            return;
        }

        // Your own reports and what staff decided about them.
        if (pathname === '/api/reports/mine' && request.method === 'GET') {
            sendJson(response, 200, {
                reports: state.reports.filter(report => report.reporter === session.userId).map(report => {
                    const message = visibleReported(state, report, session.userId);
                    return {
                        id: report.id,
                        kind: report.kind || 'message',
                        roomName: report.roomName || null,
                        channelId: report.channelId,
                        messageId: report.messageId,
                        reason: report.reason,
                        status: report.status,
                        createdAt: report.createdAt,
                        reviewedAt: report.reviewedAt || null,
                        message: message ? { author: message.author, text: message.deleted ? '' : String(message.content || '').slice(0, 200), deleted: Boolean(message.deleted) } : null
                    };
                }).reverse()
            });
            return;
        }

        if (pathname === '/api/reports' && request.method === 'GET') {
            if (!STAFF_ROLES.has(signedInAccount.role)) {
                sendJson(response, 403, { error: 'Staff access is required to review reports.' });
                return;
            }
            sendJson(response, 200, {
                reports: state.reports.map(report => report.kind === 'call' ? {
                    ...report,
                    message: null,
                    live: Boolean(state.voiceRooms.get(report.room)?.size),
                    reviewers: [...(state.voiceRooms.get(report.room)?.values() || [])]
                        .filter(participant => participant.reviewing).map(participant => participant.username)
                } : {
                    ...report,
                    message: visibleReported(state, report, session.userId)
                })
            });
            return;
        }

        const reportMatch = pathname.match(/^\/api\/reports\/(\d+)$/);
        if (request.method === 'PATCH' && reportMatch) {
            if (!STAFF_ROLES.has(signedInAccount.role)) {
                sendJson(response, 403, { error: 'Staff access is required to review reports.' });
                return;
            }
            try {
                const body = await readJson(request);
                const report = state.reports.find(item => item.id === Number(reportMatch[1]));
                if (!report || !['resolved', 'dismissed', 'open'].includes(body.status)) {
                    sendJson(response, 400, { error: 'Choose a valid report and review status.' });
                    return;
                }
                const previous = { ...report };
                report.status = body.status;
                report.reviewedBy = session.userId;
                report.reviewedAt = new Date().toISOString();
                try {
                    await saveMessages(state, { reports: true });
                } catch (error) {
                    Object.assign(report, previous);
                    throw error;
                }
                plus.recordAudit(state, {
                    actor: signedInAccount.username,
                    action: `report.${body.status}`,
                    target: report.kind === 'call'
                        ? (report.participants || []).join(', ') || null
                        : getChannelMessage(state, report.channelId, report.messageId)?.author || null,
                    details: report.kind === 'call' ? `Call report #${report.id}` : `Report #${report.id}`
                });
                if (report.kind === 'call' && report.status !== 'open' && !openCallReport(state, report.room)) {
                    const room = state.voiceRooms.get(report.room);
                    const removed = [];
                    for (const [userId, participant] of room || []) {
                        if (participant.reviewing && !canJoinVoiceRoomNormally(state, report.room, userId)) {
                            room.delete(userId);
                            removed.push(userId);
                        }
                    }
                    if (removed.length) {
                        state.voiceSignals = state.voiceSignals.filter(signal => signal.channelId !== report.room
                            || (!removed.includes(signal.to) && !removed.includes(signal.from)));
                        plus.liveSend(state, removed, 'voiceReviewEnded', { room: report.room, reportId: report.id });
                        if (!room.size) finalizeVoiceRoom(state, report.room, room);
                        announceVoiceRoom(state, report.room);
                    }
                }
                if (previous.status !== report.status) {
                    plus.liveSend(state, [report.reporter], 'reportUpdate', { id: report.id, status: report.status, reviewedAt: report.reviewedAt });
                }
                sendJson(response, 200, { report });
            } catch (error) {
                console.error(`Could not update message report: ${error.message}`);
                sendJson(response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'The report could not be updated.'
                });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/users') {
            // Every open tab polls this, and the answer is the same for everyone,
            // so it's built at most every couple of seconds and shared. Clients
            // send the ETag back and get a tiny 304 when nothing changed.
            const now = Date.now();
            const cached = state.usersCache;
            if (cached && now - cached.at < USERS_CACHE_MS) {
                // Last.fm lookups are rate limited on their own; a changed answer clears the cache.
                state.lastfm?.refresh(cached.lastfmUsers);
                sendUsersResponse(request, response, cached);
                return;
            }
            for (const [id, current] of state.sessions) {
                if (now - current.lastSeenAt > SESSION_TTL_MS) state.sessions.delete(id);
            }
            // Invisible members are left out, so they show as offline.
            const onlineIds = new Set([...activeUserIds(state, now)]
                .filter(userId => state.accounts.get(userId)?.status !== 'invisible'));
            const onlineAccounts = [...onlineIds]
                .map(userId => state.accounts.get(userId))
                .filter(account => account && !account.banned);
            // Look up what online members are playing; answers show on the next refresh.
            const lastfmUsers = onlineAccounts.map(account => account.lastfmUser).filter(Boolean);
            state.lastfm?.refresh(lastfmUsers);
            const users = onlineAccounts
                .map(memberDirectoryProfile)
                .sort(compareMembersByRole);
            const offlineUsers = [...state.accounts.values()]
                .filter(account => !onlineIds.has(account.username.toLowerCase()) && !account.banned)
                .map(memberDirectoryProfile)
                .sort(compareMembersByRole);
            const body = JSON.stringify({ users, offlineUsers, lastfmEnabled: Boolean(state.lastfm?.enabled), relic: wild.relicHolder(state, now) });
            const etag = `"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
            state.usersCache = cached?.etag === etag ? { ...cached, at: now, lastfmUsers } : { at: now, body, etag, encoded: {}, lastfmUsers };
            sendUsersResponse(request, response, state.usersCache);
            return;
        }

        if (request.method === 'GET' && pathname === '/api/typing') {
            const channelId = new URL(request.url || '/', 'http://localhost').searchParams.get('channel') || '';
            const channelTyping = state.typing.get(channelId);
            if (!channelTyping || !canAccessChannel(state, channelId, session.userId)) {
                sendJson(response, 404, { error: 'Channel not found.' });
                return;
            }
            sendJson(response, 200, { users: typingNames(state, signedInAccount, channelId) });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/typing') {
            try {
                const body = await readJson(request);
                const channelTyping = state.typing.get(body.channel);
                if (!channelTyping || !canAccessChannel(state, body.channel, session.userId)
                    || typeof body.typing !== 'boolean') {
                    sendJson(response, 400, { error: 'Choose a valid channel and typing state.' });
                    return;
                }
                // Invisible members don't show up as typing.
                if (signedInAccount?.status === 'invisible') {
                    sendJson(response, 200, { ok: true });
                    return;
                }
                const wasTyping = channelTyping.has(session.userId);
                if (body.typing && !accountIsGhosted(state.accounts.get(session.userId))) {
                    channelTyping.set(session.userId, Date.now() + TYPING_TTL_MS);
                } else channelTyping.delete(session.userId);
                if (wasTyping !== channelTyping.has(session.userId)) {
                    // The names go along with it, so nobody has to ask for them.
                    for (const id of new Set(plus.channelAudience(state, body.channel) || [...state.live.clients.keys()])) {
                        const viewer = id !== session.userId && state.live.clients.has(id) && state.accounts.get(id);
                        if (viewer) plus.liveSend(state, [id], 'typing', { channel: body.channel, users: typingNames(state, viewer, body.channel) });
                    }
                }
                sendJson(response, 200, { typing: body.typing });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/pins') {
            const channelId = new URL(request.url || '/', 'http://localhost').searchParams.get('channel') || '';
            if (!state.messages.has(channelId) || !canAccessChannel(state, channelId, session.userId)) {
                sendJson(response, 404, { error: 'Channel not found.' });
                return;
            }
            sendJson(response, 200, {
                messages: getVisibleChannelHistory(state, channelId, session.userId)
                    .filter(message => message.pinned)
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/api/search') {
            const url = new URL(request.url || '/', 'http://localhost');
            const query = (url.searchParams.get('q') || '').trim().toLocaleLowerCase();
            const author = (url.searchParams.get('author') || '').trim().toLocaleLowerCase();
            const channelFilter = url.searchParams.get('channel') || '';
            const has = (url.searchParams.get('has') || '').toLowerCase();
            const since = Number(url.searchParams.get('since')) || 0;
            const until = Number(url.searchParams.get('until')) || Infinity;
            if (has && !Object.hasOwn(SEARCH_HAS, has)) {
                sendJson(response, 400, { error: `You can search for has:${Object.keys(SEARCH_HAS).join(', has:')}.` });
                return;
            }
            if ((!query && !author && !has && !since && until === Infinity) || query.length > 100 || author.length > 24
                || (channelFilter && !canAccessChannel(state, channelFilter, session.userId))) {
                sendJson(response, 400, { error: 'Enter a search term or username, and choose a valid channel.' });
                return;
            }
            const results = [...state.messages.entries()]
                .filter(([channelId]) => !channelFilter || channelId === channelFilter)
                .filter(([channelId]) => canAccessChannel(state, channelId, session.userId))
                .flatMap(([channelId]) => getVisibleChannelHistory(state, channelId, session.userId))
                .filter(message => !message.deleted
                    && (!query || `${message.content} ${message.image ? 'image' : ''}`.toLocaleLowerCase().includes(query))
                    && (!author || swap.shownNameFor(state, message, session.userId, STAFF_ROLES.has(signedInAccount.role)).toLocaleLowerCase().includes(author))
                    && (!has || SEARCH_HAS[has](message))
                    && ((!since && until === Infinity) || (Date.parse(message.createdAt) >= since && Date.parse(message.createdAt) < until)))
                .sort((a, b) => b.id - a.id)
                .slice(0, 50);
            sendJson(response, 200, { messages: results });
            return;
        }

        if (request.method === 'GET' && pathname === '/api/dms') {
            const conversations = [];
            const active = activeUserIds(state);
            for (const [key, history] of state.directMessages) {
                const participants = key.split(':');
                if (!participants.includes(session.userId)) continue;
                const messages = history.filter(message => canSeeDirectMessage(message, session.userId));
                if (!messages.length) continue;
                const otherUserId = participants.find(userId => userId !== session.userId);
                const otherAccount = state.accounts.get(otherUserId);
                if (!otherAccount || otherAccount.banned
                    || signedInAccount.blockedUsers.includes(otherUserId)
                    || otherAccount.blockedUsers.includes(session.userId)) continue;
                const incoming = messages.filter(message => message.recipientId === session.userId).at(-1) || null;
                const latest = messages.at(-1);
                conversations.push({
                    username: otherAccount.username,
                    avatar: mediaUrl(otherAccount, 'avatar'),
                    status: visibleStatus(otherAccount, active),
                    latestMessage: {
                        id: latest.id,
                        author: latest.author,
                        content: latest.content || (latest.image ? 'Image' : latest.attachment ? (latest.attachment.kind === 'video' ? 'Video' : latest.attachment.name) : ''),
                        createdAt: latest.createdAt
                    },
                    latestIncomingMessageId: incoming?.id || 0
                });
            }
            conversations.sort((a, b) => b.latestMessage.id - a.latestMessage.id);
            sendJson(response, 200, { conversations });
            return;
        }

        if (request.method === 'GET' && pathname.startsWith('/api/dms/')) {
            let username;
            try {
                username = decodeURIComponent(pathname.slice('/api/dms/'.length)).toLowerCase();
            } catch {
                sendJson(response, 400, { error: 'Invalid direct message recipient.' });
                return;
            }
            const otherAccount = state.accounts.get(username);
            if (!otherAccount || otherAccount.banned || username === session.userId
                || signedInAccount.blockedUsers.includes(username)
                || otherAccount.blockedUsers.includes(session.userId)) {
                sendJson(response, 404, { error: 'That direct message conversation is unavailable.' });
                return;
            }
            const dmParams = new URL(request.url || '/', 'http://localhost').searchParams;
            const afterValue = Number(dmParams.get('after') || 0);
            const beforeValue = Number(dmParams.get('before') || 0);
            const limit = Number(dmParams.get('limit') || 50);
            if (!Number.isSafeInteger(afterValue) || afterValue < 0
                || !Number.isSafeInteger(beforeValue) || beforeValue < 0
                || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
                || (afterValue > 0 && beforeValue > 0)) {
                sendJson(response, 400, { error: 'Invalid message cursor.' });
                return;
            }
            const messages = (state.directMessages.get(directMessageKey(session.userId, username)) || [])
                .filter(message => canSeeDirectMessage(message, session.userId));
            // Fetching a conversation marks the other person's messages as read.
            const latestIncomingId = messages.filter(message => message.senderId === username).at(-1)?.id || 0;
            const previousReadId = Number(signedInAccount.dmReadIds?.[username]) || 0;
            if (latestIncomingId > previousReadId) {
                const dmReadIds = { ...(signedInAccount.dmReadIds || {}), [username]: latestIncomingId };
                updateAccountFields(state, signedInAccount, { dmReadIds }, userStorePath)
                    .catch(error => console.error(`Could not save DM read position: ${error.message}`));
            }
            // Receipts are shown only when both people have them turned on.
            const receiptsOn = signedInAccount.readReceipts !== false && otherAccount.readReceipts !== false;
            sendJson(response, 200, {
                ...(() => {
                    if (afterValue > 0) return { messages: messages.filter(message => message.id > afterValue).map(directMessageView), hasMore: false };
                    // The newest page, or the page just before an older message (for "Load older").
                    const pool = beforeValue > 0 ? messages.filter(message => message.id < beforeValue) : messages;
                    const page = pool.slice(-limit);
                    return { messages: page.map(directMessageView), hasMore: pool.length > page.length };
                })(),
                seenId: receiptsOn ? Number(otherAccount.dmReadIds?.[session.userId]) || 0 : null
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/dms') {
            try {
                const body = await readJson(request);
                const recipientName = cleanUsername(body.recipient);
                const recipientId = recipientName.toLowerCase();
                const recipient = state.accounts.get(recipientId);
                const content = typeof body.content === 'string' ? body.content.trim() : '';
                const image = body.image === undefined || body.image === null ? null : body.image;
                const audio = body.audio === undefined || body.audio === null ? null : body.audio;
                const sticker = body.sticker === undefined || body.sticker === null ? null : plus.findSticker(state, Number(body.sticker));
                if (body.sticker !== undefined && body.sticker !== null && (!sticker || image || audio)) {
                    sendJson(response, 400, { error: sticker ? 'Stickers can’t be combined with images or voice.' : 'That sticker no longer exists.' });
                    return;
                }
                const attachment = body.attachment === undefined || body.attachment === null ? null
                    : state.uploads.peek(body.attachment, session.userId);
                if (body.attachment !== undefined && body.attachment !== null && (!attachment || image || audio || sticker)) {
                    sendJson(response, 400, { error: attachment ? 'Files can’t be combined with images, voice or stickers.' : 'That upload expired. Attach the file again.' });
                    return;
                }
                if ((image || attachment) && !canSendMedia(signedInAccount)) {
                    sendJson(response, 403, { error: MEDIA_LOCKED_ERROR, code: 'MEDIA_LOCKED', unlockXp: MEDIA_UNLOCK_XP });
                    return;
                }
                if (!recipient || recipient.banned || recipientId === session.userId
                    || signedInAccount.blockedUsers.includes(recipientId)
                    || recipient.blockedUsers.includes(session.userId)) {
                    sendJson(response, 404, { error: 'That direct message recipient is unavailable.' });
                    return;
                }
                if ((!content && !image && !audio && !sticker && !attachment) || content.length > MAX_MESSAGE_LENGTH) {
                    sendJson(response, 400, { error: `Messages must contain text, an image, or a voice clip and no more than ${MAX_MESSAGE_LENGTH} characters.` });
                    return;
                }
                if (image !== null && !validChatImage(image)) {
                    sendJson(response, 400, { error: 'Chat images must be PNG, JPEG, or WebP files up to 4 MB.' });
                    return;
                }
                const audioDuration = Number(body.audioDuration);
                if (audio !== null && (!features.validAudio(audio) || image !== null
                    || !Number.isFinite(audioDuration) || audioDuration <= 0 || audioDuration > features.MAX_VOICE_SECONDS)) {
                    sendJson(response, 400, { error: 'Voice messages can be up to 2 minutes and 1 MB, and can’t include an image.' });
                    return;
                }
                const currentAccount = state.accounts.get(session.userId);
                if (!accountIsMuted(currentAccount) && !maintenanceBlocks(state, currentAccount)) {
                    const automod = await applyAutomod(state, currentAccount, content);
                    if (automod) {
                        sendJson(response, automod.status, { error: automod.error, code: 'AUTOMOD' });
                        return;
                    }
                }
                if (accountIsMuted(currentAccount)) {
                    sendJson(response, 403, { error: currentAccount.muted ? 'Your account is muted.' : 'Your account is timed out.' });
                    return;
                }
                if (maintenanceBlocks(state, currentAccount)) {
                    sendJson(response, 403, { error: 'Orbit is in maintenance mode. Chat is read-only for a few minutes.' });
                    return;
                }
                const now = Date.now();
                if (now - (session.lastDirectMessageAt || 0) < 300) {
                    sendJson(response, 429, { error: 'Please wait a moment before sending another message.' });
                    return;
                }
                const key = directMessageKey(session.userId, recipientId);
                const conversation = state.directMessages.get(key) || [];
                const previousConversation = [...conversation];
                const previousNextDirectMessageId = state.nextDirectMessageId;
                const replyTo = messageReply(conversation, body.replyToId, session.userId, accountIsGhosted(currentAccount));
                if (replyTo === undefined) {
                    sendJson(response, 400, { error: 'The message you are replying to could not be found.' });
                    return;
                }
                session.lastDirectMessageAt = now;
                const message = {
                    id: state.nextDirectMessageId++,
                    author: currentAccount.username,
                    content,
                    image,
                    ...(audio ? { audio, audioDuration: Math.round(audioDuration * 10) / 10 } : {}),
                    ...(sticker ? { sticker: { id: sticker.id, name: sticker.name } } : {}),
                    ...(attachment ? { attachment: state.uploads.claim(attachment.id, session.userId) || attachment } : {}),
                    replyTo,
                    kind: 'user',
                    createdAt: new Date().toISOString(),
                    senderId: session.userId,
                    recipientId,
                    // A ghosted member's message looks sent to them and never arrives.
                    ...(accountIsGhosted(currentAccount) ? { ghost: true, ghostedBy: [...currentAccount.ghostedBy || []] } : {})
                };
                conversation.push(message);
                const removedMessage = conversation.length > MESSAGE_HISTORY_LIMIT ? conversation.shift() : null;
                state.directMessages.set(key, conversation);
                try {
                    await saveMessages(state, {
                        directMessages: [{ key, message }],
                        removedDirectMessages: removedMessage ? [{ key, id: removedMessage.id }] : []
                    });
                } catch (error) {
                    conversation.splice(0, conversation.length, ...previousConversation);
                    state.nextDirectMessageId = previousNextDirectMessageId;
                    if (message.attachment) state.uploads.release(message.attachment, session.userId);
                    throw error;
                }
                if (message.attachment) attachmentIndex(state).set(message.attachment.id, { dmKey: key, messageId: message.id });
                features.updateStreak(currentAccount, now);
                const unlocked = await markMessageCount(state, currentAccount, message);
                recordStat(state, { kind: 'dm', userId: session.userId, now });
                if (!message.ghost) plus.afterDirectMessage(state, currentAccount, recipient, message);
                sendJson(response, 201, { message: directMessageView(message), achievements: unlocked });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        const threadMatch = pathname.match(/^\/api\/messages\/(\d+)\/thread$/);
        if (request.method === 'GET' && threadMatch) {
            const url = new URL(request.url || '/', 'http://localhost');
            const channelId = url.searchParams.get('channel') || '';
            if (!canAccessChannel(state, channelId, session.userId)) {
                sendJson(response, 404, { error: 'Message not found.' });
                return;
            }
            const messages = getVisibleChannelHistory(state, channelId, session.userId);
            const target = messages.find(message => message.id === Number(threadMatch[1]));
            if (!target) {
                sendJson(response, 404, { error: 'Message not found.' });
                return;
            }
            const root = target.replyTo?.id
                ? messages.find(message => message.id === target.replyTo.id) || target
                : target;
            sendJson(response, 200, {
                root,
                replies: messages.filter(message => message.replyTo?.id === root.id)
            });
            return;
        }

        const messageActionMatch = pathname.match(/^\/api\/messages\/(\d+)\/(reactions|pin)$/);
        if (request.method === 'POST' && messageActionMatch) {
            try {
                const body = await readJson(request);
                const channelId = typeof body.channel === 'string' ? body.channel : '';
                const message = getChannelMessage(state, channelId, Number(messageActionMatch[1]));
                if (!message || message.deleted || isBlockedByViewer(state, session.userId, message)) {
                    sendJson(response, 404, { error: 'Message not found.' });
                    return;
                }
                if (!canAccessChannel(state, channelId, session.userId)) {
                    sendJson(response, 404, { error: 'Message not found.' });
                    return;
                }
                if (message.recipientUserId && message.recipientUserId !== session.userId) {
                    sendJson(response, 404, { error: 'Message not found.' });
                    return;
                }
                const previous = {
                    reactions: (message.reactions || []).map(item => ({
                        ...item,
                        users: Array.isArray(item.users) ? [...item.users] : []
                    })),
                    pinned: message.pinned,
                    revision: message.revision,
                    channelRevision: state.messageRevisions.get(channelId)
                };
                if (messageActionMatch[2] === 'reactions') {
                    if (!isReactionEmoji(body.emoji)) {
                        sendJson(response, 400, { error: 'Choose a supported reaction.' });
                        return;
                    }
                    if ((message.reactions || []).length >= MAX_REACTION_KINDS && !message.reactions.some(item => item.emoji === body.emoji)) {
                        sendJson(response, 400, { error: `A message can have up to ${MAX_REACTION_KINDS} different reactions.` });
                        return;
                    }
                    let reaction = (message.reactions || []).find(item => item.emoji === body.emoji);
                    if (!reaction) {
                        reaction = { emoji: body.emoji, users: [] };
                        message.reactions = [...(message.reactions || []), reaction];
                    }
                    const username = state.accounts.get(session.userId).username;
                    const existingIndex = reaction.users.findIndex(user => user.toLowerCase() === username.toLowerCase());
                    if (existingIndex >= 0) reaction.users.splice(existingIndex, 1);
                    else reaction.users.push(username);
                    if (!reaction.users.length) {
                        message.reactions = message.reactions.filter(item => item !== reaction);
                    }
                } else {
                    const role = state.accounts.get(session.userId)?.role;
                    if (!roleAtLeast(role, 'seniormod')) {
                        sendJson(response, 403, { error: 'Only senior mods and above can pin messages.' });
                        return;
                    }
                    message.pinned = !message.pinned;
                }
                touchMessage(state, message);
                try {
                    await saveMessages(state, { messages: [message] });
                } catch (error) {
                    message.reactions = previous.reactions;
                    message.pinned = previous.pinned;
                    message.revision = previous.revision;
                    state.messageRevisions.set(channelId, previous.channelRevision);
                    throw error;
                }
                if (messageActionMatch[2] === 'reactions') {
                    const added = message.reactions.some(item => item.emoji === body.emoji
                        && item.users.some(user => user.toLowerCase() === session.userId));
                    toolkit.countReaction(state, channelId, message, session.userId, added);
                }
                sendJson(response, 200, { message });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        const messageMatch = pathname.match(/^\/api\/messages\/(\d+)$/);
        if (messageMatch && (request.method === 'PATCH' || request.method === 'DELETE')) {
            const channelId = new URL(request.url || '/', 'http://localhost').searchParams.get('channel') || '';
            const message = getChannelMessage(state, channelId, Number(messageMatch[1]));
            // Polls, events and trivia can be deleted (e.g. by moderators) but only text messages can be edited.
            const deletableKinds = ['user', 'poll', 'event', 'trivia', 'capsule'];
            if (!canAccessChannel(state, channelId, session.userId)
                || !message || message.deleted
                || !(request.method === 'DELETE' ? deletableKinds.includes(message.kind) : message.kind === 'user')
                || isBlockedByViewer(state, session.userId, message)
                || (message.recipientUserId && message.recipientUserId !== session.userId)) {
                sendJson(response, 404, { error: 'Message not found.' });
                return;
            }
            if (request.method === 'PATCH' && (message.game || message.audio)) {
                sendJson(response, 400, { error: 'Dice rolls, coin flips and voice messages can’t be edited.' });
                return;
            }
            const isAuthor = message.author.toLowerCase() === session.userId;
            // "Undo" right after sending takes the message away without leaving a "deleted" line behind.
            const undo = request.method === 'DELETE' && new URL(request.url || '/', 'http://localhost').searchParams.get('undo') === '1';
            if (undo && (!isAuthor || Date.now() - Date.parse(message.createdAt) > UNDO_SEND_MS)) {
                sendJson(response, 409, { error: 'Too late to undo that one. You can still delete it.' });
                return;
            }
            if (!isAuthor && !canModerateMessage(state, state.accounts.get(session.userId), message)) {
                sendJson(response, 403, { error: 'You cannot change this message.' });
                return;
            }
            const previousMessage = {
                ...message,
                reactions: (message.reactions || []).map(item => ({
                    ...item,
                    users: Array.isArray(item.users) ? [...item.users] : []
                })),
                replyTo: message.replyTo ? { ...message.replyTo } : undefined,
                ...(message.trivia ? { trivia: { ...message.trivia } } : {})
            };
            const previousRelated = [];
            const previousChannelRevision = state.messageRevisions.get(channelId);
            try {
                if (request.method === 'PATCH') {
                    if (!isAuthor) {
                        sendJson(response, 403, { error: 'Only the author can edit a message.' });
                        return;
                    }
                    const body = await readJson(request);
                    const content = typeof body.content === 'string' ? body.content.trim() : '';
                    if (!content || content.length > MAX_MESSAGE_LENGTH) {
                        sendJson(response, 400, { error: `Edited messages must contain text and no more than ${MAX_MESSAGE_LENGTH} characters.` });
                        return;
                    }
                    if (channelId === ORBIT_VORTEX_CHANNEL_ID && message.vortexMessageId) {
                        try {
                            await state.vortexBridge.edit(state.accounts.get(session.userId), message.vortexMessageId, content);
                        } catch (error) {
                            const info = error.vortex || { status: 502, error: 'Couldn’t reach Vortex. Please try again.' };
                            sendJson(response, info.status, { error: info.error, code: info.code });
                            return;
                        }
                    }
                    message.content = content;
                    message.editedAt = new Date().toISOString();
                } else {
                    // Your own bridged message is removed on Vortex too; staff removing someone
                    // else's only hides it in Orbit (Vortex moderation happens on Vortex).
                    if (channelId === ORBIT_VORTEX_CHANNEL_ID && message.vortexMessageId && isAuthor) {
                        try {
                            await state.vortexBridge.remove(state.accounts.get(session.userId), message.vortexMessageId);
                        } catch (error) {
                            const info = error.vortex || { status: 502, error: 'Couldn’t reach Vortex. Please try again.' };
                            sendJson(response, info.status, { error: info.error, code: info.code });
                            return;
                        }
                    }
                    message.deleted = true;
                    if (undo) message.unsent = true;
                    message.content = '';
                    message.image = null;
                    if (message.audio) message.audio = null;
                    if (message.attachment) message.attachment = null;
                    if (message.trivia) message.trivia.closed = true;
                    message.pinned = false;
                    message.reactions = [];
                    for (const related of state.messages.get(channelId) || []) {
                        if (related.replyTo?.id === message.id) {
                            previousRelated.push({
                                message: related,
                                replyTo: { ...related.replyTo },
                                revision: related.revision
                            });
                            related.replyTo = {
                                id: message.id,
                                author: message.author,
                                content: 'Message deleted',
                                image: false
                            };
                            touchMessage(state, related);
                        }
                    }
                }
                touchMessage(state, message);
                if (request.method === 'DELETE' && !isAuthor) {
                    plus.recordAudit(state, {
                        actor: signedInAccount.username,
                        action: 'message.delete',
                        target: message.author,
                        details: `#${channelDisplayName(state, channelId)}: ${String(previousMessage.content || (previousMessage.image ? '[image]' : '')).slice(0, 140)}`
                    });
                }
                try {
                    await saveMessages(state, {
                        messages: [message, ...previousRelated.map(item => item.message)]
                    });
                } catch (error) {
                    Object.assign(message, previousMessage);
                    for (const key of ['editedAt', 'deleted', 'unsent', 'image', 'audio', 'pinned', 'replyTo']) {
                        if (previousMessage[key] === undefined) delete message[key];
                    }
                    for (const related of previousRelated) {
                        related.message.replyTo = related.replyTo;
                        related.message.revision = related.revision;
                    }
                    state.messageRevisions.set(channelId, previousChannelRevision);
                    throw error;
                }
                sendJson(response, 200, { message });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && pathname === '/api/messages') {
            const url = new URL(request.url || '/', 'http://localhost');
            const channelId = url.searchParams.get('channel') || '';
            const channel = getChannel(state, channelId);
            if (!channel || !canAccessChannel(state, channelId, session.userId)) {
                sendJson(response, 404, { error: 'Channel not found.' });
                return;
            }
            const afterValue = Number(url.searchParams.get('after') || 0);
            const changesAfterParam = url.searchParams.get('changesAfter');
            const changesAfter = changesAfterParam === null ? null : Number(changesAfterParam);
            const beforeValue = Number(url.searchParams.get('before') || 0);
            const limit = Number(url.searchParams.get('limit') || 50);
            if (!Number.isSafeInteger(afterValue) || afterValue < 0
                || (changesAfter !== null && (!Number.isSafeInteger(changesAfter) || changesAfter < 0))
                || !Number.isSafeInteger(beforeValue) || beforeValue < 0
                || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
                || (afterValue > 0 && beforeValue > 0)) {
                sendJson(response, 400, { error: 'Invalid message cursor.' });
                return;
            }
            const allMessages = getVisibleChannelHistory(state, channel.id, session.userId);
            let messages = getVisibleMessages(state, channel.id, afterValue, session.userId, beforeValue, limit);
            if (afterValue > 0 && changesAfter !== null) {
                for (const message of getVisibleChannelHistory(state, channel.id, session.userId)) {
                    if (message.revision > changesAfter && !messages.some(item => item.id === message.id)) {
                        messages.push(message);
                    }
                }
                messages.sort((a, b) => a.id - b.id);
            }
            messages = serverEvents.maskMessages(state, session.userId, messages);
            sendJson(response, 200, {
                messages,
                hasMore: beforeValue > 0
                    ? allMessages.some(message => message.id < (messages[0]?.id || beforeValue))
                    : afterValue === 0 && !beforeValue && allMessages.length > messages.length,
                revision: (state.messageRevisions.get(channel.id) || 1) - 1,
                typing: typingNames(state, signedInAccount, channel.id)
            });
            return;
        }

        if (request.method === 'POST' && pathname === '/api/messages') {
            try {
                const body = await readJson(request);
                const channel = getChannel(state, body.channel);
                let content = typeof body.content === 'string' ? body.content.trim() : '';
                // Troll: for a couple of minutes, this person's messages come out backwards.
                if (content && !content.startsWith('/') && Number(state.accounts.get(session.userId)?.backwardsUntil) > Date.now()) content = Array.from(content).reverse().join('');
                const image = body.image === undefined || body.image === null ? null : body.image;
                const audio = body.audio === undefined || body.audio === null ? null : body.audio;
                const sticker = body.sticker === undefined || body.sticker === null ? null : plus.findSticker(state, Number(body.sticker));
                if (!channel || !canAccessChannel(state, body.channel, session.userId)) {
                    sendJson(response, 404, { error: 'Channel not found.' });
                    return;
                }
                if (channel.staffPost && !STAFF_ROLES.has(signedInAccount?.role)) {
                    sendJson(response, 403, { error: `Only staff can post in #${channel.name}.` });
                    return;
                }
                if (body.sticker !== undefined && body.sticker !== null
                    && (!sticker || image || audio || channel.id === ORBIT_VORTEX_CHANNEL_ID)) {
                    sendJson(response, 400, { error: sticker ? 'Stickers can’t be combined with images or voice, or sent to #vortex-global.' : 'That sticker no longer exists.' });
                    return;
                }
                const attachment = body.attachment === undefined || body.attachment === null ? null
                    : state.uploads.peek(body.attachment, session.userId);
                if (body.attachment !== undefined && body.attachment !== null
                    && (!attachment || image || audio || sticker || channel.id === ORBIT_VORTEX_CHANNEL_ID)) {
                    sendJson(response, 400, { error: !attachment ? 'That upload expired. Attach the file again.'
                        : channel.id === ORBIT_VORTEX_CHANNEL_ID ? 'Files can’t be sent to #vortex-global.'
                            : 'Files can’t be combined with images, voice or stickers.' });
                    return;
                }
                if ((image || attachment) && !canSendMedia(signedInAccount)) {
                    sendJson(response, 403, { error: MEDIA_LOCKED_ERROR, code: 'MEDIA_LOCKED', unlockXp: MEDIA_UNLOCK_XP });
                    return;
                }
                if ((!content && !image && !audio && !sticker && !attachment) || content.length > MAX_MESSAGE_LENGTH) {
                    sendJson(response, 400, { error: `Messages must contain text, an image, or a voice clip and no more than ${MAX_MESSAGE_LENGTH} characters.` });
                    return;
                }
                if (image !== null && !validChatImage(image)) {
                    sendJson(response, 400, { error: 'Chat images must be PNG, JPEG, or WebP files up to 4 MB.' });
                    return;
                }
                const audioDuration = Number(body.audioDuration);
                if (audio !== null && (!features.validAudio(audio) || image !== null
                    || !Number.isFinite(audioDuration) || audioDuration <= 0 || audioDuration > features.MAX_VOICE_SECONDS)) {
                    sendJson(response, 400, { error: 'Voice messages can be up to 2 minutes and 1 MB, and can’t include an image.' });
                    return;
                }
                const command = content.startsWith('/') && !image && !audio && !attachment ? features.runCommand(content, { people: () => recentTalkers(state, channel.id, session.userId), rig: powers.on(state.accounts.get(session.userId), 'chat') }) : null;
                if (command?.error) {
                    sendJson(response, 400, { error: command.error });
                    return;
                }
                if ((command || audio) && channel.id === ORBIT_VORTEX_CHANNEL_ID) {
                    sendJson(response, 400, { error: 'Commands and voice messages aren’t available in #vortex-global.' });
                    return;
                }
                const currentAccount = state.accounts.get(session.userId);
                if (channel.court?.closed) {
                    sendJson(response, 403, { error: 'Court is adjourned. This courtroom is read-only now.' });
                    return;
                }
                if (accountIsMuted(currentAccount) && !court.canSpeakInCourt(channel, session.userId)) {
                    sendJson(response, 403, { error: currentAccount.muted ? 'Your account is muted.' : 'Your account is timed out.' });
                    return;
                }
                if (maintenanceBlocks(state, currentAccount)) {
                    sendJson(response, 403, { error: 'Orbit is in maintenance mode. Chat is read-only for a few minutes.' });
                    return;
                }
                const jailNote = court.canSpeakInCourt(channel, session.userId) ? null : crime.blocksChannel(currentAccount, channel.id);
                if (jailNote) {
                    sendJson(response, 403, { error: jailNote });
                    return;
                }
                if (command?.trivia) {
                    const rounds = state.messages.get(channel.id).filter(item => item.kind === 'trivia' && item.trivia && !item.deleted);
                    if (rounds.some(item => !item.trivia.closed && Date.parse(item.trivia.endsAt) > Date.now())) {
                        sendJson(response, 409, { error: 'A trivia round is already running in this channel.' });
                        return;
                    }
                    const lastStarted = Math.max(0, ...rounds.map(item => Date.parse(item.createdAt) || 0));
                    if (Date.now() - lastStarted < features.TRIVIA_COOLDOWN_MS) {
                        const seconds = Math.ceil((features.TRIVIA_COOLDOWN_MS - (Date.now() - lastStarted)) / 1000);
                        sendJson(response, 429, { error: `The next trivia round can start in ${seconds} seconds.` });
                        return;
                    }
                }
                const now = Date.now();
                if (now - (session.lastMessageAt || 0) < 300) {
                    sendJson(response, 429, { error: 'Please wait a moment before sending another message.' });
                    return;
                }
                const replyTo = messageReply(state.messages.get(channel.id), body.replyToId, session.userId, accountIsGhosted(currentAccount));
                if (replyTo === undefined) {
                    sendJson(response, 400, { error: 'The message you are replying to could not be found.' });
                    return;
                }
                let forumPost = null;
                if (channel.forum && !replyTo && !command) {
                    const title = features.cleanDisplayText(typeof body.forumPost?.title === 'string' ? body.forumPost.title : '', 100);
                    const tags = Array.isArray(body.forumPost?.tags) ? [...new Set(body.forumPost.tags)] : [];
                    if (!title || title.length < 3) {
                        sendJson(response, 400, { error: 'Forum posts need a title of 3–100 characters.' });
                        return;
                    }
                    if (tags.length > 3 || tags.some(tag => !state.extras.plus.forumTags.includes(tag))) {
                        sendJson(response, 400, { error: 'Pick up to 3 tags from the list.' });
                        return;
                    }
                    forumPost = { title, tags };
                }
                const automod = await applyAutomod(state, currentAccount, content, channel.id);
                if (automod) {
                    sendJson(response, automod.status, { error: automod.error, code: 'AUTOMOD' });
                    return;
                }
                let vortexReplyId = null;
                if (channel.id === ORBIT_VORTEX_CHANNEL_ID) {
                    if (!state.vortexBridge.configured) {
                        sendJson(response, 503, { error: 'Vortex chat isn’t set up on this server yet.', code: 'VORTEX_NOT_CONFIGURED' });
                        return;
                    }
                    if (!currentAccount?.vortex?.linked || !currentAccount.vortex.tokens) {
                        sendJson(response, 403, { error: 'Connect your Vortex account in Settings to send messages in #vortex-global.', code: 'VORTEX_NOT_LINKED' });
                        return;
                    }
                    if (image) {
                        sendJson(response, 400, { error: 'Images can’t be sent to #vortex-global from Orbit yet. Send a text message instead.' });
                        return;
                    }
                    if (content.length > 2000) {
                        sendJson(response, 400, { error: 'Vortex messages can be up to 2000 characters.' });
                        return;
                    }
                    if (replyTo) {
                        const original = state.messages.get(channel.id).find(item => item.id === replyTo.id);
                        vortexReplyId = original?.vortexMessageId || null;
                    }
                    // Slash text runs a Vortex command (e.g. /timeout); nothing is posted as the person.
                    if (content.startsWith('/')) {
                        session.lastMessageAt = now;
                        if (accountIsGhosted(currentAccount)) {
                            sendJson(response, 502, { error: 'Couldn’t reach Vortex. Please try again.', code: 'VORTEX_UNAVAILABLE' });
                            return;
                        }
                        try {
                            const result = await state.vortexBridge.command(currentAccount, content);
                            sendJson(response, 200, { vortexCommand: result });
                        } catch (error) {
                            const info = error.vortex || { status: 502, error: 'Couldn’t reach Vortex. Please try again.' };
                            sendJson(response, info.status, { error: info.error, code: info.code });
                        }
                        return;
                    }
                }

                session.lastMessageAt = now;
                const channelMessages = state.messages.get(channel.id);
                const previousMessages = [...channelMessages];
                const previousNextMessageId = state.nextMessageId;
                const previousRevision = state.messageRevisions.get(channel.id);
                const evictedMessage = channelMessages.length >= MESSAGE_HISTORY_LIMIT
                    ? channelMessages[0]
                    : null;
                let message;
                if (command?.trivia) {
                    const round = features.createTriviaRound(now);
                    message = createMessage(state, channel.id, session.name, round.question, 'trivia');
                    message.trivia = round.trivia;
                } else {
                    message = createMessage(state, channel.id, session.name, command?.content ?? content);
                    if (command?.game) message.game = command.game;
                    if (command?.action) message.action = true;
                }
                message.image = image;
                if (audio) {
                    message.audio = audio;
                    message.audioDuration = Math.round(audioDuration * 10) / 10;
                }
                if (sticker) message.sticker = { id: sticker.id, name: sticker.name };
                if (attachment) message.attachment = state.uploads.claim(attachment.id, session.userId) || attachment;
                if (forumPost) message.forum = forumPost;
                message.replyTo = replyTo;
                swap.stamp(state, currentAccount, message, replyTo ? channelMessages.find(item => item.id === replyTo.id) : null, isPublicChatChannel(state, channel));
                const caught = serverEvents.beforeMessage(state, currentAccount, message, replyTo ? channelMessages.find(item => item.id === replyTo.id) : null);
                // A ghosted member's message stays here instead of going to Vortex.
                if (channel.id === ORBIT_VORTEX_CHANNEL_ID && message.ghost) message.source = 'orbit-vortex';
                else if (channel.id === ORBIT_VORTEX_CHANNEL_ID) {
                    try {
                        const sent = await state.vortexBridge.send(currentAccount, content, vortexReplyId);
                        message.source = 'orbit-vortex';
                        if (sent?.id) message.vortexMessageId = String(sent.id);
                    } catch (error) {
                        channelMessages.splice(0, channelMessages.length, ...previousMessages);
                        state.nextMessageId = previousNextMessageId;
                        state.messageRevisions.set(channel.id, previousRevision);
                        const info = error.vortex || { status: 502, code: 'VORTEX_UNAVAILABLE', error: 'Couldn’t reach Vortex. Please try again.' };
                        if (info.status >= 500) console.error(`Vortex send failed for ${currentAccount.username}: ${error.message}`);
                        sendJson(response, info.status, { error: info.error, code: info.code });
                        return;
                    }
                }
                const progress = features.awardMessageXp(currentAccount, now);
                // XP events (manual + the auto Double XP calendar events) multiply message XP.
                // Stacked together they stop at triple.
                const multiplier = Math.min(fun.messageXpMultiplier(state, now) * calendar.messageXpMultiplier(state, now) * chrome.xpMultiplier(state, currentAccount), MAX_MESSAGE_XP_MULTIPLIER);
                const extra = Math.round(progress.gained * (multiplier - 1));
                if (extra > 0) {
                    const bonus = features.addXp(currentAccount, extra, now);
                    progress.gained += extra;
                    progress.levelUp = bonus.levelUp || progress.levelUp;
                }
                features.updateStreak(currentAccount, now);
                const unlocked = await markMessageCount(state, currentAccount, message);
                recordStat(state, { kind: 'message', userId: session.userId, channelId: channel.id, replyTo: message.replyTo?.author, now });
                try {
                    await saveMessages(state, {
                        messages: [message],
                        removedMessages: evictedMessage
                            ? [{ channelId: channel.id, id: evictedMessage.id }]
                            : []
                    });
                } catch (error) {
                    channelMessages.splice(0, channelMessages.length, ...previousMessages);
                    state.nextMessageId = previousNextMessageId;
                    state.messageRevisions.set(channel.id, previousRevision);
                    if (message.attachment) state.uploads.release(message.attachment, session.userId);
                    throw error;
                }
                if (message.attachment) attachmentIndex(state).set(message.attachment.id, { channelId: channel.id, messageId: message.id });
                plus.afterChannelMessage(state, currentAccount, message, channel);
                toolkit.pushAlertWords(state, state.nexusDeps, currentAccount, message, channel);
                if (caught) {
                    plus.liveSend(state, null, 'serverEvents', serverEvents.publicView(state));
                    plus.liveSend(state, [session.userId], 'outbreakCaught', caught);
                    saveExtras(state).catch(() => {});
                } else if (message.blackout || serverEvents.eventStore(state).outbreak.active) {
                    state.extrasDirty = true;
                }
                if (!message.recipientUserId) {
                    fun.afterChannelMessage(state, currentAccount, message, channel);
                    calendar.recordMessage(state, currentAccount, now);
                    wild.onMessage(state, currentAccount, now);
                    if (!accountIsGhosted(currentAccount)) comeback.power(state, currentAccount, 'chat', now);
                    nexus.recordMessage(state, currentAccount, now);
                }
                sendJson(response, 201, {
                    message,
                    progress: { gained: progress.gained, levelUp: progress.levelUp },
                    achievements: unlocked
                });
            } catch (error) {
                sendJson(response, error.statusCode || 400, { error: error.message });
            }
            return;
        }

        if (request.method === 'GET' && !pathname.startsWith('/api/')) {
            sendJson(response, 404, { error: 'Page not found.' });
            return;
        }

        sendJson(response, 405, { error: 'Method not allowed.' });
    };
    // Any request that throws gets a JSON error (the page always expects JSON)
    // instead of crashing the server or leaving the request hanging.
    const server = http.createServer((request, response) => {
        handleRequest(request, response).catch(error => {
            console.error(`${request.method} ${request.url} failed: ${error?.stack || error}`);
            if (response.headersSent || response.writableEnded) {
                response.destroy();
                return;
            }
            try {
                sendJson(response, 500, { error: 'Something went wrong. Please try again.' });
            } catch {
                response.destroy();
            }
        });
    });

    state.activityTimer = setInterval(() => {
        void persistActivity(state).catch(() => {});
    }, 30000);
    state.activityTimer.unref();
    state.schedulerTimer = setInterval(() => {
        void runScheduledWork(state);
    }, 20000);
    state.schedulerTimer.unref();
    if (state.database) {
        const look = () => void lookAfterDisk(state).catch(error => console.error(`Looking after the disk failed: ${error.message}`));
        state.diskTimers = [setTimeout(look, 60 * 1000), setInterval(look, 10 * 60 * 1000)];
        state.diskTimers.forEach(timer => timer.unref());
    }
    // Live streams never end on their own, so close them before the server waits on them.
    const closeServer = server.close.bind(server);
    server.close = callback => {
        plus.shutdown(state);
        state.closing = true;
        clearTimeout(state.altSaveTimer);
        state.altSaveTimer = null;
        // Write any activity still waiting for its batched save.
        const pendingActivity = state.activitySaveTimer ? persistActivity(state) : state.activitySave;
        clearTimeout(state.activitySaveTimer);
        state.activitySaveTimer = null;
        Promise.allSettled([flushSessions(state), pendingActivity]).finally(() => closeServer(callback));
        return server;
    };
    server.once('close', () => {
        plus.shutdown(state);
        clearInterval(state.activityTimer);
        clearInterval(state.schedulerTimer);
        state.diskTimers?.forEach(clearTimeout);
        state.vortexBridge.stop();
        state.database?.close();
    });
    server.once('listening', () => {
        state.vortexBridge.start().catch(error => console.error(`[vortex-bridge] startup failed: ${error.message}`));
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            resolve(server);
        });
    });
}

// Railway starts a crashed server again at once, and every start reads the database. A server that
// can't start would download it over and over, so it waits first: longest when the database did
// load, because then only a new version (which replaces this one anyway) can fix it.
async function pauseBeforeRestart(state, error) {
    if (state.supabaseClients) {
        const seconds = state.supabaseStore?.snapshot && !state.database ? 600 : 30;
        console.error(`${error.message}\nOrbit could not start. Trying again in ${seconds} seconds.`);
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
        process.exit(1);
    }
    throw error;
}

async function main() {
    const state = createChatState();
    const server = await createChatServer({ state }).catch(error => pauseBeforeRestart(state, error));
    const address = server.address();
    const listeningHost = address && typeof address === 'object' ? address.address : resolveHost();
    const listeningPort = address && typeof address === 'object' ? address.port : resolvePort();
    console.log(`Orbit chat is listening on ${listeningHost}:${listeningPort}`);
    let shuttingDown = false;
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => {
            if (shuttingDown) return;
            shuttingDown = true;
            clearInterval(state.activityTimer);
            clearInterval(state.schedulerTimer);
            clearTimeout(state.activitySaveTimer);
            state.activitySaveTimer = null;
            void Promise.allSettled([persistActivity(state), state.extrasDirty ? saveExtras(state) : null]).finally(() => {
                server.close();
            });
        });
    }
}

if (require.main === module) {
    // A stray rejected promise shouldn't take the whole server (and everyone's chat) down.
    process.on('unhandledRejection', error => {
        console.error(`Unhandled rejection: ${error?.stack || error}`);
    });
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    CHANNELS,
    getUserStorePath,
    createChatState,
    createMessage,
    getMessages,
    createChatServer,
    runScheduledWork
};
