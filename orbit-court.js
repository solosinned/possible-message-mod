'use strict';

// ---- Court ---------------------------------------------------------------------------
// When staff warn, mute or time out someone, that person is offered a court
// hearing. If they take it, every online staff member and Judge gets a pop-up to join a
// private courtroom channel where the case is argued. A Judge (or a staff member who
// didn't take the action) rules: upheld keeps the punishment, overturned undoes it.

const crypto = require('node:crypto');

// Not for ghosting: the member isn't supposed to know about it.
const COURT_ACTIONS = new Set(['warn', 'mute', 'timeout']);
const OFFER_MS = 10 * 60000;
const MAX_CASES = 200;
const MAX_COURTROOMS = 40;
// After the first person joins, court starts on its own this long later even if
// not everyone who was called has answered.
const JOIN_WINDOW_MS = 60000;
const ACTION_WORDS = { warn: 'warning', mute: 'mute', timeout: 'timeout', ghost: 'ghost' };
// Losing a case can be appealed once, within a day, to the Supreme Court: the owner,
// co-owners, managers and admins.
const APPEAL_MS = 24 * 60 * 60000;
const SUPREME_ROLES = new Set(['developer', 'owner', 'coowner', 'manager', 'admin']);

function courtStore(state) {
    const plus = state.extras.plus;
    if (!plus.court || typeof plus.court !== 'object' || Array.isArray(plus.court)) plus.court = {};
    const court = plus.court;
    if (!Array.isArray(court.cases)) court.cases = [];
    if (!Number.isSafeInteger(court.nextId) || court.nextId < 1) {
        court.nextId = Math.max(1, ...court.cases.map(item => (Number(item.id) || 0) + 1));
    }
    return court;
}

function saveCourt(state) {
    state.extrasDirty = true;
    if (state.plusDeps?.saveExtras) {
        state.plusDeps.saveExtras(state).catch(error => console.error(`Could not save court cases: ${error.message}`));
    }
}

function expireOffers(state, now = Date.now()) {
    for (const item of courtStore(state).cases) {
        if (item.status === 'offered' && Date.parse(item.createdAt) + OFFER_MS < now) item.status = 'expired';
    }
}

function findCase(state, id) {
    return courtStore(state).cases.find(item => item.id === Number(id)) || null;
}

// Judges and staff (except the person on trial and the one who took the action) can rule.
function canRule(deps, account, item) {
    if (!account || item.status !== 'open') return false;
    const userId = account.username.toLowerCase();
    if (userId === item.defendantId) return false;
    if (account.role === 'developer') return true;
    if (userId === String(item.actor).toLowerCase()) return false;
    if (item.supreme) return SUPREME_ROLES.has(account.role) && userId !== String(item.firstJudge || '').toLowerCase();
    return account.role === 'judge' || deps.isStaff(account.role);
}

// Can sit on this case at all (be called, join, see it in the list).
function canHear(deps, account, item) {
    if (!account) return false;
    if (item.supreme) return SUPREME_ROLES.has(account.role);
    return account.role === 'judge' || deps.isStaff(account.role);
}

function canAppeal(item, viewer, now = Date.now()) {
    return Boolean(viewer) && viewer.username.toLowerCase() === item.defendantId
        && item.status === 'closed' && item.verdict === 'upheld' && !item.supreme && !item.appealedTo
        && Date.parse(item.closedAt) + APPEAL_MS > now;
}

function caseView(deps, item, viewer = null) {
    return {
        id: item.id,
        defendant: item.defendant,
        action: item.action,
        actionWord: ACTION_WORDS[item.action] || item.action,
        actor: item.actor,
        reason: item.reason,
        minutes: item.minutes ?? null,
        status: item.status,
        createdAt: item.createdAt,
        expiresAt: item.status === 'offered' ? new Date(Date.parse(item.createdAt) + OFFER_MS).toISOString() : null,
        channelId: item.channelId || null,
        joined: [...(item.joined || [])],
        verdict: item.verdict || null,
        inSession: Boolean(item.sessionStartedAt),
        sessionStartedAt: item.sessionStartedAt || null,
        waitingOn: item.status === 'open' && !item.sessionStartedAt
            ? (item.called || []).filter(id => !(item.answered || []).includes(id)).length : 0,
        ruledBy: item.ruledBy || null,
        closedAt: item.closedAt || null,
        canRule: viewer ? canRule(deps, viewer, item) : false,
        supreme: Boolean(item.supreme),
        appealOf: item.appealOf || null,
        appealedTo: item.appealedTo || null,
        firstJudge: item.firstJudge || null,
        canAppeal: canAppeal(item, viewer),
        appealUntil: item.status === 'closed' && item.verdict === 'upheld' && !item.supreme && item.closedAt
            ? new Date(Date.parse(item.closedAt) + APPEAL_MS).toISOString() : null,
        inCourt: viewer ? Boolean(item.joined?.includes(viewer.username)) || viewer.username.toLowerCase() === item.defendantId : false
    };
}

// "10 minute", "1 hour", "7 day": used before the word, as in "a 10 minute mute".
function durationText(minutes) {
    if (!Number.isInteger(minutes)) return '';
    if (minutes % 1440 === 0) return `${minutes / 1440} day`;
    if (minutes % 60 === 0) return `${minutes / 60} hour`;
    return `${minutes} minute`;
}

// Each person gets their own view (who can rule differs).
function sendCase(state, deps, userIds, event, item) {
    for (const userId of new Set(userIds)) {
        deps.liveSend(state, [userId], event, caseView(deps, item, state.accounts.get(userId) || null));
    }
}

function chargeText(item) {
    const word = ACTION_WORDS[item.action] || item.action;
    const length = durationText(item.minutes);
    return `${length ? `${length} ` : ''}${word} from ${item.actor}`;
}

// Called after a staff action is saved. Offers the person a hearing.
function offerCourt(state, deps, { actor, target, action, reason, minutes, warningAt }) {
    if (!COURT_ACTIONS.has(action) || !target || target.banned) return null;
    const defendantId = target.username.toLowerCase();
    if (defendantId === String(actor.username).toLowerCase()) return null;
    const court = courtStore(state);
    expireOffers(state);
    // One hearing at a time: a newer action replaces an unanswered offer.
    if (court.cases.some(item => item.defendantId === defendantId && item.status === 'open')) return null;
    for (const item of court.cases) {
        if (item.defendantId === defendantId && item.status === 'offered') item.status = 'expired';
    }
    const item = {
        id: court.nextId++,
        defendant: target.username,
        defendantId,
        action,
        actor: actor.username,
        reason: String(reason || '').trim().slice(0, 240),
        minutes: Number.isInteger(minutes) ? minutes : null,
        warningAt: warningAt || null,
        status: 'offered',
        createdAt: new Date().toISOString(),
        channelId: null,
        joined: [],
        verdict: null
    };
    court.cases.push(item);
    if (court.cases.length > MAX_CASES) court.cases.splice(0, court.cases.length - MAX_CASES);
    saveCourt(state);
    deps.liveSend(state, [defendantId], 'courtOffer', caseView(deps, item, target));
    return item;
}

function courtAudience(state, deps, item = null) {
    return [...state.accounts.values()]
        .filter(account => !account.banned && (item?.supreme ? SUPREME_ROLES.has(account.role) : account.role === 'judge' || deps.isStaff(account.role)))
        .map(account => account.username.toLowerCase());
}

function isCourtChannel(channel) {
    return Boolean(channel?.court);
}

// A fresh private channel for the hearing. Old closed courtrooms are reused so they
// never pile up.
async function openCourtroom(state, deps, item) {
    const rooms = [...state.privateChannels.values()].filter(isCourtChannel);
    let channel = null;
    if (rooms.length >= MAX_COURTROOMS) {
        channel = rooms.filter(room => room.court.closed)
            .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0] || null;
        if (!channel) {
            const error = new Error('Every courtroom is busy right now. Try again later.');
            error.statusCode = 503;
            throw error;
        }
    }
    const removedMessages = [];
    if (channel) {
        for (const message of state.messages.get(channel.id) || []) removedMessages.push({ channelId: channel.id, id: message.id });
        state.messages.set(channel.id, []);
    } else {
        const id = `private-${crypto.randomBytes(6).toString('hex')}`;
        channel = { id };
        state.privateChannels.set(id, channel);
        state.messages.set(id, []);
        state.messageRevisions.set(id, 1);
        state.typing.set(id, new Map());
    }
    Object.assign(channel, {
        name: item.supreme ? `supreme-court-${item.id}` : `court-${item.id}`,
        topic: `${item.defendant} vs. their ${chargeText(item)}`,
        owner: null,
        members: [item.defendantId],
        court: { caseId: item.id, closed: false },
        createdAt: new Date().toISOString()
    });
    delete channel.inviteCode;
    await deps.saveMessages(state, { privateChannels: [channel], removedMessages });
    return channel;
}

async function systemMessage(state, deps, channelId, text) {
    try {
        await deps.postChannelMessage(state, channelId, 'System', text, 'system');
    } catch (error) {
        console.error(`Could not post court message: ${error.message}`);
    }
}

// Undo the punishment when a case is overturned.
function undoAction(target, item) {
    if (item.action === 'mute') target.muteUntil = null;
    else if (item.action === 'timeout') target.mutedUntil = null;
    else if (item.action === 'ghost') {
        target.ghosted = false;
        target.ghostedUntil = null;
    } else if (item.action === 'warn' && Array.isArray(target.warnings)) {
        const index = target.warnings.findIndex(warning => warning.createdAt === item.warningAt && warning.by === item.actor);
        if (index !== -1) target.warnings.splice(index, 1);
    }
}

// Court starts once everyone who was called has answered (and at least one joined),
// when someone presses Start now, or a minute after the first person joined.
async function startSession(state, deps, item) {
    if (item.status !== 'open' || item.sessionStartedAt) return false;
    item.sessionStartedAt = new Date().toISOString();
    saveCourt(state);
    const channel = state.privateChannels.get(item.channelId);
    if (channel) {
        await systemMessage(state, deps, channel.id, `🔨 ${item.supreme ? 'THE SUPREME COURT' : 'COURT'} IS IN SESSION. ${item.defendant} vs. their ${chargeText(item)}. Present: ${item.joined.join(', ') || 'nobody yet'}.`);
        sendCase(state, deps, channel.members, 'courtSession', item);
    }
    return true;
}

async function maybeStartSession(state, deps, item) {
    if (!item.joined.length) return false;
    const pending = (item.called || []).filter(id => !(item.answered || []).includes(id));
    if (pending.length) return false;
    return startSession(state, deps, item);
}

function scheduleSessionStart(state, deps, item) {
    if (item.sessionTimer || item.sessionStartedAt) return;
    const timer = setTimeout(() => {
        const current = findCase(state, item.id);
        if (current && current.joined.length) {
            startSession(state, deps, current).catch(error => console.error(`Could not start court: ${error.message}`));
        }
    }, state.courtJoinWindowMs ?? JOIN_WINDOW_MS);
    timer.unref?.();
    // Not saved with the case (timers can't be).
    Object.defineProperty(item, 'sessionTimer', { value: timer, enumerable: false, configurable: true });
}

function httpError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// Handles /api/court/*. Returns true when it answered.
async function handleCourtRoute(ctx) {
    const { request, response, pathname, state, session, account, deps } = ctx;
    if (!pathname.startsWith('/api/court')) return false;
    const userId = session.userId;
    const courtMember = account.role === 'judge' || deps.isStaff(account.role);
    expireOffers(state);
    const court = courtStore(state);
    try {
        if (request.method === 'GET' && pathname === '/api/court') {
            const offer = [...court.cases].reverse().find(item => item.defendantId === userId && item.status === 'offered') || null;
            const mine = [...court.cases].reverse().find(item => item.defendantId === userId && item.status === 'open') || null;
            const appealable = [...court.cases].reverse().find(item => canAppeal(item, account)) || null;
            // A case you turned down but could still change your mind on (as long as
            // you haven't got one open), plus your own past cases for your record.
            const hasOpen = Boolean(mine);
            const declined = hasOpen ? null : [...court.cases].reverse().find(item => item.defendantId === userId && item.status === 'declined') || null;
            const history = [...court.cases].reverse()
                .filter(item => item.defendantId === userId && item.status !== 'offered')
                .slice(0, 40)
                .map(item => caseView(deps, item, account));
            const payload = {
                offer: offer ? caseView(deps, offer, account) : null,
                myCase: mine ? caseView(deps, mine, account) : null,
                appealable: appealable ? caseView(deps, appealable, account) : null,
                declined: declined ? caseView(deps, declined, account) : null,
                history,
                courtMember,
                supremeMember: SUPREME_ROLES.has(account.role)
            };
            if (courtMember) {
                payload.calls = court.cases.filter(item => item.status === 'open' && item.defendantId !== userId && !item.joined.includes(account.username) && canHear(deps, account, item))
                    .map(item => caseView(deps, item, account));
                payload.cases = [...court.cases].reverse().slice(0, 60).map(item => caseView(deps, item, account));
            }
            deps.sendJson(response, 200, payload);
            return true;
        }
        if (request.method === 'GET' && pathname === '/api/court/log') {
            if (!courtMember) throw httpError(403, 'Only staff and Judges can see staff actions.');
            const items = [...state.extras.audit.items].reverse()
                .filter(item => deps.canSeeAudit(state, account, item))
                .filter(item => /^member\.(warn|mute|unmute|timeout|untimeout|ghost|unghost|ban|unban|role)$/.test(item.action) || item.action.startsWith('court.'))
                .slice(0, 150);
            deps.sendJson(response, 200, { items });
            return true;
        }
        const match = /^\/api\/court\/(\d{1,9})\/(accept|decline|join|pass|start|rule|appeal)$/.exec(pathname);
        if (!match || request.method !== 'POST') return false;
        const item = findCase(state, match[1]);
        if (!item) throw httpError(404, 'That case no longer exists.');
        const step = match[2];
        if (step === 'appeal') {
            if (item.defendantId !== userId) throw httpError(403, 'Only the person this happened to can appeal.');
            if (!canAppeal(item, account)) {
                throw httpError(409, item.supreme ? 'The Supreme Court’s ruling is final.'
                    : item.appealedTo ? 'You already appealed this case.'
                        : item.verdict !== 'upheld' ? 'Only a case you lost can be appealed.'
                            : 'The time to appeal this case has run out.');
            }
            if (court.cases.some(entry => entry.defendantId === userId && entry.status === 'open')) throw httpError(409, 'You already have a case open.');
            const appeal = {
                id: court.nextId++,
                defendant: item.defendant,
                defendantId: item.defendantId,
                action: item.action,
                actor: item.actor,
                reason: item.reason,
                minutes: item.minutes,
                warningAt: item.warningAt,
                status: 'open',
                createdAt: new Date().toISOString(),
                channelId: null,
                joined: [],
                verdict: null,
                supreme: true,
                appealOf: item.id,
                firstJudge: item.ruledBy
            };
            const channel = await openCourtroom(state, deps, appeal);
            appeal.channelId = channel.id;
            appeal.openedAt = appeal.createdAt;
            item.appealedTo = appeal.id;
            court.cases.push(appeal);
            if (court.cases.length > MAX_CASES) court.cases.splice(0, court.cases.length - MAX_CASES);
            const called = courtAudience(state, deps, appeal).filter(id => id !== userId && id !== String(item.ruledBy || '').toLowerCase());
            appeal.called = called.filter(id => deps.isOnline(state, id));
            appeal.answered = [];
            saveCourt(state);
            deps.recordAudit(state, { actor: account.username, action: 'court.appeal', target: account.username, details: `Case #${item.id} → Supreme Court #${appeal.id}: ${chargeText(item)}` });
            await systemMessage(state, deps, channel.id,
                `🏛️ The Supreme Court has been called. ${item.defendant} is appealing case #${item.id} (a ${chargeText(item)}), which ${item.ruledBy} upheld. The owner and senior staff are being asked to join. This ruling is final.`);
            sendCase(state, deps, called, 'courtCall', appeal);
            deps.sendJson(response, 200, { case: caseView(deps, appeal, account), channel: channel.id });
            return true;
        }
        if (step === 'accept' || step === 'decline') {
            if (item.defendantId !== userId) throw httpError(403, 'Only the person this happened to can answer.');
            // You can accept an offer, or change your mind and accept one you declined.
            const acceptable = item.status === 'offered' || (step === 'accept' && item.status === 'declined');
            if (!acceptable) throw httpError(409, item.status === 'expired' ? 'This court offer expired.'
                : item.status === 'declined' ? 'You already declined this.' : 'You already answered this.');
            if (step === 'decline') {
                item.status = 'declined';
                saveCourt(state);
                deps.sendJson(response, 200, { case: caseView(deps, item, account) });
                return true;
            }
            if (court.cases.some(entry => entry.defendantId === userId && entry.status === 'open')) throw httpError(409, 'You already have a case open.');
            const channel = await openCourtroom(state, deps, item);
            item.status = 'open';
            item.channelId = channel.id;
            item.openedAt = new Date().toISOString();
            saveCourt(state);
            deps.recordAudit(state, { actor: account.username, action: 'court.open', target: account.username, details: `Case #${item.id}: ${chargeText(item)}` });
            await systemMessage(state, deps, channel.id,
                `⚖️ Court has been called. ${item.defendant} is appealing a ${chargeText(item)}.${item.reason ? ` Reason given: “${item.reason}”.` : ''} Staff and Judges are being asked to join.`);
            // Only people online right now are waited on.
            const called = courtAudience(state, deps).filter(id => id !== userId);
            item.called = called.filter(id => deps.isOnline(state, id));
            item.answered = [];
            saveCourt(state);
            sendCase(state, deps, called, 'courtCall', item);
            deps.sendJson(response, 200, { case: caseView(deps, item, account), channel: channel.id });
            return true;
        }
        if (step === 'join') {
            if (!canHear(deps, account, item)) throw httpError(403, item.supreme ? 'Only the owner and senior staff sit on the Supreme Court.' : 'Only staff and Judges can join court.');
            if (item.status !== 'open') throw httpError(409, 'This case is closed.');
            if (item.defendantId === userId) throw httpError(400, 'You’re already in your own case.');
            const channel = state.privateChannels.get(item.channelId);
            if (!channel) throw httpError(404, 'The courtroom is gone.');
            if (!channel.members.includes(userId)) {
                channel.members.push(userId);
                item.joined.push(account.username);
                if (!Array.isArray(item.answered)) item.answered = [];
                if (!item.answered.includes(userId)) item.answered.push(userId);
                saveCourt(state);
                await deps.saveMessages(state, { privateChannels: [channel] });
                const title = account.role === 'judge' ? 'Judge' : deps.roleLabel(account.role);
                await systemMessage(state, deps, channel.id, `${title} ${account.username} joined the court.`);
                if (item.sessionStartedAt) {
                    // Late arrivals still see the opening.
                    sendCase(state, deps, [userId], 'courtSession', item);
                } else if (!(await maybeStartSession(state, deps, item))) {
                    scheduleSessionStart(state, deps, item);
                    sendCase(state, deps, channel.members, 'courtUpdate', item);
                }
            }
            deps.sendJson(response, 200, { case: caseView(deps, item, account), channel: channel.id });
            return true;
        }
        if (step === 'pass') {
            if (!courtMember) throw httpError(403, 'Only staff and Judges get court calls.');
            if (item.status === 'open' && !item.joined.includes(account.username)) {
                if (!Array.isArray(item.answered)) item.answered = [];
                if (!item.answered.includes(userId)) item.answered.push(userId);
                saveCourt(state);
                if (!(await maybeStartSession(state, deps, item))) {
                    const channel = state.privateChannels.get(item.channelId);
                    if (channel) sendCase(state, deps, channel.members, 'courtUpdate', item);
                }
            }
            deps.sendJson(response, 200, { ok: true });
            return true;
        }
        if (step === 'start') {
            const channel = state.privateChannels.get(item.channelId);
            if (item.status !== 'open' || !channel) throw httpError(409, 'This case is closed.');
            if (!courtMember || !channel.members.includes(userId)) throw httpError(403, 'Only staff and Judges in the courtroom can start court.');
            if (!item.joined.length) throw httpError(409, 'Nobody has joined yet.');
            await startSession(state, deps, item);
            deps.sendJson(response, 200, { case: caseView(deps, item, account) });
            return true;
        }
        // Rule on the case.
        const body = await deps.readJson(request);
        const verdict = body.verdict;
        if (verdict !== 'upheld' && verdict !== 'overturned') throw httpError(400, 'Choose upheld or overturned.');
        if (!canRule(deps, account, item)) {
            throw httpError(403, item.status !== 'open' ? 'This case is already closed.'
                : userId === String(item.actor).toLowerCase() ? 'You took this action, so someone else has to rule on it.'
                    : item.supreme && userId === String(item.firstJudge || '').toLowerCase() ? 'You ruled on the first case, so someone else has to hear the appeal.'
                        : item.supreme ? 'Only the owner and senior staff can rule in the Supreme Court.'
                            : 'Only Judges and staff can rule.');
        }
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 240) : '';
        const target = state.accounts.get(item.defendantId);
        if (verdict === 'overturned' && target) {
            const previous = { ...target, warnings: [...(target.warnings || [])] };
            undoAction(target, item);
            try {
                await deps.saveAccounts(state, [item.defendantId]);
            } catch (error) {
                Object.assign(target, previous);
                throw httpError(500, 'The ruling could not be saved. Try again.');
            }
        }
        item.status = 'closed';
        item.verdict = verdict;
        item.ruledBy = account.username;
        item.note = note;
        item.closedAt = new Date().toISOString();
        saveCourt(state);
        const channel = state.privateChannels.get(item.channelId);
        if (channel?.court) {
            channel.court.closed = true;
            await deps.saveMessages(state, { privateChannels: [channel] });
        }
        const outcome = verdict === 'overturned'
            ? `OVERTURNED. ${item.defendant}’s ${ACTION_WORDS[item.action]} has been removed.`
            : `UPHELD. ${item.defendant}’s ${ACTION_WORDS[item.action]} stays.`;
        if (channel) await systemMessage(state, deps, channel.id, `⚖️ ${account.username} ruled: ${outcome}${note ? ` “${note}”` : ''} ${item.supreme ? 'This ruling is final. The Supreme Court is adjourned.' : verdict === 'upheld' ? 'Court is adjourned. This can be appealed to the Supreme Court within 24 hours.' : 'Court is adjourned.'}`);
        deps.recordAudit(state, { actor: account.username, action: `court.${verdict}`, target: item.defendant, details: `Case #${item.id}: ${chargeText(item)}${note ? ` · ${note}` : ''}` });
        deps.liveSend(state, [item.defendantId], 'courtVerdict', caseView(deps, item, target));
        if (channel) scheduleCourtCleanup(state, deps, channel.id);
        deps.sendJson(response, 200, { case: caseView(deps, item, account) });
        return true;
    } catch (error) {
        deps.sendJson(response, error.statusCode || 400, { error: error.message });
        return true;
    }
}

// Once the verdict is in, the courtroom stays up for a minute so people can read the ruling, then it's gone.
const COURT_CLEANUP_MS = 60 * 1000;
function scheduleCourtCleanup(state, deps, channelId, delay = COURT_CLEANUP_MS) {
    const timer = setTimeout(() => removeCourtroom(state, deps, channelId).catch(error => console.error(`Court cleanup failed: ${error.message}`)), delay);
    timer.unref?.();
}

async function removeCourtroom(state, deps, channelId) {
    const channel = state.privateChannels.get(channelId);
    if (!channel?.court?.closed || channel.court.deleted) return;
    channel.court.deleted = true;
    channel.members = [];
    const removedMessages = (state.messages.get(channelId) || []).map(message => ({ channelId, id: message.id }));
    state.messages.set(channelId, []);
    state.messageRevisions.set(channelId, (state.messageRevisions.get(channelId) || 0) + 1);
    await deps.saveMessages(state, { privateChannels: [channel], removedMessages });
    deps.liveSend(state, null, 'channels', {});
}

// Courtrooms that closed before a restart (or before this cleanup existed) go away on startup.
function cleanupClosedCourts(state, deps) {
    for (const channel of state.privateChannels.values()) {
        if (channel.court?.closed && !channel.court.deleted) scheduleCourtCleanup(state, deps, channel.id, 5000);
    }
}

// Muted or timed-out people can still speak at their own hearing.
function canSpeakInCourt(channel, userId) {
    return Boolean(channel?.court && !channel.court.closed && channel.members?.includes(userId));
}

module.exports = {
    COURT_ACTIONS,
    APPEAL_MS,
    SUPREME_ROLES,
    OFFER_MS,
    JOIN_WINDOW_MS,
    MAX_COURTROOMS,
    offerCourt,
    handleCourtRoute,
    canSpeakInCourt,
    isCourtChannel,
    cleanupClosedCourts,
    courtStore
};
