// Private test seat only. Wait for the focused Rune text-input to enable IME,
// then compose and commit through the Wayland input-method-v2 protocol.
#include "input-method-unstable-v2.h"
#include "virtual-keyboard-unstable-v1.h"
#include "wlr-virtual-pointer-unstable-v1.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <xkbcommon/xkbcommon.h>

static struct wl_seat *seat;
static struct zwlr_virtual_pointer_manager_v1 *pointer;
static struct zwp_input_method_manager_v2 *manager;
static struct zwp_virtual_keyboard_manager_v1 *keyboard;
static void global(void *data, struct wl_registry *registry, uint32_t name, const char *type, uint32_t version) {
    if (!strcmp(type, "zwlr_virtual_pointer_manager_v1"))
        pointer = wl_registry_bind(registry, name, &zwlr_virtual_pointer_manager_v1_interface, 1);
    if (!strcmp(type, "wl_seat")) seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    if (!strcmp(type, "zwp_input_method_manager_v2"))
        manager = wl_registry_bind(registry, name, &zwp_input_method_manager_v2_interface, 1);
    if (!strcmp(type, "zwp_virtual_keyboard_manager_v1"))
        keyboard = wl_registry_bind(registry, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
}
static void removed(void *data, struct wl_registry *r, uint32_t id) {}
static const struct wl_registry_listener globals = {global, removed};
typedef struct zwp_input_method_v2 Method;
static int active;
static int expect_password, password_hint;
static uint32_t serial;
static void activate(void *data, Method *im) { active = 1; }
static void deactivate(void *data, Method *im) { active = 0; }
static void surrounding(void *data, Method *im, const char *text, uint32_t cursor, uint32_t anchor) {
    if (expect_password && *text) exit(4);
}
static void cause(void *data, Method *im, uint32_t why) {}
static void content(void *data, Method *im, uint32_t hint, uint32_t purpose) {
    // text-input-v3 hidden_text + sensitive_data, purpose password.
    password_hint = (hint & 0xc0) == 0xc0 && purpose == 8;
}
static void done(void *data, Method *im) { ++serial; }
static void unavailable(void *data, Method *im) { exit(3); }
static const struct zwp_input_method_v2_listener listener = {
    activate, deactivate, surrounding, cause, content, done, unavailable
};
int main(int argc, char **argv) {
    // Managed seats start a replacement IME whenever the previous one
    // exits. Stay attached through focus loss until that seat shuts down.
    int managed = getenv("WAYLAND_SOCKET") != NULL;
    struct wl_display *d = wl_display_connect(NULL);
    assert(d);
    struct wl_registry *r = wl_display_get_registry(d);
    wl_registry_add_listener(r, &globals, NULL);
    assert(wl_display_roundtrip(d) >= 0);
    assert(seat && manager && keyboard);
    struct zwp_virtual_keyboard_v1 *vk = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(keyboard, seat);
    struct xkb_context *ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    struct xkb_keymap *km = xkb_keymap_new_from_names(ctx, NULL, XKB_KEYMAP_COMPILE_NO_FLAGS);
    char *keys = xkb_keymap_get_as_string(km, XKB_KEYMAP_FORMAT_TEXT_V1);
    FILE *f = tmpfile();
    size_t n = strlen(keys) + 1;
    assert(f && fwrite(keys, 1, n, f) == n && !fflush(f));
    zwp_virtual_keyboard_v1_keymap(vk, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fileno(f), n);
    free(keys);
    fclose(f);
    xkb_keymap_unref(km);
    xkb_context_unref(ctx);
    if (argc == 2 && !strcmp(argv[1], "--controls")) {
        assert(pointer);
        struct zwlr_virtual_pointer_v1 *mouse = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(pointer, seat);
        assert(wl_display_roundtrip(d) >= 0);
        puts("ready");
        fflush(stdout);
        int x, y, button;
        uint32_t time = 0;
        while (scanf("%d %d %d", &x, &y, &button) == 3) {
            if (x == -3) {
                // Keep modifiers active across pointer frames until reset.
                zwp_virtual_keyboard_v1_modifiers(vk, button, 0, 0, 0);
            } else if (x < 0) {
                zwp_virtual_keyboard_v1_modifiers(vk, button, 0, 0, 0);
                zwp_virtual_keyboard_v1_key(vk, time++, y, WL_KEYBOARD_KEY_STATE_PRESSED);
                if (x != -2) zwp_virtual_keyboard_v1_key(vk, time++, y, WL_KEYBOARD_KEY_STATE_RELEASED);
                zwp_virtual_keyboard_v1_modifiers(vk, 0, 0, 0, 0);
            } else {
                zwlr_virtual_pointer_v1_motion_absolute(mouse, time++, x, y, 800, 450);
                if (button == -4 || button == -5) {
                    int steps = button == -4 ? -1 : 1;
                    zwlr_virtual_pointer_v1_axis_source(mouse, WL_POINTER_AXIS_SOURCE_WHEEL);
                    zwlr_virtual_pointer_v1_axis_discrete(mouse, time++, WL_POINTER_AXIS_VERTICAL_SCROLL,
                                                         wl_fixed_from_int(15 * steps), steps);
                }
                if (button == -2 || button == -3)
                    zwlr_virtual_pointer_v1_axis(mouse, time++, WL_POINTER_AXIS_VERTICAL_SCROLL,
                                                  wl_fixed_from_int(button == -2 ? 600 : -600));
                if (button >= 0) zwlr_virtual_pointer_v1_button(mouse, time++, 272 + button / 2, button % 2);
                zwlr_virtual_pointer_v1_frame(mouse);
            }
            assert(wl_display_roundtrip(d) >= 0);
        }
        zwlr_virtual_pointer_v1_destroy(mouse);
        zwp_virtual_keyboard_v1_destroy(vk);
        wl_display_disconnect(d);
        return 0;
    }
    expect_password = argc == 2 && !strcmp(argv[1], "--expect-password");
    Method *im = zwp_input_method_manager_v2_get_input_method(manager, seat);
    zwp_input_method_v2_add_listener(im, &listener, NULL);
    assert(wl_display_roundtrip(d) >= 0);
    puts("ready");
    fflush(stdout);
    while (!active || !serial) assert(wl_display_dispatch(d) >= 0);
    if (expect_password && !password_hint) return 5;
    zwp_input_method_v2_set_preedit_string(im, "ねこ", 6, 6);
    zwp_input_method_v2_commit(im, serial);
    assert(wl_display_roundtrip(d) >= 0);
    zwp_input_method_v2_commit_string(im, "猫");
    zwp_input_method_v2_commit(im, serial);
    assert(wl_display_roundtrip(d) >= 0);
    puts("committed");
    fflush(stdout);
    while ((managed || active) && wl_display_dispatch(d) >= 0) {}
    wl_display_disconnect(d);
    return 0;
}
