package net.tina.mobile;

import android.app.Activity;
import android.content.Intent;
import java.util.LinkedHashMap;
import java.util.Map;

/** Explicit preload registry: adding a service never grants it another service's credentials. */
public final class ServiceFrontends {
    private static final Map<String,java.util.function.Supplier<ServiceFrontend>> modules=new LinkedHashMap<>();
    static {
        modules.put("flower-town",FlowerTownFrontend::new);
        modules.put("starpost",()->new ServiceFrontend() {
            public String id(){return "starpost";}
            public Class<? extends Activity> activityClass(){return net.tina.mobile.starpost.StarpostActivity.class;}
        });
        modules.put("bottle",BottleWebFrontend::new);
    }
    private ServiceFrontends() { }
    public static synchronized void register(String id,java.util.function.Supplier<ServiceFrontend> factory) {
        if(id==null||id.isBlank()||factory==null)throw new IllegalArgumentException("无效前端模块");
        modules.put(id,factory);
    }
    static synchronized ServiceFrontend create(String id) {
        java.util.function.Supplier<ServiceFrontend> factory=modules.get(id);
        if(factory==null)throw new IllegalArgumentException("此服务前端尚未预载");return factory.get();
    }
    public static void open(Activity activity,String id) {
        open(activity,id,null);
    }
    public static void open(Activity activity,String id,org.json.JSONObject scene) {
        ServiceFrontend frontend=create(id);
        Class<? extends Activity> entry=frontend.activityClass();
        Intent intent=new Intent(activity,entry==null?ServiceFrontendActivity.class:entry).putExtra("serviceId",id);
        if(scene!=null)intent.putExtra("scene",scene.toString());
        activity.startActivity(intent);
    }
}
