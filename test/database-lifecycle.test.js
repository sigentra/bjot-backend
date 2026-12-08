const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('module reloads reuse a warm database pool and do not register idle disconnect handlers', () => {
  const key = Symbol.for('bjot.prisma');
  const databasePath = require.resolve('../utils/database');
  const previousClient = globalThis[key];
  const previousModule = require.cache[databasePath];
  const originalLoad = Module._load;
  const previousUrl = process.env.DATABASE_URL;
  const previousLimit = process.env.PRISMA_CONNECTION_LIMIT;
  const handlers = process.listenerCount('beforeExit');
  let clients = 0;
  delete globalThis[key];
  delete process.env.PRISMA_CONNECTION_LIMIT;
  process.env.DATABASE_URL = 'postgresql://fixture:fixture@aws-1-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true';
  Module._load = function (request, parent, isMain) {
    if (request === '@prisma/client') return { PrismaClient: class {
      constructor(options) { clients++; this.options = options; }
    } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[databasePath];
    const first = require('../utils/database');
    delete require.cache[databasePath];
    const reloaded = require('../utils/database');
    assert.equal(first, reloaded);
    assert.equal(clients, 1);
    assert.equal(new URL(first.options.datasourceUrl).searchParams.get('connection_limit'), '5');
    assert.equal(process.listenerCount('beforeExit'), handlers);
  } finally {
    Module._load = originalLoad;
    if (previousClient === undefined) delete globalThis[key]; else globalThis[key] = previousClient;
    if (previousModule) require.cache[databasePath] = previousModule; else delete require.cache[databasePath];
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl;
    if (previousLimit === undefined) delete process.env.PRISMA_CONNECTION_LIMIT; else process.env.PRISMA_CONNECTION_LIMIT = previousLimit;
  }
});
