// Linear D65 RGB primaries. GLSL matrix constructors take columns.
const mat3 to2020 = mat3(
     0.627403896, 0.069097289, 0.016391439,
     0.329283038, 0.919540395, 0.088013308,
     0.043313066, 0.011362316, 0.895595253);
const mat3 to709 = mat3(
     1.660491002, -0.124550475, -0.018150763,
    -0.587641139,  1.132899897, -0.100578898,
    -0.072849863, -0.008349423,  1.118729661);

vec3 decodeSrgb(vec3 rgb) {
    vec3 v = clamp(rgb, 0.0, 1.0);
    return mix(pow((v + 0.055) / 1.055, vec3(2.4)), v / 12.92, lessThanEqual(v, vec3(0.04045)));
}

vec3 encodeSrgb(vec3 rgb) {
    vec3 v = clamp(rgb, 0.0, 1.0);
    return mix(1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, 12.92 * v, lessThanEqual(v, vec3(0.0031308)));
}

// SMPTE ST 2084. Linear arguments and results are in cd/m².
const float m1 = 2610.0 / 16384.0;
const float m2 = 2523.0 / 32.0;
const float c1 = 3424.0 / 4096.0;
const float c2 = 2413.0 / 128.0;
const float c3 = 2392.0 / 128.0;
vec3 decodePq(vec3 rgb) {
    vec3 p = pow(clamp(rgb, 0.0, 1.0), vec3(1.0 / m2));
    return 10000.0 * pow(max(p - c1, 0.0) / (c2 - c3 * p), vec3(1.0 / m1));
}

vec3 encodePq(vec3 nits) {
    vec3 p = pow(clamp(nits * 0.0001, 0.0, 1.0), vec3(m1));
    return pow((c1 + c2 * p) / (1.0 + c3 * p), vec3(m2));
}
