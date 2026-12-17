export const JEWELRY_MEASURE_MODEL_VERSION = 'jewelry-measure-v0';

export type JewelryKind = 'necklace';

export type JewelryMeasureStatus = 'detected' | 'failed';

export type JewelryMeasureResult = {
  kind: JewelryKind;
  necklace_length_mm: number | null;
  necklace_width_mm: number | null;
  pendant_diameter_mm: number | null;
  confidence: number | null;
  model_version: string;
  notes: string;
  status: JewelryMeasureStatus;
};

export function confidenceBand(
  confidence: number | null,
): 'high' | 'medium' | 'low' | 'unknown' {
  if (confidence == null || !Number.isFinite(confidence)) return 'unknown';
  if (confidence >= 0.75) return 'high';
  if (confidence >= 0.45) return 'medium';
  return 'low';
}
