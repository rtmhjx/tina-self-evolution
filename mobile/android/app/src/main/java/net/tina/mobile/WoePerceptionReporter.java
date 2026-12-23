package net.tina.mobile;

import android.content.Context;

/** Companion and public workbench have no phone perception reporter. */
final class WoePerceptionReporter {
    static void onServiceStarted(Context service) {}
    static void onServiceStopped(Context service) {}
}
