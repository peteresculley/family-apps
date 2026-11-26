package family.apps;

import android.content.Intent;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Lets the web page open an RTSP camera stream full screen. Browsers can't play RTSP, so the phone plays it
 * itself; the stream goes straight from the camera to the phone and never touches the server.
 *
 * From JavaScript: Capacitor.Plugins.RtspPlayer.play({ url: "rtsp://user:pass@192.168.1.20:554/stream1" })
 */
@CapacitorPlugin(name = "RtspPlayer")
public class RtspPlayerPlugin extends Plugin {

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url", "").trim();
        if (!url.toLowerCase().startsWith("rtsp://")) {
            call.reject("The camera address must start with rtsp://");
            return;
        }
        Intent intent = new Intent(getActivity(), RtspPlayerActivity.class).putExtra(RtspPlayerActivity.EXTRA_URL, url);
        getActivity().startActivity(intent);
        call.resolve();
    }
}
