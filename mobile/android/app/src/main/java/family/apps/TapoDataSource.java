package family.apps;

import android.net.Uri;
import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

/**
 * A Tapo camera's video the way the Tapo app gets it, for cameras whose RTSP goes to sleep while the Tapo app still
 * plays. Port 8800, plain HTTP: a digest login with the Tapo account's (cloud) password, hashed, as user "admin",
 * then one JSON request for the preview, then a never-ending multipart answer whose video/mp2t parts are MPEG-TS,
 * each part AES-128-CBC encrypted on its own (key and IV from the login's nonce). This hands ExoPlayer the decrypted
 * MPEG-TS; TapoStream reads it. Unofficial (TP-Link doesn't document it): this follows go2rtc's pkg/tapo
 * (https://github.com/AlexxIT/go2rtc), and was checked against our cameras (H264 + 16 kHz μ-law sound).
 *
 * The URI is tapo://<camera host>?subtype=0 (HD) or 1 (the smaller stream); the password comes with the factory, so
 * it is never in a URI or a log.
 */
@OptIn(markerClass = UnstableApi.class)
final class TapoDataSource implements DataSource {
    /** A message for the person (the password was refused, the camera said no). */
    static final class TapoException extends IOException {
        TapoException(String message) {
            super(message);
        }
    }

    private static final int PORT = 8800;
    private static final int CONNECT_TIMEOUT_MS = 5000;
    /** The camera sends many parts a second: this long with nothing means the stream has died. */
    private static final int READ_TIMEOUT_MS = 5000;
    private static final int MAX_PART = 4 * 1024 * 1024;

    /** The tapo:// URI for the camera behind an rtsp:// address: same host, stream2 = the smaller stream. */
    static Uri uriFor(String rtspUrl) {
        Uri rtsp = Uri.parse(rtspUrl);
        String path = rtsp.getPath() == null ? "" : rtsp.getPath();
        int subtype = path.toLowerCase(Locale.ROOT).contains("stream2") ? 1 : 0;
        return new Uri.Builder().scheme("tapo").encodedAuthority(rtsp.getHost()).appendQueryParameter("subtype", String.valueOf(subtype)).build();
    }

    private final String cloudPassword;
    private Uri uri;
    private Socket socket;
    private InputStream in;
    private SecretKeySpec key;
    private IvParameterSpec iv;
    private Cipher cipher;
    private byte[] chunk = new byte[0];
    private int chunkPos;

    TapoDataSource(String cloudPassword) {
        this.cloudPassword = cloudPassword;
    }

    @Override
    public void addTransferListener(TransferListener transferListener) {}

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        uri = dataSpec.uri;
        String host = uri.getHost();
        if (host == null) throw new TapoException("No camera address");
        String resolution = "1".equals(uri.getQueryParameter("subtype")) ? "VGA" : "HD";

        socket = new Socket();
        socket.connect(new InetSocketAddress(host, PORT), CONNECT_TIMEOUT_MS);
        socket.setSoTimeout(READ_TIMEOUT_MS);
        socket.setTcpNoDelay(true);
        in = new BufferedInputStream(socket.getInputStream(), 64 * 1024);
        OutputStream out = socket.getOutputStream();

        // 1. Ask without a login: the camera answers 401 with its digest challenge.
        out.write(request(host, null));
        Map<String, String> head = new HashMap<>();
        String status = readHead(head);
        String challenge = head.getOrDefault("www-authenticate", "");
        if (!status.contains(" 401") || !challenge.startsWith("Digest")) throw new TapoException("Not a Tapo camera (" + status + ")");
        skip(head);

        // 2. The digest login, as "admin" with the hashed cloud password.
        String[] login = login(challenge);
        String realm = between(challenge, "realm"), nonce = between(challenge, "nonce"), qop = between(challenge, "qop");
        String cnonce = hex(randomBytes(16), false);
        String ha1 = md5Hex(login[0] + ":" + realm + ":" + login[1]);
        String ha2 = md5Hex("POST:/stream");
        String response = md5Hex(ha1 + ":" + nonce + ":00000001:" + cnonce + ":" + qop + ":" + ha2);
        String auth = "Digest username=\"" + login[0] + "\", realm=\"" + realm + "\", nonce=\"" + nonce + "\", uri=\"/stream\", qop=" + qop + ", nc=00000001, cnonce=\"" + cnonce + "\", response=\"" + response + "\"";
        String opaque = between(challenge, "opaque");
        if (!opaque.isEmpty()) auth += ", opaque=\"" + opaque + "\", algorithm=MD5";
        out.write(request(host, auth));
        head.clear();
        status = readHead(head);
        if (status.contains(" 401")) throw new TapoException("The camera didn't accept the Tapo password");
        if (!status.contains(" 200")) throw new TapoException("The camera said " + status);

        // 3. The stream's key, from the answer's nonce.
        String exchange = head.getOrDefault("key-exchange", "");
        String[] keyLogin = login(exchange);
        String nonce2 = between(exchange, "nonce");
        key = new SecretKeySpec(md5(nonce2 + ":" + keyLogin[1]), "AES");
        iv = new IvParameterSpec(md5(keyLogin[0] + ":" + nonce2));
        try {
            cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
        } catch (GeneralSecurityException e) {
            throw new IOException(e);
        }

        // 4. Ask for the preview: video at the resolution, and the camera's sound.
        String json = "{\"params\":{\"preview\":{\"audio\":[\"default\"],\"channels\":[0],\"resolutions\":[\"" + resolution + "\"]},\"method\":\"get\"},\"seq\":1,\"type\":\"request\"}";
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String part = "----client-stream-boundary--\r\nContent-Type: application/json\r\nContent-Length: " + body.length + "\r\n\r\n";
        out.write(part.getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.write("\r\n".getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
        chunk = new byte[0];
        chunkPos = 0;
        return C.LENGTH_UNSET;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (length == 0) return 0;
        while (chunkPos >= chunk.length) {
            byte[] next = nextVideo();
            if (next == null) return C.RESULT_END_OF_INPUT;
            chunk = next;
            chunkPos = 0;
        }
        int n = Math.min(length, chunk.length - chunkPos);
        System.arraycopy(chunk, chunkPos, buffer, offset, n);
        chunkPos += n;
        return n;
    }

    @Override
    public Uri getUri() {
        return uri;
    }

    @Override
    public void close() throws IOException {
        Socket s = socket;
        socket = null;
        in = null;
        if (s != null) s.close();
    }

    /** The next part's MPEG-TS, decrypted; null at the end of the stream. JSON parts are checked and skipped. */
    private byte[] nextVideo() throws IOException {
        Map<String, String> head = new HashMap<>();
        for (;;) {
            String line = readLine();
            if (line == null) return null;
            if (!line.startsWith("--")) continue; // the CRLF after a part's body
            head.clear();
            for (String h; (h = readLine()) != null && !h.isEmpty(); ) {
                int colon = h.indexOf(':');
                if (colon > 0) head.put(h.substring(0, colon).trim().toLowerCase(Locale.ROOT), h.substring(colon + 1).trim());
            }
            int size;
            try {
                size = Integer.parseInt(head.getOrDefault("content-length", ""));
            } catch (NumberFormatException e) {
                throw new IOException("Tapo stream: part without a length");
            }
            if (size < 0 || size > MAX_PART) throw new IOException("Tapo stream: bad part length " + size);
            byte[] data = readFully(size);
            String type = head.getOrDefault("content-type", "");
            if (type.equals("video/mp2t")) return "1".equals(head.get("x-if-encrypt")) ? decrypt(data) : data;
            if (type.equals("application/json")) checkAnswer(data);
        }
    }

    /** The camera's answer to the preview request says whether it was refused. */
    private static void checkAnswer(byte[] data) throws IOException {
        try {
            JSONObject json = new JSONObject(new String(data, StandardCharsets.UTF_8));
            if (!"response".equals(json.optString("type"))) return;
            JSONObject params = json.optJSONObject("params");
            int code = params == null ? 0 : params.optInt("error_code", 0);
            if (code != 0) throw new TapoException("The camera refused the stream (error " + code + ")");
        } catch (org.json.JSONException ignored) {
            // not ours to judge
        }
    }

    /** Each part is encrypted on its own, from the same IV. */
    private byte[] decrypt(byte[] data) throws IOException {
        try {
            cipher.init(Cipher.DECRYPT_MODE, key, iv);
            return cipher.doFinal(data);
        } catch (GeneralSecurityException e) {
            throw new IOException("Tapo stream: can't decrypt", e);
        }
    }

    /** The user name and password the camera expects for a header with encrypt_type: hashed cloud password as admin. */
    private String[] login(String header) {
        // https://nvd.nist.gov/vuln/detail/CVE-2022-37255: some firmware has a fixed login (go2rtc does the same).
        if (header.contains("username=\"none\"")) return new String[] { "none", "TPL075526460603" };
        boolean sha256 = header.contains("encrypt_type=\"3\"");
        return new String[] { "admin", hex(digest(sha256 ? "SHA-256" : "MD5", cloudPassword), true) };
    }

    private static byte[] request(String host, String auth) {
        String s = "POST /stream HTTP/1.1\r\nHost: " + host + ":" + PORT + "\r\nContent-Type: multipart/mixed; boundary=--client-stream-boundary--\r\n"
            + (auth == null ? "" : "Authorization: " + auth + "\r\n") + "Content-Length: 0\r\n\r\n";
        return s.getBytes(StandardCharsets.ISO_8859_1);
    }

    /** Reads a response's status line and headers (names lower case); returns the status line. */
    private String readHead(Map<String, String> head) throws IOException {
        String status = readLine();
        if (status == null) throw new EOFException("The camera closed the connection");
        for (String h; (h = readLine()) != null && !h.isEmpty(); ) {
            int colon = h.indexOf(':');
            if (colon > 0) head.put(h.substring(0, colon).trim().toLowerCase(Locale.ROOT), h.substring(colon + 1).trim());
        }
        return status;
    }

    private void skip(Map<String, String> head) throws IOException {
        String length = head.get("content-length");
        if (length != null) readFully(Integer.parseInt(length.trim()));
    }

    /** One line without its CRLF; null at the end of the stream. */
    private String readLine() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream(64);
        for (int b; (b = in.read()) != '\n'; ) {
            if (b < 0) return line.size() == 0 ? null : line.toString("ISO-8859-1");
            if (line.size() > 8192) throw new IOException("Tapo stream: line too long");
            line.write(b);
        }
        String s = line.toString("ISO-8859-1");
        return s.endsWith("\r") ? s.substring(0, s.length() - 1) : s;
    }

    private byte[] readFully(int size) throws IOException {
        byte[] data = new byte[size];
        for (int got = 0; got < size; ) {
            int n = in.read(data, got, size - got);
            if (n < 0) throw new EOFException("The camera closed the connection");
            got += n;
        }
        return data;
    }

    private static String between(String header, String name) {
        String start = name + "=\"";
        int i = header.indexOf(start);
        if (i < 0) return "";
        int j = header.indexOf('"', i + start.length());
        return j < 0 ? "" : header.substring(i + start.length(), j);
    }

    private static byte[] digest(String algorithm, String text) {
        try {
            return MessageDigest.getInstance(algorithm).digest(text.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    private static byte[] md5(String text) {
        return digest("MD5", text);
    }

    private static String md5Hex(String text) {
        return hex(md5(text), false);
    }

    private static String hex(byte[] bytes, boolean upper) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(upper ? "%02X" : "%02x", b));
        return sb.toString();
    }

    private static byte[] randomBytes(int n) {
        byte[] b = new byte[n];
        new SecureRandom().nextBytes(b);
        return b;
    }
}
