import type { ClipRegion } from "../core/clip_region";
import { Renderer, type RendererSettings } from "../core/renderer";
import { WebGLShaderProgram } from "./webgl_shader_program";
import { WebGLShaderPrograms } from "./webgl_shader_programs";
import { Logger } from "../utilities/logger";

import { WebGLBuffers } from "./webgl_buffers";
import { WebGLTextures } from "./webgl_textures";
import { WebGLTimer } from "./webgl_timer";

import { Layer } from "../core/layer";
import { WebGLState } from "./webgl_state";
import { WebGLDepthTarget } from "./webgl_depth_target";
import { WebGLSceneTarget } from "./webgl_scene_target";
import { WebGLPresentPass } from "./webgl_present_pass";
import { RenderableObject } from "../core/renderable_object";
import { Geometry, Primitive } from "../core/geometry";
import { Box2 } from "../math/box2";
import { Viewport } from "../core/viewport";
import { Camera } from "../objects/cameras/camera";
import { Texture } from "../objects/textures/texture";

import { mat4, vec2 } from "gl-matrix";
import { Frustum } from "../math/frustum";

// Idetik defines screen-space with +Y pointing downward.
// With the default camera, the basis vectors are:
// (1, 0, 0) → right
// (0, 1, 0) → down
// (0, 0, 1) → out of the screen
//
// To match this convention, we flip Y in the projection matrix.
// This is a mirror transform, which also flips triangle winding.
const axisDirection = mat4.fromScaling(mat4.create(), [1, -1, 1]);

export class WebGLRenderer extends Renderer {
  private readonly gl_: WebGL2RenderingContext;
  private readonly settings_: Required<RendererSettings>;
  private readonly hdrSupported_: boolean;
  private readonly bindings_: WebGLBuffers;
  private readonly depthTarget_: WebGLDepthTarget;
  private readonly clipNearTarget_: WebGLDepthTarget;
  private readonly clipFarTarget_: WebGLDepthTarget;
  private readonly sceneTarget_: WebGLSceneTarget;
  private readonly programs_: WebGLShaderPrograms;
  private readonly state_: WebGLState;
  private readonly textures_: WebGLTextures;
  private readonly timer_: WebGLTimer;

  private presentPass_: WebGLPresentPass | null = null;
  private renderedObjectsPerFrame_ = 0;
  private stencilRef_ = 0;
  private currentViewportSize_: [number, number] = [0, 0];
  private currentViewportHasSceneDepth_ = false;
  private currentLayerHasClipRegion_ = false;
  private currentClipRegionAroundEye_ = false;
  // The region whose depths the clip targets hold, for the viewport
  // being drawn.
  private clipRegionInTargets_: ClipRegion | null = null;
  private currentTarget_ = { width: 0, height: 0, hdr: false };

  constructor(
    canvas: HTMLCanvasElement,
    settings: Required<RendererSettings> = { enableHDR: false, exposure: 1.0 }
  ) {
    super(canvas);
    this.settings_ = settings;

    const gl = this.canvas.getContext("webgl2", {
      depth: false,
      antialias: false,
      stencil: false,
      premultipliedAlpha: true,
    });
    if (!gl) {
      throw new Error(`Failed to initialize WebGL2 context`);
    }
    this.gl_ = gl;
    this.timer_ = new WebGLTimer(gl);
    Logger.info(
      "WebGLRenderer",
      `WebGL version ${gl.getParameter(gl.VERSION)}`
    );

    // Required to attach float textures to a framebuffer: R32F for picking
    // readback and RGBA16F for the HDR scene buffer.
    this.hdrSupported_ =
      gl.getExtension("EXT_color_buffer_float") !== null ||
      gl.getExtension("EXT_color_buffer_half_float") !== null;

    this.programs_ = new WebGLShaderPrograms(gl);
    this.bindings_ = new WebGLBuffers(gl);
    this.textures_ = new WebGLTextures(gl);
    this.state_ = new WebGLState(gl);
    this.depthTarget_ = new WebGLDepthTarget(
      gl,
      this.textures_.reservePersistentUnit()
    );
    this.clipNearTarget_ = new WebGLDepthTarget(
      gl,
      this.textures_.reservePersistentUnit()
    );
    this.clipFarTarget_ = new WebGLDepthTarget(
      gl,
      this.textures_.reservePersistentUnit()
    );
    this.sceneTarget_ = new WebGLSceneTarget(
      gl,
      this.textures_.reservePersistentUnit()
    );
    this.resize(this.canvas.width, this.canvas.height);
  }

  public get gpuTextureBytes() {
    return this.textures_.gpuTextureBytes;
  }

  public get gpuTextureCount() {
    return this.textures_.textureCount;
  }

  public override beginFrame() {
    this.timer_.beginFrame();
  }

  public override endFrame() {
    this.timer_.endFrame();
  }

  public override resetGpuTiming() {
    this.timer_.reset();
  }

  public override get gpuTiming() {
    return this.timer_.timing;
  }

  public render(viewport: Viewport) {
    this.renderedObjects_ = 0;
    this.renderedObjectsPerFrame_ = 0;
    this.stencilRef_ = 0;

    if (this.gl_.isContextLost()) return;

    try {
      this.renderViewport(viewport);
    } catch (error) {
      // The context can be lost during allocation or shader compilation.
      if (!this.gl_.isContextLost()) throw error;
    }
  }

  private renderViewport(viewport: Viewport) {
    if (getComputedStyle(viewport.domElement).visibility === "hidden") return;

    const width = this.gl_.drawingBufferWidth;
    const height = this.gl_.drawingBufferHeight;
    if (width === 0 || height === 0) return;

    const viewportBox = viewport.getBoxRelativeTo(this.canvas);
    const viewportRect = viewportBox.toRect();
    if (viewportRect.width <= 0 || viewportRect.height <= 0) return;

    const surfaceBox = new Box2(
      vec2.fromValues(0, 0),
      vec2.fromValues(width, height)
    );

    const viewportEquals = Box2.equals(viewportBox.floor(), surfaceBox.floor());
    const viewportIntersects = Box2.intersects(viewportBox, surfaceBox);

    if (viewportEquals) {
      this.state_.setScissorTest(false);
    } else if (viewportIntersects) {
      this.state_.setScissorTest(true);
      this.state_.setScissor(viewportBox);
    } else {
      Logger.warn(
        "WebGLRenderer",
        `Viewport ${viewport.id} is entirely outside canvas bounds, skipping render`
      );
      return;
    }

    const hdr = this.shouldRenderHdr();

    this.state_.setViewport(viewportBox);
    this.sceneTarget_.bind(width, height, hdr);
    this.resetState();
    this.clear();

    this.currentViewportSize_ = [viewportRect.width, viewportRect.height];

    const frustum = viewport.camera.frustum;

    const occludingLayers: Layer[] = [];
    const nonOccludingLayers: Layer[] = [];
    for (const layer of viewport.layers) {
      if (layer.state !== "ready") continue;
      (layer.occludes ? occludingLayers : nonOccludingLayers).push(layer);
    }

    this.currentViewportHasSceneDepth_ =
      occludingLayers.length > 0 &&
      nonOccludingLayers.some((l) => l.requiresSceneDepth);

    this.currentTarget_ = { width, height, hdr };
    this.clipRegionInTargets_ = null;
    this.primeDepthBuffer(occludingLayers, viewport.camera, frustum);

    if (this.currentViewportHasSceneDepth_) {
      this.renderDepthTexture(occludingLayers, viewport.camera, frustum);
      this.sceneTarget_.bind(width, height, hdr);
    }

    this.state_.setDepthMask(false);
    for (const layer of [...occludingLayers, ...nonOccludingLayers]) {
      this.renderLayer(layer, viewport.camera, frustum);
    }
    this.present();
    this.resetState();

    this.renderedObjects_ = this.renderedObjectsPerFrame_;
  }

  private present() {
    this.presentPass_ ??= new WebGLPresentPass(this.gl_);
    this.sceneTarget_.unbind();
    this.state_.setColorMask(true);
    this.state_.setDepthTesting(false);
    this.state_.setStencilTest(false);
    this.state_.setBlendingMode("none");
    this.state_.setCullFaceMode("none");
    this.bindings_.reset();
    const { exposure } = this.settings_;
    this.presentPass_.render(
      this.sceneTarget_,
      Number.isFinite(exposure) ? Math.max(exposure, 0) : 1
    );
  }

  private shouldRenderHdr(): boolean {
    return this.settings_.enableHDR ? this.hdrSupported_ : false;
  }

  private primeDepthBuffer(layers: Layer[], camera: Camera, frustum: Frustum) {
    this.state_.setColorMask(false);
    this.state_.setDepthFunc(this.gl_.LESS);
    // nudge the depth away from the camera, so that the color passes
    // at the same depth are not rejected
    this.state_.setPolygonOffset(true);

    this.drawDepthOnly(layers, camera, frustum);

    this.resetState();
  }

  /**
   * Draws a layer's clip region into two depth textures, unless they hold
   * it already: the nearest of its surfaces at each pixel, then the
   * farthest. The layer's shaders keep what is between the two.
   */
  private prepareClipRegion(layer: Layer, camera: Camera) {
    const region = layer.activeClipRegion;
    this.currentLayerHasClipRegion_ = region !== null;
    if (!region || region === this.clipRegionInTargets_) return;
    this.clipRegionInTargets_ = region;
    // An orthographic camera's rays start outside any region.
    this.currentClipRegionAroundEye_ =
      camera.type === "PerspectiveCamera" && region.contains(camera.position);

    const gl = this.gl_;
    const { width, height, hdr } = this.currentTarget_;
    const program = this.programs_.use("meshDepth");
    program.setUniform("u_modelView", camera.viewMatrix);
    program.setUniform(
      "u_projection",
      mat4.multiply(mat4.create(), axisDirection, camera.projectionMatrix)
    );
    this.bindings_.bindGeometry(region.geometry);
    this.state_.setStencilTest(false);
    this.state_.setColorMask(false);
    this.state_.setDepthMask(true);
    this.state_.setDepthTesting(true);
    // Neither pass culls, so the region's winding does not matter.
    this.state_.setCullFaceMode("none");
    const passes = [
      { target: this.clipNearTarget_, cleared: 1, test: gl.LESS },
      { target: this.clipFarTarget_, cleared: 0, test: gl.GREATER },
    ];
    for (const { target, cleared, test } of passes) {
      target.bind(width, height);
      gl.clearDepth(cleared);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      this.state_.setDepthFunc(test);
      gl.drawElements(
        gl.TRIANGLES,
        region.geometry.indexData.length,
        gl.UNSIGNED_INT,
        0
      );
    }
    gl.clearDepth(1);
    // Back to the state layers are drawn in.
    this.sceneTarget_.bind(width, height, hdr);
    this.state_.setColorMask(true);
    this.state_.setDepthMask(false);
    this.state_.setDepthFunc(gl.LEQUAL);
  }

  private renderDepthTexture(
    layers: Layer[],
    camera: Camera,
    frustum: Frustum
  ) {
    this.depthTarget_.bind(this.sceneTarget_.width, this.sceneTarget_.height);
    this.state_.setDepthMask(true);
    this.state_.setDepthFunc(this.gl_.LESS);
    this.gl_.clear(this.gl_.DEPTH_BUFFER_BIT);

    this.drawDepthOnly(layers, camera, frustum);

    this.depthTarget_.unbind();
    this.resetState();
  }

  private drawDepthOnly(layers: Layer[], camera: Camera, frustum: Frustum) {
    for (const layer of layers) {
      for (const members of layer.coverageGroups.values()) {
        for (const object of members) {
          if (!object.depthProgramName || !object.depthTest) continue;
          if (!frustum.intersectsWithBox3(object.boundingBox)) continue;
          this.state_.setCullFaceMode(object.cullFaceMode);
          this.bindings_.bindGeometry(object.geometry);
          object.textures.forEach((texture, index) => {
            this.textures_.bindTexture(texture, index);
          });
          const program = this.programs_.use(object.depthProgramName);
          this.drawGeometry(object.geometry, object, layer, program, camera);
        }
      }
    }
  }

  private setCoverageStencil(coverageGroup: number | null) {
    this.state_.setStencilTest(coverageGroup !== null);
    if (coverageGroup === null) return;

    this.stencilRef_ += 1;
    if (this.stencilRef_ > 0xff) {
      Logger.warn(
        "WebGLRenderer",
        "Exceeded 255 stencil coverage groups in one frame; dedup may be incorrect"
      );
    }
    this.state_.setStencilFunc(this.gl_.NOTEQUAL, this.stencilRef_, 0xff);
  }

  private renderLayer(layer: Layer, camera: Camera, frustum: Frustum) {
    this.prepareClipRegion(layer, camera);
    this.state_.setBlendingMode(layer.blendMode);

    for (const [coverageGroup, members] of layer.coverageGroups) {
      this.setCoverageStencil(coverageGroup);

      for (const object of members) {
        if (frustum.intersectsWithBox3(object.boundingBox)) {
          this.renderObject(layer, object, camera);
          this.renderedObjectsPerFrame_ += 1;
        }
      }
    }
  }

  protected renderObject(
    layer: Layer,
    object: RenderableObject,
    camera: Camera
  ) {
    object.popStaleTextures().forEach((texture) => {
      this.textures_.dispose(texture);
    });

    if (!object.programName) return;
    this.state_.setCullFaceMode(object.cullFaceMode);
    this.state_.setDepthTesting(object.depthTest);
    this.bindings_.bindGeometry(object.geometry);
    object.textures.forEach((texture, index) => {
      this.textures_.bindTexture(texture, index);
    });

    const program = this.programs_.use(object.programName);
    this.drawGeometry(object.geometry, object, layer, program, camera);

    if (object.wireframeEnabled) {
      const stencilTestEnabled = this.state_.stencilTestEnabled;
      const blendingMode = this.state_.blendingMode;
      this.state_.setStencilTest(false);
      this.state_.setBlendingMode("normal");

      this.bindings_.bindGeometry(object.wireframeGeometry);
      const wireframeProgram = this.programs_.use("wireframe");
      wireframeProgram.setUniform(
        "u_wireframeColor",
        object.wireframeColor.rgb
      );
      this.drawGeometry(
        object.wireframeGeometry,
        object,
        layer,
        wireframeProgram,
        camera
      );

      if (blendingMode !== null) this.state_.setBlendingMode(blendingMode);
      this.state_.setStencilTest(stencilTestEnabled);
    }
  }

  private drawGeometry(
    geometry: Geometry,
    object: RenderableObject,
    layer: Layer,
    program: WebGLShaderProgram,
    camera: Camera
  ) {
    const modelView = mat4.multiply(
      mat4.create(),
      camera.viewMatrix,
      object.transform.matrix
    );
    const projection = mat4.multiply(
      mat4.create(),
      axisDirection,
      camera.projectionMatrix
    );

    // per-viewport size in pixels — shaders that compute screen-space offsets
    // need the actual rendered region, not the full-canvas dimensions
    const resolution = this.currentViewportSize_;

    const objectUniforms = object.getUniforms();
    const layerUniforms = layer.getUniforms();
    const allUniforms = {
      ...layerUniforms,
      ...objectUniforms,
    };

    for (const uniformName of program.uniformNames) {
      switch (uniformName) {
        case "u_modelView":
          program.setUniform(uniformName, modelView);
          break;
        case "u_model":
          program.setUniform(uniformName, object.transform.matrix);
          break;
        case "u_projection":
          program.setUniform(uniformName, projection);
          break;
        case "u_resolution":
          program.setUniform(uniformName, resolution);
          break;
        case "u_hasSceneDepth":
          program.setUniform(
            uniformName,
            Number(
              layer.requiresSceneDepth && this.currentViewportHasSceneDepth_
            )
          );
          break;
        case "u_sceneDepth":
          program.setUniform(uniformName, this.depthTarget_.textureUnit);
          break;
        case "u_hasClipRegion":
          program.setUniform(
            uniformName,
            Number(this.currentLayerHasClipRegion_)
          );
          break;
        case "u_clipRegionAroundEye":
          program.setUniform(
            uniformName,
            Number(this.currentClipRegionAroundEye_)
          );
          break;
        case "u_clipNearDepth":
          program.setUniform(uniformName, this.clipNearTarget_.textureUnit);
          break;
        case "u_clipFarDepth":
          program.setUniform(uniformName, this.clipFarTarget_.textureUnit);
          break;
        case "u_mvpInverse": {
          const mvp = mat4.multiply(mat4.create(), projection, modelView);
          const mvpInverse = mat4.invert(mat4.create(), mvp)!;
          program.setUniform(uniformName, mvpInverse);
          break;
        }
        case "u_opacity":
          program.setUniform(
            uniformName,
            layer.opacity *
              ((objectUniforms.Opacity as number | undefined) ?? 1)
          );
          break;
        case "u_emission":
          program.setUniform(
            uniformName,
            (objectUniforms.u_emission as number | undefined) ?? 1
          );
          break;
        case "u_premultiplyAlpha":
          program.setUniform(
            uniformName,
            Number(this.state_.blendingMode === "none")
          );
          break;
        default:
          if (uniformName in allUniforms) {
            program.setUniform(uniformName, allUniforms[uniformName]);
          }
      }
    }

    const primitive = this.glGetPrimitive(geometry.primitive);
    const index = geometry.indexData;
    const { instanceCount } = geometry;
    if (instanceCount !== null) {
      if (index.length) {
        this.gl_.drawElementsInstanced(
          primitive,
          index.length,
          this.gl_.UNSIGNED_INT,
          0,
          instanceCount
        );
      } else {
        this.gl_.drawArraysInstanced(
          primitive,
          0,
          geometry.vertexCount,
          instanceCount
        );
      }
    } else if (index.length) {
      this.gl_.drawElements(primitive, index.length, this.gl_.UNSIGNED_INT, 0);
    } else {
      this.gl_.drawArrays(primitive, 0, geometry.vertexCount);
    }
  }

  public override uploadTexture(texture: Texture) {
    this.textures_.uploadTexture(texture);
  }

  public override disposeTexture(texture: Texture) {
    this.textures_.dispose(texture);
  }

  public override disposeGeometry(geometry: Geometry) {
    this.bindings_.disposeObject(geometry);
  }

  private glGetPrimitive(type: Primitive) {
    switch (type) {
      case "points":
        return this.gl_.POINTS;
      case "triangles":
        return this.gl_.TRIANGLES;
      case "lines":
        return this.gl_.LINES;
      default: {
        const exhaustiveCheck: never = type;
        throw new Error(`Unknown Primitive type: ${exhaustiveCheck}`);
      }
    }
  }

  protected resize(width: number, height: number) {
    const newViewport = new Box2(
      vec2.fromValues(0, 0),
      vec2.fromValues(width, height)
    );
    this.state_.setViewport(newViewport);
  }

  protected clear() {
    this.gl_.clearColor(0, 0, 0, 0);
    this.gl_.clearStencil(0);
    this.gl_.clear(
      this.gl_.COLOR_BUFFER_BIT |
        this.gl_.DEPTH_BUFFER_BIT |
        this.gl_.STENCIL_BUFFER_BIT
    );
  }

  private resetState() {
    this.state_.setColorMask(true);
    this.state_.setDepthMask(true);
    this.state_.setDepthTesting(true);
    this.state_.setDepthFunc(this.gl_.LEQUAL);
    this.state_.setPolygonOffset(false);
    this.state_.setStencilTest(false);
    this.state_.setBlendingMode("none");
  }
}
