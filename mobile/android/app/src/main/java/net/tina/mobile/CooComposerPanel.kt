package net.tina.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.MediaStore as AndroidMediaStore
import android.provider.OpenableColumns
import android.util.LruCache
import android.util.Size as UtilSize
import android.view.View
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import java.util.UUID
import java.util.function.Consumer

/**
 * Shared Coo ↔ Phone Sticker Library (`CooStickers`), 100% compatible with `qqfinal` (`StickerStore`):
 * - Content-addressed SHA-256 naming (`sticker-<sha256_16>.<ext>`) + `sticker-index.json` metadata.
 * - Imports Coo's sticker library to the phone (`syncFromCoo`) and merges phone-added stickers into Coo's library (`addAndPushToCoo`).
 * - Stickers travel as `[表情包:文件名]` text tokens, never as vision image attachments (`[图片]`).
 */
object CooStickers {
    private const val MAX = 500
    private val STICKER_TOKEN_REGEX = Regex("""\[表情包:([^\]\r\n]+)\]""")
    private val thumbnails = object : LruCache<String, Bitmap>(8 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = maxOf(1, value.byteCount / 1024)
    }

    private fun directory(context: Context) = File(context.filesDir, "coo-stickers").apply { mkdirs() }
    private fun indexFile(context: Context) = File(directory(context), "sticker-index.json")

    @JvmStatic fun list(context: Context): List<File> =
        directory(context).listFiles { file ->
            file.isFile && (file.name.startsWith("sticker-") || file.name.startsWith("qq_")) && !file.name.endsWith(".json") && !file.name.endsWith(".tmp")
        }?.sortedByDescending { it.lastModified() } ?: emptyList()

    @JvmStatic fun mime(file: File): String = when (file.extension.lowercase(Locale.ROOT)) {
        "png" -> "image/png"; "webp" -> "image/webp"; "gif" -> "image/gif"; else -> "image/jpeg"
    }

    @JvmStatic fun extractStickerNames(text: String?): List<String> {
        if (text.isNullOrEmpty()) return emptyList()
        return STICKER_TOKEN_REGEX.findAll(text).map { it.groupValues[1].trim() }.filter { it.isNotEmpty() }.toList()
    }

    @JvmStatic fun stripStickerTokens(text: String?): String {
        if (text.isNullOrEmpty()) return ""
        return STICKER_TOKEN_REGEX.replace(text, "").trim()
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) sb.append(String.format(Locale.ROOT, "%02x", b))
        return sb.toString()
    }

    @Synchronized
    private fun recordMeta(context: Context, hash: String, file: String, label: String, emotion: String, usage: String) {
        try {
            val idx = indexFile(context)
            val root = if (idx.isFile) org.json.JSONObject(idx.readText(Charsets.UTF_8)) else org.json.JSONObject()
            val item = root.optJSONObject(hash) ?: org.json.JSONObject()
            item.put("hash", hash)
            item.put("file", file)
            item.put("label", label.ifBlank { "表情包" })
            item.put("emotion", emotion.ifBlank { "常用" })
            item.put("usage", usage.ifBlank { "日常互动" })
            item.put("lastSeen", System.currentTimeMillis())
            root.put(hash, item)
            idx.writeText(root.toString(), Charsets.UTF_8)
        } catch (_: Exception) { }
    }

    /** Copies a picked picture into the shared sticker folder using `qqfinal` SHA-256 naming. Call off the main thread. */
    @JvmStatic fun add(context: Context, uri: Uri, label: String = "表情包", emotion: String = "常用"): File {
        val resolver = context.contentResolver
        val type = resolver.getType(uri) ?: throw IllegalArgumentException("STICKER_TYPE")
        resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0) && cursor.getLong(0) > MediaStore.LIMIT) throw IllegalArgumentException("STICKER_SIZE")
        }
        val bytes = resolver.openInputStream(uri).use { input ->
            requireNotNull(input)
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192); var total = 0L
            while (true) {
                val n = input.read(buffer); if (n < 0) break
                total += n; if (total > MediaStore.LIMIT) throw IllegalArgumentException("STICKER_SIZE")
                out.write(buffer, 0, n)
            }
            out.toByteArray()
        }
        return addBytes(context, bytes, type, label, emotion)
    }

    @Synchronized
    private fun addBytes(
        context: Context, bytes: ByteArray, type: String, label: String, emotion: String, updateExisting: Boolean = true,
    ): File {
        val ext = when (type) {
            "image/png" -> "png"; "image/webp" -> "webp"; "image/gif" -> "gif"; "image/jpeg" -> "jpg"
            else -> throw IllegalArgumentException("STICKER_TYPE")
        }
        require(bytes.isNotEmpty() && bytes.size <= MediaStore.LIMIT) { "STICKER_SIZE" }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        require(bounds.outWidth > 0 && bounds.outHeight > 0) { "STICKER_UNDECODABLE" }
        val hash = sha256Hex(bytes)
        val fileName = "sticker-${hash.substring(0, 16)}.$ext"
        val target = File(directory(context), fileName)
        if (target.isFile && !updateExisting) return target
        if (!target.isFile) {
            require(list(context).size < MAX) { "STICKER_FULL" }
            val tmp = File.createTempFile("sticker-", ".tmp", directory(context))
            try {
                FileOutputStream(tmp).use { out -> out.write(bytes); out.fd.sync() }
                check(tmp.renameTo(target)) { "STICKER_SAVE_FAILED" }
            } finally {
                if (tmp.exists()) tmp.delete()
            }
        } else {
            target.setLastModified(System.currentTimeMillis())
        }
        recordMeta(context, hash, fileName, label, emotion, "日常互动")
        return target
    }

    /** Adds a sticker locally AND uploads it to Coo's shared sticker library (`POST /v1/stickers`). */
    @JvmStatic fun addAndPushToCoo(
        context: Context,
        uri: Uri,
        label: String = "表情包",
        emotion: String = "常用",
    ): File {
        val settings = Settings(context)
        val file = add(context, uri, label, emotion)
        val conn = settings.managementConnection()
        if (conn != null && conn.endpoint.isNotEmpty()) {
            try {
                val bytes = file.readBytes()
                val hash = sha256Hex(bytes)
                val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                val payload = org.json.JSONObject()
                    .put("file", file.name)
                    .put("hash", hash)
                    .put("mime", mime(file))
                    .put("label", label)
                    .put("emotion", emotion)
                    .put("usage", "日常互动")
                    .put("tag", label)
                    .put("data", b64)
                val req = CooHttp.open(conn, "/v1/stickers")
                try {
                    req.requestMethod = "POST"
                    req.connectTimeout = 6000
                    req.readTimeout = 15000
                    req.setRequestProperty("Authorization", "Bearer " + conn.token())
                    req.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    req.doOutput = true
                    req.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
                    val code = req.responseCode
                    if (code !in 200..299) {
                        // Fallback for un-restarted server: register sticker metadata via silent /v1/facts
                        val fact = org.json.JSONObject()
                            .put("id", "sticker-reg-${hash.substring(0, 16)}")
                            .put("device_id", settings.deviceId())
                            .put("created_at", java.time.Instant.now().toString())
                            .put("source_ref", "coo-sticker:${file.name}")
                            .put("text", "[表情包入库:${file.name}] 标签:$label 情感:$emotion sha256:$hash")
                        val freq = CooHttp.open(conn, "/v1/facts")
                        try {
                            freq.requestMethod = "POST"
                            freq.connectTimeout = 5000
                            freq.readTimeout = 8000
                            freq.setRequestProperty("Authorization", "Bearer " + conn.token())
                            freq.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                            freq.doOutput = true
                            freq.outputStream.use { it.write(fact.toString().toByteArray(Charsets.UTF_8)) }
                            freq.responseCode
                        } finally {
                            freq.disconnect()
                        }
                    }
                } finally {
                    req.disconnect()
                }
            } catch (_: Exception) { }
        }
        return file
    }

    /** Keep human saves on this device so Cortico can decide independently what to collect. */
    @JvmStatic fun saveWorldChatSticker(context: Context, bytes: ByteArray, mime: String): File =
        addBytes(context, bytes, mime, "世界聊天表情", "常用", updateExisting = false)

    /** Pulls Coo's shared `qqfinal` sticker library (`GET /v1/stickers`) and caches missing sticker files onto the phone. */
    @JvmStatic fun syncFromCoo(context: Context, onUpdated: Runnable? = null) {
        val settings = Settings(context)
        val conn = settings.managementConnection() ?: return
        if (conn.endpoint.isEmpty()) return
        Thread({
            var changed = false
            try {
                val req = CooHttp.open(conn, "/v1/stickers")
                try {
                    req.connectTimeout = 5000
                    req.readTimeout = 10000
                    req.setRequestProperty("Authorization", "Bearer " + conn.token())
                    if (req.responseCode in 200..299) {
                        val text = req.inputStream.bufferedReader(Charsets.UTF_8).readText()
                        val json = org.json.JSONObject(text)
                        val arr = json.optJSONArray("stickers")
                        if (arr != null) {
                            for (i in 0 until minOf(arr.length(), 80)) {
                                val item = arr.optJSONObject(i) ?: continue
                                val fileName = item.optString("file", "").replace("/", "").replace("\\", "").trim()
                                if (fileName.isEmpty()) continue
                                val localFile = File(directory(context), fileName)
                                if (!localFile.isFile) {
                                    if (downloadStickerFromCoo(context, conn, fileName) != null) {
                                        changed = true
                                    }
                                }
                                recordMeta(
                                    context,
                                    item.optString("hash", fileName),
                                    fileName,
                                    item.optString("label", "表情包"),
                                    item.optString("emotion", "常用"),
                                    item.optString("usage", "日常互动"),
                                )
                            }
                        }
                    }
                } finally {
                    req.disconnect()
                }
            } catch (_: Exception) { }
            if (changed && onUpdated != null) {
                onUpdated.run()
            }
        }, "coodock-sticker-sync").start()
    }

    private fun downloadStickerFromCoo(context: Context, conn: Settings.Connection, fileName: String): File? {
        val safe = fileName.replace("/", "").replace("\\", "").trim()
        if (safe.isEmpty()) return null
        return try {
            val req = CooHttp.open(conn, "/v1/stickers/file?name=" + java.net.URLEncoder.encode(safe, "UTF-8"))
            try {
                req.connectTimeout = 5000
                req.readTimeout = 12000
                req.setRequestProperty("Authorization", "Bearer " + conn.token())
                if (req.responseCode !in 200..299) return null
                val body = org.json.JSONObject(req.inputStream.bufferedReader(Charsets.UTF_8).readText())
                val bytes = android.util.Base64.decode(body.optString("data", ""), android.util.Base64.DEFAULT)
                if (bytes.isEmpty() || bytes.size > MediaStore.LIMIT) return null
                val target = File(directory(context), safe)
                val tmp = File(directory(context), "$safe.tmp")
                FileOutputStream(tmp).use { out -> out.write(bytes); out.fd.sync() }
                if (tmp.renameTo(target)) target else { tmp.delete(); null }
            } finally {
                req.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    /** Resolves a sticker bitmap by its `[表情包:fileName]` name (loading from local cache or downloading from Coo). */
    @JvmStatic fun resolveByName(context: Context, fileName: String): Bitmap? {
        val safe = fileName.replace("/", "").replace("\\", "").trim()
        if (safe.isEmpty()) return null
        val local = File(directory(context), safe)
        if (local.isFile) return thumbnail(local.absolutePath)
        val conn = try { Settings(context).managementConnection() } catch (_: Exception) { null }
        if (conn != null && conn.endpoint.isNotEmpty()) {
            val downloaded = downloadStickerFromCoo(context, conn, safe)
            if (downloaded != null) return thumbnail(downloaded.absolutePath)
        }
        return null
    }

    @JvmStatic fun remove(context: Context, path: String) {
        val file = File(path)
        if (file.parentFile?.canonicalPath == directory(context).canonicalPath) { file.delete(); thumbnails.remove(path) }
    }

    @JvmStatic fun thumbnail(path: String): Bitmap? {
        thumbnails.get(path)?.let { return it }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        if (bounds.outWidth <= 0) return null
        val options = BitmapFactory.Options().apply { inSampleSize = 1 }
        while (bounds.outWidth / options.inSampleSize > 260 || bounds.outHeight / options.inSampleSize > 260) options.inSampleSize *= 2
        return BitmapFactory.decodeFile(path, options)?.also { thumbnails.put(path, it) }
    }
}

private data class RecentPhotoItem(val id: Long, val uri: Uri, val name: String)

private object RecentPhotosLoader {
    private val cache = object : LruCache<String, Bitmap>(4 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = maxOf(1, value.byteCount / 1024)
    }

    fun hasPermission(context: Context): Boolean {
        val perm = if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_IMAGES else Manifest.permission.READ_EXTERNAL_STORAGE
        return context.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED
    }

    fun queryRecent(context: Context, limit: Int = 12): List<RecentPhotoItem> {
        if (!hasPermission(context)) return emptyList()
        val out = ArrayList<RecentPhotoItem>()
        val projection = arrayOf(
            AndroidMediaStore.Images.Media._ID,
            AndroidMediaStore.Images.Media.DISPLAY_NAME,
            AndroidMediaStore.Images.Media.DATE_ADDED,
        )
        try {
            context.contentResolver.query(
                AndroidMediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                projection,
                null,
                null,
                "${AndroidMediaStore.Images.Media.DATE_ADDED} DESC",
            )?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(AndroidMediaStore.Images.Media._ID)
                val nameCol = cursor.getColumnIndexOrThrow(AndroidMediaStore.Images.Media.DISPLAY_NAME)
                while (cursor.moveToNext() && out.size < limit) {
                    val id = cursor.getLong(idCol)
                    val name = if (cursor.isNull(nameCol)) "photo-$id.jpg" else cursor.getString(nameCol)
                    val uri = ContentUris.withAppendedId(AndroidMediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
                    out.add(RecentPhotoItem(id, uri, name))
                }
            }
        } catch (_: Exception) { }
        return out
    }

    fun loadThumbnail(context: Context, item: RecentPhotoItem): Bitmap? {
        val key = item.uri.toString()
        cache.get(key)?.let { return it }
        return try {
            val bmp = if (Build.VERSION.SDK_INT >= 29) {
                context.contentResolver.loadThumbnail(item.uri, UtilSize(260, 260), null)
            } else {
                val opts = BitmapFactory.Options().apply { inSampleSize = 4 }
                context.contentResolver.openInputStream(item.uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
            }
            bmp?.also { cache.put(key, it) }
        } catch (_: Exception) {
            null
        }
    }
}

private val emojis = listOf(
    "😀", "😄", "😁", "😆", "🥹", "😂", "🤣", "😊", "🙂", "😉", "😍", "🥰", "😘", "😚", "😋", "😛",
    "😜", "🤪", "🤗", "🤭", "🤔", "🫡", "🤫", "😶", "😏", "😌", "😴", "🥱", "😪", "🤤", "😮", "😯",
    "😳", "🥺", "😢", "😭", "😤", "😠", "😡", "🤯", "😱", "😨", "😰", "😇", "🤠", "🥳", "😎", "🤓",
    "🙃", "🫠", "😵‍💫", "🤧", "🤒", "😷", "👍", "👎", "👏", "🙌", "🙏", "🤝", "✌️", "🤞", "🫶", "💪",
    "👋", "👌", "🤌", "☝️", "❤️", "🧡", "💛", "💚", "💙", "💜", "🤍", "💔", "💕", "💖", "✨", "🌟",
    "🔥", "🎉", "🎂", "🌸", "🌈", "☀️", "🌙", "⭐", "☕", "🍵", "🍰", "🍓", "🐱", "🐶", "🐰", "🐥",
)

private val kaomoji = listOf(
    "(｡･ω･｡)", "(=^･ω･^=)", "ฅ^•ﻌ•^ฅ", "(๑•̀ㅂ•́)و✧", "(*´∀`)~♥", "(｡>﹏<｡)", "(っ´ω`)ﾉ", "ヾ(≧▽≦*)o",
    "(｀・ω・´)", "(＞﹏＜)", "(╥﹏╥)", "( ´▽` )ﾉ", "(ฅ´ω`ฅ)", "(=ↀωↀ=)", "(^・ω・^ )", "≧◉◡◉≦",
    "o(〃＾▽＾〃)o", "(｡•ᴗ-)_", "(；′⌒`)", "(～﹃～)~zZ", "Σ(っ °Д °;)っ", "(✿◡‿◡)", "٩(ˊᗜˋ*)و", "(づ｡◕‿‿◕｡)づ",
)

private val quickCards = listOf(
    Triple("♡", "摸摸头", "(｡･ω･｡)ﾉ♡ 摸摸缇娜的头～"),
    Triple("◌", "抱抱", "(づ｡◕‿‿◕｡)づ 给你一个大大的抱抱！"),
    Triple("✦", "贴贴", "ฅ^•ﻌ•^ฅ 贴贴～今天也最喜欢你了"),
    Triple("☀", "早安", "早安呀 ヾ(≧▽≦*)o 新的一天也一起加油！"),
    Triple("☾", "晚安", "晚安～ (～﹃～)~zZ 做个好梦"),
    Triple("◈", "喝水提醒", "该喝水啦 (｀・ω・´) 记得照顾好自己"),
    Triple("▲", "加油", "加油加油！(๑•̀ㅂ•́)و✧ 你一定可以的"),
    Triple("♥", "比心", "比心 (✿◡‿◡) 谢谢你一直都在"),
)

/**
 * DeepSeek Mobile-Style Composer Action Row & Drawer (`CooComposerPanel`):
 * 1. Inside the rounded input box (bottom row):
 *    - Left pills (replacing DeepSeek's "深度思考" / "智能搜索"):
 *      `[ ☺ 表情 ]` and `[ ♡ 表情包 ]`
 *    - Right circular buttons:
 *      `(＋)` / `(×)` toggle button + `(↑ 发送 / ((•) 语音)` button!
 * 2. Below the rounded input box when `(＋)` is open (exact match to DeepSeek screenshot):
 *    - Top strip: Horizontal scrollable preview of Recent Photos from the phone with top-right selection circle `○`
 *    - Bottom row: 3 big rounded-rectangle flat cards side-by-side: `[ 拍照 ]` `[ 相册 ]` `[ 文件 ]`
 */
class CooComposerPanel private constructor(
    private val activity: Activity,
    private val onInsert: Consumer<String>,
    private val onBackspace: Runnable,
    private val onSubmitDraft: Runnable,
    private val onSendText: Consumer<String>,
    private val onTool: Consumer<String>,
    private val onSticker: Consumer<String>,
    private val onAddSticker: Runnable,
    private val onRemoveSticker: Consumer<String>,
    private val onSendRecentPhoto: Consumer<Uri>,
    private val onRequestPhotoPermission: Runnable,
    private val onToggleMode: Consumer<String>,
) {
    private var panelMode by mutableStateOf(NONE)
    private var stickers by mutableStateOf(CooStickers.list(activity).map { it.absolutePath })
    private var emojiSubTab by mutableIntStateOf(0) // 0 = 经典表情, 1 = 收藏表情包, 2 = 颜文字
    private var hasDraftText by mutableStateOf(false)
    private var recentPhotosRefreshTick by mutableIntStateOf(0)
    private var selectedPhotoUri by mutableStateOf<Uri?>(null)

    /**
     * Bottom row inside the unified rounded composer box:
     * `[ ☺ 表情 ]  [ ♡ 表情包 ]          (＋ / ×)  (↑ / ((•))`
     */
    val actionRowView: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                DeepSeekActionRow()
            }
        }
    }

    /**
     * Expandable drawer directly below the rounded composer box:
     * - MORE mode: Recent Photos horizontal strip + 3 big flat cards (`拍照` / `相册` / `文件`)
     * - EMOJI / STICKER mode: QQ-style Emoji, Sticker & Kaomoji drawer
     */
    val view: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                AnimatedVisibility(
                    visible = panelMode != NONE,
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    AnimatedContent(
                        targetState = panelMode,
                        transitionSpec = { fadeIn() togetherWith fadeOut() },
                        label = "deepseek-drawer",
                    ) { current ->
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(if (current == MORE) 226.dp else 276.dp)
                                .padding(top = 8.dp),
                        ) {
                            if (current == MORE) {
                                DeepSeekMoreDrawer()
                            } else if (current == EMOJI) {
                                EmojiDrawer()
                            }
                        }
                    }
                }
            }
        }
    }

    fun mode(): String = panelMode
    fun setMode(value: String) {
        panelMode = value
        if (value == MORE) recentPhotosRefreshTick++
    }
    fun setHasDraft(value: Boolean) { hasDraftText = value }
    fun reloadStickers() { stickers = CooStickers.list(activity).map { it.absolutePath } }
    fun refreshRecentPhotos() { recentPhotosRefreshTick++ }
    fun showStickers() {
        emojiSubTab = 1
        panelMode = EMOJI
    }

    @Composable
    private fun DeepSeekActionRow() {
        val scheme = MaterialTheme.colorScheme
        val emojiActive = panelMode == EMOJI && emojiSubTab != 1
        val stickerActive = panelMode == EMOJI && emojiSubTab == 1
        val moreActive = panelMode == MORE
        val canSend = hasDraftText || selectedPhotoUri != null

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 6.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Left Pill 1: [ ☺ 表情 ] (replaces DeepSeek's "深度思考" pill)
            DeepSeekCapsulePill(
                iconKind = "emoji",
                label = "表情",
                active = emojiActive,
                onClick = {
                    if (emojiActive) {
                        onToggleMode.accept(NONE)
                    } else {
                        emojiSubTab = 0
                        onToggleMode.accept(EMOJI)
                    }
                },
            )

            Spacer(Modifier.width(8.dp))

            // Left Pill 2: [ ♡ 表情包 ] (replaces DeepSeek's "智能搜索" pill)
            DeepSeekCapsulePill(
                iconKind = "heart",
                label = "表情包",
                active = stickerActive,
                onClick = {
                    if (stickerActive) {
                        onToggleMode.accept(NONE)
                    } else {
                        emojiSubTab = 1
                        onToggleMode.accept(EMOJI)
                    }
                },
            )

            Spacer(Modifier.weight(1f))

            // Right Circle 1: (+) when closed, (×) when drawer is open (exact match to DeepSeek screenshot)
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .border(1.6.dp, scheme.onSurface.copy(alpha = 0.78f), CircleShape)
                    .clickable {
                        if (panelMode != NONE) {
                            onToggleMode.accept(NONE)
                        } else {
                            onToggleMode.accept(MORE)
                        }
                    }
                    .semantics { contentDescription = if (panelMode != NONE) "关闭面板" else "展开拍照、相册与文件" },
                contentAlignment = Alignment.Center,
            ) {
                FlatVectorIcon(
                    kind = if (panelMode != NONE || moreActive) "close" else "plus",
                    color = scheme.onSurface,
                    sizeDp = 16,
                )
            }

            Spacer(Modifier.width(12.dp))

            // Right Circle 2: Solid Send (↑) when draft/photo is ready, or DeepSeek Voice Wave ((•) circle
            if (canSend) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(scheme.primary)
                        .clickable {
                            val picked = selectedPhotoUri
                            if (picked != null) {
                                selectedPhotoUri = null
                                onSendRecentPhoto.accept(picked)
                            } else {
                                onSubmitDraft.run()
                            }
                        }
                        .semantics { contentDescription = "发送" },
                    contentAlignment = Alignment.Center,
                ) {
                    FlatVectorIcon(kind = "arrow_up", color = scheme.onPrimary, sizeDp = 17)
                }
            } else {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .border(1.6.dp, scheme.onSurface.copy(alpha = 0.78f), CircleShape)
                        .clickable { onSubmitDraft.run() }
                        .semantics { contentDescription = "发送或长按输入框说话" },
                    contentAlignment = Alignment.Center,
                ) {
                    FlatVectorIcon(kind = "voice_wave", color = scheme.onSurface, sizeDp = 16)
                }
            }
        }
    }

    @Composable
    private fun DeepSeekCapsulePill(
        iconKind: String,
        label: String,
        active: Boolean,
        onClick: () -> Unit,
    ) {
        val scheme = MaterialTheme.colorScheme
        val bg = if (active) scheme.primary.copy(alpha = 0.16f) else Color.Transparent
        val borderCol = if (active) scheme.primary.copy(alpha = 0.65f) else scheme.outlineVariant.copy(alpha = 0.55f)
        val fg = if (active) scheme.primary else scheme.onSurface.copy(alpha = 0.85f)

        Row(
            modifier = Modifier
                .height(34.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(bg)
                .border(1.dp, borderCol, RoundedCornerShape(999.dp))
                .clickable(onClick = onClick)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            FlatVectorIcon(kind = iconKind, color = fg, sizeDp = 15)
            Spacer(Modifier.width(6.dp))
            Text(
                text = label,
                fontSize = 13.sp,
                fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                color = fg,
            )
        }
    }

    /**
     * Exact clone of DeepSeek's "+" drawer (`phone-deepseek-1.png`):
     * - Row 1: Horizontal strip of recent photos from the phone (`88.dp` rounded-square thumbnails with top-right `○` selection ring)
     * - Row 2: Three big rounded-rectangle flat cards side-by-side: `[ 拍照 ]`  `[ 相册 ]`  `[ 文件 ]`
     */
    @Composable
    private fun DeepSeekMoreDrawer() {
        val scheme = MaterialTheme.colorScheme
        val hasPerm = remember(recentPhotosRefreshTick) { RecentPhotosLoader.hasPermission(activity) }
        val recentPhotos by produceState<List<RecentPhotoItem>>(emptyList(), recentPhotosRefreshTick, hasPerm) {
            value = if (hasPerm) withContext(Dispatchers.IO) { RecentPhotosLoader.queryRecent(activity, 12) } else emptyList()
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // 1. Recent Photos Preview Strip (`最近的几张图片的预览`)
            LazyRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(94.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!hasPerm) {
                    item(key = "grant_perm") {
                        Surface(
                            onClick = { onRequestPhotoPermission.run() },
                            shape = RoundedCornerShape(20.dp),
                            color = scheme.surfaceContainerHigh,
                            modifier = Modifier
                                .height(92.dp)
                                .width(180.dp)
                                .border(1.dp, scheme.outlineVariant.copy(alpha = 0.45f), RoundedCornerShape(20.dp)),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                FlatVectorIcon(kind = "image", color = scheme.primary, sizeDp = 22)
                                Spacer(Modifier.height(6.dp))
                                Text("点击显示近期图片预览", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = scheme.onSurface)
                            }
                        }
                    }
                } else if (recentPhotos.isEmpty()) {
                    item(key = "no_recent") {
                        Surface(
                            onClick = { onTool.accept("image") },
                            shape = RoundedCornerShape(20.dp),
                            color = scheme.surfaceContainerHigh,
                            modifier = Modifier
                                .height(92.dp)
                                .width(160.dp),
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Text("从相册选择图片", fontSize = 12.sp, color = scheme.onSurfaceVariant)
                            }
                        }
                    }
                } else {
                    items(recentPhotos, key = { it.id }) { item ->
                        val thumb by produceState<ImageBitmap?>(null, item.uri) {
                            value = withContext(Dispatchers.IO) { RecentPhotosLoader.loadThumbnail(activity, item)?.asImageBitmap() }
                        }
                        val isSelected = selectedPhotoUri == item.uri
                        Box(
                            modifier = Modifier
                                .size(92.dp)
                                .clip(RoundedCornerShape(20.dp))
                                .background(scheme.surfaceContainerHigh)
                                .border(
                                    width = if (isSelected) 2.dp else 1.dp,
                                    color = if (isSelected) scheme.primary else scheme.outlineVariant.copy(alpha = 0.35f),
                                    shape = RoundedCornerShape(20.dp),
                                )
                                .clickable {
                                    // Tap thumbnail directly sends or selects it; tapping top-right circle toggles selection
                                    onSendRecentPhoto.accept(item.uri)
                                },
                        ) {
                            thumb?.let {
                                Image(
                                    bitmap = it,
                                    contentDescription = item.name,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                            // Top-right selection ring `○` (exact match to DeepSeek screenshot)
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(6.dp)
                                    .size(22.dp)
                                    .clip(CircleShape)
                                    .background(if (isSelected) scheme.primary else Color.Black.copy(alpha = 0.28f))
                                    .border(2.dp, Color.White, CircleShape)
                                    .clickable {
                                        selectedPhotoUri = if (isSelected) null else item.uri
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (isSelected) {
                                    Text("✓", color = scheme.onPrimary, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                }
                            }
                        }
                    }
                }
            }

            // 2. Three Big Flat Action Cards (`拍照` / `相册` / `文件` — exact match to DeepSeek screenshot)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(94.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val actions = listOf(
                    Triple("camera", "camera", "拍照"),
                    Triple("image", "image", "相册"),
                    Triple("file", "paperclip", "文件"),
                )
                actions.forEach { (toolKey, iconKind, label) ->
                    Surface(
                        onClick = { onTool.accept(toolKey) },
                        shape = RoundedCornerShape(22.dp),
                        color = scheme.surfaceContainerHigh,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .semantics(mergeDescendants = true) { contentDescription = label },
                    ) {
                        Column(
                            modifier = Modifier.fillMaxSize(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            FlatVectorIcon(kind = iconKind, color = scheme.onSurface, sizeDp = 24)
                            Spacer(Modifier.height(8.dp))
                            Text(
                                text = label,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                color = scheme.onSurface,
                            )
                        }
                    }
                }
            }
        }
    }

    @Composable
    private fun EmojiDrawer() {
        val scheme = MaterialTheme.colorScheme
        Column(Modifier.fillMaxSize()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val tabs = listOf(
                    Triple(0, "emoji", "经典表情"),
                    Triple(1, "heart", "收藏表情包"),
                    Triple(2, "sparkle", "颜文字 · 互动"),
                )
                tabs.forEach { (index, iconKind, title) ->
                    val active = emojiSubTab == index
                    Surface(
                        onClick = { emojiSubTab = index },
                        shape = RoundedCornerShape(999.dp),
                        color = if (active) scheme.primaryContainer else scheme.surfaceContainerLow,
                        modifier = Modifier.border(
                            1.dp,
                            if (active) scheme.primary.copy(alpha = 0.45f) else scheme.outlineVariant.copy(alpha = 0.35f),
                            RoundedCornerShape(999.dp),
                        ),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            FlatVectorIcon(
                                kind = iconKind,
                                color = if (active) scheme.primary else scheme.onSurfaceVariant,
                                sizeDp = 15,
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = title,
                                fontSize = 12.sp,
                                color = if (active) scheme.onPrimaryContainer else scheme.onSurfaceVariant,
                                fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))

            Box(Modifier.weight(1f).fillMaxWidth()) {
                when (emojiSubTab) {
                    0 -> {
                        LazyVerticalGrid(
                            columns = GridCells.Fixed(7),
                            contentPadding = PaddingValues(start = 6.dp, end = 6.dp, top = 4.dp, bottom = 58.dp),
                        ) {
                            items(emojis) { emoji ->
                                Box(
                                    modifier = Modifier
                                        .height(44.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                        .clickable { onInsert.accept(emoji) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(emoji, fontSize = 25.sp)
                                }
                            }
                        }
                        Row(
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(end = 10.dp, bottom = 8.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .background(scheme.surfaceContainerHigh.copy(alpha = 0.94f))
                                .border(1.dp, scheme.outlineVariant.copy(alpha = 0.5f), RoundedCornerShape(999.dp))
                                .padding(4.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Surface(
                                onClick = { onBackspace.run() },
                                shape = RoundedCornerShape(999.dp),
                                color = scheme.surfaceContainerLowest,
                                modifier = Modifier.semantics { contentDescription = "退格删除" },
                            ) {
                                Box(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    FlatVectorIcon(kind = "backspace", color = scheme.onSurface, sizeDp = 18)
                                }
                            }
                            Surface(
                                onClick = { onSubmitDraft.run() },
                                shape = RoundedCornerShape(999.dp),
                                color = scheme.primary,
                            ) {
                                Text(
                                    text = "发送",
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = scheme.onPrimary,
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 7.dp),
                                )
                            }
                        }
                    }
                    1 -> StickerTab()
                    else -> KaomojiTab()
                }
            }
        }
    }

    @OptIn(ExperimentalFoundationApi::class)
    @Composable
    private fun KaomojiTab() {
        val scheme = MaterialTheme.colorScheme
        LazyVerticalGrid(
            columns = GridCells.Fixed(4),
            contentPadding = PaddingValues(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                Text(
                    text = "快捷互动 · 点一下直接发送",
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = scheme.primary,
                    modifier = Modifier.padding(start = 4.dp, top = 2.dp),
                )
            }
            items(quickCards) { (mark, title, message) ->
                Surface(
                    onClick = { onSendText.accept(message) },
                    shape = RoundedCornerShape(16.dp),
                    color = scheme.secondaryContainer.copy(alpha = 0.55f),
                    modifier = Modifier
                        .border(1.dp, scheme.outlineVariant.copy(alpha = 0.35f), RoundedCornerShape(16.dp))
                        .semantics(mergeDescendants = true) { contentDescription = "发送互动：$title" },
                ) {
                    Column(
                        modifier = Modifier.padding(vertical = 9.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = mark,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            color = scheme.primary,
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = title,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = scheme.onSecondaryContainer,
                        )
                    }
                }
            }
            item(span = { GridItemSpan(maxLineSpan) }) {
                Text(
                    text = "缇娜颜文字 · 点按插入输入框，长按直接发送",
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = scheme.primary,
                    modifier = Modifier.padding(start = 4.dp, top = 8.dp),
                )
            }
            items(kaomoji, span = { GridItemSpan(2) }) { face ->
                Box(
                    modifier = Modifier
                        .height(40.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(scheme.surfaceContainerLow)
                        .border(1.dp, scheme.outlineVariant.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
                        .combinedClickable(onClick = { onInsert.accept(face) }, onLongClick = { onSendText.accept(face) }),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = face,
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 1,
                        textAlign = TextAlign.Center,
                        color = scheme.onSurface,
                    )
                }
            }
        }
    }

    @OptIn(ExperimentalFoundationApi::class)
    @Composable
    private fun StickerTab() {
        val scheme = MaterialTheme.colorScheme
        LazyVerticalGrid(
            columns = GridCells.Fixed(4),
            contentPadding = PaddingValues(6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item {
                Column(
                    modifier = Modifier
                        .aspectRatio(1f)
                        .clip(RoundedCornerShape(18.dp))
                        .background(scheme.surfaceContainerLow)
                        .border(1.5.dp, scheme.primary.copy(alpha = 0.5f), RoundedCornerShape(18.dp))
                        .clickable { onAddSticker.run() }
                        .semantics { contentDescription = "添加表情图片" },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    FlatVectorIcon(kind = "plus", color = scheme.primary, sizeDp = 24)
                    Spacer(Modifier.height(4.dp))
                    Text("添加表情", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = scheme.primary)
                }
            }
            items(stickers, key = { it }) { path ->
                val image by produceState<ImageBitmap?>(null, path) {
                    value = withContext(Dispatchers.IO) { CooStickers.thumbnail(path)?.asImageBitmap() }
                }
                Box(
                    modifier = Modifier
                        .aspectRatio(1f)
                        .clip(RoundedCornerShape(18.dp))
                        .background(scheme.surfaceContainerLow)
                        .border(1.dp, scheme.outlineVariant.copy(alpha = 0.35f), RoundedCornerShape(18.dp))
                        .combinedClickable(onClick = { onSticker.accept(path) }, onLongClick = { onRemoveSticker.accept(path) })
                        .semantics { contentDescription = "发送收藏表情，长按删除" },
                    contentAlignment = Alignment.Center,
                ) {
                    image?.let { Image(it, null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize().padding(6.dp)) }
                }
            }
            if (stickers.isEmpty()) item(span = { GridItemSpan(maxLineSpan) }) {
                Text(
                    text = "点左上角「＋ 添加表情」可从相册导入常用图片 / GIF / WebP 存入本机表情夹。点按直接作为贴纸发出，长按可删除。",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    modifier = Modifier.padding(8.dp),
                )
            }
        }
    }

    companion object {
        const val NONE = "none"
        const val EMOJI = "emoji"
        const val MORE = "more"

        @JvmStatic
        fun create(
            activity: Activity,
            onInsert: Consumer<String>,
            onBackspace: Runnable,
            onSubmitDraft: Runnable,
            onSendText: Consumer<String>,
            onTool: Consumer<String>,
            onSticker: Consumer<String>,
            onAddSticker: Runnable,
            onRemoveSticker: Consumer<String>,
            onSendRecentPhoto: Consumer<Uri>,
            onRequestPhotoPermission: Runnable,
            onToggleMode: Consumer<String>,
        ): CooComposerPanel = CooComposerPanel(
            activity,
            onInsert,
            onBackspace,
            onSubmitDraft,
            onSendText,
            onTool,
            onSticker,
            onAddSticker,
            onRemoveSticker,
            onSendRecentPhoto,
            onRequestPhotoPermission,
            onToggleMode,
        )
    }
}

/**
 * Pure 2026 Minimalist Flat Vector Iconography drawn on Compose Canvas.
 */
@Composable
internal fun FlatVectorIcon(kind: String, color: Color, sizeDp: Int = 22) {
    Canvas(Modifier.size(sizeDp.dp)) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)

        when (kind) {
            "emoji" -> {
                drawCircle(color = color, radius = w * 0.40f, center = Offset(w * 0.50f, h * 0.50f), style = stroke)
                drawCircle(color = color, radius = 1.5.dp.toPx(), center = Offset(w * 0.36f, h * 0.42f))
                drawCircle(color = color, radius = 1.5.dp.toPx(), center = Offset(w * 0.64f, h * 0.42f))
                drawArc(
                    color = color,
                    startAngle = 22f,
                    sweepAngle = 136f,
                    useCenter = false,
                    topLeft = Offset(w * 0.32f, h * 0.36f),
                    size = Size(w * 0.36f, h * 0.32f),
                    style = stroke,
                )
            }
            "plus" -> {
                drawLine(color, Offset(w * 0.50f, h * 0.18f), Offset(w * 0.50f, h * 0.82f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.18f, h * 0.50f), Offset(w * 0.82f, h * 0.50f), stroke.width, StrokeCap.Round)
            }
            "close" -> {
                drawLine(color, Offset(w * 0.25f, h * 0.25f), Offset(w * 0.75f, h * 0.75f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.75f, h * 0.25f), Offset(w * 0.25f, h * 0.75f), stroke.width, StrokeCap.Round)
            }
            "arrow_up" -> {
                drawLine(color, Offset(w * 0.50f, h * 0.80f), Offset(w * 0.50f, h * 0.22f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.26f, h * 0.46f), Offset(w * 0.50f, h * 0.22f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.74f, h * 0.46f), Offset(w * 0.50f, h * 0.22f), stroke.width, StrokeCap.Round)
            }
            "voice_wave" -> {
                // DeepSeek-style dot + two acoustic arcs ((•)
                drawCircle(color = color, radius = 1.8.dp.toPx(), center = Offset(w * 0.30f, h * 0.50f))
                drawArc(
                    color = color,
                    startAngle = -48f,
                    sweepAngle = 96f,
                    useCenter = false,
                    topLeft = Offset(w * 0.18f, h * 0.26f),
                    size = Size(w * 0.42f, h * 0.48f),
                    style = stroke,
                )
                drawArc(
                    color = color,
                    startAngle = -52f,
                    sweepAngle = 104f,
                    useCenter = false,
                    topLeft = Offset(w * 0.16f, h * 0.14f),
                    size = Size(w * 0.66f, h * 0.72f),
                    style = stroke,
                )
            }
            "image" -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.12f, h * 0.16f),
                    size = Size(w * 0.76f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = stroke,
                )
                drawCircle(color = color, radius = w * 0.07f, center = Offset(w * 0.34f, h * 0.36f))
                val path = Path().apply {
                    moveTo(w * 0.16f, h * 0.74f)
                    lineTo(w * 0.42f, h * 0.48f)
                    lineTo(w * 0.60f, h * 0.66f)
                    lineTo(w * 0.72f, h * 0.54f)
                    lineTo(w * 0.85f, h * 0.74f)
                }
                drawPath(path, color = color, style = stroke)
            }
            "camera" -> {
                val body = Path().apply {
                    addRoundRect(
                        androidx.compose.ui.geometry.RoundRect(
                            rect = Rect(w * 0.10f, h * 0.26f, w * 0.90f, h * 0.82f),
                            cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                        ),
                    )
                }
                drawPath(body, color = color, style = stroke)
                drawLine(color, Offset(w * 0.36f, h * 0.18f), Offset(w * 0.64f, h * 0.18f), stroke.width, StrokeCap.Round)
                drawCircle(color = color, radius = w * 0.16f, center = Offset(w * 0.50f, h * 0.54f), style = stroke)
            }
            "paperclip", "file" -> {
                // DeepSeek-style paperclip icon rotated -45 degrees
                rotate(degrees = -42f, pivot = Offset(w * 0.50f, h * 0.50f)) {
                    val clip = Path().apply {
                        moveTo(w * 0.36f, h * 0.62f)
                        lineTo(w * 0.36f, h * 0.28f)
                        arcTo(Rect(w * 0.36f, h * 0.14f, w * 0.68f, h * 0.42f), 180f, 180f, false)
                        lineTo(w * 0.68f, h * 0.70f)
                        arcTo(Rect(w * 0.28f, h * 0.54f, w * 0.68f, h * 0.88f), 0f, 180f, false)
                        lineTo(w * 0.28f, h * 0.34f)
                    }
                    drawPath(clip, color = color, style = stroke)
                }
            }
            "appearance", "sparkle" -> {
                val star = Path().apply {
                    moveTo(w * 0.50f, h * 0.12f)
                    quadraticTo(w * 0.52f, h * 0.48f, w * 0.88f, h * 0.50f)
                    quadraticTo(w * 0.52f, h * 0.52f, w * 0.50f, h * 0.88f)
                    quadraticTo(w * 0.48f, h * 0.52f, w * 0.12f, h * 0.50f)
                    quadraticTo(w * 0.48f, h * 0.48f, w * 0.50f, h * 0.12f)
                    close()
                }
                drawPath(star, color = color, style = stroke)
            }
            "heart" -> {
                val heart = Path().apply {
                    moveTo(w * 0.50f, h * 0.82f)
                    cubicTo(w * 0.12f, h * 0.58f, w * 0.14f, h * 0.22f, w * 0.50f, h * 0.36f)
                    cubicTo(w * 0.86f, h * 0.22f, w * 0.88f, h * 0.58f, w * 0.50f, h * 0.82f)
                }
                drawPath(heart, color = color, style = stroke)
            }
            "backspace" -> {
                val tag = Path().apply {
                    moveTo(w * 0.34f, h * 0.24f)
                    lineTo(w * 0.86f, h * 0.24f)
                    lineTo(w * 0.86f, h * 0.76f)
                    lineTo(w * 0.34f, h * 0.76f)
                    lineTo(w * 0.14f, h * 0.50f)
                    close()
                }
                drawPath(tag, color = color, style = stroke)
                drawLine(color, Offset(w * 0.46f, h * 0.38f), Offset(w * 0.68f, h * 0.62f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.68f, h * 0.38f), Offset(w * 0.46f, h * 0.62f), stroke.width, StrokeCap.Round)
            }
        }
    }
}
