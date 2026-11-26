package family.apps;

import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.annotation.OptIn;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.rtsp.RtspMediaSource;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

/** Plays one RTSP stream full screen, with sound, keeping the screen on. Back closes it. */
@OptIn(markerClass = UnstableApi.class)
public class RtspPlayerActivity extends AppCompatActivity {

    static final String EXTRA_URL = "url";

    private PlayerView playerView;
    private TextView status;
    private ExoPlayer player;
    private String url;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        url = getIntent().getStringExtra(EXTRA_URL);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        playerView = new PlayerView(this);
        playerView.setUseController(false);
        playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        playerView.setKeepScreenOn(true);
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        status = new TextView(this);
        status.setTextColor(Color.WHITE);
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        status.setGravity(Gravity.CENTER);
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        status.setPadding(pad, pad, pad, pad);
        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        root.setOnClickListener((v) -> {
            if (player == null || player.getPlayerError() != null || player.getPlaybackState() == Player.STATE_ENDED) restart();
        });
        setContentView(root);

        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), root);
        bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsetsCompat.Type.systemBars());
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

    private void restart() {
        stop();
        start();
    }

    private void start() {
        showStatus("Connecting to the camera…");
        // Small buffers: this is a live view, so being close to real time matters more than smoothness.
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder().setBufferDurationsMs(500, 2000, 250, 250).build();
        player = new ExoPlayer.Builder(this).setLoadControl(loadControl).build();
        // Tries UDP first and switches to TCP by itself if no packets arrive.
        player.setMediaSource(new RtspMediaSource.Factory().createMediaSource(MediaItem.fromUri(Uri.parse(url))));
        player.addListener(
            new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int state) {
                    if (state == Player.STATE_READY) showStatus(null);
                    else if (state == Player.STATE_BUFFERING) showStatus("Connecting to the camera…");
                    else if (state == Player.STATE_ENDED) showStatus("The stream ended.\nTap to reconnect.");
                }

                @Override
                public void onPlayerError(PlaybackException error) {
                    showStatus(
                        "Can't play the camera.\nIs this phone on the home Wi-Fi, and is the address right?\n\n" +
                        error.getErrorCodeName() +
                        "\n\nTap to try again."
                    );
                }
            }
        );
        playerView.setPlayer(player);
        player.setPlayWhenReady(true);
        player.prepare();
    }

    private void stop() {
        if (player == null) return;
        playerView.setPlayer(null);
        player.release();
        player = null;
    }

    private void showStatus(String text) {
        status.setText(text);
        status.setVisibility(text == null ? TextView.GONE : TextView.VISIBLE);
    }
}
