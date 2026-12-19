package ai.openidea.android.preview;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import javax.imageio.ImageIO;

/**
 * Localhost-only in-memory HTTP frame stream server for Interactive Mode and Animation Preview.
 *
 * Avoids writing 15-30 PNG files per second to disk by serving encoded PNG frames straight from
 * memory on the loopback interface with a per-session random bearer token.
 */
public final class FrameStreamServer implements AutoCloseable {
    public static final class FrameSnapshot {
        public final long seq;
        public final int width;
        public final int height;
        public final long pixelHash;
        public final byte[] pngBytes;

        public FrameSnapshot(long seq, int width, int height, long pixelHash, byte[] pngBytes) {
            this.seq = seq;
            this.width = width;
            this.height = height;
            this.pixelHash = pixelHash;
            this.pngBytes = pngBytes;
        }
    }

    private static final String BOUNDARY = "openideaframe";
    private final HttpServer server;
    private final String loopbackHost;
    private final String token;
    private final int port;
    private final AtomicLong seq = new AtomicLong(0);
    private final AtomicReference<FrameSnapshot> latest = new AtomicReference<>();
    private final Object frameMonitor = new Object();
    private volatile boolean closed;

    public FrameStreamServer(int requestedPort) throws IOException {
        byte[] raw = new byte[16];
        new SecureRandom().nextBytes(raw);
        this.token = HexFormat.of().formatHex(raw);

        InetAddress loopback = InetAddress.getLoopbackAddress();
        this.loopbackHost = loopback.getHostAddress();
        InetSocketAddress addr = new InetSocketAddress(loopback, Math.max(0, requestedPort));
        this.server = HttpServer.create(addr, 8);
        this.port = this.server.getAddress().getPort();
        this.server.createContext("/frame", this::handleSingleFrame);
        this.server.createContext("/stream", this::handleStream);
        this.server.setExecutor(Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "preview-frame-http");
            t.setDaemon(true);
            return t;
        }));
        this.server.start();
    }

    public int getPort() {
        return port;
    }

    public String getToken() {
        return token;
    }

    public String buildEndpointUrl(String path) {
        StringBuilder sb = new StringBuilder();
        sb.append("http").append("://").append(loopbackHost).append(':').append(port)
                .append(path).append("?token=").append(token);
        return sb.toString();
    }

    public String getFrameUrl() {
        return buildEndpointUrl("/frame");
    }

    public String getStreamUrl() {
        return buildEndpointUrl("/stream");
    }

    public FrameSnapshot getLatest() {
        return latest.get();
    }

    public FrameSnapshot publish(BufferedImage image, long pixelHash) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(64 * 1024);
        ImageIO.write(image, "PNG", baos);
        FrameSnapshot snap = new FrameSnapshot(
                seq.incrementAndGet(),
                image.getWidth(),
                image.getHeight(),
                pixelHash,
                baos.toByteArray());
        latest.set(snap);
        synchronized (frameMonitor) {
            frameMonitor.notifyAll();
        }
        return snap;
    }

    private boolean isAuthorized(HttpExchange ex) {
        String query = ex.getRequestURI().getRawQuery();
        if (query == null) {
            return false;
        }
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && "token".equals(pair.substring(0, eq))) {
                return token.equals(pair.substring(eq + 1));
            }
        }
        return false;
    }

    private void handleSingleFrame(HttpExchange ex) throws IOException {
        try {
            ex.getResponseHeaders().set("Access-Control-Allow-Origin", "*");
            ex.getResponseHeaders().set("Cache-Control", "no-store");
            if (!isAuthorized(ex)) {
                ex.sendResponseHeaders(403, -1);
                return;
            }
            FrameSnapshot snap = latest.get();
            if (snap == null) {
                ex.sendResponseHeaders(204, -1);
                return;
            }
            ex.getResponseHeaders().set("Content-Type", "image/png");
            ex.getResponseHeaders().set("X-Frame-Seq", Long.toString(snap.seq));
            ex.getResponseHeaders().set("X-Frame-Width", Integer.toString(snap.width));
            ex.getResponseHeaders().set("X-Frame-Height", Integer.toString(snap.height));
            ex.sendResponseHeaders(200, snap.pngBytes.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(snap.pngBytes);
            }
        } finally {
            ex.close();
        }
    }

    private void handleStream(HttpExchange ex) throws IOException {
        try {
            ex.getResponseHeaders().set("Access-Control-Allow-Origin", "*");
            ex.getResponseHeaders().set("Cache-Control", "no-store");
            if (!isAuthorized(ex)) {
                ex.sendResponseHeaders(403, -1);
                return;
            }
            ex.getResponseHeaders().set("Content-Type", "multipart/x-mixed-replace; boundary=" + BOUNDARY);
            ex.sendResponseHeaders(200, 0);
            OutputStream os = ex.getResponseBody();
            long lastSentSeq = -1;
            while (!closed) {
                FrameSnapshot snap = latest.get();
                if (snap == null || snap.seq == lastSentSeq) {
                    synchronized (frameMonitor) {
                        if (closed) {
                            break;
                        }
                        try {
                            frameMonitor.wait(500);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                    continue;
                }
                String header = "--" + BOUNDARY + "\r\n"
                        + "Content-Type: image/png\r\n"
                        + "Content-Length: " + snap.pngBytes.length + "\r\n"
                        + "X-Frame-Seq: " + snap.seq + "\r\n\r\n";
                os.write(header.getBytes(StandardCharsets.US_ASCII));
                os.write(snap.pngBytes);
                os.write("\r\n".getBytes(StandardCharsets.US_ASCII));
                os.flush();
                lastSentSeq = snap.seq;
            }
        } catch (IOException ignored) {
            // Client disconnected.
        } finally {
            ex.close();
        }
    }

    @Override
    public void close() {
        closed = true;
        synchronized (frameMonitor) {
            frameMonitor.notifyAll();
        }
        try {
            server.stop(0);
        } catch (Throwable ignored) {
        }
    }
}
