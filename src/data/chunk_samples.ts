import type { ChunkData, ChunkDataConstructor } from "./chunk";
import { clamp } from "../utilities/clamp";

const VOXELS_PER_SAMPLE = 1024;
const MIN_SAMPLES = 1024;
// Enough for the 99.9th percentile of a view of a few large chunks.
const MAX_SAMPLES = 8192;

// Picks one voxel from each equal stretch of the array, at a hashed offset so
// samples do not alias with periodic structure. Runs on every upload, so the
// cost must not grow with the chunk size.
export function sampleChunkData(data: ChunkData): ChunkData {
  const count = Math.min(
    data.length,
    clamp(Math.floor(data.length / VOXELS_PER_SAMPLE), MIN_SAMPLES, MAX_SAMPLES)
  );
  const samples = new (data.constructor as ChunkDataConstructor)(count);
  const stride = data.length / count;
  let hash = 0x9e3779b9;
  for (let i = 0; i < count; i++) {
    hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
    samples[i] = data[Math.floor((i + hash / 2 ** 32) * stride)];
  }
  return samples;
}
