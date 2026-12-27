import { CutoutService } from './cutout.service';
import type { CutoutStrokeDto } from './dto/fix-cutout.dto';
import type { SupabaseService } from '../supabase/supabase.service';

const ME = 'user-1';
const ID = 'piece-1';
const ORIGINAL = `${ME}/${ID}.webp`;
const stroke: CutoutStrokeDto = {
  mode: 'erase',
  size: 0.05,
  smart: true,
  points: [
    [0.1, 0.2],
    [0.3, 0.4],
  ],
};

type Sent = { want: unknown; strokes: unknown; hasPhoto: unknown };

function setup(garment: Record<string, unknown> | null) {
  const sent: Sent[] = [];
  const steps: string[] = [];
  const supabase = {
    findGarment: jest.fn((id: string, profileId: string) =>
      Promise.resolve(
        garment && id === ID && profileId === ME ? garment : null,
      ),
    ),
    downloadOriginal: jest.fn(() => Promise.resolve(Buffer.from('photo'))),
    downloadWardrobeCutout: jest.fn(() => Promise.resolve(Buffer.from('cut'))),
    uploadOriginal: jest.fn(() => {
      steps.push('original');
      return Promise.resolve();
    }),
    uploadWardrobeCutout: jest.fn(() => {
      steps.push('cutout');
      return Promise.resolve('https://x/cut.webp');
    }),
    updateGarment: jest.fn(
      (_id: string, _user: string, fields: Record<string, unknown>) =>
        Promise.resolve({ ...garment, ...fields }),
    ),
  };
  let answer: () => Response = () =>
    new Response(
      JSON.stringify({
        cutout: 'data:c',
        photo: 'data:p',
        width: 10,
        height: 20,
        cutout_base64: Buffer.from('new').toString('base64'),
        cutout_mime: 'image/webp',
        changed: 0.12,
      }),
      { status: 200 },
    );
  jest.spyOn(global, 'fetch').mockImplementation((_url, init) => {
    const form = (init as { body: FormData }).body;
    sent.push({
      want: form.get('want'),
      strokes: JSON.parse(form.get('strokes') as string),
      hasPhoto: form.get('has_photo'),
    });
    return Promise.resolve(answer());
  });
  return {
    service: new CutoutService(supabase as unknown as SupabaseService),
    supabase,
    sent,
    steps,
    answerWith: (status: number, body: unknown) => {
      answer = () => new Response(JSON.stringify(body), { status });
    },
  };
}

const NEW = {
  id: ID,
  cutout_path: `${ME}/${ID}.webp`,
  cutout_source: 'photo',
  cutout_edits: { version: 1, strokes: [stroke] },
};
const OLD = { id: ID, cutout_path: `${ME}/${ID}.png`, cutout_source: null };

describe('CutoutService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('opens a piece with its photo and the strokes from last time', async () => {
    const { service, sent, supabase } = setup(NEW);
    const opened = await service.open(ID, ME);
    expect(opened).toEqual({
      width: 10,
      height: 20,
      photo: 'data:p',
      cutout: 'data:c',
      strokes: [stroke],
      zoom: 1,
    });
    expect(supabase.downloadOriginal).toHaveBeenCalledWith(ORIGINAL);
    expect(sent[0]).toEqual({
      want: 'open',
      strokes: [stroke],
      hasPhoto: 'true',
    });
  });

  it('does not go back to Supabase for every stroke', async () => {
    const { service, supabase } = setup(NEW);
    await service.open(ID, ME);
    await service.preview(ID, ME, [stroke]);
    await service.preview(ID, ME, [stroke, stroke]);
    expect(supabase.findGarment.mock.calls.length).toBe(1);
    expect(supabase.downloadOriginal.mock.calls.length).toBe(1);
  });

  it('never shows someone else’s piece, also when it is open', async () => {
    const { service } = setup(NEW);
    await service.open(ID, ME);
    await expect(service.open(ID, 'user-2')).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.preview(ID, 'user-2', [])).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.save(ID, 'user-2', [])).rejects.toMatchObject({
      status: 404,
    });
  });

  it('refuses a picture path outside the user’s own folder', async () => {
    for (const cutout_path of ['user-2/x.webp', `${ME}/../user-2/x.webp`]) {
      const { service, supabase } = setup({ ...OLD, cutout_path });
      await expect(service.open(ID, ME)).rejects.toMatchObject({ status: 400 });
      expect(supabase.downloadWardrobeCutout).not.toHaveBeenCalled();
    }
  });

  it('keeps the first cutout of an old piece before replacing it', async () => {
    const { service, steps, sent, supabase } = setup(OLD);
    const { garment } = await service.save(ID, ME, [stroke]);
    expect(steps).toEqual(['original', 'cutout']);
    expect(sent[0].hasPhoto).toBe('false');
    expect(garment).toMatchObject({
      cutout_source: 'cutout',
      cutout_edits: { version: 1, strokes: [stroke], zoom: 1 },
      cutout_changed: 0.12,
    });
    const url = String(garment.cutout_url);
    expect(url.startsWith('https://x/cut.webp?v=')).toBe(true);
    await service.save(ID, ME, [stroke, stroke]);
    expect(supabase.uploadOriginal.mock.calls.length).toBe(1);
  });

  it('goes back to the automatic cutout with no strokes', async () => {
    const { service } = setup(NEW);
    const { garment } = await service.save(ID, ME, []);
    expect(garment).toMatchObject({
      cutout_source: 'photo',
      cutout_edits: null,
      cutout_changed: null,
      cutout_edited_at: null,
    });
  });

  it('keeps the size with the picture, and counts it as no fix', async () => {
    const { service } = setup({ ...NEW, cutout_edits: null });
    const { garment } = await service.save(ID, ME, [], 1.254);
    expect(String(garment.cutout_url).endsWith('&z=1.25')).toBe(true);
    expect(garment).toMatchObject({
      cutout_edits: { version: 1, strokes: [], zoom: 1.25 },
      cutout_changed: null,
      cutout_edited_at: null,
    });
  });

  it('leaves the size alone when an older app saves strokes', async () => {
    const { service } = setup({
      ...NEW,
      cutout_edits: { version: 1, strokes: [], zoom: 1.4 },
    });
    expect((await service.open(ID, ME)).zoom).toBe(1.4);
    const { garment } = await service.save(ID, ME, [stroke]);
    expect(String(garment.cutout_url).endsWith('&z=1.4')).toBe(true);
  });

  it('crops the preview when the size is being chosen', async () => {
    const { service, sent } = setup(NEW);
    await service.preview(ID, ME, [stroke], true);
    expect(sent[0].want).toBe('cropped');
  });

  it('saves nothing when everything was erased', async () => {
    const { service, supabase, answerWith } = setup(NEW);
    answerWith(422, { error: 'nothing_left', message: 'Everything is erased.' });
    await expect(service.save(ID, ME, [stroke])).rejects.toMatchObject({
      response: { code: 'nothing_left' },
    });
    expect(supabase.uploadWardrobeCutout).not.toHaveBeenCalled();
    expect(supabase.updateGarment).not.toHaveBeenCalled();
  });

  it('says when the garment service is too old', async () => {
    const { service, answerWith } = setup(NEW);
    answerWith(404, { detail: 'Not Found' });
    await expect(service.open(ID, ME)).rejects.toMatchObject({
      status: 503,
      response: { code: 'cutout_edit_failed' },
    });
  });

  it('refuses points that are not pairs of numbers', async () => {
    const { service } = setup(NEW);
    for (const points of [[[1]], [[0.1, 'x']], [[9, 9]]]) {
      await expect(
        service.preview(ID, ME, [
          { ...stroke, points: points as [number, number][] },
        ]),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('a photo that could not be kept does not break the save', async () => {
    const { service, supabase } = setup(NEW);
    supabase.uploadOriginal.mockImplementation(() =>
      Promise.reject(new Error('slow internet')),
    );
    await service.keepPhoto(ID, ME, Buffer.from('photo'));
    expect(supabase.updateGarment).not.toHaveBeenCalled();
    // It is still in memory, so fixing it right away works.
    expect((await service.open(ID, ME)).photo).toBe('data:p');
  });
});
