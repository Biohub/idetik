import { describe, expect, test } from "vitest";
import { ChunkManager } from "@/data/chunk_manager";
import { createNoPrefetchPolicy } from "@/core/image_source_policy";
import { Chunk, ChunkSource, SourceDimensionMap } from "@/data/chunk";
import { setChunkData } from "@/data/chunk_memory";
import { estimateDataDistributions } from "@/data/data_distribution";
import { Box2 } from "@/math/box2";
import { vec2 } from "gl-matrix";
import { makeChunk, waitFor } from "./helpers";

describe("data distribution", () => {
  test("weights samples by their chunk's voxels", () => {
    const full = makeChunk({
      shape: { x: 10, y: 10, z: 10 },
      samples: new Uint16Array([0, 0, 0, 0]),
    });
    const edge = makeChunk({
      shape: { x: 10, y: 10, z: 1 },
      samples: new Uint16Array([10, 10, 10, 10]),
    });

    const [distribution] = estimateDataDistributions([full, edge], 0);

    expect(distribution.voxelCount).toBe(1100);
    expect(distribution.cdf(0)).toBeCloseTo(1000 / 1100);
    expect(distribution.quantile(0.9)).toBe(0);
    expect(distribution.quantile(0.95)).toBe(10);
    const mean = (100 * 10) / 1100;
    expect(distribution.mean).toBeCloseTo(mean);
    expect(distribution.standardDeviation).toBeCloseTo(
      Math.sqrt((1000 * mean ** 2 + 100 * (10 - mean) ** 2) / 1100)
    );
  });

  test("keeps samples after the chunk's data is freed on upload", async () => {
    const source: ChunkSource = {
      loader: {
        getSourceDimensionMap: () => dimensions,
        getBytesPerElement: () => 2,
        loadChunkData: async (chunk: Chunk) => {
          const voxels = chunk.shape.x * chunk.shape.y * chunk.shape.z;
          setChunkData(chunk, new Uint16Array(voxels).fill(7));
        },
      },
    };
    const manager = new ChunkManager(() => {});
    const view = manager.addView(source, createNoPrefetchPolicy());
    view.updateChunksForImage(
      { z: 0, t: 0 },
      {
        worldViewRect: new Box2(vec2.fromValues(0, 0), vec2.fromValues(64, 64)),
        bufferWidthPx: 64,
      }
    );

    manager.update();
    await waitFor(() => {
      manager.update();
      return view.getChunksToRender().length > 0;
    });

    const [chunk] = view.getChunksToRender();
    expect(chunk.data).toBeUndefined();
    expect(chunk.samples?.length).toBeGreaterThan(0);
    const [distribution] = estimateDataDistributions([chunk], 0);
    expect(distribution.quantile(0.5)).toBe(7);
  });
});

const dimensions: SourceDimensionMap = {
  x: {
    name: "x",
    index: 0,
    lods: [{ size: 64, scale: 1, chunkSize: 64, translation: 0 }],
  },
  y: {
    name: "y",
    index: 1,
    lods: [{ size: 64, scale: 1, chunkSize: 64, translation: 0 }],
  },
  numLods: 1,
};
