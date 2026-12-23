package net.tina.mobile;
import android.app.Activity;
/** Legacy navigation alias, with no proxy, capture or World business of its own. */
final class BottlePanel extends WorldPagePanel {
    BottlePanel(Activity activity,Settings settings){super(activity,settings,"海边信箱","/v1/bottle","x-bottle");}
}
