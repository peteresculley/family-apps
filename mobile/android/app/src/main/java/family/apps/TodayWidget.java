package family.apps;

import android.app.AlarmManager;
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
import android.os.Build;
import android.view.View;
import android.widget.RemoteViews;
import androidx.core.widget.RemoteViewsCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Today app only: a home screen widget with today's list of the person signed in: what the calendar has for today and their
 * daily items, the done ones ticked. It only shows them; a tap anywhere opens the app.
 *
 * It asks the server's /api/daily/mine with the app's own sign-in (the WebView's cookie): every 15 minutes, on leaving the
 * app, and just after midnight, when the list starts over.
 */
public class TodayWidget extends AppWidgetProvider {

    private static final String PREFS = "today_widget";
    private static final String ACTION_NEW_DAY = "family.apps.TODAY_WIDGET_NEW_DAY";
    private static final int JOB_ID = 4702;
    private static final long REFRESH_MS = 15 * 60_000L;
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    @Override
    public void onUpdate(Context ctx, AppWidgetManager manager, int[] ids) {
        // Also called after a restart of the phone and an update of the app.
        ctx.getSystemService(JobScheduler.class).schedule(
            new JobInfo.Builder(JOB_ID, new ComponentName(ctx, Refresh.class)).setPeriodic(REFRESH_MS).build()
        );
        refreshNow(ctx);
    }

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (ACTION_NEW_DAY.equals(intent.getAction())) refreshNow(ctx);
        else super.onReceive(ctx, intent);
    }

    /** Within a broadcast: what we have at once, then what the server says. */
    private void refreshNow(Context ctx) {
        render(ctx.getApplicationContext());
        PendingResult result = goAsync();
        refresh(ctx, 0, result::finish);
    }

    @Override
    public void onDisabled(Context ctx) {
        ctx.getSystemService(JobScheduler.class).cancel(JOB_ID);
        ctx.getSystemService(AlarmManager.class).cancel(newDay(ctx));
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
        Context app = ctx.getApplicationContext();
        if (ids(app).length == 0) {
            if (done != null) done.run();
            return;
        }
        worker.execute(() -> {
            try {
                if (delayMs > 0) Thread.sleep(delayMs);
                fetch(app);
            } catch (Exception e) {
                // No network: what we had.
            }
            try {
                render(app);
            } finally {
                if (done != null) done.run();
            }
        });
    }

    private static int[] ids(Context ctx) {
        return AppWidgetManager.getInstance(ctx).getAppWidgetIds(new ComponentName(ctx, TodayWidget.class));
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static PendingIntent newDay(Context ctx) {
        Intent intent = new Intent(ctx, TodayWidget.class).setAction(ACTION_NEW_DAY);
        return PendingIntent.getBroadcast(ctx, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static void fetch(Context ctx) throws Exception {
        HttpURLConnection c;
        try {
            c = Updater.open(ctx, "/api/daily/mine");
        } catch (Updater.SignedOut e) {
            prefs(ctx).edit().clear().putBoolean("signedOut", true).commit();
            return;
        }
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0; ) body.write(buf, 0, n);
            JSONObject list = new JSONObject(body.toString("UTF-8"));
            long nextDayAt = list.getLong("nextDayAt");
            prefs(ctx).edit().putString("list", list.toString()).putBoolean("signedOut", false).commit();
            // A minute's leeway for a phone whose clock is ahead. Exact, as Android may take an hour longer otherwise.
            AlarmManager alarms = ctx.getSystemService(AlarmManager.class);
            long at = nextDayAt + 60_000;
            if (Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, newDay(ctx));
            else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, newDay(ctx));
        } finally {
            c.disconnect();
        }
    }

    private static void render(Context ctx) {
        String message = "Tap to open Today";
        RemoteViewsCompat.RemoteCollectionItems items = null;
        SharedPreferences p = prefs(ctx);
        if (p.getBoolean("signedOut", false)) {
            message = "Tap to sign in";
        } else {
            try {
                JSONObject list = new JSONObject(p.getString("list", "{}"));
                JSONArray all = list.optJSONArray("items");
                if (all == null || System.currentTimeMillis() >= list.getLong("nextDayAt")) {
                    // Nothing yet, or yesterday's list: that one says nothing about today.
                } else if (list.isNull("member")) {
                    message = "Link yourself to your sign-in in the Family app to see your list here";
                } else if (all.length() == 0) {
                    message = "Nothing to do today";
                } else {
                    items = rows(ctx, all);
                }
            } catch (Exception e) {
                items = null;
            }
        }

        Intent open = new Intent(ctx, MainActivity.class).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(Usage.EXTRA_WIDGET, true);
        PendingIntent tap = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        for (int id : ids(ctx)) {
            RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.today_widget);
            views.setViewVisibility(R.id.list, items != null ? View.VISIBLE : View.GONE);
            views.setViewVisibility(R.id.message, items != null ? View.GONE : View.VISIBLE);
            views.setTextViewText(R.id.message, message);
            views.setOnClickPendingIntent(android.R.id.background, tap);
            if (items != null) {
                RemoteViewsCompat.setRemoteAdapter(ctx, views, id, R.id.list, items);
                // Rows of a list can't have their own tap, only this one for all (with the fill-in intent in rows()).
                views.setPendingIntentTemplate(R.id.list, tap);
            }
            AppWidgetManager.getInstance(ctx).updateAppWidget(id, views);
        }
    }

    private static RemoteViewsCompat.RemoteCollectionItems rows(Context ctx, JSONArray all) throws Exception {
        RemoteViewsCompat.RemoteCollectionItems.Builder rows = new RemoteViewsCompat.RemoteCollectionItems.Builder().setViewTypeCount(2);
        for (int i = 0; i < all.length(); i++) {
            JSONObject item = all.getJSONObject(i);
            int layout = item.getBoolean("done") ? R.layout.today_widget_row_done : R.layout.today_widget_row;
            RemoteViews row = new RemoteViews(ctx.getPackageName(), layout);
            row.setTextViewText(R.id.text, item.getString("name"));
            row.setOnClickFillInIntent(R.id.row, new Intent());
            rows.addItem(i, row);
        }
        return rows.build();
    }
}
