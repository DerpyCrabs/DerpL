#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

typedef struct {
    alignas(16) uint64_t paddr;
    uint64_t flags;
} CPageDesc;

extern CPageDesc derp_make_desc(uint64_t paddr, bool writable);
extern uint64_t derp_check_desc(CPageDesc d);

int main(void) {
    assert(sizeof(CPageDesc) == 16);
    assert(_Alignof(CPageDesc) == 16);

    CPageDesc d1 = derp_make_desc(0x12345000ULL, true);
    assert(d1.paddr == 0x12345000ULL);
    assert(derp_check_desc(d1) == 0x12345001ULL);

    CPageDesc d2 = derp_make_desc(0xABCDE000ULL, false);
    assert(derp_check_desc(d2) == 0xABCDE000ULL);

    printf("PASS c_abi_bridge (freestanding object linked into C23 host)\n");
    return 0;
}
