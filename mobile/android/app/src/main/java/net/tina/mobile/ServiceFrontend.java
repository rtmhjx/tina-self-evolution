package net.tina.mobile;

import android.app.Activity;
import android.content.Intent;
import android.view.View;

/** v1 native service module. Implementations are preloaded with the app, like World plugins on Core. */
public interface ServiceFrontend extends AutoCloseable {
    String id();
    default Class<? extends Activity> activityClass() { return null; }
    default View mount(Activity activity, ServiceFrontendHost host) throws Exception { throw new UnsupportedOperationException("此模块使用独立原生界面"); }
    default void resume() { }
    default void pause() { }
    default boolean back() { return false; }
    default boolean onActivityResult(int requestCode, int resultCode, Intent data) { return false; }
    @Override default void close() { }
}
