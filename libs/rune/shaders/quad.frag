#version 450

// The atlas uses straight RGBA with white RGB and glyph coverage in alpha.
// On a UNORM surface, blend and tint in encoded sRGB like the CPU renderer.
// A hardware sRGB surface instead uses a decoding atlas view and linear output.
vec3 encode(vec3 c) {
    vec3 x = clamp(c, 0.0, 1.0);
    return mix(1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055, 12.92 * x,
               lessThanEqual(x, vec3(0.0031308)));
}
vec3 decode(vec3 c) {
    return mix(pow((c + 0.055) / 1.055, vec3(2.4)),
               c / 12.92, lessThanEqual(c, vec3(0.04045)));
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
layout(location=9) in vec2 localImage;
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

// Integral of clamp(x,0,1) dy along an edge in pixel-local coordinates.
// Clipping y first leaves a linear ramp between two constant regions.
float edgeArea(vec2 a, vec2 b) {
    vec2 y = clamp(vec2(a.y, b.y), 0.0, 1.0);
    float height = y.y - y.x;
    if (height == 0.0 || max(a.x, b.x) <= 0.0) return 0.0;
    if (min(a.x, b.x) >= 1.0) return height;
    vec2 x = a.x + (y - a.y) * ((b.x - a.x) / (b.y - a.y));
    float lo = min(x.x, x.y), hi = max(x.x, x.y);
    if (hi <= 0.0) return 0.0;
    if (lo >= 1.0) return height;
    if (lo >= 0.0 && hi <= 1.0) return height * (lo + hi) * 0.5;
    float l = max(lo, 0.0), r = min(hi, 1.0);
    return height * (max(0.0, hi - 1.0) + 0.5 * (r - l) * (r + l)) / (hi - lo);
}

// Green's theorem gives the intersection area, including subpixel strokes
// and corners where two or more edges cross the same pixel.
float quadCoverage(vec2 a, vec2 u, vec2 v) {
    vec2 b = a + u, c = b + v, d = a + v;
    return min(1.0, abs(edgeArea(a, b) + edgeArea(b, c) +
                        edgeArea(c, d) + edgeArea(d, a)));
}

// Clip a vertical interval to the half-plane through the centre of an arc.
vec2 halfPlane(vec2 span, float x, vec2 normal) {
    if (normal.y == 0.0) return x * normal.x < 0.0 ? vec2(0.0) : span;
    float y = -x * normal.x / normal.y;
    if (normal.y > 0.0) span.x = max(span.x, y);
    else span.y = min(span.y, y);
    return span;
}

float ringSpan(vec2 span, float inner) {
    float inside = max(0.0, min(span.y, inner) - max(span.x, -inner));
    return max(0.0, span.y - span.x - inside);
}

float arcCoverage(vec2 p, float inner, float outer, float sector, vec4 normals) {
    vec2 nearEdge = max(abs(p) - 0.5, vec2(0.0));
    vec2 farEdge = abs(p) + 0.5;
    float near2 = dot(nearEdge, nearEdge), far2 = dot(farEdge, farEdge);
    if (near2 >= outer * outer || far2 <= inner * inner) return 0.0;
    if (sector == 0.0 && near2 >= inner * inner && far2 <= outer * outer) return 1.0;
    // Integrate the actual chord, including both boundaries of a thin ring.
    // Use the axis with lower curvature across the pixel for quadrature.
    if (abs(p.x) > abs(p.y)) { p = p.yx; normals = normals.yxwz; }
    float left = max(-outer, p.x - 0.5), right = min(outer, p.x + 0.5);
    float stepX = (right - left) / 16.0;
    float sum = 0.0;
    for (int i = 0; i < 16; ++i) {
        float x = left + (float(i) + 0.5) * stepX;
        vec2 h = sqrt(max(vec2(outer * outer, inner * inner) - x * x, vec2(0.0)));
        vec2 span = vec2(max(p.y - 0.5, -h.x), min(p.y + 0.5, h.x));
        float full = ringSpan(span, h.y);
        if (sector == 0.0) { sum += full; continue; }
        vec4 n = sector == 1.0 ? normals : -normals;
        span = halfPlane(halfPlane(span, x, n.xy), x, n.zw);
        float wedge = ringSpan(span, h.y);
        sum += sector == 1.0 ? wedge : full - wedge;
    }
    return clamp(sum * stepX, 0.0, 1.0);
}

// Exact analytical area of the pixel square [-0.5, 0.5]^2 inside the
// half-plane { dot(normal, offset) + d <= 0 }, where `normal` is unit.
float halfPlaneArea(float d, vec2 normal) {
    vec2 n = abs(normal);
    float lo = min(n.x, n.y);
    float hi = max(n.x, n.y);
    float halfSpan = 0.5 * (lo + hi);
    float s = -d;
    if (s >= halfSpan) return 1.0;
    if (s <= -halfSpan) return 0.0;
    if (lo < 1e-5) return clamp(0.5 + s, 0.0, 1.0);
    float flatHalf = 0.5 * (hi - lo);
    if (abs(s) <= flatHalf) return 0.5 + s / hi;
    float t = halfSpan - abs(s);
    float corner = 0.5 * t * t / (lo * hi);
    return s >= 0.0 ? (1.0 - corner) : corner;
}

float roundedQuadCoverage(vec2 pt, vec2 size, vec4 r, vec2 e1, vec2 e2, float detJ) {
    if (min(size.x, size.y) <= 0.0) return 0.0;
    float absDet = abs(detJ);
    float lenE1 = length(e1);
    float lenE2 = length(e2);
    if (lenE1 <= 1e-6 || lenE2 <= 1e-6) return 0.0;
    float sx = absDet / lenE2;
    float sy = absDet / lenE1;
    vec2 nx = vec2(e2.y, -e2.x) / lenE2;
    vec2 ny = vec2(-e1.y, e1.x) / lenE1;
    float covX = max(0.0, halfPlaneArea(-pt.x * sx, -nx) + halfPlaneArea((pt.x - size.x) * sx, nx) - 1.0);
    float covY = max(0.0, halfPlaneArea(-pt.y * sy, -ny) + halfPlaneArea((pt.y - size.y) * sy, ny) - 1.0);
    float cov = covX * covY;
    if (cov <= 0.0) return 0.0;
    if (r.x > 0.0 && pt.x < r.x && pt.y < r.x) {
        vec2 c = vec2(pt.x - r.x, pt.y - r.x);
        float len = length(c);
        vec2 g = len > 1e-6 ? (c / len) : vec2(-0.70710678);
        vec2 gd = vec2(g.x * e2.y - g.y * e1.y, -g.x * e2.x + g.y * e1.x) / detJ;
        float gLen = length(gd);
        if (gLen > 1e-6) cov = min(cov, halfPlaneArea((len - r.x) / gLen, gd / gLen));
    }
    if (r.y > 0.0 && pt.x > size.x - r.y && pt.y < r.y) {
        vec2 c = vec2(pt.x - (size.x - r.y), pt.y - r.y);
        float len = length(c);
        vec2 g = len > 1e-6 ? (c / len) : vec2(0.70710678, -0.70710678);
        vec2 gd = vec2(g.x * e2.y - g.y * e1.y, -g.x * e2.x + g.y * e1.x) / detJ;
        float gLen = length(gd);
        if (gLen > 1e-6) cov = min(cov, halfPlaneArea((len - r.y) / gLen, gd / gLen));
    }
    if (r.z > 0.0 && pt.x > size.x - r.z && pt.y > size.y - r.z) {
        vec2 c = vec2(pt.x - (size.x - r.z), pt.y - (size.y - r.z));
        float len = length(c);
        vec2 g = len > 1e-6 ? (c / len) : vec2(0.70710678);
        vec2 gd = vec2(g.x * e2.y - g.y * e1.y, -g.x * e2.x + g.y * e1.x) / detJ;
        float gLen = length(gd);
        if (gLen > 1e-6) cov = min(cov, halfPlaneArea((len - r.z) / gLen, gd / gLen));
    }
    if (r.w > 0.0 && pt.x < r.w && pt.y > size.y - r.w) {
        vec2 c = vec2(pt.x - r.w, pt.y - (size.y - r.w));
        float len = length(c);
        vec2 g = len > 1e-6 ? (c / len) : vec2(-0.70710678, 0.70710678);
        vec2 gd = vec2(g.x * e2.y - g.y * e1.y, -g.x * e2.x + g.y * e1.x) / detJ;
        float gLen = length(gd);
        if (gLen > 1e-6) cov = min(cov, halfPlaneArea((len - r.w) / gLen, gd / gLen));
    }
    return cov;
}

void main() {
    vec2 pixel = gl_FragCoord.xy;
    if (any(lessThan(pixel, bounds.xy)) || any(greaterThanEqual(pixel, bounds.zw))) discard;
    vec4 color = first;
    int kind = int(style.x);
    float mask = 1.0;
    if (kind == 0 || kind == 1) {
        vec2 h = box.zw * 0.5;
        vec2 p = pixel - box.xy - h;
        mask = coverage(p, h, corners);
        if (kind == 1) mask = max(0.0, mask - coverage(p, h - style.y, corners - style.y));
        vec2 v = axis.zw - axis.xy;
        float length2 = dot(v, v);
        if (length2 > 0.0) color = mix(first, last, clamp(dot(pixel - axis.xy, v) / length2, 0.0, 1.0));
    } else if (kind == 9) {
        if (style.w != 0.0) {
            vec2 size = shade.xy;
            vec2 e1 = axis.xy / size.x;
            vec2 e2 = axis.zw / size.y;
            float detJ = e1.x * e2.y - e1.y * e2.x;
            if (abs(detJ) <= 1e-6) discard;
            vec2 dDev = pixel - box.xy;
            vec2 pt = vec2(dDev.x * e2.y - dDev.y * e2.x, -dDev.x * e1.y + dDev.y * e1.x) / detJ;
            mask = roundedQuadCoverage(pt, size, corners, e1, e2, detJ);
            float bw = style.y;
            if (bw > 0.0) {
                vec2 innerSize = size - 2.0 * bw;
                if (min(innerSize.x, innerSize.y) > 0.0) {
                    vec4 innerR = max(corners - bw, vec4(0.0));
                    mask = max(0.0, mask - roundedQuadCoverage(pt - vec2(bw), innerSize, innerR, e1, e2, detJ));
                }
            }
        } else {
            mask = style.z != 0.0 ? 1.0 : quadCoverage(box.xy - floor(pixel), axis.xy, axis.zw);
        }
        if (mask <= 0.0) discard;
    } else if (kind == 2) {
        vec2 h = box.zw * 0.5;
        vec2 p = pixel - box.xy - h;
        mask = coverage(p, h, corners);
        bool inset = style.w != 0.0;
        float spread = inset ? -shade.z : shade.z;
        float blur = blurred(p - shade.xy, h + spread, corners + spread, style.z);
        mask = inset ? mask * (1.0 - blur) : (1.0 - mask) * blur;
    } else if (kind == 3 || kind == 4 || kind == 6) {
        vec2 source = pixel - box.xy;
        if (kind == 6) {
            source = localImage;
            mask = 1.0;
            kind = 4;
        } else {
            vec2 h = box.zw * 0.5;
            mask = coverage(pixel - box.xy - h, h, corners);
        }
        vec2 q = clamp(source / box.zw, 0.0, 1.0);
        bool tiled = kind == 4 && all(greaterThan(style.yz, vec2(0)));
        if (tiled) q = fract(source / style.yz);
        // Inverse mapping from the clockwise-rotated quad to source texels.
        int turns = int(style.w);
        if (turns == 1) q = vec2(q.y, 1.0 - q.x);
        if (turns == 2) q = 1.0 - q;
        if (turns == 3) q = vec2(1.0 - q.y, q.x);
        vec2 uv = mix(texBounds.xy, texBounds.zw, q);
        vec4 sampleColor;
        if (style.x == 6.0 && shade.z == 1.0) {
            // Vulkan nearest filtering. Select the local texel before
            // translating into the atlas so repacking a rotated glyph
            // cannot change coverage near an integer texel boundary.
            vec2 size = vec2(textureSize(atlas, 0));
            vec2 lo = floor(min(texBounds.xy, texBounds.zw) * size);
            vec2 hi = ceil(max(texBounds.xy, texBounds.zw) * size) - 1.0;
            vec2 cell = clamp(floor(uv * size), lo, max(lo, hi));
            sampleColor = texelFetch(atlas, ivec2(shade.xy) + ivec2(cell), 0);
        } else if (tiled) {
            // Dedicated images can use a linear sampler. Fetch one texel
            // explicitly and keep flipped coordinates within the atlas cell.
            vec2 size = vec2(textureSize(atlas, 0));
            vec2 cell = clamp(floor(uv * size), floor(texBounds.xy * size), ceil(texBounds.zw * size) - 1.0);
            sampleColor = texelFetch(atlas, ivec2(cell), 0);
        } else {
            sampleColor = textureLod(atlas, uv, 0.0);
        }
        if (kind == 3) mask *= sampleColor.r;
        else {
            if (shade.w != 0.0) color.rgb = encode(color.rgb);
            color *= sampleColor;
        }
    } else if (kind == 5 && style.w == 1.0) {
        mat2 basis = mat2(axis.zw - axis.xy, shade.xy);
        if (determinant(basis) == 0.0) discard;
        float distanceRatio = length(inverse(basis) * (pixel - axis.xy));
        if (distanceRatio < texBounds.x || distanceRatio >= texBounds.y) discard;
        float t = (distanceRatio - texBounds.x) / (texBounds.y - texBounds.x);
        // CSS legacy colors interpolate in premultiplied sRGB.
        result = mix(vec4(encode(first.rgb) * first.a, first.a),
                     vec4(encode(last.rgb) * last.a, last.a), t);
        if (shade.w == 0.0 && result.a > 0.0) {
            vec3 c = result.rgb / result.a;
            result.rgb = result.a * decode(c);
        }
        return;
    } else if (kind == 5 && style.w == 2.0) {
        float u = corners.x * pixel.x + corners.z * pixel.y + axis.x;
        float v = corners.y * pixel.x + corners.w * pixel.y + axis.y;
        float dx = axis.z;
        float dy = axis.w;
        float dr = texBounds.x;
        float r0 = texBounds.y;
        float a = shade.x;
        float b = u * dx + v * dy + r0 * dr;
        float c = u * u + v * v - r0 * r0;
        float t;
        if (abs(a) < 1e-6) {
            if (b == 0.0) discard;
            t = c / (2.0 * b);
            if (r0 + t * dr <= 0.0) discard;
        } else {
            float disc = b * b - a * c;
            if (disc < 0.0) discard;
            float root = sqrt(disc);
            float q = b < 0.0 ? b - root : b + root;
            float t1 = q / a;
            float t2 = q == 0.0 ? t1 : c / q;
            float hi = max(t1, t2);
            float lo = min(t1, t2);
            if (r0 + hi * dr > 0.0) t = hi;
            else if (r0 + lo * dr > 0.0) t = lo;
            else discard;
        }
        float loT = texBounds.z;
        float hiT = texBounds.w;
        int fl = int(shade.y);
        if ((fl & 1) == 0 && t < loT) discard;
        if ((fl & 2) == 0 && t >= hiT) discard;
        float f = hiT > loT ? clamp((t - loT) / (hiT - loT), 0.0, 1.0) : 0.0;
        vec3 c0 = shade.w != 0.0 ? encode(first.rgb) : first.rgb;
        vec3 c1 = shade.w != 0.0 ? encode(last.rgb) : last.rgb;
        vec3 rgb = mix(c0, c1, f);
        float alpha = mix(first.a, last.a, f);
        result = vec4(rgb * alpha, alpha);
        return;
    } else if (kind == 5 && style.w == 3.0) {
        float u = corners.x * pixel.x + corners.z * pixel.y + axis.x;
        float v = corners.y * pixel.x + corners.w * pixel.y + axis.y;
        float angle = (u == 0.0 && v == 0.0) ? 0.0 : atan(v, u);
        float turn = (angle - axis.z) / 6.283185307179586;
        float t = turn - floor(turn);
        float loT = texBounds.z;
        float hiT = texBounds.w;
        int fl = int(shade.y);
        if ((fl & 1) == 0 && t < loT) discard;
        if ((fl & 2) == 0 && t >= hiT) discard;
        float f = hiT > loT ? clamp((t - loT) / (hiT - loT), 0.0, 1.0) : 0.0;
        vec3 c0 = shade.w != 0.0 ? encode(first.rgb) : first.rgb;
        vec3 c1 = shade.w != 0.0 ? encode(last.rgb) : last.rgb;
        vec3 rgb = mix(c0, c1, f);
        float alpha = mix(first.a, last.a, f);
        result = vec4(rgb * alpha, alpha);
        return;
    } else if (kind == 8 && style.z == 0.0) {
        mask = arcCoverage(pixel - corners.xy, corners.z, corners.w, style.y, axis);
        if (mask == 0.0) discard;
    } else if (kind == 8) {
        vec2 d = pixel - corners.xy;
        float r2 = dot(d, d);
        float rIn = corners.z;
        float rOut = corners.w;
        if (r2 > rOut * rOut || r2 < rIn * rIn) discard;
        if (style.y == 1.0) {
            if (dot(d, axis.xy) < 0.0 || dot(d, axis.zw) < 0.0) discard;
        } else if (style.y == 2.0) {
            if (dot(d, axis.xy) < 0.0 && dot(d, axis.zw) < 0.0) discard;
        }
        mask = 1.0;
    } else if (kind == 7) {
        // Premultiplied offscreen layer texture (already in the attachment's color space
        // and premultiplied by source alpha). Scale all channels by group opacity.
        vec2 q = clamp((pixel - box.xy) / box.zw, 0.0, 1.0);
        result = textureLod(atlas, q, 0.0);
        if (shade.y != 0.0) {
            // https://drafts.csswg.org/filter-effects-1/#feColorMatrixElement
            // The input is premultiplied in the attachment's encoding.
            // Transparent black can acquire alpha through the bias column.
            vec4 v = result.a > 0.0 ? vec4(result.rgb / result.a, result.a) : vec4(0.0);
            bool encoded = shade.w != 0.0;
            bool srgb = shade.y == 1.0;
            if (encoded != srgb) v.rgb = srgb ? encode(v.rgb) : decode(v.rgb);
            v = clamp(vec4(dot(first,v), dot(last,v), dot(texBounds,v), dot(axis,v)) + corners, 0.0, 1.0);
            if (encoded != srgb) v.rgb = encoded ? encode(v.rgb) : decode(v.rgb);
            result = vec4(v.rgb * v.a, v.a) * shade.x;
        } else {
            vec2 h = box.zw * 0.5;
            result *= first.a * coverage(pixel - box.xy - h, h, corners);
        }
        return;
    } else {
        // Triangle coverage comes from rasterisation. Its gradient uses
        // device coordinates just like a rectangular primitive.
        vec2 v = axis.zw - axis.xy;
        float length2 = dot(v, v);
        if (length2 > 0.0) color = mix(first, last, clamp(dot(pixel - axis.xy, v) / length2, 0.0, 1.0));
    }
    if (kind != 4 && shade.w != 0.0) color.rgb = encode(color.rgb);
    float alpha = color.a * mask;
    if (shade.w != 0.0) {
        // Make both terms of source-over use the same UNORM8 grid.
        // Premultiplication near a half-byte must not lose precision
        // during fixed-function conversion of fragment outputs.
        float a8 = roundEven(clamp(alpha, 0.0, 1.0) * 255.0);
        result = vec4(roundEven(color.rgb * a8), a8) / 255.0;
    } else {
        result = vec4(color.rgb * alpha, alpha);
    }
}
