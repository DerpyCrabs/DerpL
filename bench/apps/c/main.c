#define _GNU_SOURCE

#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include <event2/buffer.h>
#include <event2/event.h>
#include <event2/http.h>
#include <glib.h>
#include <yyjson.h>

typedef struct {
    uint64_t count;
    uint64_t errors;
    uint64_t bytes;
    uint64_t max_ms;
} TenantStats;

typedef struct {
    char *tenant;
    char *path;
    uint64_t ms;
    uint64_t bytes;
} Session;

static char *dup_bytes(const char *s, size_t len) {
    char *copy = malloc(len + 1);
    if (!copy) {
        return nullptr;
    }
    memcpy(copy, s, len);
    copy[len] = '\0';
    return copy;
}

static void session_free(gpointer p) {
    Session *s = p;
    if (!s) {
        return;
    }
    free(s->tenant);
    free(s->path);
    free(s);
}

static int cmp_str_ptr(const void *a, const void *b) {
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

typedef struct {
    char **items;
    size_t len;
    size_t cap;
} StrList;

static void str_list_free(StrList *list) {
    if (!list) {
        return;
    }
    for (size_t i = 0; i < list->len; i++) {
        free(list->items[i]);
    }
    free(list->items);
    list->items = nullptr;
    list->len = 0;
    list->cap = 0;
}

static bool list_dir_sorted(const char *dir_path, StrList *out) {
    *out = (StrList){nullptr, 0, 0};
    DIR *dir = opendir(dir_path);
    if (!dir) {
        return false;
    }

    errno = 0;
    struct dirent *ent;
    while ((ent = readdir(dir)) != nullptr) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        if (out->len == out->cap) {
            size_t new_cap = out->cap == 0 ? 64 : out->cap * 2;
            char **new_items = realloc(out->items, new_cap * sizeof(char *));
            if (!new_items) {
                closedir(dir);
                str_list_free(out);
                return false;
            }
            out->items = new_items;
            out->cap = new_cap;
        }
        char *copy = strdup(name);
        if (!copy) {
            closedir(dir);
            str_list_free(out);
            return false;
        }
        out->items[out->len++] = copy;
        errno = 0;
    }

    int saved_errno = errno;
    closedir(dir);
    if (saved_errno != 0) {
        str_list_free(out);
        return false;
    }

    if (out->len > 1) {
        qsort(out->items, out->len, sizeof(char *), cmp_str_ptr);
    }
    return true;
}

static bool build_path(char **buf, size_t *cap, const char *dir, size_t dir_len, const char *name) {
    size_t name_len = strlen(name);
    bool need_slash = dir_len > 0 && dir[dir_len - 1] != '/';
    size_t total = dir_len + (need_slash ? 1 : 0) + name_len + 1;
    if (total > *cap) {
        size_t new_cap = total < 256 ? 256 : total * 2;
        char *new_buf = realloc(*buf, new_cap);
        if (!new_buf) {
            return false;
        }
        *buf = new_buf;
        *cap = new_cap;
    }
    memcpy(*buf, dir, dir_len);
    size_t pos = dir_len;
    if (need_slash) {
        (*buf)[pos++] = '/';
    }
    memcpy(*buf + pos, name, name_len + 1);
    return true;
}

static bool aggregate_report_array(yyjson_val *root, GHashTable *map, bool own_keys) {
    if (!root || !yyjson_is_arr(root)) {
        return false;
    }

    size_t idx, max;
    yyjson_val *obj;
    yyjson_arr_foreach(root, idx, max, obj) {
        if (!yyjson_is_obj(obj)) {
            return false;
        }
        yyjson_obj_iter iter = yyjson_obj_iter_with(obj);
        yyjson_val *v_tenant = yyjson_obj_iter_getn(&iter, "tenant", 6);
        yyjson_val *v_status = yyjson_obj_iter_getn(&iter, "status", 6);
        yyjson_val *v_bytes = yyjson_obj_iter_getn(&iter, "bytes", 5);
        yyjson_val *v_ms = yyjson_obj_iter_getn(&iter, "ms", 2);

        if (!yyjson_is_str(v_tenant) || !yyjson_is_uint(v_status) ||
            !yyjson_is_uint(v_bytes) || !yyjson_is_uint(v_ms)) {
            return false;
        }

        const char *tenant = yyjson_get_str(v_tenant);
        uint64_t status = yyjson_get_uint(v_status);
        uint64_t bytes = yyjson_get_uint(v_bytes);
        uint64_t ms = yyjson_get_uint(v_ms);

        TenantStats *stats = g_hash_table_lookup(map, tenant);
        if (stats) {
            stats->count += 1;
            if (status >= 500) {
                stats->errors += 1;
            }
            stats->bytes += bytes;
            if (ms > stats->max_ms) {
                stats->max_ms = ms;
            }
        } else {
            char *key = own_keys ? dup_bytes(tenant, yyjson_get_len(v_tenant)) : (char *)tenant;
            TenantStats *ns = malloc(sizeof(TenantStats));
            if (!key || !ns) {
                if (own_keys) {
                    free(key);
                }
                free(ns);
                return false;
            }
            ns->count = 1;
            ns->errors = status >= 500 ? 1 : 0;
            ns->bytes = bytes;
            ns->max_ms = ms;
            g_hash_table_insert(map, key, ns);
        }
    }

    return true;
}

static bool process_sessions_array(yyjson_val *root, GHashTable *map) {
    if (!root || !yyjson_is_arr(root)) {
        return false;
    }

    size_t idx, max;
    yyjson_val *obj;
    yyjson_arr_foreach(root, idx, max, obj) {
        if (!yyjson_is_obj(obj)) {
            return false;
        }
        yyjson_obj_iter iter = yyjson_obj_iter_with(obj);
        yyjson_val *v_tenant = yyjson_obj_iter_getn(&iter, "tenant", 6);
        yyjson_val *v_user = yyjson_obj_iter_getn(&iter, "user", 4);
        yyjson_val *v_status = yyjson_obj_iter_getn(&iter, "status", 6);
        yyjson_val *v_bytes = yyjson_obj_iter_getn(&iter, "bytes", 5);
        yyjson_val *v_ms = yyjson_obj_iter_getn(&iter, "ms", 2);
        yyjson_val *v_path = yyjson_obj_iter_getn(&iter, "path", 4);

        if (!yyjson_is_str(v_tenant) || !yyjson_is_str(v_user) ||
            !yyjson_is_uint(v_status) || !yyjson_is_uint(v_bytes) ||
            !yyjson_is_uint(v_ms) || !yyjson_is_str(v_path)) {
            return false;
        }

        const char *user = yyjson_get_str(v_user);
        uint64_t status = yyjson_get_uint(v_status);

        if (status == 403) {
            g_hash_table_remove(map, user);
            continue;
        }

        const char *tenant = yyjson_get_str(v_tenant);
        size_t tenant_len = yyjson_get_len(v_tenant);
        const char *path = yyjson_get_str(v_path);
        size_t path_len = yyjson_get_len(v_path);
        uint64_t bytes = yyjson_get_uint(v_bytes);
        uint64_t ms = yyjson_get_uint(v_ms);

        char *tenant_copy = dup_bytes(tenant, tenant_len);
        char *path_copy = dup_bytes(path, path_len);
        if (!tenant_copy || !path_copy) {
            free(tenant_copy);
            free(path_copy);
            return false;
        }

        Session *existing = g_hash_table_lookup(map, user);
        if (existing) {
            free(existing->tenant);
            free(existing->path);
            existing->tenant = tenant_copy;
            existing->path = path_copy;
            existing->ms = ms;
            existing->bytes = bytes;
        } else {
            char *user_copy = dup_bytes(user, yyjson_get_len(v_user));
            Session *s = malloc(sizeof(Session));
            if (!user_copy || !s) {
                free(tenant_copy);
                free(path_copy);
                free(user_copy);
                free(s);
                return false;
            }
            s->tenant = tenant_copy;
            s->path = path_copy;
            s->ms = ms;
            s->bytes = bytes;
            g_hash_table_insert(map, user_copy, s);
        }
    }

    return true;
}

static int run_report(const char *dir_path, const char *out_path) {
    StrList files;
    if (!list_dir_sorted(dir_path, &files)) {
        return 1;
    }

    GHashTable *map = g_hash_table_new_full(g_str_hash, g_str_equal, free, free);
    char *path_buf = nullptr;
    size_t path_cap = 0;
    size_t dir_len = strlen(dir_path);

    for (size_t i = 0; i < files.len; i++) {
        if (!build_path(&path_buf, &path_cap, dir_path, dir_len, files.items[i])) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
        yyjson_read_err err;
        yyjson_doc *doc = yyjson_read_file(path_buf, 0, nullptr, &err);
        if (!doc) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
        bool ok = aggregate_report_array(yyjson_doc_get_root(doc), map, true);
        yyjson_doc_free(doc);
        if (!ok) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
    }

    free(path_buf);
    str_list_free(&files);

    FILE *fp = fopen(out_path, "wb");
    if (!fp) {
        g_hash_table_destroy(map);
        return 1;
    }
    char io_buf[65536];
    setvbuf(fp, io_buf, _IOFBF, sizeof(io_buf));

    GHashTableIter iter;
    gpointer k, v;
    g_hash_table_iter_init(&iter, map);
    while (g_hash_table_iter_next(&iter, &k, &v)) {
        const char *tenant = k;
        const TenantStats *s = v;
        if (fprintf(fp, "%s\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\n",
                    tenant, s->count, s->errors, s->bytes, s->max_ms) < 0) {
            fclose(fp);
            g_hash_table_destroy(map);
            return 1;
        }
    }

    bool write_ok = !ferror(fp);
    if (fclose(fp) != 0) {
        write_ok = false;
    }
    g_hash_table_destroy(map);
    return write_ok ? 0 : 1;
}

static int run_sessions(const char *dir_path, const char *out_path) {
    StrList files;
    if (!list_dir_sorted(dir_path, &files)) {
        return 1;
    }

    GHashTable *map = g_hash_table_new_full(g_str_hash, g_str_equal, free, session_free);
    char *path_buf = nullptr;
    size_t path_cap = 0;
    size_t dir_len = strlen(dir_path);

    for (size_t i = 0; i < files.len; i++) {
        if (!build_path(&path_buf, &path_cap, dir_path, dir_len, files.items[i])) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
        yyjson_read_err err;
        yyjson_doc *doc = yyjson_read_file(path_buf, 0, nullptr, &err);
        if (!doc) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
        bool ok = process_sessions_array(yyjson_doc_get_root(doc), map);
        yyjson_doc_free(doc);
        if (!ok) {
            free(path_buf);
            g_hash_table_destroy(map);
            str_list_free(&files);
            return 1;
        }
    }

    free(path_buf);
    str_list_free(&files);

    FILE *fp = fopen(out_path, "wb");
    if (!fp) {
        g_hash_table_destroy(map);
        return 1;
    }
    char io_buf[65536];
    setvbuf(fp, io_buf, _IOFBF, sizeof(io_buf));

    GHashTableIter iter;
    gpointer k, v;
    g_hash_table_iter_init(&iter, map);
    while (g_hash_table_iter_next(&iter, &k, &v)) {
        const char *user = k;
        const Session *s = v;
        if (fprintf(fp, "%s\t%s\t%s\t%" PRIu64 "\t%" PRIu64 "\n",
                    user, s->tenant, s->path, s->ms, s->bytes) < 0) {
            fclose(fp);
            g_hash_table_destroy(map);
            return 1;
        }
    }

    bool write_ok = !ferror(fp);
    if (fclose(fp) != 0) {
        write_ok = false;
    }
    g_hash_table_destroy(map);
    return write_ok ? 0 : 1;
}

// Keep JSON decoding, aggregation and TSV formatting identical across HTTP transports.
int report_response(const unsigned char *data, size_t len, struct evbuffer **result) {
    yyjson_doc *doc = yyjson_read((const char *)data, len, 0);
    if (!doc) {
        return HTTP_BADREQUEST;
    }

    GHashTable *map = g_hash_table_new_full(g_str_hash, g_str_equal, nullptr, free);
    bool ok = aggregate_report_array(yyjson_doc_get_root(doc), map, false);
    if (!ok) {
        g_hash_table_destroy(map);
        yyjson_doc_free(doc);
        return HTTP_BADREQUEST;
    }

    struct evbuffer *out = evbuffer_new();
    if (!out) {
        g_hash_table_destroy(map);
        yyjson_doc_free(doc);
        return HTTP_INTERNAL;
    }

    GHashTableIter iter;
    gpointer k, v;
    g_hash_table_iter_init(&iter, map);
    while (g_hash_table_iter_next(&iter, &k, &v)) {
        const char *tenant = k;
        const TenantStats *s = v;
        evbuffer_add_printf(out, "%s\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\n",
                            tenant, s->count, s->errors, s->bytes, s->max_ms);
    }

    g_hash_table_destroy(map);
    yyjson_doc_free(doc);
    *result = out;
    return HTTP_OK;
}

#ifdef USE_PICO
int serve_pico(int listener);
#else
static void send_empty_status(struct evhttp_request *req, int code, const char *reason) {
    struct evbuffer *empty = evbuffer_new();
    evhttp_send_reply(req, code, reason, empty);
    if (empty) {
        evbuffer_free(empty);
    }
}

static void handle_not_found(struct evhttp_request *req, void *arg) {
    (void)arg;
    send_empty_status(req, HTTP_NOTFOUND, "Not Found");
}

static void handle_report(struct evhttp_request *req, void *arg) {
    (void)arg;
    if (evhttp_request_get_command(req) != EVHTTP_REQ_POST) {
        send_empty_status(req, HTTP_BADMETHOD, "Method Not Allowed");
        return;
    }

    struct evbuffer *in = evhttp_request_get_input_buffer(req);
    size_t len = evbuffer_get_length(in);
    if (len == 0) {
        send_empty_status(req, HTTP_BADREQUEST, "Bad Request");
        return;
    }

    const unsigned char *data = evbuffer_pullup(in, -1);
    if (!data) {
        send_empty_status(req, HTTP_BADREQUEST, "Bad Request");
        return;
    }

    struct evbuffer *out = nullptr;
    int status = report_response(data, len, &out);
    if (status != HTTP_OK) {
        send_empty_status(req, status, status == HTTP_BADREQUEST ? "Bad Request" : "Internal Server Error");
        return;
    }
    evhttp_add_header(evhttp_request_get_output_headers(req),
                      "Content-Type", "text/tab-separated-values");
    evhttp_send_reply(req, HTTP_OK, "OK", out);

    evbuffer_free(out);
}
#endif

static int create_listen_socket(uint16_t port) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }

    int opt = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt)) < 0 ||
        setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &opt, sizeof(opt)) < 0 ||
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &opt, sizeof(opt)) < 0) {
        close(fd);
        return -1;
    }

    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 ||
        listen(fd, 1024) < 0) {
        close(fd);
        return -1;
    }

    return fd;
}

#ifndef USE_PICO
typedef struct {
    int listen_fd;
} WorkerArg;

static void *worker_main(void *arg) {
    WorkerArg *w = arg;
    struct event_base *base = event_base_new();
    if (!base) {
        close(w->listen_fd);
        return nullptr;
    }
    struct evhttp *http = evhttp_new(base);
    if (!http) {
        event_base_free(base);
        close(w->listen_fd);
        return nullptr;
    }

    evhttp_set_max_body_size(http, 1024 * 1024);
    evhttp_set_timeout(http, 60);
    evhttp_set_cb(http, "/report", handle_report, nullptr);
    evhttp_set_gencb(http, handle_not_found, nullptr);

    if (!evhttp_accept_socket_with_handle(http, w->listen_fd)) {
        evhttp_free(http);
        event_base_free(base);
        close(w->listen_fd);
        return nullptr;
    }

    event_base_dispatch(base);

    evhttp_free(http);
    event_base_free(base);
    return nullptr;
}

#endif

static int run_serve(const char *port_str) {
    char *end = nullptr;
    errno = 0;
    long port_val = strtol(port_str, &end, 10);
    if (errno != 0 || end == port_str || *end != '\0' || port_val < 1 || port_val > 65535) {
        return 1;
    }
    uint16_t port = (uint16_t)port_val;

    signal(SIGPIPE, SIG_IGN);

#ifdef USE_PICO
    int listener = create_listen_socket(port);
    return listener < 0 ? 1 : serve_pico(listener);
#else
    int nthreads = 2;
    cpu_set_t set;
    CPU_ZERO(&set);
    if (sched_getaffinity(0, sizeof(set), &set) == 0) {
        int ncpu = CPU_COUNT(&set);
        if (ncpu >= 1 && ncpu < nthreads) {
            nthreads = ncpu;
        }
    }

    WorkerArg workers[2];
    for (int i = 0; i < nthreads; i++) {
        workers[i].listen_fd = create_listen_socket(port);
        if (workers[i].listen_fd < 0) {
            for (int j = 0; j < i; j++) {
                close(workers[j].listen_fd);
            }
            return 1;
        }
    }

    pthread_t threads[2];
    for (int i = 1; i < nthreads; i++) {
        if (pthread_create(&threads[i], nullptr, worker_main, &workers[i]) != 0) {
            for (int j = i; j < nthreads; j++) {
                close(workers[j].listen_fd);
            }
            return 1;
        }
    }

    worker_main(&workers[0]);

    for (int i = 1; i < nthreads; i++) {
        pthread_join(threads[i], nullptr);
    }
    return 0;
#endif
}

int main(int argc, char **argv) {
    if (argc == 4 && strcmp(argv[1], "report") == 0) {
        return run_report(argv[2], argv[3]);
    }
    if (argc == 4 && strcmp(argv[1], "sessions") == 0) {
        return run_sessions(argv[2], argv[3]);
    }
    if (argc == 3 && strcmp(argv[1], "serve") == 0) {
        return run_serve(argv[2]);
    }
    return 1;
}
