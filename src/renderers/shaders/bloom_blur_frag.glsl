#version 300 es

precision highp float;

uniform highp sampler2D u_sourceSampler;
uniform vec2 u_sourceSize;
uniform float u_scale;
uniform float u_offset;
uniform float u_opacity;

layout (location = 0) out vec4 fragColor;

vec3 sampleSource(vec2 texel) {
    texel = min(texel, u_sourceSize - 0.5);
    vec2 size = vec2(textureSize(u_sourceSampler, 0));
    return texture(u_sourceSampler, texel / size).rgb;
}

void main() {
    vec2 texel = gl_FragCoord.xy * u_scale;

    vec3 color =
        sampleSource(texel + u_offset * vec2(-1.0, -1.0)) +
        sampleSource(texel + u_offset * vec2(1.0, -1.0)) +
        sampleSource(texel + u_offset * vec2(-1.0, 1.0)) +
        sampleSource(texel + u_offset * vec2(1.0, 1.0));

    fragColor = vec4(color * 0.25 * u_opacity, u_opacity);
}
