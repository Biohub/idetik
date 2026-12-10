#version 300 es

precision highp float;

uniform highp sampler2D u_sourceSampler;
uniform float u_offset;
uniform float u_opacity;

in vec2 v_uv;

layout (location = 0) out vec4 fragColor;

void main() {
    vec2 offset = u_offset / vec2(textureSize(u_sourceSampler, 0));

    vec3 color =
        texture(u_sourceSampler, v_uv + offset * vec2(-1.0, -1.0)).rgb +
        texture(u_sourceSampler, v_uv + offset * vec2(1.0, -1.0)).rgb +
        texture(u_sourceSampler, v_uv + offset * vec2(-1.0, 1.0)).rgb +
        texture(u_sourceSampler, v_uv + offset * vec2(1.0, 1.0)).rgb;

    fragColor = vec4(color * 0.25 * u_opacity, u_opacity);
}
