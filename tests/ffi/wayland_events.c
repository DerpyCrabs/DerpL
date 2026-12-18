// Receive the SDK's argument vectors using libwayland's own ABI. The opcode
// and signature are supplied by the test, not read from the implementation.
#include <wayland-server-core.h>
#include <assert.h>
#include <string.h>

static struct {
    uint32_t opcode;
    const char *signature;
    unsigned calls;
} capture;
static unsigned char objects[8];

void *event_object(unsigned i) {
    assert(i < sizeof objects);
    return &objects[i];
}

void *expect_event(uint32_t opcode, const char *signature) {
    assert(!capture.signature);
    capture.opcode = opcode;
    capture.signature = signature;
    return &capture;
}

void wl_resource_post_event_array(struct wl_resource *res, uint32_t opcode, union wl_argument *args) {
    assert((void *)res == &capture && opcode == capture.opcode && capture.signature);
    for (unsigned i = 0; capture.signature[i]; ++i) {
        const int n = (int)i + 1;
        switch (capture.signature[i]) {
        case 'u': assert(args[i].u == (unsigned)n); break;
        case 'i': assert(args[i].i == -n); break;
        case 'f': assert(args[i].f == -256 * n); break;
        case 'h': assert(args[i].h == 10 + n); break;
        case 'o': assert((void *)args[i].o == event_object(i)); break;
        case 's': assert(args[i].s[0] == 'A' + (int)i && args[i].s[1] == 0); break;
        case 'a': {
            const uint32_t expected[] = {7, 42};
            assert(args[i].a->size == sizeof expected);
            assert(!memcmp(args[i].a->data, expected, sizeof expected));
            break;
        }
        case 'b':
            assert(args[i].a->size == 3 && !memcmp(args[i].a->data, "xyz", 3));
            break;
        case 'z': assert(args[i].a->size == 0); break;
        default: assert(0);
        }
    }
    capture.calls++;
    capture.signature = NULL;
}

unsigned checked_events(void) {
    assert(!capture.signature);
    return capture.calls;
}
