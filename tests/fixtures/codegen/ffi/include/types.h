#pragma once
#include <stddef.h>
#include <stdint.h>
#define BASE_FLAG (1u << 3)
#define BOTH_FLAGS (BASE_FLAG | (1u << 6))
typedef enum { MODE_A = 2, MODE_B = MODE_A + 4 } mode_t_g4;
typedef uint32_t word;
typedef word packet_word;
typedef int (*on_packet)(uint32_t);
typedef struct device device;
typedef struct packet {
    struct { uint16_t flags; uint8_t tag; } meta;
    union { packet_word number; unsigned char bytes[4]; } payload;
    mode_t_g4 mode;
    on_packet callback;
} packet;
