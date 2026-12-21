// Volumes of labels for testing label trees, shared by the tests of the
// encoder and of the shader lookup.

export type LabelVolume = {
  data: Uint32Array;
  size: readonly [number, number, number];
};

/**
 * Three levels, not a multiple of four, with regions of one label, two
 * labels, a few labels and a different label in every voxel, so that
 * blocks of every kind occur, and labels near 2^32.
 */
export function mixedVolume(): LabelVolume {
  const size = [37, 22, 19] as const;
  const data = new Uint32Array(size[0] * size[1] * size[2]);
  for (let z = 0; z < size[2]; z++) {
    for (let y = 0; y < size[1]; y++) {
      for (let x = 0; x < size[0]; x++) {
        let label = 0;
        if (x >= 28) label = 0xfffffff0 + ((x * 7 + y * 3 + z) % 5);
        else if (x >= 20) label = 1 + x + size[0] * (y + size[1] * z);
        else if (x >= 12) label = 40 + ((x + 2 * y + 3 * z) % 11);
        else if (z >= 9) label = 7;
        else if (x + y + z < 9) label = 3;
        data[x + size[0] * (y + size[1] * z)] = label;
      }
    }
  }
  return { data, size };
}

/**
 * Random boxes of labels over background: how many, how large and how
 * many distinct labels vary with the seed.
 */
export function randomVolume(
  seed: number,
  size: readonly [number, number, number]
): Uint32Array {
  let state = seed;
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  const data = new Uint32Array(size[0] * size[1] * size[2]);
  const boxes = 1 + random(40);
  const labels = 1 + random(seed % 2 === 0 ? 4 : 300);
  for (let b = 0; b < boxes; b++) {
    const label =
      random(5) === 0
        ? 0
        : 1 + random(labels) + (random(8) === 0 ? 0xfffffff0 - labels : 0);
    const lo = size.map((n) => random(n));
    const hi = size.map((n, i) =>
      Math.min(n, lo[i] + 1 + random(seed % 3 === 0 ? 3 : 24))
    );
    for (let z = lo[2]; z < hi[2]; z++)
      for (let y = lo[1]; y < hi[1]; y++)
        for (let x = lo[0]; x < hi[0]; x++)
          data[x + size[0] * (y + size[1] * z)] = label;
  }
  return data;
}

/** Random volumes of two to five levels, some not multiples of four. */
export function randomVolumes(): LabelVolume[] {
  const sizes = [
    [16, 16, 16],
    [20, 9, 33],
    [64, 64, 12],
    [70, 40, 21],
    [300, 6, 5],
  ] as const;
  return Array.from({ length: 25 }, (_, i) => {
    const size = sizes[i % sizes.length];
    return { data: randomVolume(i + 1, size), size };
  });
}
