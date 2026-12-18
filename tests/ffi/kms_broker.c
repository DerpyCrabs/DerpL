// The fixture owns one private eventfd. It never opens a DRM device or
// connects to libseat. Compile against the installed headers to check the ABI.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <errno.h>
#include <drm_mode.h>
#include <fcntl.h>
#include <gbm.h>
#include <gbm_backend_abi.h>
#include <libseat.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <unistd.h>

struct libseat {
    const struct libseat_seat_listener *listener;
    void *userdata;
    int event;
    bool active, leased, awaiting_ack;
};

struct libseat *libseat_open_seat(const struct libseat_seat_listener *listener, void *userdata) {
    assert(listener && listener->enable_seat && listener->disable_seat && userdata);
    struct libseat *seat = calloc(1, sizeof(*seat));
    assert(seat);
    seat->listener = listener;
    seat->userdata = userdata;
    seat->event = eventfd(1, EFD_CLOEXEC | EFD_NONBLOCK);
    assert(seat->event >= 0);
    return seat;
}

const char *libseat_seat_name(struct libseat *seat) {
    assert(seat);
    return "inert-test-seat";
}

int libseat_get_fd(struct libseat *seat) { return seat->event; }

int libseat_open_device(struct libseat *seat, const char *path, int *fd) {
    if (!seat->active || seat->leased || strcmp(path, "/fixture/display")) {
        errno = EACCES;
        return -1;
    }
    *fd = fcntl(seat->event, F_DUPFD_CLOEXEC, 3);
    if (*fd < 0) return -1;
    seat->leased = true;
    return 57;
}

int libseat_close_device(struct libseat *seat, int id) {
    if (id != 57 || !seat->leased) { errno = EINVAL; return -1; }
    seat->leased = false;
    return 0;
}

int libseat_switch_session(struct libseat *seat, int session) {
    if (session != (seat->active ? 8 : 1)) { errno = EINVAL; return -1; }
    return eventfd_write(seat->event, 1);
}

int libseat_disable_seat(struct libseat *seat) {
    assert(seat->awaiting_ack);
    seat->awaiting_ack = false;
    return 0;
}

// DerpL spells both opaque pointers as *mut u8. Invoke its callbacks with
// their actual C types while retaining the listener structure from libseat.
typedef struct { uint8_t _zst; } dl_unit;
typedef dl_unit (*derp_seat_event)(uint8_t *, uint8_t *);

int libseat_dispatch(struct libseat *seat, int timeout) {
    assert(timeout == 0);
    eventfd_t n;
    if (eventfd_read(seat->event, &n) < 0) return errno == EAGAIN ? 0 : -1;
    assert(n == 1);
    seat->active = !seat->active;
    if (seat->active) {
        ((derp_seat_event)seat->listener->enable_seat)((uint8_t *)seat, seat->userdata);
    } else {
        seat->awaiting_ack = true;
        ((derp_seat_event)seat->listener->disable_seat)((uint8_t *)seat, seat->userdata);
        assert(!seat->awaiting_ack);
    }
    return 1;
}

int libseat_close_seat(struct libseat *seat) {
    assert(!seat->awaiting_ack && !seat->leased);
    int rc = close(seat->event);
    free(seat);
    return rc;
}

// Real libgbm entry points on top of a memory-only GBM backend. The backend
// supplies the dimensions, layout and plane count without an active GPU.
static struct gbm_bo *create_bo(struct gbm_device *device, uint32_t width, uint32_t height,
                                uint32_t format, uint32_t flags, const uint64_t *mods, unsigned count) {
    assert(flags == GBM_BO_USE_SCANOUT && !mods && !count);
    struct gbm_bo *bo = calloc(1, sizeof(*bo));
    assert(bo);
    bo->gbm = device;
    bo->v0.width = width;
    bo->v0.height = height;
    bo->v0.stride = (width * 4 + 63) & ~63u;
    bo->v0.format = format;
    return bo;
}

static int planes(struct gbm_bo *bo) { return bo->v0.format == GBM_FORMAT_XRGB8888 ? 1 : 0; }
static uint32_t stride(struct gbm_bo *bo, int plane) { return plane ? 0 : bo->v0.stride; }
static void destroy_bo(struct gbm_bo *bo) { free(bo); }

struct gbm_device *fixture_gbm(void) {
    static struct gbm_device device = {.v0 = {
        .fd = -1, .name = "fixture", .bo_create = create_bo, .bo_get_planes = planes,
        .bo_get_stride = stride, .bo_destroy = destroy_bo,
    }};
    return &device;
}


int fixture_damage_area(const struct drm_mode_rect *rect) {
    return (rect->x2 - rect->x1) * (rect->y2 - rect->y1);
}
