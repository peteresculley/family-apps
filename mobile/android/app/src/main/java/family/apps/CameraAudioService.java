package family.apps;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

/**
 * Keeps the app running while the camera view is open, so its sound goes on with the screen off (a "media playback"
 * foreground service; without one, Android may freeze the app and cut its network). It plays nothing itself: the
 * players stay in CameraPlayerActivity, which starts this while it is on screen and stops it when it closes.
 * Its notification opens the cameras again, or stops them.
 */
public class CameraAudioService extends Service {

    private static final String CHANNEL = "cameras";
    private static final int NOTIFICATION_ID = 7301;

    private static final String EXTRA_MUTED = "muted";

    /** Also when it runs already, to change what the notification says. */
    static void start(Context ctx, boolean muted) {
        try {
            ctx.startForegroundService(new Intent(ctx, CameraAudioService.class).putExtra(EXTRA_MUTED, muted));
        } catch (RuntimeException e) {
            // Not allowed right now (the app isn't in front): the sound then stops with the screen, as before.
        }
    }

    static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, CameraAudioService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Cameras playing", NotificationManager.IMPORTANCE_LOW));
        int pi = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        Intent open = new Intent(this, CameraPlayerActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Intent stop = new Intent(this, CameraPlayerActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(CameraPlayerActivity.EXTRA_STOP, true);
        NotificationCompat.Builder n = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_crying)
            .setContentTitle("Cameras playing")
            .setContentText(
                intent != null && intent.getBooleanExtra(EXTRA_MUTED, false)
                    ? "Sound off. Close the cameras and open them again for sound."
                    : "The sound goes on with the screen off."
            )
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(PendingIntent.getActivity(this, 0, open, pi))
            .addAction(0, "Stop", PendingIntent.getActivity(this, 1, stop, pi));
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, n.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } catch (RuntimeException e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
