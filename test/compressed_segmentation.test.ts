import { expect, test } from "vitest";
import {
  compressedSegmentationLabel,
  encodeCompressedSegmentation,
} from "@/data/cs/compressed_segmentation";

test("every voxel of an encoded chunk reads back", () => {
  // Not a multiple of the block size, with blocks of one label, a few
  // labels and many labels.
  const size = [21, 13, 10] as const;
  const data = new Uint32Array(size[0] * size[1] * size[2]);
  for (let z = 0; z < size[2]; z++) {
    for (let y = 0; y < size[1]; y++) {
      for (let x = 0; x < size[0]; x++) {
        let label = 0;
        if (x >= 16) label = 0xfffffff0 + ((x * 7 + y * 3 + z) % 5);
        else if (x >= 8) label = 1 + x + size[0] * (y + size[1] * z);
        else if (z >= 8) label = 7;
        data[x + size[0] * (y + size[1] * z)] = label;
      }
    }
  }

  const words = encodeCompressedSegmentation(data, size);
  for (let z = 0; z < size[2]; z++) {
    for (let y = 0; y < size[1]; y++) {
      for (let x = 0; x < size[0]; x++) {
        expect(compressedSegmentationLabel(words, size, x, y, z)).toBe(
          data[x + size[0] * (y + size[1] * z)]
        );
      }
    }
  }
});

test("a chunk of background alone takes no words", () => {
  const size = [16, 16, 16] as const;
  const words = encodeCompressedSegmentation(new Uint8Array(16 ** 3), size);
  expect(words.length).toBe(0);
  expect(compressedSegmentationLabel(words, size, 3, 4, 5)).toBe(0);
});
