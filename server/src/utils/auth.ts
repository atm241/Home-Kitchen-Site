import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash, randomInt, timingSafeEqual } from 'crypto';

const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_EXPIRY = '30d';

export interface TokenPayload {
  userId: number;
  householdId: number;
  /** users.token_version when the token was issued (missing on old tokens = 0). */
  v?: number;
}

export const hashPassword = (password: string): Promise<string> => bcrypt.hash(password, 12);

export const comparePassword = (password: string, hash: string): Promise<boolean> =>
  bcrypt.compare(password, hash);

export const signToken = (payload: TokenPayload): string => {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is not configured');
  return jwt.sign(payload, JWT_SECRET, { expiresIn: TOKEN_EXPIRY });
};

export const verifyToken = (token: string): TokenPayload => {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is not configured');
  return jwt.verify(token, JWT_SECRET) as TokenPayload;
};

// No look-alike characters (0/o, 1/l/i), since people read these aloud or
// type them from a text message. 10 characters from 31 is about 50 bits.
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

export const generateInviteCode = (): string =>
  Array.from({ length: 10 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

/**
 * Starting a new household needs the server's SIGNUP_CODE when one is set,
 * so a server reachable by others can't be used by just anyone. Joining an
 * existing household with its invite code never needs it.
 */
export const signupCodeRequired = (): boolean => !!process.env.SIGNUP_CODE;

export const signupCodeMatches = (code: unknown): boolean => {
  const expected = process.env.SIGNUP_CODE;
  if (!expected) return true;
  if (typeof code !== 'string') return false;
  // Compare digests so the check takes the same time however much matches.
  const digest = (s: string) => createHash('sha256').update(s.trim().toLowerCase()).digest();
  return timingSafeEqual(digest(code), digest(expected));
};
