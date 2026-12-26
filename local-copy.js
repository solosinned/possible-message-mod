'use strict';

// A copy of the database on the server's own disk. Every restart used to download the whole
// database again, pictures and songs included, and Supabase only allows so much of that a month.
// With this, a restart asks for a list of when each row last changed and downloads only the rest.
// It's only ever a shortcut: if anything about it looks wrong, everything is downloaded as before.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const FORMAT = 'orbit-database-copy-1';
const WRITE_CHARS = 1024 * 1024;

class LocalCopy {
    constructor(directory, project = '') {
        this.directory = directory;
        this.file = path.join(directory, 'orbit-database-copy.ndjson');
        // A copy of one Supabase project must never be used for another.
        this.project = crypto.createHash('sha256').update(String(project)).digest('hex').slice(0, 16);
    }

    // Only a disk that survives updates is worth it: Railway sets this when the service has a volume.
    static create(environment = process.env) {
        const directory = environment.ORBIT_CACHE_DIR || environment.RAILWAY_VOLUME_MOUNT_PATH;
        return directory ? new LocalCopy(directory, environment.SUPABASE_URL) : null;
    }

    // Map of row ID to { id, updated_at, data }, or null when there's no complete copy.
    async read() {
        const input = fs.createReadStream(this.file, { encoding: 'utf8', highWaterMark: WRITE_CHARS });
        const lines = readline.createInterface({ input, crlfDelay: Infinity });
        const rows = new Map();
        let header = null, complete = false;
        try {
            for await (const line of lines) {
                const entry = JSON.parse(line);
                if (!header) {
                    if (entry.format !== FORMAT || entry.project !== this.project) return null;
                    header = entry;
                } else if (entry.end) complete = entry.rows === rows.size;
                else rows.set(entry.id, entry);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') console.error(`The database copy on this disk can't be used: ${error.message}`);
            return null;
        } finally {
            lines.close();
            input.destroy();
        }
        return complete ? rows : null;
    }

    // Written next to the old copy and swapped in, so a crash halfway never leaves half a copy behind.
    async write(rows) {
        const temporary = `${this.file}.part`;
        const attempt = async () => {
            await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
            const handle = await fs.promises.open(temporary, 'w', 0o600);
            try {
                let text = `${JSON.stringify({ format: FORMAT, project: this.project })}\n`;
                for (const { id, updated_at, data } of rows) {
                    text += `${JSON.stringify({ id, updated_at, data })}\n`;
                    if (text.length > WRITE_CHARS) {
                        await handle.appendFile(text);
                        text = '';
                    }
                }
                await handle.appendFile(`${text}${JSON.stringify({ end: true, rows: rows.length })}\n`);
                await handle.sync();
            } finally {
                await handle.close();
            }
            await fs.promises.rename(temporary, this.file);
        };
        try {
            await attempt().catch(async error => {
                if (error.code !== 'ENOSPC') throw error;
                // No room for two copies: drop the old one first.
                await fs.promises.rm(temporary, { force: true });
                await fs.promises.rm(this.file, { force: true });
                await attempt();
            });
            return true;
        } catch (error) {
            console.error(`Could not keep a copy of the database on this disk: ${error.message}`);
            await fs.promises.rm(temporary, { force: true }).catch(() => {});
            return false;
        }
    }
}

module.exports = { LocalCopy };
