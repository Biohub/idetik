import { Layer } from "../core/layer";
import { Geometry } from "../core/geometry";
import type { Viewport } from "../core/viewport";
import type { IdetikContext } from "../idetik";
import {
  createExplorationPolicy,
  type ImageSourcePolicy,
} from "../core/image_source_policy";
import type { Chunk, ChunkSource, SliceCoordinates } from "../data/chunk";
import type { ChunkStoreView } from "../data/chunk_store_view";
import type { LabelChunk, LabelMesh } from "../data/labels/label_mesher";
import { meshLabelChunkInWorker } from "../data/ome_zarr/worker_pool";
import type { LabelColorMapProps } from "../objects/renderable/label_image_renderable";
import { MeshRenderable } from "../objects/renderable/mesh_renderable";
import { Logger } from "../utilities/logger";

/**
 * Initialization properties for constructing a label mesh layer.
 */
export type LabelMeshLayerProps = {
  /**
   * The label image to mesh. It must hold its chunks as label trees: open
   * it with `chunkEncoding: "label_tree"`.
   */
  source: ChunkSource;
  /** Selects `t` and `c`. Spatial axes are ignored. */
  sliceCoords?: SliceCoordinates;
  /** Streaming policy. Defaults to the exploration policy. */
  policy?: ImageSourcePolicy;
  /**
   * Colors for label values. A label whose color is fully transparent is
   * not drawn.
   */
  colorMap?: LabelColorMapProps;
  /** Ambient lighting contribution. Defaults to `0.25`. */
  ambientStrength?: number;
  /** Diffuse lighting contribution. Defaults to `0.75`. */
  diffuseStrength?: number;
};

/** What the layer holds for a chunk it draws. */
type ChunkMesh = {
  /** The mesh, or `null` for a chunk with no surface. */
  object: MeshRenderable | null;
  triangles: number;
  /** The neighbors that were loaded when the mesh was made. */
  neighbors: string;
  /** The neighbors a mesh is being made with, while one is. */
  meshing: string | null;
};

/**
 * A layer that draws the surfaces of a label image's labels, meshed in
 * workers as its chunks load.
 *
 * Each chunk's labels become one mesh, colored by label through a color
 * map as {@link LabelLayer} colors a slice. The layer streams chunks like
 * {@link VolumeLayer}: the policy and the camera decide which chunks load
 * and at which level of detail.
 *
 * A chunk is meshed together with the neighbors that are loaded, so that
 * surfaces continue across chunks. Where a neighbor has not loaded, the
 * surface is closed off at the chunk's face, and the chunk is meshed
 * again when the neighbor arrives.
 *
 * ```ts
 * const source = await OmeZarrImageSource.fromHttp({
 *   url: "https://example.com/labels.ome.zarr",
 *   chunkEncoding: "label_tree",
 * });
 *
 * viewport.addLayer(new LabelMeshLayer({ source }));
 * ```
 *
 * @group Layers
 */
export class LabelMeshLayer extends Layer {
  /** Identifies the layer type as `LabelMeshLayer`. */
  public readonly type = "LabelMeshLayer";

  private readonly source_: ChunkSource;
  private readonly sliceCoords_: SliceCoordinates;
  private readonly policy_: ImageSourcePolicy;
  private readonly ambientStrength_?: number;
  private readonly diffuseStrength_?: number;
  private colorMap_: LabelColorMapProps;

  private context_?: IdetikContext;
  private view_?: ChunkStoreView;
  private readonly meshes_ = new Map<Chunk, ChunkMesh>();
  // Set when the meshes drawn have changed since the objects were built.
  private objectsStale_ = false;

  /**
   * Creates a label mesh layer for the given source.
   *
   * @param props - Initialization properties.
   */
  constructor(props: LabelMeshLayerProps) {
    super();
    if (props.source.loader.getChunkEncoding() !== "label_tree") {
      throw new Error(
        'LabelMeshLayer needs a source opened with chunkEncoding: "label_tree"'
      );
    }
    this.source_ = props.source;
    this.sliceCoords_ = props.sliceCoords ?? {};
    this.policy_ = props.policy ?? createExplorationPolicy();
    this.colorMap_ = props.colorMap ?? {};
    this.ambientStrength_ = props.ambientStrength;
    this.diffuseStrength_ = props.diffuseStrength;
  }

  /** The number of chunks with a mesh. */
  public get meshCount(): number {
    let count = 0;
    for (const mesh of this.meshes_.values()) if (mesh.object) count++;
    return count;
  }

  /** The number of triangles in the layer's meshes. */
  public get triangleCount(): number {
    let count = 0;
    for (const mesh of this.meshes_.values()) count += mesh.triangles;
    return count;
  }

  /** The number of chunks being meshed. */
  public get pendingCount(): number {
    let count = 0;
    for (const mesh of this.meshes_.values())
      if (mesh.meshing !== null) count++;
    return count;
  }

  /**
   * Replaces the label color map.
   *
   * @param colorMap - The new color map.
   */
  public setColorMap(colorMap: LabelColorMapProps) {
    this.colorMap_ = colorMap;
    for (const mesh of this.meshes_.values()) {
      mesh.object?.setLabelColorMap(colorMap);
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
    for (const mesh of this.meshes_.values()) {
      mesh.object?.disposeGeometry(context.disposeGeometry);
    }
    this.meshes_.clear();
    this.clearObjects();
    this.view_?.dispose();
    this.view_ = undefined;
    this.context_ = undefined;
    this.setState("initialized");
  }

  /**
   * Updates which chunks are loaded for the viewport's camera, starts
   * meshing chunks that need it, and returns whether what is drawn
   * changed.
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
    // level the view wants that has anything loaded.
    const ready = this.view_.getChunksToRender();
    const lod = ready[0]?.lod;
    const chunks = ready.filter((chunk) => chunk.lod === lod);

    const drawn = new Set(chunks);
    for (const [chunk, mesh] of this.meshes_) {
      if (drawn.has(chunk)) continue;
      this.dispose(mesh);
      this.meshes_.delete(chunk);
      this.objectsStale_ = true;
    }
    for (const chunk of chunks) this.meshIfNeeded(chunk);

    if (!this.objectsStale_) return false;
    this.objectsStale_ = false;
    this.clearObjects();
    for (const mesh of this.meshes_.values()) {
      if (mesh.object) this.addObject(mesh.object);
    }
    return true;
  }

  /** Starts meshing a chunk unless its mesh is up to date or under way. */
  private meshIfNeeded(chunk: Chunk) {
    const { neighborhood, loaded } = this.neighborhoodOf(chunk);
    let mesh = this.meshes_.get(chunk);
    if (!mesh) {
      mesh = { object: null, triangles: 0, neighbors: "", meshing: null };
      this.meshes_.set(chunk, mesh);
    }
    if (mesh.meshing !== null || mesh.neighbors === loaded) return;

    const entry = mesh;
    entry.meshing = loaded;
    meshLabelChunkInWorker(neighborhood)
      .then((result) => {
        entry.meshing = null;
        // The chunk may have left the layer, or the layer its viewport.
        if (this.meshes_.get(chunk) !== entry) return;
        this.dispose(entry);
        entry.neighbors = loaded;
        entry.triangles = result.indices.length / 3;
        entry.object = this.objectFor(chunk, result);
        this.objectsStale_ = true;
        this.invalidate();
      })
      .catch((error) => {
        entry.meshing = null;
        // Not tried again until a neighbor changes.
        entry.neighbors = loaded;
        Logger.error("LabelMeshLayer", "Failed to mesh a chunk", error);
      });
  }

  /**
   * A chunk and its 26 neighbors as the mesher takes them, and which of
   * them are loaded. A neighbor that is part of the image but not loaded
   * counts as background for now.
   */
  private neighborhoodOf(chunk: Chunk) {
    const dimensions = this.source_.loader.getSourceDimensionMap();
    const axes = [dimensions.x, dimensions.y, dimensions.z];
    const grid = axes.map((axis) => {
      const level = axis?.lods[chunk.lod];
      return level ? Math.ceil(level.size / level.chunkSize) : 1;
    });
    // The loaded chunks of this chunk's level, time and channel.
    const byIndex = new Map<string, Chunk>();
    for (const other of this.view_!.chunkViewStates.keys()) {
      const same =
        other.lod === chunk.lod &&
        other.chunkIndex.t === chunk.chunkIndex.t &&
        other.chunkIndex.c === chunk.chunkIndex.c;
      if (same && other.encoding === "label_tree" && other.data) {
        const { x, y, z } = other.chunkIndex;
        byIndex.set(`${x},${y},${z}`, other);
      }
    }

    const neighborhood: (LabelChunk | null)[] = [];
    let loaded = "";
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = chunk.chunkIndex.x + dx;
          const y = chunk.chunkIndex.y + dy;
          const z = chunk.chunkIndex.z + dz;
          const inImage =
            x >= 0 &&
            y >= 0 &&
            z >= 0 &&
            x < grid[0] &&
            y < grid[1] &&
            z < grid[2];
          const neighbor = byIndex.get(`${x},${y},${z}`);
          loaded += neighbor ? "1" : "0";
          if (!inImage) {
            neighborhood.push(null);
          } else if (neighbor) {
            neighborhood.push({
              words: neighbor.data as Uint32Array,
              size: [neighbor.shape.x, neighbor.shape.y, neighbor.shape.z],
            });
          } else {
            neighborhood.push({ words: new Uint32Array(0), size: [1, 1, 1] });
          }
        }
      }
    }
    return { neighborhood, loaded };
  }

  /** The renderable of a chunk's mesh, or `null` if it has no surface. */
  private objectFor(chunk: Chunk, mesh: LabelMesh): MeshRenderable | null {
    const count = mesh.labels.length;
    if (mesh.indices.length === 0) return null;

    // Seven words a vertex: position, normal, label.
    const vertices = new Float32Array(7 * count);
    const words = new Uint32Array(vertices.buffer);
    for (let v = 0; v < count; v++) {
      vertices.set(mesh.vertices.subarray(6 * v, 6 * v + 6), 7 * v);
      words[7 * v + 6] = mesh.labels[v];
    }
    const geometry = new Geometry(vertices, mesh.indices);
    geometry.addAttribute({ type: "position", itemSize: 3, offset: 0 });
    geometry.addAttribute({ type: "normal", itemSize: 3, offset: 12 });
    geometry.addAttribute({
      type: "label",
      itemSize: 1,
      offset: 24,
      format: "uint32",
    });

    const object = new MeshRenderable({
      geometry,
      labelColorMap: this.colorMap_,
      ambientStrength: this.ambientStrength_,
      diffuseStrength: this.diffuseStrength_,
    });
    // The mesh is in voxels from the chunk's first voxel center.
    const { offset, scale } = chunk;
    object.transform.setTranslation([
      offset.x + 0.5 * scale.x,
      offset.y + 0.5 * scale.y,
      offset.z + 0.5 * scale.z,
    ]);
    object.transform.setScale([scale.x, scale.y, scale.z]);
    return object;
  }

  private dispose(mesh: ChunkMesh) {
    if (this.context_) {
      mesh.object?.disposeGeometry(this.context_.disposeGeometry);
    }
    mesh.object = null;
    mesh.triangles = 0;
  }
}
