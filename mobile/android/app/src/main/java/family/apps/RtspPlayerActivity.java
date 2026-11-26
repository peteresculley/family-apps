package family.apps;

import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Rational;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.OptIn;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.rtsp.RtspMediaSource;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

/**
 * Plays one RTSP stream full screen, with sound, keeping the screen on.
 *
 * Minimize (the button, Back, or going home) shrinks it into a floating picture-in-picture window that keeps
 * playing while the phone is used for other things. The window's X, or the close button, ends it. It runs in its
 * own task (see AndroidManifest.xml), so the app's own page stays usable next to the floating window.
 */
@OptIn(markerClass = UnstableApi.class)
public class RtspPlayerActivity extends AppCompatActivity {

    static final String EXTRA_URL = "url";
    private static final long PIP_RETRY_MS = 5000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable retry = this::restart;
    private PlayerView playerView;
    private TextView status;
    private View buttons;
    private ExoPlayer player;
    private String url;
    private boolean pipSupported;
    private Rational aspect = new Rational(16, 9);
    private String statusText;
    private String statusPipText;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        url = getIntent().getStringExtra(EXTRA_URL);
        pipSupported = getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
        float density = getResources().getDisplayMetrics().density;

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        playerView = new PlayerView(this);
        playerView.setUseController(false);
        playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        playerView.setKeepScreenOn(true);
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        status = new TextView(this);
        status.setTextColor(Color.WHITE);
        status.setGravity(Gravity.CENTER);
        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        root.setOnClickListener((v) -> {
            if (player == null || player.getPlayerError() != null || player.getPlaybackState() == Player.STATE_ENDED) restart();
        });

        LinearLayout row = new LinearLayout(this);
        int margin = (int) (16 * density);
        if (pipSupported) row.addView(button(R.drawable.ic_camera_minimize, "Minimize", (v) -> minimize()), buttonParams(density, margin));
        row.addView(button(R.drawable.ic_camera_close, "Close", (v) -> finishAndRemoveTask()), buttonParams(density, margin));
        FrameLayout.LayoutParams rowParams = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END);
        rowParams.setMargins(0, margin, 0, 0);
        root.addView(row, rowParams);
        buttons = row;
        setContentView(root);
        showPipLayout(false);

        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), root);
        bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsetsCompat.Type.systemBars());

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (pipSupported) minimize();
                else finishAndRemoveTask();
            }
        });
        updatePipParams();
    }

    private ImageButton button(int icon, String label, View.OnClickListener onClick) {
        ImageButton b = new ImageButton(this);
        b.setImageResource(icon);
        b.setBackgroundResource(R.drawable.camera_button_bg);
        b.setContentDescription(label);
        b.setTooltipText(label);
        b.setOnClickListener(onClick);
        return b;
    }

    private LinearLayout.LayoutParams buttonParams(float density, int margin) {
        int size = (int) (48 * density);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(size, size);
        p.setMarginEnd(margin);
        return p;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String next = intent.getStringExtra(EXTRA_URL);
        if (next != null && !next.equals(url)) {
            url = next;
            if (player != null) restart();
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        start();
    }

    @Override
    protected void onStop() {
        super.onStop();
        stop();
    }

    // Android 12+ enters picture-in-picture by itself on going home (setAutoEnterEnabled); older ones need this.
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (pipSupported && Build.VERSION.SDK_INT < Build.VERSION_CODES.S && !isFinishing()) minimize();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPip, Configuration newConfig) {
        super.onPictureInPictureModeChanged(inPip, newConfig);
        showPipLayout(inPip);
        // Leaving picture-in-picture while stopped means the window's X was tapped (expanding keeps it started).
        if (!inPip && getLifecycle().getCurrentState() == Lifecycle.State.CREATED) finishAndRemoveTask();
    }

    private void minimize() {
        boolean ok = false;
        try {
            ok = enterPictureInPictureMode(pipParams());
        } catch (IllegalStateException e) {
            // Picture-in-picture is turned off for this app in Android's settings.
        }
        if (!ok) {
            Toast.makeText(this, "Turn on picture-in-picture for this app in Android settings to minimize the camera.", Toast.LENGTH_LONG).show();
        }
    }

    private PictureInPictureParams pipParams() {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(aspect);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) b.setAutoEnterEnabled(true);
        return b.build();
    }

    private void updatePipParams() {
        if (pipSupported) setPictureInPictureParams(pipParams());
    }

    private void showPipLayout(boolean inPip) {
        buttons.setVisibility(inPip ? View.GONE : View.VISIBLE);
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, inPip ? 11 : 16);
        int pad = (int) ((inPip ? 4 : 24) * getResources().getDisplayMetrics().density);
        status.setPadding(pad, pad, pad, pad);
        if (statusText != null) status.setText(inPip ? statusPipText : statusText);
        // A failed stream retries by itself in the small window, where it can't be tapped.
        if (inPip && player != null && player.getPlayerError() != null) handler.postDelayed(retry, PIP_RETRY_MS);
    }

    private void restart() {
        stop();
        start();
    }

    private void start() {
        handler.removeCallbacks(retry);
        showStatus("Connecting to the camera…", "Connecting…");
        // Small buffers: this is a live view, so being close to real time matters more than smoothness.
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder().setBufferDurationsMs(500, 2000, 250, 250).build();
        player = new ExoPlayer.Builder(this).setLoadControl(loadControl).build();
        // Tries UDP first and switches to TCP by itself if no packets arrive.
        player.setMediaSource(new RtspMediaSource.Factory().createMediaSource(MediaItem.fromUri(Uri.parse(url))));
        player.addListener(
            new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int state) {
                    if (state == Player.STATE_READY) showStatus(null, null);
                    else if (state == Player.STATE_BUFFERING) showStatus("Connecting to the camera…", "Connecting…");
                    else if (state == Player.STATE_ENDED) {
                        showStatus("The stream ended.\nTap to reconnect.", "Reconnecting…");
                        if (isInPictureInPictureMode()) handler.postDelayed(retry, PIP_RETRY_MS);
                    }
                }

                @Override
                public void onPlayerError(PlaybackException error) {
                    showStatus(
                        "Can't play the camera.\nIs this phone on the home Wi-Fi, and is the address right?\n\n" +
                        error.getErrorCodeName() +
                        "\n\nTap to try again.",
                        "Can't reach the camera.\nRetrying…"
                    );
                    if (isInPictureInPictureMode()) handler.postDelayed(retry, PIP_RETRY_MS);
                }

                @Override
                public void onVideoSizeChanged(VideoSize size) {
                    if (size.width == 0 || size.height == 0) return;
                    // Android only allows window shapes between 1:2.39 and 2.39:1.
                    float ratio = Math.max(1 / 2.39f, Math.min(2.39f, size.width * size.pixelWidthHeightRatio / size.height));
                    aspect = new Rational(Math.round(ratio * 1000), 1000);
                    updatePipParams();
                }
            }
        );
        playerView.setPlayer(player);
        player.setPlayWhenReady(true);
        player.prepare();
    }

    private void stop() {
        handler.removeCallbacks(retry);
        if (player == null) return;
        playerView.setPlayer(null);
        player.release();
        player = null;
    }

    /** text for full screen, pipText (shorter) for the small window; null hides it. */
    private void showStatus(String text, String pipText) {
        statusText = text;
        statusPipText = pipText;
        status.setText(isInPictureInPictureMode() ? pipText : text);
        status.setVisibility(text == null ? View.GONE : View.VISIBLE);
    }
}
