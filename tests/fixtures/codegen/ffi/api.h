#pragma once
#include <types.h>
unsigned byte_sum(const unsigned char *data, size_t length)
    __attribute__((annotate("derp_borrowed_bytes")));
device *get_device(void);
int packet_contract(size_t bytes, size_t callback_offset, packet_word flags);
int invoke_callback(on_packet callback, packet_word value);
void clear_bytes(unsigned char *data, size_t length);
int device_id(device *handle);
