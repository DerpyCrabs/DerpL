#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int32_t save(int32_t);
int __real_fsync(int);
int __real_close(int);
ssize_t __real_write(int, const void *, size_t);
ssize_t __real_read(int, void *, size_t);

enum { NORMAL, WRITE, SYNC, CLOSE, READ, SHORT, BOTH, DIR_SYNC, DIR_CLOSE, RENAME };
static int failure, closes, reads, writes, syncs;

int __wrap_close(int fd) {
    ++closes;
    int rc = __real_close(fd);
    if (((failure == CLOSE || failure == BOTH) && closes == 1) || (failure == DIR_CLOSE && closes == 2)) {
        errno = EINTR;
        return -1;
    }
    return rc;
}

int __real_renameat(int, const char *, int, const char *);
int __wrap_renameat(int from, const char *src, int to, const char *dst) {
    assert(from == to && syncs == 1 && closes == 1);
    if (failure == RENAME) { errno = EACCES; return -1; }
    return __real_renameat(from, src, to, dst);
}

int __wrap_fsync(int fd) {
    ++syncs;
    if (failure == SYNC || (failure == DIR_SYNC && syncs == 2)) { errno = EIO; return -1; }
    return __real_fsync(fd);
}

ssize_t __wrap_write(int fd, const void *buf, size_t n) {
    if (failure == WRITE || failure == BOTH) { errno = ENOSPC; return -1; }
    if (failure == SHORT && ++writes == 1) { errno = EINTR; return -1; }
    return __real_write(fd, buf, failure == SHORT && n > 2 ? 2 : n);
}

ssize_t __wrap_read(int fd, void *buf, size_t n) {
    if (failure == READ) { errno = EIO; return -1; }
    if (failure == SHORT && ++reads == 1) { errno = EINTR; return -1; }
    return __real_read(fd, buf, failure == SHORT && n > 3 ? 3 : n);
}

static void put(const char *path, const char *text) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    assert(fd >= 0);
    assert(__real_write(fd, text, strlen(text)) == (ssize_t)strlen(text));
    assert(!__real_close(fd));
}

int main(void) {
    put("source", "new content");
    const int codes[] = {0, ENOSPC, EIO, EINTR, EIO, 0, ENOSPC, -EIO, -EINTR, EACCES};
    for (int kind = 0; kind < 3; ++kind) {
        for (int i = NORMAL; i <= RENAME; ++i) {
            if (((i == SYNC || i > BOTH) && kind != 0) || (i == READ && kind != 2)) continue;
            put("target", "old");
            syncs = closes = reads = writes = 0;
            failure = i;
            int rc = save(kind);
            failure = NORMAL;
            assert(rc == codes[i]);
            assert(closes == (kind == 1 ? 1 : 2));
            if (kind == 0 && rc <= 0) assert(syncs == 2);
            if (!rc || kind == 0) {
                char buf[32] = {0};
                int fd = open("target", O_RDONLY);
                assert(fd >= 0 && __real_read(fd, buf, sizeof(buf)) > 0);
                assert(!__real_close(fd));
                assert(!strcmp(buf, rc > 0 ? "old" : "new content"));
            }
            DIR *dir = opendir(".");
            assert(dir);
            for (struct dirent *e; (e = readdir(dir));)
                assert(strncmp(e->d_name, ".derp.tmp.", 10));
            closedir(dir);
        }
    }
    puts("file completion, interrupted transfers and atomic rollback passed");
}
