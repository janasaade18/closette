import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { JewelryMeasureService } from './jewelry-measure.service';

describe('JewelryMeasureService', () => {
  const config = {
    get: (key: string) => {
      if (key === 'GEMINI_API_KEY') return 'test-key';
      return undefined;
    },
  } as unknown as ConfigService;

  const service = new JewelryMeasureService(config);

  it('rejects missing image', async () => {
    await expect(service.measure(undefined, 'necklace')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects unsupported kind', async () => {
    const file = {
      buffer: Buffer.from('abc'),
      size: 3,
      mimetype: 'image/jpeg',
    } as Express.Multer.File;
    await expect(service.measure(file, 'ring')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
