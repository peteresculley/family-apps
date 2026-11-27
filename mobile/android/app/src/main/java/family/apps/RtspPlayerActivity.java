package family.apps;

import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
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
 *
 * It's a baby monitor, so it must never look live when it isn't. A watchdog checks that new video frames keep
 * arriving: after STALE_MS without one, a red "NOT LIVE" sign covers the picture. It also reconnects by itself,
 * by throwing the whole player away and building a new one (the same as closing and reopening, which is what
 * reliably recovers a stream ExoPlayer has got stuck on), when frames stop, a connection doesn't produce a
 * picture in time, or the player fails.
 */
@OptIn(markerClass = UnstableApi.class)
public class RtspPlayerActivity extends AppCompatActivity {

    static final String EXTRA_URL = "url";
    /** No new frame for this long → the red sign. */
    private static final long STALE_MS = 2000;
    /** A stream that was playing and has had no frame for this long gets a fresh connection. */
    private static final long STALL_RESTART_MS = 3000;
    /** A new connection that hasn't shown a picture after this long is given up and retried. */
    private static final long CONNECT_TIMEOUT_MS = 10000;
    /** After a player error, wait this long before reconnecting. */
    private static final long ERROR_RETRY_MS = 2000;
    private static final long TICK_MS = 250;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable tick = this::tick;
    private PlayerView playerView;
    private LinearLayout alert;
    private TextView alertTitle;
    private TextView alertText;
    private View buttons;
    private ExoPlayer player;
    private String url;
    private boolean pipSupported;
    private Rational aspect = new Rational(16, 9);

    // Watchdog state, in SystemClock.elapsedRealtime() ms. lastFrameAt is written on the playback thread.
    private volatile long lastFrameAt;
    /** The last frame shown, or when the camera was opened if none yet. */
    private long lastPictureAt;
    private long attemptStartedAt;
    private long errorAt;
    private String errorName;
    /** Connection attempts since the picture was last live. */
    private int attempts;
    /** RTP over TCP (interleaved on the RTSP connection) or UDP. Flipped after an attempt that shows nothing. */
    private boolean useTcp = true;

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

        alert = new LinearLayout(this);
        alert.setOrientation(LinearLayout.VERTICAL);
        alert.setGravity(Gravity.CENTER);
        GradientDrawable red = new GradientDrawable();
        red.setColor(Color.rgb(0xD0, 0x10, 0x10));
        red.setStroke((int) (3 * density), Color.WHITE);
        red.setCornerRadius(12 * density);
        alert.setBackground(red);
        alertTitle = new TextView(this);
        alertTitle.setText("NOT LIVE");
        alertTitle.setTextColor(Color.WHITE);
        alertTitle.setTypeface(Typeface.DEFAULT_BOLD);
        alertTitle.setGravity(Gravity.CENTER);
        alert.addView(alertTitle);
        alertText = new TextView(this);
        alertText.setTextColor(Color.WHITE);
        alertText.setGravity(Gravity.CENTER);
        alert.addView(alertText);
        alert.setVisibility(View.GONE);
        root.addView(alert, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        // Tapping while it's not live reconnects straight away.
        root.setOnClickListener((v) -> {
            if (alert.getVisibility() == View.VISIBLE) {
                attempts = 0;
                restart();
            }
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
            if (player != null) {
                attempts = 0;
                restart();
            }
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        lastPictureAt = SystemClock.elapsedRealtime();
        attempts = 0;
        start();
        handler.post(tick);
    }

    @Override
    protected void onStop() {
        super.onStop();
        handler.removeCallbacks(tick);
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
        float density = getResources().getDisplayMetrics().density;
        alertTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, inPip ? 20 : 44);
        alertText.setTextSize(TypedValue.COMPLEX_UNIT_SP, inPip ? 11 : 17);
        int pad = (int) ((inPip ? 4 : 20) * density);
        alert.setPadding(pad, pad, pad, pad);
        FrameLayout.LayoutParams p = (FrameLayout.LayoutParams) alert.getLayoutParams();
        int margin = inPip ? 0 : (int) (24 * density);
        p.setMargins(margin, 0, margin, 0);
        alert.setLayoutParams(p);
        updateAlert(SystemClock.elapsedRealtime());
    }

    /** Every TICK_MS while started: shows or hides the red sign, and reconnects when the stream is stuck. */
    private void tick() {
        long now = SystemClock.elapsedRealtime();
        if (lastFrameAt > lastPictureAt) {
            lastPictureAt = lastFrameAt;
            attempts = 0;
        }
        boolean gotFrame = lastFrameAt >= attemptStartedAt;
        if (errorAt > 0 ? now - errorAt >= ERROR_RETRY_MS
            : gotFrame ? now - lastFrameAt >= STALL_RESTART_MS
            : now - attemptStartedAt >= CONNECT_TIMEOUT_MS) {
            // An attempt that never showed a picture may be using a transport this camera doesn't like.
            if (!gotFrame) useTcp = !useTcp;
            restart();
        }
        updateAlert(now);
        handler.postDelayed(tick, TICK_MS);
    }

    private void updateAlert(long now) {
        long stale = now - lastPictureAt;
        if (stale < STALE_MS || player == null) {
            alert.setVisibility(View.GONE);
            return;
        }
        boolean inPip = isInPictureInPictureMode();
        String age = "No new picture for " + ago(stale);
        String state;
        if (errorAt > 0) {
            state = inPip ? "Can't reach the camera" : "Can't reach the camera (" + errorName + ").\nIs this phone on the home Wi-Fi, and is the address right?";
        } else {
            state = "Reconnecting" + (attempts > 1 ? " (try " + attempts + ")" : "") + "…";
        }
        alertText.setText(inPip ? age + "\n" + state : age + "\n" + state + "\n\nTap to reconnect now");
        alert.setVisibility(View.VISIBLE);
    }

    private static String ago(long ms) {
        long s = ms / 1000;
        if (s < 60) return s + " s";
        if (s < 3600) return (s / 60) + " min " + (s % 60) + " s";
        return (s / 3600) + " h " + (s / 60 % 60) + " min";
    }

    private void restart() {
        stop();
        start();
    }

    private void start() {
        attempts++;
        attemptStartedAt = SystemClock.elapsedRealtime();
        errorAt = 0;
        errorName = null;
        // Small buffers: this is a live view, so being close to real time matters more than smoothness.
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder().setBufferDurationsMs(500, 2000, 250, 250).build();
        player = new ExoPlayer.Builder(this).setLoadControl(loadControl).build();
        // UDP mode switches to TCP by itself if no packets arrive, but only after a long wait, so TCP goes first.
        player.setMediaSource(new RtspMediaSource.Factory().setForceUseRtpTcp(useTcp).createMediaSource(MediaItem.fromUri(Uri.parse(url))));
        // Called on the playback thread for every frame that goes to the screen.
        player.setVideoFrameMetadataListener((presentationTimeUs, releaseTimeNs, format, mediaFormat) -> lastFrameAt = SystemClock.elapsedRealtime());
        player.addListener(
            new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int state) {
                    if (state == Player.STATE_ENDED) fail("STREAM_ENDED");
                }

                @Override
                public void onPlayerError(PlaybackException error) {
                    fail(error.getErrorCodeName());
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

    private void fail(String name) {
        if (errorAt > 0) return;
        errorAt = SystemClock.elapsedRealtime();
        errorName = name;
    }

    private void stop() {
        if (player == null) return;
        playerView.setPlayer(null);
        player.release();
        player = null;
    }
}
