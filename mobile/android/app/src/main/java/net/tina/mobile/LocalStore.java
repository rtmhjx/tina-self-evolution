package net.tina.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/** Immutable original text plus separately updated transport state; each endpoint has its own cursor/outbox. */
final class LocalStore extends SQLiteOpenHelper {
    final MediaStore media;
    private final java.util.concurrent.ConcurrentHashMap<String,String> endpointAliases = new java.util.concurrent.ConcurrentHashMap<>();
    private static LocalStore instance;
    static synchronized LocalStore get(Context context) {
        if (instance == null) instance = new LocalStore(context.getApplicationContext());
        return instance;
    }
    static final class Entry {
        String id, text, role, createdAt, state, source, endpoint, petActions, avatarCue;
    }
    static final class SourceConflictException extends IllegalStateException {
        SourceConflictException() { super("同 ID 原文冲突，未推进同步游标"); }
    }
    LocalStore(Context context) {
        super(context, "tina-mobile-v1.sqlite", null, 6);
        media = new MediaStore(context, this::storageEndpoint);
        try (Cursor c = getReadableDatabase().query("endpoint_aliases", new String[]{"endpoint", "canonical_endpoint"}, null, null, null, null, null)) {
            while (c.moveToNext()) endpointAliases.put(c.getString(0), c.getString(1));
        }
    }
    @Override public void onConfigure(SQLiteDatabase db) { db.enableWriteAheadLogging(); }
    @Override public void onOpen(SQLiteDatabase db) {
        // Existing v6 databases also need the index after their first writable open.
        if (!db.isReadOnly()) db.execSQL("CREATE INDEX IF NOT EXISTS pet_touches_pending ON pet_touches(endpoint) WHERE state='queued'");
    }
    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE messages(local_seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,endpoint TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL,state TEXT NOT NULL,source_ref TEXT,pet_actions TEXT,avatar_cue TEXT,UNIQUE(endpoint,id))");
        db.execSQL("CREATE INDEX messages_pending ON messages(endpoint,state,role)");
        db.execSQL("CREATE TABLE feed(endpoint TEXT NOT NULL,server_id TEXT NOT NULL,seq INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(endpoint,server_id,seq))");
        db.execSQL("CREATE TABLE sync(endpoint TEXT PRIMARY KEY,server_id TEXT NOT NULL,cursor INTEGER NOT NULL DEFAULT 0,baseline_ready INTEGER NOT NULL DEFAULT 0)");
        createCooEvents(db);
        createEndpointIdentity(db);
    }
    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        if (from < 2) db.execSQL("ALTER TABLE sync ADD COLUMN baseline_ready INTEGER NOT NULL DEFAULT 0");
        if (from < 3) createCooEvents(db);
        if (from >= 3 && from < 4) {
            db.execSQL("ALTER TABLE coo_event_sync ADD COLUMN baseline_ready INTEGER NOT NULL DEFAULT 0");
            // An existing installation was already using the event feed; keep its cursor as the baseline.
            db.execSQL("UPDATE coo_event_sync SET baseline_ready=1");
        }
        if (from < 5 && to >= 5) {
            createEndpointIdentity(db);
            // Version 4 already recorded the authenticated server on successful feed sync.
            db.execSQL("INSERT OR IGNORE INTO endpoint_identity(endpoint,server_id) SELECT endpoint,server_id FROM sync WHERE server_id<>''");
        }
        if (from < 6 && to >= 6) {
            db.execSQL("ALTER TABLE messages ADD COLUMN pet_actions TEXT");
            db.execSQL("ALTER TABLE messages ADD COLUMN avatar_cue TEXT");
        }
        if (from < 1 || to > 6) throw new IllegalStateException("Unsupported database upgrade");
    }
    private void createEndpointIdentity(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE endpoint_identity(endpoint TEXT PRIMARY KEY,server_id TEXT NOT NULL)");
        db.execSQL("CREATE TABLE endpoint_aliases(endpoint TEXT PRIMARY KEY,canonical_endpoint TEXT NOT NULL)");
    }
    private String storageEndpoint(String endpoint) { return endpointAliases.getOrDefault(endpoint, endpoint); }
    /** Called only after a successful authenticated health response. Never moves or rewrites existing rows. */
    synchronized boolean verifyEndpointIdentity(String endpoint, String serverId) {
        if (endpoint.isEmpty() || serverId.isEmpty()) return false;
        SQLiteDatabase db = getWritableDatabase();
        String canonical = storageEndpoint(endpoint);
        try (Cursor existing = db.rawQuery("SELECT server_id FROM endpoint_identity WHERE endpoint=?", new String[]{canonical})) {
            if (existing.moveToFirst()) return serverId.equals(existing.getString(0));
        }
        if (!canonical.equals(endpoint)) return false;
        // Do not hide messages (including offline outbox), event cursors, touches or media
        // already stored under the newly configured address.
        synchronized (media) {
            boolean occupied;
            try (Cursor c = db.rawQuery("SELECT 1 FROM messages WHERE endpoint=? UNION ALL SELECT 1 FROM feed WHERE endpoint=? UNION ALL SELECT 1 FROM coo_events WHERE endpoint=? UNION ALL SELECT 1 FROM pet_touches WHERE endpoint=? UNION ALL SELECT 1 FROM sync WHERE endpoint=? UNION ALL SELECT 1 FROM coo_event_sync WHERE endpoint=? LIMIT 1", new String[]{endpoint, endpoint, endpoint, endpoint, endpoint, endpoint})) {
                occupied = c.moveToFirst();
            }
            occupied |= media.hasRows(endpoint);
            String prior = null; int matches = 0;
            // A keyed relay is a different account/transport scope, even for the same World.
            if (!Settings.isPublicRelayEndpoint(endpoint)) {
                try (Cursor c = db.rawQuery("SELECT endpoint FROM endpoint_identity WHERE server_id=? AND endpoint<>?", new String[]{serverId, endpoint})) {
                    while (c.moveToNext()) {
                        String candidate = c.getString(0);
                        if (!Settings.isPublicRelayEndpoint(candidate)) { prior = candidate; matches++; }
                    }
                }
            }
            if (!occupied && matches == 1) {
                ContentValues alias = new ContentValues(); alias.put("endpoint", endpoint); alias.put("canonical_endpoint", prior);
                db.insertOrThrow("endpoint_aliases", null, alias);
                endpointAliases.put(endpoint, prior);
            } else {
                // An occupied or ambiguous partition stays independent; no data is merged.
                ContentValues identity = new ContentValues(); identity.put("endpoint", endpoint); identity.put("server_id", serverId);
                db.insertOrThrow("endpoint_identity", null, identity);
            }
            return true;
        }
    }
    private void createCooEvents(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE coo_events(endpoint TEXT NOT NULL,server_id TEXT NOT NULL,cursor INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(endpoint,server_id,cursor))");
        db.execSQL("CREATE TABLE coo_event_sync(endpoint TEXT NOT NULL,server_id TEXT NOT NULL,cursor INTEGER NOT NULL,baseline_ready INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(endpoint,server_id))");
        db.execSQL("CREATE TABLE pet_touches(id TEXT PRIMARY KEY,endpoint TEXT NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,state TEXT NOT NULL)");
    }
    synchronized void enqueuePetTouch(String endpoint, String kind) {
        endpoint = storageEndpoint(endpoint);
        if (!java.util.Arrays.asList("poke", "pet", "grab", "drop", "throw", "crash").contains(kind)) return;
        ContentValues row = new ContentValues(); row.put("id", UUID.randomUUID().toString()); row.put("endpoint", endpoint);
        row.put("kind", kind); row.put("created_at", Instant.now().toString()); row.put("state", "queued");
        getWritableDatabase().insertOrThrow("pet_touches", null, row);
    }
    synchronized List<JSONObject> pendingPetTouches(String endpoint) throws Exception {
        return pendingPetTouches(endpoint, null, petTouchWatermark(endpoint));
    }
    synchronized List<JSONObject> pendingPetTouches(String endpoint, String through, long watermark) throws Exception {
        endpoint = storageEndpoint(endpoint);
        ArrayList<JSONObject> rows = new ArrayList<>();
        Instant cutoff = through == null ? null : Instant.parse(through);
        try (Cursor c = getReadableDatabase().query("pet_touches", null, "endpoint=? AND state='queued' AND rowid<=?", new String[]{endpoint, String.valueOf(watermark)}, null, null, "rowid ASC")) {
            while (c.moveToNext() && rows.size() < 20) {
                String created = c.getString(c.getColumnIndexOrThrow("created_at"));
                if (cutoff != null && Instant.parse(created).isAfter(cutoff)) continue;
                rows.add(new JSONObject().put("id", c.getString(c.getColumnIndexOrThrow("id"))).put("kind", c.getString(c.getColumnIndexOrThrow("kind"))).put("created_at", created));
            }
        }
        return rows;
    }
    synchronized long petTouchWatermark(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().rawQuery("SELECT COALESCE(MAX(rowid),0) FROM pet_touches WHERE endpoint=?", new String[]{endpoint})) {
            return c.moveToFirst() ? c.getLong(0) : 0;
        }
    }
    synchronized boolean hasPendingPetTouches(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().rawQuery("SELECT 1 FROM pet_touches WHERE endpoint=? AND state='queued' LIMIT 1", new String[]{endpoint})) {
            return c.moveToFirst();
        }
    }
    synchronized List<JSONObject> recentPetTouches(String endpoint, int limit) {
        endpoint = storageEndpoint(endpoint);
        ArrayList<JSONObject> rows = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query("pet_touches", null, "endpoint=?", new String[]{endpoint}, null, null, "rowid DESC", String.valueOf(limit))) {
            while (c.moveToNext()) try {
                rows.add(new JSONObject().put("id", c.getString(c.getColumnIndexOrThrow("id")))
                        .put("kind", c.getString(c.getColumnIndexOrThrow("kind"))).put("created_at", c.getString(c.getColumnIndexOrThrow("created_at")))
                        .put("state", c.getString(c.getColumnIndexOrThrow("state"))));
            } catch (Exception ignored) { }
        }
        return rows;
    }
    synchronized void petTouchAccepted(String endpoint, String id) {
        endpoint = storageEndpoint(endpoint);
        ContentValues row = new ContentValues(); row.put("state", "accepted");
        getWritableDatabase().update("pet_touches", row, "endpoint=? AND id=? AND state='queued'", new String[]{endpoint, id});
    }
    synchronized long cooCursor(String endpoint, String serverId) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().query("coo_event_sync", new String[]{"cursor"}, "endpoint=? AND server_id=?", new String[]{endpoint, serverId}, null, null, null)) {
            return c.moveToFirst() ? c.getLong(0) : 0;
        }
    }
    synchronized boolean cooBaselineReady(String endpoint, String serverId) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().query("coo_event_sync", new String[]{"baseline_ready"}, "endpoint=? AND server_id=?", new String[]{endpoint, serverId}, null, null, null)) { return c.moveToFirst() && c.getInt(0) != 0; }
    }
    synchronized java.util.List<String> cooSources(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        java.util.TreeSet<String> sources = new java.util.TreeSet<>();
        try (Cursor c = getReadableDatabase().query("coo_events", new String[]{"payload"}, "endpoint=?", new String[]{endpoint}, null, null, "rowid DESC", "3000")) {
            while (c.moveToNext()) try {
                String source = new JSONObject(c.getString(0)).optString("source", "").trim();
                if (!source.isEmpty() && !CooMobileSource.matches(source)) sources.add(source);
            } catch (Exception ignored) { }
        }
        return new java.util.ArrayList<>(sources);
    }
    private static boolean atCompletedCursor(SQLiteDatabase db, String table, String endpoint, String serverId, long next) {
        // The newest coo_event_sync row selects the visible server. Reconnecting to an older row must replace it.
        try (Cursor c = db.query(table, new String[]{"server_id", "cursor", "baseline_ready"},
                "endpoint=?", new String[]{endpoint}, null, null, "rowid DESC", "1")) {
            return c.moveToFirst() && serverId.equals(c.getString(0)) && c.getLong(1) == next && c.getInt(2) != 0;
        }
    }
    synchronized boolean applyCooEvents(String endpoint, String serverId, JSONArray items, long next) throws Exception {
        endpoint = storageEndpoint(endpoint);
        return applyCooEvents(endpoint, serverId, items, next, true);
    }
    synchronized boolean applyCooEvents(String endpoint, String serverId, JSONArray items, long next, boolean baselineComplete) throws Exception {
        endpoint = storageEndpoint(endpoint);
        SQLiteDatabase db = getWritableDatabase(); boolean changed = false;
        if (baselineComplete && items.length() == 0 && atCompletedCursor(db, "coo_event_sync", endpoint, serverId, next)) return false;
        db.beginTransaction();
        try {
            long previous = cooCursor(endpoint, serverId);
            if (next < previous) throw new IllegalStateException("Coo 事件游标倒退");
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.getJSONObject(i); long cursor = item.getLong("cursor");
                if (cursor <= previous || cursor > next) throw new IllegalStateException("Coo 事件游标顺序错误");
                previous = cursor;
                ContentValues row = new ContentValues(); row.put("endpoint", endpoint); row.put("server_id", serverId); row.put("cursor", cursor); row.put("payload", item.toString());
                if (db.insertWithOnConflict("coo_events", null, row, SQLiteDatabase.CONFLICT_IGNORE) >= 0) changed = true;
            }
            ContentValues sync = new ContentValues(); sync.put("endpoint", endpoint); sync.put("server_id", serverId); sync.put("cursor", next);
            sync.put("baseline_ready", baselineComplete || cooBaselineReady(endpoint, serverId) ? 1 : 0);
            db.insertWithOnConflict("coo_event_sync", null, sync, SQLiteDatabase.CONFLICT_REPLACE);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return changed;
    }
    synchronized List<JSONObject> cooEvents(String endpoint, long after, int limit, boolean newestFirst) {
        endpoint = storageEndpoint(endpoint);
        ArrayList<JSONObject> result = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query("coo_events", new String[]{"payload"}, "endpoint=? AND server_id=(SELECT server_id FROM coo_event_sync WHERE endpoint=? ORDER BY rowid DESC LIMIT 1) AND cursor>?", new String[]{endpoint, endpoint, String.valueOf(after)}, null, null, "cursor " + (newestFirst ? "DESC" : "ASC"), String.valueOf(limit))) {
            while (c.moveToNext()) try { result.add(new JSONObject(c.getString(0))); } catch (Exception ignored) { }
        }
        return result;
    }
    synchronized long latestCooCursor(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().rawQuery("SELECT COALESCE(cursor,0) FROM coo_event_sync WHERE endpoint=? ORDER BY rowid DESC LIMIT 1", new String[]{endpoint})) { return c.moveToFirst() ? c.getLong(0) : 0; }
    }
    synchronized String currentCooServer(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().rawQuery("SELECT server_id FROM coo_event_sync WHERE endpoint=? ORDER BY rowid DESC LIMIT 1", new String[]{endpoint})) { return c.moveToFirst() ? c.getString(0) : ""; }
    }
    synchronized String enqueue(String endpoint, String text) {
        endpoint = storageEndpoint(endpoint);
        String id = UUID.randomUUID().toString();
        ContentValues row = new ContentValues();
        row.put("id", id); row.put("endpoint", endpoint); row.put("role", "user"); row.put("text", text);
        row.put("created_at", Instant.now().toString()); row.put("state", "queued");
        getWritableDatabase().insertOrThrow("messages", null, row);
        return id;
    }
    synchronized String enqueueMedia(String endpoint, String mime, byte[] bytes) throws Exception {
        endpoint = storageEndpoint(endpoint);
        return enqueueMedia(endpoint,mime,bytes,"");
    }
    synchronized String enqueueMedia(String endpoint, String mime, byte[] bytes, String caption) throws Exception {
        return enqueueMedia(endpoint, mime, bytes, caption, mime.startsWith("image/") ? "[图片]" : "[语音]");
    }
    /** Files carry their name in the first line as "[附件] name"; stickers use "[表情]". */
    synchronized String enqueueFile(String endpoint, String mime, byte[] bytes, String caption, String fileName) throws Exception {
        return enqueueMedia(endpoint, mime, bytes, caption, FILE_LABEL + safeFileName(fileName));
    }
    static final String FILE_LABEL = "[附件] ", STICKER_LABEL = "[表情]";
    /** The World rejects slashes and control characters in names. */
    static String safeFileName(String name) {
        String clean = name == null ? "" : name.replaceAll("[\\\\/\\p{Cntrl}]", "_").trim();
        if (clean.isEmpty()) clean = "文件";
        return clean.length() > 120 ? clean.substring(0, 120) : clean;
    }
    /** The file name recorded by {@link #enqueueFile}, or by the World for files it sends. */
    static String fileName(String text) {
        if (text == null || !text.startsWith(FILE_LABEL)) return null;
        int end = text.indexOf('\n');
        String name = (end < 0 ? text : text.substring(0, end)).substring(FILE_LABEL.length()).trim();
        return name.isEmpty() ? null : name;
    }
    synchronized String enqueueMedia(String endpoint, String mime, byte[] bytes, String caption, String label) throws Exception {
        endpoint = storageEndpoint(endpoint);
        if (caption.length() > 16000) throw new IllegalArgumentException("MEDIA_CAPTION_TOO_LONG");
        String id = UUID.randomUUID().toString();
        media.put(endpoint, id, mime, bytes, null);
        ContentValues row = new ContentValues(); row.put("id",id); row.put("endpoint",endpoint); row.put("role","user");
        row.put("text", caption.isBlank() ? label : label + "\n" + caption); row.put("created_at",Instant.now().toString());
        row.put("state","queued"); row.put("source_ref","coo-media:" + id);
        getWritableDatabase().insertOrThrow("messages",null,row); return id;
    }
    synchronized List<Entry> messages(String endpoint, int limit) {
        endpoint = storageEndpoint(endpoint);
        ArrayList<Entry> rows = new ArrayList<>();
        // Replies recovered after an interruption can be inserted after newer
        // outgoing messages. Keep storage order intact, but present the most
        // recent messages in event-time order, breaking ties by insertion ID.
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT * FROM (SELECT * FROM messages WHERE endpoint=? ORDER BY COALESCE(julianday(created_at), 0) DESC, local_seq DESC LIMIT ?) ORDER BY COALESCE(julianday(created_at), 0), local_seq", new String[]{endpoint, String.valueOf(limit)})) {
            while (cursor.moveToNext()) rows.add(entry(cursor));
        }
        return rows;
    }
    synchronized List<Entry> pending(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        ArrayList<Entry> rows = new ArrayList<>();
        try (Cursor cursor = getReadableDatabase().query("messages", null, "endpoint=? AND role='user' AND state='queued'", new String[]{endpoint}, null, null, "local_seq ASC", "20")) {
            while (cursor.moveToNext()) rows.add(entry(cursor));
        }
        return rows;
    }
    synchronized int pendingCount(String endpoint) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().rawQuery("SELECT COUNT(*) FROM messages WHERE endpoint=? AND state='queued'", new String[]{endpoint})) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }
    synchronized void setState(String endpoint, String id, String state) {
        endpoint = storageEndpoint(endpoint);
        if (!validState(state)) return;
        ContentValues value = new ContentValues(); value.put("state", state);
        // A lost HTTP receipt arriving after a feed must not demote delivered to accepted.
        String condition = "endpoint=? AND id=?";
        if ("accepted".equals(state)) condition += " AND state='queued'";
        if ("delivery_unknown".equals(state)) condition += " AND state='queued'";
        getWritableDatabase().update("messages", value, condition, new String[]{endpoint, id});
    }
    synchronized long cursor(String endpoint, String serverId) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().query("sync", null, "endpoint=?", new String[]{endpoint}, null, null, null)) {
            if (c.moveToFirst() && serverId.equals(c.getString(c.getColumnIndexOrThrow("server_id")))) return c.getLong(c.getColumnIndexOrThrow("cursor"));
        }
        return 0;
    }
    synchronized boolean notificationBaselineReady(String endpoint, String serverId) {
        endpoint = storageEndpoint(endpoint);
        try (Cursor c = getReadableDatabase().query("sync", new String[]{"baseline_ready"}, "endpoint=? AND server_id=?", new String[]{endpoint, serverId}, null, null, null)) {
            return c.moveToFirst() && c.getInt(0) != 0;
        }
    }
    synchronized boolean applyFeed(String endpoint, String serverId, JSONArray items, long nextCursor) throws Exception {
        endpoint = storageEndpoint(endpoint);
        return applyFeed(endpoint, serverId, items, nextCursor, false);
    }
    synchronized boolean applyFeed(String endpoint, String serverId, JSONArray items, long nextCursor, boolean baselineComplete) throws Exception {
        endpoint = storageEndpoint(endpoint);
        SQLiteDatabase db = getWritableDatabase(); boolean changed = false;
        if (baselineComplete && items.length() == 0 && atCompletedCursor(db, "sync", endpoint, serverId, nextCursor)) return false;
        db.beginTransaction();
        try {
            long previous = cursor(endpoint, serverId);
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.getJSONObject(i); long seq = item.getLong("seq");
                if (seq <= previous || seq > nextCursor) throw new IllegalStateException("同步游标顺序错误");
                previous = seq;
                ContentValues event = new ContentValues(); event.put("endpoint", endpoint); event.put("server_id", serverId);
                event.put("seq", seq); event.put("payload", item.toString());
                if (db.insertWithOnConflict("feed", null, event, SQLiteDatabase.CONFLICT_IGNORE) < 0) continue;
                changed = true;
                String kind = item.getString("kind");
                if ("user_message".equals(kind) || "assistant_message".equals(kind)) {
                    JSONArray petActionsArr = item.optJSONArray("pet_actions");
                    String petActions = petActionsArr != null && petActionsArr.length() > 0 ? petActionsArr.toString() : null;
                    JSONObject avatarCueObj = item.optJSONObject("avatar_cue");
                    String avatarCue = avatarCueObj != null && avatarCueObj.length() > 0 ? avatarCueObj.toString() : null;
                    ContentValues row = new ContentValues(); row.put("endpoint", endpoint); row.put("id", item.getString("id"));
                    row.put("role", "user_message".equals(kind) ? "user" : "assistant"); row.put("text", item.getString("text"));
                    row.put("created_at", item.getString("created_at")); row.put("state", item.optString("state", "received"));
                    row.put("source_ref", item.optString("source_ref", ""));
                    if (petActions != null) row.put("pet_actions", petActions);
                    if (avatarCue != null) row.put("avatar_cue", avatarCue);
                    long inserted = db.insertWithOnConflict("messages", null, row, SQLiteDatabase.CONFLICT_IGNORE);
                    if (inserted < 0) {
                        // IDs are immutable identities, not permission to attach another original's receipt.
                        try (Cursor existing = db.query("messages", new String[]{"role", "text", "created_at"},
                                "endpoint=? AND id=?", new String[]{endpoint, item.getString("id")}, null, null, null)) {
                            if (!existing.moveToFirst() || !row.getAsString("role").equals(existing.getString(0))
                                    || !item.getString("text").equals(existing.getString(1))
                                    || !item.getString("created_at").equals(existing.getString(2))) {
                                throw new SourceConflictException();
                            }
                        }
                        ContentValues transport = new ContentValues(); transport.put("source_ref", item.optString("source_ref", ""));
                        if (petActions != null) transport.put("pet_actions", petActions);
                        if (avatarCue != null) transport.put("avatar_cue", avatarCue);
                        db.update("messages", transport, "endpoint=? AND id=?", new String[]{endpoint, item.getString("id")});
                        if ("user_message".equals(kind)) setState(endpoint, item.getString("id"), item.optString("state", "accepted"));
                    }
                } else if ("message_state".equals(kind)) {
                    setState(endpoint, item.getString("in_reply_to"), item.getString("state"));
                }
            }
            if (nextCursor < previous) throw new IllegalStateException("同步游标倒退");
            ContentValues sync = new ContentValues(); sync.put("endpoint", endpoint); sync.put("server_id", serverId); sync.put("cursor", nextCursor);
            sync.put("baseline_ready", baselineComplete || notificationBaselineReady(endpoint, serverId) ? 1 : 0);
            db.insertWithOnConflict("sync", null, sync, SQLiteDatabase.CONFLICT_REPLACE);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return changed;
    }
    synchronized List<JSONObject> events(String endpoint, int limit) {
        endpoint = storageEndpoint(endpoint);
        ArrayList<JSONObject> rows = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query("feed", new String[]{"payload"}, "endpoint=? AND server_id=(SELECT server_id FROM sync WHERE endpoint=?)", new String[]{endpoint, endpoint}, null, null, "seq DESC", String.valueOf(limit))) {
            while (c.moveToNext()) { try { rows.add(new JSONObject(c.getString(0))); } catch (Exception ignored) {} }
        }
        return rows;
    }
    synchronized JSONObject export(String endpoint, String deviceId) throws Exception {
        endpoint = storageEndpoint(endpoint);
        JSONObject result = new JSONObject().put("format", "tina-mobile-export/1").put("exported_at", Instant.now().toString()).put("device_id", deviceId);
        JSONArray messages = new JSONArray();
        for (Entry item : messages(endpoint, Integer.MAX_VALUE)) messages.put(new JSONObject().put("id", item.id).put("role", item.role).put("text", item.text).put("created_at", item.createdAt).put("transport_state", item.state).put("source_ref", item.source));
        JSONArray events = new JSONArray();
        try (Cursor c = getReadableDatabase().query("feed", new String[]{"payload", "server_id"}, "endpoint=?", new String[]{endpoint}, null, null, "rowid ASC")) {
            while (c.moveToNext()) events.put(new JSONObject(c.getString(0)).put("server_id", c.getString(1)));
        }
        JSONArray coo = new JSONArray();
        try (Cursor c = getReadableDatabase().query("coo_events", new String[]{"payload", "server_id"}, "endpoint=?", new String[]{endpoint}, null, null, "rowid ASC")) {
            while (c.moveToNext()) coo.put(new JSONObject().put("server_id", c.getString(1)).put("event", new JSONObject(c.getString(0))));
        }
        return result.put("messages", messages).put("events", events).put("coo_events", coo);
    }
    private boolean validState(String s) { return "accepted".equals(s) || "delivered".equals(s) || "discarded".equals(s) || "conflict".equals(s) || "rejected".equals(s) || "delivery_unknown".equals(s) || "interrupted".equals(s) || "media_denied".equals(s); }
    private Entry entry(Cursor c) {
        Entry row = new Entry(); row.id = c.getString(c.getColumnIndexOrThrow("id")); row.endpoint = c.getString(c.getColumnIndexOrThrow("endpoint"));
        row.role = c.getString(c.getColumnIndexOrThrow("role")); row.text = c.getString(c.getColumnIndexOrThrow("text"));
        row.createdAt = c.getString(c.getColumnIndexOrThrow("created_at")); row.state = c.getString(c.getColumnIndexOrThrow("state"));
        row.source = c.getString(c.getColumnIndexOrThrow("source_ref"));
        int actionsIdx = c.getColumnIndex("pet_actions");
        if (actionsIdx >= 0 && !c.isNull(actionsIdx)) row.petActions = c.getString(actionsIdx);
        int cueIdx = c.getColumnIndex("avatar_cue");
        if (cueIdx >= 0 && !c.isNull(cueIdx)) row.avatarCue = c.getString(cueIdx);
        return row;
    }
}
