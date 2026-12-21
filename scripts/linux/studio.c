/* Memory Studio Linux wrapper. The helper protocol is private, not a CLI. */
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <glib/gstdio.h>
#include <signal.h>
#include <errno.h>

#include <sys/wait.h>
#include <unistd.h>
#include <string.h>

#define LINE_LIMIT 4096

typedef struct {
    GtkWidget *window, *view, *notify_toggle;
    GApplication *application;
    GPid child;
    gint input, output;
    guint output_watch, child_watch, timeout, pipe_timeout, load_timeout;
    GIOChannel *channel;
    GString *buffer;
    guint port, last_pending;
    gboolean ready, have_pending, stopping, failed;
    char *boot, *filter_dir;
    WebKitUserContentFilterStore *store;
} App;

static void fail(App *app, const char *message) {
    if (app->stopping || app->failed) return;
    app->failed = TRUE;
    GtkWidget *dialog = gtk_message_dialog_new(GTK_WINDOW(app->window), GTK_DIALOG_MODAL,
        GTK_MESSAGE_ERROR, GTK_BUTTONS_CLOSE, "%s", message);
    gtk_dialog_run(GTK_DIALOG(dialog));
    gtk_widget_destroy(dialog);
    gtk_main_quit();
}

/* Compare the complete authority, not a string prefix or a DNS resolution. */
static gboolean allowed(App *app, const char *uri) {
    if (!uri || !app->port) return FALSE;
    GError *error = NULL;
    GUri *u = g_uri_parse(uri, G_URI_FLAGS_NONE, &error);
    if (!u) { g_clear_error(&error); return FALSE; }
    gboolean ok = g_strcmp0(g_uri_get_scheme(u), "http") == 0 &&
        g_strcmp0(g_uri_get_host(u), "127.0.0.1") == 0 &&
        g_uri_get_port(u) == (gint)app->port && !g_uri_get_userinfo(u);
    g_uri_unref(u);
    return ok;
}

static gboolean policy(WebKitWebView *view, WebKitPolicyDecision *decision,
                        WebKitPolicyDecisionType type, gpointer data) {
    App *app = data;
    const char *uri = NULL;
    (void)view;
    if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        webkit_policy_decision_ignore(decision); return TRUE;
    }
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION) {
        WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(
            WEBKIT_NAVIGATION_POLICY_DECISION(decision));
        uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
    } else if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
        uri = webkit_uri_response_get_uri(webkit_response_policy_decision_get_response(
            WEBKIT_RESPONSE_POLICY_DECISION(decision)));
    } else return FALSE;
    if (!allowed(app, uri)) { webkit_policy_decision_ignore(decision); return TRUE; }
    return FALSE;
}

static gboolean report_load_failure(gpointer data) {
    App *app = data;
    app->load_timeout = 0;
    if (!app->pipe_timeout)
        fail(app, "Memory Studio could not load its local page.");
    return G_SOURCE_REMOVE;
}

static gboolean load_failed(WebKitWebView *view, WebKitLoadEvent event,
                            const gchar *uri, GError *error, gpointer data) {
    (void)view; (void)event; (void)uri;
    if (g_error_matches(error, WEBKIT_NETWORK_ERROR, WEBKIT_NETWORK_ERROR_CANCELLED) ||
        g_error_matches(error, WEBKIT_POLICY_ERROR, WEBKIT_POLICY_ERROR_FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE)) return TRUE;
    /* A server closing normally can race the child-watch notification. */
    App *app = data;
    if (!app->load_timeout)
        app->load_timeout = g_timeout_add_seconds(1, report_load_failure, app);
    return TRUE;
}

static void filter_saved(GObject *source, GAsyncResult *result, gpointer data) {
    App *app = data;
    GError *error = NULL;
    WebKitUserContentFilter *filter = webkit_user_content_filter_store_save_finish(
        WEBKIT_USER_CONTENT_FILTER_STORE(source), result, &error);
    if (!filter) {
        g_clear_error(&error);
        fail(app, "Could not enable the local-only resource policy.");
        return;
    }
    if (app->timeout) { g_source_remove(app->timeout); app->timeout = 0; }
    if (!app->stopping && !app->failed) {
        WebKitUserContentManager *manager = webkit_web_view_get_user_content_manager(WEBKIT_WEB_VIEW(app->view));
        webkit_user_content_manager_add_filter(manager, filter);
        webkit_web_view_load_uri(WEBKIT_WEB_VIEW(app->view), app->boot);
        g_clear_pointer(&app->boot, g_free);
    }
    webkit_user_content_filter_unref(filter);
}

static gboolean handshake(App *app, const char *line) {
    const char *prefix = "http://127.0.0.1:";
    if (!g_str_has_prefix(line, prefix)) return FALSE;
    const char *p = line + strlen(prefix), *start = p;
    guint port = 0;
    while (g_ascii_isdigit(*p)) {
        port = port * 10 + (*p++ - '0');
        if (port > 65535) return FALSE;
    }
    if (p == start || *start == '0' || !port || !g_str_has_prefix(p, "/open/")) return FALSE;
    p += 6;
    const char *token = p;
    while (g_ascii_isalnum(*p) || *p == '_' || *p == '-') p++;
    if (*p || p - token < 32 || p - token > 128) return FALSE;
    app->port = port;
    app->boot = g_strdup(line);
    /* Content blocker applies to subresources as well as navigations, including redirects.
       No network request is made until the compiled policy is installed. */
    char *json = g_strdup_printf("[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
        "{\"trigger\":{\"url-filter\":\"^http://127[.]0[.]0[.]1:%u/\"},"
        "\"action\":{\"type\":\"ignore-previous-rules\"}}]", port);
    GBytes *bytes = g_bytes_new_take(json, strlen(json));
    webkit_user_content_filter_store_save(app->store, "local-only", bytes, NULL, filter_saved, app);
    g_bytes_unref(bytes);
    app->ready = TRUE;
    return TRUE;
}

static gboolean line_received(App *app, const char *line) {
    if (!app->ready) return handshake(app, line);
    if (!g_str_has_prefix(line, "PENDING ")) return FALSE;
    const char *p = line + 8;
    if (!*p) return FALSE;
    guint count = 0;
    for (; *p; p++) {
        if (!g_ascii_isdigit(*p) || count > 1000000) return FALSE;
        count = count * 10 + (*p - '0');
        if (count > 10000000) return FALSE;
    }
    if (app->have_pending && count > app->last_pending &&
        gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(app->notify_toggle))) {
        GNotification *n = g_notification_new("Memory Studio");
        g_notification_set_body(n, "New proposals are waiting for review.");
        g_application_send_notification(app->application, "pending", n);
        g_object_unref(n);
    }
    app->last_pending = count;
    app->have_pending = TRUE;
    return TRUE;
}

static gboolean pipe_close_timeout(gpointer data) {
    App *app = data;
    app->pipe_timeout = 0;
    fail(app, "The local helper connection closed unexpectedly.");
    return G_SOURCE_REMOVE;
}

static gboolean read_output(GIOChannel *channel, GIOCondition condition, gpointer data) {
    App *app = data;
    char chunk[1024]; gsize n = 0; GError *error = NULL;
    GIOStatus status;
    do {
        status = g_io_channel_read_chars(channel, chunk, sizeof chunk, &n, &error);
        for (gsize i = 0; i < n; i++) {
            unsigned char c = (unsigned char)chunk[i];
            if (c == '\n') {
                if (!line_received(app, app->buffer->str)) {
                    g_clear_error(&error); fail(app, "The local helper sent an invalid message.");
                    app->output_watch = 0; return G_SOURCE_REMOVE;
                }
                g_string_truncate(app->buffer, 0);
            } else if (c < 0x20 || c > 0x7e || app->buffer->len >= LINE_LIMIT) {
                g_clear_error(&error); fail(app, "The local helper sent an invalid message.");
                app->output_watch = 0; return G_SOURCE_REMOVE;
            } else g_string_append_c(app->buffer, (char)c);
        }
    } while (status == G_IO_STATUS_NORMAL && n > 0);
    g_clear_error(&error);
    if (status == G_IO_STATUS_ERROR || (condition & (G_IO_ERR | G_IO_NVAL))) {
        app->output_watch = 0;
        fail(app, "The local helper connection closed unexpectedly.");
        return G_SOURCE_REMOVE;
    }
    if (status == G_IO_STATUS_EOF || (condition & G_IO_HUP)) {
        app->output_watch = 0;
        if (app->buffer->len) {
            fail(app, "The local helper sent an incomplete message.");
        } else if (app->child && !app->pipe_timeout) {
            /* EOF is not an exit status. Wait for the child watch, but not forever. */
            app->pipe_timeout = g_timeout_add_seconds(3, pipe_close_timeout, app);
        }
        return G_SOURCE_REMOVE;
    }
    return G_SOURCE_CONTINUE;
}

static void child_exited(GPid pid, gint status, gpointer data) {
    App *app = data;
    app->child_watch = 0; app->child = 0; g_spawn_close_pid(pid);
    /* Drain before inspecting ready: the child watch may run before the pipe watch. */
    if (app->output_watch) {
        g_source_remove(app->output_watch);
        app->output_watch = 0;
        read_output(app->channel, G_IO_IN | G_IO_HUP, app);
    }
    if (app->pipe_timeout) { g_source_remove(app->pipe_timeout); app->pipe_timeout = 0; }
    if (app->load_timeout) { g_source_remove(app->load_timeout); app->load_timeout = 0; }
    if (app->failed) return;
    if (app->ready && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        gtk_main_quit();
    } else {
        fail(app, "The local Memory Studio helper stopped unexpectedly.");
    }
}
static gboolean startup_timeout(gpointer data) {
    App *app = data; app->timeout = 0;
    fail(app, "The local Memory Studio helper did not start in time.");
    return G_SOURCE_REMOVE;
}
static void window_closed(GtkWidget *widget, gpointer data) {
    (void)widget; (void)data; gtk_main_quit();
}
static void web_process_terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) {
    (void)view; (void)reason; fail(data, "The Memory Studio web process stopped unexpectedly.");
}

static void cleanup(App *app) {
    app->stopping = TRUE;
    if (app->timeout) g_source_remove(app->timeout);
    if (app->pipe_timeout) g_source_remove(app->pipe_timeout);
    if (app->load_timeout) g_source_remove(app->load_timeout);
    if (app->output_watch) g_source_remove(app->output_watch);
    if (app->child_watch) g_source_remove(app->child_watch);
    if (app->input >= 0) close(app->input); /* EOF asks this child, not other servers, to stop. */
    if (app->output >= 0) close(app->output);
    if (app->channel) g_io_channel_unref(app->channel);
    if (app->child) {
        int status; gboolean exited = FALSE;
        for (int i = 0; i < 30; i++) {
            pid_t r = waitpid(app->child, &status, WNOHANG);
            if (r == app->child || r < 0) { exited = TRUE; break; }
            g_usleep(100000);
        }
        if (!exited) { kill(app->child, SIGKILL); while (waitpid(app->child, &status, 0) < 0 && errno == EINTR) {} }
        g_spawn_close_pid(app->child);
    }
    g_clear_pointer(&app->boot, g_free);
    if (app->buffer) g_string_free(app->buffer, TRUE);
    g_clear_object(&app->store);
    if (app->filter_dir) {
        GDir *dir = g_dir_open(app->filter_dir, 0, NULL);
        if (dir) { const char *name; while ((name = g_dir_read_name(dir))) {
            char *path = g_build_filename(app->filter_dir, name, NULL); g_unlink(path); g_free(path);
        } g_dir_close(dir); }
        g_rmdir(app->filter_dir); g_free(app->filter_dir);
    }
    g_clear_object(&app->application);
}

int main(int argc, char **argv) {
    App app = { .input = -1, .output = -1 };
    if (!gtk_init_check(&argc, &argv)) { g_printerr("Memory Studio requires a graphical desktop.\n"); return 1; }
    if (argc != 1) { g_printerr("Memory Studio takes no arguments.\n"); return 1; }
    app.application = g_application_new("org.sharedmemory.Studio", G_APPLICATION_NON_UNIQUE);
    GError *error = NULL;
    /* Notification delivery is optional; no permission request is made. */
    g_application_register(app.application, NULL, NULL);
    app.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(app.window), "Memory Studio");
    gtk_window_set_default_size(GTK_WINDOW(app.window), 1100, 760);
    g_signal_connect(app.window, "destroy", G_CALLBACK(window_closed), &app);
    GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_container_add(GTK_CONTAINER(app.window), box);
    app.notify_toggle = gtk_check_button_new_with_label("Notify me about new proposals");
    gtk_box_pack_start(GTK_BOX(box), app.notify_toggle, FALSE, FALSE, 4);
    WebKitWebContext *context = webkit_web_context_new_ephemeral();
    /* Never send the single-use bootstrap URL through an inherited proxy. */
    webkit_website_data_manager_set_network_proxy_settings(
        webkit_web_context_get_website_data_manager(context), WEBKIT_NETWORK_PROXY_MODE_NO_PROXY, NULL);
    app.view = webkit_web_view_new_with_context(context);
    g_object_unref(context);
    WebKitSettings *settings = webkit_web_view_get_settings(WEBKIT_WEB_VIEW(app.view));
    webkit_settings_set_javascript_can_open_windows_automatically(settings, FALSE);
    webkit_settings_set_enable_developer_extras(settings, FALSE);
    g_signal_connect(app.view, "decide-policy", G_CALLBACK(policy), &app);
    g_signal_connect(app.view, "load-failed", G_CALLBACK(load_failed), &app);
    g_signal_connect(app.view, "web-process-terminated", G_CALLBACK(web_process_terminated), &app);
    gtk_box_pack_start(GTK_BOX(box), app.view, TRUE, TRUE, 0);
    gtk_widget_show_all(app.window);
    app.filter_dir = g_dir_make_tmp("memory-studio-filter-XXXXXX", &error);
    if (!app.filter_dir) { g_clear_error(&error); fail(&app, "Could not prepare the local-only resource policy."); cleanup(&app); return 1; }
    app.store = webkit_user_content_filter_store_new(app.filter_dir);
    char *executable = g_file_read_link("/proc/self/exe", &error);
    if (!executable) { g_clear_error(&error); fail(&app, "Could not locate the Memory Studio installation."); cleanup(&app); return 1; }
    char *dir = g_path_get_dirname(executable);
    char *node = g_build_filename(dir, "node", NULL);
    char *launcher = g_build_filename(dir, "launcher.mjs", NULL);
    char *args[] = { node, launcher, NULL };
    gboolean started = g_spawn_async_with_pipes(dir, args, NULL,
        G_SPAWN_DO_NOT_REAP_CHILD | G_SPAWN_STDERR_TO_DEV_NULL, NULL, NULL,
        &app.child, &app.input, &app.output, NULL, &error);
    g_free(executable); g_free(dir); g_free(node); g_free(launcher);
    if (!started) { g_clear_error(&error); fail(&app, "Could not start the bundled Memory Studio helper."); cleanup(&app); return 1; }
    app.buffer = g_string_new(NULL);
    app.channel = g_io_channel_unix_new(app.output);
    g_io_channel_set_encoding(app.channel, NULL, NULL);
    g_io_channel_set_flags(app.channel, G_IO_FLAG_NONBLOCK, NULL);
    app.output_watch = g_io_add_watch(app.channel, G_IO_IN | G_IO_HUP | G_IO_ERR | G_IO_NVAL, read_output, &app);
    app.child_watch = g_child_watch_add(app.child, child_exited, &app);
    app.timeout = g_timeout_add_seconds(20, startup_timeout, &app);
    gtk_main();
    cleanup(&app);
    return app.failed ? 1 : 0;
}
