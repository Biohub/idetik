import { Chunk, ChunkSource, SliceCoordinates } from "../data/chunk";
import { Layer, type LayerProps } from "../core/layer";
import type { ClipRegion } from "../core/clip_region";
import { Camera } from "../objects/cameras/camera";
import { Viewport } from "../core/viewport";
import { VolumeRenderable } from "../objects/renderable/volume_renderable";
import type { Texture } from "../objects/textures/texture";
import type { IdetikContext } from "../idetik";
import { ChunkStoreView, INTERNAL_POLICY_KEY } from "../data/chunk_store_view";
import {
  createExplorationPolicy,
  ImageSourcePolicy,
} from "../core/image_source_policy";
import { RenderablePool } from "../utilities/renderable_pool";
import { vec3 } from "gl-matrix";
import {
  ChannelProps,
  ChannelsEnabled,
  validateChannelPropsCount,
} from "../core/channel";

/**
 * Initialization properties shared by the layers that draw a chunked
 * image source as a volume.
 */
export type ChunkedVolumeLayerProps = {
  /** The chunked image source to stream from. */
  source: ChunkSource;
  /** Selects `t` and `c`. Spatial axes are ignored. */
  sliceCoords: SliceCoordinates;
  /** Streaming policy. Defaults to the exploration policy. */
  policy?: ImageSourcePolicy;
  /** Per-channel appearance. Length must match the source. */
  channelProps?: ChannelProps[];
  /** A shape the volume is kept inside. Defaults to none. */
  clipRegion?: ClipRegion | null;
};

const INTERACTIVE_STEP_SIZE_SCALE = 2.0;

/**
 * The part of a volume layer that does not depend on how rays are
 * combined: it streams the chunks the view needs and keeps a
 * {@link VolumeRenderable} over each group of chunks that share a place.
 * {@link VolumeLayer} and the other volume layers extend it with how they
 * draw. While the camera moves the ray march step size is doubled to keep
 * interaction responsive.
 */
export abstract class ChunkedVolumeLayer
  extends Layer
  implements ChannelsEnabled
{
  private readonly source_: ChunkSource;
  private readonly sliceCoords_: SliceCoordinates;
  private readonly currentVolumes_: Map<string, VolumeRenderable> = new Map();
  private renderedChunks_: { chunk: Chunk; texture: Texture | undefined }[] =
    [];
  private readonly volumeToPoolKey_: Map<VolumeRenderable, string> = new Map();
  private readonly pool_ = new RenderablePool<VolumeRenderable>();
  private readonly initialChannelProps_?: ChannelProps[];
  private readonly channelChangeCallbacks_: Array<() => void> = [];
  private policy_: ImageSourcePolicy;
  private chunkStoreView_?: ChunkStoreView;
  private channelProps_?: ChannelProps[];
  private interactiveStepSizeScale_ = 1.0;
  private previousRelativeStepSize_ = 1.0;

  /** Ray march step size relative to voxel size. Defaults to `1`. */
  public relativeStepSize = 1.0;

  /** Rays stop at layers that hide what is behind them. */
  protected override requiresSceneDepth_ = true;

  // TODO: Make a debug config object to manage debug options
  private debugShowWireframes_ = false;

  /** Whether chunk bounding wireframes are drawn for debugging. */
  public get debugShowWireframes() {
    return this.debugShowWireframes_;
  }

  /** @param value - Whether to draw chunk wireframes. */
  public set debugShowWireframes(value: boolean) {
    if (this.debugShowWireframes_ === value) return;
    for (const volume of this.currentVolumes_.values()) {
      volume.wireframeEnabled = value;
    }
    this.debugShowWireframes_ = value;
    this.invalidate();
  }

  /**
   * Sets the streaming policy at runtime and reschedules loading. The
   * volume renders the level of detail given by the policy's `lod.min`.
   *
   * @param newPolicy - The policy to apply.
   */
  public set imageSourcePolicy(newPolicy: ImageSourcePolicy) {
    if (this.policy_ !== newPolicy) {
      this.policy_ = newPolicy;
      if (this.chunkStoreView_) {
        this.chunkStoreView_.setImageSourcePolicy(
          newPolicy,
          INTERNAL_POLICY_KEY
        );
      }
    }
  }

  /**
   * Applies new per-channel appearance settings to all visible volumes
   * and notifies channel change callbacks.
   *
   * @param channelProps - One entry per source channel.
   */
  public setChannelProps(channelProps: ChannelProps[]) {
    this.channelProps_ = channelProps;
    for (const volume of this.currentVolumes_.values()) {
      volume.setChannelProps(channelProps);
    }
    this.invalidate();
    this.channelChangeCallbacks_.forEach((callback) => {
      callback();
    });
  }

  /** The current per-channel appearance settings. */
  public get channelProps(): ChannelProps[] | undefined {
    return this.channelProps_;
  }

  /** Restores the channel settings passed at construction. */
  public resetChannelProps(): void {
    if (this.initialChannelProps_ !== undefined) {
      this.setChannelProps(this.initialChannelProps_);
    }
  }

  /**
   * Registers a callback invoked after every channel settings change.
   *
   * @param callback - The callback to add.
   */
  public addChannelChangeCallback(callback: () => void): void {
    this.channelChangeCallbacks_.push(callback);
  }

  /**
   * Removes a previously registered channel change callback.
   *
   * @param callback - The callback to remove.
   */
  public removeChannelChangeCallback(callback: () => void): void {
    const index = this.channelChangeCallbacks_.indexOf(callback);
    if (index === -1) {
      throw new Error(`Callback to remove could not be found: ${callback}`);
    }
    this.channelChangeCallbacks_.splice(index, 1);
  }

  protected constructor(
    {
      source,
      sliceCoords,
      policy,
      channelProps,
      clipRegion,
    }: ChunkedVolumeLayerProps,
    layerProps: LayerProps
  ) {
    super(layerProps);
    this.source_ = source;
    this.sliceCoords_ = sliceCoords;
    this.policy_ = policy ?? createExplorationPolicy();
    this.initialChannelProps_ = channelProps;
    this.channelProps_ = channelProps;
    this.clipRegion_ = clipRegion ?? null;
    this.setState("initialized");
  }

  /**
   * A shape the volume is kept inside, or `null` for none: only the part
   * of the volume inside it is drawn, and only the chunks that reach into
   * its bounds are loaded. Other layers in the viewport are not affected.
   */
  public get clipRegion(): ClipRegion | null {
    return this.clipRegion_;
  }

  /** @param value - The region to clip to, or `null` to stop clipping. */
  public set clipRegion(value: ClipRegion | null) {
    if (value === this.clipRegion_) return;
    this.clipRegion_ = value;
    this.invalidate();
  }

  /** Creates a renderable for a group of chunks that share a place. */
  protected abstract createVolume(): VolumeRenderable;

  /** Puts the volumes in the order they are to be drawn in. */
  protected abstract orderVolumes(
    volumes: VolumeRenderable[],
    camera: Camera
  ): void;

  /**
   * Reports whether a subclass's own appearance settings changed since the
   * last frame. Called once per frame from {@link update}.
   */
  protected updateAppearance(): boolean {
    return false;
  }

  /**
   * Streams chunks for the current view and rebuilds the volumes in
   * drawing order. Called automatically once per frame.
   *
   * @param viewport - The viewport being rendered.
   */
  public update(viewport?: Viewport): boolean {
    if (!viewport || !this.chunkStoreView_) {
      return false;
    }

    const volumesChanged = this.updateVolumes(viewport);

    const isCameraMoving = viewport.cameraControls?.isMoving ?? false;
    const stepSizeScale = isCameraMoving ? INTERACTIVE_STEP_SIZE_SCALE : 1.0;
    const stepSizeChanged =
      stepSizeScale !== this.interactiveStepSizeScale_ ||
      this.relativeStepSize !== this.previousRelativeStepSize_;
    this.interactiveStepSizeScale_ = stepSizeScale;
    this.previousRelativeStepSize_ = this.relativeStepSize;

    const appearanceChanged = this.updateAppearance();

    return volumesChanged || stepSizeChanged || appearanceChanged;
  }

  /** Returns the ray marching uniforms for this layer. */
  public override getUniforms(): Record<string, unknown> {
    return {
      u_relativeStepSize:
        this.relativeStepSize * this.interactiveStepSizeScale_,
    };
  }

  private getOrCreateVolume(key: string, chunks: Chunk[]): VolumeRenderable {
    const existing = this.currentVolumes_.get(key);
    if (existing) {
      for (const chunk of chunks) existing.updateVolumeWithChunk(chunk);
      return existing;
    }

    const poolKey = poolKeyForChunk(chunks[0]);
    const volume = this.pool_.acquire(poolKey) ?? this.createVolume();
    volume.setChannelProps(this.channelProps_ ?? []);
    this.volumeToPoolKey_.set(volume, poolKey);

    for (const chunk of chunks) volume.updateVolumeWithChunk(chunk);
    this.updateVolumeTransform(volume, chunks[0]);
    return volume;
  }

  /** @hidden */
  protected attach(context: IdetikContext) {
    this.chunkStoreView_ = context.chunkManager.addView(
      this.source_,
      this.policy_
    );

    validateChannelPropsCount(
      this.channelProps_,
      this.chunkStoreView_.channelCount
    );
  }

  /** @hidden */
  protected detach(_context: IdetikContext) {
    for (const volume of this.currentVolumes_.values()) {
      this.releaseAndRemoveVolume(volume);
    }
    this.currentVolumes_.clear();
    this.renderedChunks_ = [];
    this.clearObjects();
    this.chunkStoreView_?.dispose();
    this.chunkStoreView_ = undefined;
  }

  private updateChunks(): boolean {
    if (!this.chunkStoreView_) {
      return false;
    }

    if (this.state !== "ready") this.setState("ready");

    const chunksToRender = this.chunkStoreView_.getChunksToRender();

    const chunksChanged =
      chunksToRender.length !== this.renderedChunks_.length ||
      chunksToRender.some(
        (chunk, index) =>
          chunk !== this.renderedChunks_[index].chunk ||
          chunk.texture !== this.renderedChunks_[index].texture
      );

    if (!chunksChanged) return false;

    const groupedChunks = groupBySpatialIndex(chunksToRender);
    for (const [key, volume] of this.currentVolumes_) {
      if (!groupedChunks.has(key)) {
        this.releaseAndRemoveVolume(volume);
        this.currentVolumes_.delete(key);
      }
    }

    for (const [key, chunks] of groupedChunks) {
      const volume = this.getOrCreateVolume(key, chunks);
      volume.wireframeEnabled = this.debugShowWireframes;
      this.currentVolumes_.set(key, volume);
    }

    this.renderedChunks_ = chunksToRender.map((chunk) => ({
      chunk,
      texture: chunk.texture,
    }));

    return true;
  }

  private updateVolumeTransform(volume: VolumeRenderable, chunk: Chunk) {
    const worldSize = {
      x: chunk.shape.x * chunk.scale.x,
      y: chunk.shape.y * chunk.scale.y,
      z: chunk.shape.z * chunk.scale.z,
    };
    volume.transform.setScale([worldSize.x, worldSize.y, worldSize.z]);
    vec3.set(volume.voxelScale, chunk.scale.x, chunk.scale.y, chunk.scale.z);
    const originOffset = {
      x: (chunk.shape.x * chunk.scale.x) / 2,
      y: (chunk.shape.y * chunk.scale.y) / 2,
      z: (chunk.shape.z * chunk.scale.z) / 2,
    };
    volume.transform.setTranslation([
      chunk.offset.x + originOffset.x,
      chunk.offset.y + originOffset.y,
      chunk.offset.z + originOffset.z,
    ]);
  }

  private releaseAndRemoveVolume(volume: VolumeRenderable) {
    volume.reset();
    this.pool_.release(this.volumeToPoolKey_.get(volume)!, volume);
    this.volumeToPoolKey_.delete(volume);
  }

  private updateVolumes(viewport: Viewport): boolean {
    if (!this.chunkStoreView_) return false;

    // Chunks wholly outside the clip region are neither loaded nor drawn.
    this.chunkStoreView_.updateChunksForVolume(
      this.sliceCoords_,
      viewport.camera.getViewProjection(),
      this.clipRegion_?.geometry.boundingBox
    );

    const chunksChanged = this.updateChunks();
    const orderChanged = this.rebuildObjects(viewport.camera);
    return chunksChanged || orderChanged;
  }

  private rebuildObjects(camera: Camera): boolean {
    const volumes = Array.from(this.currentVolumes_.values());
    this.orderVolumes(volumes, camera);

    const previous = this.coverageGroups.get(null) ?? [];
    const orderChanged =
      volumes.length !== previous.length ||
      volumes.some((volume, index) => volume !== previous[index]);
    if (!orderChanged) return false;

    this.clearObjects();
    for (const volume of volumes) {
      this.addObject(volume);
    }
    return true;
  }

  /** @hidden */
  public get chunkStoreView(): ChunkStoreView | undefined {
    return this.chunkStoreView_;
  }
}

function spatialKey(chunk: Chunk): string {
  const { x, y, z, t } = chunk.chunkIndex;
  return `${x}:${y}:${z}:${t}`;
}

function groupBySpatialIndex(chunks: Chunk[]): Map<string, Chunk[]> {
  const grouped = new Map<string, Chunk[]>();
  for (const chunk of chunks) {
    const key = spatialKey(chunk);
    let group = grouped.get(key);
    if (!group) {
      group = [];
      grouped.set(key, group);
    }
    group.push(chunk);
  }
  return grouped;
}

export function poolKeyForChunk(chunk: Chunk) {
  return [
    `lod${chunk.lod}`,
    `shape${chunk.shape.x}x${chunk.shape.y}x${chunk.shape.z}`,
    `align${chunk.rowAlignmentBytes}`,
  ].join(":");
}
