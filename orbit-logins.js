'use strict';

// Supabase checks passwords. When it can't answer, a hash kept in the site's own database does
// instead, so people can still sign in.

const bcrypt = require('bcryptjs');

// "Can't answer" is not the same as "wrong password".
function isUnavailable(error) {
    return Boolean(error) && (error.status === 402 || error.status === 429 || error.status >= 500
        // No connection, or an answer that wasn't from the sign-in service at all.
        || ['AuthRetryableFetchError', 'AuthUnknownError'].includes(error.name));
}

async function remember(state, authUserId, password) {
    if (!state.database || !authUserId) return;
    try {
        const hash = await bcrypt.hash(password, 10);
        state.database.saveLogins([{ id: authUserId, hash }]);
    } catch (error) {
        console.error(`Could not keep a sign-in on this disk: ${error.message}`);
    }
}

// Returns null when there's nothing here to check against.
async function check(state, authUserId, password) {
    const hash = authUserId && state.database?.login(authUserId);
    return hash ? bcrypt.compare(password, hash) : null;
}

module.exports = { isUnavailable, remember, check };
