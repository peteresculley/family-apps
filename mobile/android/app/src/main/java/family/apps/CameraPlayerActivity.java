package family.apps;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Rational;
import android.util.TypedValue;
import android.view.DisplayCutout;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONObject;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.OptIn;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.ui.PlayerView;

/**
 * Plays one or two Tapo cameras full screen, with sound, keeping the screen on. Two are shown one above the other.
 *
 * The cameras are played the way the Tapo app plays them (TapoDataSource: port 8800, logged in with the Tapo
 * account's password hash, which the page gets from the server), at the smaller stream (1280×720). That stream can't
 * be paused, so the player plays a little faster while it is behind, and reconnects if it falls far behind.
 *
 * Minimize (the button, or going home) shrinks it into a floating picture-in-picture window that keeps
 * playing while the phone is used for other things, with both streams if two are open. Back, the close button, or
 * the window's X ends it. It runs in its own task (see AndroidManifest.xml), so the app's own page stays usable
 * next to the floating window.
 *
 * Full screen, each picture zooms by itself: pinch to zoom, drag to move a zoomed picture, double-tap to zoom in there
 * or, when zoomed, back out. The zoom is only for this viewing: it starts zoomed out, and goes back out for
 * picture-in-picture or when the camera view is opened again.
 *
 * Swiping left (the picture leaves on the left, the next comes in from the right) goes to the next view, right to the one
 * before, round and round: each of EXTRA_ALL_… alone, then both.
 * Not in picture-in-picture, and on a zoomed picture a drag moves the picture instead. A camera that is in the next
 * view too plays on without a gap (show()). With more than one view, the camera's name always shows.
 *
 * It's a baby monitor, so it must never look live when it isn't. Each stream has a watchdog that checks new video
 * frames keep arriving: after STALE_MS without one, a red "NOT LIVE" sign covers that picture. It also reconnects
 * by itself, by throwing the whole player away and building a new one (the same as closing and reopening, which is
 * what reliably recovers a stream ExoPlayer has got stuck on), when frames stop, a connection doesn't produce a
 * picture in time, or the player fails.
 *
 * Crying: while open (also as the floating window), it keeps a WebSocket to the server (/ws, with the app page's sign-in
 * cookie), like the web pages do. When that says something about crying or sleep changed, and whenever it (re)connects,
 * it asks for the cries reported since the last ask (GET criesUrl?since=). For each, a half-transparent sound sign
 * pulses over that camera's picture (every picture if the camera isn't known) for CRY_SHOW_MS, for whoever has the
 * phone's sound off. Without criesUrl (pages from before this), it doesn't ask.
 *
 * Screen off: the sound goes on (also from the floating window). While the camera view is open, CameraAudioService
 * keeps the app running, and when the screen turns off the streams simply play on, as they are (no reconnect: a gap
 * or a sound-only connection could lose the sound), their watchdogs following the sound's progress instead of frames,
 * which may stop being drawn. The players hold a Wi-Fi and CPU lock while playing.
 *
 * Sleeping time: with a childId, the same answer also says since when that child is asleep (asleepSince), and while
 * it is, the time asleep ("42m", "1h 02m", as in the app) shows once, just above the first picture (below the
 * phone's camera hole). In picture-in-picture it shows at the bottom right once the window is tapped: Android draws what
 * shows then and doesn't tell the app, so it is the icon of an action that does nothing.
 *
 * Woke up: while the youngest child is asleep (whichever child is chosen in the app), the answer has a wakeUp with that
 * sleep's id and the text for a button, which logs the wake-up. It is kept away from the bottom, where swiping up from the
 * edge pressed it: above the time with one camera, in the middle of the screen with two. In picture-in-picture it is an
 * action of the window instead (a crying baby at the bottom left, once the window is tapped). Either way
 * the cameras are then silent, also with the screen off, until they are closed or opened again from the app.
 *
 * How long it is watched, and how (full screen, floating window, screen off), is recorded for Usage.
 */
@OptIn(markerClass = UnstableApi.class)
public class CameraPlayerActivity extends AppCompatActivity {

    /** One or two cameras' addresses on the home network (IP addresses), with names of the same length. */
    static final String EXTRA_HOSTS = "hosts";
    static final String EXTRA_NAMES = "names";
    /** Each camera's slot on the server (1 or 2, 0 if not known), the same length as the hosts. */
    static final String EXTRA_SLOTS = "slots";
    /** The same three for every camera there is, to swipe through; none from a page from before that. */
    static final String EXTRA_ALL_HOSTS = "allHosts";
    static final String EXTRA_ALL_NAMES = "allNames";
    static final String EXTRA_ALL_SLOTS = "allSlots";
    /** The server's /api/sleep/cries. */
    static final String EXTRA_CRIES_URL = "criesUrl";
    /** The child whose sleeping time is shown; -1 for none. */
    static final String EXTRA_CHILD_ID = "childId";
    /** The Tapo account's password as the cameras check it (SHA-256, upper case hex). */
    static final String EXTRA_TAPO_HASH = "tapoHash";
    /** From the notification's Stop: closes the cameras. */
    static final String EXTRA_STOP = "stop";
    /** No new frame for this long → the red sign. */
    private static final long STALE_MS = 2000;
    /** A stream that was playing and has had no frame for this long gets a fresh connection. */
    private static final long STALL_RESTART_MS = 3000;
    /** A new connection that hasn't shown a picture after this long is given up and retried. */
    private static final long CONNECT_TIMEOUT_MS = 10000;
    /** After a player error, wait this long before reconnecting. */
    private static final long ERROR_RETRY_MS = 2000;
    private static final long TICK_MS = 250;
    private static final float MAX_ZOOM = 8;
    private static final float DOUBLE_TAP_ZOOM = 2.5f;
    /** Wait this long before connecting to the server's live updates again. */
    private static final long LIVE_RETRY_MS = 3000;
    /** Notices a dead connection (the phone changed networks, say). */
    private static final long LIVE_PING_MS = 15000;
    private static final long CRY_SHOW_MS = 6000;
    private static final float CRY_ALPHA = 0.55f;
    /** More than this buffered ahead plays a bit faster, until under CATCH_UP_DONE_MS. */
    private static final long CATCH_UP_MS = 800;
    private static final long CATCH_UP_DONE_MS = 400;
    private static final float CATCH_UP_SPEED = 1.1f;
    /** This far behind, start again instead. */
    private static final long TOO_FAR_BEHIND_MS = 5000;

    /** A swipe changes the view from this much of the screen's width, or if quick, from SWIPE_QUICK_DP. */
    private static final float SWIPE_PART = 0.25f;
    private static final float SWIPE_QUICK_DP = 40;
    private static final long SWIPE_QUICK_MS = 300;
    private static final long SWIPE_SLIDE_MS = 150;
    private static final String STATE_VIEW = "view";

    private static final String ACTION_WOKE_UP = "family.apps.CAMERA_WOKE_UP";
    /** A tap on the sleeping time in picture-in-picture: nobody listens to it. */
    private static final String ACTION_NOTHING = "family.apps.CAMERA_NOTHING";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable tick = this::tick;
    private final List<Feed> feeds = new ArrayList<>();
    /** What can be swiped through: each camera alone, then all of them. Empty when there is nothing to swipe to. */
    private final List<List<Camera>> views = new ArrayList<>();
    private LinearLayout stack;
    /** Where the finger went down, on the screen. */
    private float swipeX, swipeY;
    /** The finger down may still become a swipe; it is one; the old view is sliding away. */
    private boolean swipeMaybe, swiping, sliding;
    private View buttons;
    private boolean pipSupported;
    private boolean receiving;
    private boolean started;
    private float density;
    private String criesUrl;
    private String tapoHash;
    /** Talks to the server; null while nothing plays. */
    private ScheduledExecutorService liveThread;
    private OkHttpClient liveClient;
    private volatile WebSocket liveSocket;
    /** Server time (epoch ms) up to which cries have been seen; 0 until the first answer. */
    private long criesSince;
    private volatile int childId = -1;
    /** Start of the child's sleep in progress, by the server's clock; 0 when awake or not known. */
    private volatile long asleepSince;
    /** Server clock minus this phone's, from its last answer. */
    private volatile long clockOffset;
    private TextView asleepLabel;
    /** The youngest child's sleep in progress and its button's text; null when awake or not known. */
    private volatile WakeUp wakeUp;
    private TextView wakeButton;
    /** The wake-up is being sent. */
    private boolean waking;
    /** Silent since the wake-up was logged here. */
    private boolean muted;
    /** What picture-in-picture's actions show now (pipActions()); empty for none. */
    private String pipShows = "";
    /** The picture-in-picture window's wake-up action. */
    private final BroadcastReceiver wokeUpReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            logWokeUp();
        }
    };
    /** The screen is off: the streams play on, and the watchdogs follow the sound. */
    private boolean audioOnly;
    /** The time watched in one way, and what that way is (watchedAs()); null while not playing. */
    private Usage.Span watched;
    private String watchedAs;

    private static class Camera {
        final String host;
        final String name;
        final int slot;

        Camera(String host, String name, int slot) {
            this.host = host;
            this.name = name;
            this.slot = slot;
        }
    }

    private static class WakeUp {
        final long sleepId;
        final String label;

        WakeUp(long sleepId, String label) {
            this.sleepId = sleepId;
            this.label = label;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (hostsOf(getIntent()).isEmpty()) {
            // From the notification after the cameras were closed: nothing to show.
            finishAndRemoveTask();
            return;
        }
        ContextCompat.registerReceiver(this, wokeUpReceiver, new IntentFilter(ACTION_WOKE_UP), ContextCompat.RECEIVER_NOT_EXPORTED);
        receiving = true;
        pipSupported = getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
        density = getResources().getDisplayMetrics().density;

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.setKeepScreenOn(true);
        stack = new LinearLayout(this);
        stack.setOrientation(LinearLayout.VERTICAL);
        root.addView(stack, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout row = new LinearLayout(this);
        int margin = (int) (16 * density);
        if (pipSupported) row.addView(button(R.drawable.ic_camera_minimize, "Minimize", (v) -> {
            did("Minimize");
            minimize();
        }), buttonParams(margin));
        row.addView(button(R.drawable.ic_camera_close, "Close", (v) -> {
            did("Close");
            close();
        }), buttonParams(margin));
        FrameLayout.LayoutParams rowParams = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END);
        rowParams.setMargins(0, margin, 0, 0);
        root.addView(row, rowParams);
        buttons = row;

        asleepLabel = new TextView(this);
        asleepLabel.setTextColor(Color.WHITE);
        asleepLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        asleepLabel.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.argb(115, 0, 0, 0));
        pill.setCornerRadius(100 * density);
        asleepLabel.setBackground(pill);
        asleepLabel.setPadding((int) (14 * density), (int) (4 * density), (int) (14 * density), (int) (4 * density));
        asleepLabel.setVisibility(View.GONE);
        FrameLayout.LayoutParams asleepParams = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        root.addView(asleepLabel, asleepParams);

        wakeButton = new TextView(this);
        wakeButton.setTextColor(Color.rgb(0x1E, 0x1B, 0x4B));
        wakeButton.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        wakeButton.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable white = new GradientDrawable();
        white.setColor(Color.argb(230, 255, 255, 255));
        white.setCornerRadius(100 * density);
        wakeButton.setBackground(white);
        wakeButton.setPadding((int) (28 * density), (int) (14 * density), (int) (28 * density), (int) (14 * density));
        wakeButton.setVisibility(View.GONE);
        wakeButton.setOnClickListener((v) -> logWokeUp());
        FrameLayout.LayoutParams wakeParams = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        root.addView(wakeButton, wakeParams);
        setContentView(root);
        setFeeds(getIntent());
        // Made again by Android (dark mode switched, say): back to the view that was swiped to.
        int view = savedInstanceState == null ? -1 : savedInstanceState.getInt(STATE_VIEW, -1);
        if (view >= 0 && view < views.size()) show(views.get(view));
        if (savedInstanceState == null) did("Open");
        // For CameraAudioService's notification (Android 13+ hides it otherwise). Android stops asking once refused.
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, 1);
        }

        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), root);
        bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsetsCompat.Type.systemBars());

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                did("Back");
                close();
            }
        });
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

    private LinearLayout.LayoutParams buttonParams(int margin) {
        int size = (int) (48 * density);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(size, size);
        p.setMarginEnd(margin);
        return p;
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putInt(STATE_VIEW, currentView());
    }

    private static List<String> hostsOf(Intent intent) {
        String[] hosts = intent.getStringArrayExtra(EXTRA_HOSTS);
        return hosts == null ? new ArrayList<>() : Arrays.asList(hosts);
    }

    private List<String> currentHosts() {
        List<String> hosts = new ArrayList<>();
        for (Feed f : feeds) hosts.add(f.host);
        return hosts;
    }

    private static List<Camera> camerasOf(Intent intent, String hostsKey, String namesKey, String slotsKey) {
        String[] hosts = intent.getStringArrayExtra(hostsKey);
        String[] names = intent.getStringArrayExtra(namesKey);
        int[] slots = intent.getIntArrayExtra(slotsKey);
        List<Camera> cameras = new ArrayList<>();
        for (int i = 0; hosts != null && i < hosts.length; i++) {
            cameras.add(new Camera(hosts[i], names != null && i < names.length ? names[i] : null, slots != null && i < slots.length ? slots[i] : 0));
        }
        return cameras;
    }

    /** Replaces the streams shown with the intent's. */
    private void setFeeds(Intent intent) {
        criesUrl = intent.getStringExtra(EXTRA_CRIES_URL);
        tapoHash = intent.getStringExtra(EXTRA_TAPO_HASH);
        setChild(intent);
        setViews(intent);
        for (Feed f : feeds) remove(f);
        feeds.clear();
        show(camerasOf(intent, EXTRA_HOSTS, EXTRA_NAMES, EXTRA_SLOTS));
    }

    private void setViews(Intent intent) {
        List<Camera> all = camerasOf(intent, EXTRA_ALL_HOSTS, EXTRA_ALL_NAMES, EXTRA_ALL_SLOTS);
        views.clear();
        if (all.size() < 2) return;
        for (Camera c : all) views.add(Collections.singletonList(c));
        views.add(all);
    }

    /** Which of `views` is shown; -1 if none of them. */
    private int currentView() {
        for (int i = 0; i < views.size(); i++) {
            List<String> hosts = new ArrayList<>();
            for (Camera c : views.get(i)) hosts.add(c.host);
            if (hosts.equals(currentHosts())) return i;
        }
        return -1;
    }

    /** Shows these cameras. Those that are shown already stay as they are, playing on; the others are connected. */
    private void show(List<Camera> cameras) {
        List<Feed> before = new ArrayList<>(feeds);
        List<Feed> added = new ArrayList<>();
        feeds.clear();
        for (Camera c : cameras) {
            Feed feed = null;
            for (Feed f : before) if (feed == null && f.host.equals(c.host)) feed = f;
            if (feed == null) {
                feed = new Feed(c.host, c.name, c.slot);
                added.add(feed);
            }
            before.remove(feed);
            feeds.add(feed);
        }
        for (Feed f : before) remove(f);
        for (int i = 0; i < feeds.size(); i++) {
            Feed f = feeds.get(i);
            if (added.contains(f)) stack.addView(f.view, i, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            f.resetZoom(false);
        }
        showPipLayout(isInPictureInPictureMode());
        if (started) for (Feed f : added) f.open();
        updatePipParams();
    }

    private void remove(Feed f) {
        f.stop();
        f.clearCry();
        f.endTrouble();
        stack.removeView(f.view);
    }

    // ---------- swiping between the views ----------

    /**
     * Follows the finger on a picture that isn't zoomed. Uses places on the screen, as the pictures move with the finger.
     * Returns whether this is where the touch became a swipe: then it is nothing else any more (a tap, a zoom).
     */
    private boolean swipe(MotionEvent e, boolean zoomed) {
        float dx = e.getRawX() - swipeX, dy = e.getRawY() - swipeY;
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                swipeX = e.getRawX();
                swipeY = e.getRawY();
                swiping = false;
                swipeMaybe = !zoomed && !sliding && currentView() >= 0;
                return false;
            case MotionEvent.ACTION_MOVE:
                if (!swipeMaybe) return false;
                boolean begins = false;
                if (!swiping) {
                    float slop = ViewConfiguration.get(this).getScaledTouchSlop();
                    if (Math.hypot(dx, dy) < slop) return false;
                    if (Math.abs(dx) < Math.abs(dy)) {
                        swipeMaybe = false; // up or down
                        return false;
                    }
                    swiping = begins = true;
                    stack.animate().cancel();
                }
                stack.setTranslationX(dx);
                return begins;
            case MotionEvent.ACTION_UP:
                if (swiping) {
                    boolean quick = e.getEventTime() - e.getDownTime() < SWIPE_QUICK_MS && Math.abs(dx) > SWIPE_QUICK_DP * density;
                    if (quick || Math.abs(dx) > SWIPE_PART * stack.getWidth()) slideTo(dx < 0 ? 1 : -1);
                    else slideBack();
                }
                swipeMaybe = swiping = false;
                return false;
            default: // a second finger (a pinch), or Android took the touch
                if (swiping) slideBack();
                swipeMaybe = swiping = false;
                return false;
        }
    }

    private void slideBack() {
        stack.animate().translationX(0).setDuration(SWIPE_SLIDE_MS).start();
    }

    /** The view goes out the way the finger went, and the next (1, from the right) or the one before (-1, from the left) comes in. */
    private void slideTo(int step) {
        int from = currentView();
        if (from < 0) {
            slideBack();
            return;
        }
        did(step > 0 ? "Swipe left" : "Swipe right");
        List<Camera> next = views.get((from + step + views.size()) % views.size());
        float width = stack.getWidth();
        sliding = true;
        stack.animate().translationX(-step * width).setDuration(SWIPE_SLIDE_MS).withEndAction(() -> {
            if (!sliding || isFinishing()) return;
            sliding = false;
            show(next);
            stack.setTranslationX(step * width);
            slideBack();
        }).start();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent.getBooleanExtra(EXTRA_STOP, false)) {
            did("Stop in the notification");
            close();
            return;
        }
        if (hostsOf(intent).isEmpty()) {
            did("Tap on the notification");
            return; // just back to the cameras
        }
        did("Open again");
        setIntent(intent);
        setMuted(false); // opened again from the app
        if (!hostsOf(intent).equals(currentHosts()) || !java.util.Objects.equals(intent.getStringExtra(EXTRA_TAPO_HASH), tapoHash)) setFeeds(intent);
        else {
            criesUrl = intent.getStringExtra(EXTRA_CRIES_URL);
            setChild(intent);
            setViews(intent);
            showPipLayout(isInPictureInPictureMode());
        }
    }

    private void setChild(Intent intent) {
        int id = intent.getIntExtra(EXTRA_CHILD_ID, -1);
        if (id != childId) asleepSince = 0; // until the server says
        childId = id;
        updateAsleep();
        askServer();
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        CameraAudioService.start(this, muted);
        // Coming back to the camera view starts zoomed out again. After the screen was off, the streams are still
        // playing; otherwise they start again.
        for (Feed f : feeds) f.resetZoom(false);
        if (!audioOnly) for (Feed f : feeds) f.open();
        else for (Feed f : feeds) f.screenOn();
        audioOnly = false;
        handler.removeCallbacks(tick);
        handler.post(tick);
        startLive();
    }

    @Override
    protected void onStop() {
        super.onStop();
        started = false;
        for (Feed f : feeds) f.clearCry();
        PowerManager power = getSystemService(PowerManager.class);
        if (!isFinishing() && !feeds.isEmpty() && power != null && !power.isInteractive()) {
            // The screen went off: keep listening. The players, the tick and the live updates keep going.
            audioOnly = true;
            updateWatched();
            return;
        }
        stopPlaying();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        // Notifications just allowed: post the service's again (the first one was dropped).
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) CameraAudioService.start(this, muted);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (receiving) unregisterReceiver(wokeUpReceiver);
        stopPlaying();
        CameraAudioService.stop(this);
    }

    private void stopPlaying() {
        audioOnly = false;
        handler.removeCallbacks(tick);
        for (Feed f : feeds) {
            f.stop();
            f.endTrouble();
        }
        updateWatched();
        stopLive();
    }

    // ---------- how it is used (Usage) ----------

    /** "full screen", "floating window", "screen off" (listening only), or null when nothing plays. */
    private String watchedState() {
        if (audioOnly) return "screen off";
        if (!started || feeds.isEmpty()) return null;
        return isInPictureInPictureMode() ? "floating window" : "full screen";
    }

    /** Begins a new stretch when the way it is watched changed. Called all the time (tick). */
    private void updateWatched() {
        String state = watchedState();
        StringBuilder cameras = new StringBuilder();
        for (Feed f : feeds) cameras.append(cameras.length() > 0 ? "+" : "").append(f.slot);
        String as = state == null ? null : state + " " + cameras + " " + muted;
        if (java.util.Objects.equals(as, watchedAs)) {
            if (watched != null) watched.tick();
            return;
        }
        if (watched != null) watched.end();
        watchedAs = as;
        watched = state == null ? null : new Usage.Span(this, "camera", state, Usage.data("cameras", cameras.toString(), "muted", muted), 0);
    }

    private void did(String what) {
        String state = watchedState();
        Usage.track(this, "camera_action", what, state == null ? "" : state, null);
    }

    // ---------- crying ----------

    private void startLive() {
        stopLive();
        // Only cries from now on: ones from before the camera was opened are old news.
        criesSince = System.currentTimeMillis();
        liveThread = Executors.newSingleThreadScheduledExecutor();
        liveClient = new OkHttpClient.Builder().pingInterval(LIVE_PING_MS, TimeUnit.MILLISECONDS).build();
        connectLive(liveThread, liveClient);
    }

    private void stopLive() {
        if (liveThread != null) liveThread.shutdownNow();
        liveThread = null;
        if (liveSocket != null) liveSocket.cancel();
        liveSocket = null;
        if (liveClient != null) liveClient.dispatcher().executorService().shutdown();
        liveClient = null;
    }

    private void connectLive(ScheduledExecutorService thread, OkHttpClient client) {
        String base = criesUrl;
        if (base == null) return;
        Uri site = Uri.parse(base);
        Request.Builder req = new Request.Builder().url(site.getScheme() + "://" + site.getEncodedAuthority() + "/ws");
        String cookie = CookieManager.getInstance().getCookie(base);
        if (cookie != null) req.header("Cookie", cookie);
        liveSocket = client.newWebSocket(req.build(), new WebSocketListener() {
            @Override
            public void onOpen(WebSocket ws, Response response) {
                run(thread, CameraPlayerActivity.this::fetchCries);
            }

            @Override
            public void onMessage(WebSocket ws, String text) {
                String type;
                try {
                    type = new JSONObject(text).optString("type");
                } catch (org.json.JSONException e) {
                    return;
                }
                if (type.equals("cries.changed") || type.equals("sleep.changed")) run(thread, CameraPlayerActivity.this::fetchCries);
            }

            @Override
            public void onClosing(WebSocket ws, int code, String reason) {
                ws.close(1000, null);
                again();
            }

            @Override
            public void onFailure(WebSocket ws, Throwable t, Response response) {
                again();
            }

            private boolean retrying;

            private synchronized void again() {
                if (retrying) return;
                retrying = true;
                try {
                    thread.schedule(() -> connectLive(thread, client), LIVE_RETRY_MS, TimeUnit.MILLISECONDS);
                } catch (RejectedExecutionException e) {
                    // closed meanwhile
                }
            }
        });
        if (thread.isShutdown()) liveSocket.cancel();
    }

    private void askServer() {
        if (liveThread != null) run(liveThread, this::fetchCries);
    }

    private static void run(ScheduledExecutorService thread, Runnable job) {
        try {
            thread.execute(job);
        } catch (RejectedExecutionException e) {
            // closed meanwhile
        }
    }

    /** On liveThread. If it fails (offline, signed out), the next connection asks again for everything since. */
    private void fetchCries() {
        String base = criesUrl;
        if (base == null) return;
        HttpURLConnection c = null;
        try {
            int child = childId;
            c = (HttpURLConnection) new URL(base + "?since=" + criesSince + (child >= 0 ? "&child=" + child : "")).openConnection();
            c.setConnectTimeout(5000);
            c.setReadTimeout(5000);
            c.setRequestProperty("Accept", "application/json");
            String cookie = CookieManager.getInstance().getCookie(base);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            if (c.getResponseCode() != 200) return;
            JSONObject body = new JSONObject(read(c.getInputStream()));
            JSONArray cries = body.getJSONArray("cries");
            // The server's clock from now on, so the phone's being off can't skip or repeat cries.
            criesSince = Math.max(criesSince, body.optLong("now", criesSince));
            if (body.has("now")) clockOffset = body.getLong("now") - System.currentTimeMillis();
            if (child == childId) asleepSince = child < 0 || body.isNull("asleepSince") ? 0 : body.optLong("asleepSince", 0);
            JSONObject wake = body.optJSONObject("wakeUp");
            wakeUp = wake == null ? null : new WakeUp(wake.getLong("sleepId"), wake.getString("label"));
            for (int i = 0; i < cries.length(); i++) {
                JSONObject cry = cries.getJSONObject(i);
                criesSince = Math.max(criesSince, cry.optLong("at", 0));
                int slot = cry.isNull("cameraSlot") ? 0 : cry.optInt("cameraSlot", 0);
                handler.post(() -> showCry(slot));
            }
        } catch (Exception e) {
            // asked again when the live updates reconnect or something changes
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /**
     * Logs the youngest child's wake-up, at the server's time. In a thread of its own, so that it still gets there when
     * the cameras are closed right after the tap.
     */
    private void logWokeUp() {
        did("Woke up");
        setMuted(true); // whoever tapped is on their way to the child
        WakeUp w = wakeUp;
        String base = criesUrl;
        if (w == null || base == null || waking) return;
        waking = true;
        updateWakeButton();
        new Thread(() -> {
            boolean ok = postWokeUp(base, w.sleepId);
            handler.post(() -> {
                waking = false;
                if (ok && wakeUp != null && wakeUp.sleepId == w.sleepId) wakeUp = null;
                updateWakeButton();
                Toast.makeText(getApplicationContext(), ok ? "Logged: " + w.label : "Not logged. Try again.", Toast.LENGTH_LONG).show();
                askServer();
            });
        }).start();
    }

    private void setMuted(boolean on) {
        if (muted == on) return;
        muted = on;
        for (Feed f : feeds) f.applyVolume();
        CameraAudioService.start(this, muted); // its notification says whether there is sound
    }

    private static boolean postWokeUp(String base, long sleepId) {
        HttpURLConnection c = null;
        try {
            Uri site = Uri.parse(base);
            c = (HttpURLConnection) new URL(site.getScheme() + "://" + site.getEncodedAuthority() + "/api/sleep/sleeps/" + sleepId + "/woke-up").openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(5000);
            c.setReadTimeout(5000);
            c.setInstanceFollowRedirects(false); // to the sign-in page, once signed out
            c.setRequestProperty("Accept", "application/json");
            String cookie = CookieManager.getInstance().getCookie(base);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(0);
            c.getOutputStream().close();
            return c.getResponseCode() == 200;
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static String read(InputStream in) throws java.io.IOException {
        try (in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    /**
     * The sign on the camera that heard it. If that camera isn't known, or isn't the one open here, on every picture:
     * a cry nobody notices is worse than one shown on the wrong camera.
     */
    private void showCry(int slot) {
        if (!started) return;
        boolean shown = false;
        for (Feed f : feeds) shown |= slot != 0 && f.slot == slot;
        for (Feed f : feeds) if (!shown || f.slot == slot) f.flashCry();
    }

    // Android 12+ enters picture-in-picture by itself on going home (setAutoEnterEnabled); older ones need this.
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        for (Feed f : feeds) f.resetZoom(false); // before the window shrinks into picture-in-picture
        if (pipSupported && Build.VERSION.SDK_INT < Build.VERSION_CODES.S && !isFinishing()) minimize();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPip, Configuration newConfig) {
        super.onPictureInPictureModeChanged(inPip, newConfig);
        for (Feed f : feeds) f.resetZoom(false);
        // A swipe on its way ends here.
        swipeMaybe = swiping = sliding = false;
        stack.animate().cancel();
        stack.setTranslationX(0);
        showPipLayout(inPip);
        // Leaving picture-in-picture while stopped means the window's X was tapped (expanding keeps it started).
        if (!inPip && getLifecycle().getCurrentState() == Lifecycle.State.CREATED) {
            did("Close the floating window");
            finishAndRemoveTask();
        }
    }

    /** Ends it, without first going into picture-in-picture (which auto-enter could do as the window leaves). */
    private void close() {
        CameraAudioService.stop(this);
        if (pipSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            setPictureInPictureParams(new PictureInPictureParams.Builder().setAutoEnterEnabled(false).build());
        }
        finishAndRemoveTask();
    }

    private void minimize() {
        for (Feed f : feeds) f.resetZoom(false);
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

    /** The window's shape: the streams' pictures stacked, at their own shapes. */
    private Rational aspect() {
        float inverse = 0;
        for (Feed f : feeds) inverse += 1 / f.ratio;
        float ratio = inverse > 0 ? 1 / inverse : 16 / 9f;
        // Android only allows window shapes between 1:2.39 and 2.39:1.
        ratio = Math.max(1 / 2.39f, Math.min(2.39f, ratio));
        return new Rational(Math.round(ratio * 1000), 1000);
    }

    private PictureInPictureParams pipParams() {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(aspect());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) b.setAutoEnterEnabled(true);
        b.setActions(pipActions());
        return b.build();
    }

    /**
     * Once the window is tapped: the youngest child's wake-up at the bottom left, and how long they have been asleep at
     * the bottom right. Android centres the row of actions, right under its own full screen button, so invisible ones that
     * do nothing fill the places between them.
     */
    private List<RemoteAction> pipActions() {
        WakeUp w = wakeUp;
        String asleep = asleepFor();
        pipShows = pipShows(w, asleep);
        if (pipShows.isEmpty()) return Collections.emptyList();
        PendingIntent nothing = broadcast(ACTION_NOTHING);
        int places = getMaxNumPictureInPictureActions();
        List<RemoteAction> actions = new ArrayList<>();
        for (int i = 0; i < places; i++) {
            if (i == 0 && w != null) {
                actions.add(new RemoteAction(Icon.createWithResource(this, R.drawable.ic_crying_baby), w.label, w.label + ", sound off", broadcast(ACTION_WOKE_UP)));
            } else if (i == places - 1 && asleep != null) {
                // Not disabled, as Android dims those.
                actions.add(new RemoteAction(textIcon(asleep.split(" ")), "Asleep " + asleep, "Asleep " + asleep, nothing));
            } else {
                RemoteAction blank = new RemoteAction(Icon.createWithResource(this, R.drawable.ic_blank), " ", " ", nothing);
                blank.setEnabled(false);
                actions.add(blank);
            }
        }
        return actions;
    }

    private static String pipShows(WakeUp w, String asleep) {
        return (w == null ? "" : w.label) + (asleep == null ? "" : "|" + asleep);
    }

    private PendingIntent broadcast(String action) {
        return PendingIntent.getBroadcast(this, 0, new Intent(action).setPackage(getPackageName()), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** Short lines of text as an icon, all the same size and as big as fits: Android shows it at only 24 dp or so. */
    private static Icon textIcon(String[] lines) {
        final int size = 192, gap = 22;
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(Color.WHITE);
        paint.setTypeface(Typeface.create("sans-serif-condensed", Typeface.BOLD));
        paint.setTextAlign(Paint.Align.CENTER);
        paint.setTextSize(100);
        Rect bounds = new Rect();
        float widest = 1;
        for (String line : lines) {
            paint.getTextBounds(line, 0, line.length(), bounds);
            widest = Math.max(widest, bounds.width());
        }
        paint.getTextBounds("0", 0, 1, bounds);
        float scale = Math.min((size - 4) / widest, (size - 4 - gap * (lines.length - 1f)) / lines.length / bounds.height());
        paint.setTextSize(100 * scale);
        float lineH = bounds.height() * scale;
        Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        float y = (size - lineH * lines.length - gap * (lines.length - 1)) / 2 + lineH;
        for (String line : lines) {
            canvas.drawText(line, size / 2f, y, paint);
            y += lineH + gap;
        }
        return Icon.createWithBitmap(bitmap);
    }

    private void updatePipParams() {
        if (pipSupported && !isFinishing()) setPictureInPictureParams(pipParams());
    }

    private void showPipLayout(boolean inPip) {
        buttons.setVisibility(inPip ? View.GONE : View.VISIBLE);
        updateAsleep();
        updateWakeButton();
        long now = SystemClock.elapsedRealtime();
        for (Feed f : feeds) {
            f.showPipLayout(inPip);
            f.updateAlert(now);
        }
    }

    /** Every TICK_MS while started: shows or hides the red signs, and reconnects streams that are stuck. */
    private void tick() {
        long now = SystemClock.elapsedRealtime();
        for (Feed f : feeds) f.tick(now);
        updateWatched();
        updateAsleep();
        updateWakeButton();
        handler.postDelayed(tick, TICK_MS);
    }

    /** The button, while the youngest child is asleep; in picture-in-picture, the window's action. */
    private void updateWakeButton() {
        WakeUp w = wakeUp;
        if (!pipShows.equals(pipShows(w, asleepFor()))) updatePipParams();
        if (w == null || isInPictureInPictureMode() || !laidOut()) {
            wakeButton.setVisibility(View.GONE);
            return;
        }
        if (!w.label.contentEquals(wakeButton.getText())) wakeButton.setText(w.label);
        wakeButton.setEnabled(!waking);
        wakeButton.setAlpha(waking ? 0.6f : 1);
        placeWakeButton();
        wakeButton.setVisibility(View.VISIBLE);
    }

    /** With two cameras, in the middle between them. With one, halfway between the time asleep and the top of the screen. */
    private void placeWakeButton() {
        float h = heightOf(wakeButton), gap = 8 * density, y;
        if (feeds.size() > 1) {
            y = feeds.get(1).view.getTop() - h / 2;
        } else {
            float time = asleepTop();
            y = Math.max((time - h) / 2, buttons.getBottom() + gap);
            // No room above it (the phone on its side, where the picture fills the height): right below it.
            if (y + h + gap > time) y = time + heightOf(asleepLabel) + gap;
        }
        if (wakeButton.getTranslationY() != y) wakeButton.setTranslationY(y);
    }

    /** How long the child has been asleep ("42m", "1h 02m", as in the app); null when awake or not known. */
    private String asleepFor() {
        long since = asleepSince;
        if (since <= 0) return null;
        long m = Math.round(Math.max(0, System.currentTimeMillis() + clockOffset - since) / 60000.0);
        return m < 60 ? m + "m" : (m / 60) + "h " + String.format(java.util.Locale.ROOT, "%02d", m % 60) + "m";
    }

    /** The time asleep at the top, while the child is asleep; in picture-in-picture it is with the window's actions. */
    private void updateAsleep() {
        String text = asleepFor();
        if (text == null || isInPictureInPictureMode()) {
            asleepLabel.setVisibility(View.GONE);
            return;
        }
        if (!text.contentEquals(asleepLabel.getText())) asleepLabel.setText(text);
        asleepLabel.setVisibility(View.VISIBLE);
        if (!laidOut()) return; // the next tick places it
        float y = asleepTop();
        if (asleepLabel.getTranslationY() != y) asleepLabel.setTranslationY(y);
    }

    private boolean laidOut() {
        return !feeds.isEmpty() && feeds.get(0).view.getWidth() > 0 && feeds.get(feeds.size() - 1).view.getHeight() > 0;
    }

    /**
     * Where the time asleep goes: just above the top camera's picture (letterboxed in the middle of its half by the "fit"
     * resize mode), but never up into the phone's camera hole or status bar area; when the picture fills the height,
     * over its top edge.
     */
    private float asleepTop() {
        Feed first = feeds.get(0);
        int w = first.view.getWidth(), h = first.view.getHeight();
        float pictureH = Math.min(h, w / first.ratio);
        float pictureTop = first.view.getTop() + (h - pictureH) / 2;
        int safeTop = 0;
        WindowInsets insets = asleepLabel.getRootWindowInsets();
        if (insets != null) {
            DisplayCutout cutout = insets.getDisplayCutout();
            if (cutout != null) safeTop = cutout.getSafeInsetTop();
        }
        float gap = 8 * density;
        return Math.max(safeTop + gap, pictureTop - heightOf(asleepLabel) - gap);
    }

    /** Also before it is first laid out. */
    private static int heightOf(View v) {
        if (v.getHeight() == 0) v.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
        return v.getHeight() == 0 ? v.getMeasuredHeight() : v.getHeight();
    }

    private static String ago(long ms) {
        long s = ms / 1000;
        if (s < 60) return s + " s";
        if (s < 3600) return (s / 60) + " min " + (s % 60) + " s";
        return (s / 3600) + " h " + (s / 60 % 60) + " min";
    }

    /** One camera: its picture, its red sign, its player and its watchdog. */
    private class Feed {
        /** The camera's IP address. */
        final String host;
        /** Shown in a corner when there is more than one to tell apart (showPipLayout); null if not known. */
        final String name;
        /** The server's camera slot (1 or 2), or 0 if not known. */
        final int slot;
        private final ImageView cryIcon;
        private ObjectAnimator cryPulse;
        private final Runnable hideCry = this::hideCry;
        final FrameLayout view;
        private final PlayerView playerView;
        private final LinearLayout alert;
        private final TextView alertTitle;
        private final TextView alertText;
        private final TextView label;
        private ExoPlayer player;
        /** The stream's picture shape, width / height. */
        float ratio = 16 / 9f;

        // Zoom: playerView is scaled by `zoom` around its top-left corner and moved by (panX, panY).
        private float zoom = 1, panX = 0, panY = 0;
        private float lastFocusX, lastFocusY;
        private final ScaleGestureDetector pinch;
        private final GestureDetector gestures;

        // Watchdog state, in SystemClock.elapsedRealtime() ms. lastFrameAt is written on the playback thread.
        private volatile long lastFrameAt;
        /** The last frame shown, or when the camera was opened if none yet. */
        private long lastPictureAt;
        private long attemptStartedAt;
        private long errorAt;
        private String errorName;
        /** Connection attempts since the picture was last live. */
        private int attempts;
        /** The player's position at the last tick, for the watchdog while there is sound only. */
        private long lastPosition = -1;
        private float speed = 1;
        /** When it was opened, and the stretch without a live picture (Usage). */
        private long openedAt;
        private Usage.Span trouble;

        Feed(String host, String name, int slot) {
            this.host = host;
            this.name = name;
            this.slot = slot;
            Context ctx = CameraPlayerActivity.this;
            view = new FrameLayout(ctx);
            playerView = (PlayerView) LayoutInflater.from(ctx).inflate(R.layout.camera_player, view, false);
            playerView.setPivotX(0);
            playerView.setPivotY(0);
            view.addView(playerView);
            view.setClipChildren(true); // a zoomed picture stays inside its own half

            label = new TextView(ctx);
            label.setText(name);
            label.setTextColor(Color.WHITE);
            label.setTypeface(Typeface.DEFAULT_BOLD);
            label.setShadowLayer(4 * density, 0, 0, Color.BLACK);
            view.addView(label, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.START));

            alert = new LinearLayout(ctx);
            alert.setOrientation(LinearLayout.VERTICAL);
            alert.setGravity(Gravity.CENTER);
            GradientDrawable red = new GradientDrawable();
            red.setColor(Color.rgb(0xD0, 0x10, 0x10));
            red.setStroke((int) (3 * density), Color.WHITE);
            red.setCornerRadius(12 * density);
            alert.setBackground(red);
            alertTitle = new TextView(ctx);
            alertTitle.setTextColor(Color.WHITE);
            alertTitle.setTypeface(Typeface.DEFAULT_BOLD);
            alertTitle.setGravity(Gravity.CENTER);
            alert.addView(alertTitle);
            alertText = new TextView(ctx);
            alertText.setTextColor(Color.WHITE);
            alertText.setGravity(Gravity.CENTER);
            alert.addView(alertText);
            alert.setVisibility(View.GONE);
            view.addView(alert, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

            // The crying sign: a white speaker on a dark disc, so it shows on a bright picture too. Touches go through.
            cryIcon = new ImageView(ctx);
            cryIcon.setImageResource(R.drawable.ic_crying);
            GradientDrawable disc = new GradientDrawable();
            disc.setShape(GradientDrawable.OVAL);
            disc.setColor(Color.argb(140, 0, 0, 0));
            cryIcon.setBackground(disc);
            cryIcon.setScaleType(ImageView.ScaleType.FIT_CENTER);
            cryIcon.setContentDescription("Crying");
            cryIcon.setClickable(false);
            cryIcon.setFocusable(false);
            cryIcon.setAlpha(0f);
            cryIcon.setVisibility(View.GONE);
            view.addView(cryIcon, new FrameLayout.LayoutParams(0, 0, Gravity.CENTER));
            pinch = new ScaleGestureDetector(ctx, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
                @Override
                public boolean onScaleBegin(ScaleGestureDetector d) {
                    did("Pinch");
                    playerView.animate().cancel();
                    lastFocusX = d.getFocusX();
                    lastFocusY = d.getFocusY();
                    return true;
                }

                @Override
                public boolean onScale(ScaleGestureDetector d) {
                    float next = Math.max(1, Math.min(MAX_ZOOM, zoom * d.getScaleFactor()));
                    float fx = d.getFocusX(), fy = d.getFocusY();
                    // Keep the point under the fingers under them, and follow the fingers as they move.
                    panX = fx - (lastFocusX - panX) * next / zoom;
                    panY = fy - (lastFocusY - panY) * next / zoom;
                    zoom = next;
                    lastFocusX = fx;
                    lastFocusY = fy;
                    applyZoom(false);
                    return true;
                }
            });
            pinch.setQuickScaleEnabled(false); // double-tap is ours
            gestures = new GestureDetector(ctx, new GestureDetector.SimpleOnGestureListener() {
                @Override
                public boolean onDown(MotionEvent e) {
                    return true;
                }

                @Override
                public boolean onScroll(MotionEvent e1, MotionEvent e2, float dx, float dy) {
                    if (zoom <= 1 || pinch.isInProgress() || e2.getPointerCount() > 1) return false;
                    playerView.animate().cancel();
                    panX -= dx;
                    panY -= dy;
                    applyZoom(false);
                    return true;
                }

                @Override
                public boolean onDoubleTap(MotionEvent e) {
                    did(zoom > 1.01f ? "Zoom out" : "Zoom in");
                    if (zoom > 1.01f) {
                        resetZoom(true);
                    } else {
                        float x = e.getX(), y = e.getY();
                        zoom = DOUBLE_TAP_ZOOM;
                        panX = x - x * zoom;
                        panY = y - y * zoom;
                        applyZoom(true);
                    }
                    return true;
                }

                // Tapping while it's not live reconnects straight away.
                @Override
                public boolean onSingleTapConfirmed(MotionEvent e) {
                    did(alert.getVisibility() == View.VISIBLE ? "Tap to reconnect" : "Tap");
                    if (alert.getVisibility() != View.VISIBLE) return false;
                    attempts = 0;
                    restart();
                    return true;
                }
            });
            view.setOnTouchListener((v, e) -> {
                if (isInPictureInPictureMode()) return false;
                pinch.onTouchEvent(e);
                boolean wasSwiping = swiping;
                if (swipe(e, zoom > 1)) {
                    MotionEvent cancel = MotionEvent.obtain(e);
                    cancel.setAction(MotionEvent.ACTION_CANCEL);
                    gestures.onTouchEvent(cancel);
                    cancel.recycle();
                } else if (!wasSwiping) {
                    gestures.onTouchEvent(e);
                }
                return true;
            });
            // A new size (turning the phone) keeps the zoom, kept inside the picture.
            view.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
                if (r - l != or - ol || b - t != ob - ot) applyZoom(false);
            });
        }

        /** Back to the whole picture. */
        void resetZoom(boolean animate) {
            zoom = 1;
            panX = 0;
            panY = 0;
            applyZoom(animate);
        }

        /**
         * Shows the current zoom, first keeping it inside the video picture (not the black bars around it): a
         * picture smaller than the view stays centred, a bigger one can't be moved past its edges.
         */
        private void applyZoom(boolean animate) {
            float w = view.getWidth(), h = view.getHeight();
            if (w > 0 && h > 0) {
                float cw = Math.min(w, h * ratio), ch = cw / ratio; // the picture inside the view, at zoom 1
                panX = clampPan(panX, w, (w - cw) / 2, cw);
                panY = clampPan(panY, h, (h - ch) / 2, ch);
            }
            playerView.animate().cancel();
            if (animate) {
                playerView.animate().scaleX(zoom).scaleY(zoom).translationX(panX).translationY(panY).setDuration(200).start();
            } else {
                playerView.setScaleX(zoom);
                playerView.setScaleY(zoom);
                playerView.setTranslationX(panX);
                playerView.setTranslationY(panY);
            }
        }

        /** One axis: the view's size, where the picture starts in it and its size (at zoom 1). */
        private float clampPan(float pan, float size, float start, float length) {
            float scaled = length * zoom;
            if (scaled <= size) return (size - scaled) / 2 - start * zoom;
            return Math.max(size - (start + length) * zoom, Math.min(-start * zoom, pan));
        }

        /** Fades the sign in, pulses it, and fades it out CRY_SHOW_MS after the latest cry. */
        void flashCry() {
            handler.removeCallbacks(hideCry);
            cryIcon.animate().cancel();
            cryIcon.setVisibility(View.VISIBLE);
            cryIcon.animate().alpha(CRY_ALPHA).setDuration(250).start();
            if (cryPulse == null) {
                cryPulse = ObjectAnimator.ofPropertyValuesHolder(
                    cryIcon,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.15f),
                    PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.15f)
                );
                cryPulse.setDuration(500);
                cryPulse.setRepeatCount(ValueAnimator.INFINITE);
                cryPulse.setRepeatMode(ValueAnimator.REVERSE);
                cryPulse.start();
            }
            handler.postDelayed(hideCry, CRY_SHOW_MS);
        }

        private void hideCry() {
            cryIcon.animate().alpha(0f).setDuration(600).withEndAction(() -> {
                if (cryPulse != null) cryPulse.cancel();
                cryPulse = null;
                cryIcon.setScaleX(1f);
                cryIcon.setScaleY(1f);
                cryIcon.setVisibility(View.GONE);
            }).start();
        }

        void showPipLayout(boolean inPip) {
            // Two pictures share the small window, so everything on them is smaller still.
            boolean tiny = inPip && feeds.size() > 1;
            int cry = (int) ((tiny ? 36 : inPip ? 56 : feeds.size() > 1 ? 110 : 150) * density);
            FrameLayout.LayoutParams cp = (FrameLayout.LayoutParams) cryIcon.getLayoutParams();
            cp.width = cry;
            cp.height = cry;
            cryIcon.setLayoutParams(cp);
            int cryPad = cry / 5;
            cryIcon.setPadding(cryPad, cryPad, cryPad, cryPad);
            alertTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, tiny ? 12 : inPip ? 20 : feeds.size() > 1 ? 32 : 44);
            alertText.setTextSize(TypedValue.COMPLEX_UNIT_SP, tiny ? 9 : inPip ? 11 : 17);
            int pad = (int) ((inPip ? (tiny ? 2 : 4) : 20) * density);
            alert.setPadding(pad, pad, pad, pad);
            FrameLayout.LayoutParams p = (FrameLayout.LayoutParams) alert.getLayoutParams();
            int margin = inPip ? 0 : (int) (24 * density);
            p.setMargins(margin, 0, margin, 0);
            alert.setLayoutParams(p);

            alertTitle.setText(name != null && feeds.size() > 1 ? name + ": NOT LIVE" : "NOT LIVE");
            label.setVisibility(name != null && (feeds.size() > 1 || (!inPip && !views.isEmpty())) ? View.VISIBLE : View.GONE);
            label.setTextSize(TypedValue.COMPLEX_UNIT_SP, inPip ? 9 : 16);
            int labelPad = (int) ((inPip ? 3 : 14) * density);
            label.setPadding(labelPad, labelPad, labelPad, labelPad);
        }

        /** Starts from scratch, as when the camera is first opened. */
        void open() {
            stop();
            endTrouble();
            openedAt = SystemClock.elapsedRealtime();
            lastPictureAt = openedAt;
            attempts = 0;
            start();
        }

        void applyVolume() {
            if (player != null) player.setVolume(muted ? 0 : 1);
        }

        /** Back from the screen being off: frames show again, or the watchdog reconnects soon. */
        void screenOn() {
            lastFrameAt = SystemClock.elapsedRealtime();
        }

        void tick(long now) {
            if (player == null) return;
            if (audioOnly) {
                // Frames may not be drawn with the screen off: the sound moving on is what shows the stream is alive.
                long pos = player.getCurrentPosition();
                if (player.isPlaying() && pos != lastPosition) lastFrameAt = now;
                lastPosition = pos;
            }
            if (lastFrameAt > lastPictureAt) {
                lastPictureAt = lastFrameAt;
                attempts = 0;
            }
            boolean gotFrame = lastFrameAt >= attemptStartedAt;
            if (errorAt > 0 ? now - errorAt >= ERROR_RETRY_MS
                : gotFrame ? now - lastFrameAt >= STALL_RESTART_MS
                : now - attemptStartedAt >= CONNECT_TIMEOUT_MS) {
                restart();
            }
            if (player != null && errorAt == 0) catchUp();
            updateAlert(now);
            updateTrouble(now);
        }

        private void updateTrouble(long now) {
            boolean connecting = lastFrameAt < openedAt;
            if (!connecting && now - lastPictureAt < STALE_MS) endTrouble();
            else if (trouble != null) trouble.tick();
            else trouble = new Usage.Span(CameraPlayerActivity.this, "camera_problem", connecting ? "connecting" : "not live", Usage.data("camera", slot), now - (connecting ? openedAt : lastPictureAt));
        }

        void endTrouble() {
            if (trouble != null) trouble.end();
            trouble = null;
        }

        /** The stream arrives as it comes and can't be paused: stay close to live by playing faster while behind. */
        private void catchUp() {
            long ahead = player.getTotalBufferedDuration();
            if (ahead > TOO_FAR_BEHIND_MS) {
                restart();
                return;
            }
            float want = ahead > CATCH_UP_MS ? CATCH_UP_SPEED : ahead < CATCH_UP_DONE_MS ? 1 : speed;
            if (want != speed) {
                speed = want;
                player.setPlaybackParameters(new PlaybackParameters(speed));
            }
        }

        void updateAlert(long now) {
            long stale = now - lastPictureAt;
            if (stale < STALE_MS || player == null) {
                alert.setVisibility(View.GONE);
                return;
            }
            boolean inPip = isInPictureInPictureMode();
            boolean tiny = inPip && feeds.size() > 1;
            String age = "No new picture for " + ago(stale);
            String state;
            if (errorAt > 0) {
                state = inPip ? "Can't reach the camera" : "Can't reach the camera (" + errorName + ").\nIs this phone on the home Wi-Fi, and is the address right?";
            } else {
                state = "Reconnecting" + (attempts > 1 ? " (try " + attempts + ")" : "") + "…";
            }
            alertText.setText(tiny ? age : inPip ? age + "\n" + state : age + "\n" + state + "\n\nTap to reconnect now");
            alert.setVisibility(View.VISIBLE);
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
            String hash = tapoHash;
            speed = 1;
            // A live view: playback starts as soon as a little is there. The stream must never stop being read (the
            // camera would fall behind), so it may buffer up to 10 s; catchUp() keeps it short.
            DefaultLoadControl loadControl = new DefaultLoadControl.Builder().setBufferDurationsMs(500, 10000, 250, 250).build();
            player = new ExoPlayer.Builder(CameraPlayerActivity.this).setLoadControl(loadControl).build();
            applyVolume();
            // Keeps Wi-Fi and the CPU awake while playing, so the sound goes on with the screen off.
            player.setWakeMode(C.WAKE_MODE_NETWORK);
            lastPosition = -1;
            player.setMediaSource(
                new ProgressiveMediaSource.Factory(() -> new TapoDataSource(hash), TapoStream.extractors())
                    .createMediaSource(MediaItem.fromUri(TapoDataSource.uriFor(host)))
            );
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
                        fail(tapoMessage(error, error.getErrorCodeName()));
                    }

                    @Override
                    public void onVideoSizeChanged(VideoSize size) {
                        if (size.width == 0 || size.height == 0) return;
                        ratio = size.width * size.pixelWidthHeightRatio / size.height;
                        updatePipParams();
                        applyZoom(false);
                    }
                }
            );
            playerView.setPlayer(player);
            player.setPlayWhenReady(true);
            player.prepare();
        }

        /** What the Tapo protocol said went wrong (e.g. the password), if that's the cause. */
        private String tapoMessage(Throwable error, String otherwise) {
            for (Throwable t = error; t != null; t = t.getCause()) {
                if (t instanceof TapoDataSource.TapoException) return t.getMessage();
            }
            return otherwise;
        }

        private void fail(String name) {
            if (errorAt > 0) return;
            errorAt = SystemClock.elapsedRealtime();
            errorName = name;
        }

        /** Takes the sign away at once. */
        void clearCry() {
            handler.removeCallbacks(hideCry);
            if (cryPulse != null) cryPulse.cancel();
            cryPulse = null;
            cryIcon.animate().cancel();
            cryIcon.setAlpha(0f);
            cryIcon.setScaleX(1f);
            cryIcon.setScaleY(1f);
            cryIcon.setVisibility(View.GONE);
        }

        void stop() {
            if (player == null) return;
            playerView.setPlayer(null);
            player.release();
            player = null;
        }
    }
}
