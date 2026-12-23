package net.tina.mobile;

import android.os.Bundle;
import androidx.activity.ComponentActivity;

public final class EcosystemAccountActivity extends ComponentActivity {
    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_SERVICES = "services";

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        FfaHubAuthDriver.install(this);
        FfaAccountScreensKt.showFfaAccount(this);
    }
}
