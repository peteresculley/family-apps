package family.apps.location;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.location.Location;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.tasks.Tasks;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/**
 * The jobs, run by WorkManager (which survives the app's process and waits for a network):
 *   upload       sends the newest fix (if any), battery and moving/still; retried with backoff when offline
 *   heartbeat    every 45 minutes: the same, with the free cached location; it says "still here, not offline"
 *   still-check  in moving mode, goes still when no fix came for a while
 * The server's answer says whether sharing is paused; a 401 means this phone's token was replaced or removed.
 */
public class UploadWorker extends Worker {

    private static final String UPLOAD = "location-upload";
    private static final String HEARTBEAT = "location-heartbeat";
    private static final String STILL_CHECK = "location-still-check";

    public UploadWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    // ---------- scheduling ----------

    private static Constraints online() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }

    private static Data kind(String kind) {
        return new Data.Builder().putString("kind", kind).build();
    }

    /** An upload after `delayMs` (0: now, replacing a later one). A delayed one doesn't replace one already waiting. */
    static void enqueue(Context c, long delayMs) {
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(UploadWorker.class)
            .setInputData(kind("upload"))
            .setConstraints(online())
            .setInitialDelay(Math.max(0, delayMs), TimeUnit.MILLISECONDS)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(c).enqueueUniqueWork(UPLOAD, delayMs > 0 ? ExistingWorkPolicy.KEEP : ExistingWorkPolicy.REPLACE, req);
    }

    /** At most one upload per UPLOAD_EVERY_MS while moving: the next one carries the newest fix by then. */
    static void enqueueSoon(Context c) {
        long last = Tracker.prefs(c).getLong("lastUploadAt", 0);
        enqueue(c, last + Tracker.UPLOAD_EVERY_MS - System.currentTimeMillis());
    }

    static void scheduleHeartbeat(Context c) {
        PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(UploadWorker.class, 45, TimeUnit.MINUTES, 15, TimeUnit.MINUTES)
            .setInputData(kind("heartbeat"))
            .setConstraints(online())
            .build();
        WorkManager.getInstance(c).enqueueUniquePeriodicWork(HEARTBEAT, ExistingPeriodicWorkPolicy.KEEP, req);
    }

    static void scheduleStillCheck(Context c) {
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(UploadWorker.class)
            .setInputData(kind("still-check"))
            .setInitialDelay(Tracker.STILL_AFTER_MS, TimeUnit.MILLISECONDS)
            .build();
        WorkManager.getInstance(c).enqueueUniqueWork(STILL_CHECK, ExistingWorkPolicy.REPLACE, req);
    }

    static void cancelStillCheck(Context c) {
        WorkManager.getInstance(c).cancelUniqueWork(STILL_CHECK);
    }

    static void cancelAll(Context c) {
        WorkManager wm = WorkManager.getInstance(c);
        wm.cancelUniqueWork(UPLOAD);
        wm.cancelUniqueWork(HEARTBEAT);
        wm.cancelUniqueWork(STILL_CHECK);
    }

    // ---------- running ----------

    @NonNull
    @Override
    public Result doWork() {
        Context c = getApplicationContext();
        if (!Tracker.isOn(c)) return Result.success();
        String kind = getInputData().getString("kind");
        if ("still-check".equals(kind)) {
            CountDownLatch done = new CountDownLatch(1);
            Tracker.checkStill(c, done::countDown);
            try {
                done.await(20, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                // fine
            }
            return Result.success();
        }
        if ("heartbeat".equals(kind)) {
            Stats.count(c, Stats.HEARTBEATS, 1);
            cachedLocation(c);
        }
        String result = send(c);
        if (result.equals("ok") || result.startsWith("refused")) return Result.success();
        // Periodic work just waits for its next turn; an upload is tried again a few times.
        return "heartbeat".equals(kind) || getRunAttemptCount() >= 5 ? Result.success() : Result.retry();
    }

    /** Still: Android's cached location (no cost) may be newer than ours, e.g. from another app or a short walk. */
    @SuppressLint("MissingPermission")
    private static void cachedLocation(Context c) {
        if (Tracker.isPaused(c) || !Tracker.hasLocation(c)) return;
        try {
            Location l = Tasks.await(LocationServices.getFusedLocationProviderClient(c).getLastLocation(), 10, TimeUnit.SECONDS);
            if (l != null) Tracker.keep(c, l);
        } catch (Exception e) {
            // Send without.
        }
    }

    /**
     * One report to the server, now (blocks; not on the main thread). Returns "ok", "refused …" (don't retry) or
     * "failed …". Also used directly for a push's fresh fix, which can't wait for WorkManager.
     */
    static synchronized String send(Context c) {
        SharedPreferences p = Tracker.prefs(c);
        String url = p.getString("url", null);
        String token = p.getString("token", null);
        if (url == null || token == null) return "refused: off";
        boolean paused = Tracker.isPaused(c);
        String pending = p.getString("pending", null);
        String fcm = p.getString("fcm", null);
        String result;
        HttpURLConnection conn = null;
        try {
            JSONObject body = new JSONObject();
            if (!paused) {
                if (pending != null) body.put("fix", new JSONObject(pending));
                int battery = Tracker.battery(c);
                if (battery >= 0) body.put("battery", battery);
                body.put("charging", Tracker.charging(c));
                body.put("moving", Tracker.isMoving(c));
            }
            if (fcm != null && !fcm.equals(p.getString("sentFcm", null))) body.put("fcmToken", fcm);

            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            if (code == 200) {
                boolean serverPaused = false;
                try (InputStream in = conn.getInputStream()) {
                    serverPaused = new JSONObject(new String(in.readAllBytes(), StandardCharsets.UTF_8)).optBoolean("paused", false);
                }
                SharedPreferences.Editor e = p.edit().putLong("lastUploadAt", System.currentTimeMillis());
                if (fcm != null) e.putString("sentFcm", fcm);
                // Sent: forget it, unless a newer one came in meanwhile.
                if (pending != null && pending.equals(p.getString("pending", null))) e.remove("pending");
                e.apply();
                Stats.count(c, Stats.UPLOADS, 1);
                result = "ok";
                if (serverPaused != paused) Tracker.setPaused(c, serverPaused);
            } else if (code == 401) {
                // Replaced by another phone, or removed: stop for good on this one.
                result = "refused: this phone's token is no longer valid";
                Tracker.disable(c);
            } else if (code == 403 || code == 400) {
                result = "refused (" + code + ")";
                Stats.count(c, Stats.FAILED_UPLOADS, 1);
            } else {
                result = "failed (" + code + ")";
                Stats.count(c, Stats.FAILED_UPLOADS, 1);
            }
        } catch (Exception e) {
            result = "failed (no connection)";
            Stats.count(c, Stats.FAILED_UPLOADS, 1);
        } finally {
            if (conn != null) conn.disconnect();
        }
        p.edit().putLong("lastResultAt", System.currentTimeMillis()).putString("lastResult", result).apply();
        return result;
    }
}
