import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { isNetworkFailureMessage } from '../../supabase/resilient-fetch';
import { SupabaseService } from '../../supabase/supabase.service';

export type AuthenticatedRequest = {
  headers: { authorization?: string };
  userId?: string;
};

/**
 * Asking Supabase about the token costs a round trip, and the app calls every
 * two seconds while a try-on runs. An accepted token is trusted this long.
 */
const TRUST_MS = 60_000;
const MAX_REMEMBERED = 500;

/** Shared by every route that uses the guard. Tokens are kept as hashes only. */
const accepted = new Map<string, { userId: string; until: number }>();

/** Any signed-in Closette user. Sets request.userId from the Supabase access token. */
@Injectable()
export class SupabaseUserGuard implements CanActivate {
  constructor(private readonly supabase: SupabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      throw new UnauthorizedException('Sign in first.');
    }

    const key = createHash('sha256').update(token).digest('hex');
    const known = accepted.get(key);
    if (known && known.until > Date.now()) {
      request.userId = known.userId;
      return true;
    }
    accepted.delete(key);

    const { data, error } = await this.supabase.getClient().auth.getUser(token);
    if (error && isNetworkFailureMessage(error.message)) {
      throw new ServiceUnavailableException(
        "The server couldn't reach Supabase to check your sign-in. Check its internet connection, then try again.",
      );
    }
    if (error || !data.user) {
      throw new UnauthorizedException(
        'Your session has expired. Sign in again.',
      );
    }

    if (accepted.size >= MAX_REMEMBERED) accepted.clear();
    accepted.set(key, {
      userId: data.user.id,
      until: Math.min(Date.now() + TRUST_MS, expiryOf(token)),
    });
    request.userId = data.user.id;
    return true;
  }
}

/** When the token itself expires, in milliseconds. 0 (never trust it) if unreadable. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    ) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}
