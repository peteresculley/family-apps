package family.apps;

import android.annotation.SuppressLint;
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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Keeps the app itself up to date: asks the server (/api/apks, with the WebView's sign-in) for a newer version, downloads
 * it and installs it, on Wi-Fi, about once a day and a while after the app was left. Android 12+ does that without asking,
 * since an app may update itself once the person has allowed it to install apps (askOnce); otherwise there is a
 * notification to confirm it. Android itself refuses an APK that isn't signed with the same key.
 *
 * Installing ends the app, so never while it is on screen or the cameras are playing (also with the screen off).
 */
final class Updater {

    private static final String TAG = "Updater";
    private static final String PREFS = "updater";
    private static final String CHANNEL = "updates";
    private static final int NOTIFICATION_ID = 7401;
    // Far from the small numbers WorkManager (Family) counts up through.
    private static final int DAILY_JOB = 2_000_000_001;
    private static final int LEFT_JOB = 2_000_000_002;
    private static final long DAY = 24 * 60 * 60_000L;
    /** Not at once: people often come straight back. */
    private static final long AFTER_LEAVING_MS = 10 * 60_000L;
    /** A version that was handed to Android but isn't installed (refused, or not confirmed) is tried again after this. */
    private static final long RETRY_MS = DAY - 60 * 60_000L;
    private static final String ACTION_RESULT = "family.apps.UPDATE_RESULT";
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    /** Whether the app's page is on screen, and whether the cameras are playing (in any way). */
    static volatile boolean onScreen;
    static volatile boolean camerasPlaying;
    /** Android's question whether to install the update, if it has one. */
    private static volatile Intent confirm;

    private Updater() {}

    private static boolean inUse() {
        return onScreen || camerasPlaying;
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ---------- when ----------

    static void scheduleDaily(Context ctx) {
        JobScheduler jobs = ctx.getSystemService(JobScheduler.class);
        if (jobs.getPendingJob(DAILY_JOB) == null) jobs.schedule(job(ctx, DAILY_JOB).setPeriodic(DAY).setPersisted(true).build());
    }

    /** The page went off screen: its sign-in is fresh, so a good moment to look. */
    static void left(Context ctx) {
        onScreen = false;
        ctx.getSystemService(JobScheduler.class).schedule(job(ctx, LEFT_JOB).setMinimumLatency(AFTER_LEAVING_MS).build());
    }

    private static JobInfo.Builder job(Context ctx, int id) {
        return new JobInfo.Builder(id, new ComponentName(ctx, Job.class)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED);
    }

    public static class Job extends JobService {

        private volatile JobParameters running;

        @Override
        public boolean onStartJob(JobParameters params) {
            running = params;
            Context app = getApplicationContext();
            worker.execute(() -> {
                try {
                    update(app, () -> running != params);
                } catch (Exception e) {
                    Log.w(TAG, "No update: " + e);
                } finally {
                    jobFinished(params, false);
                }
            });
            return true;
        }

        @Override
        public boolean onStopJob(JobParameters params) {
            running = null;
            return true; // the Wi-Fi went away, say: again later
        }
    }

    // ---------- the update ----------

    private static void update(Context ctx, BooleanSupplier stopped) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        if (inUse() || !pm.canRequestPackageInstalls()) return;
        String name = ctx.getPackageName().substring(ctx.getPackageName().lastIndexOf('.') + 1); // sleep, family
        long latest = latestVersion(ctx, name);
        PackageInfo me = pm.getPackageInfo(ctx.getPackageName(), 0);
        if (latest <= me.getLongVersionCode()) return;
        SharedPreferences p = prefs(ctx);
        long since = System.currentTimeMillis() - p.getLong("triedAt", 0);
        if (p.getLong("tried", 0) == latest && since >= 0 && since < RETRY_MS) return;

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
            download(ctx, "/apk/" + name + ".apk", session, stopped);
            if (inUse() || stopped.getAsBoolean()) return; // next time
            p.edit().putLong("tried", latest).putLong("triedAt", System.currentTimeMillis()).commit();
            Intent result = new Intent(ctx, Receiver.class).setAction(ACTION_RESULT);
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

    private static void download(Context ctx, String path, PackageInstaller.Session session, BooleanSupplier stopped) throws Exception {
        HttpURLConnection c = open(ctx, path);
        try (InputStream in = c.getInputStream(); OutputStream out = session.openWrite("app.apk", 0, -1)) {
            long size = c.getContentLengthLong();
            long done = 0;
            byte[] buf = new byte[65536];
            for (int n; (n = in.read(buf)) > 0; done += n) {
                if (stopped.getAsBoolean()) throw new IOException("stopped");
                out.write(buf, 0, n);
            }
            if (size >= 0 && done != size) throw new IOException("cut off");
            session.fsync(out);
        } finally {
            c.disconnect();
        }
    }

    /** A page of our server with the app's own sign-in; anything but 200 (signed out, say) is an error. */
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
            throw new IOException(path + " answered " + code);
        }
        return c;
    }

    // ---------- what came of it ----------

    public static class Receiver extends BroadcastReceiver {

        @Override
        public void onReceive(Context ctx, Intent intent) {
            if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
                prefs(ctx).edit().remove("tried").remove("triedAt").apply();
                ctx.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
                scheduleDaily(ctx);
                return;
            }
            if (!ACTION_RESULT.equals(intent.getAction())) return;
            int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent ask = question(intent);
                if (ask == null) return;
                confirm = ask;
                notifyReady(ctx, ask);
            } else if (status != PackageInstaller.STATUS_SUCCESS) {
                confirm = null;
                ctx.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
                Log.w(TAG, "Not installed: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
            }
        }

        @SuppressWarnings("deprecation")
        private static Intent question(Intent intent) {
            Intent ask = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            return ask == null ? null : ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
    }

    @SuppressLint("MissingPermission") // without it, the question comes on opening the app
    private static void notifyReady(Context ctx, Intent ask) {
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("Update ready")
            .setContentText("Tap to install the new " + ctx.getString(R.string.app_name) + " app.")
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(ctx, 0, ask, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .build();
        nm.notify(NOTIFICATION_ID, n);
    }

    // ---------- on opening the app ----------

    /** Asks to allow updates (once), or to install the one that is waiting for a yes. */
    static void opened(MainActivity activity) {
        onScreen = true;
        Intent ask = confirm;
        if (ask != null) {
            confirm = null;
            activity.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
            start(activity, ask);
            return;
        }
        SharedPreferences p = prefs(activity);
        if (activity.getPackageManager().canRequestPackageInstalls() || p.getBoolean("asked", false)) return;
        p.edit().putBoolean("asked", true).apply();
        String app = activity.getString(R.string.app_name);
        new AlertDialog.Builder(activity)
            .setTitle("Update " + app + " automatically?")
            .setMessage("New versions then install themselves while you're not using the app. On the next screen, switch on “Allow from this source” for " + app + ".")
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
