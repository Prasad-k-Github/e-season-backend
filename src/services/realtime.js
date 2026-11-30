// Live updates for the passenger app: one open "server-sent events" connection per signed-in app.
// Everything stays in memory, so this works for a single server process (fine for the demo and a
// small deployment). An app that is closed simply misses the live push and reads /notifications next time.
const MAX_PER_USER = 5;
const HEARTBEAT_MS = 25000;
const clients = new Map(); // userId -> Set<res>

function open(userId, req, res) {
  const set = clients.get(userId) || new Set();
  if (set.size >= MAX_PER_USER) { // drop the oldest connection
    const oldest = set.values().next().value;
    set.delete(oldest);
    try { oldest.end(); } catch { /* already gone */ }
  }
  set.add(res);
  clients.set(userId, set);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no', // tell nginx-style proxies not to hold the stream back
  });
  res.write('retry: 5000\n: connected\n\n');
  const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closing */ } }, HEARTBEAT_MS);
  beat.unref();
  req.on('close', () => {
    clearInterval(beat);
    set.delete(res);
    if (set.size === 0) clients.delete(userId);
  });
}

/** Sends one event to every open connection of this passenger. Never throws. */
function publish(userId, event, data) {
  const set = clients.get(userId);
  if (!set) return 0;
  let sent = 0;
  for (const res of set) {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); sent++; } catch { /* closing */ }
  }
  return sent;
}

const connections = (userId) => (clients.get(userId) || new Set()).size;
function closeAll() { for (const set of clients.values()) for (const res of set) { try { res.end(); } catch { /* ignore */ } } clients.clear(); }

module.exports = { open, publish, connections, closeAll };
