import { VolumeRenderable } from "../objects/renderable/volume_renderable";
import {
  ChunkedVolumeLayer,
  type ChunkedVolumeLayerProps,
} from "./chunked_volume_layer";

/**
 * Initialization properties for constructing a volume MIP layer.
 */
export type VolumeMipLayerProps = ChunkedVolumeLayerProps;

/**
 * A layer that renders a chunked multi-channel image source as a maximum
 * intensity projection: each pixel shows the brightest value along its
 * ray.
 *
 * It streams chunks as {@link VolumeLayer} does, at the level of detail
 * given by the policy's `lod.min`. Each chunk takes the maximum along its
 * own part of a ray and the chunks are combined with max blending, so the
 * projection is the same however the volume is chunked.
 *
 * The projection is exact for one channel drawn in a solid color. With a
 * color map that is not monotonic, or channels whose colors share a red,
 * green or blue component, colors are combined per chunk and can differ
 * slightly from the color of the true maximum.
 *
 * ```ts
 * const layer = new VolumeMipLayer({
 *   source,
 *   sliceCoords: { t: 0, c: [0] },
 *   policy: createExplorationPolicy({ lod: { min: 2, max: 2 } }),
 *   channelProps: [{ color: "#ffffff", contrastLimits: [300, 1500] }],
 * });
 * viewport.addLayer(layer);
 * ```
 *
 * @see {@link VolumeLayer} for front-to-back compositing of the same data.
 *
 * @group Layers
 */
export class VolumeMipLayer extends ChunkedVolumeLayer {
  /** Identifies the layer type as `VolumeMipLayer`. */
  public readonly type = "VolumeMipLayer";

  /**
   * Creates a volume MIP layer for the given source.
   *
   * @param props - Initialization properties.
   */
  constructor(props: VolumeMipLayerProps) {
    super(props, { blendMode: "max" });
  }

  /** @hidden */
  protected override createVolume(): VolumeRenderable {
    return new VolumeRenderable({ rayMode: "maximum" });
  }

  /** @hidden */
  protected override orderVolumes() {
    // A maximum does not depend on the order chunks are drawn in.
  }
}
