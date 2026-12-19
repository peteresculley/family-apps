package family.apps;

import android.content.Intent;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Lets the web page open one or two RTSP camera streams full screen (two one above the other). Browsers can't play RTSP, so the phone plays it
 * itself; the stream goes straight from the camera to the phone and never touches the server.
 *
 * From JavaScript: Capacitor.Plugins.RtspPlayer.play({ url: "rtsp://user:pass@192.168.1.20:554/stream1" }), or for
 * several: play({ url: first, cameras: [{ url, name }, { url, name }] }). Older APKs only read `url`.
 * Optional, for the crying sign: each camera's `slot` (1 or 2) and `criesUrl`, the server's /api/sleep/cries, which
 * the player asks, with the page's sign-in cookie, when the site's live updates say something changed. Older APKs ignore them. Optional `childId`: the
 * player also gets that child's sleep in progress from the same poll, and shows how long over the pictures.
 * Optional `tapoPassword` (the Tapo account's password): play each camera over the Tapo app's own protocol
 * (TapoDataSource) instead of RTSP. Older APKs ignore it; `features()` says whether this one can ({tapo: true}).
 */
@CapacitorPlugin(name = "RtspPlayer")
public class RtspPlayerPlugin extends Plugin {

    @PluginMethod
    public void play(PluginCall call) {
        String[] urls;
        String[] names;
        int[] slots;
        JSArray cameras = call.getArray("cameras");
        try {
            if (cameras != null && cameras.length() > 0) {
                int n = Math.min(cameras.length(), 2);
                urls = new String[n];
                names = new String[n];
                slots = new int[n];
                for (int i = 0; i < n; i++) {
                    JSObject c = JSObject.fromJSONObject(cameras.getJSONObject(i));
                    urls[i] = c.getString("url", "").trim();
                    names[i] = c.getString("name", "Camera " + (i + 1));
                    slots[i] = c.getInteger("slot", 0);
                }
            } else {
                urls = new String[] { call.getString("url", "").trim() };
                names = new String[] { null };
                slots = new int[] { 0 };
            }
        } catch (org.json.JSONException e) {
            call.reject("Bad camera list");
            return;
        }
        for (String url : urls) {
            if (!url.toLowerCase().startsWith("rtsp://")) {
                call.reject("The camera address must start with rtsp://");
                return;
            }
        }
        Intent intent = new Intent(getActivity(), RtspPlayerActivity.class)
            .putExtra(RtspPlayerActivity.EXTRA_URLS, urls)
            .putExtra(RtspPlayerActivity.EXTRA_NAMES, names)
            .putExtra(RtspPlayerActivity.EXTRA_SLOTS, slots);
        String criesUrl = call.getString("criesUrl", "");
        if (criesUrl.startsWith("https://") || criesUrl.startsWith("http://")) intent.putExtra(RtspPlayerActivity.EXTRA_CRIES_URL, criesUrl);
        String tapoPassword = call.getString("tapoPassword", "");
        if (!tapoPassword.isEmpty()) intent.putExtra(RtspPlayerActivity.EXTRA_TAPO_PASSWORD, tapoPassword);
        Integer childId = call.getInt("childId");
        if (childId != null) intent.putExtra(RtspPlayerActivity.EXTRA_CHILD_ID, childId.intValue());
        getActivity().startActivity(intent);
        call.resolve();
    }

    /** What this APK's player can do beyond RTSP, for the page (older APKs reject the call). */
    @PluginMethod
    public void features(PluginCall call) {
        JSObject result = new JSObject();
        result.put("tapo", true);
        call.resolve(result);
    }
}
