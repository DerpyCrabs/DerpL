// Loopback benchmark transport for HTTP/1.1 POSTs with Content-Length.
#define _GNU_SOURCE
#include <errno.h>
#include <event2/buffer.h>
#include <fcntl.h>
#include <picohttpparser.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

int report_response(const unsigned char *, size_t, struct evbuffer **);

enum { HEAD_MAX = 16384, BODY_MAX = 1048576 };
typedef struct {
    int fd;
    unsigned char *buf;
    size_t used, capacity, head, body;
    bool close_after;
    struct evbuffer *pending;
} Connection;

static bool eq(const char *s, size_t n, const char *literal) {
    return n == strlen(literal) && !strncasecmp(s, literal, n);
}

// A complete header is parsed once even if the body spans multiple reads.
static int parse(Connection *c, size_t previous) {
    struct phr_header headers[64];
    size_t count = 64, m, p;
    const char *method, *path;
    int minor;
    int n =
        phr_parse_request((char *)c->buf, c->used, &method, &m, &path, &p, &minor, headers, &count, previous);
    if (n == -2 && c->used < HEAD_MAX)
        return 0;
    if (n < 0 || n > HEAD_MAX || minor != 1 || m != 4 || memcmp(method, "POST", 4) || p != 7 ||
        memcmp(path, "/report", 7))
        return -1;
    bool found = false;
    size_t length = 0;
    for (size_t i = 0; i < count; ++i) {
        struct phr_header h = headers[i];
        if (!h.name || eq(h.name, h.name_len, "Transfer-Encoding") || eq(h.name, h.name_len, "Expect"))
            return -1;
        if (eq(h.name, h.name_len, "Content-Length")) {
            if (found || !h.value_len)
                return -1;
            found = true;
            for (size_t j = 0; j < h.value_len; ++j) {
                unsigned digit = h.value[j] - '0';
                if (digit > 9 || length * 10 + digit > BODY_MAX)
                    return -1;
                length = length * 10 + digit;
            }
        }
        if (eq(h.name, h.name_len, "Connection") && eq(h.value, h.value_len, "close"))
            c->close_after = true;
    }
    if (!found)
        return -1;
    c->head = n;
    c->body = length;
    return 1;
}

static bool watch(int ep, Connection *c, int op, unsigned mask) {
    struct epoll_event ev = {.events = mask, .data.ptr = c};
    return epoll_ctl(ep, op, c->fd, &ev) == 0;
}

static bool respond(Connection *c, int status, struct evbuffer *out) {
    size_t len = out ? evbuffer_get_length(out) : 0;
    unsigned char *data = len ? evbuffer_pullup(out, -1) : nullptr;
    if (len && !data)
        return false;
    char header[192];
    const char *reason = status == 200 ? "OK" : status == 400 ? "Bad Request" : "Internal Server Error";
    int h =
        snprintf(header, sizeof(header),
                 "HTTP/1.1 %d %s\r\nContent-Type: text/tab-separated-values\r\nContent-Length: %zu\r\n%s\r\n",
                 status, reason, len, c->close_after ? "Connection: close\r\n" : "");
    if (h <= 0 || (size_t)h >= sizeof(header))
        return false;
    struct iovec vec[] = {{header, h}, {data, len}};
    struct msghdr msg = {.msg_iov = vec, .msg_iovlen = 2};
    ssize_t sent;
    do {
        sent = sendmsg(c->fd, &msg, MSG_NOSIGNAL);
    } while (sent < 0 && errno == EINTR);
    if (sent < 0) {
        if (errno != EAGAIN)
            return false;
        sent = 0;
    }
    if ((size_t)sent == h + len)
        return true;
    // Copy only the unsent tail when a client applies backpressure.
    c->pending = evbuffer_new();
    if (!c->pending)
        return false;
    if (sent < h && evbuffer_add(c->pending, header + sent, h - sent))
        return false;
    size_t offset = sent > h ? sent - h : 0;
    return !len || evbuffer_add(c->pending, data + offset, len - offset) == 0;
}

static bool drive(int ep, Connection *c) {
    size_t previous = c->used;
    if (c->pending) {
        int n = evbuffer_write(c->pending, c->fd);
        if (n < 0)
            return errno == EAGAIN || errno == EINTR;
        if (evbuffer_get_length(c->pending))
            return true;
        evbuffer_free(c->pending);
        c->pending = nullptr;
        if (c->close_after || !watch(ep, c, EPOLL_CTL_MOD, EPOLLIN))
            return false;
        previous = 0;
    } else {
        ssize_t n = recv(c->fd, c->buf + c->used, c->capacity - c->used, 0);
        if (n <= 0)
            return n < 0 && (errno == EAGAIN || errno == EINTR);
        c->used += n;
    }
    while (c->used) {
        if (!c->head) {
            int state = parse(c, previous);
            if (!state)
                return true;
            if (state < 0) {
                c->close_after = true;
                return respond(c, 400, nullptr) && c->pending && watch(ep, c, EPOLL_CTL_MOD, EPOLLOUT);
            }
        }
        size_t total = c->head + c->body;
        if (total > c->capacity) {
            unsigned char *buf = realloc(c->buf, total);
            if (!buf)
                return false;
            c->buf = buf;
            c->capacity = total;
        }
        if (c->used < total)
            return true;
        struct evbuffer *out = nullptr;
        int status = report_response(c->buf + c->head, c->body, &out);
        bool ok = respond(c, status, out);
        if (out)
            evbuffer_free(out);
        if (!ok)
            return false;
        c->used -= total;
        if (c->used)
            memmove(c->buf, c->buf + total, c->used);
        previous = c->head = 0;
        if (c->pending)
            return watch(ep, c, EPOLL_CTL_MOD, EPOLLOUT);
        if (c->close_after)
            return false;
    }
    return true;
}

static void destroy(Connection *c) {
    close(c->fd);
    if (c->pending)
        evbuffer_free(c->pending);
    free(c->buf);
    free(c);
}

static void *worker(void *arg) {
    int ep = *(int *)arg;
    struct epoll_event events[64];
    for (;;) {
        int count = epoll_wait(ep, events, 64, -1);
        if (count < 0 && errno != EINTR)
            exit(1);
        for (int i = 0; i < count; ++i) {
            Connection *c = events[i].data.ptr;
            if (!drive(ep, c))
                destroy(c);
        }
    }
    return nullptr;
}

int serve_pico(int listener) {
    int ep[2];
    pthread_t threads[2];
    if (fcntl(listener, F_SETFL, 0) < 0)
        return 1;
    for (int i = 0; i < 2; ++i) {
        ep[i] = epoll_create1(EPOLL_CLOEXEC);
        if (ep[i] < 0 || pthread_create(&threads[i], nullptr, worker, &ep[i]))
            return 1;
    }
    unsigned next = 0;
    for (;;) {
        int fd = accept4(listener, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EINTR || errno == ECONNABORTED)
                continue;
            return 1;
        }
        Connection *c = calloc(1, sizeof(*c));
        if (!c) {
            close(fd);
            continue;
        }
        c->fd = fd;
        c->capacity = HEAD_MAX;
        c->buf = malloc(c->capacity);
        // Ownership passes to the selected worker as soon as ADD succeeds.
        if (!c->buf || !watch(ep[next++ % 2], c, EPOLL_CTL_ADD, EPOLLIN))
            destroy(c);
    }
}
