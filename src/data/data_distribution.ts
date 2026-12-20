import type { Chunk } from "./chunk";

const MAX_SAMPLES = 65536;

/** Options for estimating a layer's data distribution. */
export type DataDistributionOptions = {
  /**
   * Level of detail to sample. Defaults, per channel, to the drawn level
   * closest to the one the view wants. Levels are never mixed because
   * downsampling narrows the distribution.
   */
  lod?: number;
};

/** A histogram of a {@link DataDistribution}. */
export type DataHistogram = {
  /** The value range split into equal bins. */
  range: [number, number];
  /** Fraction of voxels in each bin. Sums to 1 with `below` and `above`. */
  fractions: Float64Array;
  /** Fraction of voxels below `range[0]`. */
  below: number;
  /** Fraction of voxels above `range[1]`. */
  above: number;
};

/**
 * The estimated distribution of one channel's values, from voxels sampled
 * from each chunk when it loaded (one per 1024, from 1024 to 8192 per chunk).
 * Each sample stands for its share of its chunk's voxels, so partial chunks
 * are not overweighted. Past about 65,536 samples, they are thinned evenly
 * across chunks. NaN values are ignored.
 */
export class DataDistribution {
  /** Channel index. */
  public readonly channel: number;
  /** Level of detail the samples come from. */
  public readonly lod: number;
  /** Chunks the samples come from. */
  public readonly chunkCount: number;
  /** Voxels in those chunks. */
  public readonly voxelCount: number;
  /** The mean value. */
  public readonly mean: number;
  /** The standard deviation of the values. */
  public readonly standardDeviation: number;
  private readonly values_: Float64Array;
  private readonly cumulative_: Float64Array;

  constructor(channel: number, lod: number, chunks: readonly Chunk[]) {
    this.channel = channel;
    this.lod = lod;
    this.chunkCount = chunks.length;

    // Past MAX_SAMPLES, keep every stride-th sample of each chunk; they are
    // already spread over the chunk, so this thins them evenly.
    let available = 0;
    for (const chunk of chunks) available += chunk.samples!.length;
    const stride = Math.max(1, Math.ceil(available / MAX_SAMPLES));

    // Chunks of one shape share a weight, so a few native sorts and merges
    // replace sorting every sample with a comparator.
    const groups = new Map<number, number[]>();
    let voxelCount = 0;
    for (const chunk of chunks) {
      const samples = chunk.samples!;
      const voxels = chunk.shape.x * chunk.shape.y * chunk.shape.z;
      const weight = voxels / Math.ceil(samples.length / stride);
      voxelCount += voxels;
      let group = groups.get(weight);
      if (group === undefined) groups.set(weight, (group = []));
      for (let j = 0; j < samples.length; j += stride) {
        if (!Number.isNaN(samples[j])) group.push(samples[j]);
      }
    }
    this.voxelCount = voxelCount;

    let sorted: WeightedValues[] = [...groups].map(([weight, values]) => {
      const sortedValues = Float64Array.from(values).sort();
      return {
        values: sortedValues,
        weights: new Float64Array(sortedValues.length).fill(weight),
      };
    });
    while (sorted.length > 1) {
      const merged = [];
      for (let i = 0; i + 1 < sorted.length; i += 2) {
        merged.push(merge(sorted[i], sorted[i + 1]));
      }
      if (sorted.length % 2 === 1) merged.push(sorted[sorted.length - 1]);
      sorted = merged;
    }

    const { values, weights } = sorted[0] ?? {
      values: new Float64Array(0),
      weights: new Float64Array(0),
    };
    this.values_ = values;
    this.cumulative_ = new Float64Array(values.length);
    let totalWeight = 0;
    let weightedSum = 0;
    for (let i = 0; i < values.length; i++) {
      totalWeight += weights[i];
      weightedSum += weights[i] * values[i];
      this.cumulative_[i] = totalWeight;
    }
    const mean = weightedSum / totalWeight;
    let weightedSquares = 0;
    for (let i = 0; i < values.length; i++) {
      this.cumulative_[i] /= totalWeight;
      weightedSquares += weights[i] * (values[i] - mean) ** 2;
    }
    this.mean = mean;
    this.standardDeviation = Math.sqrt(weightedSquares / totalWeight);
  }

  /** Number of sampled voxels. */
  public get sampleCount(): number {
    return this.values_.length;
  }

  /** The smallest sampled value. */
  public get min(): number {
    return this.values_[0];
  }

  /** The largest sampled value. */
  public get max(): number {
    return this.values_[this.values_.length - 1];
  }

  /** The value at or below which fraction `p` of the voxels lie. */
  public quantile(p: number): number {
    const index = lowerBound(this.cumulative_, Math.min(Math.max(p, 0), 1));
    return this.values_[Math.min(index, this.values_.length - 1)];
  }

  /** The fraction of voxels at or below `value`. */
  public cdf(value: number): number {
    const index = upperBound(this.values_, value);
    return index === 0 ? 0 : this.cumulative_[index - 1];
  }

  /** A histogram over `range`, by default the sampled range. */
  public histogram(
    options: { bins?: number; range?: [number, number] } = {}
  ): DataHistogram {
    const bins = options.bins ?? 256;
    const range = options.range ?? [this.min, this.max];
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
      if (value < lo) below += fraction;
      else if (value > hi) above += fraction;
      else
        fractions[Math.min(bins - 1, Math.floor((value - lo) * scale))] +=
          fraction;
    }
    return { range: [lo, hi], fractions, below, above };
  }
}

// One distribution per channel from the chunks' samples, each from a single
// level: `options.lod` or the sampled level closest to `preferredLod`, the
// coarser on a tie.
export function estimateDataDistributions(
  chunks: Iterable<Chunk>,
  preferredLod: number,
  options: DataDistributionOptions = {}
): DataDistribution[] {
  const byChannel = new Map<number, Map<number, Chunk[]>>();
  for (const chunk of chunks) {
    if (chunk.samples === undefined || chunk.samples.length === 0) continue;
    if (options.lod !== undefined && chunk.lod !== options.lod) continue;
    const c = chunk.chunkIndex.c;
    let byLod = byChannel.get(c);
    if (byLod === undefined) byChannel.set(c, (byLod = new Map()));
    let group = byLod.get(chunk.lod);
    if (group === undefined) byLod.set(chunk.lod, (group = []));
    group.push(chunk);
  }

  const distributions: DataDistribution[] = [];
  for (const [channel, byLod] of byChannel) {
    let best: number | undefined;
    for (const lod of byLod.keys()) {
      if (
        best === undefined ||
        Math.abs(lod - preferredLod) < Math.abs(best - preferredLod) ||
        (Math.abs(lod - preferredLod) === Math.abs(best - preferredLod) &&
          lod > best)
      ) {
        best = lod;
      }
    }
    const distribution = new DataDistribution(
      channel,
      best!,
      byLod.get(best!)!
    );
    if (distribution.sampleCount > 0) distributions.push(distribution);
  }
  return distributions.sort((a, b) => a.channel - b.channel);
}

type WeightedValues = { values: Float64Array; weights: Float64Array };

function merge(a: WeightedValues, b: WeightedValues): WeightedValues {
  const n = a.values.length + b.values.length;
  const values = new Float64Array(n);
  const weights = new Float64Array(n);
  let i = 0;
  let j = 0;
  for (let k = 0; k < n; k++) {
    if (
      j >= b.values.length ||
      (i < a.values.length && a.values[i] <= b.values[j])
    ) {
      values[k] = a.values[i];
      weights[k] = a.weights[i++];
    } else {
      values[k] = b.values[j];
      weights[k] = b.weights[j++];
    }
  }
  return { values, weights };
}

function lowerBound(array: Float64Array, value: number): number {
  let lo = 0;
  let hi = array.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (array[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(array: Float64Array, value: number): number {
  let lo = 0;
  let hi = array.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (array[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
