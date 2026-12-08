function isDatabaseUnavailable(error) {
  return ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(error?.code)
    || error?.name === 'PrismaClientInitializationError';
}

module.exports = { isDatabaseUnavailable };
