package family.apps;

import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import android.webkit.CookieManager;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.time.ZonedDateTime;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Keeps the app itself up to date: every morning at 7:00 (the phone's time) it asks the server (/api/apks, with the WebView's
 * sign-in) for a newer version, downloads it over any network and installs it. Android 12+ does that without asking, since an
 * app may update itself once the person has allowed it to install apps (opened() asks for that). Android itself refuses
 * an APK that isn't signed with the same key.
 *
 * Installing ends the app, deliberately whatever it is doing: also when it is on screen or the cameras are playing.
 * Nothing is said about it unless Android didn't install the update. No network, or signed out: it tries again by itself.
 */
final class Updater {

    private static final String TAG = "Updater";
    private static final String PREFS = "updater";
    private static final String CHANNEL = "updates";
    private static final int NOTIFICATION_ID = 7401;
    // Far from the small numbers WorkManager (Family) counts up through.
    private static final int JOB = 2_000_000_003;
    /** From the first version of this class (2026-12-25), which waited until the app wasn't used. */
    private static final int[] OLD_JOBS = { 2_000_000_001, 2_000_000_002 };
    private static final int HOUR = 7;
    private static final long HOUR_MS = 60 * 60_000L;
    /** Opening the app looks for an update if there was no answer for this long: the mornings didn't work somehow. */
    private static final long OVERDUE_MS = 48 * HOUR_MS;
    /** A version Android didn't install is tried again the next morning, not before. */
    private static final long RETRY_MS = 20 * HOUR_MS;
    /**
     * Android gets this long to install before it's tried again. The app looks once more after that, in case Android
     * never finished it (seen just after a restart, so then it also waits a little before the first look).
     */
    private static final long INSTALLING_MS = 10 * 60_000L;
    private static final long FOLLOW_UP_MS = 15 * 60_000L;
    private static final long AFTER_BOOT_MS = 5 * 60_000L;
    private static final long ASK_AGAIN_MS = 20 * HOUR_MS;
    private static final String ACTION_MORNING = "family.apps.UPDATE_MORNING";
    private static final String ACTION_LOOK = "family.apps.UPDATE_LOOK";
    private static final String ACTION_RESULT = "family.apps.UPDATE_RESULT";
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    /** Android's question whether to install the update, if it has one. */
    private static volatile Intent confirm;

    private Updater() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ---------- when ----------

    /** Sets the alarm for the next 7:00. Android forgets it on a restart, an update and a forced stop. */
    static void schedule(Context ctx) {
        JobScheduler jobs = ctx.getSystemService(JobScheduler.class);
        for (int old : OLD_JOBS) jobs.cancel(old);
        SharedPreferences p = prefs(ctx);
        if (!p.contains("checkedAt")) p.edit().putLong("checkedAt", System.currentTimeMillis()).apply();
        alarm(ctx, ACTION_MORNING, morning(true));
    }

    /** Alarms rather than delayed jobs: Android can hold those back for days in an app that is seldom opened. */
    private static void lookLater(Context ctx, long ms) {
        alarm(ctx, ACTION_LOOK, System.currentTimeMillis() + ms);
    }

    private static void alarm(Context ctx, String action, long at) {
        AlarmManager alarms = ctx.getSystemService(AlarmManager.class);
        Intent intent = new Intent(ctx, Receiver.class).setAction(action);
        PendingIntent alarm = PendingIntent.getBroadcast(ctx, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        if (Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm);
        else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm);
    }

    /** The next 7:00, or the last one. */
    private static long morning(boolean next) {
        ZonedDateTime now = ZonedDateTime.now();
        ZonedDateTime at = now.toLocalDate().atTime(HOUR, 0).atZone(now.getZone());
        if (next && !at.isAfter(now)) at = now.toLocalDate().plusDays(1).atTime(HOUR, 0).atZone(now.getZone());
        if (!next && at.isAfter(now)) at = now.toLocalDate().minusDays(1).atTime(HOUR, 0).atZone(now.getZone());
        return at.toInstant().toEpochMilli();
    }

    /** Looks for an update now, or as soon as there is a network; expedited, so that a sleeping phone does it too. */
    private static void lookNow(Context ctx) {
        JobScheduler jobs = ctx.getSystemService(JobScheduler.class);
        if (Build.VERSION.SDK_INT >= 31 && jobs.schedule(job(ctx).setExpedited(true).build()) == JobScheduler.RESULT_SUCCESS) return;
        jobs.schedule(job(ctx).build());
    }

    private static JobInfo.Builder job(Context ctx) {
        return new JobInfo.Builder(JOB, new ComponentName(ctx, Job.class)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true);
    }

    public static class Job extends JobService {

        @Override
        public boolean onStartJob(JobParameters params) {
            Context app = getApplicationContext();
            worker.execute(() -> {
                boolean again = false;
                try {
                    update(app);
                } catch (SignedOut e) {
                    Log.w(TAG, "Signed out"); // the next morning, or on opening the app when overdue
                } catch (IOException e) {
                    Log.w(TAG, "No update yet: " + e);
                    again = true;
                } catch (Exception e) {
                    Log.w(TAG, "No update", e);
                    failed(app, e.toString());
                }
                jobFinished(params, again);
            });
            return true;
        }

        @Override
        public boolean onStopJob(JobParameters params) {
            // The network went away, say: again later. A download that still works goes on; see "startedAt".
            return true;
        }
    }

    // ---------- the update ----------

    private static void update(Context ctx) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        if (!pm.canRequestPackageInstalls()) return;
        String name = ctx.getPackageName().substring(ctx.getPackageName().lastIndexOf('.') + 1); // sleep, family
        long latest = latestVersion(ctx, name);
        SharedPreferences p = prefs(ctx);
        p.edit().putLong("checkedAt", System.currentTimeMillis()).apply();
        PackageInfo me = pm.getPackageInfo(ctx.getPackageName(), 0);
        if (latest <= me.getLongVersionCode()) return;
        long since = System.currentTimeMillis() - p.getLong("triedAt", 0);
        if (p.getLong("tried", 0) == latest && since >= 0 && since < RETRY_MS) return;
        long installing = System.currentTimeMillis() - p.getLong("startedAt", 0);
        if (installing >= 0 && installing < INSTALLING_MS) return;

        PackageInstaller installer = pm.getPackageInstaller();
        for (PackageInstaller.SessionInfo old : installer.getMySessions()) {
            try {
                installer.abandonSession(old.getSessionId());
            } catch (RuntimeException e) {
                // Just finished.
            }
        }
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(ctx.getPackageName());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = installer.createSession(params);
        boolean committed = false;
        try (PackageInstaller.Session session = installer.openSession(id)) {
            download(ctx, "/apk/" + name + ".apk", session);
            p.edit().putLong("startedAt", System.currentTimeMillis()).commit();
            lookLater(ctx, FOLLOW_UP_MS);
            Intent result = new Intent(ctx, Receiver.class).setAction(ACTION_RESULT).putExtra("version", latest);
            // Android adds the outcome to it, so it must be mutable.
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            session.commit(PendingIntent.getBroadcast(ctx, 0, result, flags).getIntentSender());
            committed = true;
        } finally {
            if (!committed) installer.abandonSession(id);
        }
    }

    private static long latestVersion(Context ctx, String name) throws Exception {
        HttpURLConnection c = open(ctx, "/api/apks");
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0; ) body.write(buf, 0, n);
            JSONArray apks = new JSONObject(body.toString("UTF-8")).getJSONArray("apks");
            for (int i = 0; i < apks.length(); i++) {
                JSONObject apk = apks.getJSONObject(i);
                if (name.equals(apk.getString("app"))) return apk.optLong("version", 0);
            }
            return 0;
        } finally {
            c.disconnect();
        }
    }

    private static void download(Context ctx, String path, PackageInstaller.Session session) throws Exception {
        HttpURLConnection c = open(ctx, path);
        try (InputStream in = c.getInputStream(); OutputStream out = session.openWrite("app.apk", 0, -1)) {
            long size = c.getContentLengthLong();
            long done = 0;
            byte[] buf = new byte[65536];
            for (int n; (n = in.read(buf)) > 0; done += n) {
                out.write(buf, 0, n);
            }
            if (size >= 0 && done != size) throw new IOException("cut off");
            session.fsync(out);
        } finally {
            c.disconnect();
        }
    }

    private static class SignedOut extends Exception {}

    /** A page of our server with the app's own sign-in; anything but 200 is an error. */
    private static HttpURLConnection open(Context ctx, String path) throws Exception {
        String url = URI.create(CapConfig.loadDefault(ctx).getServerUrl()).resolve(path).toString();
        HttpURLConnection c = (HttpURLConnection) URI.create(url).toURL().openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) c.setRequestProperty("Cookie", cookie);
        // Cloudflare Access then answers 401 when signed out, like web/shared/api.ts.
        c.setRequestProperty("X-Requested-With", "XMLHttpRequest");
        int code = c.getResponseCode();
        if (code != 200) {
            c.disconnect();
            if (code == 401 || code == 403 || (code >= 300 && code < 400)) throw new SignedOut();
            throw new IOException(path + " answered " + code);
        }
        return c;
    }

    // ---------- what came of it ----------

    public static class Receiver extends BroadcastReceiver {

        @Override
        public void onReceive(Context ctx, Intent intent) {
            if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
                prefs(ctx).edit().remove("tried").remove("triedAt").remove("startedAt").remove("failure").apply();
                ctx.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
                schedule(ctx);
                return;
            }
            if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
                schedule(ctx);
                // The phone was off at 7:00, or went off while installing.
                SharedPreferences p = prefs(ctx);
                if (p.getLong("checkedAt", 0) < morning(false) || p.contains("startedAt")) lookLater(ctx, AFTER_BOOT_MS);
                return;
            }
            if (ACTION_LOOK.equals(intent.getAction())) {
                lookNow(ctx);
                return;
            }
            if (ACTION_MORNING.equals(intent.getAction())) {
                schedule(ctx);
                lookNow(ctx);
                return;
            }
            if (!ACTION_RESULT.equals(intent.getAction())) return;
            int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            // Aborted: someone said no to Android's question, or a newer try replaced this one.
            boolean aborted = status == PackageInstaller.STATUS_FAILURE_ABORTED;
            if (status != PackageInstaller.STATUS_SUCCESS && !aborted) {
                prefs(ctx).edit().putLong("tried", intent.getLongExtra("version", 0)).putLong("triedAt", System.currentTimeMillis()).apply();
            }
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent ask = question(intent);
                if (ask == null) return;
                confirm = ask;
                show(ctx, "Update ready", "Tap to install the new " + ctx.getString(R.string.app_name) + " app.", ask);
            } else if (status != PackageInstaller.STATUS_SUCCESS) {
                confirm = null;
                String why = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
                Log.w(TAG, "Not installed: " + why);
                if (aborted) ctx.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
                else failed(ctx, why == null ? "Android gave no reason (" + status + ")" : why);
            }
        }

        @SuppressWarnings("deprecation")
        private static Intent question(Intent intent) {
            Intent ask = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            return ask == null ? null : ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
    }

    /** Something unexpected: say so, now and (for phones that don't allow the app notifications) on opening the app. */
    private static void failed(Context ctx, String why) {
        prefs(ctx).edit().putString("failure", why).apply();
        Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        show(ctx, ctx.getString(R.string.app_name) + " couldn't update itself", why, open);
    }

    @SuppressLint("MissingPermission") // without it, opening the app tells
    private static void show(Context ctx, String title, String text, Intent tap) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(ctx, 0, tap, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .build();
        nm.notify(NOTIFICATION_ID, n);
    }

    // ---------- on opening the app ----------

    /** Asks to allow updates (once a day until it is), or shows what is wrong. */
    static void opened(MainActivity activity) {
        schedule(activity);
        SharedPreferences p = prefs(activity);
        long now = System.currentTimeMillis();
        if (now - p.getLong("checkedAt", now) > OVERDUE_MS && activity.getSystemService(JobScheduler.class).getPendingJob(JOB) == null) lookNow(activity);
        NotificationManager nm = activity.getSystemService(NotificationManager.class);
        Intent ask = confirm;
        if (ask != null) {
            confirm = null;
            nm.cancel(NOTIFICATION_ID);
            start(activity, ask);
            return;
        }
        String app = activity.getString(R.string.app_name);
        String failure = p.getString("failure", null);
        if (failure != null) {
            p.edit().remove("failure").apply();
            nm.cancel(NOTIFICATION_ID);
            new AlertDialog.Builder(activity)
                .setTitle(app + " couldn't update itself")
                .setMessage(failure + "\n\nIt tries again tomorrow morning.")
                .setPositiveButton("OK", null)
                .show();
            return;
        }
        if (activity.getPackageManager().canRequestPackageInstalls() || now - p.getLong("askedAt", 0) < ASK_AGAIN_MS) return;
        p.edit().putLong("askedAt", now).apply();
        new AlertDialog.Builder(activity)
            .setTitle("Update " + app + " automatically?")
            .setMessage("New versions then install themselves at 7 in the morning. On the next screen, switch on “Allow from this source” for " + app + ".")
            .setPositiveButton("Continue", (d, w) ->
                start(activity, new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName())))
            )
            .setNegativeButton("Not now", null)
            .show();
    }

    private static void start(MainActivity activity, Intent intent) {
        try {
            activity.startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            Log.w(TAG, "Couldn't open: " + e);
        }
    }
}
