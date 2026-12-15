/** Shortcuts that fill a capital box (the Opportunities list and the Simulate
 * returns pop-up). The box is the size; a preset is lit only while the box
 * holds exactly its amount. */
export type SizePreset = '10k' | '100k' | '500k' | '1m';

export const SIZE_PRESETS: { value: SizePreset; label: string; usd: number }[] = [
  { value: '10k', label: '$10k', usd: 10_000 },
  { value: '100k', label: '$100k', usd: 100_000 },
  { value: '500k', label: '$500k', usd: 500_000 },
  { value: '1m', label: '$1M', usd: 1_000_000 },
];
