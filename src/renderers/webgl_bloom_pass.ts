import type { Box2 } from "../math/box2";
import type { WebGLSceneTarget } from "./webgl_scene_target";
import type { BlendingMode } from "./webgl_state";
import { WebGLShaderProgram } from "./webgl_shader_program";

import blurFragmentShader from "./shaders/bloom_blur_frag.glsl";
import extractFragmentShader from "./shaders/bloom_extract_frag.glsl";
import vertexShader from "./shaders/fullscreen_vert.glsl";

const LEVEL_COUNT = 5;

// The spread setting maps onto this range. No mix would keep only the finest
// level, which shows no glow, and a full mix would keep only the coarsest
// level and lose the bright core around the source.
const MIN_LEVEL_MIX = 0.3;
const MAX_LEVEL_MIX = 0.85;

export type BloomPassParams = {
  sceneTarget: WebGLSceneTarget;
  viewport: Box2;
  pixelRatio: number;
  blendingMode: BlendingMode | null;
  threshold: number;
  exposure: number;
  spread: number;
};

type RenderTarget = {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
  usedWidth: number;
  usedHeight: number;
};

function shrink(size: number, factor: number) {
  return Math.max(1, Math.floor(size / factor));
}

export class WebGLBloomPass {
  public readonly textureUnit: number;

  private readonly gl_: WebGL2RenderingContext;
  private levels_: RenderTarget[] = [];
  private extractProgram_: WebGLShaderProgram | null = null;
  private blurProgram_: WebGLShaderProgram | null = null;
  private vertexArray_: WebGLVertexArrayObject | null = null;

  constructor(gl: WebGL2RenderingContext, textureUnit: number) {
    this.gl_ = gl;
    this.textureUnit = textureUnit;
  }

  public get texture(): WebGLTexture {
    if (this.levels_.length === 0) {
      throw new Error("Bloom texture has not been allocated");
    }
    return this.levels_[0].texture;
  }

  public get usedSize(): [number, number] {
    if (this.levels_.length === 0) {
      throw new Error("Bloom texture has not been allocated");
    }
    return [this.levels_[0].usedWidth, this.levels_[0].usedHeight];
  }

  public dispose() {
    for (const level of this.levels_) this.disposeTarget(level);
    this.levels_ = [];
  }

  public render(params: BloomPassParams) {
    if (params.blendingMode !== "premultipliedOver") {
      throw new Error("Bloom pass requires premultipliedOver blending");
    }

    const gl = this.gl_;
    const { sceneTarget } = params;
    const viewport = params.viewport.floor().toRect();

    const blockSize = Math.max(1, Math.round(2 * params.pixelRatio));

    const levels = this.allocateLevels(
      sceneTarget.width,
      sceneTarget.height,
      blockSize
    );

    let usedWidth = shrink(viewport.width, blockSize);
    let usedHeight = shrink(viewport.height, blockSize);

    for (const level of levels) {
      level.usedWidth = usedWidth;
      level.usedHeight = usedHeight;
      usedWidth = shrink(usedWidth, 2);
      usedHeight = shrink(usedHeight, 2);
    }

    this.vertexArray_ ??= gl.createVertexArray();
    if (!this.vertexArray_) {
      throw new Error("Failed to create bloom vertex array");
    }

    gl.bindVertexArray(this.vertexArray_);

    this.extract(params, [viewport.x, viewport.y], blockSize, levels[0]);

    for (let i = 1; i < levels.length; i++) {
      this.downsample(levels[i - 1], levels[i]);
    }

    const mix = MIN_LEVEL_MIX + params.spread * (MAX_LEVEL_MIX - MIN_LEVEL_MIX);

    for (let i = levels.length - 2; i >= 0; i--) {
      this.upsample(levels[i + 1], levels[i], mix);
    }

    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
  }

  private extract(
    params: BloomPassParams,
    viewportOrigin: [number, number],
    blockSize: number,
    target: RenderTarget
  ) {
    const gl = this.gl_;
    const { sceneTarget, threshold, exposure } = params;

    this.extractProgram_ ??= new WebGLShaderProgram(
      gl,
      vertexShader,
      extractFragmentShader
    );

    gl.activeTexture(gl.TEXTURE0 + sceneTarget.textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, sceneTarget.texture);

    const program = this.extractProgram_;

    program.use();
    program.setUniform("u_sceneSampler", sceneTarget.textureUnit);
    program.setUniform("u_viewportOrigin", viewportOrigin);
    program.setUniform("u_blockSize", blockSize);
    program.setUniform("u_exposure", exposure);
    program.setUniform("u_threshold", threshold);

    this.bind(target);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private downsample(source: RenderTarget, target: RenderTarget) {
    this.blur(source, target, 2.0, 1.0, 1.0);
  }

  private upsample(source: RenderTarget, target: RenderTarget, mix: number) {
    this.blur(source, target, 0.5, 0.5, mix);
  }

  private blur(
    source: RenderTarget,
    target: RenderTarget,
    scale: number,
    offset: number,
    opacity: number
  ) {
    const gl = this.gl_;

    this.blurProgram_ ??= new WebGLShaderProgram(
      gl,
      vertexShader,
      blurFragmentShader
    );

    gl.activeTexture(gl.TEXTURE0 + this.textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);

    const program = this.blurProgram_;

    program.use();
    program.setUniform("u_sourceSampler", this.textureUnit);
    program.setUniform("u_sourceSize", [source.usedWidth, source.usedHeight]);
    program.setUniform("u_scale", scale);
    program.setUniform("u_offset", offset);
    program.setUniform("u_opacity", opacity);

    this.bind(target);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private bind(target: RenderTarget) {
    const gl = this.gl_;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.usedWidth, target.usedHeight);
  }

  private allocateLevels(
    canvasWidth: number,
    canvasHeight: number,
    blockSize: number
  ) {
    let width = shrink(canvasWidth, blockSize);
    let height = shrink(canvasHeight, blockSize);

    const [first] = this.levels_;

    if (first && first.width === width && first.height === height) {
      return this.levels_;
    }

    this.dispose();

    for (let i = 0; i < LEVEL_COUNT; i++) {
      this.levels_.push(this.createTarget(width, height));
      width = shrink(width, 2);
      height = shrink(height, 2);
    }

    return this.levels_;
  }

  private createTarget(width: number, height: number): RenderTarget {
    const gl = this.gl_;
    const framebuffer = gl.createFramebuffer();
    const texture = gl.createTexture();

    if (!framebuffer || !texture) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error("Failed to create bloom render target");
    }

    const target = {
      framebuffer,
      texture,
      width,
      height,
      usedWidth: width,
      usedHeight: height,
    };

    gl.activeTexture(gl.TEXTURE0 + this.textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0
    );

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      this.disposeTarget(target);
      throw new Error(`Bloom framebuffer is incomplete (status ${status})`);
    }

    return target;
  }

  private disposeTarget(target: RenderTarget) {
    this.gl_.deleteFramebuffer(target.framebuffer);
    this.gl_.deleteTexture(target.texture);
  }
}
