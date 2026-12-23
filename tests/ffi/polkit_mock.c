// The fixture links GLib and this in-process double only. No system bus,
// login session or authentication helper participates in these exchanges.
#include <glib-object.h>
#include <unistd.h>

typedef struct {
    GObject parent;
    gboolean waiting;
} Agent;
typedef GObjectClass AgentClass;
G_DEFINE_TYPE(Agent, agent, G_TYPE_OBJECT)
static guint request, completed;

static void agent_init(Agent *agent) { agent->waiting = FALSE; }
static void agent_class_init(AgentClass *klass) {
    request = g_signal_new("request", G_TYPE_FROM_CLASS(klass), G_SIGNAL_RUN_LAST, 0,
                           NULL, NULL, NULL, G_TYPE_NONE, 2, G_TYPE_STRING, G_TYPE_BOOLEAN);
    completed = g_signal_new("completed", G_TYPE_FROM_CLASS(klass), G_SIGNAL_RUN_LAST, 0,
                             NULL, NULL, NULL, G_TYPE_NONE, 1, G_TYPE_BOOLEAN);
}

GObject *polkit_unix_session_new_for_process_sync(gint pid, gpointer cancel, GError **error) {
    g_assert(!cancel && !error);
    if (pid <= 0) {
        return NULL;
    }
    g_assert(pid == getpid());
    return g_object_new(G_TYPE_OBJECT, NULL);
}

const gchar *polkit_unix_session_get_session_id(GObject *session) {
    g_assert(G_IS_OBJECT(session));
    return "fixture-seat";
}

GObject *polkit_unix_user_new(gint uid) {
    if (uid < 0) {
        return NULL;
    }
    g_assert_cmpint(uid, ==, 12345);
    return g_object_new(G_TYPE_OBJECT, NULL);
}

const gchar *polkit_unix_user_get_name(GObject *identity) {
    g_assert(G_IS_OBJECT(identity));
    return "fixture-user";
}

Agent *polkit_agent_session_new(GObject *identity, const gchar *cookie) {
    g_assert(G_IS_OBJECT(identity));
    if (!cookie || g_strcmp0(cookie, "fixture") != 0) {
        return NULL;
    }
    return g_object_new(agent_get_type(), NULL);
}

void polkit_agent_session_initiate(Agent *agent) {
    g_assert(!agent->waiting);
    agent->waiting = TRUE;
    g_signal_emit(agent, request, 0, "Test question", FALSE);
}

void polkit_agent_session_response(Agent *agent, const gchar *response) {
    g_assert(agent->waiting);
    agent->waiting = FALSE;
    g_signal_emit(agent, completed, 0, g_strcmp0(response, "test reply") == 0);
}

void polkit_agent_session_cancel(Agent *agent) {
    g_assert(agent->waiting);
    agent->waiting = FALSE;
    g_signal_emit(agent, completed, 0, FALSE);
}
