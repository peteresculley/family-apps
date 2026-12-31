package family.apps;

import android.app.DownloadManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.widget.Toast;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The whole app is the web page at server.url (see mobile/build.mjs), shown in Capacitor's WebView.
 * This adds what a browser would do that a bare WebView doesn't: saving downloads (Messages attachments).
 * It also keeps the app up to date (Updater).
 * Its plugins: the camera player and crying alerts (Sleep), location sharing (Family).
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(CameraPlayerPlugin.class);
        registerPlugin(CryListenerPlugin.class);
        registerFlavorPlugin("family.apps.location.LocationPlugin");
        super.onCreate(savedInstanceState);
        getBridge().getWebView().setDownloadListener(this::download);
        if (savedInstanceState == null) Usage.opened(this, getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Usage.opened(this, intent);
    }

    @Override
    public void onStart() {
        super.onStart();
        Updater.opened(this);
    }

    /** Something may have been logged: show it in the home screen widget (Sleep, Today), once it has reached the server. */
    @Override
    public void onStop() {
        super.onStop();
        SleepWidget.refresh(this, 1500, null);
        TodayWidget.refresh(this, 1500, null);
    }

    /** A plugin only some apps have (the Family app's location sharing is in src/location/, built into it alone). */
    @SuppressWarnings("unchecked")
    private void registerFlavorPlugin(String className) {
        try {
            registerPlugin((Class<? extends Plugin>) Class.forName(className));
        } catch (ClassNotFoundException e) {
            // Not in this app.
        }
    }

    private void download(String url, String userAgent, String contentDisposition, String mimeType, long length) {
        String name = fileName(url, contentDisposition, mimeType);
        DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setMimeType(mimeType)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
        // The download runs outside the WebView, so pass on the session cookie.
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) req.addRequestHeader("Cookie", cookie);
        req.addRequestHeader("User-Agent", userAgent);
        getSystemService(DownloadManager.class).enqueue(req);
        Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
    }

    private static final Pattern UTF8_FILENAME = Pattern.compile("filename\\*=UTF-8''([^;]+)", Pattern.CASE_INSENSITIVE);

    /** The server names files with filename*=UTF-8''…, which URLUtil doesn't read. */
    static String fileName(String url, String contentDisposition, String mimeType) {
        if (contentDisposition != null) {
            Matcher m = UTF8_FILENAME.matcher(contentDisposition);
            if (m.find()) {
                String name = URLDecoder.decode(m.group(1).trim(), StandardCharsets.UTF_8).replaceAll("[/\\\\]", "_");
                if (!name.isBlank()) return name;
            }
        }
        return URLUtil.guessFileName(url, contentDisposition, mimeType);
    }
}
