#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <signal.h>
#include <stddef.h>
#include <sys/timerfd.h>
_Static_assert(sizeof(struct sigaction) == 152 && offsetof(struct sigaction, sa_mask) == 8
               && offsetof(struct sigaction, sa_flags) == 136, "Linux LP64 sigaction layout");
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

_Static_assert(sizeof(struct tm) == 56 && offsetof(struct tm, tm_gmtoff) == 40
               && offsetof(struct tm, tm_zone) == 48, "Linux LP64 struct tm layout");

void timing_trial(int32_t);
int __real_epoll_wait(int, struct epoll_event *, int, int);
int __real_eventfd(unsigned, int);
int __real_close(int);
static int mode, calls, opened, closed;
static long now;
int __real_sigaction(int, const struct sigaction *, struct sigaction *);
static void prior(int sig) { assert(sig == SIGINT); }
int __wrap_sigaction(int sig, const struct sigaction *action, struct sigaction *old) {
    if (mode == 9 && sig == SIGTERM && old) {
        ++calls;
        errno = EPERM;
        return -1;
    }
    return __real_sigaction(sig, action, old);
}
int __wrap_timerfd_create(int clock, int flags) {
    assert(clock == CLOCK_MONOTONIC && flags == (TFD_NONBLOCK | TFD_CLOEXEC));
    if (mode == 11) { errno = EMFILE; return -1; }
    assert(mode == 12);
    return opened = __real_eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
}
int __wrap_timerfd_settime(int fd, int flags, const struct itimerspec *spec, struct itimerspec *prior) {
    assert(mode == 12 && fd == opened && flags == TFD_TIMER_ABSTIME && !prior);
    assert(!spec->it_interval.tv_sec && !spec->it_interval.tv_nsec);
    assert(spec->it_value.tv_sec == 3 && spec->it_value.tv_nsec == 37);
    ++calls;
    errno = EINVAL;
    return -1;
}

int __wrap_clock_gettime(clockid_t id, struct timespec *ts) {
    if (mode == 1) { errno = EIO; return -1; }
    *ts = (struct timespec){ .tv_sec = mode == 3 ? INT64_MAX : 0,
                            .tv_nsec = mode == 2 ? 1000000000L : now };
    return 0;
}
int __wrap_nanosleep(const struct timespec *req, struct timespec *rem) {
    if (mode == 5) { errno = EINVAL; return -1; }
    assert(mode == 4 && req->tv_sec == 0);
    if (++calls == 1) {
        assert(req->tv_nsec == 8000001);
        *rem = (struct timespec){ .tv_nsec = 21 };
        errno = EINTR;
        return -1;
    }
    assert(calls == 2 && req->tv_nsec == 21);
    return 0;
}
static int wait_step(int ms) {
    switch (++calls) {
    case 1: assert(ms == 6); now = 3100000; errno = EINTR; return -1;
    case 2: assert(ms == 2); now = 5000000; return 0;
    case 3: assert(ms == 1); now = 5100000; return 0;
    default: assert(0);
    }
}
int __wrap_poll(struct pollfd *fds, nfds_t n, int ms) {
    assert(mode == 6 && n == 1);
    return wait_step(ms);
}
int __wrap_epoll_wait(int ep, struct epoll_event *dst, int n, int ms) {
    if (!ms) return __real_epoll_wait(ep, dst, n, ms);
    assert(mode == 7);
    return wait_step(ms);
}
int __wrap_eventfd(unsigned value, int flags) {
    if (mode == 8 && opened >= 0) { errno = EMFILE; return -1; }
    int fd = __real_eventfd(value, flags);
    if (mode >= 8) opened = fd;
    return fd;
}
int __wrap_close(int fd) {
    if (mode >= 8 && fd == opened) ++closed;
    return __real_close(fd);
}
int main(void) {
    struct sigaction initial = {.sa_handler = prior, .sa_flags = SA_RESTART | SA_NODEFER};
    sigemptyset(&initial.sa_mask);
    sigaddset(&initial.sa_mask, SIGUSR1);
    assert(!__real_sigaction(SIGINT, &initial, NULL));
    for (mode = 1; mode <= 12; ++mode) {
        calls = now = 0;
        opened = -1; closed = 0;
        timing_trial(mode);
        if (mode == 4) assert(calls == 2);
        if (mode == 6 || mode == 7) assert(calls == 3);
        if (mode == 8 || mode == 9 || mode == 10 || mode == 12)
            assert(opened >= 0 && closed == 1);
        if (mode == 9 || mode == 12) assert(calls == 1);
        if (mode == 9 || mode == 10) {
            struct sigaction actual;
            assert(!__real_sigaction(SIGINT, NULL, &actual));
            assert(actual.sa_handler == prior);
            assert((actual.sa_flags & initial.sa_flags) == initial.sa_flags);
            assert(sigismember(&actual.sa_mask, SIGUSR1));
        }
    }
    puts("PASS clocks, deadline retries and event rollback");
}
