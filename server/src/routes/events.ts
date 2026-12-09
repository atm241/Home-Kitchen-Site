import express, { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { consumeEventTicket, issueEventTicket, onHouseholdSync } from '../services/householdEvents';

// Live household sync over Server-Sent Events.
//
// 1. POST /api/events/ticket (normal login) -> { ticket }
// 2. new EventSource('/api/events?ticket=...')
//
// The stream starts with `event: connected`, then sends each change as a
// plain `data:` message ({ topic, ts, actorUserId }), which EventSource
// delivers to `onmessage`. A comment line every 25s keeps proxies from
// closing an idle connection.

const router = express.Router();
const PING_MS = 25 * 1000;

router.post('/ticket', requireAuth, (req: Request, res: Response) => {
  res.json({ ticket: issueEventTicket(req.userId!, req.householdId!) });
});

router.get('/', (req: Request, res: Response) => {
  const owner = consumeEventTicket(req.query.ticket);
  if (!owner) {
    return res.status(401).json({ error: 'Invalid or expired event ticket' });
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    // Tell nginx not to buffer the stream.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('event: connected\ndata: {"ok":true}\n\n');

  const unsubscribe = onHouseholdSync(owner.householdId, (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
  ping.unref();

  // The response's 'close' fires exactly when the client goes away. (The
  // request's own 'close' can fire as soon as its empty body has been read.)
  res.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
});

export default router;
