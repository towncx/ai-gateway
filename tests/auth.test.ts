import { describe, expect, test } from 'bun:test';
import { authenticateKey } from '../src/lib/auth';
import type { ApiKeyRow, UserRow } from '../src/types';

const baseKey: ApiKeyRow = {
  id: 990001,
  user_id: 1,
  name: 'test',
  key_hash: 'hash',
  key_prefix: 'sk-test',
  key_last4: 'abcd',
  allowed_models: null,
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: 0,
};

const baseUser: UserRow = {
  id: 1,
  name: 'tester',
  email: null,
  note: null,
  status: 'active',
  created_at: 0,
  updated_at: 0,
};

describe('authenticateKey (admin test-chat default key)', () => {
  test('passes active key and user through', () => {
    const auth = authenticateKey(baseKey, baseUser);
    expect(auth.key.id).toBe(baseKey.id);
    expect(auth.user.id).toBe(baseUser.id);
  });

  test('rejects disabled or expired key and disabled user', () => {
    for (const [key, user, status] of [
      [{ ...baseKey, status: 'disabled' }, baseUser, 403],
      [{ ...baseKey, expires_at: Date.now() - 1 }, baseUser, 401],
      [baseKey, { ...baseUser, status: 'disabled' }, 403],
    ] as Array<[ApiKeyRow, UserRow, number]>) {
      try {
        authenticateKey(key, user);
        throw new Error('should have thrown');
      } catch (err: any) {
        expect(err.status).toBe(status);
      }
    }
  });

  test('ignores legacy quota and rpm columns', () => {
    const legacyKey = { ...baseKey, quota_usd: 1, used_usd: 99, rpm_limit: 1 } as ApiKeyRow;
    const legacyUser = { ...baseUser, quota_usd: 1, used_usd: 99, rpm_limit: 1 } as UserRow;
    const auth = authenticateKey(legacyKey, legacyUser);
    expect(auth.key.id).toBe(baseKey.id);
  });
});
