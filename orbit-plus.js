'use strict';

// Growth, retention, chat, safety and live-update features. bot.js wires these
// in through attach()/handlePublic()/handle() and a handful of hooks, so the
// core chat routes stay readable.

const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const features = require('./features');
const swap = require('./orbit-swap.js');

// ---- Constants --------------------------------------------------------------

const INVITE_XP = 100;
const INVITE_CREDIT_MESSAGES = 3;
const MAX_INVITE_CREDITS = 100;
const MAX_GROUP_MEMBERS = 10;
const MAX_GROUPS_PER_OWNER = 20;
const MAX_GROUPS_TOTAL = 2000;
const MAX_INTEREST_ROLES = 24;
const MAX_ROLES_PER_MEMBER = 10;
const MAX_CUSTOM_ROLES = 30;
const MAX_CUSTOM_ROLES_PER_MEMBER = 10;
const MAX_ROLE_ICON_BYTES = 128 * 1024;
const MAX_EMOJI = 100;
const MAX_STICKERS = 60;
const MAX_EMOJI_BYTES = 256 * 1024;
const MAX_STICKER_BYTES = 512 * 1024;
const MAX_AUDIT_ITEMS = 1000;
const MAX_BLOCKED_WORDS = 200;
const MAX_PUSH_SUBSCRIPTIONS = 5;
const TOTP_PERIOD_MS = 30 * 1000;
const TOTP_PENDING_TTL_MS = 5 * 60 * 1000;
const TOTP_MAX_ATTEMPTS = 5;
const RECOVERY_CODE_COUNT = 8;
const PREVIEW_TTL_MS = 6 * 60 * 60 * 1000;
const PREVIEW_ERROR_TTL_MS = 30 * 60 * 1000;
const PREVIEW_CACHE_LIMIT = 500;
const PREVIEW_MAX_BYTES = 512 * 1024;
const PREVIEW_TIMEOUT_MS = 5000;
const PREVIEW_MAX_REDIRECTS = 3;
const PREVIEW_RATE_PER_MINUTE = 30;
const LIVE_HEARTBEAT_MS = 25 * 1000;
const FORUM_CHANNEL_ID = 'forum';
const MANAGER_ROLES = new Set(['developer', 'owner', 'coowner']);
const EMOJI_MANAGER_ROLES = new Set(['developer', 'owner', 'coowner', 'manager', 'admin']);
const STAFF_ROLES = new Set(['developer', 'owner', 'coowner', 'manager', 'admin', 'headmod', 'seniormod', 'moderator', 'trialmod']);
// Judges can read and post in #staff-general but aren't staff.
const STAFF_CHAT_ROLES = new Set([...STAFF_ROLES, 'judge']);

const DEFAULT_ROLES = [
    { id: 'gamers', name: 'Gamers', color: '#7c9cf5', mentionable: true },
    { id: 'artists', name: 'Artists', color: '#f08bb4', mentionable: true },
    { id: 'music', name: 'Music', color: '#5ccfa8', mentionable: true },
    { id: 'coders', name: 'Coders', color: '#f2b45c', mentionable: true }
];

const DEFAULT_FORUM_TAGS = ['discussion', 'question', 'idea', 'showcase', 'help'];

const DEFAULT_AUTOMOD = {
    enabled: true,
    blockedWords: [],
    blockNewAccountLinks: true,
    newAccountHours: 24,
    spamMessages: 6,
    spamWindowSeconds: 8,
    spamMuteMinutes: 10
};

const SHOP_ITEMS = [
    // Name colors
    { id: 'name-rose', slot: 'nameColor', name: 'Rose name', description: 'A soft pink username.', cost: 300 },
    { id: 'name-sky', slot: 'nameColor', name: 'Sky name', description: 'A bright blue username.', cost: 300 },
    { id: 'name-mint', slot: 'nameColor', name: 'Mint name', description: 'A fresh green username.', cost: 300 },
    { id: 'name-lavender', slot: 'nameColor', name: 'Lavender name', description: 'A calm purple username.', cost: 300 },
    { id: 'name-peach', slot: 'nameColor', name: 'Peach name', description: 'A warm peach username.', cost: 300 },
    { id: 'name-coral', slot: 'nameColor', name: 'Coral name', description: 'A punchy coral username.', cost: 400 },
    { id: 'name-lime', slot: 'nameColor', name: 'Lime name', description: 'A zesty lime username.', cost: 400 },
    { id: 'name-cyan', slot: 'nameColor', name: 'Cyan name', description: 'An electric cyan username.', cost: 400 },
    { id: 'name-crimson', slot: 'nameColor', name: 'Crimson name', description: 'A deep red username.', cost: 500 },
    { id: 'name-gold', slot: 'nameColor', name: 'Gold name', description: 'A warm gold username.', cost: 600 },
    { id: 'name-silver', slot: 'nameColor', name: 'Silver name', description: 'A cool metallic silver.', cost: 600 },
    { id: 'name-sunset', slot: 'nameColor', name: 'Sunset gradient', description: 'Orange fading into pink.', cost: 1200 },
    { id: 'name-aurora', slot: 'nameColor', name: 'Aurora gradient', description: 'Teal fading into lilac.', cost: 1200 },
    { id: 'name-ocean', slot: 'nameColor', name: 'Ocean gradient', description: 'Deep blue into aqua.', cost: 1200 },
    { id: 'name-candy', slot: 'nameColor', name: 'Cotton candy', description: 'Pink into baby blue.', cost: 1200 },
    { id: 'name-forest', slot: 'nameColor', name: 'Forest gradient', description: 'Emerald into lime.', cost: 1200 },
    { id: 'name-lava', slot: 'nameColor', name: 'Lava gradient', description: 'Red into molten orange.', cost: 1500 },
    { id: 'name-galaxy', slot: 'nameColor', name: 'Galaxy gradient', description: 'Indigo, violet and pink.', cost: 1800 },
    { id: 'name-pastel', slot: 'nameColor', name: 'Pastel rainbow', description: 'Every soft color at once.', cost: 2000 },
    { id: 'name-midnight', slot: 'nameColor', name: 'Midnight chrome', description: 'Steel blue with a chrome edge.', cost: 2000 },

    // Name animations
    { id: 'effect-shimmer', slot: 'nameEffect', name: 'Shimmer', description: 'A light sweep across your name.', cost: 2000 },
    { id: 'effect-glow', slot: 'nameEffect', name: 'Soft glow', description: 'Your name gently glows and fades.', cost: 1500 },
    { id: 'effect-float', slot: 'nameEffect', name: 'Float', description: 'Your name drifts up and down.', cost: 1500 },
    { id: 'effect-pulse', slot: 'nameEffect', name: 'Heartbeat', description: 'Your name pulses like a heartbeat.', cost: 1800 },
    { id: 'effect-bounce', slot: 'nameEffect', name: 'Bounce', description: 'Your name hops every few seconds.', cost: 1800 },
    { id: 'effect-swing', slot: 'nameEffect', name: 'Swing', description: 'Your name sways side to side.', cost: 1800 },
    { id: 'effect-ghost', slot: 'nameEffect', name: 'Ghost', description: 'Your name fades in and out.', cost: 2000 },
    { id: 'effect-wobble', slot: 'nameEffect', name: 'Wobble', description: 'A jelly-like wobble.', cost: 2200 },
    { id: 'effect-shake', slot: 'nameEffect', name: 'Shake', description: 'A quick rattle now and then.', cost: 2200 },
    { id: 'effect-sparkle', slot: 'nameEffect', name: 'Sparkle', description: 'Twinkling star glints.', cost: 2500 },
    { id: 'effect-neon', slot: 'nameEffect', name: 'Neon sign', description: 'Glows and flickers like a neon sign.', cost: 3000 },
    { id: 'effect-rainbow', slot: 'nameEffect', name: 'Rainbow flow', description: 'A rainbow that flows through your name.', cost: 3500 },
    { id: 'effect-fire', slot: 'nameEffect', name: 'On fire', description: 'Flickering flames in your name.', cost: 3500 },
    { id: 'effect-ocean', slot: 'nameEffect', name: 'Ocean wave', description: 'Rolling blue waves.', cost: 3500 },
    { id: 'effect-toxic', slot: 'nameEffect', name: 'Toxic', description: 'A radioactive green pulse.', cost: 3500 },
    { id: 'effect-candy', slot: 'nameEffect', name: 'Candy stripe', description: 'Sweet moving stripes.', cost: 4000 },
    { id: 'effect-galaxy', slot: 'nameEffect', name: 'Galaxy swirl', description: 'Swirling cosmic colors.', cost: 4500 },
    { id: 'effect-glitch', slot: 'nameEffect', name: 'Glitch', description: 'A broken-screen RGB glitch.', cost: 5000 },
    { id: 'effect-matrix', slot: 'nameEffect', name: 'Matrix', description: 'Hacker-green code flicker.', cost: 5000 },
    { id: 'effect-golden', slot: 'nameEffect', name: 'Golden legend', description: 'Shining gold with a gleam. The flex.', cost: 7500 },

    // Name fonts
    { id: 'font-mono', slot: 'nameFont', name: 'Code font', description: 'A typewriter-style monospace name.', cost: 500 },
    { id: 'font-serif', slot: 'nameFont', name: 'Classic serif', description: 'An elegant serif name.', cost: 500 },
    { id: 'font-rounded', slot: 'nameFont', name: 'Rounded', description: 'Soft, friendly rounded letters.', cost: 700 },
    { id: 'font-caps', slot: 'nameFont', name: 'Small caps', description: 'Stylish small capitals.', cost: 700 },
    { id: 'font-wide', slot: 'nameFont', name: 'Wide', description: 'Extra letter spacing.', cost: 700 },
    { id: 'font-italic', slot: 'nameFont', name: 'Italic', description: 'A slanted, fancy name.', cost: 700 },
    { id: 'font-heavy', slot: 'nameFont', name: 'Heavy', description: 'Extra bold and loud.', cost: 900 },
    { id: 'font-script', slot: 'nameFont', name: 'Handwritten', description: 'A cursive, handwritten name.', cost: 1200 },

    // Avatar rings
    { id: 'ring-ember', slot: 'ring', name: 'Ember ring', description: 'A glowing orange ring around your avatar.', cost: 800 },
    { id: 'ring-frost', slot: 'ring', name: 'Frost ring', description: 'An icy blue ring around your avatar.', cost: 800 },
    { id: 'ring-rose', slot: 'ring', name: 'Rose ring', description: 'A soft pink ring.', cost: 800 },
    { id: 'ring-emerald', slot: 'ring', name: 'Emerald ring', description: 'A rich green ring.', cost: 900 },
    { id: 'ring-gold', slot: 'ring', name: 'Gold ring', description: 'A polished gold ring.', cost: 1200 },
    { id: 'ring-neon', slot: 'ring', name: 'Neon ring', description: 'A slowly shifting neon ring.', cost: 1500 },
    { id: 'ring-pulse', slot: 'ring', name: 'Pulse ring', description: 'A ring that breathes in and out.', cost: 2000 },
    { id: 'ring-toxic', slot: 'ring', name: 'Toxic ring', description: 'A radioactive green glow.', cost: 2000 },
    { id: 'ring-rainbow', slot: 'ring', name: 'Rainbow ring', description: 'A spinning rainbow ring.', cost: 3000 },
    { id: 'ring-galaxy', slot: 'ring', name: 'Galaxy ring', description: 'A swirling cosmic ring.', cost: 3500 },
    { id: 'ring-fire', slot: 'ring', name: 'Fire ring', description: 'A ring of flickering flames.', cost: 4000 },

    // More name colors
    { id: 'name-amber', slot: 'nameColor', name: 'Amber name', description: 'A glowing amber username.', cost: 400 },
    { id: 'name-teal', slot: 'nameColor', name: 'Teal name', description: 'A deep sea teal.', cost: 400 },
    { id: 'name-bubblegum', slot: 'nameColor', name: 'Bubblegum name', description: 'A loud bubblegum pink.', cost: 400 },
    { id: 'name-plum', slot: 'nameColor', name: 'Plum name', description: 'A rich plum purple.', cost: 500 },
    { id: 'name-ice', slot: 'nameColor', name: 'Ice name', description: 'A pale, frozen blue.', cost: 500 },
    { id: 'name-peachy', slot: 'nameColor', name: 'Peach fizz', description: 'Peach into strawberry pink.', cost: 1200 },
    { id: 'name-dusk', slot: 'nameColor', name: 'Dusk gradient', description: 'Warm orange into twilight blue.', cost: 1400 },
    { id: 'name-tropical', slot: 'nameColor', name: 'Tropical', description: 'Mint, mango and watermelon.', cost: 1600 },
    { id: 'name-vaporwave', slot: 'nameColor', name: 'Vaporwave', description: 'Hot pink, cyan and violet.', cost: 1600 },
    { id: 'name-holo', slot: 'nameColor', name: 'Holographic', description: 'A shiny holographic foil.', cost: 2200 },

    // More name animations
    { id: 'effect-zoom', slot: 'nameEffect', name: 'Zoom', description: 'Your name pops toward the screen.', cost: 2000 },
    { id: 'effect-shadow', slot: 'nameEffect', name: 'Drift shadow', description: 'A shadow that circles your name.', cost: 1800 },
    { id: 'effect-chroma', slot: 'nameEffect', name: 'Chroma cycle', description: 'Your color slowly cycles every hue.', cost: 2800 },
    { id: 'effect-spin', slot: 'nameEffect', name: 'Flip', description: 'A quick flip every few seconds.', cost: 3000 },
    { id: 'effect-electric', slot: 'nameEffect', name: 'Electric', description: 'Crackling blue lightning glow.', cost: 3500 },
    { id: 'effect-holo', slot: 'nameEffect', name: 'Hologram', description: 'A moving holographic sheen.', cost: 4000 },

    // More name fonts
    { id: 'font-upper', slot: 'nameFont', name: 'All caps', description: 'YOUR NAME, BUT LOUDER.', cost: 600 },
    { id: 'font-thin', slot: 'nameFont', name: 'Thin', description: 'A light, airy name.', cost: 600 },
    { id: 'font-condensed', slot: 'nameFont', name: 'Condensed', description: 'Tall and tight letters.', cost: 800 },
    { id: 'font-outline', slot: 'nameFont', name: 'Outline', description: 'Hollow letters with a crisp edge.', cost: 1500 },

    // More avatar rings
    { id: 'ring-heart', slot: 'ring', name: 'Heart ring', description: 'A pink ring with a heartbeat.', cost: 1500 },
    { id: 'ring-obsidian', slot: 'ring', name: 'Obsidian ring', description: 'A dark ring with a violet glow.', cost: 1800 },
    { id: 'ring-sunset', slot: 'ring', name: 'Sunset ring', description: 'A slowly turning sunset.', cost: 2500 },
    { id: 'ring-ocean', slot: 'ring', name: 'Ocean ring', description: 'A slowly turning tide.', cost: 2500 },
    { id: 'ring-electric', slot: 'ring', name: 'Electric ring', description: 'A fast-spinning spark.', cost: 3500 },

    // Name badges: a little emoji after your name
    { id: 'badge-star', slot: 'nameBadge', name: 'Star badge', description: 'A ⭐ after your name.', cost: 500 },
    { id: 'badge-music', slot: 'nameBadge', name: 'Music badge', description: 'A 🎵 after your name.', cost: 500 },
    { id: 'badge-heart', slot: 'nameBadge', name: 'Heart badge', description: 'A 💖 after your name.', cost: 600 },
    { id: 'badge-game', slot: 'nameBadge', name: 'Gamer badge', description: 'A 🎮 after your name.', cost: 600 },
    { id: 'badge-lightning', slot: 'nameBadge', name: 'Lightning badge', description: 'A ⚡ after your name.', cost: 700 },
    { id: 'badge-ghost', slot: 'nameBadge', name: 'Ghost badge', description: 'A 👻 after your name.', cost: 700 },
    { id: 'badge-fire', slot: 'nameBadge', name: 'Fire badge', description: 'A 🔥 after your name.', cost: 800 },
    { id: 'badge-skull', slot: 'nameBadge', name: 'Skull badge', description: 'A 💀 after your name.', cost: 800 },
    { id: 'badge-alien', slot: 'nameBadge', name: 'Alien badge', description: 'A 👽 after your name.', cost: 900 },
    { id: 'badge-gem', slot: 'nameBadge', name: 'Gem badge', description: 'A 💎 after your name.', cost: 2000 },
    { id: 'badge-crown', slot: 'nameBadge', name: 'Crown badge', description: 'A 👑 after your name.', cost: 2500 },
    { id: 'badge-dragon', slot: 'nameBadge', name: 'Dragon badge', description: 'A 🐉 after your name.', cost: 3000 },

    // Holiday items: only sold from December 1 to January 6. Keep them forever once bought.
    { id: 'name-gingerbread', slot: 'nameColor', season: 'holiday', name: 'Gingerbread name', description: 'Warm, freshly baked brown.', cost: 500 },
    { id: 'name-candycane', slot: 'nameColor', season: 'holiday', name: 'Candy cane name', description: 'Red and white stripes.', cost: 900 },
    { id: 'name-mistletoe', slot: 'nameColor', season: 'holiday', name: 'Mistletoe name', description: 'Holly green into berry red.', cost: 900 },
    { id: 'name-frosty', slot: 'nameColor', season: 'holiday', name: 'Frosty name', description: 'Snow white into ice blue.', cost: 900 },
    { id: 'effect-frostbite', slot: 'nameEffect', season: 'holiday', name: 'Frostbite', description: 'An icy shimmer and chill glow.', cost: 2500 },
    { id: 'effect-twinkle', slot: 'nameEffect', season: 'holiday', name: 'Fairy lights', description: 'Your name glows red, green and gold like tree lights.', cost: 3000 },
    { id: 'effect-snowfall', slot: 'nameEffect', season: 'holiday', name: 'Snowfall', description: 'Little snowflakes drift past your name.', cost: 3000 },
    { id: 'effect-candystripe', slot: 'nameEffect', season: 'holiday', name: 'Peppermint', description: 'Moving red and white candy stripes.', cost: 3500 },
    { id: 'ring-holly', slot: 'ring', season: 'holiday', name: 'Holly ring', description: 'A green ring with red berries.', cost: 1200 },
    { id: 'ring-snow', slot: 'ring', season: 'holiday', name: 'Snow ring', description: 'A soft, frosty white glow.', cost: 1500 },
    { id: 'ring-candycane', slot: 'ring', season: 'holiday', name: 'Candy cane ring', description: 'A spinning red and white stripe.', cost: 2000 },
    { id: 'ring-lights', slot: 'ring', season: 'holiday', name: 'Tree lights ring', description: 'Blinking Christmas lights.', cost: 2500 },
    { id: 'badge-snowflake', slot: 'nameBadge', season: 'holiday', name: 'Snowflake badge', description: 'A ❄️ after your name.', cost: 400 },
    { id: 'badge-tree', slot: 'nameBadge', season: 'holiday', name: 'Tree badge', description: 'A 🎄 after your name.', cost: 500 },
    { id: 'badge-snowman', slot: 'nameBadge', season: 'holiday', name: 'Snowman badge', description: 'A ⛄ after your name.', cost: 500 },
    { id: 'badge-gift', slot: 'nameBadge', season: 'holiday', name: 'Present badge', description: 'A 🎁 after your name.', cost: 600 },
    { id: 'badge-santa', slot: 'nameBadge', season: 'holiday', name: 'Santa badge', description: 'A 🎅 after your name.', cost: 800 },
    { id: 'badge-reindeer', slot: 'nameBadge', season: 'holiday', name: 'Reindeer badge', description: 'A 🦌 after your name.', cost: 800 },
    // Black market only: never in the normal shop or mystery boxes.
    { id: 'badge-mask', slot: 'nameBadge', exclusive: true, market: true, name: 'Mask badge', description: 'A 🎭 after your name.', cost: 1200 },
    { id: 'badge-dagger', slot: 'nameBadge', exclusive: true, market: true, name: 'Dagger badge', description: 'A 🗡️ after your name.', cost: 1400 },
    { id: 'badge-moneybag', slot: 'nameBadge', exclusive: true, market: true, name: 'Loot badge', description: 'A 💰 after your name.', cost: 1600 },
    { id: 'badge-skull', slot: 'nameBadge', exclusive: true, market: true, name: 'Skull badge', description: 'A ☠️ after your name.', cost: 1800 },
    { id: 'name-contraband', slot: 'nameColor', exclusive: true, market: true, name: 'Contraband name', description: 'Toxic green fading into black.', cost: 2200 },
    { id: 'name-counterfeit', slot: 'nameColor', exclusive: true, market: true, name: 'Counterfeit name', description: 'Fake gold with a crooked shine.', cost: 2600 },
    { id: 'effect-static', slot: 'nameEffect', exclusive: true, market: true, name: 'Static', description: 'Your name glitches like a bad signal.', cost: 5000 },
    // Earned, never sold: open every door of the advent calendar.
    // From the comeback crate (orbit-comeback.js).
    { id: 'badge-survivor', slot: 'nameBadge', exclusive: true, name: 'Survivor badge', description: 'A 🔌 for being here before the outage.', cost: 0 },
    { id: 'badge-advent', slot: 'nameBadge', exclusive: true, name: 'Advent star', description: 'A 🌟 for opening all 25 advent doors.', cost: 0 },

    // Avatar decorations (animated art around your picture). The rest stay free in the profile editor.
    ...[
        [8, 'Spider web', 'A creepy web with a red spider.', 2000],
        [1, 'Vampire fangs', 'Sharp fangs around your picture.', 2500],
        [3, 'Ember claws', 'Smouldering claws with drifting sparks.', 2500],
        [5, 'Fire & ice', 'Blue frost on one side, flames on the other.', 3000],
        [6, 'Monster jaws', 'Your picture, about to be eaten.', 3000],
        [17, 'Twin katanas', 'Crossed blades with cherry blossoms.', 3000],
        [15, 'Ghost flames', 'Ghostly skulls in cyan fire.', 3500],
        [30, 'Spirit skull', 'A swirling blue spirit.', 3500],
        [40, 'Sakura storm', 'A dark swirl of falling petals.', 3500],
        [9, 'Day of the dead', 'Marigolds, candles and a sugar skull.', 4000],
        [19, 'Hellfire skulls', 'Skulls wreathed in red flames.', 4000],
        [26, 'Shark bite', 'A great white mid-chomp.', 4500],
        [39, 'Grinning skull', 'A huge spooky grin above your picture.', 4500],
        [33, 'Golden orbit', 'Spinning golden rings.', 5000],
        [37, 'Fallen wings', 'Dark angel wings.', 5000],
        [41, 'Cosmic wave', 'A swirling galaxy bubble. The flex.', 6000]
    ].map(([number, name, description, cost]) => ({
        id: `deco-${number}`, slot: 'decoration', decoration: `discord-decoration-${number}`, name, description, cost
    }))
];
const SHOP_DECORATIONS = new Map(SHOP_ITEMS.filter(item => item.slot === 'decoration').map(item => [item.decoration, item]));

// Shop decorations can only be worn once bought (developers get everything).
function decorationLocked(account, decoration) {
    const item = SHOP_DECORATIONS.get(decoration);
    return Boolean(item) && !hasUnlimitedXp(account) && !(account.owned || []).includes(item.id);
}

// Keeps the shop's "equipped" mark in step with the decoration picked in the profile editor.
function equippedForDecoration(account, decoration) {
    const equipped = { ...(account.equipped || {}) };
    const item = SHOP_DECORATIONS.get(decoration);
    if (item && ((account.owned || []).includes(item.id) || hasUnlimitedXp(account))) equipped.decoration = item.id;
    else delete equipped.decoration;
    return equipped;
}
// The built-in staff-only channel.
const STAFF_CHANNEL_ID = 'staff';
// A second staff channel only Admins and up can see.
const STAFF_PRIVATE_CHANNEL_ID = 'staff-private';
const STAFF_PRIVATE_ROLES = new Set(['developer', 'owner', 'coowner', 'manager', 'admin']);
const SHOP_SLOTS = new Set(SHOP_ITEMS.map(item => item.slot));

const ACHIEVEMENTS = [
    { id: 'first-words', name: 'First words', description: 'Send your first message.', icon: 'chat', test: a => a.messageCount >= 1 },
    { id: 'chatterbox', name: 'Chatterbox', description: 'Send 100 messages.', icon: 'chat', test: a => a.messageCount >= 100 },
    { id: 'regular', name: 'Regular', description: 'Send 1,000 messages.', icon: 'chat', test: a => a.messageCount >= 1000 },
    { id: 'on-a-roll', name: 'On a roll', description: 'Reach a 7-day streak.', icon: 'zap', test: a => (a.streak?.best || 0) >= 7 },
    { id: 'devoted', name: 'Devoted', description: 'Reach a 30-day streak.', icon: 'zap', test: a => (a.streak?.best || 0) >= 30 },
    { id: 'rising-star', name: 'Rising star', description: 'Reach level 5.', icon: 'star', test: a => features.levelForXp(a.xp || 0) >= 5 },
    { id: 'veteran', name: 'Veteran', description: 'Reach level 15.', icon: 'star', test: a => features.levelForXp(a.xp || 0) >= 15 },
    { id: 'quiz-whiz', name: 'Quiz whiz', description: 'Win a trivia round.', icon: 'trophy', test: a => (a.triviaWins || 0) >= 1 },
    { id: 'trivia-master', name: 'Trivia master', description: 'Win 10 trivia rounds.', icon: 'trophy', test: a => (a.triviaWins || 0) >= 10 },
    { id: 'recruiter', name: 'Recruiter', description: 'Invite a friend who joins the conversation.', icon: 'user-plus', test: a => (a.invitesCount || 0) >= 1 },
    { id: 'ambassador', name: 'Ambassador', description: 'Invite 5 friends who join the conversation.', icon: 'user-plus', test: a => (a.invitesCount || 0) >= 5 },
    { id: 'appreciated', name: 'Appreciated', description: 'Receive 10 kudos.', icon: 'heart', test: a => (a.kudos?.count || 0) >= 10 },
    { id: 'on-air', name: 'On air', description: 'Send a voice message.', icon: 'mic', test: a => (a.voiceMessages || 0) >= 1 },
    { id: 'daily-habit', name: 'Daily habit', description: 'Claim the daily reward 7 times.', icon: 'clock', test: a => (a.daily?.count || 0) >= 7 },
    { id: 'collector', name: 'Collector', description: 'Buy something from the shop.', icon: 'gift', test: a => (a.owned?.length || 0) >= 1 }
];

const PUSH_HOST_PATTERNS = [
    /^fcm\.googleapis\.com$/,
    /^android\.googleapis\.com$/,
    /^updates\.push\.services\.mozilla\.com$/,
    /^[a-z0-9-]+\.push\.services\.mozilla\.com$/,
    /^[a-z0-9-]+\.notify\.windows\.com$/,
    /^web\.push\.apple\.com$/,
    /^[a-z0-9-]+\.push\.apple\.com$/
];

// ---- Small helpers ------------------------------------------------------------

function httpError(status, message, extra = {}) {
    return Object.assign(new Error(message), { statusCode: status, ...extra });
}

function plainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cleanText(value, max) {
    return features.cleanDisplayText(typeof value === 'string' ? value : '', max);
}

function slugify(value) {
    return String(value || '').normalize('NFKD').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
}

function validHexColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

function hashToken(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function publicSessionId(sessionId) {
    return hashToken(`session:${sessionId}`).slice(0, 20);
}

// Decodes a data: URL into bytes after checking the file signature.
function decodeImage(value, maxBytes, { allowGif = true } = {}) {
    if (typeof value !== 'string') return null;
    const match = value.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) return null;
    const type = match[1];
    if (type === 'gif' && !allowGif) return null;
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString('base64') !== match[2]) return null;
    const ok = type === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : type === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            : type === 'gif' ? ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
                : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    return ok ? { type: `image/${type}`, bytes } : null;
}

// ---- Extras & account defaults -------------------------------------------------

function normalizeExtras(extras, raw = null) {
    const source = plainObject(raw) ? raw : extras;
    const plus = plainObject(source?.plus) ? source.plus : {};
    extras.plus = {
        roles: Array.isArray(plus.roles)
            ? plus.roles.filter(role => plainObject(role) && typeof role.id === 'string' && typeof role.name === 'string')
            : structuredClone(DEFAULT_ROLES),
        customRoles: Array.isArray(plus.customRoles)
            ? plus.customRoles.filter(role => plainObject(role) && typeof role.id === 'string' && typeof role.name === 'string')
            : [],
        automod: { ...DEFAULT_AUTOMOD, ...(plainObject(plus.automod) ? plus.automod : {}) },
        forumTags: Array.isArray(plus.forumTags) && plus.forumTags.every(tag => typeof tag === 'string')
            ? plus.forumTags : [...DEFAULT_FORUM_TAGS],
        vapid: plainObject(plus.vapid) && typeof plus.vapid.publicKey === 'string' && typeof plus.vapid.privateKey === 'string'
            ? plus.vapid : null,
        // Events, giveaways, quests and update logs (orbit-fun.js keeps it tidy).
        fun: plainObject(plus.fun) ? plus.fun : {},
        // Court cases (orbit-court.js).
        court: plainObject(plus.court) ? plus.court : {},
        // Clubs (orbit-clubs.js) and holiday events (orbit-holiday.js).
        clubs: plainObject(plus.clubs) ? plus.clubs : {},
        holiday: plainObject(plus.holiday) ? plus.holiday : {},
        // Bounties (orbit-arena.js) and the heist Vault (orbit-heist.js).
        bounties: plainObject(plus.bounties) ? plus.bounties : {},
        heist: plainObject(plus.heist) ? plus.heist : {}
    };
    // Every other section (IP bans, the alt-detection secret, Night City, highlights, replays,
    // tournaments and the rest) comes back exactly as it was saved. Each module checks the shape
    // of its own section when it reads it. Without this, a restart quietly wiped them all.
    for (const [key, value] of Object.entries(plus)) {
        if (Object.hasOwn(extras.plus, key) || value === undefined || value === null) continue;
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key) || key === 'constructor' || key === 'prototype') continue;
        extras.plus[key] = value;
    }
    if (!Array.isArray(extras.plus.automod.blockedWords)) extras.plus.automod.blockedWords = [];
    const audit = plainObject(source?.audit) ? source.audit : {};
    extras.audit = {
        items: Array.isArray(audit.items) ? audit.items.filter(item => plainObject(item) && Number.isSafeInteger(item.id)) : [],
        nextId: 1
    };
    extras.audit.nextId = Math.max(Number(audit.nextId) || 1, ...extras.audit.items.map(item => item.id + 1), 1);
    const emoji = plainObject(source?.emoji) ? source.emoji : {};
    extras.emoji = {
        emoji: Array.isArray(emoji.emoji) ? emoji.emoji.filter(item => plainObject(item) && typeof item.name === 'string' && typeof item.image === 'string') : [],
        stickers: Array.isArray(emoji.stickers) ? emoji.stickers.filter(item => plainObject(item) && Number.isSafeInteger(item.id) && typeof item.image === 'string') : [],
        nextStickerId: 1
    };
    extras.emoji.nextStickerId = Math.max(Number(emoji.nextStickerId) || 1, ...extras.emoji.stickers.map(item => item.id + 1), 1);
    return extras;
}

function ensureAccount(account) {
    if (typeof account.inviteCode !== 'string') account.inviteCode = null;
    if (typeof account.invitedBy !== 'string') account.invitedBy = null;
    if (typeof account.inviteCredited !== 'boolean') account.inviteCredited = false;
    if (!Number.isSafeInteger(account.invitesCount) || account.invitesCount < 0) account.invitesCount = 0;
    if (!Array.isArray(account.interestRoles)) account.interestRoles = [];
    if (!Array.isArray(account.customRoles)) account.customRoles = [];
    if (!Array.isArray(account.hiddenCustomRoles)) account.hiddenCustomRoles = [];
    if (!Array.isArray(account.xpGifts)) account.xpGifts = [];
    // Gifts from before claiming existed were already added to their XP.
    for (const gift of account.xpGifts) {
        if (plainObject(gift) && typeof gift.id !== 'string') {
            gift.id = crypto.randomBytes(6).toString('hex');
            gift.credited = true;
        }
    }
    if (!Array.isArray(account.kudosInbox)) account.kudosInbox = [];
    if (!Array.isArray(account.warningInbox)) account.warningInbox = [];
    if (!plainObject(account.achievements)) account.achievements = {};
    // Below zero is fine: loans and gambling wins are spendable on top of earned XP.
    if (!Number.isFinite(account.spentXp)) account.spentXp = 0;
    features.settleBalance(account);
    if (!Array.isArray(account.owned)) account.owned = [];
    if (!plainObject(account.equipped)) account.equipped = {};
    if (!plainObject(account.daily)) account.daily = { lastDay: null, count: 0, streak: 0 };
    if (!Number.isSafeInteger(account.triviaWins)) account.triviaWins = 0;
    if (!Number.isSafeInteger(account.voiceMessages)) account.voiceMessages = 0;
    if (account.totp !== null && !plainObject(account.totp)) account.totp = null;
    if (!Array.isArray(account.pushSubscriptions)) account.pushSubscriptions = [];
    return account;
}

// Fields every viewer of a profile may see.
function profileFields(account, extras) {
    ensureAccount(account);
    const roleIds = new Set((extras?.plus?.roles || []).map(role => role.id));
    return {
        equipped: { ...account.equipped },
        interestRoles: account.interestRoles.filter(id => roleIds.has(id)),
        customRoles: memberCustomRoles(account, extras),
        achievements: ACHIEVEMENTS.filter(item => account.achievements[item.id])
            .map(item => ({ id: item.id, name: item.name, description: item.description, icon: item.icon, unlockedAt: account.achievements[item.id] })),
        invitesCount: account.invitesCount
    };
}

function directoryFields(account, extras) {
    const { equipped, interestRoles, customRoles } = profileFields(account, extras);
    return { equipped, interestRoles, customRoles };
}

// ---- Custom roles (made and handed out by the owner, with an optional icon) ---------

// The roles a member has, in the order they chose (hidden ones included).
function allMemberCustomRoles(account, extras) {
    const ids = new Set((extras?.plus?.customRoles || []).map(role => role.id));
    return (account.customRoles || []).filter(id => ids.has(id));
}

// What others see: the member's own order, minus the roles they hid.
function memberCustomRoles(account, extras) {
    const hidden = new Set(account.hiddenCustomRoles || []);
    return allMemberCustomRoles(account, extras).filter(id => !hidden.has(id));
}

// PUT /api/me/custom-roles { order: [ids], hidden: [ids] }: members rearrange or hide
// the custom roles they were given (they can't add or remove any).
async function myCustomRolesRoute(ctx) {
    const { account, state, deps, response } = ctx;
    if (!method(ctx, 'PUT') || ctx.pathname !== '/api/me/custom-roles') return false;
    ensureAccount(account);
    const body = await deps.readJson(ctx.request);
    const mine = allMemberCustomRoles(account, state.extras);
    const order = Array.isArray(body.order) ? body.order : null;
    const hidden = Array.isArray(body.hidden) ? body.hidden : null;
    if (!order || order.length !== mine.length || new Set(order).size !== order.length
        || order.some(id => !mine.includes(id))) {
        throw httpError(400, 'Send your roles in the order you want them shown.');
    }
    if (!hidden || hidden.some(id => !mine.includes(id))) throw httpError(400, 'You can only hide roles you have.');
    // Roles that no longer exist stay at the end so nothing is lost if they come back.
    const stale = account.customRoles.filter(id => !mine.includes(id));
    await saveAccount(ctx, account, { customRoles: [...order, ...stale], hiddenCustomRoles: [...new Set(hidden)] });
    deps.sendJson(response, 200, { order, hidden: account.hiddenCustomRoles });
    return true;
}

function roleIconUrl(role) {
    return role.icon ? `/role-icons/${role.id}?v=${crypto.createHash('sha1').update(role.icon).digest('hex').slice(0, 10)}` : null;
}

function customRoleList(state) {
    return state.extras.plus.customRoles.map(role => ({ id: role.id, name: role.name, color: role.color, icon: roleIconUrl(role) }));
}

// ---- Achievements, XP shop & daily reward -----------------------------------------

function evaluateAchievements(account, now = Date.now()) {
    ensureAccount(account);
    const unlocked = [];
    for (const item of ACHIEVEMENTS) {
        if (account.achievements[item.id]) continue;
        let passed = false;
        try {
            passed = item.test(account);
        } catch {
            passed = false;
        }
        if (passed) {
            account.achievements[item.id] = new Date(now).toISOString();
            unlocked.push({ id: item.id, name: item.name, description: item.description, icon: item.icon });
        }
    }
    return unlocked;
}

// Developers have unlimited XP to spend (shown as ∞) and never pay for items.
const UNLIMITED_BALANCE = 999999999;

function hasUnlimitedXp(account) {
    return account?.role === 'developer';
}

function spendableXp(account) {
    if (hasUnlimitedXp(account)) return UNLIMITED_BALANCE;
    return Math.max(0, Math.floor((Number(account.xp) || 0) - (Number(account.spentXp) || 0)));
}

// Holiday items are sold from December 1 to January 6 (UTC). January 2027 got an extra week, because
// the site was down for the last part of the holidays.
const lastHoliday = year => (year === 2027 ? 13 : 6);
function inHolidaySeason(now = Date.now()) {
    const date = new Date(now);
    const month = date.getUTCMonth();
    return month === 11 || (month === 0 && date.getUTCDate() <= lastHoliday(date.getUTCFullYear()));
}

function itemOnSale(item, now = Date.now()) {
    return item.season !== 'holiday' || inHolidaySeason(now);
}

function shopState(account, now = Date.now()) {
    ensureAccount(account);
    return {
        balance: spendableXp(account),
        unlimited: hasUnlimitedXp(account),
        holiday: inHolidaySeason(now),
        items: SHOP_ITEMS
            .filter(item => (!item.exclusive && itemOnSale(item, now)) || account.owned.includes(item.id))
            .map(item => ({ ...item, owned: account.owned.includes(item.id), onSale: itemOnSale(item, now) })),
        equipped: { ...account.equipped }
    };
}

function buyItem(account, itemId) {
    ensureAccount(account);
    const item = SHOP_ITEMS.find(entry => entry.id === itemId);
    if (!item) throw httpError(404, 'That item isn’t in the shop.');
    if (account.owned.includes(item.id)) throw httpError(409, 'You already own that.');
    if (item.exclusive) throw httpError(400, 'That one can’t be bought. It has to be earned.');
    if (!itemOnSale(item)) throw httpError(400, `That holiday item is only sold from December 1 to January ${lastHoliday(new Date().getUTCFullYear())}.`);
    if (spendableXp(account) < item.cost) throw httpError(400, `You need ${item.cost - spendableXp(account)} more XP for that.`);
    if (!hasUnlimitedXp(account)) account.spentXp = (Number(account.spentXp) || 0) + item.cost;
    account.owned = [...account.owned, item.id];
    account.equipped = { ...account.equipped, [item.slot]: item.id };
    if (item.decoration) account.decoration = item.decoration;
    return item;
}

function equipItem(account, slot, itemId) {
    ensureAccount(account);
    if (!SHOP_SLOTS.has(slot)) throw httpError(400, 'Choose a valid slot.');
    if (itemId === null) {
        const equipped = { ...account.equipped };
        if (slot === 'decoration' && SHOP_DECORATIONS.get(account.decoration)?.id === equipped.decoration) account.decoration = 'none';
        delete equipped[slot];
        account.equipped = equipped;
        return;
    }
    const item = SHOP_ITEMS.find(entry => entry.id === itemId && entry.slot === slot);
    if (!item || !account.owned.includes(item.id)) throw httpError(400, 'You don’t own that item.');
    account.equipped = { ...account.equipped, [slot]: item.id };
    if (item.decoration) account.decoration = item.decoration;
}

function dailyStatus(account, now = Date.now()) {
    ensureAccount(account);
    const today = features.dayKey(now, account.timezone || 'UTC');
    const yesterday = features.previousDayKey(today);
    const claimed = account.daily.lastDay === today;
    const continuing = claimed || account.daily.lastDay === yesterday || features.streakHeld(account.daily.lastDay, today);
    const streak = continuing ? account.daily.streak || 0 : 0;
    const nextStreak = claimed ? streak : streak + 1;
    return {
        available: !claimed,
        streak,
        count: account.daily.count || 0,
        nextReward: 25 + 5 * Math.min(Math.max(nextStreak - 1, 0), 5)
    };
}

function claimDaily(account, now = Date.now()) {
    const status = dailyStatus(account, now);
    if (!status.available) throw httpError(409, 'You already claimed today’s reward. Come back tomorrow.');
    const reward = status.nextReward;
    const result = features.addXp(account, reward, now);
    account.daily = {
        lastDay: features.dayKey(now, account.timezone || 'UTC'),
        count: (account.daily.count || 0) + 1,
        streak: status.streak + 1
    };
    return { reward, streak: account.daily.streak, levelUp: result.levelUp };
}

// ---- Interest roles & mentions -----------------------------------------------------

function mentionedRoleIds(extras, content) {
    const names = mentionNames(content);
    return (extras.plus.roles || []).filter(role => role.mentionable !== false && names.has(role.id)).map(role => role.id);
}

// Unread checks ask this about the same messages over and over, so recent answers are remembered.
const mentionCache = new Map();
function mentionNames(content) {
    const text = String(content || '');
    const known = mentionCache.get(text);
    if (known) return known;
    const names = new Set();
    if (text.includes('@')) {
        const pattern = /(^|[^A-Za-z0-9_.-])@([A-Za-z0-9_.-]+)/g;
        let match;
        while ((match = pattern.exec(text)) !== null) names.add(match[2].toLowerCase());
    }
    if (mentionCache.size >= 4000) mentionCache.clear();
    mentionCache.set(text, names);
    return names;
}

function mentionsAccount(extras, content, account) {
    const names = mentionNames(content);
    if (names.has(account.username.toLowerCase())) return true;
    const roles = new Set(account.interestRoles || []);
    return (extras.plus.roles || []).some(role => role.mentionable !== false && roles.has(role.id) && names.has(role.id));
}

// ---- TOTP (RFC 6238) ------------------------------------------------------------------

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(text) {
    const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of clean) {
        const index = BASE32.indexOf(char);
        if (index < 0) throw new Error('Invalid base32 secret.');
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function hotp(secret, counter) {
    const key = base32Decode(secret);
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac('sha1', key).update(message).digest();
    const offset = digest[digest.length - 1] & 15;
    const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
    return String(code).padStart(6, '0');
}

function totpCode(secret, now = Date.now()) {
    return hotp(secret, Math.floor(now / TOTP_PERIOD_MS));
}

// Returns the matched time step, or null. Steps at or before lastStep are
// rejected so a code can't be replayed.
function verifyTotp(secret, code, now = Date.now(), lastStep = -1) {
    const clean = String(code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(clean)) return null;
    const current = Math.floor(now / TOTP_PERIOD_MS);
    for (const step of [current - 1, current, current + 1]) {
        if (step <= lastStep) continue;
        const expected = hotp(secret, step);
        if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return step;
    }
    return null;
}

function generateRecoveryCodes() {
    return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
        const raw = crypto.randomBytes(5).toString('hex');
        return `${raw.slice(0, 5)}-${raw.slice(5)}`;
    });
}

// Accepts a current TOTP code or an unused recovery code.
function checkSecondFactor(account, code, now = Date.now()) {
    const totp = account.totp;
    if (!totp?.enabled) return { ok: false };
    const step = verifyTotp(totp.secret, code, now, Number.isSafeInteger(totp.lastStep) ? totp.lastStep : -1);
    if (step !== null) return { ok: true, changes: { totp: { ...totp, lastStep: step } } };
    const normalized = String(code || '').trim().toLowerCase();
    if (/^[a-f0-9]{5}-[a-f0-9]{5}$/.test(normalized)) {
        const hash = hashToken(`recovery:${normalized}`);
        if ((totp.recoveryHashes || []).includes(hash)) {
            return {
                ok: true,
                recovery: true,
                changes: { totp: { ...totp, recoveryHashes: totp.recoveryHashes.filter(item => item !== hash) } }
            };
        }
    }
    return { ok: false };
}

// ---- Auto-moderation -----------------------------------------------------------------

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsBlockedWord(content, words) {
    const text = String(content || '').normalize('NFKC').toLowerCase();
    return words.find(word => {
        const clean = String(word).normalize('NFKC').toLowerCase().trim();
        if (!clean) return false;
        return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(clean)}($|[^\\p{L}\\p{N}])`, 'u').test(text);
    }) || null;
}

const LINK_PATTERN = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]/i;

// Returns null when the message is fine, otherwise { status, error, mute }.
function automodCheck(state, account, content, now = Date.now()) {
    const settings = state.extras.plus.automod;
    if (!settings.enabled || STAFF_ROLES.has(account.role)) return null;
    const blocked = containsBlockedWord(content, settings.blockedWords);
    if (blocked) return { status: 400, error: 'That message includes a word that isn’t allowed here.', rule: 'blocked-word' };
    const createdAt = Date.parse(account.createdAt || '');
    if (settings.blockNewAccountLinks && Number.isFinite(createdAt)
        && now - createdAt < settings.newAccountHours * 3600000 && LINK_PATTERN.test(String(content || ''))) {
        return { status: 403, error: `New accounts can share links after ${settings.newAccountHours} hours.`, rule: 'new-account-link' };
    }
    const key = account.username.toLowerCase();
    const windowMs = settings.spamWindowSeconds * 1000;
    const recent = (state.spamTracker.get(key) || []).filter(time => now - time < windowMs);
    recent.push(now);
    state.spamTracker.set(key, recent);
    if (recent.length > settings.spamMessages) {
        state.spamTracker.delete(key);
        return {
            status: 429,
            error: `You’re sending messages too fast, so you’ve been muted for ${settings.spamMuteMinutes} minutes.`,
            rule: 'spam',
            mute: settings.spamMuteMinutes
        };
    }
    return null;
}

function validateAutomodSettings(body, current) {
    const next = { ...current };
    if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw httpError(400, 'Auto-moderation needs an on/off value.');
        next.enabled = body.enabled;
    }
    if (body.blockNewAccountLinks !== undefined) {
        if (typeof body.blockNewAccountLinks !== 'boolean') throw httpError(400, 'Link limits need an on/off value.');
        next.blockNewAccountLinks = body.blockNewAccountLinks;
    }
    const ranges = {
        newAccountHours: [1, 720], spamMessages: [3, 30], spamWindowSeconds: [3, 60], spamMuteMinutes: [1, 1440]
    };
    for (const [key, [min, max]] of Object.entries(ranges)) {
        if (body[key] === undefined) continue;
        if (!Number.isInteger(body[key]) || body[key] < min || body[key] > max) {
            throw httpError(400, `${key} must be a whole number from ${min} to ${max}.`);
        }
        next[key] = body[key];
    }
    if (body.blockedWords !== undefined) {
        if (!Array.isArray(body.blockedWords)) throw httpError(400, 'Blocked words must be a list.');
        const words = [...new Set(body.blockedWords.map(word => typeof word === 'string' ? word.trim().toLowerCase() : '').filter(Boolean))];
        if (words.length > MAX_BLOCKED_WORDS || words.some(word => word.length > 40)) {
            throw httpError(400, `Add up to ${MAX_BLOCKED_WORDS} blocked words of up to 40 characters each.`);
        }
        next.blockedWords = words;
    }
    return next;
}

// ---- Audit log -----------------------------------------------------------------------

function recordAudit(state, { actor, action, target = null, details = '' }, now = Date.now()) {
    const audit = state.extras.audit;
    const entry = {
        id: audit.nextId++,
        at: new Date(now).toISOString(),
        actor: String(actor || 'System'),
        action: String(action),
        target: target ? String(target) : null,
        details: String(details || '').slice(0, 300)
    };
    audit.items.push(entry);
    if (audit.items.length > MAX_AUDIT_ITEMS) audit.items.splice(0, audit.items.length - MAX_AUDIT_ITEMS);
    state.extrasDirty = true;
    if (state.plusDeps?.saveExtras) {
        state.plusDeps.saveExtras(state).catch(error => console.error(`Could not save audit log: ${error.message}`));
    }
    return entry;
}

// ---- Link previews (SSRF-safe) ---------------------------------------------------------

function parseIPv4(address) {
    const parts = address.split('.');
    if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    return parts.map(Number);
}

function privateIPv4([a, b, c]) {
    return a === 0 || a === 10 || a === 127 || a >= 224
        || (a === 100 && b >= 64 && b <= 127)
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 0 && (c === 0 || c === 2))
        || (a === 192 && b === 168)
        || (a === 198 && (b === 18 || b === 19))
        || (a === 198 && b === 51 && c === 100)
        || (a === 203 && b === 0 && c === 113);
}

function isPrivateAddress(address) {
    const text = String(address || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    const v4 = parseIPv4(text);
    if (v4) return privateIPv4(v4);
    if (!net.isIPv6(text)) return true;
    const embedded = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (embedded) {
        // Only plain IPv4-mapped addresses are allowed through, and only when public.
        const parts = parseIPv4(embedded[1]);
        return !parts || !/^::ffff:\d/.test(text) || privateIPv4(parts);
    }
    // Expand to eight groups so prefixes can be compared reliably.
    const [head, tail = ''] = text.split('::');
    const headGroups = head ? head.split(':') : [];
    const tailGroups = tail ? tail.split(':') : [];
    const groups = text.includes('::')
        ? [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups]
        : headGroups;
    const values = groups.map(group => parseInt(group || '0', 16));
    if (values.length !== 8 || values.some(value => !Number.isFinite(value))) return true;
    const first = values[0];
    if (values.every(value => value === 0)) return true;
    if (values.slice(0, 7).every(value => value === 0) && values[7] === 1) return true;
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xff00) === 0xff00) return true;
    if (first === 0x2001 && values[1] === 0x0db8) return true;
    if (first === 0x0064 && values[1] === 0xff9b) return true;
    if (values.slice(0, 5).every(value => value === 0) && values[5] === 0xffff) {
        return privateIPv4([values[6] >> 8, values[6] & 255, values[7] >> 8]);
    }
    return false;
}

async function resolvePublicAddress(hostname, lookup = dns.promises.lookup) {
    if (net.isIP(hostname)) {
        if (isPrivateAddress(hostname)) throw new Error('Blocked address.');
        return { address: hostname, family: net.isIP(hostname) };
    }
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(hostname)) throw new Error('Blocked host.');
    const results = await lookup(hostname, { all: true, verbatim: true });
    if (!results.length || results.some(result => isPrivateAddress(result.address))) throw new Error('Blocked address.');
    return results[0];
}

function decodeEntities(text) {
    return String(text || '')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(Number(dec)))
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function safeCodePoint(value) {
    try {
        return value > 0 && value < 0x110000 ? String.fromCodePoint(value) : '';
    } catch {
        return '';
    }
}

function parsePreview(html, pageUrl) {
    const head = String(html).slice(0, PREVIEW_MAX_BYTES);
    const meta = {};
    for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
        const attribute = name => {
            const found = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
            return found ? found[2] ?? found[3] ?? found[4] : null;
        };
        const key = (attribute('property') || attribute('name') || '').toLowerCase();
        const content = attribute('content');
        if (key && content !== null && !(key in meta)) meta[key] = decodeEntities(content).trim();
    }
    const titleTag = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const title = meta['og:title'] || meta['twitter:title'] || (titleTag ? decodeEntities(titleTag[1]).trim() : '');
    const description = meta['og:description'] || meta['twitter:description'] || meta.description || '';
    let image = meta['og:image'] || meta['twitter:image'] || meta['twitter:image:src'] || '';
    try {
        image = image ? new URL(image, pageUrl).toString() : '';
    } catch {
        image = '';
    }
    if (!/^https:\/\//i.test(image) || image.length > 1000) image = '';
    const site = meta['og:site_name'] || new URL(pageUrl).hostname.replace(/^www\./, '');
    const clip = (text, max) => text.replace(/\s+/g, ' ').trim().slice(0, max);
    if (!title && !description) return null;
    return {
        url: pageUrl,
        title: clip(title, 200),
        description: clip(description, 300),
        image: image || null,
        site: clip(site, 80)
    };
}

function requestOnce(target, address) {
    return new Promise((resolve, reject) => {
        const lib = target.protocol === 'https:' ? https : http;
        const request = lib.request({
            host: target.hostname,
            servername: net.isIP(target.hostname) ? undefined : target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers: {
                'User-Agent': 'OrbitLinkPreview/1.0 (+https://esakura.lol)',
                Accept: 'text/html,application/xhtml+xml;q=0.9',
                'Accept-Language': 'en'
            },
            // Pin the connection to the address that passed the checks above.
            lookup: (_hostname, options, callback) => {
                if (options && options.all) callback(null, [{ address: address.address, family: address.family }]);
                else callback(null, address.address, address.family);
            },
            timeout: PREVIEW_TIMEOUT_MS
        }, response => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                response.resume();
                resolve({ redirect: response.headers.location });
                return;
            }
            const type = String(response.headers['content-type'] || '');
            if (response.statusCode !== 200 || !/text\/html|application\/xhtml/i.test(type)) {
                response.resume();
                reject(new Error(`Unusable response (${response.statusCode}).`));
                return;
            }
            const chunks = [];
            let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                chunks.push(chunk);
                // The tags we want live in <head>, so the first part is enough.
                if (size >= PREVIEW_MAX_BYTES) response.destroy();
            });
            const finish = () => resolve({ html: Buffer.concat(chunks).subarray(0, PREVIEW_MAX_BYTES).toString('utf8') });
            response.on('end', finish);
            response.on('close', finish);
            response.on('error', reject);
        });
        request.on('timeout', () => request.destroy(new Error('Timed out.')));
        request.on('error', reject);
        request.end();
    });
}

async function fetchLinkPreview(rawUrl, { lookup } = {}) {
    let target = new URL(rawUrl);
    for (let hop = 0; hop <= PREVIEW_MAX_REDIRECTS; hop += 1) {
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password
            || (target.port && !['80', '443'].includes(target.port))) {
            throw new Error('Unsupported URL.');
        }
        const address = await resolvePublicAddress(target.hostname.replace(/^\[|\]$/g, ''), lookup);
        const result = await requestOnce(target, address);
        if (result.redirect) {
            target = new URL(result.redirect, target);
            continue;
        }
        return parsePreview(result.html, target.toString());
    }
    throw new Error('Too many redirects.');
}

function normalizePreviewUrl(value) {
    if (typeof value !== 'string' || value.length > 2000) return null;
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol)) return null;
        url.hash = '';
        return url.toString();
    } catch {
        return null;
    }
}

async function cachedPreview(state, url, now = Date.now()) {
    const cache = state.linkPreviewCache;
    const cached = cache.get(url);
    if (cached && now - cached.at < (cached.data ? PREVIEW_TTL_MS : PREVIEW_ERROR_TTL_MS)) return cached.data;
    if (cached?.pending) return cached.pending;
    const fetcher = state.linkPreviewFetcher || fetchLinkPreview;
    const pending = Promise.resolve().then(() => fetcher(url)).catch(() => null);
    cache.set(url, { at: now, data: null, pending });
    const data = await pending;
    cache.delete(url);
    cache.set(url, { at: Date.now(), data });
    while (cache.size > PREVIEW_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    return data;
}

// ---- Watch together -----------------------------------------------------------------

function youtubeId(value) {
    const text = String(value || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
    let url;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const host = url.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
    else if (['youtube.com', 'youtube-nocookie.com'].includes(host)) {
        if (url.pathname === '/watch') id = url.searchParams.get('v');
        else {
            const match = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
            id = match ? match[1] : null;
        }
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

function watchPosition(watch, now = Date.now()) {
    if (!watch) return 0;
    return watch.paused ? watch.position : watch.position + Math.max(0, now - watch.updatedAt) / 1000;
}

function watchView(watch, now = Date.now()) {
    if (!watch) return null;
    return {
        videoId: watch.videoId,
        startedBy: watch.startedBy,
        paused: watch.paused,
        position: Math.round(watchPosition(watch, now) * 10) / 10,
        version: watch.version,
        updatedAt: new Date(watch.updatedAt).toISOString(),
        viewers: [...watch.viewers.keys()].length
    };
}

// ---- Live updates (server-sent events) --------------------------------------------------

function liveConnected(state, userId) {
    return Boolean(state.live.clients.get(userId)?.size);
}

function liveSend(state, userIds, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const targets = userIds === null ? [...state.live.clients.keys()] : [...new Set(userIds)];
    for (const userId of targets) {
        for (const response of state.live.clients.get(userId) || []) {
            try {
                response.write(payload);
            } catch {
                // A closed stream is cleaned up by its close handler.
            }
        }
    }
}

function channelAudience(state, channelId) {
    if (channelId === STAFF_CHANNEL_ID || channelId === STAFF_PRIVATE_CHANNEL_ID) {
        const roles = channelId === STAFF_CHANNEL_ID ? STAFF_CHAT_ROLES : STAFF_PRIVATE_ROLES;
        return [...state.accounts.values()].filter(account => roles.has(account.role)).map(account => account.username.toLowerCase());
    }
    const privateChannel = state.privateChannels.get(channelId);
    return privateChannel ? [...privateChannel.members] : null;
}

function notifyChanges(state, changes = {}) {
    if (!state.live || !state.live.clients.size) return;
    const channels = new Set();
    for (const message of changes.messages || []) if (message?.channelId) channels.add(message.channelId);
    for (const removed of changes.removedMessages || []) if (removed?.channelId) channels.add(removed.channelId);
    for (const channelId of channels) liveSend(state, channelAudience(state, channelId), 'messages', { channel: channelId });
    for (const entry of changes.directMessages || []) {
        // A ghosted member's message only reaches their own devices.
        const participants = entry.message?.ghost ? [entry.message.senderId] : String(entry.key || '').split(':');
        liveSend(state, participants, 'dm', { from: entry.message?.author || null });
    }
    for (const channel of changes.privateChannels || []) liveSend(state, channel.members || [], 'channels', {});
}

function startLive(state, request, response, session) {
    response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
        Connection: 'keep-alive'
    });
    response.write(`retry: 5000\nevent: ready\ndata: {}\n\n`);
    const clients = state.live.clients;
    if (!clients.has(session.userId)) clients.set(session.userId, new Set());
    const set = clients.get(session.userId);
    // Cap streams per account so a script can't pile them up.
    if (set.size >= 6) {
        const oldest = set.values().next().value;
        set.delete(oldest);
        oldest.end();
    }
    set.add(response);
    if (!state.live.timer) {
        state.live.timer = setInterval(() => {
            for (const streams of state.live.clients.values()) {
                for (const stream of streams) stream.write(':\n\n');
            }
        }, LIVE_HEARTBEAT_MS);
        state.live.timer.unref();
    }
    const cleanup = () => {
        set.delete(response);
        if (!set.size) clients.delete(session.userId);
    };
    request.on('close', cleanup);
    response.on('close', cleanup);
}

function shutdown(state) {
    if (!state.live) return;
    clearInterval(state.live.timer);
    state.live.timer = null;
    for (const streams of state.live.clients.values()) {
        for (const stream of streams) stream.end();
    }
    state.live.clients.clear();
}

// ---- Web push ------------------------------------------------------------------------------

function validPushSubscription(value) {
    if (!plainObject(value) || typeof value.endpoint !== 'string' || value.endpoint.length > 1000) return null;
    let url;
    try {
        url = new URL(value.endpoint);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.port || !PUSH_HOST_PATTERNS.some(pattern => pattern.test(url.hostname))) return null;
    const keys = value.keys;
    if (!plainObject(keys) || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string'
        || !/^[A-Za-z0-9_-]{40,120}$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]{8,64}$/.test(keys.auth)) return null;
    return { endpoint: url.toString(), keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function vapidKeys(state) {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
    }
    if (state.extras.plus.vapid) return state.extras.plus.vapid;
    try {
        const webPush = require('web-push');
        state.extras.plus.vapid = webPush.generateVAPIDKeys();
        state.extras.plus.vapid.createdAt = new Date().toISOString();
        state.plusDeps?.saveExtras?.(state).catch(error => console.error(`Could not save push keys: ${error.message}`));
        return state.extras.plus.vapid;
    } catch (error) {
        console.error(`Push notifications are unavailable: ${error.message}`);
        return null;
    }
}

async function defaultPushSender(state, subscription, payload) {
    const keys = vapidKeys(state);
    if (!keys) return;
    const webPush = require('web-push');
    await webPush.sendNotification(subscription, JSON.stringify(payload), {
        TTL: 60 * 60,
        urgency: 'high',
        vapidDetails: {
            subject: process.env.VAPID_SUBJECT || 'https://esakura.lol',
            publicKey: keys.publicKey,
            privateKey: keys.privateKey
        }
    });
}

// Sends to every saved device unless the person has Orbit open right now.
// Quiet hours: a nightly window in the member's own time zone, or "quiet until" a set time.
function quietNow(account, now = Date.now()) {
    const quiet = account.kit?.quiet;
    if (!quiet) return false;
    if (quiet.until > now) return true;
    if (!quiet.on) return false;
    let clock;
    try {
        clock = new Intl.DateTimeFormat('en-GB', { timeZone: quiet.tz || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    } catch {
        return false;
    }
    return quiet.from <= quiet.to ? clock >= quiet.from && clock < quiet.to : clock >= quiet.from || clock < quiet.to;
}

// `always` is for things the member scheduled themselves, like reminders.
function pushToAccount(state, account, payload, { always = false } = {}) {
    if (!always && quietNow(account)) return;
    ensureAccount(account);
    if (!account.pushSubscriptions.length || liveConnected(state, account.username.toLowerCase())) return;
    const sender = state.pushSender || defaultPushSender;
    for (const subscription of account.pushSubscriptions) {
        Promise.resolve().then(() => sender(state, subscription, payload)).catch(error => {
            if (error?.statusCode === 404 || error?.statusCode === 410) {
                account.pushSubscriptions = account.pushSubscriptions.filter(item => item.endpoint !== subscription.endpoint);
                state.plusDeps?.saveAccounts?.().catch(() => {});
            } else {
                console.error(`Push to ${account.username} failed: ${error?.message || error}`);
            }
        });
    }
}

function previewText(message) {
    if (message.sticker) return `Sticker: ${message.sticker.name}`;
    if (message.audio) return 'Voice message';
    if (message.image && !message.content) return 'Image';
    const text = String(message.content || '').replace(/\s+/g, ' ').trim();
    return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

// ---- Hooks called from bot.js ---------------------------------------------------------------

// Runs once a message has been counted, before activity is saved: invite
// credit and achievements both live in the small activity row.
function progressAfterMessage(state, account, message) {
    ensureAccount(account);
    if (message.audio) account.voiceMessages += 1;
    creditInvite(state, account);
    return evaluateAchievements(account);
}

// After a channel message is saved: push notifications for mentions.
function afterChannelMessage(state, account, message, channel) {
    if (message.recipientUserId) return;
    const mentioned = new Set(mentionNames(message.content));
    const roleIds = new Set(mentionedRoleIds(state.extras, message.content));
    if (mentioned.size || roleIds.size) {
        const audience = channelAudience(state, channel.id);
        const candidates = audience ? audience.map(id => state.accounts.get(id)).filter(Boolean) : [...state.accounts.values()];
        for (const target of candidates) {
            const targetId = target.username.toLowerCase();
            if (targetId === account.username.toLowerCase() || target.banned) continue;
            ensureAccount(target);
            const hit = mentioned.has(targetId) || target.interestRoles.some(id => roleIds.has(id));
            if (!hit || target.blockedUsers?.includes(account.username.toLowerCase())) continue;
            if (target.channelNotify?.[channel.id] === 'none' || target.onboarding?.notifications === 'quiet') continue;
            const face = swap.faceOf(state, message, account);
            pushToAccount(state, target, {
                title: `${face.nickname || face.username} in #${channel.name}`,
                body: previewText(message),
                url: `/?channel=${encodeURIComponent(channel.id)}&message=${message.id}`,
                tag: `channel-${channel.id}`
            });
        }
    }
}

function afterDirectMessage(state, account, recipient, message) {
    if (!recipient.blockedUsers?.includes(account.username.toLowerCase())) {
        pushToAccount(state, recipient, {
            title: account.nickname || account.username,
            body: previewText(message),
            url: `/?dm=${encodeURIComponent(account.username)}`,
            tag: `dm-${account.username.toLowerCase()}`
        });
    }
}

// Gives the inviter credit once the new member has actually talked a bit.
function creditInvite(state, account) {
    if (account.inviteCredited || !account.invitedBy || (account.messageCount || 0) < INVITE_CREDIT_MESSAGES) return null;
    const inviter = state.accounts.get(account.invitedBy);
    account.inviteCredited = true;
    if (!inviter || inviter.banned) return null;
    ensureAccount(inviter);
    if (inviter.invitesCount >= MAX_INVITE_CREDITS) return null;
    inviter.invitesCount += 1;
    features.addXp(inviter, INVITE_XP);
    evaluateAchievements(inviter);
    state.activityDirty = true;
    state.activityDirtyAccounts?.add(inviter.username.toLowerCase());
    return inviter;
}

function applyInvite(state, newAccount, code) {
    ensureAccount(newAccount);
    if (typeof code !== 'string' || !/^[a-z0-9]{6,16}$/i.test(code)) return null;
    const inviter = [...state.accounts.values()].find(item => item.inviteCode === code.toLowerCase());
    if (!inviter || inviter === newAccount || inviter.banned) return null;
    newAccount.invitedBy = inviter.username.toLowerCase();
    return inviter;
}

// ---- Attach state ----------------------------------------------------------------------------------

function attach(state, deps) {
    state.plusDeps = deps;
    state.live ||= { clients: new Map(), timer: null };
    state.pendingTotp ||= new Map();
    state.watch ||= new Map();
    state.linkPreviewCache ||= new Map();
    state.previewRate ||= new Map();
    state.spamTracker ||= new Map();
    if (state.extras && !state.extras.plus) normalizeExtras(state.extras);
}

function createPendingTotp(state, account, via = 'password') {
    const now = Date.now();
    for (const [token, entry] of state.pendingTotp) {
        if (now - entry.createdAt > TOTP_PENDING_TTL_MS) state.pendingTotp.delete(token);
    }
    const token = crypto.randomBytes(24).toString('hex');
    state.pendingTotp.set(token, { userId: account.username.toLowerCase(), createdAt: now, attempts: 0, via });
    return token;
}

// ---- Static & pre-sign-in routes ---------------------------------------------------------------

const MANIFEST = JSON.stringify({
    name: 'Orbit',
    short_name: 'Orbit',
    description: 'Community chat with channels, DMs and voice.',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    background_color: '#111018',
    theme_color: '#7057aa',
    icons: [
        { src: '/icons/orbit-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/orbit-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/orbit-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
});

async function handlePublic(ctx) {
    const { request, response, pathname, state, deps } = ctx;
    if (request.method === 'GET' && pathname === '/manifest.webmanifest') {
        response.writeHead(200, {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff'
        });
        response.end(MANIFEST);
        return true;
    }
    if (request.method === 'GET' && (pathname === '/sw.js' || pathname === '/beat-worker.js' || pathname === '/fight-extras.js' || pathname === '/arena-builder.js' || pathname === '/back-online.js' || pathname === '/fonts/permanent-marker.woff2' || /^\/icons\/orbit-(192|512|maskable-512)\.png$/.test(pathname))) {
        const file = deps.staticFile(pathname);
        if (!file) return false;
        response.writeHead(200, {
            'Content-Type': pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : pathname.endsWith('.woff2') ? 'font/woff2' : 'image/png',
            'Cache-Control': pathname.endsWith('.js') ? 'no-cache' : 'public, max-age=604800',
            'X-Content-Type-Options': 'nosniff',
            ...(pathname === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {})
        });
        response.end(file);
        return true;
    }
    const roleIconMatch = pathname.match(/^\/role-icons\/(role-[a-f0-9]{12})$/);
    if (request.method === 'GET' && roleIconMatch) {
        const role = state.extras.plus.customRoles.find(item => item.id === roleIconMatch[1]);
        const decoded = role?.icon ? decodeImage(role.icon, MAX_ROLE_ICON_BYTES) : null;
        if (!decoded) {
            deps.sendJson(response, 404, { error: 'Not found.' });
            return true;
        }
        response.writeHead(200, {
            'Content-Type': decoded.type,
            'Content-Length': decoded.bytes.length,
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'"
        });
        response.end(decoded.bytes);
        return true;
    }
    const emojiMatch = pathname.match(/^\/(emoji|stickers)\/([a-z0-9_]{2,32}|\d{1,9})$/);
    if (request.method === 'GET' && emojiMatch) {
        const store = state.extras.emoji;
        const item = emojiMatch[1] === 'emoji'
            ? store.emoji.find(entry => entry.name === emojiMatch[2])
            : store.stickers.find(entry => entry.id === Number(emojiMatch[2]));
        const decoded = item ? decodeImage(item.image, emojiMatch[1] === 'emoji' ? MAX_EMOJI_BYTES : MAX_STICKER_BYTES) : null;
        if (!decoded) {
            deps.sendJson(response, 404, { error: 'Not found.' });
            return true;
        }
        response.writeHead(200, {
            'Content-Type': decoded.type,
            'Content-Length': decoded.bytes.length,
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'"
        });
        response.end(decoded.bytes);
        return true;
    }
    if (request.method === 'POST' && pathname === '/api/auth/totp') {
        try {
            const body = await deps.readJson(request);
            const entry = typeof body.token === 'string' ? state.pendingTotp.get(body.token) : null;
            if (!entry || Date.now() - entry.createdAt > TOTP_PENDING_TTL_MS) {
                if (entry) state.pendingTotp.delete(body.token);
                deps.sendJson(response, 401, { error: 'That sign-in expired. Sign in again.', expired: true });
                return true;
            }
            const account = state.accounts.get(entry.userId);
            if (!account || !account.totp?.enabled) {
                state.pendingTotp.delete(body.token);
                deps.sendJson(response, 401, { error: 'That sign-in expired. Sign in again.', expired: true });
                return true;
            }
            const result = checkSecondFactor(account, body.code);
            if (!result.ok) {
                entry.attempts += 1;
                if (entry.attempts >= TOTP_MAX_ATTEMPTS) {
                    state.pendingTotp.delete(body.token);
                    deps.sendJson(response, 401, { error: 'Too many wrong codes. Sign in again.', expired: true });
                } else {
                    deps.sendJson(response, 401, { error: 'That code didn’t work. Check your authenticator app and try again.' });
                }
                return true;
            }
            state.pendingTotp.delete(body.token);
            await deps.updateAccountFields(account, result.changes);
            if (account.banned) {
                deps.sendJson(response, 403, deps.bannedLoginResponse(account));
                return true;
            }
            const { headers, payload } = await deps.completeLogin(request, account);
            if (result.recovery) payload.usedRecoveryCode = true;
            payload.recoveryCodesLeft = account.totp.recoveryHashes?.length || 0;
            deps.sendJson(response, 200, payload, headers);
        } catch (error) {
            deps.sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : 'That code couldn’t be checked.' });
        }
        return true;
    }
    return false;
}

// ---- Signed-in routes -----------------------------------------------------------------------------

async function handle(ctx) {
    const { pathname } = ctx;
    const routes = [
        ['/api/live', liveRoute],
        ['/api/me/plus', meRoute],
        ['/api/me/gifts', giftsRoute],
        ['/api/me/kudos', kudosInboxRoute],
        ['/api/me/warnings', warningInboxRoute],
        ['/api/me/custom-roles', myCustomRolesRoute],
        ['/api/invites', inviteRoute],
        ['/api/daily', dailyRoute],
        ['/api/shop', shopRoute],
        ['/api/roles', rolesRoute],
        ['/api/groups', groupsRoute],
        ['/api/emoji', emojiRoute],
        ['/api/link-preview', previewRoute],
        ['/api/media', mediaRoute],
        ['/api/watch', watchRoute],
        ['/api/security', securityRoute],
        ['/api/push', pushRoute],
        ['/api/community/roles', communityRolesRoute],
        ['/api/community/custom-roles', customRolesRoute],
        ['/api/community/automod', automodRoute],
        ['/api/community/audit', auditRoute],
        ['/api/community/emoji', communityEmojiRoute],
        ['/api/community/stickers', communityEmojiRoute],
        ['/api/community/forum-tags', forumTagsRoute]
    ];
    for (const [prefix, route] of routes) {
        if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
            try {
                const handled = await route(ctx);
                if (handled !== false) return true;
            } catch (error) {
                if (!error.statusCode) console.error(`${prefix} failed: ${error.stack || error.message}`);
                ctx.deps.sendJson(ctx.response, error.statusCode || 500, {
                    error: error.statusCode ? error.message : 'Something went wrong. Please try again.',
                    ...(error.code ? { code: error.code } : {})
                });
                return true;
            }
        }
    }
    return false;
}

function method(ctx, expected) {
    return ctx.request.method === expected;
}

async function saveAccount(ctx, account, changes) {
    await ctx.deps.updateAccountFields(account, changes);
}

function liveRoute(ctx) {
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/live') return false;
    startLive(ctx.state, ctx.request, ctx.response, ctx.session);
    return true;
}

// XP gifts wait on the account until the member claims them; only then is the
// XP added. POST /api/me/gifts/<id>/claim takes one, /api/me/gifts/seen takes all.
async function giftsRoute(ctx) {
    const { account, deps, response } = ctx;
    if (!method(ctx, 'POST')) return false;
    const match = /^\/api\/me\/gifts\/(?:([a-f0-9]{12})\/claim|seen)$/.exec(ctx.pathname);
    if (!match) return false;
    ensureAccount(account);
    const claiming = match[1] ? account.xpGifts.filter(gift => gift.id === match[1]) : account.xpGifts.slice();
    if (match[1] && !claiming.length) throw httpError(404, 'That gift was already claimed.');
    const before = structuredClone({ xpGifts: account.xpGifts, xp: account.xp, weeklyXp: account.weeklyXp, weeklyXpWeek: account.weeklyXpWeek, achievements: account.achievements });
    let gained = 0;
    let levelUp = null;
    for (const gift of claiming) {
        if (gift.credited || gift.troll) continue;
        const result = features.addXp(account, Math.max(0, Math.floor(Number(gift.amount) || 0)));
        gained += result.gained;
        levelUp = result.levelUp || levelUp;
    }
    const ids = new Set(claiming.map(gift => gift.id));
    account.xpGifts = account.xpGifts.filter(gift => !ids.has(gift.id));
    const unlocked = claiming.length ? evaluateAchievements(account) : [];
    if (claiming.length) {
        try {
            await deps.saveAccountsNow([account.username.toLowerCase()]);
        } catch (error) {
            Object.assign(account, before);
            throw error;
        }
    }
    // A troll gift only says so once it is claimed, so the client can play the jumpscare.
    const troll = Boolean(match[1] && claiming.some(gift => gift.troll));
    deps.sendJson(response, 200, { ok: true, gained, levelUp, xp: account.xp, balance: spendableXp(account), achievements: unlocked, ...(troll ? { troll: true } : {}) });
    return true;
}

// Kudos announcements wait until the member closes them.
async function kudosInboxRoute(ctx) {
    const { account } = ctx;
    if (!method(ctx, 'POST')) return false;
    const match = /^\/api\/me\/kudos\/(?:([a-f0-9]{12})\/)?seen$/.exec(ctx.pathname);
    if (!match) return false;
    ensureAccount(account);
    const next = match[1] ? account.kudosInbox.filter(item => item.id !== match[1]) : [];
    if (next.length !== account.kudosInbox.length) await saveAccount(ctx, account, { kudosInbox: next });
    ctx.deps.sendJson(ctx.response, 200, { ok: true });
    return true;
}

// Staff warnings pop up for the member until they acknowledge them.
async function warningInboxRoute(ctx) {
    const { account } = ctx;
    if (!method(ctx, 'POST')) return false;
    const match = /^\/api\/me\/warnings\/([a-f0-9]{12})\/seen$/.exec(ctx.pathname);
    if (!match) return false;
    ensureAccount(account);
    const next = account.warningInbox.filter(item => item.id !== match[1]);
    if (next.length !== account.warningInbox.length) await saveAccount(ctx, account, { warningInbox: next });
    ctx.deps.sendJson(ctx.response, 200, { ok: true });
    return true;
}

// Queues a warning pop-up; it shows live (sent once saved) or on next visit.
function queueWarning(account, warning) {
    ensureAccount(account);
    const item = { id: crypto.randomBytes(6).toString('hex'), reason: warning.reason, by: warning.by, at: warning.createdAt };
    account.warningInbox = [...account.warningInbox, item].slice(-20);
    return item;
}

// Queues a kudos announcement; it pops up live (sent once saved) or on next visit.
function queueKudos(account, kudos) {
    ensureAccount(account);
    const item = { id: crypto.randomBytes(6).toString('hex'), from: kudos.from, note: kudos.note || '', at: kudos.at };
    account.kudosInbox = [...account.kudosInbox, item].slice(-20);
    return item;
}

// Queues an XP gift; the XP is added when the member claims it.
function queueXpGift(state, account, gift) {
    ensureAccount(account);
    const item = {
        id: crypto.randomBytes(6).toString('hex'),
        amount: gift.amount,
        from: gift.from,
        note: gift.note || '',
        at: new Date().toISOString(),
        ...(gift.troll ? { troll: true } : {})
    };
    account.xpGifts = [...account.xpGifts, item];
    return item;
}

// What the member's browser sees of a gift. A troll gift looks exactly like a real one.
function giftView(gift) {
    return { id: gift.id, amount: gift.amount, from: gift.from, note: gift.note || '', at: gift.at };
}

function meRoute(ctx) {
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/me/plus') return false;
    const { account, state, deps } = ctx;
    ensureAccount(account);
    deps.sendJson(ctx.response, 200, {
        daily: dailyStatus(account),
        balance: spendableXp(account),
        unlimited: hasUnlimitedXp(account),
        gifts: account.xpGifts.map(giftView),
        kudos: account.kudosInbox,
        warnings: account.warningInbox,
        roles: state.extras.plus.roles,
        myRoles: account.interestRoles,
        customRoles: customRoleList(state),
        myCustomRoles: { order: allMemberCustomRoles(account, state.extras), hidden: account.hiddenCustomRoles },
        forumTags: state.extras.plus.forumTags,
        emoji: emojiList(state),
        totpEnabled: Boolean(account.totp?.enabled),
        pushEnabled: Boolean(vapidPublic(state)),
        pushDevices: account.pushSubscriptions.length
    });
    return true;
}

async function inviteRoute(ctx) {
    const { account, state, deps, response } = ctx;
    ensureAccount(account);
    if (ctx.pathname !== '/api/invites') return false;
    if (method(ctx, 'GET') || method(ctx, 'POST')) {
        if (!account.inviteCode || method(ctx, 'POST')) {
            let code;
            do code = crypto.randomBytes(5).toString('hex');
            while ([...state.accounts.values()].some(item => item.inviteCode === code));
            await saveAccount(ctx, account, { inviteCode: code });
        }
        const joined = [...state.accounts.values()]
            .filter(item => item.invitedBy === account.username.toLowerCase())
            .map(item => ({ username: item.username, credited: Boolean(item.inviteCredited), joinedAt: item.createdAt }))
            .sort((a, b) => String(b.joinedAt).localeCompare(String(a.joinedAt)))
            .slice(0, 50);
        deps.sendJson(response, 200, {
            code: account.inviteCode,
            path: `/?invite=${account.inviteCode}`,
            invitesCount: account.invitesCount,
            reward: INVITE_XP,
            creditAfterMessages: INVITE_CREDIT_MESSAGES,
            joined
        });
        return true;
    }
    return false;
}

async function dailyRoute(ctx) {
    const { account, deps, response } = ctx;
    if (ctx.pathname !== '/api/daily') return false;
    if (method(ctx, 'GET')) {
        deps.sendJson(response, 200, { daily: dailyStatus(account) });
        return true;
    }
    if (!method(ctx, 'POST')) return false;
    const before = structuredClone({ daily: account.daily, xp: account.xp, weeklyXp: account.weeklyXp, weeklyXpWeek: account.weeklyXpWeek, achievements: account.achievements });
    const result = claimDaily(account);
    const unlocked = evaluateAchievements(account);
    try {
        await deps.saveAccountsNow([account.username.toLowerCase()]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    deps.sendJson(response, 200, { ...result, daily: dailyStatus(account), balance: spendableXp(account), achievements: unlocked });
    return true;
}

async function shopRoute(ctx) {
    const { account, deps, response, pathname } = ctx;
    ensureAccount(account);
    if (pathname === '/api/shop' && method(ctx, 'GET')) {
        deps.sendJson(response, 200, shopState(account));
        return true;
    }
    if (!method(ctx, 'POST') || !['/api/shop/buy', '/api/shop/equip'].includes(pathname)) return false;
    const body = await deps.readJson(ctx.request);
    const before = structuredClone({ spentXp: account.spentXp, owned: account.owned, equipped: account.equipped, achievements: account.achievements, decoration: account.decoration });
    let unlocked = [];
    if (pathname === '/api/shop/buy') {
        buyItem(account, body.item);
        unlocked = evaluateAchievements(account);
    } else {
        equipItem(account, body.slot, body.item === null ? null : String(body.item || ''));
    }
    try {
        await deps.saveAccountsNow([account.username.toLowerCase()]);
    } catch (error) {
        Object.assign(account, before);
        throw error;
    }
    deps.sendJson(response, 200, { ...shopState(account), achievements: unlocked });
    return true;
}

async function rolesRoute(ctx) {
    const { account, state, deps, response, pathname } = ctx;
    ensureAccount(account);
    if (pathname === '/api/roles' && method(ctx, 'GET')) {
        const counts = new Map();
        for (const item of state.accounts.values()) {
            for (const id of item.interestRoles || []) counts.set(id, (counts.get(id) || 0) + 1);
        }
        deps.sendJson(response, 200, {
            roles: state.extras.plus.roles.map(role => ({ ...role, members: counts.get(role.id) || 0 })),
            mine: account.interestRoles
        });
        return true;
    }
    if (pathname === '/api/roles/me' && method(ctx, 'PUT')) {
        const body = await deps.readJson(ctx.request);
        const valid = new Set(state.extras.plus.roles.map(role => role.id));
        if (!Array.isArray(body.roles) || body.roles.length > MAX_ROLES_PER_MEMBER
            || body.roles.some(id => typeof id !== 'string' || !valid.has(id))) {
            throw httpError(400, `Pick up to ${MAX_ROLES_PER_MEMBER} roles from the list.`);
        }
        await saveAccount(ctx, account, { interestRoles: [...new Set(body.roles)] });
        deps.sendJson(response, 200, { mine: account.interestRoles });
        return true;
    }
    return false;
}

async function communityRolesRoute(ctx) {
    const { account, state, deps, response } = ctx;
    if (!MANAGER_ROLES.has(account.role)) throw httpError(403, 'Owner or developer access is required.');
    if (ctx.pathname !== '/api/community/roles' || !method(ctx, 'PUT')) return false;
    const body = await deps.readJson(ctx.request);
    if (!Array.isArray(body.roles) || body.roles.length > MAX_INTEREST_ROLES) {
        throw httpError(400, `You can have up to ${MAX_INTEREST_ROLES} roles.`);
    }
    const roles = [];
    for (const raw of body.roles) {
        const name = cleanText(raw?.name, 24);
        const id = typeof raw?.id === 'string' && /^[a-z0-9-]{2,24}$/.test(raw.id) ? raw.id : slugify(name);
        if (!name || name.length < 2 || !/^[a-z0-9-]{2,24}$/.test(id)) throw httpError(400, 'Role names need 2–24 characters.');
        if (roles.some(role => role.id === id)) throw httpError(400, `Two roles would both be @${id}.`);
        if (state.accounts.has(id)) throw httpError(400, `@${id} is already someone’s username. Pick another name.`);
        roles.push({ id, name, color: validHexColor(raw?.color) ? raw.color.toLowerCase() : '#8b8fa3', mentionable: raw?.mentionable !== false });
    }
    const previous = state.extras.plus.roles;
    state.extras.plus.roles = roles;
    try {
        await deps.saveExtras(state);
    } catch (error) {
        state.extras.plus.roles = previous;
        throw error;
    }
    recordAudit(state, { actor: account.username, action: 'roles.update', details: roles.map(role => role.name).join(', ') });
    deps.sendJson(response, 200, { roles });
    return true;
}

const CUSTOM_ROLE_GIVER_ROLES = new Set(['developer', 'owner', 'coowner', 'manager', 'admin', 'headmod', 'seniormod']);
const RANK_ORDER = ['developer', 'codev', 'owner', 'coowner', 'manager', 'admin', 'headmod', 'seniormod', 'moderator', 'judge', 'trialmod', 'member'];

function rankIndex(role) {
    const index = RANK_ORDER.indexOf(role);
    return index < 0 ? RANK_ORDER.length - 1 : index;
}

async function assignCustomRoles(ctx, rawName) {
    const { account, state, deps, response } = ctx;
    if (!CUSTOM_ROLE_GIVER_ROLES.has(account.role)) throw httpError(403, 'Senior mods and above can give custom roles.');
    let key;
    try {
        key = decodeURIComponent(rawName).toLowerCase();
    } catch {
        throw httpError(400, 'Invalid account name.');
    }
    const target = state.accounts.get(key);
    if (!target) throw httpError(404, 'Account not found.');
    // Owners and developers can change anyone's; other staff only people ranked below them.
    if (!MANAGER_ROLES.has(account.role) && rankIndex(target.role) <= rankIndex(account.role)) {
        throw httpError(403, 'You can only give roles to people ranked below you.');
    }
    const body = await deps.readJson(ctx.request);
    const valid = new Set(state.extras.plus.customRoles.map(role => role.id));
    if (!Array.isArray(body.roles) || body.roles.length > MAX_CUSTOM_ROLES_PER_MEMBER
        || body.roles.some(id => typeof id !== 'string' || !valid.has(id))) {
        throw httpError(400, `Pick up to ${MAX_CUSTOM_ROLES_PER_MEMBER} roles from the list.`);
    }
    ensureAccount(target);
    const wanted = [...new Set(body.roles)];
    // Keep the member's own order for roles they already had; new ones go last.
    const roles = [...target.customRoles.filter(id => wanted.includes(id)), ...wanted.filter(id => !target.customRoles.includes(id))];
    const hiddenCustomRoles = target.hiddenCustomRoles.filter(id => roles.includes(id));
    await saveAccount(ctx, target, { customRoles: roles, hiddenCustomRoles });
    const names = state.extras.plus.customRoles.filter(role => roles.includes(role.id)).map(role => role.name);
    recordAudit(state, { actor: account.username, action: 'member.customRoles', target: target.username, details: names.join(', ') || 'None' });
    deps.sendJson(response, 200, { username: target.username, customRoles: roles });
    return true;
}

async function customRolesRoute(ctx) {
    const { account, state, deps, response, pathname } = ctx;
    if (pathname === '/api/community/custom-roles' && method(ctx, 'GET')) {
        deps.sendJson(response, 200, { roles: customRoleList(state) });
        return true;
    }
    // Senior mods and up hand out roles (to people ranked below them); only owners make roles.
    const memberMatch = pathname.match(/^\/api\/community\/custom-roles\/members\/([^/]{1,80})$/);
    if (memberMatch && method(ctx, 'PUT')) return assignCustomRoles(ctx, memberMatch[1]);
    if (!MANAGER_ROLES.has(account.role)) throw httpError(403, 'Owner or developer access is required.');
    if (pathname === '/api/community/custom-roles' && method(ctx, 'PUT')) {
        const body = await deps.readJson(ctx.request);
        if (!Array.isArray(body.roles) || body.roles.length > MAX_CUSTOM_ROLES) {
            throw httpError(400, `You can have up to ${MAX_CUSTOM_ROLES} custom roles.`);
        }
        const existing = new Map(state.extras.plus.customRoles.map(role => [role.id, role]));
        const roles = [];
        for (const raw of body.roles) {
            const name = cleanText(raw?.name, 32);
            if (!name || name.length < 2) throw httpError(400, 'Custom role names need 2–32 characters.');
            const previous = typeof raw?.id === 'string' ? existing.get(raw.id) : null;
            const id = previous ? previous.id : `role-${crypto.randomBytes(6).toString('hex')}`;
            let icon = null;
            if (typeof raw?.icon === 'string' && raw.icon.startsWith('/role-icons/')) {
                icon = previous?.icon || null;
            } else if (raw?.icon !== null && raw?.icon !== undefined) {
                if (!decodeImage(raw.icon, MAX_ROLE_ICON_BYTES)) throw httpError(400, `“${name}” icon must be a PNG, JPEG, WebP or GIF up to 128 KB.`);
                icon = raw.icon;
            }
            roles.push({ id, name, color: validHexColor(raw?.color) ? raw.color.toLowerCase() : '#8b8fa3', icon });
        }
        const previousRoles = state.extras.plus.customRoles;
        state.extras.plus.customRoles = roles;
        try {
            await deps.saveExtras(state);
        } catch (error) {
            state.extras.plus.customRoles = previousRoles;
            throw error;
        }
        recordAudit(state, { actor: account.username, action: 'customRoles.update', details: roles.map(role => role.name).join(', ') });
        liveSend(state, null, 'customRoles', {});
        deps.sendJson(response, 200, { roles: customRoleList(state) });
        return true;
    }
    return false;
}

async function forumTagsRoute(ctx) {
    const { account, state, deps, response } = ctx;
    if (!MANAGER_ROLES.has(account.role)) throw httpError(403, 'Owner or developer access is required.');
    if (!method(ctx, 'PUT')) return false;
    const body = await deps.readJson(ctx.request);
    const tags = Array.isArray(body.tags)
        ? [...new Set(body.tags.map(tag => slugify(tag)).filter(tag => tag.length >= 2))]
        : null;
    if (!tags || !tags.length || tags.length > 12) throw httpError(400, 'Add 1–12 tags.');
    const previous = state.extras.plus.forumTags;
    state.extras.plus.forumTags = tags;
    try {
        await deps.saveExtras(state);
    } catch (error) {
        state.extras.plus.forumTags = previous;
        throw error;
    }
    recordAudit(state, { actor: account.username, action: 'forum.tags', details: tags.join(', ') });
    deps.sendJson(response, 200, { tags });
    return true;
}

// ---- Group DMs ----------------------------------------------------------------------------------

function groupName(state, channel) {
    if (channel.customName) return channel.name;
    return channel.members.map(id => state.accounts.get(id)?.username || id).slice(0, 4).join(', ').slice(0, 32);
}

async function postSystem(ctx, channelId, text) {
    try {
        await ctx.deps.postChannelMessage(ctx.state, channelId, 'System', text, 'system');
    } catch (error) {
        console.error(`Could not post group notice: ${error.message}`);
    }
}

async function groupsRoute(ctx) {
    const { account, state, deps, response, pathname } = ctx;
    const userId = account.username.toLowerCase();
    const resolveMember = name => {
        const id = String(name || '').normalize('NFKC').trim().toLowerCase();
        const target = state.accounts.get(id);
        if (!target || target.banned) throw httpError(404, `${name || 'That member'} couldn’t be found.`);
        if (target.blockedUsers?.includes(userId) || account.blockedUsers?.includes(id)) {
            throw httpError(403, `You can’t add ${target.username}.`);
        }
        return id;
    };
    if (pathname === '/api/groups' && method(ctx, 'POST')) {
        const body = await deps.readJson(ctx.request);
        if (!Array.isArray(body.members) || !body.members.length) throw httpError(400, 'Add at least one other person.');
        const members = [userId];
        for (const name of body.members) {
            const id = resolveMember(name);
            if (!members.includes(id)) members.push(id);
        }
        if (members.length < 3) throw httpError(400, 'Group DMs need at least 3 people. For two, send a direct message.');
        if (members.length > MAX_GROUP_MEMBERS) throw httpError(400, `Group DMs can have up to ${MAX_GROUP_MEMBERS} people.`);
        const groups = [...state.privateChannels.values()].filter(channel => channel.group);
        if (groups.length >= MAX_GROUPS_TOTAL || groups.filter(channel => channel.owner === userId).length >= MAX_GROUPS_PER_OWNER) {
            throw httpError(429, 'You’ve reached the group DM limit.');
        }
        const name = cleanText(body.name, 32);
        if (name === null) throw httpError(400, 'Group names can be up to 32 characters.');
        const id = `private-${crypto.randomBytes(6).toString('hex')}`;
        const channel = {
            id,
            name: name || '',
            customName: Boolean(name),
            topic: '',
            owner: userId,
            members,
            group: true,
            createdAt: new Date().toISOString()
        };
        if (!channel.customName) channel.name = groupName(state, channel);
        state.privateChannels.set(id, channel);
        state.messages.set(id, []);
        state.messageRevisions.set(id, 1);
        state.typing.set(id, new Map());
        try {
            await deps.saveMessages(state, { privateChannels: [channel] });
        } catch (error) {
            state.privateChannels.delete(id);
            state.messages.delete(id);
            state.messageRevisions.delete(id);
            state.typing.delete(id);
            throw error;
        }
        await postSystem(ctx, id, `${account.username} started a group with ${members.slice(1).map(member => state.accounts.get(member)?.username || member).join(', ')}.`);
        deps.sendJson(response, 201, { channel: deps.visibleChannel(state, channel, userId) });
        return true;
    }
    const match = pathname.match(/^\/api\/groups\/(private-[a-f0-9]{12})\/(members|leave|rename)$/);
    if (!match || !method(ctx, 'POST')) return false;
    const channel = state.privateChannels.get(match[1]);
    if (!channel?.group || !channel.members.includes(userId)) throw httpError(404, 'Group not found.');
    const body = await deps.readJson(ctx.request);
    const before = { members: [...channel.members], owner: channel.owner, name: channel.name, customName: channel.customName };
    let notice;
    if (match[2] === 'members') {
        const id = resolveMember(body.username);
        if (channel.members.includes(id)) throw httpError(409, 'They’re already in this group.');
        if (channel.members.length >= MAX_GROUP_MEMBERS) throw httpError(400, `Group DMs can have up to ${MAX_GROUP_MEMBERS} people.`);
        channel.members.push(id);
        notice = `${account.username} added ${state.accounts.get(id).username}.`;
    } else if (match[2] === 'leave') {
        channel.members = channel.members.filter(id => id !== userId);
        if (channel.owner === userId) channel.owner = channel.members[0] || userId;
        notice = `${account.username} left the group.`;
    } else {
        const name = cleanText(body.name, 32);
        if (name === null) throw httpError(400, 'Group names can be up to 32 characters.');
        channel.customName = Boolean(name);
        channel.name = name || '';
        notice = name ? `${account.username} renamed the group to ${name}.` : `${account.username} cleared the group name.`;
    }
    if (!channel.customName) channel.name = groupName(state, channel);
    try {
        await deps.saveMessages(state, { privateChannels: [channel] });
    } catch (error) {
        Object.assign(channel, before);
        throw error;
    }
    liveSend(state, [...new Set([...before.members, ...channel.members])], 'channels', {});
    if (channel.members.length) await postSystem(ctx, channel.id, notice);
    deps.sendJson(response, 200, { channel: channel.members.includes(userId) ? deps.visibleChannel(state, channel, userId) : null });
    return true;
}

// ---- Custom emoji & stickers -------------------------------------------------------------------

function emojiList(state) {
    const store = state.extras.emoji;
    return {
        emoji: store.emoji.map(item => ({ name: item.name, url: `/emoji/${item.name}?v=${Date.parse(item.createdAt) || 0}` })),
        stickers: store.stickers.map(item => ({ id: item.id, name: item.name, url: `/stickers/${item.id}?v=${Date.parse(item.createdAt) || 0}` }))
    };
}

function emojiRoute(ctx) {
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/emoji') return false;
    ctx.deps.sendJson(ctx.response, 200, emojiList(ctx.state));
    return true;
}

async function communityEmojiRoute(ctx) {
    const { account, state, deps, response, pathname } = ctx;
    if (!EMOJI_MANAGER_ROLES.has(account.role)) throw httpError(403, 'Admin access is required to manage emoji and stickers.');
    const store = state.extras.emoji;
    const isSticker = pathname.startsWith('/api/community/stickers');
    const deleteMatch = pathname.match(/^\/api\/community\/(emoji|stickers)\/([a-z0-9_]{2,32}|\d{1,9})$/);
    if (method(ctx, 'POST') && (pathname === '/api/community/emoji' || pathname === '/api/community/stickers')) {
        const body = await deps.readJson(ctx.request);
        const raw = typeof body.name === 'string' ? body.name.trim() : '';
        const name = isSticker ? raw : raw.toLowerCase();
        if (isSticker ? !cleanText(name, 32) || name.length < 2 : !/^[a-z0-9_]{2,32}$/.test(name)) {
            throw httpError(400, isSticker ? 'Sticker names need 2–32 characters.' : 'Emoji names need 2–32 lowercase letters, numbers or underscores.');
        }
        if (!decodeImage(body.image, isSticker ? MAX_STICKER_BYTES : MAX_EMOJI_BYTES)) {
            throw httpError(400, `Upload a PNG, JPEG, WebP or GIF up to ${isSticker ? '512' : '256'} KB.`);
        }
        const list = isSticker ? store.stickers : store.emoji;
        if (list.length >= (isSticker ? MAX_STICKERS : MAX_EMOJI)) throw httpError(409, `You can have up to ${isSticker ? MAX_STICKERS : MAX_EMOJI} ${isSticker ? 'stickers' : 'emoji'}.`);
        if (!isSticker && list.some(item => item.name === name)) throw httpError(409, `:${name}: already exists.`);
        const item = { name: isSticker ? cleanText(name, 32) : name, image: body.image, by: account.username, createdAt: new Date().toISOString() };
        if (isSticker) item.id = store.nextStickerId++;
        list.push(item);
        try {
            await deps.saveExtras(state);
        } catch (error) {
            list.splice(list.indexOf(item), 1);
            throw error;
        }
        recordAudit(state, { actor: account.username, action: isSticker ? 'sticker.add' : 'emoji.add', target: isSticker ? `#${item.id}` : `:${name}:`, details: item.name });
        deps.sendJson(response, 201, emojiList(state));
        return true;
    }
    if (method(ctx, 'DELETE') && deleteMatch) {
        const stickers = deleteMatch[1] === 'stickers';
        const list = stickers ? store.stickers : store.emoji;
        const index = list.findIndex(item => stickers ? item.id === Number(deleteMatch[2]) : item.name === deleteMatch[2]);
        if (index < 0) throw httpError(404, 'Not found.');
        const [removed] = list.splice(index, 1);
        try {
            await deps.saveExtras(state);
        } catch (error) {
            list.splice(index, 0, removed);
            throw error;
        }
        recordAudit(state, { actor: account.username, action: stickers ? 'sticker.remove' : 'emoji.remove', target: stickers ? `#${removed.id}` : `:${removed.name}:`, details: removed.name });
        deps.sendJson(response, 200, emojiList(state));
        return true;
    }
    return false;
}

function findSticker(state, id) {
    return state.extras.emoji.stickers.find(item => item.id === id) || null;
}

// ---- Link previews, media gallery ----------------------------------------------------------------

async function previewRoute(ctx) {
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/link-preview') return false;
    const { state, deps, response, session } = ctx;
    const url = normalizePreviewUrl(new URL(ctx.request.url, 'http://localhost').searchParams.get('url'));
    if (!url) throw httpError(400, 'That link can’t be previewed.');
    const now = Date.now();
    const recent = (state.previewRate.get(session.userId) || []).filter(time => now - time < 60000);
    const cached = state.linkPreviewCache.get(url);
    if (!cached) {
        if (recent.length >= PREVIEW_RATE_PER_MINUTE) throw httpError(429, 'Too many link previews. Try again in a minute.');
        recent.push(now);
        state.previewRate.set(session.userId, recent);
    }
    const preview = await cachedPreview(state, url, now);
    deps.sendJson(response, 200, { preview });
    return true;
}

function mediaRoute(ctx) {
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/media') return false;
    const { state, deps, response, session } = ctx;
    const params = new URL(ctx.request.url, 'http://localhost').searchParams;
    const channelId = params.get('channel') || '';
    const before = Number(params.get('before') || 0);
    if (!deps.getChannel(state, channelId) || !deps.canAccessChannel(state, channelId, session.userId)
        || !Number.isSafeInteger(before) || before < 0) {
        throw httpError(404, 'Channel not found.');
    }
    const items = deps.getVisibleChannelHistory(state, channelId, session.userId)
        .filter(message => !message.deleted && (message.image || message.sticker) && (!before || message.id < before))
        .sort((a, b) => b.id - a.id);
    const page = items.slice(0, 24).map(message => ({
        id: message.id,
        channelId,
        author: swap.shownNameFor(state, message, session.userId, deps.isStaff?.(state.accounts.get(session.userId)?.role)),
        createdAt: message.createdAt,
        image: message.image || null,
        sticker: message.sticker || null
    }));
    deps.sendJson(response, 200, { items: page, hasMore: items.length > page.length });
    return true;
}

// ---- Watch together -----------------------------------------------------------------------------------

async function watchRoute(ctx) {
    const { state, deps, response, session, account } = ctx;
    if (ctx.pathname !== '/api/watch') return false;
    const params = new URL(ctx.request.url, 'http://localhost').searchParams;
    if (method(ctx, 'GET')) {
        const channelId = params.get('channel') || '';
        if (!deps.canAccessChannel(state, channelId, session.userId)) throw httpError(404, 'Channel not found.');
        const watch = state.watch.get(channelId) || null;
        if (watch && params.get('viewing') === '1') watch.viewers.set(session.userId, Date.now());
        if (watch) {
            for (const [viewer, at] of watch.viewers) if (Date.now() - at > 30000) watch.viewers.delete(viewer);
        }
        deps.sendJson(response, 200, { watch: watchView(watch) });
        return true;
    }
    if (!method(ctx, 'POST')) return false;
    const body = await deps.readJson(ctx.request);
    const channel = deps.getChannel(state, body.channel);
    if (!channel || !deps.canAccessChannel(state, channel.id, session.userId)) throw httpError(404, 'Channel not found.');
    if (channel.id === 'vortex-global') throw httpError(400, 'Watch together isn’t available in #vortex-global.');
    if (deps.accountIsMuted(account) || deps.maintenanceBlocks(state, account)) throw httpError(403, 'You can’t start or control a watch party right now.');
    const now = Date.now();
    const current = state.watch.get(channel.id);
    const canControl = !current || current.startedBy.toLowerCase() === session.userId || STAFF_ROLES.has(account.role) || channel.owner === session.userId;
    const action = body.action;
    if (action === 'start') {
        const videoId = youtubeId(body.url);
        if (!videoId) throw httpError(400, 'Paste a YouTube link.');
        if (current && !canControl) throw httpError(409, `${current.startedBy} is already hosting a watch party here.`);
        const watch = { videoId, startedBy: account.username, paused: false, position: 0, updatedAt: now, version: (current?.version || 0) + 1, viewers: new Map([[session.userId, now]]) };
        state.watch.set(channel.id, watch);
        await postSystem(ctx, channel.id, `${account.username} started a watch party. Open it from the play button at the top of the channel.`);
    } else if (['pause', 'play', 'seek', 'stop'].includes(action)) {
        if (!current) throw httpError(404, 'Nothing is playing here.');
        if (!canControl) throw httpError(403, `Only ${current.startedBy} or staff can control this watch party.`);
        if (action === 'stop') {
            state.watch.delete(channel.id);
        } else {
            const position = action === 'seek' ? Number(body.position) : watchPosition(current, now);
            if (!Number.isFinite(position) || position < 0 || position > 24 * 3600) throw httpError(400, 'Choose a valid time.');
            current.position = position;
            current.paused = action === 'pause' ? true : action === 'play' ? false : current.paused;
            current.updatedAt = now;
            current.version += 1;
        }
    } else {
        throw httpError(400, 'Choose start, play, pause, seek or stop.');
    }
    const audience = channelAudience(state, channel.id);
    liveSend(state, audience, 'watch', { channel: channel.id });
    deps.sendJson(response, 200, { watch: watchView(state.watch.get(channel.id) || null) });
    return true;
}

// ---- Security: 2FA & sessions -------------------------------------------------------------------------

function describeDevice(userAgent) {
    const ua = String(userAgent || '');
    const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
        : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua ? 'Browser' : 'Unknown browser';
    const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
        : /Mac OS X/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
    return os ? `${browser} on ${os}` : browser;
}

async function securityRoute(ctx) {
    const { account, state, deps, response, pathname, session, sessionId } = ctx;
    ensureAccount(account);
    const userId = account.username.toLowerCase();
    if (pathname === '/api/security' && method(ctx, 'GET')) {
        deps.sendJson(response, 200, {
            totpEnabled: Boolean(account.totp?.enabled),
            recoveryCodesLeft: account.totp?.enabled ? account.totp.recoveryHashes?.length || 0 : 0,
            enabledAt: account.totp?.enabledAt || null
        });
        return true;
    }
    if (pathname === '/api/security/sessions' && method(ctx, 'GET')) {
        const sessions = [...state.sessions.entries()]
            .filter(([, item]) => item.userId === userId)
            .map(([id, item]) => ({
                id: publicSessionId(id),
                current: id === sessionId,
                device: describeDevice(item.userAgent),
                createdAt: item.createdAt ? new Date(item.createdAt).toISOString() : null,
                lastSeenAt: new Date(item.lastSeenAt).toISOString()
            }))
            .sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt.localeCompare(a.lastSeenAt));
        deps.sendJson(response, 200, { sessions });
        return true;
    }
    const revokeMatch = pathname.match(/^\/api\/security\/sessions\/([a-f0-9]{20})$/);
    if (revokeMatch && method(ctx, 'DELETE')) {
        const entry = [...state.sessions.entries()].find(([id, item]) => item.userId === userId && publicSessionId(id) === revokeMatch[1]);
        if (!entry) throw httpError(404, 'That session already ended.');
        if (entry[0] === sessionId) throw httpError(400, 'Use Sign out to end this session.');
        state.sessions.delete(entry[0]);
        deps.sendJson(response, 200, { revoked: 1 });
        return true;
    }
    if (pathname === '/api/security/sessions/revoke-others' && method(ctx, 'POST')) {
        let revoked = 0;
        for (const [id, item] of state.sessions) {
            if (item.userId === userId && id !== sessionId) {
                state.sessions.delete(id);
                revoked += 1;
            }
        }
        deps.sendJson(response, 200, { revoked });
        return true;
    }
    if (!method(ctx, 'POST')) return false;
    const body = await deps.readJson(ctx.request);
    if (pathname === '/api/security/totp/setup') {
        if (account.totp?.enabled) throw httpError(409, 'Two-factor authentication is already on.');
        const secret = base32Encode(crypto.randomBytes(20));
        await saveAccount(ctx, account, { totp: { enabled: false, pendingSecret: secret, pendingAt: Date.now() } });
        const label = encodeURIComponent(`Orbit:${account.username}`);
        const uri = `otpauth://totp/${label}?secret=${secret}&issuer=Orbit&algorithm=SHA1&digits=6&period=30`;
        let qr = null;
        try {
            qr = `data:image/svg+xml;base64,${Buffer.from(await require('qrcode').toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })).toString('base64')}`;
        } catch (error) {
            console.error(`Could not draw 2FA QR code: ${error.message}`);
        }
        deps.sendJson(response, 200, { secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, qr });
        return true;
    }
    if (pathname === '/api/security/totp/enable') {
        const pending = account.totp;
        if (!pending?.pendingSecret || pending.enabled || Date.now() - pending.pendingAt > 15 * 60 * 1000) {
            throw httpError(400, 'Start the setup again, then enter the code from your app.');
        }
        const step = verifyTotp(pending.pendingSecret, body.code);
        if (step === null) throw httpError(400, 'That code didn’t match. Make sure your phone’s clock is right and try the newest code.');
        const codes = generateRecoveryCodes();
        await saveAccount(ctx, account, {
            totp: {
                enabled: true,
                secret: pending.pendingSecret,
                lastStep: step,
                enabledAt: new Date().toISOString(),
                recoveryHashes: codes.map(code => hashToken(`recovery:${code}`))
            }
        });
        // Turning on 2FA signs out every other device.
        for (const [id, item] of state.sessions) if (item.userId === userId && id !== sessionId) state.sessions.delete(id);
        deps.sendJson(response, 200, { enabled: true, recoveryCodes: codes });
        return true;
    }
    if (pathname === '/api/security/totp/disable' || pathname === '/api/security/totp/recovery') {
        if (!account.totp?.enabled) throw httpError(400, 'Two-factor authentication is off.');
        const key = `totp-confirm:${userId}`;
        if (!deps.checkAuthLimit(key)) throw httpError(429, 'Too many attempts. Wait 15 minutes and try again.');
        const result = checkSecondFactor(account, body.code);
        if (!result.ok) throw httpError(400, 'That code didn’t work.');
        if (pathname.endsWith('/disable')) {
            await saveAccount(ctx, account, { totp: null });
            deps.sendJson(response, 200, { enabled: false });
        } else {
            const codes = generateRecoveryCodes();
            await saveAccount(ctx, account, { totp: { ...result.changes.totp, recoveryHashes: codes.map(code => hashToken(`recovery:${code}`)) } });
            deps.sendJson(response, 200, { recoveryCodes: codes });
        }
        return true;
    }
    return false;
}

// ---- Push subscriptions ---------------------------------------------------------------------------------

function vapidPublic(state) {
    if (state.pushSender) return 'test-key';
    return vapidKeys(state)?.publicKey || null;
}

async function pushRoute(ctx) {
    const { account, state, deps, response, pathname } = ctx;
    ensureAccount(account);
    if (pathname === '/api/push/key' && method(ctx, 'GET')) {
        deps.sendJson(response, 200, { publicKey: vapidPublic(state) });
        return true;
    }
    if (!method(ctx, 'POST')) return false;
    const body = await deps.readJson(ctx.request);
    if (pathname === '/api/push/subscribe') {
        const subscription = validPushSubscription(body.subscription);
        if (!subscription) throw httpError(400, 'This browser’s push subscription isn’t supported.');
        const list = account.pushSubscriptions.filter(item => item.endpoint !== subscription.endpoint);
        list.push({ ...subscription, createdAt: new Date().toISOString() });
        await saveAccount(ctx, account, { pushSubscriptions: list.slice(-MAX_PUSH_SUBSCRIPTIONS) });
        deps.sendJson(response, 200, { devices: account.pushSubscriptions.length });
        return true;
    }
    if (pathname === '/api/push/unsubscribe') {
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
        await saveAccount(ctx, account, {
            pushSubscriptions: endpoint ? account.pushSubscriptions.filter(item => item.endpoint !== endpoint) : []
        });
        deps.sendJson(response, 200, { devices: account.pushSubscriptions.length });
        return true;
    }
    return false;
}

// ---- Auto-mod settings & audit log --------------------------------------------------------------------------

async function automodRoute(ctx) {
    const { account, state, deps, response } = ctx;
    if (!MANAGER_ROLES.has(account.role)) throw httpError(403, 'Owner or developer access is required.');
    if (ctx.pathname !== '/api/community/automod') return false;
    if (method(ctx, 'GET')) {
        deps.sendJson(response, 200, { automod: state.extras.plus.automod });
        return true;
    }
    if (!method(ctx, 'PUT')) return false;
    const body = await deps.readJson(ctx.request);
    const previous = state.extras.plus.automod;
    const next = validateAutomodSettings(body, previous);
    state.extras.plus.automod = next;
    try {
        await deps.saveExtras(state);
    } catch (error) {
        state.extras.plus.automod = previous;
        throw error;
    }
    const changed = Object.keys(next).filter(key => JSON.stringify(next[key]) !== JSON.stringify(previous[key]));
    recordAudit(state, { actor: account.username, action: 'automod.update', details: changed.join(', ') || 'no changes' });
    deps.sendJson(response, 200, { automod: next });
    return true;
}

// Ghosting stays between the person who did it and the site's owner.
function canSeeAudit(state, account, item) {
    if (item.action !== 'member.ghost' && item.action !== 'member.unghost') return true;
    const actor = String(item.actor).toLowerCase();
    const viewer = account.username.toLowerCase();
    return actor === viewer || features.readsGhosts(viewer);
}

function auditRoute(ctx) {
    const { account, state, deps, response } = ctx;
    if (!MANAGER_ROLES.has(account.role)) throw httpError(403, 'Owner or developer access is required.');
    if (!method(ctx, 'GET') || ctx.pathname !== '/api/community/audit') return false;
    const params = new URL(ctx.request.url, 'http://localhost').searchParams;
    const query = (params.get('q') || '').trim().toLowerCase().slice(0, 60);
    const action = (params.get('action') || '').trim();
    const visible = state.extras.audit.items.filter(item => canSeeAudit(state, account, item));
    const items = [...visible].reverse()
        .filter(item => !action || item.action.startsWith(action))
        .filter(item => !query || `${item.actor} ${item.target || ''} ${item.details} ${item.action}`.toLowerCase().includes(query))
        .slice(0, 200);
    deps.sendJson(response, 200, { items, total: visible.length });
    return true;
}

module.exports = {
    lastHoliday,
    quietNow,
    previewText,
    allMemberCustomRoles,
    STAFF_CHANNEL_ID,
    STAFF_PRIVATE_CHANNEL_ID,
    STAFF_PRIVATE_ROLES,
    decorationLocked,
    equippedForDecoration,
    INVITE_XP,
    INVITE_CREDIT_MESSAGES,
    MAX_GROUP_MEMBERS,
    FORUM_CHANNEL_ID,
    SHOP_ITEMS,
    inHolidaySeason,
    ACHIEVEMENTS,
    DEFAULT_ROLES,
    DEFAULT_FORUM_TAGS,
    attach,
    normalizeExtras,
    ensureAccount,
    profileFields,
    directoryFields,
    evaluateAchievements,
    spendableXp,
    hasUnlimitedXp,
    buyItem,
    equipItem,
    claimDaily,
    dailyStatus,
    mentionsAccount,
    mentionedRoleIds,
    base32Encode,
    base32Decode,
    totpCode,
    verifyTotp,
    checkSecondFactor,
    createPendingTotp,
    automodCheck,
    containsBlockedWord,
    recordAudit,
    canSeeAudit,
    isPrivateAddress,
    parsePreview,
    fetchLinkPreview,
    youtubeId,
    validPushSubscription,
    findSticker,
    progressAfterMessage,
    afterChannelMessage,
    afterDirectMessage,
    creditInvite,
    applyInvite,
    notifyChanges,
    liveSend,
    pushToAccount,
    queueKudos,
    queueWarning,
    queueXpGift,
    giftView,
    channelAudience,
    shutdown,
    publicSessionId,
    describeDevice,
    handlePublic,
    handle
};
