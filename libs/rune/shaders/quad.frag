#version 450

// The atlas uses straight RGBA with white RGB and glyph coverage in alpha.
// On a UNORM surface, blend and tint in encoded sRGB like the CPU renderer.
// A hardware sRGB surface instead uses a decoding atlas view and linear output.
vec3 encode(vec3 c) {
    vec3 x = clamp(c, 0.0, 1.0);
    return mix(1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055, 12.92 * x,
               lessThanEqual(x, vec3(0.0031308)));
}
layout(set=0, binding=0) uniform sampler2D atlas;
layout(location=0) flat in vec4 box;
layout(location=1) flat in vec4 corners;
layout(location=2) flat in vec4 bounds;
layout(location=3) flat in vec4 first;
layout(location=4) flat in vec4 last;
layout(location=5) flat in vec4 axis;
layout(location=6) flat in vec4 texBounds;
layout(location=7) flat in vec4 style;
layout(location=8) flat in vec4 shade;
layout(location=0) out vec4 result;

float coverage(vec2 p, vec2 h, vec4 r) {
    if (min(h.x, h.y) <= 0.0) return 0.0;
    vec2 pair = p.y < 0.0 ? r.xy : r.wz;
    float radius = clamp(p.x < 0.0 ? pair.x : pair.y, 0.0, min(h.x, h.y));
    vec2 q = abs(p) - h + radius;
    float d = length(max(q, vec2(0))) + min(max(q.x, q.y), 0.0) - radius;
    return clamp(0.5 - d, 0.0, 1.0);
}

// Normal CDF via the fourth-power rational approximation of erf.
vec2 cdf(vec2 x) {
    vec2 a = abs(x) * 0.70710678;
    vec2 t = 1.0 + a * (0.278393 + a * (0.230389 + a * (0.000972 + a * 0.078108)));
    t *= t;
    return 0.5 + 0.5 * sign(x) * (1.0 - 1.0 / (t * t));
}

float blurred(vec2 p, vec2 h, vec4 r, float sigma) {
    if (min(h.x, h.y) <= 0.0) return 0.0;
    if (sigma < 0.25) return coverage(p, h, r);
    r = clamp(r, 0.0, min(h.x, h.y));
    // Integrate each horizontal chord analytically. Limit vertical quadrature
    // to the visible Gaussian support, including for very thin shapes.
    float lo = max(-h.y, p.y - 4.0 * sigma);
    float hi = min( h.y, p.y + 4.0 * sigma);
    if (lo >= hi) return 0.0;
    float stepY = (hi - lo) / 16.0;
    float sum = 0.0;
    for (int i = 0; i < 16; ++i) {
        float y = lo + (float(i) + 0.5) * stepY;
        vec2 radius = y < 0.0 ? r.xy : r.wz;
        vec2 dy = max(abs(y) - h.y + radius, vec2(0));
        vec2 span = h.x - radius + sqrt(max(radius * radius - dy * dy, vec2(0)));
        vec2 edges = cdf((vec2(-span.x, span.y) - p.x) / sigma);
        float z = (y - p.y) / sigma;
        sum += (edges.y - edges.x) * exp(-0.5 * z * z);
    }
    return clamp(sum * 0.39894228 * stepY / sigma, 0.0, 1.0);
}

void main() {
    vec2 pixel = gl_FragCoord.xy;
    if (any(lessThan(pixel, bounds.xy)) || any(greaterThanEqual(pixel, bounds.zw))) discard;
    vec2 h = box.zw * 0.5;
    vec2 p = pixel - box.xy - h;
    float mask = coverage(p, h, corners);
    vec4 color = first;
    int kind = int(style.x);
    if (kind == 2) {
        bool inset = style.w != 0.0;
        float spread = inset ? -shade.z : shade.z;
        float blur = blurred(p - shade.xy, h + spread, corners + spread, style.z);
        mask = inset ? mask * (1.0 - blur) : (1.0 - mask) * blur;
    } else if (kind == 3 || kind == 4) {
        vec2 q = clamp((pixel - box.xy) / box.zw, 0.0, 1.0);
        // Inverse mapping from the clockwise-rotated quad to source texels.
        int turns = int(style.w);
        if (turns == 1) q = vec2(q.y, 1.0 - q.x);
        if (turns == 2) q = 1.0 - q;
        if (turns == 3) q = vec2(1.0 - q.y, q.x);
        vec2 uv = mix(texBounds.xy, texBounds.zw, q);
        vec4 sampleColor = textureLod(atlas, uv, 0.0);
        if (kind == 3) mask *= sampleColor.r;
        else {
            if (shade.w != 0.0) color.rgb = encode(color.rgb);
            color *= sampleColor;
        }
    } else {
        if (kind == 1) mask = max(0.0, mask - coverage(p, h - style.y, corners - style.y));
        vec2 v = axis.zw - axis.xy;
        float length2 = dot(v, v);
        if (length2 > 0.0) color = mix(first, last, clamp(dot(pixel - axis.xy, v) / length2, 0.0, 1.0));
    }
    if (kind != 4 && shade.w != 0.0) color.rgb = encode(color.rgb);
    float alpha = color.a * mask;
    result = vec4(color.rgb * alpha, alpha);
}
