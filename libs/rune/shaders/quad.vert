#version 450

// Positive-height Vulkan viewport, top-left origin, physical pixels.
// Draw six vertices (triangle list, firstVertex=0). Instance stride 144 bytes,
// nine R32G32B32A32_SFLOAT attributes at successive 16-byte offsets.
layout(push_constant) uniform Target { vec2 extent; float encoded; } target;
layout(location=0) in vec4 rect;       // xy, width/height
layout(location=1) in vec4 radii;      // TL TR BR BL, clamped to half shortest side
layout(location=2) in vec4 clip;       // intersected left, top, right, bottom
layout(location=3) in vec4 color;      // straight linear RGBA
layout(location=4) in vec4 endColor;
layout(location=5) in vec4 gradient;   // start.xy, end.xy; equal endpoints = solid
layout(location=6) in vec4 uv;         // normalized min.xy, max.xy
layout(location=7) in vec4 params;     // kind 0 fill/1 border/2 shadow/3 mask/4 image, width, sigma, inset
layout(location=8) in vec4 shadow;     // offset.xy, spread, reserved

layout(location=0) flat out vec4 box;
layout(location=1) flat out vec4 corners;
layout(location=2) flat out vec4 bounds;
layout(location=3) flat out vec4 first;
layout(location=4) flat out vec4 last;
layout(location=5) flat out vec4 axis;
layout(location=6) flat out vec4 texBounds;
layout(location=7) flat out vec4 style;
layout(location=8) flat out vec4 shade;
layout(location=9) out vec2 localImage;

const vec2 vertices[6] = vec2[](vec2(0,0), vec2(1,0), vec2(0,1),
                                vec2(0,1), vec2(1,0), vec2(1,1));
void main() {
    box = rect;
    corners = (params.x == 7.0 || params.x == 8.0 || params.x == 5.0 || params.x == 9.0) ? radii : clamp(radii, 0.0, 0.5 * min(rect.z, rect.w));
    bounds = clip;
    first = color;
    last = endColor;
    axis = gradient;
    texBounds = uv;
    style = params;
    shade = vec4(shadow.xyz, target.encoded);
    vec2 center = rect.xy + 0.5 * rect.zw;
    vec2 halfSize = 0.5 * rect.zw;
    if (params.x == 2.0 && params.w == 0.0) {
        center += shadow.xy;
        halfSize = max(halfSize + shadow.z, vec2(0)) + 4.0 * params.z;
    }
    vec2 p = center + (2.0 * vertices[gl_VertexIndex] - 1.0) * (halfSize + 0.5);
    // The second triangle of the six-vertex instance degenerates to C.
    if (params.x == 5.0)
        p = gl_VertexIndex == 0 ? rect.xy : gl_VertexIndex == 1 ? rect.zw : params.yz;
    // A clipped layer keeps the full sampling extent in rect.
    if (params.x == 7.0 && params.w == 1.0)
        p = gl_VertexIndex == 0 ? gradient.xy : gl_VertexIndex == 1 ? gradient.zw : params.yz;
    localImage = vertices[gl_VertexIndex] * rect.zw;
    if (params.x == 6.0)
        p = rect.xy + mat2(gradient.xy, gradient.zw) * localImage;
    if (params.x == 9.0) {
        vec2 u = gradient.xy, v = gradient.zw;
        vec2 corner = vertices[gl_VertexIndex];
        float area = abs(u.x * v.y - u.y * v.x);
        if (params.z == 0.0 && area > 0.0) {
            // Project the half-pixel square onto both inverse axes. Cover
            // the fringe without drawing the whole AABB of a long diagonal.
            float fringe = params.w != 0.0 ? 0.55 : 0.5;
            vec2 pad = fringe * vec2(abs(v.x) + abs(v.y), abs(u.x) + abs(u.y)) / area;
            if (max(pad.x, pad.y) < 1.0) {
                vec2 t = corner + (2.0 * corner - 1.0) * pad;
                p = rect.xy + t.x * u + t.y * v;
            } else {
                // Very thin or nearly parallel sides have an ill-conditioned inverse.
                vec2 lo = min(u, vec2(0)) + min(v, vec2(0)) - fringe;
                p = rect.xy + lo + corner * (abs(u) + abs(v) + 2.0 * fringe);
            }
        } else {
            p = rect.xy + corner.x * u + corner.y * v;
        }
    }
    gl_Position = vec4(2.0 * p / target.extent - 1.0, 0.0, 1.0);
}
