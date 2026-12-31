package family.apps;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.SystemClock;
import android.webkit.CookieManager;
import com.getcapacitor.CapConfig;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Records how the app is used outside its web page (which does it itself, web/shared/track.ts): watching the cameras and
 * tapping the widgets. For POST /api/usage (worker/src/usage.ts), with the app's own sign-in.
 *
 * What couldn't be sent is kept and goes with the next. Nothing here may get in the way: it never throws, and everything
 * slow is on a thread of its own.
 */
final class Usage {

    private static final String PREFS = "usage";
    private static final int MAX_KEPT = 300;
    private static final int MAX_BATCH = 100;
    private static final long HOUR = 3_600_000;
    /** A stretch that goes on is saved this often, for when the app is killed (updates at 7:00 do that). */
    private static final long SAVE_MS = 5 * 60_000;
    static final String EXTRA_WIDGET = "family.apps.FROM_WIDGET";

    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    private Usage() {}

    /** Something that lasts. Times are the phone's clock, lengths are not (it may be set meanwhile). Main thread only. */
    static final class Span {

        private final Context ctx;
        private final String kind;
        private final String name;
        private final JSONObject data;
        private String key = UUID.randomUUID().toString();
        private long at;
        private long startedAt;
        private long savedAt;
        private boolean cont;

        /** `ago`: it began this long ago. */
        Span(Context ctx, String kind, String name, JSONObject data, long ago) {
            this.ctx = ctx.getApplicationContext();
            this.kind = kind;
            this.name = name;
            this.data = data;
            at = System.currentTimeMillis() - ago;
            startedAt = SystemClock.elapsedRealtime() - ago;
            savedAt = startedAt;
        }

        /** Call now and then while it goes on. Over the hour it goes on as a new one, so that hours and days add up. */
        void tick() {
            long now = SystemClock.elapsedRealtime();
            long ms = now - startedAt;
            long left = HOUR - at % HOUR;
            if (ms >= left) {
                save(left);
                key = UUID.randomUUID().toString();
                at += left;
                startedAt += left;
                savedAt = now;
                cont = true;
            } else if (now - savedAt >= SAVE_MS) {
                savedAt = now;
                save(ms);
            }
        }

        void end() {
            save(SystemClock.elapsedRealtime() - startedAt);
        }

        private void save(long ms) {
            add(ctx, event(key, kind, name, "", at, ms, cont, data));
        }
    }

    /** Something that happened just now. */
    static void track(Context ctx, String kind, String name, String screen, JSONObject data) {
        add(ctx.getApplicationContext(), event(UUID.randomUUID().toString(), kind, name, screen, System.currentTimeMillis(), -1, false, data));
    }

    /** The app was opened by tapping its widget (and not again from the list of recent apps). */
    static void opened(Context ctx, Intent intent) {
        if (intent == null || !intent.getBooleanExtra(EXTRA_WIDGET, false)) return;
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        track(ctx, "widget", "tapped", "", null);
    }

    static JSONObject data(Object... keysAndValues) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i < keysAndValues.length; i += 2) o.put((String) keysAndValues[i], keysAndValues[i + 1]);
        } catch (JSONException e) {
            // without it
        }
        return o;
    }

    private static JSONObject event(String key, String kind, String name, String screen, long at, long ms, boolean cont, JSONObject data) {
        JSONObject e = data("key", key, "kind", kind, "name", name, "screen", screen, "at", at);
        try {
            if (ms >= 0) e.put("ms", ms);
            if (cont) e.put("cont", true);
            if (data != null) e.put("data", data);
        } catch (JSONException x) {
            // without it
        }
        return e;
    }

    private static void add(Context ctx, JSONObject event) {
        worker.execute(() -> {
            try {
                SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                JSONArray kept = new JSONArray(p.getString("kept", "[]"));
                JSONArray all = new JSONArray();
                // Without an earlier, shorter version of the same.
                for (int i = Math.max(0, kept.length() - MAX_KEPT); i < kept.length(); i++) {
                    if (!kept.getJSONObject(i).getString("key").equals(event.getString("key"))) all.put(kept.getJSONObject(i));
                }
                all.put(event);
                p.edit().putString("kept", all.toString()).commit();
                send(ctx, p, all);
            } catch (Exception e) {
                // offline, say: with the next one
            }
        });
    }

    private static void send(Context ctx, SharedPreferences p, JSONArray all) throws Exception {
        while (all.length() > 0) {
            JSONArray batch = new JSONArray(), rest = new JSONArray();
            for (int i = 0; i < all.length(); i++) (i < MAX_BATCH ? batch : rest).put(all.get(i));
            if (!post(ctx, p, batch)) return;
            all = rest;
            p.edit().putString("kept", all.toString()).commit();
        }
    }

    /** Whether it is done with: also when it was refused, as it would be again. */
    private static boolean post(Context ctx, SharedPreferences p, JSONArray events) throws Exception {
        String device = p.getString("device", null);
        if (device == null) {
            device = UUID.randomUUID().toString();
            p.edit().putString("device", device).commit();
        }
        String version = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
        String app = ctx.getPackageName().replaceFirst(".*\\.", "");
        String about = "Android side of the " + app + " app " + version + ", " + Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE;
        byte[] body = data("app", app, "device", device, "about", about, "sentAt", System.currentTimeMillis(), "events", events)
            .toString()
            .getBytes(StandardCharsets.UTF_8);
        String url = URI.create(CapConfig.loadDefault(ctx).getServerUrl()).resolve("/api/usage").toString();
        HttpURLConnection c = (HttpURLConnection) URI.create(url).toURL().openConnection();
        try {
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("Content-Type", "application/json");
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(body.length);
            c.getOutputStream().write(body);
            return c.getResponseCode() < 500;
        } finally {
            c.disconnect();
        }
    }
}
