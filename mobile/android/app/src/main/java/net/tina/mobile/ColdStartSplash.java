package net.tina.mobile;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

/**
 * 2026 Redesigned 60fps Hardware-Accelerated Cold-Start Splash Animation for CooDock:
 * - Deep Starsea Obsidian-Teal nebula with 72 spiraling stardust particles & constellation links.
 * - Exclusive animated CooDock Mascot ("星海插座小 Coo"):
 *   - Luminous mint-aqua C-dock body with elastic spring entry & gentle breathing bounce;
 *   - Rotating outer orbital dock ring + pulsing starlight antenna orb;
 *   - Expressive twin emerald-cyan eyes that blink, glance playfully, and sparkle with catchlights;
 * - Smooth fade-out & zoom transition into the live workspace, or tap anywhere for an instant particle burst skip.
 */
final class ColdStartSplash extends FrameLayout {
    private static final int BG_DARK = 0xff06111e;
    private static final long DISPLAY_MS = 2450;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final long start = SystemClock.uptimeMillis();
    private final Runnable timeout = this::finishWithTransition;
    private final StarseaMascotView mascotView;
    private Runnable finished;
    private boolean started;
    private boolean closing;
    private boolean done;

    ColdStartSplash(Context context) {
        super(context);
        setBackgroundColor(BG_DARK);
        setClickable(true);
        setFocusable(true);
        setContentDescription("CooDock 星海启动画面，轻点进入");
        mascotView = new StarseaMascotView(context);
        addView(mascotView, new FrameLayout.LayoutParams(-1, -1));
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            mascotView.triggerBurst(event.getX(), event.getY());
            finishWithTransition();
            return true;
        }
        return super.onTouchEvent(event);
    }

    void attach(FrameLayout shell, Runnable callback) {
        if (done) return;
        finished = callback;
        if (getParent() instanceof ViewGroup) ((ViewGroup) getParent()).removeView(this);
        shell.addView(this, new FrameLayout.LayoutParams(-1, -1));
        if (!started) {
            started = true;
            handler.postDelayed(timeout, DISPLAY_MS);
        }
    }

    private void finishWithTransition() {
        if (done || closing) return;
        closing = true;
        handler.removeCallbacks(timeout);
        animate()
                .alpha(0f)
                .scaleX(1.06f)
                .scaleY(1.06f)
                .setDuration(240)
                .withEndAction(this::finish)
                .start();
    }

    void finish() {
        if (done) return;
        done = true;
        closing = false;
        handler.removeCallbacks(timeout);
        if (getParent() instanceof ViewGroup) ((ViewGroup) getParent()).removeView(this);
        Runnable callback = finished;
        finished = null;
        if (callback != null) callback.run();
    }

    void cancel() {
        finished = null;
        finish();
    }

    private final class StarseaMascotView extends View {
        private static final int STAR_COUNT = 68;
        private final float[] starAngle = new float[STAR_COUNT];
        private final float[] starDist = new float[STAR_COUNT];
        private final float[] starSpeed = new float[STAR_COUNT];
        private final float[] starSize = new float[STAR_COUNT];
        private final int[] starColor = new int[STAR_COUNT];

        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF arcRect = new RectF();
        private float burstX = -1f, burstY = -1f;
        private long burstStart = 0L;

        StarseaMascotView(Context context) {
            super(context);
            setLayerType(View.LAYER_TYPE_HARDWARE, null);
            strokePaint.setStyle(Paint.Style.STROKE);
            strokePaint.setStrokeCap(Paint.Cap.ROUND);
            textPaint.setTextAlign(Paint.Align.CENTER);

            int[] palette = {0xff9ff5d0, 0xff7cc8ff, 0xffe4fff6, 0xff52e5d2};
            java.util.Random rng = new java.util.Random(20261110L);
            for (int i = 0; i < STAR_COUNT; i++) {
                starAngle[i] = rng.nextFloat() * (float) (Math.PI * 2.0);
                starDist[i] = 0.14f + rng.nextFloat() * 0.78f;
                starSpeed[i] = (0.18f + rng.nextFloat() * 0.45f) * (i % 2 == 0 ? 1f : -0.7f);
                starSize[i] = 1.4f + rng.nextFloat() * 2.8f;
                starColor[i] = palette[i % palette.length];
            }
        }

        void triggerBurst(float x, float y) {
            burstX = x;
            burstY = y;
            burstStart = SystemClock.uptimeMillis();
            invalidate();
        }

        private float dp(float v) {
            return v * getResources().getDisplayMetrics().density;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;

            long now = SystemClock.uptimeMillis();
            float t = (now - start) / 1000f; // elapsed seconds
            float progress = Math.min(1f, (now - start) / (float) DISPLAY_MS);
            float cx = w * 0.5f;
            float cy = h * 0.43f;
            float maxR = (float) Math.hypot(w, h) * 0.55f;

            // 1. Deep Starsea Obsidian-Teal Radial Nebula Backdrop
            paint.setShader(new RadialGradient(
                    cx, cy, maxR,
                    new int[]{0xff113847, 0xff091d2c, 0xff050d17},
                    new float[]{0f, 0.52f, 1f},
                    Shader.TileMode.CLAMP));
            canvas.drawRect(0, 0, w, h, paint);
            paint.setShader(null);

            // 2. Spiraling Starsea Particles & Constellation Web
            float converge = 1f - 0.18f * (float) Math.sin(Math.min(1f, t * 0.9f) * Math.PI * 0.5f);
            float[] sx = new float[STAR_COUNT];
            float[] sy = new float[STAR_COUNT];
            for (int i = 0; i < STAR_COUNT; i++) {
                float ang = starAngle[i] + t * starSpeed[i];
                float r = starDist[i] * maxR * converge;
                sx[i] = cx + (float) Math.cos(ang) * r;
                sy[i] = cy + (float) Math.sin(ang) * r * 1.15f;
                int baseCol = starColor[i];
                int alpha = Math.min(255, Math.max(40, (int) (155 + 95 * Math.sin(t * 3.2f + i))));
                paint.setColor((baseCol & 0x00ffffff) | (alpha << 24));
                canvas.drawCircle(sx[i], sy[i], dp(starSize[i]), paint);
            }
            // Constellation links near center
            float linkDist = dp(82);
            float linkDist2 = linkDist * linkDist;
            strokePaint.setStrokeWidth(dp(0.8f));
            for (int i = 0; i < 28; i++) {
                for (int j = i + 1; j < 28; j++) {
                    float dx = sx[i] - sx[j], dy = sy[i] - sy[j];
                    float d2 = dx * dx + dy * dy;
                    if (d2 < linkDist2) {
                        int a = (int) ((1f - d2 / linkDist2) * 52f);
                        strokePaint.setColor((0x009ff5d0) | (a << 24));
                        canvas.drawLine(sx[i], sy[i], sx[j], sy[j], strokePaint);
                    }
                }
            }

            // 3. Mascot Elastic Spring Entry & Breathing Physics
            float entry = Math.min(1f, t / 0.58f);
            // Overshoot spring curve
            float springScale = 1f - (float) Math.pow(1f - entry, 3) * (float) Math.cos(entry * Math.PI * 2.2f);
            float bobY = (float) Math.sin(t * 4.4f) * dp(5.5f);
            float R = Math.min(w, h) * 0.21f;

            canvas.save();
            canvas.translate(cx, cy + bobY);
            canvas.scale(springScale, springScale);

            // 3a. Ambient Mascot Halo
            paint.setShader(new RadialGradient(
                    0, 0, R * 1.55f,
                    new int[]{0x487cc8ff, 0x1e9ff5d0, 0x00000000},
                    new float[]{0f, 0.55f, 1f},
                    Shader.TileMode.CLAMP));
            canvas.drawCircle(0, 0, R * 1.55f, paint);
            paint.setShader(null);

            // 3b. Rotating Outer Orbital Dock Ring + Satellite Node
            float orbitR = R * 1.16f;
            arcRect.set(-orbitR, -orbitR, orbitR, orbitR);
            strokePaint.setStrokeWidth(dp(2.2f));
            strokePaint.setColor(0x559ff5d0);
            float orbitRot = t * 58f;
            canvas.drawArc(arcRect, orbitRot - 30f, 250f, false, strokePaint);
            double satRad = Math.toRadians(orbitRot + 220f);
            float satX = (float) Math.cos(satRad) * orbitR;
            float satY = (float) Math.sin(satRad) * orbitR;
            paint.setColor(0xff7cc8ff);
            canvas.drawCircle(satX, satY, dp(4.5f), paint);

            // 3c. Signature Coo "C" Body + Seamless Legs & Antenna (legs grow out of the C, never intruding the inner circle!)
            float cR = R * 0.75f;
            arcRect.set(-cR, -cR, cR, cR);
            // Outer neon glow behind C
            strokePaint.setStrokeWidth(R * 0.42f);
            strokePaint.setColor(0x369ff5d0);
            canvas.drawArc(arcRect, 42f, 276f, false, strokePaint);

            LinearGradient bodyGrad = new LinearGradient(
                    -R, -R, R, R * 1.1f,
                    0xffaffcda, 0xff60c4ff,
                    Shader.TileMode.CLAMP);

            // Top Starsea Dock Antenna growing from outer top of C
            float antWag = (float) Math.sin(t * 6.0f) * dp(3f);
            strokePaint.setStrokeWidth(dp(6f));
            strokePaint.setShader(bodyGrad);
            float orbX = R * 0.08f + antWag;
            float orbY = -R * 1.14f;
            canvas.drawLine(0, -R * 0.86f, orbX, orbY, strokePaint);

            // Cute Twin Rounded Feet growing downward from bottom outer rim of C
            float stepL = (float) Math.sin(t * 8.5f) * dp(3.5f);
            float stepR = (float) Math.sin(t * 8.5f + Math.PI) * dp(3.5f);
            strokePaint.setStrokeWidth(R * 0.21f);
            canvas.drawLine(-R * 0.25f, R * 0.76f, -R * 0.27f, R * 1.02f + stepL, strokePaint);
            canvas.drawLine(R * 0.16f, R * 0.76f, R * 0.18f, R * 1.02f + stepR, strokePaint);

            // Main gradient C stroke (seamlessly fuses with legs & antenna)
            strokePaint.setStrokeWidth(R * 0.33f);
            canvas.drawArc(arcRect, 42f, 276f, false, strokePaint);
            strokePaint.setShader(null);

            // Clean Inner Dark Core (100% unintruded by legs or antenna)
            paint.setColor(0xff0b1f2c);
            canvas.drawCircle(0, 0, cR - R * 0.165f, paint);

            // Pulsing Energy Orb on Antenna tip
            float pulseR = dp(12f) + (float) (Math.sin(t * 7f) * dp(3.5f));
            paint.setColor(0x557cc8ff);
            canvas.drawCircle(orbX, orbY, pulseR, paint);
            paint.setColor(0xffe8fff8);
            canvas.drawCircle(orbX, orbY, dp(6.5f), paint);

            // 3g. Expressive Twin Emerald-Cyan Eyes (with natural blink & playful glance!)
            // Blink around t = 0.85s and t = 1.85s
            float blink1 = Math.max(0f, 1f - Math.abs(t - 0.85f) / 0.08f);
            float blink2 = Math.max(0f, 1f - Math.abs(t - 1.85f) / 0.08f);
            float eyeOpen = 1f - Math.max(blink1, blink2) * 0.90f;
            float glanceX = (float) Math.sin(t * 2.6f) * dp(2.8f);

            float eyeRadius = R * 0.215f;
            float leftEyeX = -R * 0.03f;
            float rightEyeX = R * 0.48f;
            float eyeY = -R * 0.06f;

            canvas.save();
            canvas.translate(0, eyeY);
            canvas.scale(1f, eyeOpen);

            paint.setShader(new LinearGradient(
                    0, -eyeRadius, 0, eyeRadius,
                    0xff6ef8c6, 0xff2ab9e1,
                    Shader.TileMode.CLAMP));
            canvas.drawCircle(leftEyeX, 0, eyeRadius, paint);
            canvas.drawCircle(rightEyeX, 0, eyeRadius, paint);
            paint.setShader(null);

            // Pupils
            float pupilR = eyeRadius * 0.53f;
            paint.setColor(0xff071420);
            canvas.drawCircle(leftEyeX + glanceX + dp(1.5f), 0, pupilR, paint);
            canvas.drawCircle(rightEyeX + glanceX + dp(1.5f), 0, pupilR, paint);

            // Starlight catchlights
            paint.setColor(0xffffffff);
            canvas.drawCircle(leftEyeX + glanceX + eyeRadius * 0.24f, -eyeRadius * 0.22f, eyeRadius * 0.20f, paint);
            canvas.drawCircle(rightEyeX + glanceX + eyeRadius * 0.24f, -eyeRadius * 0.22f, eyeRadius * 0.20f, paint);
            paint.setColor(0xd0b9f5ff);
            canvas.drawCircle(leftEyeX + glanceX - eyeRadius * 0.16f, eyeRadius * 0.22f, eyeRadius * 0.10f, paint);
            canvas.drawCircle(rightEyeX + glanceX - eyeRadius * 0.16f, eyeRadius * 0.22f, eyeRadius * 0.10f, paint);
            canvas.restore();

            // Soft mint cheek blush
            paint.setColor(0x669ff5d0);
            arcRect.set(leftEyeX - eyeRadius * 1.15f, eyeY + eyeRadius * 1.05f, leftEyeX - eyeRadius * 0.35f, eyeY + eyeRadius * 1.48f);
            canvas.drawOval(arcRect, paint);
            arcRect.set(rightEyeX + eyeRadius * 0.35f, eyeY + eyeRadius * 1.05f, rightEyeX + eyeRadius * 1.15f, eyeY + eyeRadius * 1.48f);
            canvas.drawOval(arcRect, paint);

            canvas.restore();

            // 4. Touch Burst Ring if tapped
            if (burstStart > 0) {
                float bt = (now - burstStart) / 240f;
                if (bt < 1f) {
                    strokePaint.setStrokeWidth(dp(2.5f));
                    strokePaint.setColor((0x009ff5d0) | ((int) ((1f - bt) * 200) << 24));
                    canvas.drawCircle(burstX, burstY, bt * dp(110f), strokePaint);
                }
            }

            // 5. Brand Title, Subtitle & Glowing Progress Bar
            float textAlpha = Math.min(1f, Math.max(0f, (t - 0.22f) / 0.45f));
            int ta = (int) (textAlpha * 255);
            float titleY = cy + R * 1.58f;

            textPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            textPaint.setTextSize(dp(30f));
            textPaint.setColor((0x00f2fbf7) | (ta << 24));
            canvas.drawText("CooDock", cx, titleY, textPaint);

            textPaint.setTypeface(Typeface.MONOSPACE);
            textPaint.setTextSize(dp(10.5f));
            textPaint.setLetterSpacing(0.22f);
            textPaint.setColor((0x009ff5d0) | ((int) (textAlpha * 210) << 24));
            canvas.drawText("STARSEA ENDPOINT HOST", cx, titleY + dp(24f), textPaint);

            // Sleek capsule progress track
            float barW = dp(136f);
            float barH = dp(3.5f);
            float barTop = titleY + dp(44f);
            arcRect.set(cx - barW * 0.5f, barTop, cx + barW * 0.5f, barTop + barH);
            paint.setColor((0x009ff5d0) | ((int) (textAlpha * 45) << 24));
            canvas.drawRoundRect(arcRect, barH, barH, paint);

            arcRect.set(cx - barW * 0.5f, barTop, cx - barW * 0.5f + barW * progress, barTop + barH);
            paint.setColor((0x009ff5d0) | ((int) (textAlpha * 235) << 24));
            canvas.drawRoundRect(arcRect, barH, barH, paint);

            // Bottom skip caption
            textPaint.setTypeface(Typeface.DEFAULT);
            textPaint.setLetterSpacing(0.06f);
            textPaint.setTextSize(dp(12f));
            textPaint.setColor((0x009fb9bb) | ((int) (textAlpha * 165) << 24));
            canvas.drawText("轻触屏幕直接进入", cx, h - dp(38f), textPaint);

            if (!done) postInvalidateOnAnimation();
        }
    }
}
