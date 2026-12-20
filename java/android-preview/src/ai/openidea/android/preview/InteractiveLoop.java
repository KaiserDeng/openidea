package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RecyclableImage;
import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.ViewInfo;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Owns a persistent layoutlib {@link RenderSession} for Interactive Mode and Animation Preview.
 *
 * All layoutlib mutations and renders run strictly on a single dedicated thread with the
 * project's context class loader. A timed ~30fps frame pump advances Compose ripples,
 * animations, and LaunchedEffects, automatically idling once consecutive frames stabilize.
 */
public final class InteractiveLoop implements AutoCloseable {
    public static final long ACTIVE_FRAME_INTERVAL_MS = 33L;
    public static final int IDLE_STABLE_FRAMES = 10;
    private static final long MIN_EVENT_STEP_NANOS = TimeUnit.MILLISECONDS.toNanos(16L);
    private static final long MAX_EVENT_STEP_NANOS = TimeUnit.MILLISECONDS.toNanos(100L);
    private static final int KEY_ACTION_DOWN = 0;
    private static final int KEY_ACTION_UP = 1;
    private static final int META_SHIFT_ON = 1;
    private static final int META_SHIFT_LEFT_ON = 64;
    private static final int VIRTUAL_KEYBOARD_DEVICE_ID = -1;

    private final Callable<RenderSession> sessionFactory;
    private volatile RenderSession session;
    /**
     * Reused ARGB frame buffer that every rendered frame is copied into once. Hashing and the
     * raw RGBA conversion both read from this buffer, so a changed frame is copied and
     * serialized exactly once instead of allocating a fresh copy per frame.
     */
    private BufferedImage frameBuffer;
    private Graphics2D frameGraphics;
    private int[] frameData;
    private boolean hasFrame;
    private final ClassLoader projectClassLoader;
    private final PreviewLayoutLog log;
    private final AnimationSupport animationSupport;
    private final FrameStreamServer frameServer;
    /** Shared permanent render executor owned by BridgeHost; never shut down here. */
    private final ExecutorService renderExecutor;
    private final ScheduledExecutorService pumpScheduler;

    private final long bootNanos = TimeUnit.SECONDS.toNanos(1);
    private final AtomicLong elapsedNanos = new AtomicLong(0L);
    private final AtomicLong lastWallNanos = new AtomicLong(0L);
    private final AtomicLong lastPublishedHash = new AtomicLong(0L);
    private final AtomicInteger stableFrameCount = new AtomicInteger(0);
    private final AtomicInteger totalFramesRendered = new AtomicInteger(0);
    private final AtomicBoolean activePump = new AtomicBoolean(false);
    private final AtomicBoolean idleEntered = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile ScheduledFuture<?> pumpTask;

    public InteractiveLoop(
            Callable<RenderSession> sessionFactory,
            ExecutorService renderExecutor,
            ClassLoader projectClassLoader,
            PreviewLayoutLog log,
            AnimationSupport animationSupport,
            FrameStreamServer frameServer) {
        this.sessionFactory = sessionFactory;
        this.renderExecutor = renderExecutor;
        this.projectClassLoader = projectClassLoader;
        this.log = log;
        this.animationSupport = animationSupport;
        this.frameServer = frameServer;
        this.pumpScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "preview-frame-pump");
            t.setDaemon(true);
            return t;
        });
    }

    public FrameStreamServer.FrameSnapshot start(boolean startAutoPump) throws Exception {
        FrameStreamServer.FrameSnapshot initial = runOnRenderThread(() -> {
            if (session == null) {
                session = sessionFactory.call();
            }
            RenderSession s = session;
            s.setSystemBootTimeNanos(bootNanos);
            s.setSystemTimeNanos(bootNanos);
            s.setElapsedFrameTimeNanos(0L);
            Result res = ComposeSession.advanceAndRender(s, log);
            if (res == null || !res.isSuccess()) {
                throw new IllegalStateException("Initial interactive render failed: "
                        + (res != null ? res.getErrorMessage() : "null"));
            }
            elapsedNanos.set(3L * 16_666_667L);
            lastWallNanos.set(System.nanoTime());
            grantWindowFocus(s);
            long focusElapsed = elapsedNanos.addAndGet(MIN_EVENT_STEP_NANOS);
            long focusNow = bootNanos + focusElapsed;
            s.setSystemTimeNanos(focusNow);
            s.setElapsedFrameTimeNanos(focusElapsed);
            s.executeCallbacks(focusNow);
            s.render();
            s.execute(() -> animationSupport.attachSession(s));
            return captureAndPublish(true);
        });
        if (startAutoPump) {
            wakePump();
        }
        return initial;
    }

    private long advanceElapsedMonotonic(long minStepNanos) {
        long nowWall = System.nanoTime();
        long prevWall = lastWallNanos.getAndSet(nowWall);
        long delta = prevWall > 0L
                ? Math.max(minStepNanos, Math.min(nowWall - prevWall, MAX_EVENT_STEP_NANOS))
                : minStepNanos;
        return elapsedNanos.addAndGet(delta);
    }

    public String getFrameUrl() {
        return frameServer != null ? frameServer.getFrameUrl() : null;
    }

    public String getStreamUrl() {
        return frameServer != null ? frameServer.getStreamUrl() : null;
    }

    /** Per-session bearer token for the frame endpoints; sent as {@code X-Preview-Token}. */
    public String getFrameToken() {
        return frameServer != null ? frameServer.getToken() : null;
    }

    public AnimationSupport getAnimationSupport() {
        return animationSupport;
    }

    public int getTotalFramesRendered() {
        return totalFramesRendered.get();
    }

    public boolean hasEnteredIdle() {
        return idleEntered.get();
    }

    public void sendTouch(String action, int x, int y) throws Exception {
        RenderSession.TouchEventType type = parseTouchAction(action);
        boolean dragging = type == RenderSession.TouchEventType.DRAG;
        boolean releasing = type == RenderSession.TouchEventType.RELEASE;
        runOnRenderThread(() -> {
            long elapsed = advanceElapsedMonotonic(MIN_EVENT_STEP_NANOS);
            long nowNanos = bootNanos + elapsed;
            session.setSystemTimeNanos(nowNanos);
            session.setElapsedFrameTimeNanos(elapsed);
            session.triggerTouchEvent(type, x, y);
            session.executeCallbacks(nowNanos);
            if (!dragging) {
                // Press/release get an immediate frame; moves are coalesced by the 30fps pump
                // so a drag never queues a full render per pointer event.
                session.render();
                if (releasing) {
                    // Advance one additional frame on release so Compose's clickable/ripple
                    // snapshot notification applies and draws immediately.
                    long followElapsed = elapsedNanos.addAndGet(MIN_EVENT_STEP_NANOS);
                    long followNow = bootNanos + followElapsed;
                    session.setSystemTimeNanos(followNow);
                    session.setElapsedFrameTimeNanos(followElapsed);
                    session.executeCallbacks(followNow);
                    session.render();
                }
                captureAndPublish(false);
            }
            return null;
        });
        wakePump();
    }

    public void sendKey(String keyName) throws Exception {
        if (keyName == null || keyName.isEmpty()) {
            return;
        }
        runOnRenderThread(() -> {
            long downElapsed = advanceElapsedMonotonic(MIN_EVENT_STEP_NANOS);
            long downNanos = bootNanos + downElapsed;
            long downMillis = TimeUnit.NANOSECONDS.toMillis(downNanos);
            session.setSystemTimeNanos(downNanos);
            session.setElapsedFrameTimeNanos(downElapsed);

            if (keyName.startsWith("TEXT:") && keyName.length() > 5) {
                String text = keyName.substring(5);
                commitTextToComposeInputConnection(text, false);
            } else {
                KeySpec spec = resolveKeySpec(keyName);
                if (spec != null) {
                    Object downEvent = createKeyEvent(downMillis, downMillis, KEY_ACTION_DOWN, spec.keyCode, spec.metaState);
                    Object upEvent = createKeyEvent(downMillis, downMillis + 16L, KEY_ACTION_UP, spec.keyCode, spec.metaState);
                    if (downEvent != null) {
                        Method trigger = session.getClass().getMethod("triggerKeyEvent", downEvent.getClass());
                        trigger.invoke(session, downEvent);
                        session.executeCallbacks(downNanos);
                        if (upEvent != null) {
                            long upElapsed = elapsedNanos.addAndGet(MIN_EVENT_STEP_NANOS);
                            long upNanos = bootNanos + upElapsed;
                            session.setSystemTimeNanos(upNanos);
                            session.setElapsedFrameTimeNanos(upElapsed);
                            trigger.invoke(session, upEvent);
                            session.executeCallbacks(upNanos);
                        }
                    }
                }
                if (spec != null && spec.commitText != null) {
                    commitTextToComposeInputConnection(spec.commitText, false);
                } else if ("DEL".equalsIgnoreCase(keyName.trim())) {
                    commitTextToComposeInputConnection(null, true);
                }
            }
            long renderElapsed = elapsedNanos.addAndGet(MIN_EVENT_STEP_NANOS);
            long renderNow = bootNanos + renderElapsed;
            session.setSystemTimeNanos(renderNow);
            session.setElapsedFrameTimeNanos(renderElapsed);
            session.executeCallbacks(renderNow);
            session.render();
            captureAndPublish(false);
            return null;
        });
        wakePump();
    }

    public FrameStreamServer.FrameSnapshot setClockTime(String animationId, long timeMs) throws Exception {
        pausePump();
        return runOnRenderThread(() -> {
            long targetNanos = TimeUnit.MILLISECONDS.toNanos(Math.max(0L, timeMs));
            session.execute(() -> animationSupport.setClockTimeMs(animationId, timeMs));
            elapsedNanos.set(targetNanos);
            long nowNanos = bootNanos + targetNanos;
            session.setSystemTimeNanos(nowNanos);
            session.setElapsedFrameTimeNanos(targetNanos);
            // One executeCallbacks + render pass is enough to apply the clock seek without
            // saturating the single render thread at 4x cost during 30fps playback.
            session.executeCallbacks(nowNanos);
            session.render();
            return captureAndPublish(true);
        });
    }

    public FrameStreamServer.FrameSnapshot updateAnimationStates(
            String animationId, Object fromState, Object toState) throws Exception {
        pausePump();
        return runOnRenderThread(() -> {
            session.execute(() -> animationSupport.updateStates(animationId, fromState, toState));
            long nowNanos = bootNanos + elapsedNanos.get();
            session.executeCallbacks(nowNanos);
            session.render();
            return captureAndPublish(true);
        });
    }

    /**
     * Deterministically advances {@code frameCount} frames by {@code stepMs} each on the render
     * thread. Used by M0b CLI verification so tests are reproducible without wall-clock flakes.
     */
    public BufferedImage stepFramesSync(int frameCount, long stepMs) throws Exception {
        return runOnRenderThread(() -> {
            long stepNanos = TimeUnit.MILLISECONDS.toNanos(Math.max(1L, stepMs));
            BufferedImage latestImg = null;
            for (int i = 0; i < frameCount; i++) {
                long elapsed = elapsedNanos.addAndGet(stepNanos);
                long now = bootNanos + elapsed;
                session.setSystemTimeNanos(now);
                session.setElapsedFrameTimeNanos(elapsed);
                session.executeCallbacks(now);
                Result res = session.render();
                if (res != null && !res.isSuccess()) {
                    throw new IllegalStateException("Frame step failed: " + res.getErrorMessage());
                }
                captureAndPublish(false);
                latestImg = copyFrameBuffer();
            }
            return latestImg != null ? latestImg : extractImage();
        });
    }

    public BufferedImage captureImageSync() throws Exception {
        return runOnRenderThread(() -> (frameBuffer != null) ? copyFrameBuffer() : extractImage());
    }

    private void ensureFrameBuffer(int w, int h) {
        if (frameBuffer != null && frameBuffer.getWidth() == w && frameBuffer.getHeight() == h) {
            return;
        }
        if (frameGraphics != null) {
            frameGraphics.dispose();
        }
        frameBuffer = new BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB);
        frameGraphics = frameBuffer.createGraphics();
        frameGraphics.setComposite(java.awt.AlphaComposite.Src);
        frameData = ((java.awt.image.DataBufferInt) frameBuffer.getRaster().getDataBuffer()).getData();
    }

    private BufferedImage copyFrameBuffer() {
        if (frameBuffer == null) {
            return extractImage();
        }
        BufferedImage copy = new BufferedImage(
                frameBuffer.getWidth(), frameBuffer.getHeight(), BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = copy.createGraphics();
        try {
            g.drawImage(frameBuffer, 0, 0, null);
        } finally {
            g.dispose();
        }
        return copy;
    }

    public int[] findTapTargetSync(int fallbackWidth, int fallbackHeight) throws Exception {
        return runOnRenderThread(() -> {
            List<ViewInfo> roots = session.getRootViews();
            if (roots != null) {
                int[] found = findClickableCenter(roots, 0, 0);
                if (found != null) {
                    return found;
                }
            }
            int x = Math.max(1, fallbackWidth / 4);
            int y = Math.max(1, (int) Math.round(fallbackHeight * 0.65));
            return new int[] { x, y };
        });
    }

    private static int[] findClickableCenter(List<ViewInfo> infos, int offsetX, int offsetY) {
        for (ViewInfo info : infos) {
            if (info == null) {
                continue;
            }
            int left = offsetX + info.getLeft();
            int top = offsetY + info.getTop();
            int right = offsetX + info.getRight();
            int bottom = offsetY + info.getBottom();
            Object view = info.getViewObject();
            if (view != null) {
                String cls = view.getClass().getName();
                if (cls.endsWith("Button") && right > left && bottom > top) {
                    return new int[] { (left + right) / 2, (top + bottom) / 2 };
                }
            }
            List<ViewInfo> children = info.getChildren();
            if (children != null && !children.isEmpty()) {
                int[] childHit = findClickableCenter(children, left, top);
                if (childHit != null) {
                    return childHit;
                }
            }
        }
        return null;
    }

    public void wakePump() {
        if (closed.get()) {
            return;
        }
        stableFrameCount.set(0);
        if (activePump.compareAndSet(false, true)) {
            pumpTask = pumpScheduler.scheduleAtFixedRate(
                    this::pumpTick,
                    ACTIVE_FRAME_INTERVAL_MS,
                    ACTIVE_FRAME_INTERVAL_MS,
                    TimeUnit.MILLISECONDS);
        }
    }

    public void pausePump() {
        activePump.set(false);
        ScheduledFuture<?> task = pumpTask;
        if (task != null) {
            task.cancel(false);
            pumpTask = null;
        }
    }

    private void pumpTick() {
        if (closed.get() || !activePump.get()) {
            pausePump();
            return;
        }
        try {
            runOnRenderThread(() -> {
                long elapsed = elapsedNanos.addAndGet(TimeUnit.MILLISECONDS.toNanos(ACTIVE_FRAME_INTERVAL_MS));
                long now = bootNanos + elapsed;
                session.setSystemTimeNanos(now);
                session.setElapsedFrameTimeNanos(elapsed);
                session.executeCallbacks(now);
                Result res = session.render();
                if (res != null && res.isSuccess()) {
                    captureAndPublish(false);
                }
                return null;
            });
            if (stableFrameCount.get() >= IDLE_STABLE_FRAMES) {
                idleEntered.set(true);
                pausePump();
            }
        } catch (Throwable t) {
            System.err.println("[preview] Interactive pump tick error: " + t);
            pausePump();
        }
    }

    private FrameStreamServer.FrameSnapshot captureAndPublish(boolean forcePublish) throws IOException {
        Frame frame = readFrame(forcePublish);
        if (frame == null) {
            return frameServer != null ? frameServer.getLatest() : null;
        }
        totalFramesRendered.incrementAndGet();
        if (frame.image == null) {
            // Pixels are unchanged: nothing is copied, encoded or published.
            stableFrameCount.incrementAndGet();
            return frameServer != null ? frameServer.getLatest() : null;
        }
        stableFrameCount.set(0);
        lastPublishedHash.set(frame.hash);
        hasFrame = true;
        if (frameServer != null) {
            return frameServer.publish(frame.image, frame.hash);
        }
        return null;
    }

    /** A rendered frame: {@code image} is null when the pixels match the last published frame. */
    private static final class Frame {
        final BufferedImage image;
        final long hash;

        Frame(BufferedImage image, long hash) {
            this.image = image;
            this.hash = hash;
        }
    }

    /**
     * Draws the pooled layoutlib frame into the reused frame buffer and hashes those pixels.
     * The returned image is that shared buffer; callers must publish/copy it before the next
     * frame is read (the render thread is the only writer).
     */
    private Frame readFrame(boolean forceCopy) {
        RecyclableImage recyclable = null;
        try {
            recyclable = session.getRecyclableImage();
            if (recyclable != null && recyclable.isValid()) {
                int w = recyclable.getWidth();
                int h = recyclable.getHeight();
                ensureFrameBuffer(w, h);
                recyclable.drawImageTo(frameGraphics, 0, 0, w, h, 0, 0, w, h);
                long hash = hashFrameBuffer();
                if (!forceCopy && hasFrame && hash == lastPublishedHash.get()) {
                    return new Frame(null, hash);
                }
                return new Frame(frameBuffer, hash);
            }
            BufferedImage image = session.getImage();
            if (image == null) {
                return null;
            }
            ensureFrameBuffer(image.getWidth(), image.getHeight());
            frameGraphics.drawImage(image, 0, 0, null);
            long hash = hashFrameBuffer();
            if (!forceCopy && hasFrame && hash == lastPublishedHash.get()) {
                return new Frame(null, hash);
            }
            return new Frame(frameBuffer, hash);
        } finally {
            if (recyclable != null) {
                recyclable.close();
            }
        }
    }

    private long hashFrameBuffer() {
        int[] data = frameData;
        long hash = 0xcbf29ce484222325L;
        for (int i = 0, n = data.length; i < n; i++) {
            hash ^= (data[i] & 0xffffffffL);
            hash *= 0x100000001b3L;
        }
        return hash;
    }

    private BufferedImage extractImage() {
        BufferedImage image = null;
        try (RecyclableImage recyclable = session.getRecyclableImage()) {
            if (recyclable != null && recyclable.isValid()) {
                image = recyclable.getCopy();
            }
        }
        if (image == null) {
            image = session.getImage();
        }
        return image;
    }

    private <T> T runOnRenderThread(Callable<T> task) throws Exception {
        if (closed.get()) {
            throw new IllegalStateException("InteractiveLoop is closed");
        }
        try {
            return renderExecutor.submit(() -> {
                ClassLoader prev = Thread.currentThread().getContextClassLoader();
                try {
                    Thread.currentThread().setContextClassLoader(projectClassLoader);
                    return task.call();
                } finally {
                    Thread.currentThread().setContextClassLoader(prev);
                }
            }).get();
        } catch (ExecutionException ee) {
            Throwable cause = ee.getCause();
            if (cause instanceof Exception ex) {
                throw ex;
            }
            throw new RuntimeException(cause);
        }
    }

    private static RenderSession.TouchEventType parseTouchAction(String action) {
        if (action == null) {
            return RenderSession.TouchEventType.PRESS;
        }
        return switch (action.trim().toLowerCase(Locale.ROOT)) {
            case "down", "press" -> RenderSession.TouchEventType.PRESS;
            case "move", "drag" -> RenderSession.TouchEventType.DRAG;
            case "up", "release", "cancel" -> RenderSession.TouchEventType.RELEASE;
            default -> RenderSession.TouchEventType.PRESS;
        };
    }

    private static final class KeySpec {
        final int keyCode;
        final int metaState;
        final String commitText;

        KeySpec(int keyCode, int metaState, String commitText) {
            this.keyCode = keyCode;
            this.metaState = metaState;
            this.commitText = commitText;
        }
    }

    private Object createKeyEvent(long downTime, long eventTime, int action, int keyCode, int metaState) {
        if (keyCode <= 0) {
            return null;
        }
        try {
            Class<?> keyEventClass = Class.forName("android.view.KeyEvent", true, projectClassLoader);
            Constructor<?> ctor = keyEventClass.getConstructor(
                    long.class, long.class, int.class, int.class, int.class, int.class, int.class, int.class);
            return ctor.newInstance(downTime, eventTime, action, keyCode, 0, metaState, VIRTUAL_KEYBOARD_DEVICE_ID, 0);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to construct KeyEvent(code=" + keyCode + "): " + t);
            return null;
        }
    }

    private KeySpec resolveKeySpec(String rawKey) {
        if (rawKey == null || rawKey.isEmpty()) {
            return null;
        }
        if (rawKey.length() == 1) {
            char ch = rawKey.charAt(0);
            int shift = META_SHIFT_ON | META_SHIFT_LEFT_ON;
            if (ch >= 'a' && ch <= 'z') {
                return new KeySpec(lookupKeyCode("KEYCODE_" + Character.toUpperCase(ch)), 0, rawKey);
            }
            if (ch >= 'A' && ch <= 'Z') {
                return new KeySpec(lookupKeyCode("KEYCODE_" + ch), shift, rawKey);
            }
            if (ch >= '0' && ch <= '9') {
                return new KeySpec(lookupKeyCode("KEYCODE_" + ch), 0, rawKey);
            }
            return switch (ch) {
                case ' ' -> new KeySpec(lookupKeyCode("KEYCODE_SPACE"), 0, " ");
                case '.' -> new KeySpec(lookupKeyCode("KEYCODE_PERIOD"), 0, ".");
                case ',' -> new KeySpec(lookupKeyCode("KEYCODE_COMMA"), 0, ",");
                case '-' -> new KeySpec(lookupKeyCode("KEYCODE_MINUS"), 0, "-");
                case '=' -> new KeySpec(lookupKeyCode("KEYCODE_EQUALS"), 0, "=");
                case '[' -> new KeySpec(lookupKeyCode("KEYCODE_LEFT_BRACKET"), 0, "[");
                case ']' -> new KeySpec(lookupKeyCode("KEYCODE_RIGHT_BRACKET"), 0, "]");
                case '\\' -> new KeySpec(lookupKeyCode("KEYCODE_BACKSLASH"), 0, "\\");
                case ';' -> new KeySpec(lookupKeyCode("KEYCODE_SEMICOLON"), 0, ";");
                case '\'' -> new KeySpec(lookupKeyCode("KEYCODE_APOSTROPHE"), 0, "'");
                case '/' -> new KeySpec(lookupKeyCode("KEYCODE_SLASH"), 0, "/");
                case '`' -> new KeySpec(lookupKeyCode("KEYCODE_GRAVE"), 0, "`");
                case '@' -> new KeySpec(lookupKeyCode("KEYCODE_AT"), 0, "@");
                case '#' -> new KeySpec(lookupKeyCode("KEYCODE_POUND"), 0, "#");
                case '*' -> new KeySpec(lookupKeyCode("KEYCODE_STAR"), 0, "*");
                case '+' -> new KeySpec(lookupKeyCode("KEYCODE_PLUS"), 0, "+");
                case '!' -> new KeySpec(lookupKeyCode("KEYCODE_1"), shift, "!");
                case '$' -> new KeySpec(lookupKeyCode("KEYCODE_4"), shift, "$");
                case '%' -> new KeySpec(lookupKeyCode("KEYCODE_5"), shift, "%");
                case '^' -> new KeySpec(lookupKeyCode("KEYCODE_6"), shift, "^");
                case '&' -> new KeySpec(lookupKeyCode("KEYCODE_7"), shift, "&");
                case '(' -> new KeySpec(lookupKeyCode("KEYCODE_9"), shift, "(");
                case ')' -> new KeySpec(lookupKeyCode("KEYCODE_0"), shift, ")");
                case '_' -> new KeySpec(lookupKeyCode("KEYCODE_MINUS"), shift, "_");
                case '{' -> new KeySpec(lookupKeyCode("KEYCODE_LEFT_BRACKET"), shift, "{");
                case '}' -> new KeySpec(lookupKeyCode("KEYCODE_RIGHT_BRACKET"), shift, "}");
                case '|' -> new KeySpec(lookupKeyCode("KEYCODE_BACKSLASH"), shift, "|");
                case ':' -> new KeySpec(lookupKeyCode("KEYCODE_SEMICOLON"), shift, ":");
                case '"' -> new KeySpec(lookupKeyCode("KEYCODE_APOSTROPHE"), shift, "\"");
                case '<' -> new KeySpec(lookupKeyCode("KEYCODE_COMMA"), shift, "<");
                case '>' -> new KeySpec(lookupKeyCode("KEYCODE_PERIOD"), shift, ">");
                case '?' -> new KeySpec(lookupKeyCode("KEYCODE_SLASH"), shift, "?");
                case '~' -> new KeySpec(lookupKeyCode("KEYCODE_GRAVE"), shift, "~");
                default -> new KeySpec(0, 0, rawKey);
            };
        }
        String normalized = rawKey.trim().toUpperCase(Locale.ROOT);
        String commitText = "SPACE".equals(normalized) ? " " : null;
        int code = lookupKeyCode(normalized.startsWith("KEYCODE_") ? normalized : ("KEYCODE_" + normalized));
        return code > 0 ? new KeySpec(code, 0, commitText) : null;
    }

    private int lookupKeyCode(String fieldName) {
        try {
            Class<?> keyEventClass = Class.forName("android.view.KeyEvent", true, projectClassLoader);
            Field f = keyEventClass.getField(fieldName);
            return f.getInt(null);
        } catch (Throwable ignored) {
            return 0;
        }
    }

    /**
     * Layoutlib sessions start with hasWindowFocus=false; dispatchWindowFocusChanged(true)
     * activates AndroidComposeView's WindowInfo.isWindowFocused and FocusOwner so TextField,
     * focusable controls, and KeyEvents work.
     */
    private static void grantWindowFocus(RenderSession s) {
        try {
            List<ViewInfo> roots = s.getRootViews();
            if (roots == null) {
                return;
            }
            for (ViewInfo root : roots) {
                Object rootView = root != null ? root.getViewObject() : null;
                if (rootView == null) {
                    continue;
                }
                try {
                    Method m = rootView.getClass().getMethod("dispatchWindowFocusChanged", boolean.class);
                    m.invoke(rootView, Boolean.TRUE);
                } catch (Throwable ignored) {
                }
                Object composeView = findAndroidComposeView(root);
                if (composeView != null) {
                    try {
                        Method setFocusable = composeView.getClass().getMethod("setFocusableInTouchMode", boolean.class);
                        setFocusable.invoke(composeView, Boolean.TRUE);
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = composeView.getClass().getMethod("onWindowFocusChanged", boolean.class);
                        m.invoke(composeView, Boolean.TRUE);
                    } catch (Throwable ignored) {
                    }
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static Object findAndroidComposeView(ViewInfo info) {
        if (info == null) {
            return null;
        }
        Object view = info.getViewObject();
        if (view != null && view.getClass().getName().contains("AndroidComposeView")) {
            return view;
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                Object found = findAndroidComposeView(child);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    /**
     * Jetpack Compose TextField/BasicTextField consumes text via InputConnection.commitText
     * rather than raw hardware KeyEvents. Locate AndroidComposeView in the view tree and
     * forward printable text or backspace through its InputConnection.
     */
    private void commitTextToComposeInputConnection(String text, boolean deleteBackward) {
        try {
            List<ViewInfo> roots = session.getRootViews();
            if (roots == null) {
                return;
            }
            Object composeView = null;
            for (ViewInfo root : roots) {
                Object rootView = root != null ? root.getViewObject() : null;
                if (rootView != null) {
                    try {
                        Method findFocus = rootView.getClass().getMethod("findFocus");
                        Object focused = findFocus.invoke(rootView);
                        if (focused != null && focused.getClass().getName().contains("AndroidComposeView")) {
                            composeView = focused;
                            break;
                        }
                    } catch (Throwable ignored) {
                    }
                }
                composeView = findAndroidComposeView(root);
                if (composeView != null) {
                    break;
                }
            }
            if (composeView == null) {
                return;
            }
            Class<?> editorInfoClass = Class.forName("android.view.inputmethod.EditorInfo", true, projectClassLoader);
            Object editorInfo = editorInfoClass.getConstructor().newInstance();
            Method onCreateIc = composeView.getClass().getMethod("onCreateInputConnection", editorInfoClass);
            Object ic = onCreateIc.invoke(composeView, editorInfo);
            if (ic == null) {
                return;
            }
            if (deleteBackward) {
                Method del = ic.getClass().getMethod("deleteSurroundingText", int.class, int.class);
                del.invoke(ic, 1, 0);
            } else if (text != null) {
                Method commit = ic.getClass().getMethod("commitText", CharSequence.class, int.class);
                commit.invoke(ic, text, 1);
            }
        } catch (Throwable ignored) {
        }
    }

    public static long computeImageHash(BufferedImage img) {
        int w = img.getWidth();
        int h = img.getHeight();
        if (img.getType() == BufferedImage.TYPE_INT_ARGB) {
            var db = img.getRaster().getDataBuffer();
            if (db instanceof java.awt.image.DataBufferInt dbi
                    && dbi.getOffset() == 0
                    && dbi.getData().length == w * h) {
                int[] data = dbi.getData();
                long hash = 0xcbf29ce484222325L;
                for (int i = 0, n = data.length; i < n; i++) {
                    hash ^= (data[i] & 0xffffffffL);
                    hash *= 0x100000001b3L;
                }
                return hash;
            }
        }
        long hash = 0xcbf29ce484222325L;
        int[] row = new int[w];
        for (int y = 0; y < h; y++) {
            img.getRGB(0, y, w, 1, row, 0, w);
            for (int x = 0; x < w; x++) {
                hash ^= (row[x] & 0xffffffffL);
                hash *= 0x100000001b3L;
            }
        }
        return hash;
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        pausePump();
        pumpScheduler.shutdownNow();
        try {
            renderExecutor.submit(() -> {
                RenderSession s = session;
                session = null;
                if (s != null) {
                    try {
                        s.releaseRender();
                    } catch (Throwable ignored) {
                    }
                    try {
                        s.dispose();
                    } catch (Throwable ignored) {
                    }
                }
                if (frameGraphics != null) {
                    try {
                        frameGraphics.dispose();
                    } catch (Throwable ignored) {
                    }
                    frameGraphics = null;
                }
                frameBuffer = null;
                frameData = null;
                hasFrame = false;
            }).get(2, TimeUnit.SECONDS);
        } catch (Throwable ignored) {
        }
        animationSupport.close();
        if (frameServer != null) {
            frameServer.close();
        }
        if (projectClassLoader instanceof java.io.Closeable closeable) {
            try {
                closeable.close();
            } catch (IOException ignored) {
            }
        }
    }
}
