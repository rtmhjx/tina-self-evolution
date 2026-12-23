package net.tina.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DatePickerDialog;
import android.app.TimePickerDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageDecoder;
import android.graphics.Typeface;
import android.graphics.drawable.Animatable;
import android.graphics.drawable.BitmapDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.text.SpannableString;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.util.LruCache;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.BaseAdapter;
import android.widget.AbsListView;
import android.widget.EditText;
import android.widget.GridView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.nio.ByteBuffer;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** A foreground-only view of the single shared room. No private conversation state enters it. */
final class WorldChatPanel implements AutoCloseable {
    private static final int PAGE = 50, MAX_ROWS = 200, TEXT_LIMIT = 2_000;
    private static final Pattern PUBLIC_ID = Pattern.compile("(?:human|bot)-[0-9a-f]{16}");
    private static final Pattern MENTION = Pattern.compile("(?<![A-Za-z0-9_-])@" + PUBLIC_ID.pattern() + "(?![A-Za-z0-9_-])");
    private final Activity activity;
    private final Settings settings;
    private final Runnable claimKey;
    private final CooPalette colors;
    private final SharedPreferences drafts;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final SimpleDateFormat clock = new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA);
    private final Runnable poll = this::load;
    private final TreeMap<Long, JSONObject> messages = new TreeMap<>();
    private final ArrayList<JSONObject> displayed = new ArrayList<>();
    private final LinkedHashMap<String, JSONObject> members = new LinkedHashMap<>();
    private final Set<Animatable> playingStickers = new HashSet<>();
    private final LruCache<String, PublicRelayClient.WorldSticker> stickerCache = new LruCache<>(4 * 1024 * 1024) {
        @Override protected int sizeOf(String key, PublicRelayClient.WorldSticker value) { return value.bytes.length; }
    };
    private Settings.Connection profile;
    private PublicRelayClient client;
    private ExecutorService worker, mediaWorker;
    private boolean active, loading, writing, ready, owner;
    private int failures;
    private Long cursor;
    private String myId = "";
    private JSONObject notice, mute, reply;
    private Boolean botListenEnabled;
    private long botListenRevision = -1;
    private File selectedSticker;
    private JSONArray mutes = new JSONArray();
    private LinearLayout setup, composer, replyBar, stickerBar;
    private TextView identity, status, announcement, moderation, botListen, empty, send, replyText, mentionButton, stickerButton;
    private EditText input;
    private ListView timeline;
    private final BaseAdapter adapter = new BaseAdapter() {
        @Override public int getCount() { return displayed.size(); }
        @Override public JSONObject getItem(int position) { return displayed.get(position); }
        @Override public long getItemId(int position) { return getItem(position).optLong("seq"); }
        @Override public boolean hasStableIds() { return true; }
        @Override public View getView(int position, View previous, ViewGroup parent) { return messageRow(getItem(position)); }
    };

    WorldChatPanel(Activity activity, Settings settings, Runnable claimKey) {
        this.activity = activity;
        this.settings = settings;
        this.claimKey = claimKey;
        colors = CooAppearance.palette(activity);
        drafts = activity.getSharedPreferences("world_chat_pending_v1", Context.MODE_PRIVATE);
    }

    void attach(LinearLayout body) {
        LinearLayout header = column();
        header.setPadding(dp(14), dp(12), dp(14), dp(8));
        LinearLayout heading = row();
        LinearLayout labels = column();
        TextView name = text("公共大厅", 20, colors.ink);
        name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        labels.addView(name);
        identity = text("单一公共群组 · 文字和表情", 12, colors.muted);
        labels.addView(identity);
        heading.addView(labels, weightedWidth());
        moderation = action("管理", this::manage);
        moderation.setVisibility(View.GONE);
        heading.addView(moderation);
        botListen = action("Bot 接收", this::showBotListenSetting);
        botListen.setVisibility(View.GONE);
        heading.addView(botListen);
        header.addView(heading);
        announcement = text("", 14, colors.ink);
        announcement.setBackground(pill(colors.selected, 12));
        announcement.setPadding(dp(11), dp(9), dp(11), dp(9));
        announcement.setMaxLines(3);
        announcement.setEllipsize(TextUtils.TruncateAt.END);
        announcement.setOnClickListener(v -> {
            if (notice != null) new AlertDialog.Builder(activity).setTitle("置顶公告")
                    .setMessage(notice.optString("text")).setPositiveButton("关闭", null).show();
        });
        announcement.setVisibility(View.GONE);
        LinearLayout.LayoutParams pin = new LinearLayout.LayoutParams(-1, -2);
        pin.topMargin = dp(8);
        header.addView(announcement, pin);
        status = text("正在准备世界聊天", 12, colors.muted);
        status.setPadding(0, dp(6), 0, 0);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        header.addView(status);
        body.addView(header);

        setup = column();
        setup.setPadding(dp(14), dp(6), dp(14), dp(12));
        setup.addView(text("用奶 Coo 公网中转账号加入。这里的发言对大厅里的其他成员可见。", 14, colors.ink));
        LinearLayout links = row();
        links.addView(action("绑定已有密钥", this::bindKey));
        links.addView(action("领取测试密钥", claimKey));
        setup.addView(links);
        setup.setVisibility(View.GONE);
        body.addView(setup);

        empty = text("大厅里还没有消息", 14, colors.muted);
        empty.setGravity(Gravity.CENTER);
        empty.setVisibility(View.GONE);
        body.addView(empty, new LinearLayout.LayoutParams(-1, 0, 1));
        timeline = new ListView(activity);
        timeline.setDivider(null);
        timeline.setPadding(dp(10), 0, dp(10), dp(6));
        timeline.setClipToPadding(false);
        timeline.setStackFromBottom(true);
        timeline.setAdapter(adapter);
        timeline.setVisibility(View.GONE);
        body.addView(timeline, new LinearLayout.LayoutParams(-1, 0, 1));

        composer = column();
        composer.setBackgroundColor(colors.panel);
        composer.setPadding(dp(10), dp(4), dp(10), dp(7));
        replyBar = row();
        replyBar.setVisibility(View.GONE);
        replyText = text("", 13, colors.muted);
        replyText.setMaxLines(2);
        replyText.setEllipsize(TextUtils.TruncateAt.END);
        replyBar.addView(replyText, weightedWidth());
        replyBar.addView(action("取消回复", () -> setReply(null)));
        composer.addView(replyBar);
        stickerBar = row();
        stickerBar.setVisibility(View.GONE);
        composer.addView(stickerBar);
        LinearLayout entry = row();
        mentionButton = action("@", this::pickMention);
        mentionButton.setContentDescription("提及成员");
        entry.addView(mentionButton);
        stickerButton = action("表情", this::pickSticker);
        entry.addView(stickerButton);
        input = edit("说点什么");
        input.setMaxLines(4);
        entry.addView(input, weightedWidth());
        send = action("发送", this::post);
        send.setBackground(pill(colors.accent, 12));
        send.setTextColor(colors.onAccent);
        entry.addView(send);
        composer.addView(entry);
        composer.setVisibility(View.GONE);
        body.addView(composer);
    }

    void resume() {
        if (active) return;
        active = true;
        connect();
    }

    void pause() {
        active = false;
        ui.removeCallbacks(poll);
        if (client != null) client.close();
        if (worker != null) worker.shutdownNow();
        if (mediaWorker != null) mediaWorker.shutdownNow();
        for (Animatable sticker : playingStickers) sticker.stop();
        playingStickers.clear();
        client = null;
        worker = null;
        mediaWorker = null;
        loading = false;
        writing = false;
    }

    @Override public void close() { pause(); }

    private void connect() {
        Settings.Connection saved = settings.worldChatRelayConnection();
        if (saved == null) {
            status.setText("尚未绑定公共聊天账号");
            setup.setVisibility(View.VISIBLE);
            composer.setVisibility(View.GONE);
            return;
        }
        setup.setVisibility(View.GONE);
        composer.setVisibility(View.VISIBLE);
        if (profile == null || !profile.endpoint.equals(saved.endpoint)) {
            profile = saved;
            ready = false;
            owner = false;
            cursor = null;
            myId = "";
            botListenEnabled = null;
            botListenRevision = -1;
            botListen.setVisibility(View.GONE);
            members.clear();
            messages.clear();
            stickerCache.evictAll();
            setReply(null);
            selectedSticker = null;
        }
        client = new PublicRelayClient(settings, profile);
        worker = Executors.newSingleThreadExecutor();
        mediaWorker = Executors.newSingleThreadExecutor();
        if (!ready) {
            JSONObject pending = pendingPost();
            input.setText(pending == null ? "" : pending.optString("text"));
            setReply(pending == null ? null : pending.optJSONObject("quoted"));
            setSticker(pending == null ? null : findSticker(pending.optString("sticker_name")));
        } else setSticker(selectedSticker);
        renderMessages();
        status.setText("正在连接公共大厅…");
        updateComposer();
        load();
    }

    private void bindKey() {
        EditText key = edit("mck_…");
        key.setSingleLine(true);
        key.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("绑定世界聊天")
                .setMessage("沿用奶 Coo 公网账号。绑定后从本页加入大厅。")
                .setView(key).setNegativeButton("取消", null).setPositiveButton("绑定", null).create();
        dialog.setOnShowListener(v -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(button -> {
            try {
                settings.saveWorldChatRelayKey(key.getText().toString().trim());
                dialog.dismiss();
                if (active && client == null) connect();
            } catch (IllegalArgumentException | IllegalStateException invalid) {
                key.setError(invalid.getMessage());
            } catch (Exception failure) {
                key.setError("无法保存密钥，请重试");
            }
        }));
        dialog.show();
    }

    private void schedule(long delay) {
        ui.removeCallbacks(poll);
        if (active && client != null) ui.postDelayed(poll, delay);
    }

    private void load() {
        if (client == null || loading || !active) return;
        if (writing) { schedule(900); return; }
        loading = true;
        JSONObject args = json("limit", PAGE);
        if (cursor != null) put(args, "after", cursor);
        call("feed", args, result -> {
            loading = false;
            failures = 0;
            applyFeed(result);
            schedule(result.optBoolean("has_more") ? 100 : 2_700 + jitter());
        }, error -> {
            loading = false;
            failures = Math.min(failures + 1, 5);
            status.setText(hint(error));
            schedule(Math.min(25_000, 1_500L << failures) + jitter());
        });
    }

    private void applyFeed(JSONObject result) {
        JSONObject me = result.optJSONObject("me");
        if (me == null || me.optString("id").isEmpty()) {
            status.setText("大厅返回了无效身份，请稍后重试");
            return;
        }
        myId = me.optString("id");
        identity.setText("我的 ID · " + myId);
        owner = result.optBoolean("can_moderate");
        moderation.setVisibility(owner ? View.VISIBLE : View.GONE);
        applyBotListen(result);
        notice = result.optJSONObject("notice");
        announcement.setVisibility(notice == null ? View.GONE : View.VISIBLE);
        if (notice != null) announcement.setText("置顶公告  " + notice.optString("text"));
        mute = result.optJSONObject("mute");
        mutes = result.optJSONArray("mutes");
        if (mutes == null) mutes = new JSONArray();
        JSONArray people = result.optJSONArray("members");
        members.clear();
        remember(me);
        if (people != null) for (int i = 0; i < people.length(); i++) remember(people.optJSONObject(i));
        JSONArray rows = result.optJSONArray("messages");
        boolean refresh = !ready;
        if (rows != null) for (int i = 0; i < rows.length(); i++) refresh |= addMessage(rows.optJSONObject(i));
        for (JSONObject item : messages.values()) remember(item.optJSONObject("author"));
        cursor = result.optLong("next_cursor", cursor == null ? 0L : cursor);
        ready = true;
        if (refresh) renderMessages();
        status.setText(mute == null ? "公共大厅 · 已连接" : muteDescription(mute, false));
        updateComposer();
    }

    private boolean addMessage(JSONObject item) {
        if (item == null || item.optLong("seq") <= 0 || item.optString("id").isEmpty()) return false;
        remember(item.optJSONObject("author"));
        if (messages.putIfAbsent(item.optLong("seq"), item) != null) return false;
        if (messages.size() > MAX_ROWS) messages.pollFirstEntry();
        return true;
    }

    private void remember(JSONObject person) {
        if (person != null && !person.optString("id").isEmpty()) members.putIfAbsent(person.optString("id"), person);
    }

    private void renderMessages() {
        boolean atEnd = displayed.isEmpty() || timeline.getLastVisiblePosition() >= displayed.size() - 1;
        int first = timeline.getFirstVisiblePosition();
        long retained = first >= 0 && first < displayed.size() ? displayed.get(first).optLong("seq") : 0L;
        int top = timeline.getChildCount() == 0 ? 0 : timeline.getChildAt(0).getTop();
        displayed.clear();
        displayed.addAll(messages.values());
        adapter.notifyDataSetChanged();
        empty.setVisibility(ready && displayed.isEmpty() ? View.VISIBLE : View.GONE);
        timeline.setVisibility(displayed.isEmpty() ? View.GONE : View.VISIBLE);
        if (displayed.isEmpty()) return;
        if (atEnd) timeline.setSelection(displayed.size() - 1);
        else {
            for (int index = 0; index < displayed.size(); index++) {
                if (displayed.get(index).optLong("seq") >= retained) {
                    timeline.setSelectionFromTop(index, top);
                    break;
                }
            }
        }
    }

    private View messageRow(JSONObject item) {
        JSONObject author = item.optJSONObject("author");
        String id = author == null ? "" : author.optString("id");
        boolean bot = author != null && "bot".equals(author.optString("kind"));
        String mark = author == null ? "" : author.optString("avatar");
        LinearLayout wrap = row();
        wrap.setGravity(Gravity.TOP);
        wrap.setPadding(dp(2), dp(7), dp(2), dp(3));
        TextView avatar = text(mark, 17, colors.accent);
        if (mark.isEmpty() || !avatar.getPaint().hasGlyph(mark)) avatar.setText(bot ? "机" : "人");
        avatar.setGravity(Gravity.CENTER);
        avatar.setMaxLines(1);
        avatar.setBackground(pill(bot ? colors.media : colors.selected, 13));
        avatar.setContentDescription((bot ? "Bot " : "人类 ") + id);
        avatar.setOnClickListener(v -> messageActions(item));
        wrap.addView(avatar, new LinearLayout.LayoutParams(dp(39), dp(39)));

        LinearLayout content = column();
        LinearLayout.LayoutParams column = weightedWidth();
        column.leftMargin = dp(9);
        wrap.addView(content, column);
        TextView identityLine = text((bot ? "Bot · " : "") + id + "   " + date(item.optLong("created_at")), 12, colors.muted);
        identityLine.setOnClickListener(v -> messageActions(item));
        content.addView(identityLine);
        JSONObject quoted = item.optJSONObject("reply_to");
        if (quoted != null) {
            TextView quote = text("↳ " + excerpt(quoted), 13, colors.muted);
            quote.setPadding(dp(8), dp(5), dp(8), dp(5));
            quote.setMaxLines(2);
            quote.setEllipsize(TextUtils.TruncateAt.END);
            quote.setBackground(pill(colors.media, 8));
            quote.setOnClickListener(v -> reveal(quoted));
            content.addView(quote);
        }
        String value = item.optString("text");
        if (!value.isEmpty()) {
            TextView body = text("", 16, colors.ink);
            body.setPadding(dp(10), dp(7), dp(10), dp(7));
            body.setBackground(pill(id.equals(myId) ? colors.userMessage : colors.panel, 13));
            SpannableString message = new SpannableString(value);
            Matcher mentions = MENTION.matcher(message);
            while (mentions.find()) message.setSpan(new ForegroundColorSpan(colors.accent), mentions.start(), mentions.end(), 0);
            body.setText(message);
            body.setOnClickListener(v -> messageActions(item));
            content.addView(body, new LinearLayout.LayoutParams(-2, -2));
        }
        JSONObject sticker = item.optJSONObject("sticker");
        if (sticker != null) {
            String stickerId = sticker.optString("id");
            ImageView image = stickerImage();
            image.setImageResource(android.R.drawable.ic_menu_gallery);
            image.setOnClickListener(v -> messageActions(item));
            image.setOnLongClickListener(v -> { messageActions(item); return true; });
            content.addView(image, new LinearLayout.LayoutParams(dp(124), dp(124)));
            PublicRelayClient used = client;
            loadStickerImage(image, () -> decodeSticker(roomSticker(used, stickerId)),
                    () -> image.setContentDescription("表情暂不可用，点按可以收藏重试"));
        }
        return wrap;
    }

    private void reveal(JSONObject quoted) {
        for (int i = 0; i < displayed.size(); i++) {
            if (quoted.optString("id").equals(displayed.get(i).optString("id"))) {
                timeline.smoothScrollToPosition(i);
                return;
            }
        }
        new AlertDialog.Builder(activity).setTitle("回复引用").setMessage(excerpt(quoted)).setPositiveButton("关闭", null).show();
    }

    private void messageActions(JSONObject item) {
        JSONObject author = item.optJSONObject("author");
        if (author == null) return;
        String id = author.optString("id");
        ArrayList<String> choices = new ArrayList<>();
        ArrayList<Runnable> actions = new ArrayList<>();
        choices.add("回复这条消息");
        actions.add(() -> { setReply(item); focusInput(); });
        choices.add("@" + id);
        actions.add(() -> insertMention(id));
        JSONObject sticker = item.optJSONObject("sticker");
        if (sticker != null) {
            choices.add("收藏表情");
            actions.add(() -> saveSticker(sticker.optString("id")));
        }
        if (owner && !id.equals(myId)) {
            choices.add("设置该成员禁言");
            actions.add(() -> muteDialog(id));
        }
        new AlertDialog.Builder(activity).setTitle(id).setItems(choices.toArray(new String[0]),
                (dialog, index) -> actions.get(index).run()).show();
    }

    private void setReply(JSONObject message) {
        reply = message;
        replyBar.setVisibility(message == null ? View.GONE : View.VISIBLE);
        if (message != null) replyText.setText("回复 " + excerpt(message));
    }

    private File findSticker(String name) {
        if (name.isEmpty()) return null;
        for (File file : CooStickers.list(activity)) if (file.getName().equals(name)) return file;
        return null;
    }

    private void pickSticker() {
        if (!ready || writing || mute != null) return;
        List<File> files = CooStickers.list(activity);
        AlertDialog.Builder picker = new AlertDialog.Builder(activity).setTitle("收藏表情 · 最大 512 KiB")
                .setNegativeButton("取消", null);
        if (files.isEmpty()) {
            picker.setMessage("你还没有收藏的表情。可在多媒体对话里添加，或长按大厅里的表情收藏。")
                    .show();
            return;
        }
        GridView grid = new GridView(activity);
        grid.setNumColumns(4);
        grid.setPadding(dp(12), 0, dp(12), 0);
        grid.setVerticalSpacing(dp(3));
        grid.setHorizontalSpacing(dp(3));
        grid.setAdapter(new BaseAdapter() {
            @Override public int getCount() { return files.size(); }
            @Override public File getItem(int position) { return files.get(position); }
            @Override public long getItemId(int position) { return position; }
            @Override public View getView(int position, View previous, ViewGroup parent) {
                File file = getItem(position);
                ImageView image = stickerImage();
                image.setLayoutParams(new AbsListView.LayoutParams(-1, dp(72)));
                if (file.length() > PublicRelayClient.WORLD_STICKER_LIMIT) image.setAlpha(.45f);
                loadStickerImage(image, () -> localSticker(file), () -> image.setImageResource(android.R.drawable.ic_menu_gallery));
                return image;
            }
        });
        LinearLayout form = column();
        form.addView(grid, new LinearLayout.LayoutParams(-1, dp(76 * Math.min(4, (files.size() + 3) / 4))));
        AlertDialog dialog = picker.setView(form).create();
        grid.setOnItemClickListener((parent, view, position, id) -> {
            File file = files.get(position);
            if (file.length() > PublicRelayClient.WORLD_STICKER_LIMIT) { toast("群聊表情最大 512 KiB"); return; }
            setSticker(file);
            dialog.dismiss();
        });
        dialog.show();
    }

    private void setSticker(File file) {
        selectedSticker = file;
        stickerBar.removeAllViews();
        stickerBar.setVisibility(file == null ? View.GONE : View.VISIBLE);
        if (file == null) return;
        ImageView image = stickerImage();
        loadStickerImage(image, () -> localSticker(file), () -> image.setImageResource(android.R.drawable.ic_menu_gallery));
        stickerBar.addView(image, new LinearLayout.LayoutParams(dp(52), dp(52)));
        TextView label = text("已选表情", 13, colors.muted);
        label.setPadding(dp(6), 0, 0, 0);
        stickerBar.addView(label, weightedWidth());
        stickerBar.addView(action("移除", () -> { if (!writing) setSticker(null); }));
    }

    private ImageView stickerImage() {
        ImageView image = new ImageView(activity);
        image.setScaleType(ImageView.ScaleType.FIT_CENTER);
        image.setPadding(dp(3), dp(3), dp(3), dp(3));
        image.setContentDescription("表情");
        return image;
    }

    private Drawable localSticker(File file) {
        Bitmap bitmap = CooStickers.thumbnail(file.getAbsolutePath());
        return bitmap == null ? null : new BitmapDrawable(activity.getResources(), bitmap);
    }

    private void loadStickerImage(ImageView image, Callable<Drawable> decode, Runnable failed) {
        image.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            private Future<?> request;
            private Drawable loaded;
            private int attachment;

            @Override public void onViewAttachedToWindow(View view) {
                startStickerAnimation(loaded);
                if (loaded != null || mediaWorker == null) return;
                int current = ++attachment;
                PublicRelayClient used = client;
                request = mediaWorker.submit(() -> {
                    Drawable result;
                    try { result = decode.call(); }
                    catch (Exception invalid) { result = null; }
                    Drawable decoded = result;
                    ui.post(() -> {
                        if (!active || client != used || attachment != current || !image.isAttachedToWindow()) return;
                        if (decoded == null) { failed.run(); return; }
                        loaded = decoded;
                        image.setImageDrawable(decoded);
                        startStickerAnimation(decoded);
                    });
                });
            }

            @Override public void onViewDetachedFromWindow(View view) {
                attachment++;
                if (request != null) request.cancel(false);
                if (loaded instanceof Animatable) {
                    ((Animatable) loaded).stop();
                    playingStickers.remove(loaded);
                }
            }
        });
    }

    private void startStickerAnimation(Drawable drawable) {
        if (active && drawable instanceof Animatable) {
            Animatable animated = (Animatable) drawable;
            playingStickers.add(animated);
            animated.start();
        }
    }

    private PublicRelayClient.WorldSticker roomSticker(PublicRelayClient used, String id) throws Exception {
        PublicRelayClient.WorldSticker found = stickerCache.get(id);
        if (found == null) {
            found = used.readWorldSticker(id);
            stickerCache.put(id, found);
        }
        return found;
    }

    private Drawable decodeSticker(PublicRelayClient.WorldSticker sticker) throws Exception {
        if (Build.VERSION.SDK_INT >= 28 && "image/gif".equals(sticker.mime)) {
            return ImageDecoder.decodeDrawable(ImageDecoder.createSource(ByteBuffer.wrap(sticker.bytes)),
                    (decoder, info, source) -> decoder.setTargetSampleSize(stickerSample(info.getSize().getWidth(), info.getSize().getHeight())));
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(sticker.bytes, 0, sticker.bytes.length, options);
        options.inJustDecodeBounds = false;
        options.inSampleSize = stickerSample(options.outWidth, options.outHeight);
        Bitmap bitmap = BitmapFactory.decodeByteArray(sticker.bytes, 0, sticker.bytes.length, options);
        return bitmap == null ? null : new BitmapDrawable(activity.getResources(), bitmap);
    }

    private int stickerSample(int width, int height) {
        int sample = 1;
        while (Math.max(width, height) / sample > 320) sample *= 2;
        return sample;
    }

    private void saveSticker(String id) {
        if (!active || client == null || mediaWorker == null) return;
        PublicRelayClient used = client;
        mediaWorker.execute(() -> {
            try {
                PublicRelayClient.WorldSticker sticker = roomSticker(used, id);
                CooStickers.saveWorldChatSticker(activity, sticker.bytes, sticker.mime);
                ui.post(() -> { if (active && client == used) toast("已收藏到本机表情库"); });
            } catch (Exception error) {
                ui.post(() -> { if (active && client == used) toast(hint(error)); });
            }
        });
    }

    private void pickMention() { chooseMember("提及成员", true, this::insertMention, null); }

    private void chooseMember(String title, boolean includeSelf, Consumer<String> selected, Runnable manualEntry) {
        ArrayList<String> ids = new ArrayList<>(members.keySet());
        if (!includeSelf) ids.remove(myId);
        if (ids.isEmpty()) {
            if (manualEntry == null) toast("还没有可选成员");
            else manualEntry.run();
            return;
        }
        String[] labels = new String[ids.size()];
        for (int i = 0; i < ids.size(); i++) {
            JSONObject entry = members.get(ids.get(i));
            labels[i] = entry.optString("avatar") + "  " + ids.get(i);
        }
        AlertDialog.Builder dialog = new AlertDialog.Builder(activity).setTitle(title)
                .setItems(labels, (d, i) -> selected.accept(ids.get(i)));
        if (manualEntry != null) dialog.setPositiveButton("输入公开 ID", (d, w) -> manualEntry.run());
        dialog.show();
    }

    private void insertMention(String id) {
        if (!input.isEnabled()) return;
        int at = Math.max(0, input.getSelectionStart()), end = Math.max(at, input.getSelectionEnd());
        if (at > 0 && input.getText().charAt(at - 1) == '@') at--;
        String prefix = at > 0 && !Character.isWhitespace(input.getText().charAt(at - 1)) ? " " : "";
        input.getText().replace(at, end, prefix + "@" + id + " ");
        focusInput();
    }

    private void focusInput() {
        if (!input.isEnabled()) return;
        input.requestFocus();
        ((InputMethodManager) activity.getSystemService(Context.INPUT_METHOD_SERVICE))
                .showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
    }

    private void post() {
        if (!active || client == null || !ready || writing || mute != null) return;
        String value = input.getText().toString().trim();
        File sticker = selectedSticker;
        if (value.isEmpty() && sticker == null) return;
        if (value.codePointCount(0, value.length()) > TEXT_LIMIT) { toast("每条最多 2000 字"); return; }
        String target = reply == null ? "" : reply.optString("id");
        String stickerName = sticker == null ? "" : sticker.getName();
        JSONObject previous = pendingPost();
        String clientId = previous != null && value.equals(previous.optString("text"))
                && target.equals(previous.optString("reply_to")) && stickerName.equals(previous.optString("sticker_name"))
                ? previous.optString("client_id") : "";
        if (clientId.isEmpty()) clientId = UUID.randomUUID().toString();
        JSONObject args = json("text", value, "client_id", clientId);
        if (!target.isEmpty()) put(args, "reply_to", target);
        JSONObject pending = json("text", value, "client_id", clientId, "reply_to", target, "quoted", reply, "sticker_name", stickerName);
        if (!drafts.edit().putString(profile.endpoint, pending.toString()).commit()) {
            toast("待发送记录未保存，请重试");
            return;
        }
        mutate(used -> used.postWorldChat(args, sticker), result -> {
            JSONObject sent = result.optJSONObject("message");
            if (sent == null || sent.optLong("seq") <= 0 || sent.optString("id").isEmpty()) {
                toast("未收到发送回执，可点发送重试");
                return;
            }
            drafts.edit().remove(profile.endpoint).apply();
            input.setText("");
            setReply(null);
            setSticker(null);
            if (addMessage(sent)) renderMessages();
        });
    }

    private JSONObject pendingPost() {
        try { return new JSONObject(drafts.getString(profile.endpoint, "{}")); }
        catch (JSONException invalid) { return null; }
    }

    private void applyBotListen(JSONObject state) {
        Object enabled = state.opt("bot_listen_enabled");
        if (!(enabled instanceof Boolean)) return;
        long revision = state.optLong("bot_listen_revision", 0);
        if (revision < botListenRevision) return;
        botListenRevision = revision;
        botListenEnabled = (Boolean) enabled;
        botListen.setText(botListenEnabled ? "Bot 接收 · 开" : "Bot 接收 · 关");
        botListen.setVisibility(View.VISIBLE);
    }

    private void showBotListenSetting() {
        if (botListenEnabled == null || writing) return;
        boolean enabled = botListenEnabled;
        new AlertDialog.Builder(activity).setTitle("我的 Bot 接收世界聊天")
                .setMessage(enabled ? "已开启。你绑定的 Cortico Bot 可以接收大厅消息。" : "已关闭。开启后，你绑定的 Cortico Bot 可以接收大厅消息。")
                .setNegativeButton("取消", null).setPositiveButton(enabled ? "关闭接收" : "开启接收", (dialog, which) -> {
                    mutate("bot-listen", json("enabled", !enabled), result -> {
                        applyBotListen(result);
                        toast(botListenEnabled ? "已开启 Bot 接收" : "已关闭 Bot 接收");
                    });
                }).show();
    }

    private void manage() {
        if (!owner) return;
        new AlertDialog.Builder(activity).setTitle("大厅管理")
                .setItems(new String[]{"编辑置顶公告", "设置全群禁言", "设置成员禁言", "查看或解除禁言"}, (dialog, index) -> {
                    if (index == 0) noticeDialog();
                    else if (index == 1) muteDialog(null);
                    else if (index == 2) chooseMember("选择要禁言的成员", false, this::muteDialog, this::enterMuteTarget);
                    else muteList();
                }).show();
    }

    private void noticeDialog() {
        EditText text = edit("公告内容");
        if (notice != null) text.setText(notice.optString("text"));
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("置顶公告").setView(text)
                .setNegativeButton("取消", null).setNeutralButton("撤下公告", (d, w) -> mutate("notice", json("text", null), r -> {}))
                .setPositiveButton("保存", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String value = text.getText().toString().trim();
            if (value.isEmpty() || value.codePointCount(0, value.length()) > TEXT_LIMIT) { text.setError("请填写 1 到 2000 字"); return; }
            dialog.dismiss();
            mutate("notice", json("text", value), r -> {});
        }));
        dialog.show();
    }

    private void enterMuteTarget() {
        if (!owner) return;
        EditText target = edit("human-… 或 bot-…");
        target.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        target.setSingleLine(true);
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("输入成员公开 ID")
                .setView(target).setNegativeButton("取消", null).setPositiveButton("继续", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String id = target.getText().toString().trim();
            if (!PUBLIC_ID.matcher(id).matches()) { target.setError("请输入完整的公开 ID"); return; }
            if (id.equals(myId)) { target.setError("不能禁言自己"); return; }
            dialog.dismiss();
            muteDialog(id);
        }));
        dialog.show();
    }

    private void muteDialog(String target) {
        if (!owner || (target != null && target.equals(myId))) return;
        LinearLayout form = column();
        form.setPadding(dp(18), dp(8), dp(18), dp(4));
        Long[] starts = { null };
        TextView start = action("生效 · 立即", () -> {});
        start.setOnClickListener(v -> new AlertDialog.Builder(activity).setTitle("选择生效时间")
                .setItems(new String[]{"立即", "指定日期和时间"}, (d, index) -> {
                    if (index == 0) { starts[0] = null; start.setText("生效 · 立即"); }
                    else chooseTime(value -> { starts[0] = value; start.setText("生效 · " + date(value)); });
                }).show());
        form.addView(start);
        EditText duration = edit("持续分钟数，留空则持续到手动解除");
        duration.setInputType(InputType.TYPE_CLASS_NUMBER);
        duration.setSingleLine(true);
        duration.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8)});
        form.addView(duration);
        form.addView(text("可指定未来生效时间。填写持续时间后会自动解除。", 13, colors.muted));
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle(target == null ? "全群禁言" : "禁言 " + target)
                .setView(form).setNegativeButton("取消", null).setPositiveButton("保存", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String minutes = duration.getText().toString().trim();
            long now = System.currentTimeMillis();
            if (starts[0] != null && starts[0] <= now) { toast("请选择未来的生效时间"); return; }
            long count;
            try { count = minutes.isEmpty() ? 0 : Long.parseLong(minutes); }
            catch (NumberFormatException invalid) { duration.setError("请输入有效的分钟数"); return; }
            if (!minutes.isEmpty() && count <= 0) { duration.setError("至少 1 分钟，永久禁言请留空"); return; }
            long effectiveStart = starts[0] == null ? now : starts[0];
            Long ends = count == 0 ? null : effectiveStart + count * 60_000;
            dialog.dismiss();
            mutate("mute", json("target", target, "starts_at", starts[0], "ends_at", ends), r -> {});
        }));
        dialog.show();
    }

    private void chooseTime(Consumer<Long> selected) {
        Calendar date = Calendar.getInstance();
        date.add(Calendar.MINUTE, 1);
        DatePickerDialog day = new DatePickerDialog(activity, (d, year, month, dayOfMonth) -> {
            new TimePickerDialog(activity, (p, hour, minute) -> {
                Calendar chosen = Calendar.getInstance();
                chosen.clear();
                chosen.set(year, month, dayOfMonth, hour, minute);
                selected.accept(chosen.getTimeInMillis());
            }, date.get(Calendar.HOUR_OF_DAY), date.get(Calendar.MINUTE), true).show();
        }, date.get(Calendar.YEAR), date.get(Calendar.MONTH), date.get(Calendar.DAY_OF_MONTH));
        day.getDatePicker().setMinDate(System.currentTimeMillis());
        day.show();
    }

    private void muteList() {
        ArrayList<JSONObject> entries = new ArrayList<>();
        for (int i = 0; i < mutes.length(); i++) if (mutes.optJSONObject(i) != null) entries.add(mutes.optJSONObject(i));
        if (entries.isEmpty()) { toast("当前没有禁言"); return; }
        String[] labels = new String[entries.size()];
        for (int i = 0; i < entries.size(); i++) labels[i] = muteDescription(entries.get(i), true);
        new AlertDialog.Builder(activity).setTitle("选择要解除的禁言").setItems(labels, (d, i) -> {
            JSONObject item = entries.get(i);
            String target = item.isNull("target") ? null : item.optString("target");
            new AlertDialog.Builder(activity).setTitle("解除禁言").setMessage(labels[i]).setNegativeButton("取消", null)
                    .setPositiveButton("解除", (dialog, button) -> mutate("mute", json("target", target, "clear", true), r -> {})).show();
        }).show();
    }

    private String muteDescription(JSONObject item, boolean ownerView) {
        String who = item.isNull("target") ? "全群" : ownerView ? item.optString("target") : "你";
        long start = item.optLong("starts_at"), end = item.optLong("ends_at");
        return who + "禁言" + (start > System.currentTimeMillis() ? " · " + date(start) + " 生效" : "")
                + (end > 0 ? " · " + date(end) + " 解除" : " · 手动解除");
    }

    private interface RelayRequest { JSONObject run(PublicRelayClient client) throws Exception; }

    private void mutate(String operation, JSONObject payload, Consumer<JSONObject> success) {
        mutate(used -> used.worldChat(operation, payload), success);
    }

    private void mutate(RelayRequest request, Consumer<JSONObject> success) {
        if (!active || client == null || writing) return;
        writing = true;
        updateComposer();
        call(request, result -> {
            writing = false;
            updateComposer();
            success.accept(result);
            schedule(0);
        }, error -> {
            writing = false;
            updateComposer();
            toast(hint(error));
            schedule(0);
        });
    }

    private void call(String operation, JSONObject payload, Consumer<JSONObject> success, Consumer<Exception> failure) {
        call(used -> used.worldChat(operation, payload), success, failure);
    }

    private void call(RelayRequest request, Consumer<JSONObject> success, Consumer<Exception> failure) {
        PublicRelayClient used = client;
        worker.execute(() -> {
            try {
                JSONObject result = request.run(used);
                ui.post(() -> { if (active && client == used) success.accept(result); });
            } catch (Exception error) {
                ui.post(() -> { if (active && client == used) failure.accept(error); });
            }
        });
    }

    private void updateComposer() {
        boolean canSend = ready && !writing && mute == null;
        input.setEnabled(canSend);
        input.setHint(mute == null ? "说点什么" : "禁言期间不能发言");
        mentionButton.setEnabled(canSend);
        stickerButton.setEnabled(canSend);
        send.setEnabled(canSend);
        send.setAlpha(canSend ? 1f : .55f);
        send.setText(writing ? "处理中" : "发送");
        moderation.setEnabled(!writing);
        botListen.setEnabled(!writing);
    }

    private String hint(Exception error) {
        if (error instanceof PublicRelayClient.Failure) {
            PublicRelayClient.Failure failure = (PublicRelayClient.Failure) error;
            switch (failure.code) {
                case "world_chat_muted": return "目前处于禁言中";
                case "world_chat_owner_required": return "只有大厅管理员可以执行此操作";
                case "world_chat_invalid_request": return "请求内容或时间无效";
                case "world_chat_reply_not_found": return "被回复的消息已无法查到";
                case "world_chat_mention_not_found": return "所提及的成员不存在，请从成员列表选择";
                case "world_chat_member_not_found": return "该成员已无法查到，请刷新后重试";
                case "world_chat_rate_limited": return "发言太快，请稍后重试";
                case "world_chat_invalid_sticker": return "此表情的格式、尺寸或动画超过大厅限制";
                case "world_chat_sticker_too_large": return "群聊表情最大 512 KiB";
                case "world_chat_sticker_not_found": return "该表情暂不可用";
                case "world_chat_client_id_conflict": return "发送记录冲突，请修改后重试";
                case "world_chat_unavailable": return "公共大厅服务暂不可用";
                default:
                    if (failure.status == 404) return "当前服务器还未开启世界聊天";
                    return failure.hint();
            }
        }
        String cause = error.getMessage();
        if ("STICKER_FILE_MISSING".equals(cause)) return "本机表情已被移除，请重新选择";
        if ("STICKER_TOO_LARGE".equals(cause)) return "群聊表情最大 512 KiB";
        if ("STICKER_FULL".equals(cause)) return "收藏已满，可先移除旧表情";
        if ("STICKER_INVALID_RECEIPT".equals(cause) || "STICKER_UNDECODABLE".equals(cause)) return "该表情读取失败";
        if ("STICKER_SAVE_FAILED".equals(cause)) return "表情未保存，请重试";
        return "暂时无法连接公共大厅";
    }

    private String excerpt(JSONObject message) {
        JSONObject person = message.optJSONObject("author");
        String content = message.optString("text").replace('\n', ' ');
        if (message.optJSONObject("sticker") != null) content = content.isEmpty() ? "[表情]" : content + " [表情]";
        return (person == null ? "" : person.optString("id") + " · ") + content;
    }

    private String date(long value) { return value > 0 ? clock.format(new Date(value)) : ""; }
    private int jitter() { return ThreadLocalRandom.current().nextInt(100, 500); }
    private void toast(String message) { Toast.makeText(activity, message, Toast.LENGTH_SHORT).show(); }
    private int dp(int size) { return Math.round(activity.getResources().getDisplayMetrics().density * size); }
    private LinearLayout column() { LinearLayout view = new LinearLayout(activity); view.setOrientation(LinearLayout.VERTICAL); return view; }
    private LinearLayout row() { LinearLayout view = new LinearLayout(activity); view.setGravity(Gravity.CENTER_VERTICAL); return view; }
    private LinearLayout.LayoutParams weightedWidth() { return new LinearLayout.LayoutParams(0, -2, 1); }
    private GradientDrawable pill(int fill, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radius));
        return drawable;
    }
    private TextView text(String label, int size, int color) {
        TextView view = new TextView(activity);
        view.setText(label);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }
    private TextView action(String label, Runnable run) {
        TextView view = text(label, 14, colors.accent);
        view.setGravity(Gravity.CENTER);
        view.setMinimumHeight(dp(44));
        view.setPadding(dp(10), 0, dp(10), 0);
        view.setFocusable(true);
        view.setOnClickListener(v -> run.run());
        return view;
    }
    private EditText edit(String hint) {
        EditText edit = new EditText(activity);
        edit.setHint(hint);
        edit.setHintTextColor(colors.muted);
        edit.setTextColor(colors.ink);
        edit.setTextSize(16);
        edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        edit.setFilters(new InputFilter[]{new InputFilter.LengthFilter(TEXT_LIMIT * 2)});
        return edit;
    }
    private static JSONObject json(Object... fields) {
        JSONObject result = new JSONObject();
        for (int i = 0; i < fields.length; i += 2) put(result, (String) fields[i], fields[i + 1]);
        return result;
    }
    private static void put(JSONObject target, String key, Object value) {
        try { target.put(key, value == null ? JSONObject.NULL : value); }
        catch (JSONException invalid) { throw new IllegalArgumentException(invalid); }
    }
}
