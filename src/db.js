const { Pool, Client } = require('pg');
const { getEnv } = require('./runtime');

let localPool;

function getLocalPool() {
  if (!localPool) {
    localPool = new Pool({
      connectionString: getEnv('DATABASE_URL'),
      ssl: getEnv('NODE_ENV') === 'production'
        ? { rejectUnauthorized: false }
        : undefined,
      max: 10,
      idleTimeoutMillis: 30000
    });

    localPool.on('error', err => {
      console.error('Unexpected PostgreSQL pool error:', err.message);
    });
  }

  return localPool;
}

function getHyperdriveConnectionString() {
  const hyperdrive = getEnv('HYPERDRIVE');

  if (!hyperdrive || !hyperdrive.connectionString) {
    return null;
  }

  return hyperdrive.connectionString;
}

const pool = {
  async end() {
    if (localPool) await localPool.end();
  },
  async query(...args) {
    const connectionString = getHyperdriveConnectionString();

    if (!connectionString) {
      return getLocalPool().query(...args);
    }

    const client = new Client({ connectionString, connectionTimeoutMillis: 8000, query_timeout: 12000, statement_timeout: 12000 });

    try {
      await client.connect();
      return await client.query(...args);
    } finally {
      await client.end().catch(() => {});
    }
  },

  async connect() {
    const connectionString = getHyperdriveConnectionString();

    if (!connectionString) {
      return getLocalPool().connect();
    }

    const client = new Client({ connectionString, connectionTimeoutMillis: 8000, query_timeout: 12000, statement_timeout: 12000 });
    await client.connect();

    const originalRelease = client.end.bind(client);
    client.release = () => originalRelease().catch(() => {});

    return client;
  }
};

module.exports = { pool };
