import { Layer } from "../core/layer";
import type { Viewport } from "../core/viewport";
import type { IdetikContext } from "../idetik";
import {
  createExplorationPolicy,
  type ImageSourcePolicy,
} from "../core/image_source_policy";
import type { Chunk, ChunkSource, SliceCoordinates } from "../data/chunk";
import type { ChunkStoreView } from "../data/chunk_store_view";
import type { LabelColorMapProps } from "../objects/renderable/label_image_renderable";
import { LabelVolumeRenderable } from "../objects/renderable/label_volume_renderable";
import type { Texture } from "../objects/textures/texture";

/**
 * Initialization properties for constructing a label volume layer.
 */
export type LabelVolumeLayerProps = {
  /**
   * The label image to draw. It must hold its chunks as label trees: open
   * it with `chunkEncoding: "label_tree"`.
   */
  source: ChunkSource;
  /** Selects `t` and `c`. Spatial axes are ignored. */
  sliceCoords?: SliceCoordinates;
  /** Streaming policy. Defaults to the exploration policy. */
  policy?: ImageSourcePolicy;
  /**
   * Colors for label values. A label whose color is fully transparent is
   * not drawn, and what is behind it shows.
   */
  colorMap?: LabelColorMapProps;
  /** Ambient lighting contribution. Defaults to `0.25`. */
  ambientStrength?: number;
  /** Diffuse lighting contribution. Defaults to `0.75`. */
  diffuseStrength?: number;
};

/** What the layer holds for a chunk it draws. */
type DrawnChunk = {
  object: LabelVolumeRenderable;
  /** The chunk's texture when the object was last given the chunk. */
  texture: Texture;
};

/**
 * A layer that draws the labels of a label image as opaque surfaces in
 * 3D, by tracing rays through the label trees of its chunks.
 *
 * Nothing is built from the labels: each chunk is drawn from the texture
 * of its label tree, so a chunk shows as soon as it has loaded and the
 * layer adds no memory to it. The layer streams chunks like
 * {@link VolumeLayer}: the policy and the camera decide which chunks load
 * and at which level of detail. Labels are colored through a color map as
 * {@link LabelLayer} colors a slice, and lit by the viewport's light.
 *
 * Surfaces are the faces of the labels' voxels, shaded with a normal
 * taken from the voxels around each point.
 *
 * ```ts
 * const source = await OmeZarrImageSource.fromHttp({
 *   url: "https://example.com/labels.ome.zarr",
 *   chunkEncoding: "label_tree",
 * });
 *
 * viewport.addLayer(new LabelVolumeLayer({ source }));
 * ```
 *
 * @see {@link LabelLayer} for 2D slices of the same data.
 *
 * @group Layers
 */
export class LabelVolumeLayer extends Layer {
  /** Identifies the layer type as `LabelVolumeLayer`. */
  public readonly type = "LabelVolumeLayer";

  private readonly source_: ChunkSource;
  private readonly sliceCoords_: SliceCoordinates;
  private readonly policy_: ImageSourcePolicy;
  private readonly ambientStrength_?: number;
  private readonly diffuseStrength_?: number;
  private colorMap_: LabelColorMapProps;

  private context_?: IdetikContext;
  private view_?: ChunkStoreView;
  private readonly drawn_ = new Map<Chunk, DrawnChunk>();

  /**
   * Creates a label volume layer for the given source.
   *
   * @param props - Initialization properties.
   */
  constructor(props: LabelVolumeLayerProps) {
    super();
    if (props.source.loader.getChunkEncoding() !== "label_tree") {
      throw new Error(
        'LabelVolumeLayer needs a source opened with chunkEncoding: "label_tree"'
      );
    }
    this.source_ = props.source;
    this.sliceCoords_ = props.sliceCoords ?? {};
    this.policy_ = props.policy ?? createExplorationPolicy();
    this.colorMap_ = props.colorMap ?? {};
    this.ambientStrength_ = props.ambientStrength;
    this.diffuseStrength_ = props.diffuseStrength;
  }

  /** The number of chunks being drawn. */
  public get chunkCount(): number {
    return this.drawn_.size;
  }

  /**
   * Replaces the label color map.
   *
   * @param colorMap - The new color map.
   */
  public setColorMap(colorMap: LabelColorMapProps) {
    this.colorMap_ = colorMap;
    for (const { object } of this.drawn_.values()) {
      object.setColorMap(colorMap);
    }
    this.invalidate();
  }

  /** @hidden */
  protected override attach(context: IdetikContext): void {
    this.context_ = context;
    this.view_ = context.chunkManager.addView(this.source_, this.policy_);
    this.setState("ready");
  }

  /** @hidden */
  protected override detach(context: IdetikContext): void {
    for (const { object } of this.drawn_.values()) {
      object.disposeGeometry(context.disposeGeometry);
    }
    this.drawn_.clear();
    this.clearObjects();
    this.view_?.dispose();
    this.view_ = undefined;
    this.context_ = undefined;
    this.setState("initialized");
  }

  /**
   * Updates which chunks are loaded for the viewport's camera and returns
   * whether what is drawn changed.
   *
   * @param viewport - The viewport being rendered.
   */
  public update(viewport?: Viewport): boolean {
    if (!viewport || !this.view_) return false;
    this.view_.updateChunksForVolume(
      this.sliceCoords_,
      viewport.camera.getViewProjection()
    );

    // The chunks to draw, of one level of detail: the nearest to the
    // level the view wants that has anything loaded. A chunk of
    // background alone has nothing to draw.
    const ready = this.view_.getChunksToRender();
    const lod = ready[0]?.lod;
    const chunks = ready.filter(
      (chunk) =>
        chunk.lod === lod &&
        chunk.texture &&
        chunk.encoding === "label_tree" &&
        chunk.data?.length
    );

    let changed = false;
    const wanted = new Set(chunks);
    for (const [chunk, { object }] of this.drawn_) {
      if (wanted.has(chunk)) continue;
      if (this.context_) object.disposeGeometry(this.context_.disposeGeometry);
      this.drawn_.delete(chunk);
      changed = true;
    }
    for (const chunk of chunks) {
      const texture = chunk.texture!;
      const drawn = this.drawn_.get(chunk);
      if (drawn?.texture === texture) continue;
      const object =
        drawn?.object ??
        new LabelVolumeRenderable({
          colorMap: this.colorMap_,
          ambientStrength: this.ambientStrength_,
          diffuseStrength: this.diffuseStrength_,
        });
      object.setChunk(chunk, this.gridOf(chunk));
      this.drawn_.set(chunk, { object, texture });
      changed = true;
    }

    if (!changed) return false;
    this.clearObjects();
    for (const { object } of this.drawn_.values()) this.addObject(object);
    return true;
  }

  /** The number of chunks along x, y and z at a chunk's level of detail. */
  private gridOf(chunk: Chunk): [number, number, number] {
    const dimensions = this.source_.loader.getSourceDimensionMap();
    const count = (axis: typeof dimensions.z) => {
      const level = axis?.lods[chunk.lod];
      return level ? Math.ceil(level.size / level.chunkSize) : 1;
    };
    return [count(dimensions.x), count(dimensions.y), count(dimensions.z)];
  }
}
