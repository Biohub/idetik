import type { ChunkData, ChunkDataConstructor } from "./chunk";
import { clamp } from "../utilities/clamp";

const VOXELS_PER_SAMPLE = 1024;
const MIN_SAMPLES = 1024;
const MAX_SAMPLES = 8192;
const GOLDEN_RATIO = (-1 * (1.0 - Math.sqrt(5.0))) / 2.0;

export function sampleOffset(i: number): number {
  const x = i * GOLDEN_RATIO;
  return x - Math.floor(x);
}

export function sampleChunkData(data: ChunkData): ChunkData {
  const count = Math.min(
    data.length,
    clamp(Math.floor(data.length / VOXELS_PER_SAMPLE), MIN_SAMPLES, MAX_SAMPLES)
  );
  const samples = new (data.constructor as ChunkDataConstructor)(count);
  const stride = data.length / count;
  for (let i = 0; i < count; i++) {
    samples[i] = data[Math.floor((i + sampleOffset(i)) * stride)];
  }
  return samples;
}
