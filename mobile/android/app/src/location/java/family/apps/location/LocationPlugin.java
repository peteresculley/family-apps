package family.apps.location;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.provider.Settings;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;

/**
 * The web page's side of the location sharing (web/family/src/phone.ts), Family app only. The page sets it up; all
 * tracking is native (Tracker), so it goes on with the app closed.
 *   status()                → { on, paused, moving, location, background, activity, batteryUnrestricted, push,
 *                               lastFix, lastUpload, stats }
 *   enable({ url, token })  → stores the server's /api/location/report and this person's phone token, starts
 *   disable()               → forgets them and stops (the page also removes the token on the server)
 *   setPaused({ paused })
 *   requestLocation() / requestBackground() / requestActivity()   → Android's permission prompts (or its settings)
 *   openBatterySettings()   → Android's "let it run in the background" prompt
 *   openAppSettings()
 *   sendNow()               → a fresh fix, uploaded at once
 * Every method that changes something answers with status(). Keep the signatures stable: installed APKs only change
 * when someone reinstalls.
 */
@CapacitorPlugin(
    name = "Location",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION }),
        @Permission(alias = "background", strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION }),
        @Permission(alias = "activity", strings = { Manifest.permission.ACTIVITY_RECOGNITION }),
    }
)
public class LocationPlugin extends Plugin {

    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        // The app opened: put back anything Android dropped.
        Tracker.ensureRunning(getContext());
    }

    private JSObject status() {
        Context c = getContext();
        SharedPreferences p = Tracker.prefs(c);
        JSObject r = new JSObject();
        r.put("on", Tracker.isOn(c));
        r.put("paused", Tracker.isPaused(c));
        boolean moving = Tracker.isMoving(c);
        r.put("moving", moving);
        r.put(
            "location",
            Tracker.has(c, Manifest.permission.ACCESS_FINE_LOCATION) ? "precise" : Tracker.has(c, Manifest.permission.ACCESS_COARSE_LOCATION) ? "approximate" : "none"
        );
        r.put("background", Tracker.has(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION));
        r.put("activity", Tracker.has(c, Manifest.permission.ACTIVITY_RECOGNITION));
        r.put("batteryUnrestricted", Tracker.batteryUnrestricted(c));
        r.put("push", p.getString("fcm", null) != null);
        if (p.contains("lastFixAt")) {
            r.put("lastFix", new JSObject().put("at", p.getLong("lastFixAt", 0)).put("accuracy", p.getFloat("lastFixAccuracy", 0)));
        } else r.put("lastFix", JSObject.NULL);
        if (p.contains("lastResultAt")) {
            r.put("lastUpload", new JSObject().put("at", p.getLong("lastResultAt", 0)).put("result", p.getString("lastResult", "")));
        } else r.put("lastUpload", JSObject.NULL);
        long movingNow = moving ? System.currentTimeMillis() - p.getLong("movingSince", System.currentTimeMillis()) : 0;
        try {
            r.put("stats", new JSArray(Stats.list(c, movingNow).toString()));
        } catch (JSONException e) {
            r.put("stats", new JSArray());
        }
        return r;
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(status());
    }

    @PluginMethod
    public void enable(PluginCall call) {
        String url = call.getString("url", "");
        String token = call.getString("token", "");
        if (!(url.startsWith("https://") || url.startsWith("http://")) || token.isEmpty()) {
            call.reject("Bad address or token");
            return;
        }
        Tracker.enable(getContext(), url, token);
        call.resolve(status());
    }

    @PluginMethod
    public void disable(PluginCall call) {
        Tracker.disable(getContext());
        call.resolve(status());
    }

    @PluginMethod
    public void setPaused(PluginCall call) {
        Tracker.setPaused(getContext(), Boolean.TRUE.equals(call.getBoolean("paused", false)));
        call.resolve(status());
    }

    @PluginMethod
    public void requestLocation(PluginCall call) {
        requestPermissionForAlias("location", call, "afterPermission");
    }

    @PluginMethod
    public void requestBackground(PluginCall call) {
        // Android 11+ shows no prompt for this: it opens the app's location settings ("Allow all the time").
        requestPermissionForAlias("background", call, "afterPermission");
    }

    @PluginMethod
    public void requestActivity(PluginCall call) {
        requestPermissionForAlias("activity", call, "afterPermission");
    }

    /** Granted: (re)start with it. Refused (Android no longer asks after two refusals): the app's settings instead. */
    @PermissionCallback
    private void afterPermission(PluginCall call) {
        String method = call.getMethodName();
        String needed = method.equals("requestBackground")
            ? Manifest.permission.ACCESS_BACKGROUND_LOCATION
            : method.equals("requestActivity") ? Manifest.permission.ACTIVITY_RECOGNITION : Manifest.permission.ACCESS_FINE_LOCATION;
        if (Tracker.has(getContext(), needed)) Tracker.start(getContext());
        else openAppInfo();
        call.resolve(status());
    }

    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        try {
            open(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName())));
        } catch (Exception e) {
            open(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
        call.resolve();
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        openAppInfo();
        call.resolve();
    }

    @PluginMethod
    public void sendNow(PluginCall call) {
        Context c = getContext().getApplicationContext();
        worker.execute(() -> {
            Tracker.freshFix(c);
            String result = UploadWorker.send(c);
            if (result.startsWith("failed")) UploadWorker.enqueue(c, 0);
            call.resolve(status());
        });
    }

    private void openAppInfo() {
        open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName())));
    }

    private void open(Intent intent) {
        getActivity().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }
}
