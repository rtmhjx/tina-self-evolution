package net.tina.selfevolution.coolink;

import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What the page can ask of the phone (app/shell.js is its side): `{id, m, p}` in, `{id, v}` or `{id, e}` back, and
 * `{on, d}` for what happens here.
 *
 * It is a message port handed to the main page and nobody else. An injected interface would be in reach of every frame,
 * and the figure packs that run in the sandboxed ones are other people's code.
 */
final class Host {
  interface Answer { void to(Object value); }

  final Packs packs;
  final Notices notices;
  private final Body body;
  private final Ears ears;
  private final Finder finder;
  private final FfaBridge ffa;
  private final OtaBridge ota;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService disk = Executors.newSingleThreadExecutor();
  private volatile WebMessagePort port;

  Host(Body body) {
    this.body = body;
    packs = new Packs(body.app.getFilesDir());
    notices = new Notices(body.app);
    ears = new Ears(body, this);
    finder = new Finder(body.app);
    ffa = new FfaBridge(body.app);
    ota = new OtaBridge(body.app);
  }

  /** The page asks for its port; `n` is its word for it, so that no frame can pass one of its own off as this. */
  void hello(String n) {
    if (n == null) return;
    android.webkit.WebView page = body.web;
    main.post(() -> {
      if (page == null || page != body.web) return;
      WebMessagePort[] pair = body.web.createWebMessageChannel();
      if (port != null) port.close();
      WebMessagePort current = port = pair[0];
      current.setWebMessageCallback(new WebMessagePort.WebMessageCallback() { @Override public void onMessage(WebMessagePort p, WebMessage m) { if (current == port) take(m.getData()); } });
      body.web.postWebMessage(new WebMessage(n, new WebMessagePort[]{pair[1]}), Uri.parse(Body.ORIGIN));
    });
  }

  void stopListening() { ears.drop(); }
  void disconnectPage() {
    WebMessagePort old = port;
    port = null;
    if (old != null) try { old.close(); } catch (RuntimeException gone) { }
    ears.drop();
  }

  // Request IDs start again at 1 on a new page. Late replies (including
  // account data) belong exclusively to the original port.
  void emit(String type, Object d) { send(port, "on", type, "d", d); }
  private void send(WebMessagePort to, String key, Object name, String field, Object value) {
    if (to == null) return;
    main.post(() -> {
      if (to != port) return;
      try {
        JSONObject m = new JSONObject().put(key, name).put(field, value == null ? JSONObject.NULL : value);
        to.postMessage(new WebMessage(m.toString()));
      } catch (JSONException invalid) { Log.w(Body.TAG, "invalid reply"); }
      catch (IllegalStateException gone) { /* renderer has closed its port */ }
    });
  }

  private void take(String text) {
    try {
      JSONObject q = new JSONObject(text), p = q.optJSONObject("p") == null ? new JSONObject() : q.getJSONObject("p");
      int id = q.getInt("id");
      WebMessagePort from = port;
      Answer answer = v -> send(from, "id", id, "v", v);
      Consumer<Exception> fail = e -> send(from, "id", id, "e", String.valueOf(e.getMessage()));
      try { serve(q.getString("m"), p, answer, fail); } catch (IOException | RuntimeException e) { fail.accept(e); }
    } catch (JSONException e) { Log.e(Body.TAG, "bad message from the page"); }
  }

  private void serve(String what, JSONObject p, Answer answer, Consumer<Exception> fail) throws JSONException, IOException {
    Context app = body.app;
    switch (what) {
      case "about": {
        String name = Settings.Global.getString(app.getContentResolver(), Settings.Global.DEVICE_NAME);
        answer.to(new JSONObject().put("device", name == null || name.isEmpty() ? Build.MODEL : name).put("version", version()).put("notify", notices.allowed()).put("hears", ears.can()).put("floats", body.floating.allowed()));
        break;
      }
      case "scan": finder.look((c) -> emit("found", c), () -> answer.to(null)); break;
      case "bars": body.dark = p.getBoolean("dark"); if (body.shown() != null) body.shown().colourBars(); answer.to(null); break;
      case "allowNotify": if (notices.allowed()) answer.to(true); else if (body.shown() == null) answer.to(false); else body.shown().askFor("android.permission.POST_NOTIFICATIONS", (ok) -> answer.to(notices.allowed())); break;
      case "allowFloat": if (body.shown() == null) answer.to(false); else body.shown().askToFloat(answer::to); break;
      case "float": body.floating.want(p.getBoolean("on")); answer.to(null); break;
      case "frame": body.floating.frame(p); answer.to(null); break;
      case "overlayInput":
        if (body.floating.active(p.getInt("session"))) body.floating.input.show(p.getInt("session"), p.getString("kind"));
        answer.to(null); break;
      case "overlayAck":
        if (body.floating.active(p.getInt("session"))) body.floating.input.ack(p.getInt("id"), p.getBoolean("accepted"));
        answer.to(null); break;
      case "openApp": body.openApp(); answer.to(null); break;
      case "putAway": body.floating.hide(); answer.to(null); break;
      case "notify": notices.show(p); answer.to(null); break;
      case "unnotify": notices.clear(); answer.to(null); break;
      case "stay": StayService.set(app, p.getBoolean("on"), p.optString("name")); answer.to(null); break;
      case "listen": ears.listen(p.optString("lang", "zh-CN"), answer); break;
      case "heardEnough": ears.enough(); answer.to(null); break;
      case "stopListening": ears.drop(); answer.to(null); break;
      case "open": body.openOutside(Uri.parse(p.getString("url"))); answer.to(null); break;
      case "packBegin": disk(q(() -> packs.begin(p.getString("id"))), answer); break;
      case "packFile": disk(q(() -> packs.add(p.getString("id"), p.getString("path"), Base64.decode(p.getString("data"), Base64.DEFAULT))), answer); break;
      case "packDone": disk(q(() -> packs.finish(p.getJSONObject("entry").getString("id"), p.getJSONObject("entry").toString())), answer); break;
      case "packRemove": disk(q(() -> packs.remove(p.getString("id"))), answer); break;
      case "ffaGet": answer.to(ffa.load()); break;
      case "ffaSet": ffa.save(p.optJSONObject("record")); answer.to(null); break;
      case "ffaPost": ffa.post(p, answer, fail); break;
      case "otaInfo": answer.to(ota.info()); break;
      case "otaCheck": ota.check(p, answer, fail); break;
      case "otaInstall": ota.install(p, answer, fail); break;
      default: throw new IllegalArgumentException("no such thing: " + what);
    }
  }
  private interface Work { void run() throws IOException, JSONException; }
  private static Work q(Work w) { return w; }
  /** Answers with null when done, or with what went wrong as text. */
  private void disk(Work w, Answer answer) { disk.execute(() -> { try { w.run(); answer.to(null); } catch (IOException | JSONException | RuntimeException e) { Log.w(Body.TAG, "pack", e); answer.to(String.valueOf(e.getMessage())); } }); }

  private String version() { try { return body.app.getPackageManager().getPackageInfo(body.app.getPackageName(), 0).versionName; } catch (Exception e) { return ""; } }
}
