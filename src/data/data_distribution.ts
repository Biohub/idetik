import type { Chunk } from "./chunk";
import { sampleOffset } from "./chunk_samples";

const MAX_SAMPLES = 65536;

export type DataDistributionOptions = {
  /**
   * Level of detail to sample. Defaults, per channel, to the drawn level
   * closest to the one the view wants. Levels are never mixed because
   * downsampling narrows the distribution.
   */
  lod?: number;
};

export type DataHistogram = {
  /**
   * Lower edge of the first bin and upper edge of the last. Bins have equal
   * width, `(range[1] - range[0]) / fractions.length`, and include their lower
   * edge; the last also includes its upper edge.
   */
  range: [number, number];
  /** Fraction of voxels in each bin. Sums to 1 with `below` and `above`. */
  fractions: Float64Array;
  /** Fraction of voxels below `range[0]`. */
  below: number;
  /** Fraction of voxels above `range[1]`. */
  above: number;
};

/**
 * The estimated distribution of one channel's values, from a few voxels
 * sampled from each chunk and weighted by chunk size. NaN values are ignored.
 */
export class DataDistribution {
  public readonly channel: number;
  /** Level of detail the samples come from. */
  public readonly lod: number;
  /** Chunks the samples come from. */
  public readonly chunkCount: number;
  /** Voxels in those chunks. */
  public readonly voxelCount: number;
  public readonly mean: number;
  public readonly standardDeviation: number;
  private readonly values_: Float64Array;
  private readonly cumulative_: Float64Array;

  constructor(channel: number, lod: number, chunks: readonly Chunk[]) {
    this.channel = channel;
    this.lod = lod;
    this.chunkCount = chunks.length;

    let available = 0;
    for (const chunk of chunks) available += chunk.samples!.length;
    const stride = Math.max(1, Math.ceil(available / MAX_SAMPLES));

    const samples: { value: number; weight: number }[] = [];
    let voxelCount = 0;
    let picked = 0;
    for (const chunk of chunks) {
      const values = chunk.samples!;
      const voxels = chunk.shape.x * chunk.shape.y * chunk.shape.z;
      const weight = voxels / Math.ceil(values.length / stride);
      voxelCount += voxels;
      for (let i = 0; i < values.length; i += stride) {
        const length = Math.min(stride, values.length - i);
        const value = values[i + Math.floor(sampleOffset(picked++) * length)];
        if (!Number.isNaN(value)) samples.push({ value, weight });
      }
    }
    this.voxelCount = voxelCount;
    samples.sort((a, b) => a.value - b.value);

    let totalWeight = 0;
    let weightedSum = 0;
    for (const { value, weight } of samples) {
      totalWeight += weight;
      weightedSum += weight * value;
    }
    const mean = weightedSum / totalWeight;

    this.values_ = new Float64Array(samples.length);
    this.cumulative_ = new Float64Array(samples.length);
    let cumulativeWeight = 0;
    let weightedSquares = 0;
    samples.forEach(({ value, weight }, i) => {
      cumulativeWeight += weight;
      weightedSquares += weight * (value - mean) ** 2;
      this.values_[i] = value;
      this.cumulative_[i] = cumulativeWeight / totalWeight;
    });
    this.mean = mean;
    this.standardDeviation = Math.sqrt(weightedSquares / totalWeight);
  }

  public get sampleCount(): number {
    return this.values_.length;
  }

  public get min(): number {
    return this.values_[0];
  }

  public get max(): number {
    return this.values_[this.values_.length - 1];
  }

  /** The value at or below which fraction `p` of the voxels lie. */
  public quantile(p: number): number {
    const index = countWhile(this.cumulative_, (c) => c < p);
    return this.values_[Math.min(index, this.values_.length - 1)];
  }

  /** The fraction of voxels at or below `value`. */
  public cdf(value: number): number {
    const count = countWhile(this.values_, (v) => v <= value);
    return count === 0 ? 0 : this.cumulative_[count - 1];
  }

  /** A histogram over `range`, by default the sampled range. */
  public histogram(
    options: { bins?: number; range?: [number, number] } = {}
  ): DataHistogram {
    const { bins = 256, range = [this.min, this.max] } = options;
    const [lo, hi] = range;
    const fractions = new Float64Array(bins);
    const scale = hi > lo ? bins / (hi - lo) : 0;
    let below = 0;
    let above = 0;
    let previous = 0;
    for (let i = 0; i < this.values_.length; i++) {
      const value = this.values_[i];
      const fraction = this.cumulative_[i] - previous;
      previous = this.cumulative_[i];
      if (value < lo) {
        below += fraction;
      } else if (value > hi) {
        above += fraction;
      } else {
        const bin = Math.min(bins - 1, Math.floor((value - lo) * scale));
        fractions[bin] += fraction;
      }
    }
    return { range: [lo, hi], fractions, below, above };
  }
}

// Expects chunks in `ChunkStoreView.getChunksToRender()` order, preferred
// level first: each channel uses the level of its first chunk.
export function estimateDataDistributions(
  chunks: readonly Chunk[],
  options: DataDistributionOptions = {}
): DataDistribution[] {
  const byChannel = new Map<number, Chunk[]>();
  for (const chunk of chunks) {
    if (!chunk.samples?.length) continue;
    if (options.lod !== undefined && chunk.lod !== options.lod) continue;
    const group = byChannel.get(chunk.chunkIndex.c);
    if (group === undefined) byChannel.set(chunk.chunkIndex.c, [chunk]);
    else if (group[0].lod === chunk.lod) group.push(chunk);
  }

  return [...byChannel]
    .map(([channel, group]) => {
      return new DataDistribution(channel, group[0].lod, group);
    })
    .filter((distribution) => distribution.sampleCount > 0)
    .sort((a, b) => a.channel - b.channel);
}

// Binary search: `predicate` must hold for a prefix of `array` only.
function countWhile(
  array: Float64Array,
  predicate: (value: number) => boolean
): number {
  let lo = 0;
  let hi = array.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (predicate(array[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
