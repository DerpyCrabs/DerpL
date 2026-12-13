#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

void derp_trap(const uint8_t *message, size_t length) {
    fwrite(message, 1, length, stderr);
    fputc('\n', stderr);
    exit(101);
}
