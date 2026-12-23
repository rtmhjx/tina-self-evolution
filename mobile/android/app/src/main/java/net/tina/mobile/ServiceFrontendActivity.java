package net.tina.mobile;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.LinearLayout;
import android.widget.Button;
import android.widget.TextView;

/** Lifecycle owner for preloaded native service modules; contains no web rendering engine. */
public final class ServiceFrontendActivity extends Activity {
    private ServiceFrontend frontend;
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        try {
            String id=getIntent().getStringExtra("serviceId");frontend=ServiceFrontends.create(id);
            ServiceFrontendHost host=new ServiceFrontendHost(this,id);
            String scene=getIntent().getStringExtra("scene");if(scene!=null)host.setScene(new org.json.JSONObject(scene));
            setContentView(frontend.mount(this,host));
        } catch(Exception error) {
            LinearLayout page=new LinearLayout(this);page.setOrientation(LinearLayout.VERTICAL);page.setPadding(28,28,28,28);
            TextView text=new TextView(this);text.setText(error.getMessage());page.addView(text);
            Button back=new Button(this);back.setText("返回");back.setOnClickListener(v->finish());page.addView(back);setContentView(page);
        }
    }
    @Override protected void onResume(){super.onResume();if(frontend!=null)frontend.resume();}
    @Override protected void onPause(){if(frontend!=null)frontend.pause();super.onPause();}
    @Override protected void onActivityResult(int request,int result,Intent data){if(frontend!=null&&frontend.onActivityResult(request,result,data))return;super.onActivityResult(request,result,data);}
    @Override public void onBackPressed(){if(frontend==null||!frontend.back())super.onBackPressed();}
    @Override protected void onDestroy(){if(frontend!=null){frontend.close();frontend=null;}super.onDestroy();}
}
