import type { ChunkData, ChunkDataConstructor } from "./chunk";
import { clamp } from "../utilities/clamp";

const VOXELS_PER_SAMPLE = 1024;
const MIN_SAMPLES = 1024;
// Enough for the 99.9th percentile of a view of a few large chunks.
const MAX_SAMPLES = 8192;

// Offset in [0, 1) for the `i`th pick. Multiples of the golden ratio spread
// evenly, so picks do not line up with rows, columns or slices.
export function sampleOffset(i: number): number {
  const x = i * 0.618033988749895;
  return x - Math.floor(x); // much faster than `x % 1`
}

// Picks one voxel from each equal stretch of the array. Runs on every upload,
// so the cost must not grow with the chunk size.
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
