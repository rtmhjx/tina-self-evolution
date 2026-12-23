package net.tina.mobile;

import android.app.Activity;
import android.content.Intent;
import android.view.View;
import android.widget.LinearLayout;

/** Hosts the installed Bottle World's own mailbox through the authenticated Coo connection. */
public final class BottleWebFrontend implements ServiceFrontend {
    private BottlePanel panel;

    @Override public String id() { return "bottle"; }

    @Override public View mount(Activity activity, ServiceFrontendHost host) {
        Settings settings = new Settings(activity).managementSettings();
        LinearLayout page = new LinearLayout(activity);
        page.setOrientation(LinearLayout.VERTICAL);
        panel = new BottlePanel(activity, settings);
        panel.attach(page);
        return page;
    }

    @Override public void resume() { if (panel != null) panel.resume(); }
    @Override public void pause() { if (panel != null) panel.pause(); }
    @Override public boolean back() { return panel != null && panel.back(); }
    @Override public boolean onActivityResult(int request, int result, Intent data) {
        return panel != null && panel.onActivityResult(request, result, data);
    }
    @Override public void close() {
        if (panel != null) { panel.close(); panel = null; }
    }
}
