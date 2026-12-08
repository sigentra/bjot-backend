// Share only an in-progress read. Results and failures are removed immediately
// on settlement, so the next request always checks current account state.
function singleFlight(read) {
  const pending = new Map();
  return (key) => {
    if (!pending.has(key)) {
      const operation = Promise.resolve().then(() => read(key)).finally(() => pending.delete(key));
      pending.set(key, operation);
    }
    return pending.get(key);
  };
}

module.exports = { singleFlight };
