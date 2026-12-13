#include <stddef.h>

#define VERSION (101 * 100)
#define FEATURE 0x20002e
#define MESSAGE "derp" "\n"
#define TITLE MESSAGE
#define WORD_BYTES sizeof(void *)
#define HIGH_BIT (1ULL << 63)

enum Mode { MODE_NEG = -3, MODE_RUN = 7 };
typedef struct Handle Handle;
typedef union Word { unsigned int number; float fraction; unsigned char bytes[4]; } Word;
typedef struct Packet { unsigned char tag; Word payload; void *next; } Packet;
typedef int (*Callback)(int);
typedef int (*Variadic)(int, ...);
typedef int (*Incompatible)(long double);

Handle *get_handle(int enabled);
int handle_value(Handle *handle);
int apply_callback(Callback callback, int value);
void register_callbacks(Variadic first, Incompatible second);
const Packet *get_packet(void);
int check_constants(int version, int feature, enum Mode mode, const unsigned char *title);
int sum_bytes(const unsigned char *data, size_t count) __attribute__((annotate("derp_borrowed_bytes")));
typedef union Action { Callback callback; void *address; } Action;
const Action *get_action(void);
