#version 300 es

precision highp float;

layout (location = 0) out vec4 fragColor;

uniform float u_ambientStrength;
uniform float u_diffuseStrength;
// Unit vector toward the light in view space.
uniform vec3 u_lightDirection;

in vec3 v_normalView;
in vec3 v_viewRay;
flat in highp vec3 v_color;

void main() {
    // Light whichever side faces the viewer.
    vec3 normal = normalize(v_normalView);
    normal = faceforward(normal, v_viewRay, normal);
    float diffuse = max(dot(normal, u_lightDirection), 0.0);
    float brightness = u_ambientStrength + u_diffuseStrength * diffuse;
    fragColor = vec4(v_color * brightness, 1.0);
}
