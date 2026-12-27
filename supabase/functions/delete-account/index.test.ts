// deno test supabase/functions/delete-account/index.test.ts
import { deleteAccount, type DeleteAccountDeps } from './handler.ts';

const ME = 'user-a';

function equal(actual: unknown, expected: unknown) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

function setup(options: { role?: string; ownsBrand?: boolean; failOn?: string } = {}) {
  const steps: string[] = [];
  const files: Record<string, string[]> = {
    'wardrobe-images': Array.from({ length: 130 }, (_, i) => `${ME}/${i}.png`).concat('user-b/1.png'),
    'garment-originals': [`${ME}/1.webp`, 'user-b/1.webp'],
    'tryon-photos': [`${ME}/1.webp`],
    'tryon-results': [],
    avatars: [`${ME}/avatar.jpg`, 'user-b/avatar.jpg'],
  };
  const service = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'users'
                  ? { role: options.role ?? 'user' }
                  : options.ownsBrand
                    ? { id: 'brand' }
                    : null,
              error: null,
            }),
        }),
      }),
      delete: () => ({
        eq: (_column: string, id: string) => {
          steps.push(`${table}:${id}`);
          return Promise.resolve({ error: options.failOn === table ? new Error('down') : null });
        },
      }),
    }),
    storage: {
      from: (bucket: string) => ({
        list: (folder: string, { limit }: { limit: number }) =>
          Promise.resolve({
            data: files[bucket]
              .filter((path) => path.startsWith(`${folder}/`))
              .slice(0, limit)
              .map((path) => ({ name: path.slice(folder.length + 1) })),
            error: null,
          }),
        remove: (paths: string[]) => {
          files[bucket] = files[bucket].filter((path) => !paths.includes(path));
          return Promise.resolve({ error: null });
        },
      }),
    },
    auth: {
      admin: {
        deleteUser: (id: string) => {
          steps.push(`login:${id}`);
          return Promise.resolve({ error: null });
        },
      },
    },
  };
  const deps: DeleteAccountDeps = {
    service: service as unknown as DeleteAccountDeps['service'],
    userId: ME,
    wardrobeBucket: 'wardrobe-images',
    checkPassword: (password) => Promise.resolve(password === 'right'),
  };
  return { deps, steps, files };
}

Deno.test('deletes the photos, the data and then the login, and nobody else’s', async () => {
  const { deps, steps, files } = setup();
  equal((await deleteAccount('right', deps)).status, 200);
  equal(steps, [`profiles:${ME}`, `users:${ME}`, `login:${ME}`]);
  equal(files, {
    'wardrobe-images': ['user-b/1.png'],
    'garment-originals': ['user-b/1.webp'],
    'tryon-photos': [],
    'tryon-results': [],
    avatars: ['user-b/avatar.jpg'],
  });
});

Deno.test('changes nothing with a wrong or missing password', async () => {
  const { deps, steps, files } = setup();
  equal((await deleteAccount('wrong', deps)).status, 401);
  equal((await deleteAccount('', deps)).status, 400);
  equal(steps, []);
  equal(files.avatars.length, 2);
});

Deno.test('refuses brands and admins', async () => {
  for (const options of [{ role: 'admin' }, { ownsBrand: true }]) {
    const { deps, steps } = setup(options);
    equal((await deleteAccount('right', deps)).status, 403);
    equal(steps, []);
  }
});

Deno.test('keeps the login when something fails, so they can try again', async () => {
  const { deps, steps } = setup({ failOn: 'users' });
  let failed = false;
  await deleteAccount('right', deps).catch(() => (failed = true));
  equal(failed, true);
  equal(steps.includes(`login:${ME}`), false);
});
