#include "idle.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>

static struct wl_seat *seat;
static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct ext_idle_notifier_v1 *notifier;

static void bind_global(void *data, struct wl_registry *registry, uint32_t name,
                        const char *type, uint32_t version) {
    if (!strcmp(type, "wl_seat"))
        seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    if (!strcmp(type, "wl_compositor"))
        compositor = wl_registry_bind(registry, name, &wl_compositor_interface, 1);
    if (!strcmp(type, "wl_shm"))
        shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
    if (!strcmp(type, "ext_idle_notifier_v1"))
        notifier = wl_registry_bind(registry, name, &ext_idle_notifier_v1_interface, 1);
}
static void removed(void *data, struct wl_registry *registry, uint32_t name) {}
static const struct wl_registry_listener globals = { bind_global, removed };

static int order, expected[] = {1, 2, 3};
static void idled(void *data, struct ext_idle_notification_v1 *notice) {
    assert(order < 3 && *(int *)data == expected[order]);
    ++order;
}
static void resumed(void *data, struct ext_idle_notification_v1 *notice) {
    assert(0 && "unexpected input");
}
static const struct ext_idle_notification_v1_listener listener = { idled, resumed };
static struct ext_idle_notification_v1 *watch(int *tag, unsigned delay) {
    struct ext_idle_notification_v1 *n =
        ext_idle_notifier_v1_get_idle_notification(notifier, delay, seat);
    assert(n && !ext_idle_notification_v1_add_listener(n, &listener, tag));
    return n;
}
static long now_ms(void) {
    struct timespec ts;
    assert(!clock_gettime(CLOCK_MONOTONIC, &ts));
    return ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
static void retire_buffer(struct wl_display *display) {
    FILE *file = tmpfile();
    assert(file && !ftruncate(fileno(file), 4096));
    struct wl_shm_pool *pool = wl_shm_create_pool(shm, fileno(file), 4096);
    struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, 8, 8, 32, WL_SHM_FORMAT_XRGB8888);
    struct wl_surface *queued = wl_compositor_create_surface(compositor);
    struct wl_surface *pending = wl_compositor_create_surface(compositor);
    // Queue all requests together so destruction precedes the next repaint.
    wl_surface_attach(queued, buffer, 0, 0);
    wl_surface_commit(queued);
    wl_surface_attach(pending, buffer, 0, 0);
    wl_buffer_destroy(buffer);
    wl_surface_destroy(queued);
    wl_surface_commit(pending);
    wl_surface_destroy(pending);
    wl_shm_pool_destroy(pool);
    assert(wl_display_roundtrip(display) >= 0);
    fclose(file);
}
int main(void) {
    struct wl_display *d = wl_display_connect(NULL);
    assert(d);
    struct wl_registry *r = wl_display_get_registry(d);
    wl_registry_add_listener(r, &globals, NULL);
    assert(wl_display_roundtrip(d) >= 0 && notifier && seat && compositor && shm);
    retire_buffer(d);
    int tags[] = {0, 1, 2, 3};
    struct ext_idle_notification_v1 *old = watch(&tags[0], 120);
    assert(wl_display_roundtrip(d) >= 0);
    ext_idle_notification_v1_destroy(old);
    long start = now_ms();
    struct ext_idle_notification_v1 *late = watch(&tags[3], 180);
    struct ext_idle_notification_v1 *early = watch(&tags[1], 10);
    struct ext_idle_notification_v1 *mid = watch(&tags[2], 40);
    while (order != 3) assert(wl_display_dispatch(d) >= 0);
    assert(now_ms() - start >= 178);
    ext_idle_notification_v1_destroy(late);
    ext_idle_notification_v1_destroy(early);
    ext_idle_notification_v1_destroy(mid);
    ext_idle_notifier_v1_destroy(notifier);
    wl_seat_destroy(seat);
    wl_shm_destroy(shm);
    wl_compositor_destroy(compositor);
    wl_registry_destroy(r);
    assert(wl_display_roundtrip(d) >= 0);
    wl_display_disconnect(d);
    puts("Wayland idle deadlines and retired notification passed");
}
