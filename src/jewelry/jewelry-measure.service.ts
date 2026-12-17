import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  JEWELRY_MEASURE_MODEL_VERSION,
  type JewelryKind,
  type JewelryMeasureResult,
} from './jewelry-measure.types';

const MAX_BYTES = 12 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const MEASURE_PROMPT = `You are Closette's jewelry measurement assistant (Phase 0).
The image shows a necklace for a brand product listing. There is NO ruler or scale reference.
Estimate dimensions in millimeters using visual appearance and jewelry-specific knowledge.

Classification: necklace.

Definitions (follow exactly):
- necklace_length_mm: estimated FULL WEARABLE CHAIN LENGTH along the chain from one clasp/end to the other, EXCLUDING the pendant. NOT the straight-line distance between ends in a flat-lay, NOT vertical drop, NOT bounding-box size.
- necklace_width_mm: estimated median chain thickness (link/wire diameter).
- pendant_diameter_mm: estimated pendant diameter if a pendant is clearly visible; otherwise null.

Style priors (use as soft guidance when the style is recognizable):
- Choker ≈ 350–400 mm
- Princess ≈ 430–480 mm
- Matinee ≈ 500–600 mm
- Opera ≈ 700–900 mm

Rules:
- Return JSON only, no markdown.
- Do not invent precision (prefer round values, e.g. 450 not 452.37).
- If the image is blurry, obstructed, incomplete, empty, or not a necklace, set status to "failed", set measurement fields to null, confidence to null, and explain in notes.
- confidence is 0–1 when status is "detected".
- notes: one or two short sentences on style guess and limitations (image-based estimate, not a physical measurement).

JSON shape:
{
  "status": "detected" | "failed",
  "necklace_length_mm": number | null,
  "necklace_width_mm": number | null,
  "pendant_diameter_mm": number | null,
  "confidence": number | null,
  "notes": string
}`;

@Injectable()
export class JewelryMeasureService {
  private readonly logger = new Logger(JewelryMeasureService.name);

  constructor(private readonly config: ConfigService) {}

  async measure(
    file: Express.Multer.File | undefined,
    kindRaw?: string,
  ): Promise<JewelryMeasureResult> {
    const kind = this.parseKind(kindRaw);
    this.validateFile(file);
    const apiKey =
      this.config.get<string>('GEMINI_API_KEY')?.trim() ||
      this.config.get<string>('GOOGLE_API_KEY')?.trim();
    if (!apiKey) {
      throw new ServiceUnavailableException(
        'Set GEMINI_API_KEY for jewelry measurement.',
      );
    }

    const model =
      this.config.get<string>('JEWELRY_MEASURE_MODEL')?.trim() ||
      this.config.get<string>('MUSE_CHAT_MODEL')?.trim() ||
      'gemini-flash-lite-latest';

    try {
      const raw = await this.callGemini({
        apiKey,
        model,
        file: file!,
      });
      return this.normalize(kind, raw);
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      this.logger.warn(`Jewelry measure failed: ${String(error)}`);
      return {
        kind,
        necklace_length_mm: null,
        necklace_width_mm: null,
        pendant_diameter_mm: null,
        confidence: null,
        model_version: JEWELRY_MEASURE_MODEL_VERSION,
        notes:
          'Measurement service error. Please try again or enter measurements manually.',
        status: 'failed',
      };
    }
  }

  private parseKind(kindRaw?: string): JewelryKind {
    const kind = (kindRaw ?? 'necklace').trim().toLowerCase();
    if (kind !== 'necklace') {
      throw new BadRequestException('Phase 0 only supports kind=necklace.');
    }
    return 'necklace';
  }

  private validateFile(file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('image file is required');
    }
    if (file.size > MAX_BYTES) {
      throw new BadRequestException('Image must be 12MB or smaller.');
    }
    const mime = (file.mimetype || '').toLowerCase();
    if (mime && !ALLOWED_MIME.has(mime)) {
      throw new BadRequestException(
        'Unsupported image type. Use JPEG, PNG, or WebP.',
      );
    }
  }

  private async callGemini(input: {
    apiKey: string;
    model: string;
    file: Express.Multer.File;
  }): Promise<Record<string, unknown>> {
    const mime = input.file.mimetype || 'image/jpeg';
    const base64 = input.file.buffer.toString('base64');
    const models = [
      input.model,
      'gemini-flash-lite-latest',
      'gemini-2.0-flash-lite',
      'gemini-2.0-flash',
    ].filter((value, index, all) => all.indexOf(value) === index);

    let lastMessage = 'Jewelry measure could not reach Gemini.';

    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(input.apiKey)}`;
        let response: Response;
        try {
          response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: MEASURE_PROMPT },
                    {
                      inline_data: {
                        mime_type: mime,
                        data: base64,
                      },
                    },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 512,
                responseMimeType: 'application/json',
              },
            }),
            signal: AbortSignal.timeout(45_000),
          });
        } catch (error) {
          lastMessage = `Network error: ${String(error)}`;
          await this.sleep(400 * (attempt + 1));
          continue;
        }

        const json = (await response.json()) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
          }>;
          error?: { message?: string };
        };

        if (!response.ok) {
          lastMessage =
            json.error?.message ?? `Gemini error (${response.status})`;
          const transient =
            response.status === 429 ||
            response.status === 503 ||
            response.status === 500 ||
            /high demand|overloaded|unavailable|try again/i.test(lastMessage);
          if (!transient) {
            throw new ServiceUnavailableException(lastMessage);
          }
          if (attempt < 2) {
            await this.sleep(700 * 2 ** attempt);
          }
          continue;
        }

        const text = (json.candidates?.[0]?.content?.parts ?? [])
          .map((part) => part.text ?? '')
          .join('')
          .trim();
        if (!text) {
          lastMessage = 'Gemini returned an empty measurement response.';
          continue;
        }
        return this.parseJsonObject(text);
      }
    }

    throw new ServiceUnavailableException(lastMessage);
  }

  private parseJsonObject(text: string): Record<string, unknown> {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) {
        throw new ServiceUnavailableException(
          'Could not parse measurement JSON from the vision model.',
        );
      }
      return JSON.parse(match[0]) as Record<string, unknown>;
    }
  }

  private normalize(
    kind: JewelryKind,
    raw: Record<string, unknown>,
  ): JewelryMeasureResult {
    const statusRaw =
      typeof raw.status === 'string' || typeof raw.status === 'number'
        ? String(raw.status).toLowerCase()
        : '';
    const notes =
      typeof raw.notes === 'string' && raw.notes.trim()
        ? raw.notes.trim().slice(0, 500)
        : 'Image-based estimate using jewelry priors. Review before saving.';

    if (statusRaw === 'failed') {
      return {
        kind,
        necklace_length_mm: null,
        necklace_width_mm: null,
        pendant_diameter_mm: null,
        confidence: null,
        model_version: JEWELRY_MEASURE_MODEL_VERSION,
        notes,
        status: 'failed',
      };
    }

    const length = this.asPositiveMm(raw.necklace_length_mm, 200, 1200);
    const width = this.asPositiveMm(raw.necklace_width_mm, 0.3, 40);
    const pendant = this.asOptionalMm(raw.pendant_diameter_mm, 2, 120);
    let confidence = this.asConfidence(raw.confidence);

    if (length == null || width == null) {
      return {
        kind,
        necklace_length_mm: null,
        necklace_width_mm: null,
        pendant_diameter_mm: null,
        confidence: null,
        model_version: JEWELRY_MEASURE_MODEL_VERSION,
        notes:
          notes ||
          'Could not estimate usable necklace length and width. Upload a clearer photo or enter measurements manually.',
        status: 'failed',
      };
    }

    if (confidence == null) confidence = 0.5;

    return {
      kind,
      necklace_length_mm: Math.round(length),
      necklace_width_mm: Math.round(width * 10) / 10,
      pendant_diameter_mm:
        pendant == null ? null : Math.round(pendant * 10) / 10,
      confidence: Math.round(confidence * 100) / 100,
      model_version: JEWELRY_MEASURE_MODEL_VERSION,
      notes,
      status: 'detected',
    };
  }

  private asPositiveMm(
    value: unknown,
    min: number,
    max: number,
  ): number | null {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  }

  private asOptionalMm(
    value: unknown,
    min: number,
    max: number,
  ): number | null {
    if (value == null || value === '') return null;
    return this.asPositiveMm(value, min, max);
  }

  private asConfidence(value: unknown): number | null {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) return null;
    return n;
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
