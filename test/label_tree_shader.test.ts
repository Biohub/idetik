import { expect, test } from "vitest";
import labelTreeGlsl from "@/renderers/shaders/common/label_tree.glsl";
import { encodeLabelTree } from "@/data/labels/label_tree";
import { LabelTreeTexture } from "@/objects/textures/label_tree_texture";
import { LabelVolume, mixedVolume, randomVolumes } from "./label_tree_volumes";

// Each pixel of a target sx wide and sy * sz high reads one voxel's label
// with the shader lookup, so the whole chunk comes back in one draw.
const vertexSource = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(4.0 * corner - 1.0, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D words;
uniform ivec3 size;
out highp uint label;
${labelTreeGlsl}
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  ivec3 voxel = ivec3(pixel.x, pixel.y % size.y, pixel.y / size.y);
  label = labelTreeLabel(words, size, voxel);
}`;

function compile(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexSource],
    [gl.FRAGMENT_SHADER, fragmentSource],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) ?? "compile failed");
    }
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) ?? "link failed");
  }
  return program;
}

/** The number of voxels whose label the shader reads wrongly. */
function decodeOnGpu(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  { data, size }: LabelVolume
): number {
  const [sx, sy, sz] = size;
  const tree = new LabelTreeTexture(encodeLabelTree(data, size), {
    x: sx,
    y: sy,
    z: sz,
  });

  const words = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, words);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32UI,
    tree.width,
    tree.height,
    0,
    gl.RGBA_INTEGER,
    gl.UNSIGNED_INT,
    tree.data as Uint32Array
  );

  const target = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, target);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32UI, sx, sy * sz);
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    target,
    0
  );

  gl.useProgram(program);
  gl.bindTexture(gl.TEXTURE_2D, words);
  gl.uniform1i(gl.getUniformLocation(program, "words"), 0);
  gl.uniform3i(gl.getUniformLocation(program, "size"), sx, sy, sz);
  gl.viewport(0, 0, sx, sy * sz);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  const pixels = new Uint32Array(4 * sx * sy * sz);
  gl.readPixels(0, 0, sx, sy * sz, gl.RGBA_INTEGER, gl.UNSIGNED_INT, pixels);
  gl.deleteFramebuffer(framebuffer);
  gl.deleteTexture(target);
  gl.deleteTexture(words);

  // Pixel (x, y + sy * z) is voxel (x, y, z), so pixels are in voxel order.
  let wrong = 0;
  for (let v = 0; v < data.length; v++) {
    if (pixels[4 * v] !== data[v]) wrong++;
  }
  return wrong;
}

test("the shader reads every voxel of encoded chunks", () => {
  const gl = document.createElement("canvas").getContext("webgl2");
  expect(gl).not.toBeNull();
  const program = compile(gl!);
  for (const volume of [mixedVolume(), ...randomVolumes()]) {
    expect(decodeOnGpu(gl!, program, volume)).toBe(0);
  }
});
