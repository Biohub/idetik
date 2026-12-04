#version 300 es

precision highp float;

layout (location = 0) in vec3 a_position;

uniform mat4 u_projection;
uniform mat4 u_modelView;

out highp vec3 v_positionModel;
// The direction of every ray in model space when the camera is
// orthographic, and zero when it is not.
flat out highp vec3 v_parallelRay;
// Takes a normal from model space to view space.
flat out highp mat3 v_normalToView;

void main() {
    v_positionModel = a_position;
    mat4 viewToModel = inverse(u_modelView);
    bool orthographic = u_projection[3][3] == 1.0;
    v_parallelRay = orthographic
        ? (viewToModel * vec4(0.0, 0.0, -1.0, 0.0)).xyz
        : vec3(0.0);
    v_normalToView = transpose(mat3(viewToModel));
    gl_Position = u_projection * u_modelView * vec4(a_position, 1.0);
}
