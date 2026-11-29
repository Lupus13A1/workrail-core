import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';

export const ALLOWED_SIGN_IN_PROVIDERS = new Set(['password', 'google.com', 'custom']);
export const REFRESH_COOKIE_NAME = 'wr_rt';
const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function refreshCookieOptions(): CookieOptions {
  const isProd = process.env.NODE_ENV === 'production' || (Boolean(process.env.APP_ENV) && process.env.APP_ENV !== 'local');
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  };
}

export function setNoStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

export function setRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, refreshCookieOptions());
}

export function clearRefreshCookie(res: Response): void {
  const { maxAge: _, ...opts } = refreshCookieOptions();
  res.clearCookie(REFRESH_COOKIE_NAME, opts);
}

export function readRefreshCookie(req: Request): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === REFRESH_COOKIE_NAME) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

export function mapTokenVerifyError(err: any): never {
  const code = err?.code as string | undefined;
  if (code === 'auth/id-token-expired') {
    throw new UnauthorizedException({ code: 'TOKEN_EXPIRED', message: 'Firebase ID token has expired' });
  }
  if (code === 'auth/id-token-revoked') {
    throw new UnauthorizedException({ code: 'TOKEN_REVOKED', message: 'Firebase ID token has been revoked' });
  }
  if (code === 'auth/user-disabled') {
    throw new ForbiddenException({ code: 'USER_DISABLED', message: 'This user account has been disabled' });
  }
  throw new UnauthorizedException({ code: 'INVALID_ID_TOKEN', message: 'Invalid or expired Firebase ID token' });
}

export function assertAllowedProvider(decoded: DecodedIdToken, expected?: string): void {
  const provider = decoded.firebase?.sign_in_provider ?? '';
  if (!ALLOWED_SIGN_IN_PROVIDERS.has(provider)) {
    throw new ForbiddenException({ code: 'PROVIDER_NOT_ALLOWED', message: 'This sign-in method is not allowed' });
  }
  if (expected && provider !== expected) {
    throw new ForbiddenException({
      code: 'INVALID_SIGN_IN_PROVIDER',
      message: `idToken must come from provider '${expected}'`,
    });
  }
}
