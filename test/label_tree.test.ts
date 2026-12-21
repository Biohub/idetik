import { expect, test } from "vitest";
import { mixedVolume, randomVolumes } from "./label_tree_volumes";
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
  const { data, size } = mixedVolume();
  expect(roundTrip(data, size)).toBe(0);
});

test("8- and 16-bit labels read back", () => {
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

test("every voxel of random chunks reads back", () => {
  for (const { data, size } of randomVolumes()) {
    expect(roundTrip(data, size)).toBe(0);
  }
});
