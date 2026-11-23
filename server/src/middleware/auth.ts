import { Request, Response, NextFunction } from 'express';
import pool from '../config/database';
import { verifyToken } from '../utils/auth';

declare global {
  namespace Express {
    interface Request {
      userId?: number;
      householdId?: number;
    }
  }
}

// A valid signature isn't enough: the account must still exist, and the token
// must be from its current token_version (older ones were signed out).
export const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  try {
    const result = await pool.query('SELECT household_id, token_version FROM users WHERE id = $1', [payload.userId]);
    const user = result.rows[0];
    if (!user || user.token_version !== (payload.v ?? 0)) {
      return res.status(401).json({ error: 'You have been signed out. Please log in again.' });
    }
    req.userId = payload.userId;
    req.householdId = user.household_id;
    next();
  } catch (error) {
    console.error('Error checking login:', error);
    res.status(500).json({ error: 'Failed to check login' });
  }
};
