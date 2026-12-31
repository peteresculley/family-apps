package family.apps;

import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.RemoteViews;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Sleep app only: a home screen widget with how long each child has been awake (black on white) or asleep (white on
 * black), one above the other, the youngest on top.
 *
 * It asks the server's /api/sleep/status with the app's own sign-in (the WebView's cookie): every 15 minutes, on leaving the
 * app, and, if the app has notification access for the crying alerts (CryListenerService), on unlocking the phone.
 * In between, the time counts on by itself without waking the phone: see row().
 */
public class SleepWidget extends AppWidgetProvider {

    private static final String PREFS = "sleep_widget";
    private static final int JOB_ID = 4701;
    private static final long REFRESH_MS = 15 * 60_000L;
    private static final long MINUTE = 60_000L;
    private static final long DAY = 24 * 60 * MINUTE;
    /** What the server last said is shown in grey once it is this old and asking again failed. */
    private static final long STALE_MS = 60 * MINUTE;
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    @Override
    public void onUpdate(Context ctx, AppWidgetManager manager, int[] ids) {
        // Also called after a restart of the phone and an update of the app.
        ctx.getSystemService(JobScheduler.class).schedule(
            new JobInfo.Builder(JOB_ID, new ComponentName(ctx, Refresh.class)).setPeriodic(REFRESH_MS).build()
        );
        Context app = ctx.getApplicationContext();
        render(app);
        PendingResult result = goAsync();
        refresh(app, 0, result::finish);
    }

    @Override
    public void onDisabled(Context ctx) {
        ctx.getSystemService(JobScheduler.class).cancel(JOB_ID);
        prefs(ctx).edit().clear().apply();
    }

    /** The regular refresh. */
    public static class Refresh extends JobService {

        @Override
        public boolean onStartJob(JobParameters params) {
            refresh(getApplicationContext(), 0, () -> jobFinished(params, false));
            return true;
        }

        @Override
        public boolean onStopJob(JobParameters params) {
            return false;
        }
    }

    /** Asks the server and redraws, on a background thread. Does nothing when there is no widget. */
    static void refresh(Context ctx, long delayMs, Runnable done) {
        if (ids(ctx).length == 0) {
            if (done != null) done.run();
            return;
        }
        Context app = ctx.getApplicationContext();
        worker.execute(() -> {
            try {
                if (delayMs > 0) Thread.sleep(delayMs);
                fetch(app);
                render(app);
            } catch (Exception e) {
                render(app); // what we had
            } finally {
                if (done != null) done.run();
            }
        });
    }

    private static int[] ids(Context ctx) {
        return AppWidgetManager.getInstance(ctx).getAppWidgetIds(new ComponentName(ctx, SleepWidget.class));
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static void fetch(Context ctx) throws Exception {
        String url = URI.create(CapConfig.loadDefault(ctx).getServerUrl()).resolve("/api/sleep/status").toString();
        String cookie = CookieManager.getInstance().getCookie(url);
        HttpURLConnection c = (HttpURLConnection) URI.create(url).toURL().openConnection();
        try {
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            // Cloudflare Access then answers 401 when signed out, like web/shared/api.ts.
            c.setRequestProperty("X-Requested-With", "XMLHttpRequest");
            int code = c.getResponseCode();
            if (code == 401 || code == 403 || (code >= 300 && code < 400)) {
                prefs(ctx).edit().putBoolean("signedOut", true).commit();
                return;
            }
            if (code != 200) return;
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] buf = new byte[4096];
                for (int n; (n = in.read(buf)) > 0; ) body.write(buf, 0, n);
            }
            JSONArray children = new JSONObject(body.toString("UTF-8")).getJSONArray("children");
            prefs(ctx).edit().putString("children", children.toString()).putLong("at", System.currentTimeMillis()).putBoolean("signedOut", false).commit();
        } finally {
            c.disconnect();
        }
    }

    private static void render(Context ctx) {
        SharedPreferences p = prefs(ctx);
        RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.sleep_widget);
        views.removeAllViews(R.id.rows);
        String message = p.getBoolean("signedOut", false) ? "Tap to sign in" : "Tap to open Sleep";
        boolean any = false;
        if (!p.getBoolean("signedOut", false)) {
            try {
                boolean stale = System.currentTimeMillis() - p.getLong("at", 0) > STALE_MS;
                JSONArray children = new JSONArray(p.getString("children", "[]"));
                // The server gives the oldest first.
                for (int i = children.length() - 1; i >= 0; i--) {
                    views.addView(R.id.rows, row(ctx, children.getJSONObject(i), any, stale));
                    any = true;
                }
            } catch (Exception e) {
                any = false;
            }
        }
        views.setViewVisibility(R.id.rows, any ? View.VISIBLE : View.GONE);
        views.setViewVisibility(R.id.message, any ? View.GONE : View.VISIBLE);
        views.setTextViewText(R.id.message, message);
        Intent open = new Intent(ctx, MainActivity.class).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(Usage.EXTRA_WIDGET, true);
        views.setOnClickPendingIntent(android.R.id.background, PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        AppWidgetManager.getInstance(ctx).updateAppWidget(new ComponentName(ctx, SleepWidget.class), views);
    }

    /**
     * One child. The time is a clock (TextClock) in a made-up time zone in which the child fell asleep or woke up at 0:00, so
     * that the home screen itself counts the minutes. That works for a day; longer is only shown as such.
     */
    private static RemoteViews row(Context ctx, JSONObject child, boolean divider, boolean stale) throws Exception {
        RemoteViews row = new RemoteViews(ctx.getPackageName(), R.layout.sleep_widget_row);
        boolean asleep = child.getBoolean("asleep");
        int text = stale ? Color.GRAY : asleep ? Color.WHITE : Color.BLACK;
        row.setInt(R.id.row, "setBackgroundColor", asleep ? Color.BLACK : Color.WHITE);
        row.setViewVisibility(R.id.divider, divider ? View.VISIBLE : View.GONE);
        row.setTextColor(R.id.clock, text);
        row.setTextColor(R.id.text, text);
        row.setContentDescription(R.id.row, child.getString("name") + (asleep ? " asleep" : " awake"));

        long since = child.isNull("since") ? 0 : child.getLong("since");
        boolean counts = since > 0 && System.currentTimeMillis() - since < DAY - REFRESH_MS;
        row.setViewVisibility(R.id.clock, counts ? View.VISIBLE : View.GONE);
        row.setViewVisibility(R.id.text, counts ? View.GONE : View.VISIBLE);
        row.setTextViewText(R.id.text, since > 0 ? "24h+" : "–");
        if (counts) {
            row.setString(R.id.clock, "setTimeZone", zone(since));
        }
        return row;
    }

    /**
     * The time zone in which it was 0:00 at `since`. Never more than 12 hours from UTC (the date doesn't matter): TextClock
     * ignores zones over 18 hours away and shows the local time instead.
     */
    private static String zone(long since) {
        long minutes = (since / MINUTE) % (24 * 60); // UTC time of day
        boolean ahead = minutes > 12 * 60;
        long offset = ahead ? 24 * 60 - minutes : minutes;
        return String.format(Locale.ROOT, "GMT%s%02d:%02d", ahead ? "+" : "-", offset / 60, offset % 60);
    }
}
