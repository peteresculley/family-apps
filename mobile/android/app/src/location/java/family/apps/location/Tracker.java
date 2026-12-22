package family.apps.location;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.Location;
import android.os.BatteryManager;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.content.ContextCompat;
import com.google.android.gms.location.ActivityRecognition;
import com.google.android.gms.location.ActivityTransition;
import com.google.android.gms.location.ActivityTransitionRequest;
import com.google.android.gms.location.CurrentLocationRequest;
import com.google.android.gms.location.DetectedActivity;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingRequest;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Sharing this phone's location, saving battery above all:
 *
 *   still   no location updates at all. Two things wake it: Android's activity recognition saying the phone started
 *           moving (or stopped being still), or leaving a geofence around where it stopped.
 *   moving  fused location, balanced power (Wi-Fi and cell, GPS rarely), every 3 minutes at most, only after 50 m,
 *           delivered in batches. Android delivers background fixes only a few times an hour anyway. Back to still on
 *           activity recognition's word, or when no fix came for STILL_AFTER_MS (the 50 m filter held them all back).
 *
 * Only the newest fix is kept for upload (the server keeps no history), sent at most every UPLOAD_EVERY_MS
 * (UploadWorker). A heartbeat every 45 minutes says the phone is there, so "still" differs from "offline". Someone
 * opening the map sends a push (PushService) for one fresh fix. No foreground service, no persistent notification.
 *
 * Everything is in SharedPreferences: the app's process comes and goes, and Play services calls us by PendingIntent.
 */
public final class Tracker {

    private static final String TAG = "FamilyLocation";
    static final long INTERVAL_MS = 3 * 60_000;
    static final long UPLOAD_EVERY_MS = 5 * 60_000;
    static final long STILL_AFTER_MS = 12 * 60_000;
    private static final float MIN_DISTANCE_M = 50;
    private static final float GEOFENCE_MIN_RADIUS_M = 150;

    static final String ACTION_FIXES = "family.apps.location.FIXES";
    static final String ACTION_TRANSITION = "family.apps.location.TRANSITION";
    static final String ACTION_GEOFENCE = "family.apps.location.GEOFENCE";

    private Tracker() {}

    static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences("location", Context.MODE_PRIVATE);
    }

    // ---------- state ----------

    /** Has the server's address and this person's phone token. */
    static boolean isOn(Context c) {
        SharedPreferences p = prefs(c);
        return p.getString("url", null) != null && p.getString("token", null) != null;
    }

    static boolean isPaused(Context c) {
        return prefs(c).getBoolean("paused", false);
    }

    static boolean isMoving(Context c) {
        return prefs(c).getBoolean("moving", false);
    }

    static boolean has(Context c, String permission) {
        return ContextCompat.checkSelfPermission(c, permission) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasLocation(Context c) {
        return has(c, Manifest.permission.ACCESS_FINE_LOCATION) || has(c, Manifest.permission.ACCESS_COARSE_LOCATION);
    }

    static boolean batteryUnrestricted(Context c) {
        PowerManager pm = c.getSystemService(PowerManager.class);
        return pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName());
    }

    /** Percent, or -1. */
    static int battery(Context c) {
        BatteryManager bm = c.getSystemService(BatteryManager.class);
        return bm == null ? -1 : bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
    }

    static boolean charging(Context c) {
        BatteryManager bm = c.getSystemService(BatteryManager.class);
        return bm != null && bm.isCharging();
    }

    // ---------- turning on and off ----------

    static void enable(Context c, String url, String token) {
        prefs(c).edit().putString("url", url).putString("token", token).putBoolean("paused", false).remove("sentFcm").apply();
        start(c);
        UploadWorker.enqueue(c, 0);
    }

    /** Forgets the server and stops everything. */
    static void disable(Context c) {
        stopTracking(c);
        UploadWorker.cancelAll(c);
        prefs(c).edit().remove("url").remove("token").remove("paused").remove("pending").remove("sentFcm").apply();
    }

    static void setPaused(Context c, boolean paused) {
        if (paused == isPaused(c)) return;
        prefs(c).edit().putBoolean("paused", paused).apply();
        if (paused) {
            stopTracking(c);
            prefs(c).edit().remove("pending").apply();
            // The heartbeat goes on (without a location), so the phone hears of a resume even if a push gets lost.
            UploadWorker.scheduleHeartbeat(c);
        } else {
            start(c);
            UploadWorker.enqueue(c, 0);
        }
    }

    /** From scratch, in moving mode (after enabling, a resume or a restart): it drops to still once nothing changes. */
    static void start(Context c) {
        if (!isOn(c)) return;
        UploadWorker.scheduleHeartbeat(c);
        refreshPushToken(c);
        if (isPaused(c) || !hasLocation(c)) return;
        registerTransitions(c);
        prefs(c).edit().putBoolean("moving", false).apply();
        goMoving(c);
    }

    /** When the app opens: puts back whatever Android may have dropped, without changing mode. */
    static void ensureRunning(Context c) {
        if (!isOn(c)) return;
        UploadWorker.scheduleHeartbeat(c);
        refreshPushToken(c);
        if (isPaused(c) || !hasLocation(c)) return;
        registerTransitions(c);
        if (isMoving(c)) requestUpdates(c);
        else addGeofenceFromAnchor(c);
    }

    private static void stopTracking(Context c) {
        if (isMoving(c)) Stats.movingTime(c, System.currentTimeMillis() - prefs(c).getLong("movingSince", System.currentTimeMillis()));
        prefs(c).edit().putBoolean("moving", false).apply();
        FusedLocationProviderClient fused = LocationServices.getFusedLocationProviderClient(c);
        fused.removeLocationUpdates(pending(c, ACTION_FIXES));
        LocationServices.getGeofencingClient(c).removeGeofences(pending(c, ACTION_GEOFENCE));
        try {
            ActivityRecognition.getClient(c).removeActivityTransitionUpdates(pending(c, ACTION_TRANSITION));
        } catch (SecurityException e) {
            // Permission gone: nothing registered.
        }
        UploadWorker.cancelStillCheck(c);
    }

    // ---------- moving and still ----------

    static void goMoving(Context c) {
        if (!isOn(c) || isPaused(c)) return;
        if (isMoving(c)) {
            UploadWorker.scheduleStillCheck(c);
            return;
        }
        long now = System.currentTimeMillis();
        prefs(c).edit().putBoolean("moving", true).putLong("movingSince", now).putLong("lastFixDeliveredAt", now).apply();
        LocationServices.getGeofencingClient(c).removeGeofences(pending(c, ACTION_GEOFENCE));
        requestUpdates(c);
        UploadWorker.scheduleStillCheck(c);
        UploadWorker.enqueueSoon(c);
    }

    /** `done` runs when finished (receivers wait for it). */
    @SuppressLint("MissingPermission")
    static void goStill(Context c, Runnable done) {
        if (!isMoving(c)) {
            done.run();
            return;
        }
        long now = System.currentTimeMillis();
        Stats.movingTime(c, now - prefs(c).getLong("movingSince", now));
        prefs(c).edit().putBoolean("moving", false).apply();
        FusedLocationProviderClient fused = LocationServices.getFusedLocationProviderClient(c);
        fused.removeLocationUpdates(pending(c, ACTION_FIXES));
        UploadWorker.cancelStillCheck(c);
        if (!hasLocation(c)) {
            done.run();
            return;
        }
        // Where it stopped: the cached location costs nothing. The geofence around it wakes us when it's left.
        fused.getLastLocation()
            .addOnSuccessListener(loc -> {
                if (loc != null) {
                    keep(c, loc);
                    prefs(c).edit()
                        .putString("anchorLat", Double.toString(loc.getLatitude()))
                        .putString("anchorLng", Double.toString(loc.getLongitude()))
                        .putFloat("anchorRadius", Math.max(GEOFENCE_MIN_RADIUS_M, loc.getAccuracy() * 2))
                        .apply();
                    addGeofenceFromAnchor(c);
                }
                UploadWorker.enqueue(c, 0);
                done.run();
            })
            .addOnFailureListener(e -> {
                UploadWorker.enqueue(c, 0);
                done.run();
            });
    }

    /** From the still check: no fix for a while means the 50 m filter held them all back, so it isn't going anywhere. */
    static void checkStill(Context c, Runnable done) {
        long last = prefs(c).getLong("lastFixDeliveredAt", 0);
        if (isMoving(c) && System.currentTimeMillis() - last >= STILL_AFTER_MS - 60_000) goStill(c, done);
        else {
            if (isMoving(c)) UploadWorker.scheduleStillCheck(c);
            done.run();
        }
    }

    static void onFixes(Context c, List<Location> fixes) {
        if (fixes.isEmpty() || !isOn(c) || isPaused(c)) return;
        Stats.count(c, Stats.FIXES, fixes.size());
        Location newest = fixes.get(0);
        for (Location l : fixes) if (l.getTime() > newest.getTime()) newest = l;
        keep(c, newest);
        prefs(c).edit().putLong("lastFixDeliveredAt", System.currentTimeMillis()).apply();
        UploadWorker.scheduleStillCheck(c);
        UploadWorker.enqueueSoon(c);
    }

    /** The newest fix, for the next upload; an older one doesn't replace it. */
    static synchronized void keep(Context c, Location l) {
        SharedPreferences p = prefs(c);
        if (l.getTime() <= p.getLong("lastFixAt", 0)) return;
        String json = "{\"lat\":" + l.getLatitude() + ",\"lng\":" + l.getLongitude() + ",\"accuracy\":" + l.getAccuracy() + ",\"at\":" + l.getTime() + "}";
        p.edit().putString("pending", json).putLong("lastFixAt", l.getTime()).putFloat("lastFixAccuracy", l.getAccuracy()).apply();
    }

    /** One fresh fix now (someone opened the map, or "Send my location now"). Blocks for up to ~12 s; call off the main thread. */
    @SuppressLint("MissingPermission")
    static boolean freshFix(Context c) {
        if (!isOn(c) || isPaused(c) || !hasLocation(c)) return false;
        CurrentLocationRequest req = new CurrentLocationRequest.Builder()
            .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
            .setDurationMillis(10_000)
            .setMaxUpdateAgeMillis(30_000)
            .build();
        try {
            Location l = Tasks.await(LocationServices.getFusedLocationProviderClient(c).getCurrentLocation(req, null), 12, TimeUnit.SECONDS);
            if (l == null) return false;
            Stats.count(c, Stats.FIXES, 1);
            keep(c, l);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "no fresh fix: " + e.getClass().getSimpleName());
            return false;
        }
    }

    // ---------- Play services registrations ----------

    @SuppressLint("MissingPermission")
    private static void requestUpdates(Context c) {
        LocationRequest req = new LocationRequest.Builder(Priority.PRIORITY_BALANCED_POWER_ACCURACY, INTERVAL_MS)
            .setMinUpdateIntervalMillis(60_000)
            .setMinUpdateDistanceMeters(MIN_DISTANCE_M)
            // Batches: the phone wakes us at most every 6 minutes with what it has.
            .setMaxUpdateDelayMillis(2 * INTERVAL_MS)
            .build();
        try {
            LocationServices.getFusedLocationProviderClient(c).requestLocationUpdates(req, pending(c, ACTION_FIXES));
        } catch (SecurityException e) {
            Log.w(TAG, "no location permission");
        }
    }

    private static void registerTransitions(Context c) {
        if (!has(c, Manifest.permission.ACTIVITY_RECOGNITION)) return;
        List<ActivityTransition> list = new ArrayList<>();
        list.add(transition(DetectedActivity.STILL, ActivityTransition.ACTIVITY_TRANSITION_ENTER));
        list.add(transition(DetectedActivity.STILL, ActivityTransition.ACTIVITY_TRANSITION_EXIT));
        for (int type : new int[] { DetectedActivity.WALKING, DetectedActivity.RUNNING, DetectedActivity.ON_BICYCLE, DetectedActivity.IN_VEHICLE }) {
            list.add(transition(type, ActivityTransition.ACTIVITY_TRANSITION_ENTER));
        }
        try {
            ActivityRecognition.getClient(c).requestActivityTransitionUpdates(new ActivityTransitionRequest(list), pending(c, ACTION_TRANSITION));
        } catch (SecurityException e) {
            Log.w(TAG, "no activity recognition permission");
        }
    }

    private static ActivityTransition transition(int activity, int kind) {
        return new ActivityTransition.Builder().setActivityType(activity).setActivityTransition(kind).build();
    }

    @SuppressLint("MissingPermission")
    private static void addGeofenceFromAnchor(Context c) {
        SharedPreferences p = prefs(c);
        String lat = p.getString("anchorLat", null);
        String lng = p.getString("anchorLng", null);
        if (lat == null || lng == null || !has(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION)) return;
        Geofence fence = new Geofence.Builder()
            .setRequestId("still")
            .setCircularRegion(Double.parseDouble(lat), Double.parseDouble(lng), p.getFloat("anchorRadius", GEOFENCE_MIN_RADIUS_M))
            .setExpirationDuration(Geofence.NEVER_EXPIRE)
            .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_EXIT)
            // Noticing a few minutes late is fine, and much cheaper.
            .setNotificationResponsiveness(3 * 60_000)
            .build();
        GeofencingRequest req = new GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(fence).build();
        try {
            LocationServices.getGeofencingClient(c).addGeofences(req, pending(c, ACTION_GEOFENCE));
        } catch (SecurityException e) {
            Log.w(TAG, "no permission for the geofence");
        }
    }

    private static PendingIntent pending(Context c, String action) {
        Intent i = new Intent(c, LocationReceiver.class).setAction(action);
        // Mutable: Play services adds the results to it.
        return PendingIntent.getBroadcast(c, action.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
    }

    // ---------- pushes ----------

    /** Firebase's token for this phone; sent with the next upload when it changed. Nothing when Firebase isn't set up. */
    static void refreshPushToken(Context c) {
        try {
            FirebaseMessaging.getInstance().getToken().addOnSuccessListener(t -> setPushToken(c, t));
        } catch (IllegalStateException e) {
            Log.i(TAG, "Firebase is not set up in this build: no pushes");
        }
    }

    static void setPushToken(Context c, String token) {
        if (token == null || token.equals(prefs(c).getString("fcm", null))) return;
        prefs(c).edit().putString("fcm", token).apply();
        if (isOn(c)) UploadWorker.enqueue(c, 0);
    }
}
