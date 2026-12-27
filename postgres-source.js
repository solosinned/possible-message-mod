'use strict';

// Reads the old data straight out of the Supabase database instead of through Supabase's API.
// When a project is over its limits the API refuses everything, but the database itself still
// answers. Only used for the move to this disk, when SUPABASE_DB_URL is set.

const { Pool } = require('pg');

class PostgresSource {
    constructor(connectionString) {
        // Errors never include the text itself, because it has the password in it.
        if (!URL.canParse(connectionString) || connectionString.includes('YOUR-PASSWORD')) {
            throw new Error('SUPABASE_DB_URL isn’t a complete connection string. Copy it again from Supabase, and put in a database password made of only letters and numbers.');
        }
        const url = new URL(connectionString);
        // Local databases don't use encryption. Supabase's certificate is signed by its own authority,
        // so like Supabase's own `sslmode=require` this encrypts without checking who signed it.
        const local = ['localhost', '127.0.0.1'].includes(url.hostname);
        this.pool = new Pool({
            host: url.hostname,
            port: Number(url.port) || 5432,
            user: decodeURIComponent(url.username),
            password: decodeURIComponent(url.password),
            database: url.pathname.slice(1) || 'postgres',
            ssl: local ? false : { rejectUnauthorized: false },
            max: 2,
            connectionTimeoutMillis: 20000
        });
        // A connection dropped while idle is replaced by itself.
        this.pool.on('error', () => {});
    }

    // The same few calls the Supabase client has, for the one table.
    from() {
        const query = { columns: ['id'], where: [], values: [] };
        const value = item => `$${query.values.push(item)}`;
        const run = async () => {
            if (query.rows) {
                await this.pool.query(`insert into public.orbit_state (id, data)
                    select item->>'id', item->'data' from jsonb_array_elements($1::jsonb) item
                    on conflict (id) do update set data = excluded.data`, [JSON.stringify(query.rows)]);
                return null;
            }
            // Times as text: as a date they'd lose their last digits, and those tell two changes apart.
            const columns = query.columns.map(name => ({ id: 'id', data: 'data', updated_at: 'updated_at::text as updated_at' })[name]).join(', ');
            const { rows } = await this.pool.query(`select ${columns} from public.orbit_state
                ${query.where.length ? `where ${query.where.join(' and ')}` : ''} ${query.sorted ? 'order by id' : ''}
                ${query.limit ? `limit ${Number(query.limit)}` : ''}`, query.values);
            return rows;
        };
        const chain = {
            select: columns => { query.columns = columns.split(','); return chain; },
            order: () => { query.sorted = true; return chain; },
            limit: count => { query.limit = count; return chain; },
            gt: (column, id) => { query.where.push(`id > ${value(id)}`); return chain; },
            in: (column, ids) => { query.where.push(`id = any(${value(ids)})`); return chain; },
            upsert: rows => { query.rows = rows; return chain; },
            then: (resolve, reject) => run().then(
                data => ({ data, error: null }),
                error => ({ data: null, error: { message: error.message || error.code, code: error.code } })
            ).then(resolve, reject)
        };
        return chain;
    }

    // Everyone's sign-in, so people keep their passwords. These are bcrypt hashes, never the passwords.
    async logins() {
        const { rows } = await this.pool.query(`select id::text as id, encrypted_password as hash from auth.users where encrypted_password <> ''`);
        return rows;
    }

    close() {
        return this.pool.end();
    }
}

module.exports = { PostgresSource };
