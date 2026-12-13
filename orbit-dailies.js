'use strict';

// Events calendar: a fresh daily event every UTC day and a bigger weekly event
// every week, picked automatically from a rotating pool. Members take part just
// by chatting; when the community hits the goal (or the event ends) everyone who
// joined in gets XP. Nothing here needs a developer to run it — the scheduler
// rotates and pays out on its own.
//
// Shared state lives in extras.plus.calendar (saved with the other extras).

const crypto = require('node:crypto');
const features = require('./features.js');

const GENERAL_CHANNEL = 'general';
// How often a running event nudges the live panel while progress climbs.
const PROGRESS_PING_STEPS = 40;

// Each template describes one event. `measure` decides what counts:
//   'messages' — total messages the community sends,
//   'members'  — how many different members join in,
//   'xp'       — no goal; message XP is multiplied for the whole window.
// `base`/`per`/`min`/`max` turn the live member count into a fair goal, so a
// small server and a big one both get something reachable.
const DAILY_POOL = [
    {
        key: 'chatterbox', type: 'messages', emoji: '🗨️', title: 'Chatterbox',
        blurb: 'Keep the chat buzzing — every message counts toward the goal.',
        base: 120, per: 12, min: 120, max: 1500, reward: 150
    },
    {
        key: 'double-xp', type: 'xp', emoji: '⚡', title: 'Double XP Day',
        blurb: 'Every message earns double XP all day. Just chat to cash in.',
        multiplier: 2, reward: 100
    },
    {
        key: 'roll-call', type: 'members', emoji: '🙋', title: 'Roll Call',
        blurb: 'Get the whole community talking — different members joining in count.',
        base: 6, per: 0.4, min: 6, max: 80, reward: 160
    },
    {
        key: 'marathon', type: 'messages', emoji: '🏃', title: 'Message Marathon',
        blurb: 'A big day of chatting. Help pile up the messages before midnight.',
        base: 250, per: 22, min: 250, max: 3000, reward: 260
    },
    {
        key: 'happy-hours', type: 'xp', emoji: '🌟', title: 'Happy Hours',
        blurb: 'Double XP on every message today. Hang out and level up faster.',
        multiplier: 2, reward: 120
    },
    {
        key: 'block-party', type: 'members', emoji: '🎉', title: 'Block Party',
        blurb: 'The more faces the better — invite people and get everyone chatting.',
        base: 10, per: 0.6, min: 10, max: 120, reward: 220
    }
];

// Weekly events are the bigger, Monday-to-Monday version.
const WEEKLY_POOL = [
    {
        key: 'community-goal', type: 'messages', emoji: '🏆', title: 'Community Goal',
        blurb: 'One huge target for the whole week. Every message gets us closer.',
        base: 1500, per: 180, min: 1500, max: 40000, reward: 600
    },
    {
        key: 'double-xp-week', type: 'xp', emoji: '⚡', title: 'Double XP Week',
        blurb: 'Double XP on every message, all week long.',
        multiplier: 2, reward: 400
    },
    {
        key: 'everyone-in', type: 'members', emoji: '🤝', title: 'Everyone In',
        blurb: 'See how much of the community we can get talking this week.',
        base: 15, per: 0.8, min: 15, max: 300, reward: 500
    },
    {
        key: 'message-mountain', type: 'messages', emoji: '⛰️', title: 'Message Mountain',
        blurb: 'Climb a mountain of messages together before the week is out.',
        base: 3000, per: 320, min: 3000, max: 60000, reward: 750
    }
];

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
}

function userId(account) {
    return account.username.toLowerCase();
}

// ---- Attach / state ---------------------------------------------------------------

function attach(state, deps) {
    state.calendarDeps = deps;
}

function deps(state) {
    return state.calendarDeps;
}

function calendarState(state) {
    const calendar = state.extras.plus.calendar ||= {};
    if (calendar.daily !== undefined && !plainObject(calendar.daily)) calendar.daily = null;
    if (calendar.weekly !== undefined && !plainObject(calendar.weekly)) calendar.weekly = null;
    if (calendar.daily === undefined) calendar.daily = null;
    if (calendar.weekly === undefined) calendar.weekly = null;
    return calendar;
}

function memberCount(state) {
    let count = 0;
    for (const account of state.accounts.values()) {
        if (!account.banned) count += 1;
    }
    return count;
}

function goalFor(template, state) {
    if (template.type === 'xp') return 0;
    const raw = template.base + template.per * memberCount(state);
    return Math.max(template.min, Math.min(template.max, Math.round(raw)));
}

// Which template this slot shows, chosen by the calendar date so it's steady and
// predictable (the same day always lands on the same event).
function pickTemplate(pool, index) {
    const safe = ((index % pool.length) + pool.length) % pool.length;
    return pool[safe];
}

function dayIndex(now) {
    return Math.floor(now / 86400000);
}

function weekIndex(now) {
    // Days since a Monday, divided into weeks (epoch day 0 was a Thursday).
    return Math.floor((dayIndex(now) + 3) / 7);
}

function dayBounds(now) {
    const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    return { startsAt: start, endsAt: start + 86400000 };
}

function weekBounds(now) {
    const dayStart = dayBounds(now).startsAt;
    const weekday = new Date(dayStart).getUTCDay() || 7; // Monday = 1 … Sunday = 7
    const start = dayStart - (weekday - 1) * 86400000;
    return { startsAt: start, endsAt: start + 7 * 86400000 };
}

// ---- Rotation ---------------------------------------------------------------------

function makeEvent(template, slot, key, bounds, state) {
    return {
        id: crypto.randomBytes(6).toString('hex'),
        slot,
        key,
        type: template.type,
        template: template.key,
        emoji: template.emoji,
        title: template.title,
        blurb: template.blurb,
        multiplier: template.type === 'xp' ? (template.multiplier || 2) : 1,
        goal: goalFor(template, state),
        progress: 0,
        contributors: {},
        reward: template.reward,
        status: 'active',
        startsAt: new Date(bounds.startsAt).toISOString(),
        endsAt: new Date(bounds.endsAt).toISOString(),
        completedAt: null,
        rewardedCount: 0
    };
}

function announce(state, event, kind) {
    const d = deps(state);
    if (!d?.postChannelMessage) return;
    const slot = event.slot === 'weekly' ? 'This week' : 'Today';
    let text;
    if (kind === 'start') {
        const goal = event.type === 'xp'
            ? `${event.multiplier}× XP on every message`
            : event.type === 'members'
                ? `get ${event.goal} different members chatting`
                : `send ${event.goal.toLocaleString()} messages as a community`;
        text = `${event.emoji} ${slot}'s ${event.slot} event: **${event.title}** — ${goal} for **${event.reward} XP** each. ${event.blurb}`;
    } else if (kind === 'complete') {
        text = `${event.emoji} ${event.title} complete! ${event.rewardedCount} member${event.rewardedCount === 1 ? '' : 's'} earned **${event.reward} XP**. 🎉`;
    } else {
        return;
    }
    d.postChannelMessage(state, GENERAL_CHANNEL, 'System', text, 'system').catch(() => {});
}

function broadcast(state) {
    deps(state)?.liveSend?.(state, null, 'calendar', publicView(state));
}

function giftXp(state, account, amount, note) {
    const d = deps(state);
    const gift = d.queueXpGift(state, account, { amount, from: 'Community event', note });
    d.liveSend(state, [userId(account)], 'xpGift', gift);
    return gift;
}

// Pay everyone who took part. `amount` lets expiring goal events hand out a
// smaller consolation than a clean completion.
function payOut(state, event, amount) {
    const rewarded = [];
    for (const id of Object.keys(event.contributors || {})) {
        const member = state.accounts.get(id);
        if (!member || member.banned) continue;
        giftXp(state, member, amount, `${event.title} (${event.slot} event)`);
        rewarded.push(id);
    }
    event.rewardedCount = rewarded.length;
    if (rewarded.length) {
        deps(state).saveAccountsNow(rewarded).catch(error => console.error(`Could not save event rewards: ${error.message}`));
    }
    return rewarded.length;
}

function completeEvent(state, event) {
    event.status = 'complete';
    event.completedAt = new Date().toISOString();
    payOut(state, event, event.reward);
    state.extrasDirty = true;
    announce(state, event, 'complete');
    broadcast(state);
}

// Called when an event's window closes without the goal being met.
function closeExpired(state, event) {
    if (event.status !== 'active') return;
    const hadGoal = event.type !== 'xp' && event.goal > 0;
    // XP days: everyone who chatted gets the full reward for taking part.
    // Goal events that fell short: half, as a thank-you for trying.
    const amount = hadGoal ? Math.max(1, Math.floor(event.reward / 2)) : event.reward;
    const rewarded = payOut(state, event, amount);
    event.status = 'expired';
    event.completedAt = new Date().toISOString();
    state.extrasDirty = true;
    if (rewarded) {
        const d = deps(state);
        const note = event.type === 'xp'
            ? `${event.emoji} ${event.title} wrapped up — ${rewarded} member${rewarded === 1 ? '' : 's'} earned ${amount} XP for joining in.`
            : `${event.emoji} ${event.title} ended at ${event.progress.toLocaleString()}/${event.goal.toLocaleString()}. ${rewarded} member${rewarded === 1 ? '' : 's'} earned ${amount} XP for helping out.`;
        d?.postChannelMessage?.(state, GENERAL_CHANNEL, 'System', note, 'system').catch(() => {});
    }
}

// The heart of the system, run by the scheduler. Rotates each slot when its
// calendar period changes and settles the event that just ended.
function tick(state, now = Date.now()) {
    const calendar = calendarState(state);
    // A paused calendar starts no events and gives no XP boosts (tests use this to keep XP exact).
    if (calendar.paused) return false;
    let changed = false;

    const daily = calendar.daily;
    const dayId = dayIndex(now);
    const todayKey = features.dayKey(now, 'UTC');
    if (!daily || daily.key !== todayKey) {
        if (daily && daily.status === 'active') closeExpired(state, daily);
        const template = pickTemplate(DAILY_POOL, dayId);
        const event = makeEvent(template, 'daily', todayKey, dayBounds(now), state);
        calendar.daily = event;
        changed = true;
        // Announce a genuinely new day's event. The very first time the server
        // ever sets one up (no previous event), stay quiet so we don't post into
        // chat on a fresh boot or an empty history.
        if (daily) announce(state, event, 'start');
    }

    const weekly = calendar.weekly;
    const weekId = weekIndex(now);
    const thisWeekKey = features.weekKey(now);
    if (!weekly || weekly.key !== thisWeekKey) {
        if (weekly && weekly.status === 'active') closeExpired(state, weekly);
        const template = pickTemplate(WEEKLY_POOL, weekId);
        const event = makeEvent(template, 'weekly', thisWeekKey, weekBounds(now), state);
        calendar.weekly = event;
        changed = true;
        if (weekly) announce(state, event, 'start');
    }

    if (changed) {
        state.extrasDirty = true;
        broadcast(state);
    }
    return changed;
}

// ---- Hooks ------------------------------------------------------------------------

// The multiplier message XP is multiplied by while XP events run (daily × weekly,
// capped so it never runs away).
function messageXpMultiplier(state, now = Date.now()) {
    const calendar = calendarState(state);
    if (calendar.paused) return 1;
    let multiplier = 1;
    for (const event of [calendar.daily, calendar.weekly]) {
        if (event && event.type === 'xp' && event.status === 'active'
            && Date.parse(event.endsAt) > now && Date.parse(event.startsAt) <= now) {
            multiplier *= event.multiplier || 1;
        }
    }
    return Math.min(multiplier, 5);
}

function recordOnEvent(state, event, id, now) {
    if (!event || event.status !== 'active') return false;
    if (Date.parse(event.endsAt) <= now || Date.parse(event.startsAt) > now) return false;
    const had = Object.prototype.hasOwnProperty.call(event.contributors, id);
    event.contributors[id] = (event.contributors[id] || 0) + 1;
    if (event.type === 'members') {
        if (!had) event.progress = Object.keys(event.contributors).length;
    } else {
        // 'messages' and 'xp' both track total messages for the progress bar.
        event.progress = (event.progress || 0) + 1;
    }
    if (event.type !== 'xp' && event.goal > 0 && event.progress >= event.goal) {
        completeEvent(state, event);
        return true;
    }
    return false;
}

// Count one channel message toward both active events. Returns true if either
// event's live panel should refresh now.
function recordMessage(state, account, now = Date.now()) {
    if (!account || account.banned) return;
    const calendar = calendarState(state);
    const id = userId(account);
    let completed = false;
    let ping = false;
    for (const event of [calendar.daily, calendar.weekly]) {
        if (!event || event.status !== 'active') continue;
        const before = event.progress;
        const done = recordOnEvent(state, event, id, now);
        completed = completed || done;
        if (!done && event.progress !== before) {
            state.extrasDirty = true;
            const step = Math.max(1, Math.floor((event.goal || PROGRESS_PING_STEPS) / PROGRESS_PING_STEPS));
            if (event.type === 'xp' || event.progress % step === 0) ping = true;
        }
    }
    if (ping && !completed) broadcast(state);
}

// ---- Views ------------------------------------------------------------------------

function topContributors(state, event, limit = 5) {
    return Object.entries(event.contributors || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([id, count]) => {
            const account = state.accounts.get(id);
            return account ? { username: account.username, count } : null;
        })
        .filter(Boolean);
}

function eventView(state, event, account) {
    if (!event) return null;
    const id = account ? userId(account) : null;
    return {
        id: event.id,
        slot: event.slot,
        type: event.type,
        emoji: event.emoji,
        title: event.title,
        blurb: event.blurb,
        multiplier: event.multiplier,
        goal: event.goal,
        progress: event.progress,
        reward: event.reward,
        status: event.status,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        participants: Object.keys(event.contributors || {}).length,
        yourContribution: id ? (event.contributors?.[id] || 0) : 0,
        joined: id ? Object.prototype.hasOwnProperty.call(event.contributors || {}, id) : false,
        top: topContributors(state, event)
    };
}

function publicView(state, account = null) {
    const calendar = calendarState(state);
    return {
        daily: eventView(state, calendar.daily, account),
        weekly: eventView(state, calendar.weekly, account)
    };
}

// ---- Routes -----------------------------------------------------------------------

async function handle(ctx) {
    const { pathname, request, state, account } = ctx;
    if (!pathname.startsWith('/api/calendar')) return false;
    const d = ctx.deps;
    try {
        if (pathname === '/api/calendar' && request.method === 'GET') {
            d.sendJson(ctx.response, 200, publicView(state, account));
            return true;
        }
        // Developers can jump the daily event to the next one in the pool, handy
        // for trying them out.
        if (pathname === '/api/calendar/skip' && request.method === 'POST') {
            if (account.role !== 'developer') throw httpError(403, 'Only developers can skip events.');
            const calendar = calendarState(state);
            const current = calendar.daily;
            if (current && current.status === 'active') closeExpired(state, current);
            const currentIndex = DAILY_POOL.findIndex(template => template.key === current?.template);
            const template = pickTemplate(DAILY_POOL, (currentIndex < 0 ? 0 : currentIndex) + 1);
            const now = Date.now();
            const event = makeEvent(template, 'daily', features.dayKey(now, 'UTC'), dayBounds(now), state);
            calendar.daily = event;
            state.extrasDirty = true;
            announce(state, event, 'start');
            broadcast(state);
            await d.saveExtras(state).catch(() => {});
            d.sendJson(ctx.response, 200, publicView(state, account));
            return true;
        }
    } catch (error) {
        if (!error.statusCode) console.error(`${pathname} failed: ${error.stack || error.message}`);
        d.sendJson(ctx.response, error.statusCode || 500, {
            error: error.statusCode ? error.message : 'Something went wrong. Please try again.'
        });
        return true;
    }
    d.sendJson(ctx.response, 404, { error: 'Not found.' });
    return true;
}

module.exports = {
    attach,
    handle,
    tick,
    recordMessage,
    messageXpMultiplier,
    publicView,
    calendarState,
    DAILY_POOL,
    WEEKLY_POOL
};
