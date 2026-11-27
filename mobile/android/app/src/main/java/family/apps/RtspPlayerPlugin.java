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
 */
@CapacitorPlugin(name = "RtspPlayer")
public class RtspPlayerPlugin extends Plugin {

    @PluginMethod
    public void play(PluginCall call) {
        String[] urls;
        String[] names;
        JSArray cameras = call.getArray("cameras");
        try {
            if (cameras != null && cameras.length() > 0) {
                int n = Math.min(cameras.length(), 2);
                urls = new String[n];
                names = new String[n];
                for (int i = 0; i < n; i++) {
                    JSObject c = JSObject.fromJSONObject(cameras.getJSONObject(i));
                    urls[i] = c.getString("url", "").trim();
                    names[i] = c.getString("name", "Camera " + (i + 1));
                }
            } else {
                urls = new String[] { call.getString("url", "").trim() };
                names = new String[] { null };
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
            .putExtra(RtspPlayerActivity.EXTRA_NAMES, names);
        getActivity().startActivity(intent);
        call.resolve();
    }
}
