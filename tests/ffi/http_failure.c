#include <assert.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

int32_t send_test(int32_t, int32_t);
int32_t collect_test(void);
static int mode, calls, bytes, fault, allocations;

ssize_t __wrap_sendmsg(int fd, const struct msghdr *msg, int flags) {
    assert(fd >= 0 && flags == (MSG_DONTWAIT | MSG_NOSIGNAL));
    assert(msg->msg_iovlen && msg->msg_iovlen <= 16);
    ++calls;
    if (calls == 1) { errno = EINTR; return -1; }
    if (calls > 2) {
        if (mode == 4) return 0;
        if (mode == 5) return 999;
        if (mode == 6) { errno = EPIPE; return -1; }
        if (mode == 1 || mode == 2 || calls == 3) { errno = EAGAIN; return -1; }
    }
    int written = 0;
    for (size_t i = 0; i < msg->msg_iovlen && written < 3; ++i) {
        const struct iovec *v = msg->msg_iov + i;
        assert(v->iov_len > 0);
        for (size_t j = 0; j < v->iov_len && written < 3; ++j) {
            assert(((const char *)v->iov_base)[j] == 'a' + bytes);
            ++bytes;
            ++written;
        }
    }
    return written;
}

void *__real_realloc(void *, size_t);
void *__wrap_realloc(void *ptr, size_t n) {
    if (++allocations == fault) { errno = ENOMEM; return NULL; }
    return __real_realloc(ptr, n);
}

int main(void) {
    for (mode = 0; mode <= 6; ++mode) {
        int fds[2];
        assert(socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);
        bytes = calls = 0;
        assert(send_test(fds[0], mode) == mode);
        assert(bytes == (mode == 0 ? 26 : mode == 3 ? 0 : 3));
        assert(close(fds[1]) == 0);
    }
    allocations = 0;
    assert(collect_test() == 0);
    const int sites = allocations;
    assert(sites >= 2);
    for (fault = 1; fault <= sites; ++fault) {
        allocations = 0;
        assert(collect_test() == 1);
    }
    fault = 0;
    assert(collect_test() == 0);
}
