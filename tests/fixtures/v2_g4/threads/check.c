#include <assert.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>

extern bool publish(uint32_t);
extern uint32_t observe(void);
static pthread_barrier_t start;
struct writer { uint32_t value, observed; bool won; };

static void *run(void *arg) {
    struct writer *writer = arg;
    pthread_barrier_wait(&start);
    writer->won = publish(writer->value);
    writer->observed = observe();
    return NULL;
}

int main(void) {
    enum { count = 8 };
    pthread_t threads[count];
    struct writer writers[count];
    assert(observe() == 0);
    assert(pthread_barrier_init(&start, NULL, count) == 0);
    for (unsigned i = 0; i < count; ++i) {
        writers[i].value = i + 1;
        assert(pthread_create(&threads[i], NULL, run, &writers[i]) == 0);
    }
    unsigned winners = 0;
    for (unsigned i = 0; i < count; ++i) {
        assert(pthread_join(threads[i], NULL) == 0);
        winners += writers[i].won;
        assert(writers[i].observed == observe());
        if (writers[i].won) assert(writers[i].value == observe());
    }
    assert(winners == 1);
    pthread_barrier_destroy(&start);
}
