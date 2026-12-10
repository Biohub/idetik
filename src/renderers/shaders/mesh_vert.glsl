#version 300 es

#include ./common/srgb_to_linear.glsl

layout (location = 0) in vec3 a_position;
layout (location = 1) in vec3 a_normal;

uniform mat4 u_projection;
uniform mat4 u_modelView;
uniform vec3 u_color;

out vec3 v_normal;
out vec3 v_eyeToSurface;
flat out highp vec3 v_color;

void main() {
    v_color = srgbToLinear(u_color);
    v_normal = transpose(inverse(mat3(u_modelView))) * a_normal;
    vec4 viewPosition = u_modelView * vec4(a_position, 1.0);
    bool isPerspective = u_projection[3][3] == 0.0;
    v_eyeToSurface = isPerspective ? viewPosition.xyz : vec3(0.0, 0.0, -1.0);
    gl_Position = u_projection * viewPosition;
}
