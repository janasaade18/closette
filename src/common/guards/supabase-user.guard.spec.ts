import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuthenticatedRequest, SupabaseUserGuard } from './supabase-user.guard';

function token(id: string, exp = Date.now() / 1000 + 3600) {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part({ sub: id, exp })}.signature`;
}

describe('SupabaseUserGuard', () => {
  const getUser = jest.fn();
  const guard = new SupabaseUserGuard({
    getClient: () => ({ auth: { getUser } }),
  } as unknown as SupabaseService);

  async function check(authorization?: string) {
    const request: AuthenticatedRequest = { headers: { authorization } };
    await guard.canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);
    return request.userId;
  }

  beforeEach(() => getUser.mockReset());
  afterEach(() => jest.useRealTimers());

  it('rejects a request without a token', async () => {
    await expect(check()).rejects.toBeInstanceOf(UnauthorizedException);
    expect(getUser).not.toHaveBeenCalled();
  });

  it('takes the user from the token and asks Supabase once a minute', async () => {
    jest.useFakeTimers();
    getUser.mockResolvedValue({ data: { user: { id: 'jo' } }, error: null });
    const header = `Bearer ${token('jo')}`;
    expect(await check(header)).toBe('jo');
    expect(await check(header)).toBe('jo');
    expect(getUser).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(61_000);
    expect(await check(header)).toBe('jo');
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it('never trusts a token past its own expiry', async () => {
    getUser.mockResolvedValueOnce({
      data: { user: { id: 'al' } },
      error: null,
    });
    const header = `Bearer ${token('al', Date.now() / 1000 - 1)}`;
    await check(header);
    getUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'token is expired' },
    });
    await expect(check(header)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not tell people to sign in again when the internet is down', async () => {
    getUser.mockResolvedValue({
      data: { user: null },
      error: { message: 'fetch failed' },
    });
    await expect(check(`Bearer ${token('no')}`)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
