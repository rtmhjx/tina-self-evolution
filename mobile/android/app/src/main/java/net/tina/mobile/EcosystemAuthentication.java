package net.tina.mobile;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executor;
import net.coodock.auth.AuthClient;
import org.json.JSONArray;
import org.json.JSONObject;

/** Install the author's login flow once; every preloaded service can invoke it. */
public final class EcosystemAuthentication {
    public interface Launcher { boolean signIn(Context context, List<String> serviceIds); }
    public interface Reply {
        void complete(Map<String,Object> reply);
        void cancel();
    }
    /** Author owns the native/login browser UI. Callbacks run on the main thread. */
    public interface Presenter {
        void show(Context context,Map<String,Object> publicFlow,Reply reply);
        void connected(Context context,List<Map<String,Object>> publicSessions);
        void failed(Context context,Throwable error);
    }
    private static volatile Launcher launcher;
    private EcosystemAuthentication() { }
    public static void install(Launcher value) {
        launcher=value;
        net.tina.mobile.starpost.StarpostHostAuthentication.install(value==null?null:
            context->value.signIn(context,List.of("starpost")));
    }
    public static boolean available() { return launcher!=null; }
    public static boolean request(Context context,List<String> serviceIds) {
        Launcher current=launcher;return current!=null&&current.signIn(context,List.copyOf(serviceIds));
    }
    /** Opt-in only: no URLs, OAuth implementation or cross-World dependency here. */
    public static void installDriver(AuthClient.Driver driver,Presenter presenter,Executor io) {
        if(driver==null) { install(null);return; }
        if(presenter==null||io==null)throw new IllegalArgumentException("Presenter and IO executor required");
        Handler ui=new Handler(Looper.getMainLooper());
        install((context,serviceIds)-> {
            EcosystemSessions store=new EcosystemSessions(context);
            for(String id:serviceIds)if(!store.supportsService(id)) {
                ui.post(()->presenter.failed(context,new IllegalArgumentException("未知服务")));return false;
            }
            EcosystemSessions.LoginAttempt attempt=store.beginLogin(serviceIds);
            AuthClient client=new AuthClient(driver,sessions->{
                JSONArray batch=new JSONArray();
                for(Map<String,Object> session:sessions)batch.put(new JSONObject(session));
                store.completeLogin(attempt,batch);
            });
            io.execute(()-> {
                try {
                    AuthClient.Flow flow=client.begin(serviceIds,Map.of());
                    ui.post(()-> { if(!store.isCurrentLogin(attempt))return; presenter.show(context,flow.publicFields(),new Reply() {
                        public void cancel() { flow.cancel();store.cancelLogin(attempt); }
                        public void complete(Map<String,Object> reply) {
                            io.execute(()-> {
                                try {
                                    List<Map<String,Object>> receipt=client.complete(flow,reply);
                                    ui.post(()-> {if(store.isCurrentLogin(attempt))presenter.connected(context,receipt);});
                                } catch(Exception error) { ui.post(()-> {if(store.isCurrentLogin(attempt))presenter.failed(context,error);}); }
                            });
                        }
                    }); });
                } catch(Exception error) { ui.post(()-> {if(store.isCurrentLogin(attempt))presenter.failed(context,error);}); }
            });
            return true;
        });
    }
}
