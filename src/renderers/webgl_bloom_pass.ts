import type { Box2 } from "../math/box2";
import type { WebGLSceneTarget } from "./webgl_scene_target";

export type BloomPassParams = {
  sceneTarget: WebGLSceneTarget;
  viewport: Box2;
  threshold: number;
  exposure: number;
};

type RenderTarget = {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
};

export class WebGLBloomPass {
  public textureUnit: number;

  private gl_: WebGL2RenderingContext;
  private target_: RenderTarget | null = null;

  constructor(gl: WebGL2RenderingContext, textureUnit: number) {
    this.gl_ = gl;
    this.textureUnit = textureUnit;
  }

  public get texture(): WebGLTexture {
    if (!this.target_) {
      throw new Error("Bloom texture has not been allocated");
    }
    return this.target_.texture;
  }

  public render(input: BloomPassParams) {
    const gl = this.gl_;
    const viewport = input.viewport.floor().toRect();
    const target = this.resize(
      Math.max(1, Math.floor(viewport.width / 2)),
      Math.max(1, Math.floor(viewport.height / 2))
    );

    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // render bloom

    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
  }

  private resize(width: number, height: number): RenderTarget {
    const current = this.target_;
    if (current && current.width === width && current.height === height) {
      return current;
    }

    if (current) this.disposeTarget(current);

    this.target_ = null;
    this.target_ = this.createTarget(width, height);

    return this.target_;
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

    const target = { framebuffer, texture, width, height };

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
