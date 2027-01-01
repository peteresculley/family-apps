package family.apps;

import android.content.Intent;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Lets the web page open one or two Tapo cameras full screen (two one above the other). Browsers can't play them, so
 * the phone plays them itself, the way the Tapo app does; the stream goes straight from the camera to the phone and
 * never touches the server.
 *
 * From JavaScript: Capacitor.Plugins.CameraPlayer.play({ cameras: [{ host: "192.168.1.20", name, slot }, …],
 * tapoHash: "<SHA-256 of the Tapo account's password, upper case hex>" }).
 * Optional `all`: every camera, in the same form; then swiping goes through each of them and both.
 * Optional, for the crying sign: `criesUrl`, the server's /api/sleep/cries, which the player asks, with the page's
 * sign-in cookie, when the site's live updates say something changed (with each camera's `slot`, 1 or 2). Optional
 * `childId`: the player also gets that child's sleep in progress from the same poll, and shows how long over the
 * pictures.
 *
 * (Before the Tapo protocol this was the RtspPlayer plugin; the page tells an APK that old to update.)
 */
@CapacitorPlugin(name = "CameraPlayer")
public class CameraPlayerPlugin extends Plugin {

    @PluginMethod
    public void play(PluginCall call) {
        Intent intent = new Intent(getActivity(), CameraPlayerActivity.class);
        try {
            if (!putCameras(intent, call.getArray("cameras"), CameraPlayerActivity.EXTRA_HOSTS, CameraPlayerActivity.EXTRA_NAMES, CameraPlayerActivity.EXTRA_SLOTS)) {
                call.reject("No cameras");
                return;
            }
        } catch (org.json.JSONException e) {
            call.reject("Bad camera list");
            return;
        } catch (IllegalArgumentException e) {
            call.reject(e.getMessage());
            return;
        }
        try {
            putCameras(intent, call.getArray("all"), CameraPlayerActivity.EXTRA_ALL_HOSTS, CameraPlayerActivity.EXTRA_ALL_NAMES, CameraPlayerActivity.EXTRA_ALL_SLOTS);
        } catch (org.json.JSONException | IllegalArgumentException e) {
            // The ones asked for are fine: just nothing to swipe to.
        }
        String hash = call.getString("tapoHash", "").trim();
        if (!hash.matches("[0-9A-Fa-f]{64}")) {
            call.reject("The Tapo password is not set");
            return;
        }
        intent.putExtra(CameraPlayerActivity.EXTRA_TAPO_HASH, hash.toUpperCase(java.util.Locale.ROOT));
        String criesUrl = call.getString("criesUrl", "");
        if (criesUrl.startsWith("https://") || criesUrl.startsWith("http://")) intent.putExtra(CameraPlayerActivity.EXTRA_CRIES_URL, criesUrl);
        Integer childId = call.getInt("childId");
        if (childId != null) intent.putExtra(CameraPlayerActivity.EXTRA_CHILD_ID, childId.intValue());
        getActivity().startActivity(intent);
        call.resolve();
    }

    /** Puts one or two cameras in the intent; false if there are none. */
    private static boolean putCameras(Intent intent, JSArray cameras, String hostsKey, String namesKey, String slotsKey) throws org.json.JSONException {
        if (cameras == null || cameras.length() == 0) return false;
        int n = Math.min(cameras.length(), 2);
        String[] hosts = new String[n];
        String[] names = new String[n];
        int[] slots = new int[n];
        for (int i = 0; i < n; i++) {
            JSObject c = JSObject.fromJSONObject(cameras.getJSONObject(i));
            hosts[i] = c.getString("host", "").trim();
            names[i] = c.getString("name", "Camera " + (i + 1));
            slots[i] = c.getInteger("slot", 0);
            // An IP address or a name, nothing else.
            if (!hosts[i].matches("(?i)[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?")) throw new IllegalArgumentException("Not a camera address: " + hosts[i]);
        }
        intent.putExtra(hostsKey, hosts).putExtra(namesKey, names).putExtra(slotsKey, slots);
        return true;
    }
}
