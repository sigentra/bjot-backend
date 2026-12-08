// utils/database.js
const { PrismaClient } = require('@prisma/client');
const { databaseUrl } = require('./database-options');

// Reuse one pool throughout a warm server process, including module reloads.
// Let process termination close sockets; disconnecting an idle serverless
// instance forces reconnects when the next request arrives.
const key = Symbol.for('bjot.prisma');
const datasourceUrl = databaseUrl(process.env.DATABASE_URL, process.env.PRISMA_CONNECTION_LIMIT);
const prisma = globalThis[key] || (globalThis[key] = new PrismaClient({
  ...(datasourceUrl ? { datasourceUrl } : {}),
  log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
}));

module.exports = prisma;
