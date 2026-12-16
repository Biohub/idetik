import type { WebGLBloomPass } from "./webgl_bloom_pass";
import type { WebGLSceneTarget } from "./webgl_scene_target";
import { WebGLShaderProgram } from "./webgl_shader_program";
import fragmentShader from "./shaders/present_frag.glsl";
import vertexShader from "./shaders/fullscreen_vert.glsl";

export class WebGLPresentPass {
  private readonly gl_: WebGL2RenderingContext;
  private readonly program_: WebGLShaderProgram;
  private readonly vertexArray_: WebGLVertexArrayObject;

  constructor(gl: WebGL2RenderingContext) {
    this.gl_ = gl;
    this.program_ = new WebGLShaderProgram(gl, vertexShader, fragmentShader);

    const vertexArray = gl.createVertexArray();
    if (!vertexArray) {
      this.program_.dispose();
      throw new Error("Failed to create presentation vertex array");
    }

    this.vertexArray_ = vertexArray;
  }

  public render(
    sceneTarget: WebGLSceneTarget,
    exposure: number,
    bloomPass: WebGLBloomPass,
    bloomIntensity: number
  ) {
    const gl = this.gl_;
    const texture = sceneTarget.texture;

    gl.activeTexture(gl.TEXTURE0 + sceneTarget.textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // With bloom off the shader never reads the bloom sampler, but it still
    // has to point at a compatible texture, so it shares the scene's.
    let bloomTextureUnit = sceneTarget.textureUnit;
    let bloomSize = [0, 0];

    if (bloomIntensity > 0) {
      bloomTextureUnit = bloomPass.textureUnit;
      bloomSize = bloomPass.usedSize;
      gl.activeTexture(gl.TEXTURE0 + bloomTextureUnit);
      gl.bindTexture(gl.TEXTURE_2D, bloomPass.texture);
    }

    this.program_.use();
    this.program_.setUniform("u_sceneSampler", sceneTarget.textureUnit);
    this.program_.setUniform("u_bloomSampler", bloomTextureUnit);
    this.program_.setUniform("u_hdr", Number(sceneTarget.hdr));
    this.program_.setUniform("u_exposure", exposure);
    this.program_.setUniform("u_bloomIntensity", bloomIntensity);
    this.program_.setUniform("u_bloomSize", bloomSize);

    gl.bindVertexArray(this.vertexArray_);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
