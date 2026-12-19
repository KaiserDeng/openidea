package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RecyclableImage;
import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.ViewInfo;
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

    private final Callable<RenderSession> sessionFactory;
    private volatile RenderSession session;
    /** Latest rendered frame copy; layoutlib's mImage is consumed once by getRecyclableImage(). */
    private volatile BufferedImage latestImage;
    private final ClassLoader projectClassLoader;
    private final PreviewLayoutLog log;
    private final AnimationSupport animationSupport;
    private final FrameStreamServer frameServer;
    private final ExecutorService renderExecutor;
    private final ScheduledExecutorService pumpScheduler;

    private final long bootNanos = TimeUnit.SECONDS.toNanos(1);
    private final AtomicLong elapsedNanos = new AtomicLong(0L);
    private final AtomicLong lastPublishedHash = new AtomicLong(0L);
    private final AtomicInteger stableFrameCount = new AtomicInteger(0);
    private final AtomicInteger totalFramesRendered = new AtomicInteger(0);
    private final AtomicBoolean activePump = new AtomicBoolean(false);
    private final AtomicBoolean idleEntered = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile ScheduledFuture<?> pumpTask;

    public InteractiveLoop(
            Callable<RenderSession> sessionFactory,
            ClassLoader projectClassLoader,
            PreviewLayoutLog log,
            AnimationSupport animationSupport,
            FrameStreamServer frameServer) {
        this.sessionFactory = sessionFactory;
        this.projectClassLoader = projectClassLoader;
        this.log = log;
        this.animationSupport = animationSupport;
        this.frameServer = frameServer;
        this.renderExecutor = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "preview-interactive-session");
            t.setDaemon(true);
            return t;
        });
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
            animationSupport.attachSession(s);
            return captureAndPublish(true);
        });
        if (startAutoPump) {
            wakePump();
        }
        return initial;
    }

    public String getFrameUrl() {
        return frameServer != null ? frameServer.getFrameUrl() : null;
    }

    public String getStreamUrl() {
        return frameServer != null ? frameServer.getStreamUrl() : null;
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
        runOnRenderThread(() -> {
            long nowNanos = bootNanos + elapsedNanos.get();
            session.setSystemTimeNanos(nowNanos);
            session.setElapsedFrameTimeNanos(elapsedNanos.get());
            session.triggerTouchEvent(type, x, y);
            session.executeCallbacks(nowNanos);
            session.render();
            captureAndPublish(false);
            return null;
        });
        wakePump();
    }

    public void sendKey(String keyName) throws Exception {
        runOnRenderThread(() -> {
            Object keyEvent = createKeyEvent(keyName);
            if (keyEvent != null) {
                Method trigger = session.getClass().getMethod("triggerKeyEvent", keyEvent.getClass());
                trigger.invoke(session, keyEvent);
                long nowNanos = bootNanos + elapsedNanos.get();
                session.executeCallbacks(nowNanos);
                session.render();
                captureAndPublish(false);
            }
            return null;
        });
        wakePump();
    }

    public FrameStreamServer.FrameSnapshot setClockTime(String animationId, long timeMs) throws Exception {
        pausePump();
        return runOnRenderThread(() -> {
            long targetNanos = TimeUnit.MILLISECONDS.toNanos(Math.max(0L, timeMs));
            animationSupport.setClockTimeMs(animationId, timeMs);
            elapsedNanos.set(targetNanos);
            long nowNanos = bootNanos + targetNanos;
            session.setSystemTimeNanos(nowNanos);
            session.setElapsedFrameTimeNanos(targetNanos);
            // Apply the animation-clock state change through Compose's frame/recomposition pipeline.
            for (int frame = 0; frame < 4; frame++) {
                long frameNow = nowNanos + frame * 16_666_667L;
                session.setSystemTimeNanos(frameNow);
                session.executeCallbacks(frameNow);
                session.render();
            }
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
                latestImg = extractImage();
                if (latestImg != null) {
                    latestImage = latestImg;
                    long hash = computeImageHash(latestImg);
                    totalFramesRendered.incrementAndGet();
                    if (hash == lastPublishedHash.get()) {
                        if (stableFrameCount.incrementAndGet() >= IDLE_STABLE_FRAMES) {
                            idleEntered.set(true);
                        }
                    } else {
                        stableFrameCount.set(0);
                        lastPublishedHash.set(hash);
                        if (frameServer != null) {
                            frameServer.publish(latestImg, hash);
                        }
                    }
                }
            }
            return latestImg != null ? latestImg : latestImage;
        });
    }

    public BufferedImage captureImageSync() throws Exception {
        return runOnRenderThread(() -> {
            BufferedImage cached = latestImage;
            if (cached != null) {
                return cached;
            }
            BufferedImage fresh = extractImage();
            if (fresh != null) {
                latestImage = fresh;
            }
            return fresh;
        });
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
        BufferedImage image = extractImage();
        if (image == null) {
            return frameServer != null ? frameServer.getLatest() : null;
        }
        latestImage = image;
        totalFramesRendered.incrementAndGet();
        long hash = computeImageHash(image);
        long prev = lastPublishedHash.get();
        if (!forcePublish && prev != 0L && hash == prev) {
            stableFrameCount.incrementAndGet();
            return frameServer != null ? frameServer.getLatest() : null;
        }
        stableFrameCount.set(0);
        lastPublishedHash.set(hash);
        if (frameServer != null) {
            return frameServer.publish(image, hash);
        }
        return null;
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

    private Object createKeyEvent(String keyName) {
        if (keyName == null || keyName.isBlank()) {
            return null;
        }
        try {
            Class<?> keyEventClass = Class.forName("android.view.KeyEvent", true, projectClassLoader);
            int keyCode = resolveKeyCode(keyEventClass, keyName.trim().toUpperCase(Locale.ROOT));
            Constructor<?> ctor = keyEventClass.getConstructor(int.class, int.class);
            return ctor.newInstance(0, keyCode);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to construct KeyEvent for " + keyName + ": " + t);
            return null;
        }
    }

    private static int resolveKeyCode(Class<?> keyEventClass, String normalized) {
        String fieldName = normalized.startsWith("KEYCODE_") ? normalized : ("KEYCODE_" + normalized);
        try {
            Field f = keyEventClass.getField(fieldName);
            return f.getInt(null);
        } catch (Throwable ignored) {
            return 4;
        }
    }

    public static long computeImageHash(BufferedImage img) {
        long hash = 0xcbf29ce484222325L;
        int w = img.getWidth();
        int h = img.getHeight();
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
                if (s != null) {
                    try {
                        s.dispose();
                    } catch (Throwable ignored) {
                    }
                }
            }).get(2, TimeUnit.SECONDS);
        } catch (Throwable ignored) {
        }
        renderExecutor.shutdownNow();
        animationSupport.close();
        if (frameServer != null) {
            frameServer.close();
        }
    }
}
