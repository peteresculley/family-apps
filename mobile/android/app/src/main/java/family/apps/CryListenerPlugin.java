package family.apps;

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
import org.json.JSONException;

/**
 * The web page's side of CryListenerService (Sleep app only):
 *   status()                → { available, on, access, recent: [{ at, title, text, status }] }
 *   enable({ url, token })  → stores the server's /api/sleep/cries and this person's cry token
 *   disable()               → forgets them (the page also deletes the token on the server)
 *   openAccessSettings()    → Android's notification access list, to switch this app on
 *   openAppInfo()           → this app's settings page ("Allow restricted settings", for sideloaded apps)
 * Keep these signatures stable: installed APKs only change when someone reinstalls.
 */
@CapacitorPlugin(name = "CryListener")
public class CryListenerPlugin extends Plugin {

    private boolean available() {
        return getContext().getResources().getBoolean(R.bool.cry_listener);
    }

    @PluginMethod
    public void status(PluginCall call) {
        SharedPreferences p = CryListenerService.prefs(getContext());
        JSObject r = new JSObject();
        r.put("available", available());
        r.put("on", p.getString("token", null) != null);
        r.put("access", CryListenerService.hasAccess(getContext()));
        try {
            r.put("recent", new JSArray(p.getString("recent", "[]")));
        } catch (JSONException e) {
            r.put("recent", new JSArray());
        }
        call.resolve(r);
    }

    @PluginMethod
    public void enable(PluginCall call) {
        String url = call.getString("url", "");
        String token = call.getString("token", "");
        if (!available()) {
            call.reject("Only the Sleep app can do this");
            return;
        }
        if (!(url.startsWith("https://") || url.startsWith("http://")) || token.isEmpty()) {
            call.reject("Bad address or token");
            return;
        }
        CryListenerService.prefs(getContext()).edit().putString("url", url).putString("token", token).apply();
        call.resolve();
    }

    @PluginMethod
    public void disable(PluginCall call) {
        CryListenerService.prefs(getContext()).edit().remove("url").remove("token").apply();
        call.resolve();
    }

    @PluginMethod
    public void openAccessSettings(PluginCall call) {
        open(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS), call);
    }

    @PluginMethod
    public void openAppInfo(PluginCall call) {
        open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName())), call);
    }

    private void open(Intent intent, PluginCall call) {
        try {
            getActivity().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.resolve();
        } catch (Exception e) {
            call.reject("Couldn't open Android settings");
        }
    }
}
