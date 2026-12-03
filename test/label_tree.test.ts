import { expect, test } from "vitest";
import { encodeLabelTreeReference } from "./label_tree_reference";
import {
  encodeLabelTree,
  labelTreeLabel,
  labelTreeLevels,
} from "@/data/labels/label_tree";

function roundTrip(
  data: Uint8Array | Uint16Array | Uint32Array,
  size: readonly [number, number, number]
) {
  const words = encodeLabelTree(data, size);
  const levels = labelTreeLevels(size);
  let wrong = 0;
  for (let z = 0; z < size[2]; z++) {
    for (let y = 0; y < size[1]; y++) {
      for (let x = 0; x < size[0]; x++) {
        const label = data[x + size[0] * (y + size[1] * z)];
        if (labelTreeLabel(words, levels, x, y, z) !== label) wrong++;
      }
    }
  }
  return wrong;
}

test("every voxel of an encoded chunk reads back", () => {
  // Three levels, not a multiple of four, with regions of one label, two
  // labels, a few labels and a different label in every voxel.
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
  expect(roundTrip(data, size)).toBe(0);
});

test("narrow labels read back, compared a word at a time", () => {
  const size = [32, 16, 8] as const;
  for (const Type of [Uint8Array, Uint16Array]) {
    const data = new Type(size[0] * size[1] * size[2]);
    for (let i = 0; i < data.length; i++) {
      const x = i % size[0];
      const z = Math.floor(i / (size[0] * size[1]));
      data[i] = x >= 16 ? 200 : z >= 4 && x % 5 === 0 ? 9 : 0;
    }
    expect(roundTrip(data, size)).toBe(0);
  }
});

test("a chunk of background alone takes no words", () => {
  const size = [16, 16, 16] as const;
  const words = encodeLabelTree(new Uint8Array(16 ** 3), size);
  expect(words.length).toBe(0);
  expect(labelTreeLabel(words, labelTreeLevels(size), 3, 4, 5)).toBe(0);
});

// Volumes of random boxes of labels over background: how many, how large
// and how many distinct labels vary, so that blocks of every kind occur.
function randomVolume(seed: number, size: readonly [number, number, number]) {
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

test("the encoder agrees with the reference encoder", () => {
  const sizes = [
    [16, 16, 16],
    [20, 9, 33],
    [64, 64, 12],
    [70, 40, 21],
  ] as const;
  for (let seed = 1; seed <= 24; seed++) {
    const size = sizes[seed % sizes.length];
    const data = randomVolume(seed, size);
    const levels = labelTreeLevels(size);
    const words = encodeLabelTree(data, size);
    const reference = encodeLabelTreeReference(data, size);
    // Blocks may be written in a different order, so the words can
    // differ; the size and every voxel must not.
    expect(words.length).toBe(reference.length);
    let wrong = 0;
    for (let z = 0; z < size[2]; z++)
      for (let y = 0; y < size[1]; y++)
        for (let x = 0; x < size[0]; x++) {
          const label = data[x + size[0] * (y + size[1] * z)];
          if (labelTreeLabel(words, levels, x, y, z) !== label) wrong++;
          if (labelTreeLabel(reference, levels, x, y, z) !== label) wrong++;
        }
    expect(wrong).toBe(0);
  }
});
