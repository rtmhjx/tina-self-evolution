package net.tina.mobile

import android.app.Activity
import android.graphics.Bitmap
import android.view.View
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale
import java.util.function.Consumer

data class CooChatRow(
    val id: String, val title: String, val text: String, val user: Boolean, val media: Boolean,
    val image: Bitmap?, val mediaType: String?, val mediaError: Boolean,
    /** Set for "[附件] name" messages, which render as a file card instead of an inline preview. */
    val fileName: String?,
    /** "[表情]" messages render as a bare sticker without a bubble. */
    val sticker: Boolean,
)

/** A lazy, stateful transcript. The existing native composer remains in place for IME continuity. */
class CooConversation private constructor(
    private val activity: Activity,
    private val onOlder: Runnable,
    private val onSource: Consumer<String>,
    private val onSpeak: Consumer<String>,
    private val onCopy: Consumer<String>,
    private val onMedia: Consumer<String>,
    private val onLoad: Consumer<String>,
    private val onRetry: Consumer<String>,
) {
    private var rows by mutableStateOf<List<CooChatRow>>(emptyList())
    private var hasOlder by mutableStateOf(false)
    private var forcedScroll by mutableIntStateOf(0)
    private var style by mutableStateOf(CooAppearance.chatStyle(activity))
    val view: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                val state = rememberLazyListState()
                val lastId = rows.lastOrNull()?.id
                var handledForcedScroll by remember { mutableIntStateOf(0) }
                LaunchedEffect(lastId, rows.size, forcedScroll) {
                    val info = state.layoutInfo
                    val nearBottom = info.totalItemsCount == 0 ||
                        (info.visibleItemsInfo.lastOrNull()?.index ?: 0) >= info.totalItemsCount - 2
                    val mustScroll = forcedScroll != handledForcedScroll
                    handledForcedScroll = forcedScroll
                    if (rows.isNotEmpty() && (mustScroll || nearBottom)) {
                        state.scrollToItem(rows.size - 1 + if (hasOlder) 1 else 0)
                    }
                }
                Box(Modifier.fillMaxSize()) {
                    CooChatBackdrop(style, Modifier.matchParentSize())
                    LazyColumn(
                        state = state, modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 10.dp, bottom = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        if (hasOlder) item(key = "coo-older") {
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                Surface(shape = RoundedCornerShape(50), color = MaterialTheme.colorScheme.surfaceContainerHigh.copy(alpha = .85f)) {
                                    TextButton(onClick = { onOlder.run() }) { Text("加载更早的对话") }
                                }
                            }
                        }
                        if (rows.isEmpty()) item(key = "coo-empty") {
                            Surface(shape = RoundedCornerShape(24.dp), color = MaterialTheme.colorScheme.surfaceContainer.copy(alpha = .94f),
                                modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                                Column(Modifier.padding(22.dp)) {
                                    Text("把这一端的对话留住", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                                    Spacer(Modifier.height(8.dp))
                                    Text("先在「连接与同步」里连接你的 Coo。消息会先保存在手机，恢复连接后继续发送。",
                                        color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                                }
                            }
                        }
                        items(rows, key = { it.id }) { item ->
                            ChatMessage(item, style, onSource, onSpeak, onCopy, onMedia, onLoad, onRetry)
                        }
                    }
                }
            }
        }
    }

    fun update(value: List<CooChatRow>, older: Boolean, forceBottom: Boolean) {
        rows = value
        hasOlder = older
        if (forceBottom) forcedScroll++
    }

    /** Re-reads bubble and wallpaper choices after the appearance page changes them. */
    fun reloadStyle() { style = CooAppearance.chatStyle(activity) }

    companion object {
        @JvmStatic fun create(activity: Activity, onOlder: Runnable, onSource: Consumer<String>,
                              onSpeak: Consumer<String>, onCopy: Consumer<String>, onMedia: Consumer<String>,
                              onLoad: Consumer<String>, onRetry: Consumer<String>): CooConversation =
            CooConversation(activity, onOlder, onSource, onSpeak, onCopy, onMedia, onLoad, onRetry)
    }
}

/** Wallpaper (preset gradient or the user's picture) under a scrim of the theme background. */
@Composable
internal fun CooChatBackdrop(style: CooChatStyle, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val dark = colors.background.luminance() < .4f
    Box(modifier.background(colors.background)) {
        val preset = CooAppearance.backdrops.firstOrNull { it.key == style.backdrop }
        when {
            style.backdrop == CooAppearance.BACKDROP_IMAGE && style.image != null -> Image(
                bitmap = style.image.asImageBitmap(), contentDescription = null,
                contentScale = ContentScale.Crop, modifier = Modifier.matchParentSize())
            preset != null && preset.light.isNotEmpty() -> Box(Modifier.matchParentSize().background(
                Brush.linearGradient((if (dark) preset.dark else preset.light).map { Color(it) })))
            else -> return@Box
        }
        Box(Modifier.matchParentSize().background(colors.background.copy(alpha = style.scrim)))
    }
}

/** QQ-like bubble outline with a small hook toward the speaker. */
private class TailBubbleShape(private val user: Boolean, private val radius: Dp, private val tail: Dp) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val r = with(density) { radius.toPx() }; val t = with(density) { tail.toPx() }
        val w = size.width; val h = size.height
        fun x(value: Float) = if (user) value else w - value
        val small = CornerRadius(r * .22f); val round = CornerRadius(r)
        val body = Path().apply {
            addRoundRect(if (user) RoundRect(0f, 0f, w - t, h, round, round, small, round)
                else RoundRect(t, 0f, w, h, round, round, round, small))
        }
        val hook = Path().apply {
            moveTo(x(w - t - 1f), h - minOf(t * 2.6f, h * .6f))
            quadraticTo(x(w - t), h - t * .35f, x(w), h)
            quadraticTo(x(w - t * .9f), h + .5f, x(w - t * 2.2f), h)
            close()
        }
        return Outline.Generic(Path().apply { op(body, hook, PathOperation.Union) })
    }
}

private fun contrast(a: Color, b: Color): Float {
    val l1 = a.luminance(); val l2 = b.luminance()
    return (maxOf(l1, l2) + .05f) / (minOf(l1, l2) + .05f)
}

/** Fill, ink and shape for one bubble; shared with the appearance preview. */
@Composable
internal fun CooBubble(user: Boolean, style: CooChatStyle, modifier: Modifier = Modifier, content: @Composable (Color) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val dark = colors.background.luminance() < .4f
    val base = if (user) colors.secondaryContainer else if (dark) colors.surfaceContainerHigh else colors.surfaceContainerLowest
    val glass = style.bubble == CooAppearance.BUBBLE_GLASS
    val alpha = if (glass) style.bubbleAlpha * .72f else style.bubbleAlpha
    val effective = base.copy(alpha = alpha).compositeOver(colors.background)
    val preferred = if (user) colors.onSecondaryContainer else colors.onSurface
    val ink = if (contrast(preferred, effective) >= 4.5f) preferred else colors.onSurface
    val tail = style.bubble == CooAppearance.BUBBLE_TAIL
    val tailWidth = 7.dp
    val shape: Shape = when (style.bubble) {
        CooAppearance.BUBBLE_TAIL -> remember(user) { TailBubbleShape(user, 20.dp, tailWidth) }
        CooAppearance.BUBBLE_GLASS -> RoundedCornerShape(22.dp)
        else -> RoundedCornerShape(20.dp)
    }
    val fill = if (glass) Modifier.background(Brush.verticalGradient(listOf(
            lerpAlpha(base, alpha * 1.12f), lerpAlpha(base, alpha * .78f))), shape)
            .border(1.dp, Brush.verticalGradient(listOf(Color.White.copy(alpha = if (dark) .22f else .75f),
                Color.White.copy(alpha = if (dark) .05f else .25f))), shape)
        else Modifier.background(base.copy(alpha = alpha), shape)
    Box(modifier.clip(shape).then(fill)
        .padding(start = if (tail && !user) tailWidth else 0.dp, end = if (tail && user) tailWidth else 0.dp)) {
        content(ink)
    }
}

private fun lerpAlpha(color: Color, alpha: Float) = color.copy(alpha = alpha.coerceIn(0f, 1f))

@Composable
internal fun Avatar(user: Boolean, style: CooChatStyle? = null, sizeDp: Int = 36) {
    val colors = MaterialTheme.colorScheme
    val custom = if (user) style?.userAvatar else style?.botAvatar
    if (custom != null) {
        Image(
            bitmap = custom.asImageBitmap(),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(sizeDp.dp).clip(CircleShape),
        )
    } else if (user) {
        Box(Modifier.size(sizeDp.dp).clip(CircleShape).background(colors.primary), contentAlignment = Alignment.Center) {
            Text("我", color = colors.onPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        }
    } else {
        Image(
            painterResource(R.drawable.ic_milkcoo),
            contentDescription = null,
            modifier = Modifier.size(sizeDp.dp).clip(CircleShape).background(CooAppearance.logoYellow),
        )
    }
}

private val labels = listOf("[图片]", "[语音]", LocalStore.STICKER_LABEL)

/** Drops the placeholder label line ("[图片]", "[附件] a.pdf", …) and `[表情包:xxx]` tokens when rendered separately. */
private fun caption(item: CooChatRow): String {
    val raw = if (!item.media) item.text else {
        val first = item.text.substringBefore('\n')
        if (first in labels || first.startsWith(LocalStore.FILE_LABEL)) item.text.substringAfter('\n', "") else item.text
    }
    return CooStickers.stripStickerTokens(raw)
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatMessage(
    item: CooChatRow, style: CooChatStyle, onSource: Consumer<String>, onSpeak: Consumer<String>, onCopy: Consumer<String>,
    onMedia: Consumer<String>, onLoad: Consumer<String>, onRetry: Consumer<String>,
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val stickerNames = remember(item.text) { CooStickers.extractStickerNames(item.text) }
    val cleanText = remember(item.text, item.media) { caption(item) }
    val voice = item.text.startsWith("[语音]") || (item.mediaType != null && item.mediaType.startsWith("audio/"))
    val wantsPreview = item.fileName == null && !voice &&
        (item.mediaType == null || item.mediaType.startsWith("image/"))
    if (item.media && item.image == null && wantsPreview && !item.mediaError) {
        LaunchedEffect(item.id, item.mediaType) { onLoad.accept(item.id) }
    }
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (item.user) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.Top) {
        if (!item.user) { Avatar(false, style); Spacer(Modifier.width(8.dp)) } else Spacer(Modifier.width(44.dp))
        Column(Modifier.weight(1f, fill = false), horizontalAlignment = if (item.user) Alignment.End else Alignment.Start) {
            Text(item.title, color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelSmall,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
            if (item.sticker && item.media) {
                Sticker(item, onMedia, onRetry, onCopy)
            } else {
                if (stickerNames.isNotEmpty()) {
                    stickerNames.forEach { sName ->
                        SharedStickerTokenView(context, sName, item.id, onSource, onCopy)
                        Spacer(Modifier.height(4.dp))
                    }
                }
                if (item.media || cleanText.isNotEmpty()) {
                    CooBubble(item.user, style, Modifier.combinedClickable(onClick = {}, onLongClick = { onCopy.accept(item.id) })) { ink ->
                        Column(Modifier.padding(start = 14.dp, end = 14.dp, top = 10.dp, bottom = 2.dp).widthIn(min = 64.dp)) {
                            if (item.media) {
                                when {
                                    item.fileName != null || (item.mediaType != null && !item.mediaType.startsWith("image/") && !voice) ->
                                        FileCard(item.fileName ?: "附件", item.mediaType, ink) { onMedia.accept(item.id) }
                                    voice -> VoicePill(ink) { onMedia.accept(item.id) }
                                    item.image != null -> Image(
                                        bitmap = item.image.asImageBitmap(), contentDescription = "点击查看大图",
                                        contentScale = ContentScale.Fit,
                                        modifier = Modifier.widthIn(max = 260.dp).heightIn(max = 260.dp).clip(RoundedCornerShape(14.dp))
                                            .combinedClickable(onClick = { onMedia.accept(item.id) }, onLongClick = { onMedia.accept(item.id) }),
                                    )
                                    else -> Pending(item, onRetry, ink)
                                }
                            }
                            if (cleanText.isNotEmpty()) {
                                if (item.media) Spacer(Modifier.height(8.dp))
                                SelectionContainer {
                                    Text(cleanText, color = ink, style = MaterialTheme.typography.bodyLarge)
                                }
                            }
                            Row(horizontalArrangement = Arrangement.End, modifier = Modifier.align(Alignment.End)) {
                                if (!item.user) TextButton(onClick = { onSpeak.accept(item.id) }, contentPadding = PaddingValues(horizontal = 8.dp)) {
                                    Text("朗读", color = ink.copy(alpha = .7f), style = MaterialTheme.typography.labelMedium)
                                }
                                TextButton(onClick = { onSource.accept(item.id) }, contentPadding = PaddingValues(horizontal = 8.dp)) {
                                    Text("来源", color = ink.copy(alpha = .7f), style = MaterialTheme.typography.labelMedium)
                                }
                            }
                        }
                    }
                }
            }
        }
        if (item.user) { Spacer(Modifier.width(8.dp)); Avatar(true, style) } else Spacer(Modifier.width(44.dp))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SharedStickerTokenView(
    context: android.content.Context,
    fileName: String,
    messageId: String,
    onSource: Consumer<String>,
    onCopy: Consumer<String>,
) {
    val bitmap by produceState<Bitmap?>(null, fileName) {
        value = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            CooStickers.resolveByName(context, fileName)
        }
    }
    if (bitmap != null) {
        Image(
            bitmap = bitmap!!.asImageBitmap(),
            contentDescription = "表情包 $fileName",
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .sizeIn(maxWidth = 152.dp, maxHeight = 152.dp)
                .clip(RoundedCornerShape(14.dp))
                .combinedClickable(
                    onClick = { onSource.accept(messageId) },
                    onLongClick = { onCopy.accept(messageId) },
                ),
        )
    } else {
        Box(
            modifier = Modifier
                .size(104.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(MaterialTheme.colorScheme.surfaceContainerHigh.copy(alpha = 0.78f))
                .combinedClickable(
                    onClick = { onSource.accept(messageId) },
                    onLongClick = { onCopy.accept(messageId) },
                ),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = "[表情包]\n$fileName",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 11.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(8.dp),
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Pending(item: CooChatRow, onRetry: Consumer<String>, ink: Color) {
    Box(
        modifier = Modifier.size(width = 200.dp, height = 72.dp).clip(RoundedCornerShape(14.dp))
            .background(ink.copy(alpha = .08f))
            .combinedClickable(onClick = { onRetry.accept(item.id) }, onLongClick = { onRetry.accept(item.id) })
            .semantics { contentDescription = if (item.mediaError) "附件暂不可用，点击重试" else "附件加载中" },
        contentAlignment = Alignment.Center,
    ) {
        Text(if (item.mediaError) "附件暂不可用 · 点击重试" else "图片加载中…",
            color = ink.copy(alpha = .75f), style = MaterialTheme.typography.bodyMedium)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Sticker(item: CooChatRow, onMedia: Consumer<String>, onRetry: Consumer<String>, onCopy: Consumer<String>) {
    if (item.image != null) Image(
        bitmap = item.image.asImageBitmap(), contentDescription = "表情",
        contentScale = ContentScale.Fit,
        modifier = Modifier.sizeIn(maxWidth = 150.dp, maxHeight = 150.dp).clip(RoundedCornerShape(12.dp))
            .combinedClickable(onClick = { onMedia.accept(item.id) }, onLongClick = { onCopy.accept(item.id) }),
    ) else Box(
        Modifier.size(110.dp).clip(RoundedCornerShape(18.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh.copy(alpha = .8f))
            .combinedClickable(onClick = { onRetry.accept(item.id) }, onLongClick = { onCopy.accept(item.id) }),
        contentAlignment = Alignment.Center,
    ) {
        Text(if (item.mediaError) "表情暂不可用\n点击重试" else "(｡･ω･｡)", color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun VoicePill(ink: Color, onClick: () -> Unit) {
    Row(Modifier.clip(RoundedCornerShape(50)).background(ink.copy(alpha = .1f)).combinedClickableCompat(onClick)
        .padding(horizontal = 14.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("▶", color = ink, fontSize = 15.sp)
        Spacer(Modifier.width(10.dp))
        listOf(8, 14, 10, 18, 12, 16, 9).forEach { height ->
            Box(Modifier.padding(horizontal = 1.5.dp).size(width = 3.dp, height = height.dp).clip(RoundedCornerShape(2.dp)).background(ink.copy(alpha = .55f)))
        }
        Spacer(Modifier.width(10.dp))
        Text("语音消息", color = ink, style = MaterialTheme.typography.labelLarge)
    }
}

@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.combinedClickableCompat(onClick: () -> Unit) = combinedClickable(onClick = onClick, onLongClick = onClick)

/** Icon glyph, tint and readable kind for a file name or MIME. */
internal data class FileKind(val glyph: String, val tint: Color, val label: String)

internal fun fileKind(name: String, mime: String?): FileKind {
    val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    val type = mime ?: ""
    return when {
        ext == "pdf" || type == "application/pdf" -> FileKind("PDF", Color(0xFFE5484D), "PDF 文档")
        ext in listOf("zip", "rar", "7z", "tar", "gz", "xz") -> FileKind("ZIP", Color(0xFFE79A12), "压缩包")
        ext in listOf("doc", "docx", "odt", "rtf", "pages") -> FileKind("DOC", Color(0xFF2F7BF5), "文字文档")
        ext in listOf("xls", "xlsx", "csv", "ods", "numbers") -> FileKind("XLS", Color(0xFF1F9D55), "表格")
        ext in listOf("ppt", "pptx", "key", "odp") -> FileKind("PPT", Color(0xFFF06A28), "演示文稿")
        ext == "apk" || type == "application/vnd.android.package-archive" -> FileKind("APK", Color(0xFF3DBE73), "安装包")
        type.startsWith("audio/") || ext in listOf("mp3", "m4a", "wav", "flac", "ogg", "aac") -> FileKind("♪", Color(0xFF8E5CF7), "音频")
        type.startsWith("video/") || ext in listOf("mp4", "mkv", "mov", "webm", "avi") -> FileKind("▶", Color(0xFFE5487D), "视频")
        type.startsWith("image/") || ext in listOf("jpg", "jpeg", "png", "webp", "gif", "heic") -> FileKind("IMG", Color(0xFF14A3B8), "图片文件")
        type.startsWith("text/") || ext in listOf("txt", "md", "json", "log", "xml", "yaml", "yml") -> FileKind("TXT", Color(0xFF6B7280), "文本")
        else -> FileKind(if (ext.isNotEmpty() && ext.length <= 4) ext.uppercase(Locale.ROOT) else "FILE", Color(0xFF5B6CFF), "文件")
    }
}

@Composable
private fun FileCard(name: String, mime: String?, ink: Color, onOpen: () -> Unit) {
    val kind = fileKind(name, mime)
    Row(Modifier.widthIn(min = 210.dp, max = 270.dp).clip(RoundedCornerShape(14.dp)).background(ink.copy(alpha = .07f))
        .combinedClickableCompat(onOpen).semantics(mergeDescendants = true) { contentDescription = "文件 $name，点击打开或分享" }
        .padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(name, color = ink, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold,
                maxLines = 2, overflow = TextOverflow.MiddleEllipsis)
            Spacer(Modifier.height(4.dp))
            Text(kind.label + " · 点击打开或分享", color = ink.copy(alpha = .62f), style = MaterialTheme.typography.labelSmall)
        }
        Spacer(Modifier.width(10.dp))
        Box(Modifier.size(width = 44.dp, height = 52.dp).clip(RoundedCornerShape(topStart = 6.dp, topEnd = 14.dp, bottomStart = 6.dp, bottomEnd = 6.dp))
            .background(Brush.verticalGradient(listOf(kind.tint.copy(alpha = .85f), kind.tint))), contentAlignment = Alignment.Center) {
            Text(kind.glyph, color = Color.White, fontSize = if (kind.glyph.length > 3) 10.sp else 12.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/** A static two-bubble sample for the appearance page. */
@Composable
internal fun CooChatPreview(style: CooChatStyle, modifier: Modifier = Modifier) {
    Box(modifier.clip(RoundedCornerShape(24.dp))) {
        CooChatBackdrop(style, Modifier.matchParentSize())
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                Avatar(false, style); Spacer(Modifier.width(8.dp))
                CooBubble(false, style) { ink -> Text("今天也一起加油呀 (๑•̀ㅂ•́)و✧", color = ink,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp), style = MaterialTheme.typography.bodyMedium) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.Top) {
                CooBubble(true, style) { ink -> Text("好呀，把文件发你～", color = ink,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp), style = MaterialTheme.typography.bodyMedium) }
                Spacer(Modifier.width(8.dp)); Avatar(true, style)
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.Top) {
                CooBubble(true, style) { ink -> Box(Modifier.padding(10.dp)) { FileCard("周报-第45周.pdf", "application/pdf", ink) {} } }
                Spacer(Modifier.width(44.dp))
            }
        }
    }
}
