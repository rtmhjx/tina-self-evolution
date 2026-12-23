package net.tina.selfevolution.coolink;

/** Plain JVM regression checks. Run with -ea. */
public final class KeyboardInsetsTrackerTest {
  public static void main(String[] args) {
    if (!KeyboardInsetsTrackerTest.class.desiredAssertionStatus()) throw new IllegalStateException("use java -ea");
    KeyboardInsetsTracker k = new KeyboardInsetsTracker();
    assert !k.needsRecheck() && !k.visible() && k.inset() == 0;
    assert !k.apply(true, 0) && !k.apply(false, 100) && !k.progress(100, 0);
    k.begin(10);
    assert !k.apply(true, 860) && k.isAnimating();
    assert k.progress(100, 50) && k.visible() && k.inset() == 100;
    assert !k.progress(100, 60) && !k.apply(false, 0);
    assert !k.recheck(true, 860, 410) && k.inset() == 100;
    assert k.progress(520, 440) && k.inset() == 520;
    k.end();
    assert k.apply(true, 860) && !k.apply(true, 860);
    assert k.needsRecheck() && !k.isAnimating();
    System.out.println("PASS IME prepare/progress/end, stale snapshot rejection and deduplication");

    assert k.gap(800, 2400, 2400, 2400, 78, 0) == 287;
    assert k.gap(500, 1500, 1540, 2400, 78, 0) == 0;
    assert k.gap(500, 1500, 1600, 2400, 78, 0) == 20;
    assert k.gap(500, 1500, 1540, 2400, 78, 300) == 100;
    assert k.gap(500, 0, 1540, 2400, 78, 300) == 0;
    assert k.gap(0, 1500, 1540, 2400, 78, 300) == 0;
    System.out.println("PASS fullscreen/partial/already-resized WebView, editor and CSS scaling");

    k.begin(1000);
    assert k.progress(400, 1100);
    assert !k.recheck(false, 0, 1599) && k.isAnimating();
    assert k.recheck(false, 0, 1600);
    assert !k.visible() && !k.isAnimating() && !k.needsRecheck();
    assert k.gap(800, 2400, 2400, 2400, 78, 0) == 0;
    assert k.gap(800, 2400, 2400, 2400, 78, 300) == 126;
    assert k.apply(true, 500) && k.recheck(false, 500, 2200);
    assert k.inset() == 0 && !k.needsRecheck();
    for (int i = 0; i < 100; i++) {
      k.begin(3000 + i * 100);
      assert k.progress(250, 3010 + i * 100);
      assert !k.apply(false, 0);
      k.end();
      assert k.apply(false, 0) && !k.visible();
    }
    System.out.println("PASS missing onEnd (500ms quiet), stale positive inset and 100 reversals");
  }
}
