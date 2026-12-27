// deno test supabase/functions/empty-trash/index.test.ts
import { handleEmptyTrash, type TrashDeps } from './handler.ts';

const A = 'user-a';
const B = 'user-b';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SECRET = 'test-cron-secret-123456';
const DAY = 24 * 60 * 60 * 1000;

type Row = {
  id: string;
  profile_id: string;
  trashed_at: string | null;
  cutout_path: string;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function equal(actual: unknown, expected: unknown, message = '') {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message} expected ${e}, got ${a}`);
}

function setup() {
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const state = {
    rows: [
      { id: id(1), profile_id: A, trashed_at: ago(1), cutout_path: 'a/1.png' },
      { id: id(2), profile_id: A, trashed_at: null, cutout_path: 'a/2.png' },
      { id: id(3), profile_id: B, trashed_at: ago(1), cutout_path: 'b/3.png' },
      { id: id(4), profile_id: A, trashed_at: ago(9), cutout_path: 'a/4.png' },
      { id: id(5), profile_id: B, trashed_at: ago(11), cutout_path: 'b/5.png' },
    ] as Row[],
    removed: [] as string[],
    originals: [] as string[],
    beforeDelete: (_id: string) => {},
    failDelete: new Set<string>(),
  };

  const db = {
    from(table: string) {
      assert(table === 'garments', `unexpected table ${table}`);
      const filters: Array<(row: Row) => boolean> = [];
      let action: 'select' | 'delete' = 'select';
      let limit = Infinity;
      let target = '';
      const run = () => {
        if (action === 'delete') {
          state.beforeDelete(target);
          if (state.failDelete.has(target)) {
            return { data: null, error: { message: 'delete failed' } };
          }
        }
        const hit = state.rows
          .filter((row) => filters.every((f) => f(row)))
          .sort((x, y) => x.id.localeCompare(y.id))
          .slice(0, limit);
        if (action === 'delete') state.rows = state.rows.filter((row) => !hit.includes(row));
        return { data: hit.map((row) => ({ ...row })), error: null };
      };
      const q = {
        select: () => q,
        delete: () => {
          action = 'delete';
          return q;
        },
        eq: (col: keyof Row, value: string) => {
          if (col === 'id') target = value;
          filters.push((row) => row[col] === value);
          return q;
        },
        not: (col: keyof Row, op: string, value: unknown) => {
          assert(op === 'is' && value === null, 'unexpected not filter');
          filters.push((row) => row[col] !== null);
          return q;
        },
        lt: (col: keyof Row, value: string) => {
          filters.push((row) => row[col] !== null && Date.parse(String(row[col])) < Date.parse(value));
          return q;
        },
        gt: (col: keyof Row, value: string) => {
          filters.push((row) => String(row[col]) > value);
          return q;
        },
        order: () => q,
        limit: (n: number) => {
          limit = n;
          return q;
        },
        maybeSingle: () => {
          const result = run();
          return Promise.resolve({ data: result.data?.[0] ?? null, error: result.error });
        },
        then: (
          resolve: (value: ReturnType<typeof run>) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise.resolve().then(run).then(resolve, reject),
      };
      return q;
    },
    storage: {
      from(bucket: string) {
        assert(bucket === 'wardrobe-images' || bucket === 'garment-originals', `unexpected bucket ${bucket}`);
        return {
          remove: (paths: string[]) => {
            (bucket === 'garment-originals' ? state.originals : state.removed).push(...paths);
            return Promise.resolve({ data: paths, error: null });
          },
        };
      },
    },
  };

  const deps = {
    cronSecret: SECRET,
    service: () => db,
    getUser: (token: string) => Promise.resolve(token === 'token-a' ? { id: A } : null),
  } as unknown as TrashDeps;

  const user = (body: unknown, token = 'token-a') =>
    handleEmptyTrash(
      new Request('http://localhost/empty-trash', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      deps,
    );
  const cron = (secret = SECRET) =>
    handleEmptyTrash(
      new Request('http://localhost/empty-trash', {
        method: 'POST',
        headers: { 'x-cron-secret': secret },
        body: '{}',
      }),
      deps,
    );

  return { state, deps, user, cron };
}

export const tests: Array<[string, () => Promise<void>]> = [
  ['wrong secret returns 401', async () => {
    const { state, deps, cron, user } = setup();
    equal((await cron('wrong-secret-123456789')).status, 401);
    equal((await cron('')).status, 401);
    equal((await user({ all: true }, 'bad-token')).status, 401);
    deps.cronSecret = 'short';
    equal((await cron('short')).status, 401);
    equal(state.rows.length, 5);
    equal(state.removed, []);
  }],

  ["someone else's item is refused", async () => {
    const { state, user } = setup();
    const res = await user({ ids: [id(3)] });
    equal(res.status, 200);
    equal(await res.json(), { deleted: 0, refused: [id(3)], errors: [] });
    assert(state.rows.some((r) => r.id === id(3)), 'other user item was deleted');
    equal(state.removed, []);
    equal(state.originals, []);
  }],

  ['item not in Trash is refused', async () => {
    const { state, user } = setup();
    const res = await user({ ids: [id(2), id(1)] });
    equal(await res.json(), { deleted: 1, refused: [id(2)], errors: [] });
    assert(state.rows.some((r) => r.id === id(2)), 'active item was deleted');
    assert(!state.rows.some((r) => r.id === id(1)), 'trashed item was not deleted');
    equal(state.removed, ['a/1.png']);
  }],

  ['item restored during the run is not deleted', async () => {
    const { state, user, cron } = setup();
    state.beforeDelete = (target) => {
      const row = state.rows.find((r) => r.id === target);
      if (row && (target === id(1) || target === id(5))) row.trashed_at = null;
    };
    const res = await user({ ids: [id(1)] });
    equal(await res.json(), { deleted: 0, refused: [id(1)], errors: [] });
    const cronRes = await cron();
    equal(await cronRes.json(), { deleted: 0, refused: [], errors: [] });
    assert(state.rows.some((r) => r.id === id(1)), 'restored item was deleted');
    assert(state.rows.some((r) => r.id === id(5)), 'item restored during cron was deleted');
    equal(state.removed, []);
  }],

  ['10-day limit: 9 days stays, 11 days goes', async () => {
    const { state, cron } = setup();
    const res = await cron();
    equal(await res.json(), { deleted: 1, refused: [], errors: [] });
    assert(state.rows.some((r) => r.id === id(4)), '9-day item was deleted');
    assert(!state.rows.some((r) => r.id === id(5)), '11-day item was kept');
    equal(state.removed, ['b/5.png']);
    equal(state.originals, [`${B}/${id(5)}.webp`]);
  }],

  ['emptying all deletes only the caller trash and continues after an error', async () => {
    const { state, user } = setup();
    state.failDelete.add(id(1));
    const res = await user({ all: true });
    equal(await res.json(), {
      deleted: 1,
      refused: [],
      errors: [{ id: id(1), message: 'delete failed' }],
    });
    equal(state.rows.map((r) => r.id), [id(1), id(2), id(3), id(5)]);
    equal(state.removed, ['a/4.png']);
  }],
];

const deno = (globalThis as unknown as {
  Deno?: { test: (name: string, fn: () => Promise<void>) => void };
}).Deno;
if (deno?.test) {
  for (const [name, fn] of tests) deno.test(name, fn);
}
