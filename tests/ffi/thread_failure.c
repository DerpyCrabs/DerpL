#include <assert.h>
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

int32_t init_trial(uint32_t);
void *__real_realloc(void *, size_t);
int __real_pthread_mutex_init(pthread_mutex_t *, const pthread_mutexattr_t *);
int __real_pthread_cond_init(pthread_cond_t *, const pthread_condattr_t *);
int __real_pthread_create(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);

static unsigned fail, seen;
static int injected;
static int reject(int code) {
    if (++seen != fail) return 0;
    injected = code;
    return code;
}

void *__wrap_realloc(void *ptr, size_t size) {
    return reject(ENOMEM) ? NULL : __real_realloc(ptr, size);
}

int __wrap_pthread_mutex_init(pthread_mutex_t *p, const pthread_mutexattr_t *a) {
    assert(p);
    return reject(EPERM) ? EPERM : __real_pthread_mutex_init(p, a);
}

int __wrap_pthread_cond_init(pthread_cond_t *p, const pthread_condattr_t *a) {
    assert(p);
    return reject(EINVAL) ? EINVAL : __real_pthread_cond_init(p, a);
}

int __wrap_pthread_create(pthread_t *t, const pthread_attr_t *a, void *(*entry)(void *), void *value) {
    return reject(EAGAIN) ? EAGAIN : __real_pthread_create(t, a, entry, value);
}

int main(void) {
    // Includes both worker starts. Failure to create worker 2 must join worker 1.
    const unsigned counts[] = {2, 2, 3, 11, 11};
    for (unsigned kind = 0; kind < 5; ++kind) {
        for (fail = 0; fail <= counts[kind]; ++fail) {
            seen = 0;
            injected = 0;
            int rc = init_trial(kind);
            assert(rc == injected);
            assert(fail ? injected != 0 : seen == counts[kind]);
        }
    }
    puts("pthread startup, ownership and rollback passed");
}
