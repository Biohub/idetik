// What the shaders that cast rays through a volume share: its channels
// and their colors, and a pixel's ray through its box. Include it after
// srgb_to_linear.glsl.

// This shader could be optimised by creating four separate shader variants
#if defined TEXTURE_DATA_TYPE_INT
precision mediump isampler3D;
uniform isampler3D u_channel0Sampler;
uniform isampler3D u_channel1Sampler;
uniform isampler3D u_channel2Sampler;
uniform isampler3D u_channel3Sampler;
#elif defined TEXTURE_DATA_TYPE_UINT
precision mediump usampler3D;
uniform usampler3D u_channel0Sampler;
uniform usampler3D u_channel1Sampler;
uniform usampler3D u_channel2Sampler;
uniform usampler3D u_channel3Sampler;
#else
precision mediump sampler3D;
uniform sampler3D u_channel0Sampler;
uniform sampler3D u_channel1Sampler;
uniform sampler3D u_channel2Sampler;
uniform sampler3D u_channel3Sampler;
#endif

uniform vec3 u_voxelScale;
uniform float u_relativeStepSize;
in highp vec3 v_positionModel;
in highp vec4 v_clipPosition;

// The bounding box in model space is normalized to -0.5 to 0.5
vec3 boundingboxMin = vec3(-0.50);
vec3 boundingboxMax = vec3(0.50);

// Multi-channel support (max 4 channels, could support more with arrays if needed)
uniform vec4 u_visible;
uniform vec4 u_valueOffset;
uniform vec4 u_valueScale;
uniform vec4 u_channelOpacity;
uniform vec3 u_color[4];
uniform vec4 u_hasColorMap;
uniform vec3 u_colorMap[4 * 48];

// Optionally terminate rays at some predetermined scene depth
uniform bool u_hasSceneDepth;
uniform highp sampler2D u_sceneDepth;
uniform mat4 u_mvpInverse;

// A clip region keeps rays between its nearest and farthest surfaces
uniform bool u_hasClipRegion;
uniform bool u_clipRegionAroundEye;
uniform highp sampler2D u_clipNearDepth;
uniform highp sampler2D u_clipFarDepth;

float distanceAlongRayAtWindowDepth(float windowDepth, vec3 rayOrigin, vec3 rayDir) {
    vec3 ndc = vec3(v_clipPosition.xy / v_clipPosition.w, windowDepth * 2.0 - 1.0);
    vec4 positionModel = u_mvpInverse * vec4(ndc, 1.0);
    return dot(positionModel.xyz / positionModel.w - rayOrigin, rayDir);
}

vec2 findBoxIntersectionsAlongRay(vec3 rayOrigin, vec3 rayDir, vec3 boxMin, vec3 boxMax) {
    vec3 reciprocalRayDir = 1.0 / rayDir;
    vec3 t0 = (boxMin - rayOrigin) * reciprocalRayDir;
    vec3 t1 = (boxMax - rayOrigin) * reciprocalRayDir;

    vec3 tMin = min(t0, t1);
    vec3 tMax = max(t0, t1);

    float tEnter = max(max(tMin.x, tMin.y), tMin.z);
    float tExit = min(min(tMax.x, tMax.y), tMax.z);
    tEnter = max(0.0, tEnter);
    tExit = max(tEnter, tExit);

    return vec2(tEnter, tExit);
}

// Returns channels in .xyzw (missing channels are 0)
vec4 sampleChannels(vec3 uvw) {
  vec4 c = vec4(0.0);

  if (bool(u_visible.x)) c.x = float(texture(u_channel0Sampler, uvw).r);
  if (bool(u_visible.y)) c.y = float(texture(u_channel1Sampler, uvw).r);
  if (bool(u_visible.z)) c.z = float(texture(u_channel2Sampler, uvw).r);
  if (bool(u_visible.w)) c.w = float(texture(u_channel3Sampler, uvw).r);

  return (c + u_valueOffset) * u_valueScale;
}

// Returns a channel's color map at a value from 0 to 1, in linear RGB
vec3 sampleColorMap(int ch, float value) {
    float x = clamp(value, 0.0, 1.0) * 47.0;
    int i = min(int(x), 46);
    return mix(
        srgbToLinear(u_colorMap[ch * 48 + i]),
        srgbToLinear(u_colorMap[ch * 48 + i + 1]),
        x - float(i)
    );
}

// A pixel's ray in model space. Points on it are origin + direction * t,
// and it is inside the volume from tEnter to tExit.
struct Ray {
    vec3 origin;
    vec3 direction;
    float tEnter;
    float tExit;
};

Ray rayThroughVolume() {
    // The ray goes from this pixel on the near plane to the point on the
    // back face, which holds for any projection
    vec4 nearPoint = u_mvpInverse * vec4(v_clipPosition.xy / v_clipPosition.w, -1.0, 1.0);
    vec3 origin = nearPoint.xyz / nearPoint.w;
    vec3 direction = normalize(v_positionModel - origin);
    vec2 t = findBoxIntersectionsAlongRay(origin, direction, boundingboxMin, boundingboxMax);
    return Ray(origin, direction, t.x, t.y);
}

// Keeps the ray inside the clip region and ends it at what is already
// drawn, and discards a pixel whose ray has nothing left to show
void limitRay(inout Ray ray) {
    if (u_hasClipRegion) {
        ivec2 pixel = ivec2(gl_FragCoord.xy);
        float nearDepth = texelFetch(u_clipNearDepth, pixel, 0).r;
        float farDepth = texelFetch(u_clipFarDepth, pixel, 0).r;
        // The region is not at this pixel, or only its outline is
        if (farDepth <= 0.0) discard;
        if (!u_clipRegionAroundEye && nearDepth >= farDepth) discard;
        ray.tExit = min(ray.tExit, distanceAlongRayAtWindowDepth(farDepth, ray.origin, ray.direction));
        if (!u_clipRegionAroundEye) {
            ray.tEnter = max(ray.tEnter, distanceAlongRayAtWindowDepth(nearDepth, ray.origin, ray.direction));
        }
        if (ray.tExit <= ray.tEnter) discard;
    }

    if (u_hasSceneDepth) {
        float sceneWindowDepth = texelFetch(u_sceneDepth, ivec2(gl_FragCoord.xy), 0).r;
        if (sceneWindowDepth < 1.0) {
            float tScene = distanceAlongRayAtWindowDepth(sceneWindowDepth, ray.origin, ray.direction);
            if (tScene < ray.tEnter) discard;
            ray.tExit = min(ray.tExit, tScene);
        }
    }
}
