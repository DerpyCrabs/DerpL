#include "check.h"
struct drm_clip_rect *g4_clip(void) {
    static struct drm_clip_rect rect = {1, 2, 4, 6};
    return &rect;
}
unsigned g4_clip_area(const struct drm_clip_rect *rect) {
    return (rect->x2 - rect->x1) * (rect->y2 - rect->y1);
}
