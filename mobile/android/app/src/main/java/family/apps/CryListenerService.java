package family.apps;

import android.app.Notification;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Sleep app only. The baby cameras detect crying themselves, but only tell their own app (Tapo, by TP-Link), as a
 * notification. With notification access, Android shows this service every notification; those from TP-Link's apps
 * that mention crying are POSTed to the server's /api/sleep/cries with this person's cry token, as plain text
 * (title, then text), and the server finds the camera by its name in it.
 *
 * Turned on from the web page through CryListenerPlugin, which stores the address and token here. Nothing else
 * from the phone's notifications leaves the phone; the last few from TP-Link's apps are kept on the phone so the
 * Sleep app can show what was seen and whether it was passed on.
 */
public class CryListenerService extends NotificationListenerService {

    static final String PREFS = "cry_listener";
    private static final int RECENT_MAX = 8;
    /** The cameras' app (Tapo is com.tplink.iot) and any other TP-Link app. */
    private static final String PACKAGE_PREFIX = "com.tplink";
    /** "Baby crying detected", German "Babyweinen erkannt" / "schreit", and a few other languages. */
    private static final Pattern CRYING = Pattern.compile("cry|crie|weine|weint|schrei|pleur|llor|piang|huil", Pattern.CASE_INSENSITIVE);
    private static final ExecutorService sender = Executors.newSingleThreadExecutor();

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Whether the person has given this app notification access in Android settings. */
    static boolean hasAccess(Context ctx) {
        String enabled = Settings.Secure.getString(ctx.getContentResolver(), "enabled_notification_listeners");
        if (enabled == null) return false;
        ComponentName me = new ComponentName(ctx, CryListenerService.class);
        for (String s : enabled.split(":")) {
            if (me.equals(ComponentName.unflattenFromString(s))) return true;
        }
        return false;
    }

    /** Android keeps this service running, so it can also bring the home screen widget up to date when the phone is unlocked. */
    private final BroadcastReceiver unlocked = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            SleepWidget.refresh(ctx, 0, null);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        registerReceiver(unlocked, new IntentFilter(Intent.ACTION_USER_PRESENT));
    }

    @Override
    public void onDestroy() {
        unregisterReceiver(unlocked);
        super.onDestroy();
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (!sbn.getPackageName().startsWith(PACKAGE_PREFIX)) return;
        Notification n = sbn.getNotification();
        if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0 || sbn.isOngoing()) return;
        Bundle extras = n.extras;
        String title = str(extras.getCharSequence(Notification.EXTRA_TITLE));
        String bigText = str(extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String text = bigText.isEmpty() ? str(extras.getCharSequence(Notification.EXTRA_TEXT)) : bigText;
        if (title.isEmpty() && text.isEmpty()) return;

        SharedPreferences p = prefs(this);
        String url = p.getString("url", null);
        String token = p.getString("token", null);
        boolean crying = CRYING.matcher(title + "\n" + text).find();
        long at = System.currentTimeMillis();
        if (!crying) {
            remember(this, at, title, text, "not crying");
            return;
        }
        if (url == null || token == null) {
            remember(this, at, title, text, "not sent: turned off");
            return;
        }
        remember(this, at, title, text, "sending…");
        String body = title + "\n" + text;
        Context app = getApplicationContext();
        sender.execute(() -> remember(app, at, title, text, send(url, token, body)));
    }

    /** Tries a few times (the phone may be between networks); returns what happened, for the list in the app. */
    private static String send(String url, String token, String body) {
        String result = "failed";
        for (int attempt = 0; attempt < 4; attempt++) {
            if (attempt > 0) {
                try {
                    Thread.sleep(attempt * 5000L);
                } catch (InterruptedException e) {
                    return result;
                }
            }
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(10000);
                c.setReadTimeout(10000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Authorization", "Bearer " + token);
                c.setRequestProperty("Content-Type", "text/plain; charset=utf-8");
                try (OutputStream out = c.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
                int code = c.getResponseCode();
                if (code == 201) return "sent";
                if (code == 200) return "sent (the other phone was first)";
                if (code == 401) return "not sent: the token was replaced or turned off";
                result = "failed (" + code + ")";
            } catch (Exception e) {
                result = "failed (no connection)";
            } finally {
                if (c != null) c.disconnect();
            }
        }
        return result;
    }

    private static String str(CharSequence cs) {
        return cs == null ? "" : cs.toString().trim();
    }

    /** Adds or updates (same time) an entry in the phone's short list of recent TP-Link notifications. */
    static synchronized void remember(Context ctx, long at, String title, String text, String status) {
        SharedPreferences p = prefs(ctx);
        try {
            JSONArray old = new JSONArray(p.getString("recent", "[]"));
            JSONArray next = new JSONArray();
            next.put(new JSONObject().put("at", at).put("title", title).put("text", text).put("status", status));
            for (int i = 0; i < old.length() && next.length() < RECENT_MAX; i++) {
                if (old.getJSONObject(i).optLong("at") != at) next.put(old.getJSONObject(i));
            }
            p.edit().putString("recent", next.toString()).apply();
        } catch (Exception e) {
            p.edit().remove("recent").apply();
        }
    }
}
