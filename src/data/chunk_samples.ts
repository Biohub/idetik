import type { ChunkData, ChunkDataConstructor } from "./chunk";

// One sample per 1024 voxels, within these bounds: enough for the 99.9th
// percentile of a view of a few large chunks, and under 1% of the time to
// decode a chunk.
const MIN_SAMPLES = 1024;
const MAX_SAMPLES = 8192;

export function chunkSampleCount(voxels: number): number {
  return Math.min(
    voxels,
    Math.min(MAX_SAMPLES, Math.max(MIN_SAMPLES, voxels >> 10))
  );
}

// Reads voxels one from each equal stretch of the flat array at a hashed
// offset, so the cost is independent of the chunk size and samples do not
// alias with periodic structure. Runs on the load path, so never scan.
export function sampleChunkData(
  data: ChunkData,
  count: number = chunkSampleCount(data.length)
): ChunkData {
  const n = Math.min(count, data.length);
  const samples = new (data.constructor as ChunkDataConstructor)(n);
  const stride = data.length / n;
  let hash = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
    const jitter = (hash / 4294967296) * stride;
    samples[i] =
      data[Math.min(data.length - 1, Math.floor(i * stride + jitter))];
  }
  return samples;
}
