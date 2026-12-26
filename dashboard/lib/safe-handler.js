// One request can never stop the daemon.
//
// An async request handler that throws is an unhandled rejection, and Node ends
// the process for one. Reading a body throws when the caller hangs up half way
// (a Mac that goes to sleep during its heartbeat, or anybody on purpose), and
// `new URL()` throws for a path like `//`. The public listener has both.

/** `handle` for http.createServer, answering for whatever it throws. */
export const safeHandler = (handle, { warn = () => {} } = {}) => async (req, res) => {
  try {
    await handle(req, res);
  } catch (err) {
    // The caller hung up: nobody is left to answer, and nothing is wrong here.
    if (req.destroyed && !req.complete) return void res.destroy();
    const status = err?.code === 'ERR_INVALID_URL' ? 400 : 500;
    if (status === 500) warn(`${req.method} ${String(req.url).split('?')[0].slice(0, 200)}: ${err?.stack ?? err}`);
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: status === 400 ? 'bad address' : 'internal error' }));
  }
};
