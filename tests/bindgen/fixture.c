#include "fixture.h"
#include <string.h>

struct Handle { int value; };

Handle *get_handle(int enabled) {
    static Handle handle = { 42 };
    return enabled ? &handle : NULL;
}

int handle_value(Handle *handle) { return handle->value; }
int apply_callback(Callback callback, int value) { return callback(value); }
void register_callbacks(Variadic first, Incompatible second) { (void)first; (void)second; }

const Packet *get_packet(void) {
    static const Packet packet = { 9, { .number = 123456 }, NULL };
    return &packet;
}

int check_constants(int version, int feature, enum Mode mode, const unsigned char *title) {
    return version == VERSION && feature == FEATURE && mode == MODE_NEG &&
           !strcmp((const char *)title, TITLE);
}

int sum_bytes(const unsigned char *data, size_t count) {
    int total = 0;
    for (size_t i = 0; i < count; ++i) total += data[i];
    return total;
}

static int double_value(int value) { return value * 2; }
const Action *get_action(void) {
    static const Action action = { .callback = double_value };
    return &action;
}
