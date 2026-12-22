package family.apps.location;

import android.content.Context;
import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

/**
 * Pushes from the server (worker/src/fcm.ts), which never carry a location:
 *   refresh  someone opened the map: one fresh fix, sent at once (a high-priority push gives us a few seconds)
 *   pause    sharing was paused (maybe from a browser): stop
 *   resume   start again
 */
public class PushService extends FirebaseMessagingService {

    @Override
    public void onNewToken(@NonNull String token) {
        Tracker.setPushToken(getApplicationContext(), token);
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Context c = getApplicationContext();
        if (!Tracker.isOn(c)) return;
        Stats.count(c, Stats.PUSHES, 1);
        String type = message.getData().get("type");
        if ("refresh".equals(type)) {
            // Runs on a background thread, with about 20 s. Without a fix it still says the phone is there.
            Tracker.freshFix(c);
            if (!UploadWorker.send(c).equals("ok")) UploadWorker.enqueue(c, 0);
        } else if ("pause".equals(type)) {
            Tracker.setPaused(c, true);
        } else if ("resume".equals(type)) {
            Tracker.setPaused(c, false);
        }
    }
}
