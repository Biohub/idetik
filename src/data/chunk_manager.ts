import { Chunk, ChunkSource } from "./chunk";
import { SliceAxes } from "../math/axes";
import { ChunkQueue, comparePriority } from "./chunk_queue";
import { chunkMemoryStats, clearChunkData } from "./chunk_memory";
import { ChunkStore } from "./chunk_store";
import { computeSourceChunkStats, SourceChunkStats } from "./chunk_stats";
import { ChunkStoreView } from "./chunk_store_view";
import { ImageSourcePolicy } from "../core/image_source_policy";
import { Texture, textureStorageBytes } from "../objects/textures/texture";
import { LabelTreeTexture } from "../objects/textures/label_tree_texture";
import { Texture3D } from "../objects/textures/texture_3d";
import { Logger } from "../utilities/logger";

/**
 * A snapshot of the chunk request queue.
 */
export type QueueStats = {
  /** Number of requests waiting to start. */
  pending: number;
  /** Number of requests currently in flight. */
  running: number;
  /** Number of loaded chunks waiting for GPU upload. */
  awaitingUpload: number;
};

const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const DEFAULT_MAX_GPU_UPLOADS_PER_UPDATE = 4;

export class ChunkManager {
  private readonly stores_: { source: ChunkSource; store: ChunkStore }[] = [];
  private readonly awaitingUpload_ = new Map<
    Chunk,
    { source: ChunkSource; store: ChunkStore }
  >();
  private readonly queue_: ChunkQueue;

  private readonly uploadTexture_?: (texture: Texture) => void;
  private readonly disposeTexture_?: (texture: Texture) => void;
  private readonly getGpuResidentBytes_: () => number;
  private memoryLimitBytes_: number;
  private oversizedWarned_ = false;
  private readonly maxGpuUploadsPerUpdate_: number;
  private readonly maxTextureSize_: number;
  // The total size of each label source's uploaded trees, and how many.
  private readonly labelTreeBytes_ = new WeakMap<
    ChunkStore,
    { bytes: number; count: number }
  >();

  constructor(
    uploadTexture?: (texture: Texture) => void,
    disposeTexture?: (texture: Texture) => void,
    getGpuResidentBytes: () => number = () => 0,
    memoryLimitBytes: number = Infinity,
    maxConcurrentRequests: number = DEFAULT_MAX_CONCURRENT_REQUESTS,
    maxGpuUploadsPerUpdate: number = DEFAULT_MAX_GPU_UPLOADS_PER_UPDATE,
    maxTextureSize: number = Infinity
  ) {
    this.uploadTexture_ = uploadTexture;
    this.disposeTexture_ = disposeTexture;
    this.getGpuResidentBytes_ = getGpuResidentBytes;
    this.memoryLimitBytes_ = memoryLimitBytes;
    this.maxGpuUploadsPerUpdate_ = Math.max(1, maxGpuUploadsPerUpdate);
    this.maxTextureSize_ = maxTextureSize;
    this.queue_ = new ChunkQueue(maxConcurrentRequests);
  }

  public get memoryLimitBytes(): number {
    return this.memoryLimitBytes_;
  }

  public set memoryLimitBytes(value: number) {
    this.memoryLimitBytes_ = value;
  }

  public get queueStats(): QueueStats {
    return {
      pending: this.queue_.pendingCount,
      running: this.queue_.runningCount,
      awaitingUpload: this.awaitingUpload_.size,
    };
  }

  public get memoryStats() {
    return chunkMemoryStats();
  }

  public get sourceChunkStats(): SourceChunkStats[] {
    return this.stores_.map(({ source, store }) =>
      computeSourceChunkStats(source, store)
    );
  }

  public addView(
    source: ChunkSource,
    policy: ImageSourcePolicy,
    axes?: SliceAxes
  ): ChunkStoreView {
    let store = this.stores_.find((s) => s.source === source)?.store;
    if (!store) {
      store = new ChunkStore(source.loader.getSourceDimensionMap());
      this.stores_.push({ source, store });
    }
    return store.addView(policy, axes);
  }

  public update() {
    const candidates: {
      source: ChunkSource;
      store: ChunkStore;
      chunk: Chunk;
    }[] = [];

    for (const { source, store } of this.stores_) {
      const updatedChunks = store.updateAndCollectChunkChanges();

      for (const chunk of updatedChunks) {
        if (chunk.priority === null) {
          this.releaseChunk(chunk);
        } else {
          chunk.releasedAt = undefined;
          if (chunk.state === "queued") {
            candidates.push({ source, store, chunk });
          }
        }
      }
    }

    this.uploadLoadedChunks();
    this.enqueueWithinBudget(candidates);
    this.queue_.flush();

    for (const { store } of this.stores_) {
      store.forgetUnusedChunks((chunk) => {
        this.awaitingUpload_.delete(chunk);
        clearChunkData(chunk);
      });
    }

    for (let i = this.stores_.length - 1; i >= 0; i--) {
      const { store } = this.stores_[i];
      if (!store.canDispose()) continue;

      for (const chunk of [...store.residentChunks]) {
        this.disposeChunkTexture(store, chunk);
        chunk.state = "unloaded";
      }
      this.stores_.splice(i, 1);
    }
  }

  private releaseChunk(chunk: Chunk) {
    this.queue_.cancel(chunk);

    if (chunk.texture !== undefined) {
      chunk.releasedAt ??= performance.now();
      return;
    }

    this.awaitingUpload_.delete(chunk);
    clearChunkData(chunk);
    if (chunk.state === "loaded") chunk.state = "unloaded";
  }

  private enqueueWithinBudget(
    candidates: { source: ChunkSource; store: ChunkStore; chunk: Chunk }[]
  ) {
    if (candidates.length === 0) {
      this.oversizedWarned_ = false;
      return;
    }

    candidates.sort((a, b) => comparePriority(a.chunk, b.chunk));

    let committedBytes = this.getGpuResidentBytes_();
    const victims = this.evictionCandidates();
    let oversized = false;

    for (const { source, store, chunk } of candidates) {
      const bytes = this.chunkBytes(source, store, chunk);

      // A chunk that can never fit must not trigger eviction. It would drain
      // the entire cache and still be skipped.
      if (bytes > this.memoryLimitBytes_) {
        oversized = true;
        continue;
      }

      if (committedBytes + bytes > this.memoryLimitBytes_) {
        committedBytes = this.evictWorseChunks(
          committedBytes,
          bytes,
          chunk,
          victims
        );
      }

      if (committedBytes + bytes > this.memoryLimitBytes_) continue;

      committedBytes += bytes;
      if (this.queue_.has(chunk)) continue;
      this.queue_.enqueue(chunk, async (signal) => {
        await source.loader.loadChunkData(chunk, signal);
        if (!signal.aborted) this.awaitingUpload_.set(chunk, { source, store });
      });
    }

    if (oversized && !this.oversizedWarned_) {
      Logger.warn(
        "ChunkManager",
        "Some visible chunks exceed the memory limit and will not load"
      );
    }
    this.oversizedWarned_ = oversized;
  }

  private evictionCandidates(): {
    store: ChunkStore;
    chunk: Chunk;
    drawn: boolean;
  }[] {
    const victims: { store: ChunkStore; chunk: Chunk; drawn: boolean }[] = [];

    for (const { store } of this.stores_) {
      const drawn = new Set(
        store.views.flatMap((view) => view.getChunksToRender())
      );
      for (const chunk of store.residentChunks) {
        if (chunk.visible) continue;
        victims.push({ store, chunk, drawn: drawn.has(chunk) });
      }
    }

    return victims.sort((x, y) => {
      if (x.drawn !== y.drawn) return x.drawn ? 1 : -1;
      const byRankDescending = -comparePriority(x.chunk, y.chunk);
      if (byRankDescending !== 0) return byRankDescending;
      return (x.chunk.releasedAt ?? 0) - (y.chunk.releasedAt ?? 0);
    });
  }

  private evictWorseChunks(
    committedBytes: number,
    pendingBytes: number,
    candidate: Chunk,
    victims: { store: ChunkStore; chunk: Chunk; drawn: boolean }[]
  ): number {
    while (
      committedBytes + pendingBytes > this.memoryLimitBytes_ &&
      victims.length > 0 &&
      comparePriority(victims[0].chunk, candidate) > 0 &&
      (!victims[0].drawn || candidate.visible)
    ) {
      const victim = victims.shift()!;
      if (victim.chunk.texture === undefined) continue;

      committedBytes -= textureStorageBytes(victim.chunk.texture);
      this.disposeChunkTexture(victim.store, victim.chunk);
      victim.chunk.state = "unloaded";
      victim.chunk.releasedAt = undefined;
    }

    return committedBytes;
  }

  private chunkBytes(
    source: ChunkSource,
    store: ChunkStore,
    chunk: Chunk
  ): number {
    const bytesPerElement = source.loader.getBytesPerElement();
    const voxelBytes =
      chunk.shape.x * chunk.shape.y * chunk.shape.z * bytesPerElement;
    if (source.chunkEncoding !== "label_tree") return voxelBytes;
    // A tree's size depends on its labels, so it is known only once the
    // chunk is encoded. Estimate from the source's trees so far. Before any
    // have loaded, guess an eighth of the voxels' bytes: the densest
    // segmentations measured need about a sixth, sparse labels far less.
    const trees = this.labelTreeBytes_.get(store);
    return trees ? trees.bytes / trees.count : voxelBytes / 8;
  }

  private uploadLoadedChunks() {
    if (!this.uploadTexture_ || this.awaitingUpload_.size === 0) return;

    const pending = [...this.awaitingUpload_.keys()].sort(comparePriority);
    const count = Math.min(pending.length, this.maxGpuUploadsPerUpdate_);

    for (let i = 0; i < count; i++) {
      const chunk = pending[i];
      const { source, store } = this.awaitingUpload_.get(chunk)!;
      this.awaitingUpload_.delete(chunk);
      const texture =
        source.chunkEncoding === "label_tree"
          ? this.createLabelTreeTexture(store, chunk)
          : Texture3D.createWithChunk(chunk);
      this.uploadTexture_(texture);
      store.setChunkTexture(chunk, texture);
      // A label tree's words stay on the chunk while it is resident: they
      // are small, and picking reads labels from them on the CPU.
      if (source.chunkEncoding === "label_tree") texture.releaseCpuData();
      else clearChunkData(chunk);
    }
  }

  private createLabelTreeTexture(store: ChunkStore, chunk: Chunk) {
    const texture = new LabelTreeTexture(
      chunk.data as Uint32Array,
      chunk.shape,
      this.maxTextureSize_
    );
    const trees = this.labelTreeBytes_.get(store) ?? { bytes: 0, count: 0 };
    trees.bytes += textureStorageBytes(texture);
    trees.count += 1;
    this.labelTreeBytes_.set(store, trees);
    return texture;
  }

  private disposeChunkTexture(store: ChunkStore, chunk: Chunk) {
    const texture = store.clearChunkTexture(chunk);
    if (texture !== undefined) this.disposeTexture_?.(texture);
    clearChunkData(chunk);
  }
}
