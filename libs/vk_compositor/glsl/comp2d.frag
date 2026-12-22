#version 450
#include "color.glsl"

// Comp2dPush, shared with the quad vertex shader.
layout(push_constant, std430) uniform Push {
    vec4 dst;
    vec4 uv;
    vec4 clip;
    float radius;
    float opacity;
    float extra;    // Shadow blur or luminance corresponding to linear 1.0
    uint flags;
    vec4 color;
    vec4 canvas;
} p;
layout(set=0, binding=0) uniform sampler2D image;
layout(location=0) in vec2 uv;
layout(location=1) in vec2 position;
layout(location=0) out vec4 result;

bool enabled(uint bit) { return (p.flags & bit) != 0u; }
float roundedDistance() {
    vec2 h = p.clip.zw * 0.5;
    vec2 d = position - (p.clip.xy + h);
    float r = enabled(d.y > 0.0 ? 512u : 256u) ? p.radius : 0.0;
    vec2 q = abs(d) - h + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - r;
}

float shadowCoverage(float distance) {
    float x = distance / (max(p.extra * 0.5, 1.0) * sqrt(2.0));
    float t = 1.0 / (1.0 + 0.3275911 * abs(x));
    float poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t
                   - 0.284496736) * t + 0.254829592) * t;
    return 0.5 * (1.0 - sign(x) * (1.0 - poly * exp(-x * x)));
}

// HDR blends in linear BT.2020. Converting a saturated PQ texel to
// BT.709 before FP16 storage would lose the cancellation needed to
// reproduce its dark channels on return to BT.2020.
vec3 sdrColor(vec3 rgb) {
    if (!enabled(32u)) return rgb;
    vec3 linear = decodeSrgb(rgb);
    return enabled(1024u) ? to2020 * linear : linear;
}
vec3 hdrColor(vec3 rgb) {
    vec3 linear = decodePq(rgb) / max(p.extra, 1.0);
    if (enabled(1024u)) return linear;
    vec3 sdr = to709 * linear;
    // The single-pass SDR target is UNORM. Only CTM frames get a
    // separate sRGB encoding pass.
    return enabled(32u) ? sdr : encodeSrgb(sdr);
}

void main() {
    uint mode = p.flags & 3u;
    if (mode == 2u) {
        float a = clamp(shadowCoverage(roundedDistance()) * p.color.a * p.opacity, 0.0, 1.0);
        result = vec4(sdrColor(p.color.rgb) * a, a);
        return;
    }
    float coverage = 1.0;
    if (enabled(128u)) {
        coverage = 1.0 - smoothstep(-0.5, 0.5, roundedDistance());
        if (coverage <= 0.001) discard;
    }
    if (mode == 1u) {
        float a = p.color.a * p.opacity * coverage;
        result = vec4(sdrColor(p.color.rgb) * a, a);
        return;
    }
    vec4 texel = texture(image, uv);
    if (enabled(8u)) texel.rgb = texel.bgr;
    if (enabled(4u)) texel.a = 1.0;
    if (enabled(16u) && texel.a > 0.0001)
        texel.rgb = clamp(texel.rgb / texel.a, 0.0, 1.0);
    vec3 rgb = enabled(64u) ? hdrColor(texel.rgb) : sdrColor(texel.rgb);
    float a = texel.a * p.opacity * coverage;
    result = vec4(rgb * a, a);
}
