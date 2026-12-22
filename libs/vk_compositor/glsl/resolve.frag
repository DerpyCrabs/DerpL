#version 450
#include "color.glsl"

layout(push_constant, std430) uniform ResolvePush {
    vec4 row0;
    vec4 row1;
    vec4 row2;
    float white;
    uint flags;
    vec2 padding;
} p;
layout(set=0, binding=0) uniform sampler2D image;
layout(location=0) in vec2 uv;
layout(location=0) out vec4 result;

void main() {
    vec3 rgb = texture(image, uv).rgb;
    bool hdr = (p.flags & 1u) != 0u;
    if ((p.flags & 2u) != 0u) {
        // The output CTM is defined on linear BT.709, including for
        // night light. Keep the conversions together at FP32 precision.
        vec3 v = hdr ? to709 * rgb : rgb;
        vec3 adjusted = vec3(dot(p.row0.xyz, v), dot(p.row1.xyz, v), dot(p.row2.xyz, v));
        rgb = hdr ? to2020 * adjusted : adjusted;
    }
    result = vec4(hdr ? encodePq(rgb * p.white) : encodeSrgb(rgb), 1.0);
}
