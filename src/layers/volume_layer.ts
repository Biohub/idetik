import { Camera } from "../objects/cameras/camera";
import { Viewport } from "../core/viewport";
import { VolumeRenderable } from "../objects/renderable/volume_renderable";
import { vec3 } from "gl-matrix";
import {
  ChunkedVolumeLayer,
  type ChunkedVolumeLayerProps,
} from "./chunked_volume_layer";

/**
 * Initialization properties for constructing a volume layer.
 */
export type VolumeLayerProps = ChunkedVolumeLayerProps;

const INTERACTIVE_STEP_SIZE_SCALE = 2.0;

/**
 * A layer that renders a chunked multi-channel image source as a 3D
 * volume.
 *
 * Volume layer ray marches the loaded chunks with premultiplied blending
 * and composites all visible channels in a single pass. The volume renders
 * at a single level of detail taken from the policy's `lod.min`, so pin
 * one with the policy when constructing the layer. While the camera moves
 * the ray march step size is doubled to keep interaction responsive.
 *
 * ```ts
 * const source = await OmeZarrImageSource.fromHttp({ url });
 *
 * const layer = new VolumeLayer({
 *   source,
 *   sliceCoords: { t: 0, c: undefined },
 *   policy: createExplorationPolicy({ lod: { min: 2, max: 2 } }),
 *   channelProps: [
 *     { color: "#00ffff", contrastLimits: [300, 1500] },
 *     { color: "#ff00ff", contrastLimits: [75, 500] },
 *   ],
 * });
 *
 * viewport.addLayer(layer);
 * ```
 *
 * @see {@link ImageLayer} for 2D slicing of the same data.
 *
 * @group Layers
 */
export class VolumeLayer extends ChunkedVolumeLayer {
  /** Identifies the layer type as `VolumeLayer`. */
  public readonly type = "VolumeLayer";

  /** Highlights rays of zero length for debugging. Defaults to `false`. */
  public debugShowDegenerateRays = false;

  /** Ray march step size relative to voxel size. Defaults to `1`. */
  public relativeStepSize = 1.0;

  /** Scales sample opacity during compositing. Defaults to `1`. */
  public opacityMultiplier = 1.0;

  /** Alpha where a ray stops early. Defaults to `0.99`. */
  public earlyTerminationAlpha = 0.99;

  /** Volume ray marching reads scene depth to composite with occluding layers. */
  protected override requiresSceneDepth_ = true;

  private interactiveStepSizeScale_ = 1.0;

  private previousAppearanceState_ = {
    debugShowDegenerateRays: this.debugShowDegenerateRays,
    relativeStepSize: this.relativeStepSize,
    opacityMultiplier: this.opacityMultiplier,
    earlyTerminationAlpha: this.earlyTerminationAlpha,
  };

  /**
   * Creates a volume layer for the given source.
   *
   * @param props - Initialization properties.
   */
  constructor(props: VolumeLayerProps) {
    super(props, { blendMode: "premultipliedOver" });
  }

  /** @hidden */
  protected override createVolume(): VolumeRenderable {
    return new VolumeRenderable();
  }

  /** @hidden */
  protected override orderVolumes(volumes: VolumeRenderable[], camera: Camera) {
    sortBackToFront(volumes, camera);
  }

  /**
   * Streams chunks for the current view and rebuilds the volume set
   * sorted front to back. Called automatically once per frame.
   *
   * @param viewport - The viewport being rendered.
   */
  public update(viewport?: Viewport): boolean {
    if (!viewport || !this.chunkStoreView) {
      return false;
    }

    const volumesChanged = this.updateVolumes(viewport);

    const isCameraMoving = viewport.cameraControls?.isMoving ?? false;
    const stepSizeScale = isCameraMoving ? INTERACTIVE_STEP_SIZE_SCALE : 1.0;
    const stepSizeChanged = stepSizeScale !== this.interactiveStepSizeScale_;

    this.interactiveStepSizeScale_ = stepSizeScale;

    const appearanceChanged = this.updateAppearanceState();

    return volumesChanged || stepSizeChanged || appearanceChanged;
  }

  private updateAppearanceState(): boolean {
    const previous = this.previousAppearanceState_;

    const changed =
      this.debugShowDegenerateRays !== previous.debugShowDegenerateRays ||
      this.relativeStepSize !== previous.relativeStepSize ||
      this.opacityMultiplier !== previous.opacityMultiplier ||
      this.earlyTerminationAlpha !== previous.earlyTerminationAlpha;

    if (!changed) return false;

    this.previousAppearanceState_ = {
      debugShowDegenerateRays: this.debugShowDegenerateRays,
      relativeStepSize: this.relativeStepSize,
      opacityMultiplier: this.opacityMultiplier,
      earlyTerminationAlpha: this.earlyTerminationAlpha,
    };

    return true;
  }

  /** Returns the ray marching uniforms for this layer. */
  public getUniforms(): Record<string, unknown> {
    return {
      u_debugShowDegenerateRays: Number(this.debugShowDegenerateRays),
      u_relativeStepSize:
        this.relativeStepSize * this.interactiveStepSizeScale_,
      u_opacityMultiplier: this.opacityMultiplier,
      u_earlyTerminationAlpha: this.earlyTerminationAlpha,
    };
  }
}

function sortBackToFront(objects: VolumeRenderable[], camera: Camera) {
  const cameraPosition = camera.position;
  const depths = new Map<VolumeRenderable, number>();

  for (const object of objects) {
    const center = object.transform.translation;
    depths.set(object, vec3.squaredDistance(cameraPosition, center));
  }

  objects.sort((a, b) => depths.get(b)! - depths.get(a)!);
}
