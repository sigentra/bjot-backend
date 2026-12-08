function databaseUrl(value, connectionLimit) {
  if (!value) return undefined;
  const url = new URL(value);
  if (connectionLimit !== undefined && connectionLimit !== '') {
    if (!/^\d+$/.test(String(connectionLimit)) || Number(connectionLimit) < 1 || Number(connectionLimit) > 20) {
      throw new Error('PRISMA_CONNECTION_LIMIT must be a whole number from 1 to 20');
    }
    url.searchParams.set('connection_limit', String(Number(connectionLimit)));
  } else if (url.hostname.endsWith('.pooler.supabase.com') && url.port === '6543'
    && url.searchParams.get('pgbouncer') === 'true' && !url.searchParams.has('connection_limit')) {
    // Fluid Compute can serve concurrent requests in a single warm instance.
    // Avoid its CPU-derived default of three without opening an unbounded pool.
    url.searchParams.set('connection_limit', '5');
  }
  return url.toString();
}

module.exports = { databaseUrl };
