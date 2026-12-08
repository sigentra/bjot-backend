const test = require('node:test');
const assert = require('node:assert/strict');
const { databaseUrl } = require('../utils/database-options');
const base = 'postgresql://student:fixture-password@aws-1-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true';

test('a Supabase transaction pool uses five connections while preserving credentials and pooling', () => {
  const url = new URL(databaseUrl(base));
  assert.equal(url.searchParams.get('connection_limit'), '5');
  assert.equal(url.searchParams.get('pgbouncer'), 'true');
  assert.equal(url.username, 'student');
  assert.equal(url.password, 'fixture-password');
  assert.equal(url.port, '6543');
  assert.equal(url.pathname, '/postgres');
});

test('explicit limits and timeouts are preserved unless a bounded environment override is supplied', () => {
  const value = `${base}&connection_limit=2&pool_timeout=10`;
  assert.equal(new URL(databaseUrl(value)).searchParams.get('connection_limit'), '2');
  const changed = new URL(databaseUrl(value, '6'));
  assert.equal(changed.searchParams.get('connection_limit'), '6');
  assert.equal(changed.searchParams.get('pool_timeout'), '10');
  for (const invalid of ['0', '21', '-1', '1.5', 'abc']) assert.throws(() => databaseUrl(base, invalid), /PRISMA_CONNECTION_LIMIT/);
});

test('direct, session-mode, and other providers retain their own connection configuration', () => {
  for (const value of [base.replace(':6543', ':5432'), 'postgresql://student:fixture@db.example.com:5432/app',
    base.replace('pgbouncer=true', 'pgbouncer=false')]) {
    assert.equal(new URL(databaseUrl(value)).searchParams.has('connection_limit'), false);
  }
  assert.equal(databaseUrl(undefined), undefined);
});
