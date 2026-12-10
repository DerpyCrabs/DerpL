#include "api.h"
struct device { int id; };
device *get_device(void) { static device instance = {3}; return &instance; }
unsigned byte_sum(const unsigned char *data, size_t length) {
    unsigned sum = 0;
    for (size_t i = 0; i < length; ++i) sum += data[i];
    return sum;
}
int packet_contract(size_t bytes, size_t offset, packet_word flags) {
    return sizeof(packet) == bytes && offsetof(packet, callback) == offset && flags == BOTH_FLAGS;
}
int invoke_callback(on_packet callback, packet_word value) { return callback(value); }
void clear_bytes(unsigned char *data, size_t length) {
    for (size_t i = 0; i < length; ++i) data[i] = 0;
}
int device_id(device *handle) { return handle->id; }
