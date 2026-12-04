import { WebGLRenderer } from "./renderers/webgl_renderer";
import type { Texture } from "./objects/textures/texture";
import { Logger } from "./utilities/logger";
import { ChunkManager } from "./data/chunk_manager";
import { Renderer, type RendererSettings } from "./core/renderer";
import { Stats } from "./core/stats";
import { createStats, type Stats as StatsMeter } from "./utilities/stats";
import { Viewport } from "./core/viewport";
import { PixelSizeObserver } from "./utilities/pixel_size_observer";
import type { Layer } from "./core/layer";
import type { Geometry } from "./core/geometry";

const DEFAULT_MEMORY_LIMIT_MB = 2048;

/**
 * An object updated once per animation frame after any drawing.
 *
 * Overlays drive HUD elements that live outside the canvas such as scale
 * bars, time indicators, or memory readouts.
 *
 * ```ts
 * const chunkReadout: Overlay = {
 *   update(idetik) {
 *     div.textContent = `${idetik.stats.memory.cpuChunkCount} chunks`;
 *   },
 * };
 *
 * idetik.addOverlay(chunkReadout);
 * ```
 */
export type Overlay = {
  /** Called every animation frame, including when drawing is skipped. */
  update: (idetik: Idetik) => void;
};

/**
 * Initialization properties for constructing an Idetik instance.
 */
/** Encoding options for {@link Idetik.captureFrameBlob}, as for `canvas.toBlob`. */
export interface CaptureFrameBlobOptions {
  /** MIME type, e.g. `"image/png"`, `"image/jpeg"` or `"image/webp"`. */
  type?: string;
  /** Encoder quality from 0 to 1 for lossy types. */
  quality?: number;
}

export type IdetikProps = {
  /** The canvas element to render into. */
  canvas: HTMLCanvasElement;
  /** Viewports to render at startup. */
  viewports?: Viewport[];
  /** Overlays to run each frame. */
  overlays?: Overlay[];
  /** Shows an FPS meter. Defaults to `false`. */
  showStats?: boolean;
  /** Memory budget for chunk data. Defaults to `2048`. */
  memoryLimitMB?: number;
  /** Max in-flight chunk requests. Defaults to `8`. */
  maxConcurrentRequests?: number;
  /** Max GPU texture uploads per frame. Defaults to `4`. */
  maxGpuUploadsPerUpdate?: number;
  /** Controls how the renderer produces the final image. */
  rendererSettings?: RendererSettings;
};

export type IdetikContext = {
  chunkManager: ChunkManager;
  disposeGeometry: (geometry: Geometry) => void;
  disposeTexture: (texture: Texture) => void;
};

function validateViewport(
  viewport: Viewport,
  existingViewports: readonly Viewport[]
): void {
  for (const existing of existingViewports) {
    if (existing.id === viewport.id) {
      throw new Error(
        `Duplicate viewport ID "${viewport.id}". Each viewport must have a unique ID.`
      );
    }
    if (existing.domElement === viewport.domElement) {
      const elementDescription =
        viewport.domElement.tagName.toLowerCase() +
        (viewport.domElement.id
          ? `#${viewport.domElement.id}`
          : "[element has no id]");
      throw new Error(
        "Multiple viewports cannot share the same HTML element: " +
          `viewports "${existing.id}" and "${viewport.id}" both use ${elementDescription}`
      );
    }
  }

  const seenLayers = new Set(
    existingViewports.flatMap((existing) => existing.layers)
  );
  for (const layer of viewport.layers) {
    if (seenLayers.has(layer)) {
      throw new Error(
        `${layer.type} cannot be shared by multiple viewports simultaneously.`
      );
    }
  }
}

/**
 * The entry point of an Idetik application.
 *
 * An Idetik instance owns the renderer and the chunk manager and drives the
 * render loop for the viewports it is given. Each viewport pairs a camera
 * and its controls with a stack of layers and draws into a region of the
 * shared canvas. Layers in all viewports stream chunks through the same
 * manager under a single memory budget.
 *
 * ```ts
 * const source = await OmeZarrImageSource.fromHttp({ url });
 *
 * const layer = new ImageLayer({
 *   source,
 *   sliceCoords: { t: 0, z: 0, c: [0] },
 * });
 *
 * const camera = new OrthographicCamera({
 *   left: 0,
 *   right: 1024,
 *   top: 0,
 *   bottom: 1024,
 * });
 *
 * const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
 * const idetik = new Idetik({
 *   canvas,
 *   viewports: [new Viewport({
 *     domElement: canvas,
 *     camera,
 *     layers: [layer],
 *     cameraControls: new PanZoomControls(camera),
 *   })],
 * });
 *
 * idetik.start();
 * ```
 *
 * @see {@link Layer} for the data layers rendered within a viewport.
 *
 * @group Core
 */
export class Idetik {
  /** The canvas element the renderer draws into. */
  public readonly canvas: HTMLCanvasElement;
  /** The registered overlays that update once per frame in order. */
  public readonly overlays: Overlay[];
  /** Runtime, memory, queue, chunk, and rendered-object statistics. */
  public readonly stats: Stats;
  /** The renderer settings in use. Assigning to a field applies on the next frame. */
  public readonly rendererSettings: Required<RendererSettings>;

  private readonly chunkManager_: ChunkManager;
  private readonly context_: IdetikContext;
  private readonly renderer_: Renderer;
  private readonly viewports_: Viewport[];
  private readonly attachments_ = new Map<Layer, Viewport>();
  private readonly stats_?: StatsMeter;
  private readonly sizeObserver_: PixelSizeObserver;

  /**
   * Whether the loop draws on its own when something changed. When `false`,
   * the loop still updates every frame but only draws on {@link requestRender}
   * or {@link captureFrameBlob}.
   */
  public autoDraw = true;

  private lastAnimationId_?: number;
  private lastTimestamp_: DOMHighResTimeStamp = 0;
  private renderInvalidated_ = true;
  private lastRendererSettings_: Required<RendererSettings>;
  private sizeDirty_ = true;
  private running_ = false;
  private renderRequested_ = false;
  private captures_: Array<{
    options?: CaptureFrameBlobOptions;
    resolve: (blob: Blob) => void;
    reject: (error: Error) => void;
  }> = [];
  private settled_?: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: Error) => void;
  };

  /**
   * Creates an Idetik runtime for the given canvas.
   *
   * @param params - Initialization properties.
   */
  constructor(params: IdetikProps) {
    this.canvas = params.canvas;

    const { enableHDR, exposure, bloom } = params.rendererSettings ?? {};

    this.rendererSettings = {
      enableHDR: enableHDR ?? false,
      exposure: exposure ?? 1.0,
      bloom: bloom ?? null,
    };

    this.lastRendererSettings_ = {
      ...this.rendererSettings,
      bloom: bloom ? { ...bloom } : null,
    };

    this.renderer_ = new WebGLRenderer(this.canvas, this.rendererSettings);
    const memoryLimitMB = params.memoryLimitMB ?? DEFAULT_MEMORY_LIMIT_MB;
    const memoryLimitBytes = memoryLimitMB * 1024 * 1024;
    this.chunkManager_ = new ChunkManager(
      (texture) => this.renderer_.uploadTexture(texture),
      (texture) => this.renderer_.disposeTexture(texture),
      () => this.renderer_.gpuTextureBytes,
      memoryLimitBytes,
      params.maxConcurrentRequests,
      params.maxGpuUploadsPerUpdate,
      this.renderer_.maxTextureSize
    );
    this.context_ = {
      chunkManager: this.chunkManager_,
      disposeGeometry: (geometry) => this.renderer_.disposeGeometry(geometry),
      disposeTexture: (texture) => this.renderer_.disposeTexture(texture),
    };

    this.viewports_ = [];
    for (const viewport of params.viewports ?? []) {
      validateViewport(viewport, this.viewports_);
      this.viewports_.push(viewport);
    }

    this.overlays = [...(params.overlays ?? [])];

    this.stats = new Stats(this.renderer_, this.chunkManager_, this.viewports_);
    if (params.showStats) this.stats_ = createStats();

    const sizeDependents: HTMLElement[] = [this.canvas];
    for (const viewport of this.viewports_) {
      if (viewport.domElement !== this.canvas) {
        sizeDependents.push(viewport.domElement);
      }
    }

    this.sizeObserver_ = new PixelSizeObserver(sizeDependents, () => {
      this.sizeDirty_ = true;
      this.invalidate();
    });
  }

  /** The width of the rendering surface in pixels. */
  public get width() {
    return this.renderer_.width;
  }

  /** The height of the rendering surface in pixels. */
  public get height() {
    return this.renderer_.height;
  }

  /** The viewports in render order. */
  public get viewports(): readonly Viewport[] {
    return this.viewports_;
  }

  /** Whether the render loop is running. */
  public get running(): boolean {
    return this.running_;
  }

  /**
   * Finds a viewport by its id.
   *
   * @param id - The id given in the viewport's definition.
   * @returns The matching viewport or `undefined` if none matches.
   */
  public getViewport(id: string): Viewport | undefined {
    return this.viewports_.find((v) => v.id === id);
  }

  /**
   * Adds a viewport at runtime.
   *
   * @param viewport - The viewport to add.
   * @returns The added viewport.
   */
  public addViewport(viewport: Viewport): Viewport {
    validateViewport(viewport, this.viewports_);
    viewport.updateSize();
    this.viewports_.push(viewport);
    this.invalidate();

    if (this.running) {
      viewport.events.connect();
      if (viewport.domElement !== this.canvas) {
        this.sizeObserver_.observe(viewport.domElement);
      }
    }

    Logger.info("Idetik", `Added viewport "${viewport.id}"`);
    return viewport;
  }

  /**
   * Removes a previously added viewport.
   *
   * @param viewport - The viewport to remove.
   * @returns `true` if the viewport was found and removed.
   */
  public removeViewport(viewport: Viewport): boolean {
    const index = this.viewports_.indexOf(viewport);

    if (index === -1) {
      Logger.warn(
        "Idetik",
        `Viewport "${viewport.id}" not found, nothing to remove`
      );
      return false;
    }

    if (this.running) {
      viewport.events.disconnect();
      if (viewport.domElement !== this.canvas) {
        this.sizeObserver_.unobserve(viewport.domElement);
      }
    }

    this.viewports_.splice(index, 1);
    for (const [layer, owner] of this.attachments_) {
      if (owner === viewport) {
        layer.onDetached(this.context_);
        this.attachments_.delete(layer);
      }
    }
    this.invalidate();
    Logger.info("Idetik", `Removed viewport "${viewport.id}"`);
    return true;
  }

  /**
   * Registers an overlay that updates once per frame.
   *
   * @param overlay - The overlay to add.
   */
  public addOverlay(overlay: Overlay): void {
    this.overlays.push(overlay);
  }

  /**
   * Removes a previously added overlay.
   *
   * @param overlay - The overlay to remove.
   * @returns `true` if the overlay was found and removed.
   */
  public removeOverlay(overlay: Overlay): boolean {
    const index = this.overlays.indexOf(overlay);
    if (index === -1) {
      Logger.warn("Idetik", "Overlay not found, nothing to remove");
      return false;
    }

    this.overlays.splice(index, 1);
    return true;
  }

  /**
   * Sets the memory budget for chunk data at runtime.
   *
   * @param memoryLimitMB - The new budget in megabytes.
   */
  public setMemoryLimitMB(memoryLimitMB: number): void {
    this.chunkManager_.memoryLimitBytes = memoryLimitMB * 1024 * 1024;
  }

  /**
   * Explicitly requests a draw on the next animation frame while running,
   * even if no internal state has changed.
   */
  public requestRender(): void {
    this.renderRequested_ = true;
  }

  /**
   * Requests a draw and encodes the canvas right after it, in the same
   * frame, before the browser composites it.
   *
   * @param options - Image type and quality, as for `canvas.toBlob`.
   *   Defaults to PNG.
   * @returns A promise resolving to the encoded image. It rejects if the
   *   runtime is not running, if {@link stop} is called before the draw, or
   *   if encoding fails.
   */
  public captureFrameBlob(options?: CaptureFrameBlobOptions): Promise<Blob> {
    if (!this.running) {
      return Promise.reject(new Error("Idetik runtime not started"));
    }
    this.requestRender();
    return new Promise<Blob>((resolve, reject) => {
      this.captures_.push({ options, resolve, reject });
    });
  }

  /**
   * Resolves at the end of the first frame in which the scene
   * {@link isSettled}.
   *
   * A chunk that fails to load is retried indefinitely, so bound the wait,
   * e.g. with `Promise.race` and a timeout. Combined with {@link autoDraw},
   * this renders a scene exactly once, after everything visible has loaded:
   *
   * ```ts
   * idetik.autoDraw = false;
   * idetik.start();
   * await idetik.settled();
   * const blob = await idetik.captureFrameBlob({ type: "image/webp" });
   * ```
   *
   * @returns A promise that rejects if the runtime is not running, or if
   *   {@link stop} is called before the scene settles.
   */
  public settled(): Promise<void> {
    if (!this.running) {
      return Promise.reject(new Error("Idetik runtime not started"));
    }
    if (!this.settled_) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.settled_ = { promise, resolve, reject };
    }
    return this.settled_.promise;
  }

  /**
   * Whether the scene has come to rest: no layers loading, no chunk requests
   * queued or in flight, no loaded chunks awaiting GPU upload, and no camera
   * controls moving.
   *
   * Chunks that do not fit the memory limit are never requested and so do
   * not prevent settling.
   */
  public get isSettled(): boolean {
    const queue = this.stats.queue;
    return (
      queue.pending === 0 &&
      queue.running === 0 &&
      queue.awaitingUpload === 0 &&
      !this.viewports_.some(
        (v) =>
          v.cameraControls?.isMoving ||
          v.layers.some((layer) => layer.state === "loading")
      )
    );
  }

  /**
   * Starts the render loop and connects input handlers.
   *
   * @returns The instance, for chaining.
   */
  public start() {
    Logger.info("Idetik", "Idetik runtime starting");
    if (!this.running) {
      this.running_ = true;
      this.lastTimestamp_ = performance.now();
      this.invalidate();
      this.stats.resetRates();

      for (const viewport of this.viewports_) {
        viewport.events.connect();
      }

      this.sizeObserver_.connect();
      this.scheduleFrame();
    } else {
      Logger.warn("Idetik", "Idetik runtime already started");
    }
    return this;
  }

  private detachRemovedLayers(): void {
    for (const [layer, viewport] of this.attachments_) {
      if (
        !this.viewports_.includes(viewport) ||
        !viewport.layers.includes(layer)
      ) {
        layer.onDetached(this.context_);
        this.attachments_.delete(layer);
      }
    }
  }

  private animate(timestamp: DOMHighResTimeStamp) {
    this.lastAnimationId_ = undefined;
    this.scheduleFrame();
    this.stats_?.begin();

    if (this.sizeDirty_) this.updateSize();
    this.updateControls(timestamp);
    this.detachRemovedLayers();
    for (const viewport of this.viewports_) {
      this.updateViewport(viewport);
    }
    if (this.rendererSettingsChanged()) this.invalidate();
    const drew =
      this.renderRequested_ || (this.autoDraw && this.renderInvalidated_);
    if (drew) this.draw();

    this.chunkManager_.update();
    for (const overlay of this.overlays) {
      overlay.update(this);
    }

    this.stats_?.end();

    if (this.settled_ && this.isSettled) {
      const { resolve } = this.settled_;
      this.settled_ = undefined;
      resolve();
    }
    if (drew) {
      const captures = this.captures_;
      this.captures_ = [];
      for (const { options, resolve, reject } of captures) {
        try {
          this.canvas.toBlob(
            (blob) =>
              blob
                ? resolve(blob)
                : reject(new Error("Canvas encoding failed")),
            options?.type,
            options?.quality
          );
        } catch (error) {
          reject(error as Error);
        }
      }
    }
  }

  private updateSize(): void {
    this.renderer_.updateSize();
    for (const viewport of this.viewports_) {
      viewport.updateSize();
    }
    this.sizeDirty_ = false;
  }

  private updateControls(timestamp: DOMHighResTimeStamp): void {
    const dt =
      Math.min(Math.max(timestamp - this.lastTimestamp_, 0), 100) / 1000;
    this.lastTimestamp_ = timestamp;
    for (const viewport of this.viewports_) {
      viewport.cameraControls?.onUpdate(dt);
    }
  }

  private scheduleFrame(): void {
    if (!this.running || this.lastAnimationId_ !== undefined) return;
    this.lastAnimationId_ = requestAnimationFrame((timestamp) =>
      this.animate(timestamp)
    );
  }

  private invalidate(): void {
    this.renderInvalidated_ = true;
  }

  private updateViewport(viewport: Viewport): void {
    for (const layer of viewport.layers) {
      if (layer.attached && this.attachments_.get(layer) !== viewport) {
        throw new Error(
          `${layer.type} is already attached to another viewport or Idetik runtime.`
        );
      }
    }

    for (const layer of viewport.layers) {
      if (!layer.attached) {
        layer.onAttached(this.context_);
        this.attachments_.set(layer, viewport);
      }
    }

    for (const layer of viewport.layers) {
      const contentChanged = layer.update(viewport);
      const invalidated = layer.renderStateChanged();
      if (contentChanged || invalidated) {
        this.invalidate();
      }
    }

    if (viewport.renderStateChanged(this.canvas)) {
      this.invalidate();
    }
  }

  private rendererSettingsChanged(): boolean {
    const { enableHDR, exposure, bloom } = this.rendererSettings;
    const last = this.lastRendererSettings_;

    return (
      enableHDR !== last.enableHDR ||
      !Object.is(exposure, last.exposure) ||
      Boolean(bloom) !== Boolean(last.bloom) ||
      !Object.is(bloom?.intensity, last.bloom?.intensity) ||
      !Object.is(bloom?.threshold, last.bloom?.threshold) ||
      !Object.is(bloom?.spread, last.bloom?.spread)
    );
  }

  private draw(): void {
    this.renderInvalidated_ = false;
    this.renderRequested_ = false;

    const { bloom } = this.rendererSettings;
    this.lastRendererSettings_ = {
      ...this.rendererSettings,
      bloom: bloom ? { ...bloom } : null,
    };

    this.renderer_.beginFrame();
    for (const viewport of this.viewports_) {
      this.renderer_.render(viewport);
    }
    this.renderer_.endFrame();
    this.stats.recordDraw();
  }

  /**
   * Stops the render loop and disconnects input handlers.
   */
  public stop() {
    Logger.info("Idetik", "Idetik runtime stopping");
    if (!this.running) {
      Logger.warn("Idetik", "Idetik runtime not started");
      return;
    }
    this.running_ = false;
    if (this.lastAnimationId_ !== undefined) {
      cancelAnimationFrame(this.lastAnimationId_);
      this.lastAnimationId_ = undefined;
    }
    const stopped = new Error("Idetik runtime stopped");
    this.settled_?.reject(stopped);
    this.settled_ = undefined;
    for (const { reject } of this.captures_) reject(stopped);
    this.captures_ = [];
    this.sizeObserver_.disconnect();
    for (const viewport of this.viewports_) {
      viewport.events.disconnect();
    }
    this.stats.resetRates();
  }
}
