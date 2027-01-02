import { UnprocessableEntityException } from '@nestjs/common';
import { writeFile, mkdtemp } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { CutoutService } from './cutout.service';
import { SaveGarmentService } from './save.service';
import { MlRunnerService } from './ml-runner.service';
import { SupabaseService } from '../supabase/supabase.service';

describe('SaveGarmentService', () => {
  const file = {
    buffer: Buffer.from('photo'),
    mimetype: 'image/jpeg',
  } as Express.Multer.File;

  const mlRunner = new MlRunnerService();
  const supabase = {
    ensureProfile: jest.fn(),
    uploadWardrobeCutout: jest.fn(),
    insertGarment: jest.fn(),
    findGarment: jest.fn(),
    updateGarment: jest.fn(),
  };
  const cutouts = { keepPhoto: jest.fn() };
  const service = new SaveGarmentService(
    mlRunner,
    supabase as unknown as SupabaseService,
    cutouts as unknown as CutoutService,
  );

  beforeEach(() => {
    jest.restoreAllMocks();
    supabase.ensureProfile.mockReset();
    supabase.uploadWardrobeCutout.mockReset();
    supabase.insertGarment.mockReset();
    supabase.findGarment.mockReset();
    supabase.updateGarment.mockReset();
    supabase.ensureProfile.mockResolvedValue(undefined);
    // Default: the ML service is down, so the Python fallback runs.
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('connect ECONNREFUSED'));
  });

  it('rejects when no garment is found and never uploads', async () => {
    jest.spyOn(mlRunner, 'runPython').mockResolvedValue(
      JSON.stringify({
        status: 'unclear',
        reason: 'no_garment',
        lighting: {
          ok: true,
          score: 0.2,
          issues: ['too_dark'],
          guidance: 'dark',
        },
        garments: [],
        cutout_path: null,
      }),
    );

    await expect(
      service.save(file, { profileId: '11111111-1111-1111-1111-111111111111' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(supabase.uploadWardrobeCutout).not.toHaveBeenCalled();
    expect(supabase.insertGarment).not.toHaveBeenCalled();
  });

  it('says how to retake a photo that could not be cut out, and saves nothing', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'bad_cutout',
          reason: 'bad_cutout',
          message: 'Lay it alone on a plain surface.',
          garments: [],
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await expect(
      service.save(file, { profileId: '11111111-1111-1111-1111-111111111111' }),
    ).rejects.toMatchObject({
      response: {
        code: 'bad_cutout',
        message: 'Lay it alone on a plain surface.',
      },
    });
    expect(supabase.uploadWardrobeCutout).not.toHaveBeenCalled();
    expect(supabase.insertGarment).not.toHaveBeenCalled();
  });

  it('rejects bad lighting before profile, upload, or insert', async () => {
    jest.spyOn(mlRunner, 'runPython').mockResolvedValue(
      JSON.stringify({
        status: 'bad_lighting',
        reason: 'bad_lighting',
        lighting: {
          ok: false,
          score: 0.2,
          issues: ['too_dark'],
          guidance: 'The photo is too dark.',
        },
        garments: [],
        cutout_path: null,
      }),
    );

    await expect(
      service.save(file, { profileId: '11111111-1111-1111-1111-111111111111' }),
    ).rejects.toMatchObject({
      response: { code: 'bad_lighting' },
    });
    expect(supabase.ensureProfile).not.toHaveBeenCalled();
    expect(supabase.uploadWardrobeCutout).not.toHaveBeenCalled();
    expect(supabase.insertGarment).not.toHaveBeenCalled();
  });

  it('uploads the cutout when lighting passes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'closette-save-test-'));
    const cutoutPath = join(directory, 'cutout.png');
    await writeFile(cutoutPath, Buffer.from([137, 80, 78, 71]));

    jest.spyOn(mlRunner, 'runPython').mockResolvedValue(
      JSON.stringify({
        status: 'success',
        lighting: {
          ok: true,
          score: 0.55,
          issues: ['highlight_clip'],
          guidance: 'soft spots',
        },
        garments: [
          {
            category: 'tops',
            subcategory: 't-shirt',
            confidence: 0.9,
            box: [1, 2, 3, 4],
            color: { primary: { name: 'navy' } },
            pattern: { primary: 'solid', confidence: 0.8 },
            texture: { primary: 'cotton', confidence: 0.7 },
          },
        ],
        cutout_path: cutoutPath,
        model_version: 'color-pattern-v2',
      }),
    );
    supabase.uploadWardrobeCutout.mockResolvedValue(
      'https://example/cutout.png',
    );
    supabase.insertGarment.mockResolvedValue({
      id: 'garment-1',
      cutout_url: 'https://example/cutout.png',
    });

    const result = await service.save(file, {
      profileId: '11111111-1111-1111-1111-111111111111',
    });

    expect(supabase.ensureProfile).toHaveBeenCalled();
    expect(supabase.uploadWardrobeCutout).toHaveBeenCalled();
    expect(supabase.insertGarment).toHaveBeenCalled();
    expect(result.status).toBe('saved');
  });

  it('saves through the warm ML service and keeps what the user confirmed', async () => {
    const runPython = jest.spyOn(mlRunner, 'runPython');
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'success',
          lighting: { ok: true, score: 0.8, issues: [], guidance: 'ok' },
          garments: [
            {
              category: 'bottoms',
              subcategory: 'jeans',
              confidence: 0.9,
              box: [1, 2, 3, 4],
              pattern: { primary: 'solid', confidence: 0.8 },
            },
          ],
          cutout_base64: Buffer.from([82, 73, 70, 70]).toString('base64'),
          cutout_mime: 'image/webp',
          cutout_method: 'birefnet-lite',
          model_version: 'color-pattern-v2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    supabase.uploadWardrobeCutout.mockResolvedValue(
      'https://example/cutout.png',
    );
    supabase.insertGarment.mockResolvedValue({ id: 'garment-2' });

    await service.save(file, {
      profileId: '11111111-1111-1111-1111-111111111111',
      analysis: JSON.stringify({
        category: 'bottoms',
        subcategory: 'chinos',
        pattern: { primary: 'striped', confidence: 1 },
        ignored: 'not a garment column',
        fit: 'oversized',
      }),
    });

    expect(runPython).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/v1/garments/save-prep');
    const sent = (init?.body as FormData).get('known');
    expect(JSON.parse(String(sent))).not.toHaveProperty('ignored');
    expect(JSON.parse(String(sent))).not.toHaveProperty('fit');
    expect(supabase.uploadWardrobeCutout).toHaveBeenCalledWith(
      expect.stringMatching(/\.webp$/),
      Buffer.from([82, 73, 70, 70]),
      'image/webp',
    );
    expect(supabase.insertGarment).toHaveBeenCalledWith(
      expect.objectContaining({
        subcategory: 'chinos',
        fit: 'oversized',
        pattern: { primary: 'striped', confidence: 1 },
        bbox: [1, 2, 3, 4],
      }),
    );
  });

  describe('repeated saves', () => {
    const profileId = '11111111-1111-1111-1111-111111111111';
    const saveId = '22222222-2222-4222-8222-222222222222';
    const analysis = JSON.stringify({ category: 'tops', subcategory: 'tee' });
    const prepared = {
      status: 'success',
      lighting: { ok: true, score: 0.8, issues: [], guidance: 'ok' },
      garments: [{ category: 'tops', subcategory: 'tee' }],
      cutout_base64: Buffer.from('RIFF').toString('base64'),
      cutout_mime: 'image/webp',
    };

    it('saves once when the same save arrives twice at the same time', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(() =>
          Promise.resolve(new Response(JSON.stringify(prepared))),
        );
      supabase.findGarment.mockResolvedValue(null);
      supabase.uploadWardrobeCutout.mockResolvedValue('https://example/c.webp');
      supabase.insertGarment.mockResolvedValue({ id: saveId });

      const dto = { profileId, saveId, analysis };
      const [first, second] = await Promise.all([
        service.save(file, dto),
        service.save(file, dto),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(supabase.insertGarment).toHaveBeenCalledTimes(1);
      expect(supabase.insertGarment).toHaveBeenCalledWith(
        expect.objectContaining({ id: saveId }),
      );
      expect(second).toEqual(first);
    });

    it('updates the saved piece when it is sent again with an edit', async () => {
      const fetchMock = jest.spyOn(global, 'fetch');
      supabase.findGarment.mockResolvedValue({
        id: saveId,
        category: 'tops',
        subcategory: 'tee',
        color: { primary: { name: 'navy', hex: '#1F2A44' } },
      });
      supabase.updateGarment.mockResolvedValue({ id: saveId });

      await service.save(file, {
        profileId,
        saveId,
        analysis: JSON.stringify({
          category: 'tops',
          subcategory: 'shirt',
          color: { primary: { name: 'navy' } },
        }),
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(supabase.insertGarment).not.toHaveBeenCalled();
      expect(supabase.updateGarment).toHaveBeenCalledWith(
        saveId,
        profileId,
        expect.objectContaining({
          subcategory: 'shirt',
          color: { primary: { name: 'navy', hex: '#1F2A44' } },
        }),
      );
    });
  });

  it('rejects analysis without a subcategory', async () => {
    await expect(
      service.save(file, {
        profileId: '11111111-1111-1111-1111-111111111111',
        analysis: JSON.stringify({ category: 'tops' }),
      }),
    ).rejects.toThrow('analysis.subcategory is required');
  });

  describe('saving by photo id, without a second upload', () => {
    const photoId = 'a'.repeat(64);
    const dto = {
      profileId: '11111111-1111-1111-1111-111111111111',
      analysis: JSON.stringify({ category: 'tops', subcategory: 'shirt' }),
      photoId,
    };

    it('uses the cutout the garment service already made', async () => {
      const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 'success',
            lighting: { ok: true },
            garments: [{ category: 'tops', subcategory: 'shirt' }],
            cutout_base64: Buffer.from('cutout').toString('base64'),
            cutout_mime: 'image/webp',
          }),
        ),
      );
      supabase.uploadWardrobeCutout.mockResolvedValue('https://example/c.webp');
      supabase.insertGarment.mockResolvedValue({ id: 'g' });

      const result = await service.save(undefined, dto);

      expect(result.status).toBe('saved');
      const sent = fetchMock.mock.calls[0][1]?.body as FormData;
      expect(sent.get('photo_id')).toBe(photoId);
      expect(sent.get('image')).toBeNull();
      expect(supabase.ensureProfile).toHaveBeenCalled();
    });

    it('asks for the photo when the service forgot it or is down', async () => {
      const runPython = jest.spyOn(mlRunner, 'runPython');
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response('{}', { status: 404 }))
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      for (let i = 0; i < 2; i += 1) {
        await expect(service.save(undefined, dto)).rejects.toMatchObject({
          status: 410,
          response: { code: 'photo_expired' },
        });
      }
      expect(runPython).not.toHaveBeenCalled();
      expect(supabase.insertGarment).not.toHaveBeenCalled();
    });

    it('needs the photo when there is no id, or nothing was confirmed', async () => {
      await expect(
        service.save(undefined, { ...dto, photoId: undefined }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        service.save(undefined, { ...dto, analysis: undefined }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });
});
