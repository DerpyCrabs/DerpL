// The fixture uses private eventfds. It never opens a DRM device or
// connects to libseat. Compile against the installed headers to check the ABI.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <errno.h>
#include <drm_mode.h>
#include <xf86drmMode.h>
#include <xf86drm.h>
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
static int live_bos, live_fbs, fail_after = -1;
static uint32_t next_handle;
static int last_export = -1;
void fixture_fail_export_after(int n) { fail_after = n; }
int fixture_last_export(void) { return last_export; }
int fixture_live_slots(int expected_slots) {
    return live_bos == expected_slots && live_fbs == expected_slots;
}

static struct gbm_bo *create_bo(struct gbm_device *device, uint32_t width, uint32_t height,
                                uint32_t format, uint32_t flags, const uint64_t *mods, unsigned count) {
    assert((flags == GBM_BO_USE_SCANOUT && !mods && !count) ||
           (flags == (GBM_BO_USE_SCANOUT | GBM_BO_USE_RENDERING) && mods && count == 2));
    struct gbm_bo *bo = calloc(1, sizeof(*bo));
    assert(bo);
    live_bos++;
    bo->v0.handle.u32 = ++next_handle;
    bo->gbm = device;
    bo->v0.width = width;
    bo->v0.height = height;
    bo->v0.stride = (width * 4 + 63) & ~63u;
    bo->v0.format = format;
    return bo;
}

static int planes(struct gbm_bo *bo) { return bo->v0.format == GBM_FORMAT_XRGB8888 ? 1 : 0; }
static uint32_t stride(struct gbm_bo *bo, int plane) { return plane ? 0 : bo->v0.stride; }
static void destroy_bo(struct gbm_bo *bo) { live_bos--; free(bo); }
static int export_bo(struct gbm_bo *bo) {
    if (fail_after == 0) return -1;
    if (fail_after > 0) fail_after--;
    return last_export = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
}
static uint64_t modifier(struct gbm_bo *bo) { return 7; }
static uint32_t offset(struct gbm_bo *bo, int plane) { return 8; }

int drmModeAddFB2WithModifiers(int fd, uint32_t w, uint32_t h, uint32_t format,
                              const uint32_t handles[4], const uint32_t pitches[4],
                              const uint32_t offsets[4], const uint64_t mods[4], uint32_t *id,
                              uint32_t flags) {
    assert(fd == -1 && w && h && format == GBM_FORMAT_XRGB8888);
    assert(handles[0] == next_handle && pitches[0] == 128 && offsets[0] == 8);
    assert(mods[0] == 7 && flags == DRM_MODE_FB_MODIFIERS);
    live_fbs++;
    *id = handles[0];
    return 0;
}

int drmModeRmFB(int fd, uint32_t id) {
    assert(fd == -1 && id && live_fbs > 0);
    live_fbs--;
    return 0;
}

struct gbm_device *fixture_gbm(void) {
    static struct gbm_device device = {.v0 = {
        .fd = -1, .name = "fixture", .bo_create = create_bo, .bo_get_planes = planes,
        .bo_get_stride = stride, .bo_destroy = destroy_bo, .bo_get_fd = export_bo,
        .bo_get_offset = offset, .bo_get_modifier = modifier,
    }};
    return &device;
}


int fixture_damage_area(const struct drm_mode_rect *rect) {
    return (rect->x2 - rect->x1) * (rect->y2 - rect->y1);
}

// Only the wake-mask fixture scripts busy commits. Other tests rely on
// the normal invalid-descriptor failure to check rollback of properties.
static int commit_index = -1;
static unsigned accepted_commits, next_blob;
static int live_blobs;
void fixture_accept_commits(unsigned mask) { commit_index = 0; accepted_commits = mask; }
int fixture_live_blobs(void) { return live_blobs; }

int drmModeCreatePropertyBlob(int fd, const void *data, size_t size, uint32_t *id) {
    assert(fd == -1 && data && size == sizeof(drmModeModeInfo));
    *id = ++next_blob;
    live_blobs++;
    return 0;
}
int drmModeDestroyPropertyBlob(int fd, uint32_t id) {
    assert(fd == -1 && id && live_blobs > 0);
    live_blobs--;
    return 0;
}
int drmModeAtomicCommit(int fd, const drmModeAtomicReqPtr req, uint32_t flags, void *data) {
    assert(fd == -1 && req && commit_index < 32);
    if (commit_index < 0) {
        errno = EBADF;
        return -1;
    }
    if (accepted_commits & (1u << commit_index++)) return 0;
    errno = EBUSY;
    return -1;
}

// Simulate two planes sharing one GEM handle and a failed third import.
static int prime_calls, gem_closes;
int fixture_prime_calls(void) { return prime_calls; }
int fixture_gem_closes(void) { return gem_closes; }
int drmPrimeFDToHandle(int fd, int prime_fd, uint32_t *handle) {
    assert(fd == -1 && prime_fd >= 0);
    if (++prime_calls == 3) return -1;
    *handle = 91;
    return 0;
}
int drmIoctl(int fd, unsigned long request, void *arg) {
    if (fd == -1 && request == DRM_IOCTL_MODE_GETPLANE) { errno = EBADF; return -1; }
    assert(fd == -1 && request == DRM_IOCTL_GEM_CLOSE);
    assert(((struct drm_gem_close *)arg)->handle == 91);
    gem_closes++;
    return 0;
}

struct gbm_device *gbm_create_device(int fd) {
    assert(fd == 42);
    return fixture_gbm();
}

void gbm_device_destroy(struct gbm_device *device) {
    assert(device == fixture_gbm());
}
